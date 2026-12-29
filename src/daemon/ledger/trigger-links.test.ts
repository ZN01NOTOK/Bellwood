import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { systemEventOf } from "../../shared/domain.ts";
import type { HubArgs } from "../../shared/hub.ts";
import { TRIGGER_CRASH_BACKOFF_MAX_MS, TRIGGER_LINK_EXPIRES_DEFAULT_MS } from "../../shared/limits.ts";
import { isGraphReadyNotice } from "../../shared/pm-notice.ts";
import { createTriggerRunner, type TriggerChange } from "../triggers/runner.ts";
import type { TriggerJob } from "../triggers/launch.ts";
import { pmAgendaOf } from "./pm-agenda.ts";
import { createPmFrictionFixture, reportBlock, type PmFrictionFixture } from "./pm-friction-fixture.ts";

describe("triggers linked to a graph or a Worker", () => {
  let f: PmFrictionFixture;

  beforeEach(() => {
    f = createPmFrictionFixture();
  });

  afterEach(() => {
    f.close();
  });

  const add = (args: Partial<HubArgs<"trigger.add">>) =>
    f.ledger.hubCall(f.lin.sessionId, "trigger.add", { name: "等检查", on: "wait-for-checks", body: "检查通过后交付", ...args });
  const shown = (triggerId: number) => f.ledger.hubCall(f.lin.sessionId, "trigger.show", { triggerId }).data.trigger;
  const commit = (triggerId: number, change: TriggerChange) => {
    const rule = f.ledger.triggers.load().find((item) => item.id === triggerId);
    if (rule !== undefined) f.ledger.triggers.commit(rule, change);
  };
  const fires = () => f.pmSystemMessages().filter((message) => systemEventOf(message)?.event === "trigger.fire");

  async function readyGraph(title: string): Promise<number> {
    const graph = f.createGraph({ title, steps: [{ key: "impl", title: "实现", brief: "实现" }] }).data.graph;
    const workerId = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
    await f.startWorktree(workerId);
    f.workerTurn(workerId, reportBlock({ status: "做完了", summary: "实现好了" }));
    return graph.id;
  }

  it("shows the graph as waiting on the trigger instead of on the PM, until the result arrives", async () => {
    const graphId = await readyGraph("检查后交付");
    expect(f.pmSystemMessages().find(isGraphReadyNotice)!.text).toContain("hub trigger add");
    const { trigger } = add({ graphId, once: true }).data;
    expect(trigger).toMatchObject({ graphId, expiresAt: f.clock.now + TRIGGER_LINK_EXPIRES_DEFAULT_MS });

    const agenda = pmAgendaOf(f.db, f.lin.pmId, f.clock.now);
    expect(agenda.graphs[0]).toMatchObject({ graphId, triggerId: trigger.id, needsPm: false });
    expect(agenda.outside).toEqual([expect.objectContaining({ kind: "trigger", triggerId: trigger.id, name: "等检查", graphId })]);
    expect(f.ledger.hubCall(f.lin.sessionId, "status", {}).text).toContain(`触发器 #${trigger.id}`);
    expect(f.ledger.hubCall(f.lin.sessionId, "graph.show", { graphId }).text).toContain(`触发器 #${trigger.id}「等检查」`);
    expect(f.showGraph(graphId).deliveryTrigger).toEqual({ triggerId: trigger.id, name: "等检查" });

    commit(trigger.id, { status: "completed", lastFireAt: f.clock.now, message: "green" });
    expect(f.showGraph(graphId).deliveryTrigger).toBeUndefined();
    expect(pmAgendaOf(f.db, f.lin.pmId, f.clock.now)).toMatchObject({ outside: [{ kind: "trigger_result", title: "等检查" }], graphs: [{ needsPm: true }] });
  });

  it("ends with its graph or Worker in the same write, and wakes the runner after the commit", async () => {
    const finished = await readyGraph("结束的图");
    const command = add({ graphId: finished }).data.trigger;
    const clock = add({ graphId: finished, on: "hub clock --after 3s" }).data.trigger;
    const cancelled = f.createGraph({ title: "取消的图", steps: [{ key: "a", title: "甲", brief: "甲" }] }).data.graph.id;
    const onCancelled = add({ graphId: cancelled }).data.trigger;
    const worker = f.ledger.hubCall(f.lin.sessionId, "worker.start", { title: "等发布", task: "等发布", noWorktree: true }).data.worker;
    const onWorker = add({ workerId: worker.id }).data.trigger;
    const other = add({}).data.trigger;
    const secondPm = f.createPm("另一项目经理");
    const independent = f.ledger.hubCall(secondPm.sessionId, "trigger.add", { name: "外部检查", on: "listen", body: "检查" }).data.trigger;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const jobs: TriggerJob[] = [];
    const runner = createTriggerRunner({
      ...f.ledger.triggers, now: () => f.clock.now,
      run: job => new Promise(resolve => {
        jobs.push(job);
        job.signal.addEventListener("abort", () => resolve({ code: null, stderr: "", runtimeMs: 0 }), { once: true });
      }),
    });
    f.ledger.triggers.onChanged(runner.notifyChanged);
    runner.start();
    const active = () => jobs.filter(job => !job.signal.aborted).map(job => job.id);
    const all = f.db.all.bind(f.db);
    vi.spyOn(f.db, "all").mockImplementation((sql, ...args) => {
      if (sql.includes("AND enabled = 0 ORDER BY id")) throw Error("broadcast read failed");
      return all(sql, ...args);
    });
    try {
      const transaction = f.db.transaction.bind(f.db);
      vi.spyOn(f.db, "transaction").mockImplementationOnce(fn => transaction(() => {
        fn();
        throw Error("rollback worker end");
      }));
      expect(() => f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId: worker.id })).toThrow("rollback worker end");
      expect(active()).toEqual([command.id, onCancelled.id, onWorker.id, other.id, independent.id]);
      f.ledger.hubCall(f.lin.sessionId, "graph.finish", { graphId: finished, summary: "交付了", unmergedOk: true });
      expect(active()).toEqual([onCancelled.id, onWorker.id, other.id, independent.id]);
      f.ledger.hubCall(f.lin.sessionId, "graph.cancel", { graphId: cancelled, reason: "不做了" });
      expect(active()).toEqual([onWorker.id, other.id, independent.id]);
      f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId: worker.id });
      expect(active()).toEqual([other.id, independent.id]);

      for (const { id } of [command, clock, onCancelled, onWorker]) {
        expect(shown(id)).toMatchObject({ status: "closed", enabled: false, nextFireAt: null });
        expect(() => f.ledger.hubCall(f.lin.sessionId, "trigger.resume", { triggerId: id })).toThrow(/已经结束/u);
        expect(() => f.ledger.hubCall(f.lin.sessionId, "trigger.edit", { triggerId: id, name: "x" })).toThrow(/已经结束/u);
      }
      expect(fires()).toEqual([]);
      f.ledger.archivePm(f.lin.pmId);
      expect(active()).toEqual([independent.id]);
      f.clock.now += TRIGGER_CRASH_BACKOFF_MAX_MS + 1;
      await vi.advanceTimersByTimeAsync(TRIGGER_CRASH_BACKOFF_MAX_MS + 1);
      expect(jobs).toHaveLength(5);
    } finally {
      await runner.close();
      vi.useRealTimers();
    }
  });

  it("drops a result still in the queue once the graph ends", async () => {
    const graphId = await readyGraph("检查后交付");
    const { id } = add({ graphId }).data.trigger;
    commit(id, { lastFireAt: f.clock.now, message: "PR 1" });
    expect(f.ledger.isSystemMessageCurrent!(fires()[0]!.id)).toBe(true);
    f.ledger.hubCall(f.lin.sessionId, "graph.cancel", { graphId, reason: "不做了" });
    expect(f.ledger.isSystemMessageCurrent!(fires()[0]!.id)).toBe(false);
  });

  it("ignores a late result of the command an edit replaced", () => {
    const { id } = add({}).data.trigger;
    const [before] = f.ledger.triggers.load();
    f.ledger.hubCall(f.lin.sessionId, "trigger.edit", { triggerId: id, on: "other" });
    f.ledger.triggers.commit(before!, { status: "failed", lastFireAt: f.clock.now, message: "旧命令" });
    expect(shown(id)).toMatchObject({ status: "active", lastFireAt: null });
    expect(fires()).toEqual([]);
  });

  it("delivers to the new session after a vendor switch", () => {
    const { id } = add({}).data.trigger;
    f.ledger.editPersona(f.lin.pmId, { vendor: "codex", model: "gpt-6-luna" }, { kind: "user" });
    const sessions = f.db.all<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ? ORDER BY generation", f.lin.conversationId);
    commit(id, { lastFireAt: f.clock.now, message: "PR 1" });
    expect(sessions).toHaveLength(2);
    expect(fires().map((fire) => fire.sessionId)).toEqual([sessions[1]!.id]);
  });

  it("runs in the project's main folder and keeps the first reply when a run is processed again", () => {
    const { id } = add({}).data.trigger;
    expect(f.ledger.triggers.cwdOf(f.lin.pmId)).toBe(f.repoDir);
    commit(id, { lastFireAt: f.clock.now, message: "PR 1" });
    const [fire] = fires();
    f.pmReplyTo(fire!.id, "原来的回复");
    f.db.run("UPDATE messages SET status = 'queued' WHERE id = ?", fire!.id);
    f.pmReplyTo(fire!.id, "重放时的回复");
    expect(f.ledger.hubCall(f.lin.sessionId, "trigger.show", { triggerId: id }).data.runs[0]).toMatchObject({ messageId: fire!.id, replyPreview: "原来的回复" });
  });
});
