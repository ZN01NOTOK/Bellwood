import { isGraphReadyNotice } from "../../shared/pm-notice.ts";
import { mkdtempSync, readdirSync, rmSync, unlinkSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { systemEventOf } from "../../shared/domain.ts";
import { hubPath } from "../../shared/hub.ts";
import { PM_AGENDA_OUTSIDE_WORKERS_MAX, PM_DELIVERED_WORKER_REPORT_BODY_MAX_CHARS, PM_DELIVERED_WORKER_REPORT_MAX_CHARS } from "../../shared/limits.ts";
import { REPORT_END, REPORT_START } from "../../shared/worker.ts";
import {
  agendaCountsOf,
  agendaLinesOf,
  readyAgendaRef,
} from "../../shared/pm-agenda.ts";
import { createAgentApi } from "../agent-api/server.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { openDatabase } from "../store/db.ts";
import { DEFAULT_MIGRATIONS_DIR, migrate } from "../store/migrate.ts";
import { writeMigrationManifest } from "../store/test-helpers.ts";
import { dueAgendaRemindersOf } from "./pm-agenda-reminders.ts";
import { isPmAgendaItemOpen, pmAgendaOf } from "./pm-agenda.ts";
import { createPmFrictionFixture, reportBlock, type PmFrictionFixture } from "./pm-friction-fixture.ts";

const MINUTE = 60_000;

async function readyGraph(f: PmFrictionFixture, title: string): Promise<number> {
  const graph = f.createGraph({ title, steps: [{ key: "impl", title: "实现", brief: "实现" }] }).data.graph;
  const wid = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
  await f.startWorktree(wid);
  f.workerTurn(wid, reportBlock({ status: "做完了", summary: "实现好了" }));
  return graph.id;
}

async function brakedGraph(f: PmFrictionFixture, title: string): Promise<number> {
  const graph = f.createGraph({ title, steps: [{ key: "fix", title: "修复", brief: "修复" }] }).data.graph;
  const wid = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
  await f.startWorktree(wid);
  f.workerTurn(wid, reportBlock({ status: "有问题", summary: "接口冲突", questions: "要不要改名？" }));
  return graph.id;
}

describe("S1 and S2: the per-graph list and the delivery row", () => {
  let f: PmFrictionFixture;

  beforeEach(() => {
    f = createPmFrictionFixture();
  });

  afterEach(() => {
    f.close();
  });

  it("S2.1: hub status lists each graph with title, step count, and its running, waiting, and queued steps, graphs that need the PM first, then work outside graphs", async () => {
    const running = f.createGraph({
      title: "并行审查",
      steps: [
        { key: "review", title: "逻辑审查", brief: "审查", deps: [] },
        { key: "review-real", title: "真实环境审查", brief: "真实环境", deps: [] },
      ],
    }).data.graph;
    f.clock.now += MINUTE;
    const ready = await readyGraph(f, "取消残留");
    f.clock.now += MINUTE;
    const braked = await brakedGraph(f, "补测试");
    const solo = f.ledger.hubCall(f.lin.sessionId, "worker.start", { title: "修复焦点圈", task: "修复焦点圈", noWorktree: true }).data.worker;
    f.workerTurn(solo.id, reportBlock({ status: "做完了", summary: "修好了" }));

    const text = f.ledger.hubCall(f.lin.sessionId, "status", {}).text;
    expect(text).toContain(`图 #${ready}「取消残留」1 个步骤，全部做完，等你验收交付`);
    expect(text).toContain(`图 #${braked}「补测试」1 个步骤，要你处理 1 个`);
    expect(text).toMatch(/fix：等你处理/u);
    expect(text).toContain(`图 #${running.id}「并行审查」2 个步骤，在跑 2 个`);
    expect(text).toContain("没了结：");
    expect(text).toContain(`Worker #${solo.id}「修复焦点圈」汇报做完了，等你验收`);
    expect(text.indexOf(`图 #${ready}「`)).toBeLessThan(text.indexOf(`图 #${running.id}「`));
    expect(text.indexOf(`图 #${braked}「`)).toBeLessThan(text.indexOf(`图 #${running.id}「`));
    expect(text).not.toContain("活跃任务图");
  });

  it("S2.1: pmAgendaOf puts graphs that need the PM first, oldest wait first, and marks the finished graph ready to finish", async () => {
    const ready = await readyGraph(f, "先完成的图");
    f.clock.now += 5 * MINUTE;
    const braked = await brakedGraph(f, "后停下的图");
    const agenda = pmAgendaOf(f.db, f.lin.pmId, f.clock.now);
    expect(agenda.graphs.map((g) => g.graphId)).toEqual([ready, braked]);
    expect(agenda.graphs[0]).toMatchObject({ readyToFinish: true, needsPm: true, steps: [] });
    expect(agenda.graphs[1]!.steps).toEqual([expect.objectContaining({ key: "fix", state: expect.objectContaining({ kind: "waiting_pm" }) })]);
  });

  it("S2.1: a graph or Worker waiting on a trigger is neither sorted with nor kept open as an item that needs the PM", async () => {
    const ready = await readyGraph(f, "检查后交付");
    f.clock.now += 5 * MINUTE;
    const braked = await brakedGraph(f, "后停下的图");
    const solo = f.ledger.hubCall(f.lin.sessionId, "worker.start", { title: "等发布", task: "等发布", noWorktree: true }).data.worker;
    f.workerTurn(solo.id, reportBlock({ status: "做完了", summary: "发好了" }));
    const before = pmAgendaOf(f.db, f.lin.pmId, f.clock.now);
    expect(before.graphs.map((g) => g.graphId)).toEqual([ready, braked]);
    const readyRef = readyAgendaRef(ready, before.graphs[0]!.oldestNeedsPmSince!);
    const workerResult = before.outside.find((item) => item.kind === "worker_report")!;
    const note = f.pmSystemMessages().find(isGraphReadyNotice)!;
    expect(isPmAgendaItemOpen(f.db, f.lin.pmId, readyRef)).toBe(true);
    expect(isPmAgendaItemOpen(f.db, f.lin.pmId, `result:${workerResult.messageId}@${workerResult.since}`)).toBe(true);

    f.ledger.hubCall(f.lin.sessionId, "trigger.add", { name: "检查通过后交付", on: "check-ready", once: true, graphId: ready, body: "检查通过后交付" });
    f.ledger.hubCall(f.lin.sessionId, "trigger.add", { name: "发布完再验收", on: "check-release", once: true, workerId: solo.id, body: "发布完再验收" });

    const after = pmAgendaOf(f.db, f.lin.pmId, f.clock.now);
    expect(after.graphs.map((g) => g.graphId)).toEqual([braked, ready]);
    expect(isPmAgendaItemOpen(f.db, f.lin.pmId, readyRef)).toBe(false);
    expect(isPmAgendaItemOpen(f.db, f.lin.pmId, `result:${workerResult.messageId}@${workerResult.since}`)).toBe(false);
    expect(f.ledger.isSystemMessageCurrent!(note.id)).toBe(false);
  });

  it("S1.1: a finished graph ends with a delivery row and its note says the graph only knows its drawn steps", async () => {
    const ready = await readyGraph(f, "全勾了");
    const shown = f.ledger.hubCall(f.lin.sessionId, "graph.show", { graphId: ready }).text;
    expect(shown).toContain("[等你验收交付] 交付：图里画的步骤都做完了");
    const note = f.pmSystemMessages().find(isGraphReadyNotice)!;
    expect(note.text).toContain("图里画的步骤都做完了，等你验收交付");
    expect(note.text).toContain("hub graph patch");
    expect(note.text).toContain("hub trigger add");
  });

  it("S1.3 (regression): a brief-less step after a finished step waits for the PM and wakes it once", async () => {
    const graph = f.createGraph({
      title: "画出合并步骤",
      steps: [
        { key: "impl", title: "实现", brief: "实现" },
        { key: "merge", title: "合并" },
      ],
    }).data.graph;
    const wid = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
    await f.startWorktree(wid);
    f.workerTurn(wid, reportBlock({ status: "做完了", summary: "实现好了" }));
    expect(f.showGraph(graph.id).nodes.find((n) => n.key === "merge")).toMatchObject({ status: "waiting", waitingFor: "pm" });
    expect(f.pmSystemMessages().filter((m) => systemEventOf(m)?.event === "pm.wakeup")).toHaveLength(1);
  });
});

describe("S8.4: migration 0057 backfills when each step entered its state and keeps it current", () => {
  it("steps written before the upgrade get their start from updated_at, a status change moves it, and a title change does not", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-hub-mig57-"));
    const db = openDatabase(join(dir, "mig57.sqlite"));
    try {
      const upTo56 = join(dir, "mig56");
      cpSync(DEFAULT_MIGRATIONS_DIR, upTo56, { recursive: true });
      for (const name of readdirSync(upTo56)) {
        const v = /^(\d+)_.*\.sql$/u.exec(name)?.[1];
        if (v !== undefined && Number(v) > 56) unlinkSync(join(upTo56, name));
      }
      writeMigrationManifest(upTo56);
      migrate(db, upTo56);
      const now = 1_720_000_000_000;
      const pmId = db.run("INSERT INTO pms (name, mode, created_at) VALUES ('PM', 'manage_only', ?)", now).lastInsertRowid;
      const convId = db.run("INSERT INTO conversations (kind, pm_id, title, created_at) VALUES ('pm', ?, 'PM', ?)", pmId, now).lastInsertRowid;
      const projId = db.run(
        "INSERT INTO projects (name, status, pm_id, conversation_id, created_at, updated_at) VALUES ('P', 'active', ?, ?, ?, ?)",
        pmId, convId, now, now,
      ).lastInsertRowid;
      const graphId = db.run(
        "INSERT INTO task_graphs (project_id, pm_id, conversation_id, title, status, created_at, updated_at) VALUES (?, ?, ?, 'G', 'active', ?, ?)",
        projId, pmId, convId, now, now,
      ).lastInsertRowid;
      db.run(
        "INSERT INTO task_graph_steps (graph_id, node_key, title, status, sort_order, created_at, updated_at) VALUES (?, 'a', 'A', 'pending', 0, ?, ?)",
        graphId, now, now + 5,
      );

      migrate(db, DEFAULT_MIGRATIONS_DIR);
      expect(db.get<{ s: number }>("SELECT s.state_since AS s FROM task_graph_step_states s JOIN task_graph_steps t ON t.id = s.step_id WHERE t.graph_id = ?", graphId)?.s).toBe(now + 5);
      db.run("UPDATE task_graph_steps SET status = 'running', updated_at = ? WHERE graph_id = ?", now + 100, graphId);
      expect(db.get<{ s: number }>("SELECT s.state_since AS s FROM task_graph_step_states s JOIN task_graph_steps t ON t.id = s.step_id WHERE t.graph_id = ?", graphId)?.s).toBe(now + 100);
      db.run("UPDATE task_graph_steps SET title = 'B', updated_at = ? WHERE graph_id = ?", now + 200, graphId);
      expect(db.get<{ s: number }>("SELECT s.state_since AS s FROM task_graph_step_states s JOIN task_graph_steps t ON t.id = s.step_id WHERE t.graph_id = ?", graphId)?.s).toBe(now + 100);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("off-graph running Workers in hub status", () => {
  let f: PmFrictionFixture;

  beforeEach(() => {
    f = createPmFrictionFixture();
  });

  afterEach(() => {
    f.close();
  });

  const startWorktreeSolo = (title: string, task = "排查问题") =>
    f.ledger.hubCall(
      f.lin.sessionId,
      "worker.start",
      { title, task },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    ).data.worker;

  it("lists both worktree and --no-worktree --readonly running off-graph Workers in hub status and counts.running, and transitions cleanly through report, send, and end", async () => {
    const wt = startWorktreeSolo("查分支：异常");
    f.clock.now += MINUTE;
    const ro = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "只读排查日志",
      task: "只读查日志",
      noWorktree: true,
      readonly: true,
    }).data.worker;

    const initialAgenda = pmAgendaOf(f.db, f.lin.pmId, f.clock.now);
    expect(initialAgenda.outside).toEqual([
      expect.objectContaining({ kind: "worker_running", workerId: wt.id, title: "查分支：异常" }),
      expect.objectContaining({ kind: "worker_running", workerId: ro.id, title: "只读排查日志" }),
    ]);
    expect(agendaCountsOf(initialAgenda)).toMatchObject({ needsPm: 0, running: 2, queued: 0, triggers: 0 });
    for (const line of agendaLinesOf(initialAgenda)) {
      expect(line.needsPm).toBe(false);
      expect(line.text).not.toContain("\u00b7");
      expect(isPmAgendaItemOpen(f.db, f.lin.pmId, line.ref)).toBe(false);
    }

    const statusBefore = f.ledger.hubCall(f.lin.sessionId, "status", {}).text;
    expect(statusBefore).toContain("图外：");
    expect(statusBefore).toContain(`Worker #${wt.id}「查分支：异常」在跑`);
    expect(statusBefore).toContain(`Worker #${ro.id}「只读排查日志」在跑`);
    expect(statusBefore).not.toContain("\u00b7");

    await f.startWorktree(wt.id);
    f.clock.now += MINUTE;
    f.workerTurn(wt.id, reportBlock({ status: "做完了", summary: "查清了" }));
    const reportAgenda = pmAgendaOf(f.db, f.lin.pmId, f.clock.now);
    expect(reportAgenda.outside).toEqual([
      expect.objectContaining({ kind: "worker_report", workerId: wt.id, outcome: "done" }),
      expect.objectContaining({ kind: "worker_running", workerId: ro.id }),
    ]);
    expect(agendaCountsOf(reportAgenda)).toMatchObject({ needsPm: 1, running: 1 });
    const result = reportAgenda.outside.find((item) => item.kind === "worker_report")!;
    expect(isPmAgendaItemOpen(f.db, f.lin.pmId, `result:${result.messageId}@${result.since}`)).toBe(true);

    const reportNotice = f.pmMessages().filter((m) => m.sender === "system" && m.kind === "worker").at(-1)!;
    f.pmReplyTo(reportNotice.id, "追查一步");

    f.ledger.hubCall(f.lin.sessionId, "ack", { messageIds: [reportNotice.id] });
    f.clock.now += MINUTE;
    f.ledger.hubCall(f.lin.sessionId, "worker.send", { workerId: wt.id, text: "再核对一下边界条件" });
    const resumedAgenda = pmAgendaOf(f.db, f.lin.pmId, f.clock.now);
    expect(resumedAgenda.outside).toEqual([
      expect.objectContaining({ kind: "worker_running", workerId: ro.id }),
      expect.objectContaining({ kind: "worker_running", workerId: wt.id }),
    ]);
    expect(agendaCountsOf(resumedAgenda)).toMatchObject({ needsPm: 0, running: 2 });
    expect(isPmAgendaItemOpen(f.db, f.lin.pmId, `result:${result.messageId}@${result.since}`)).toBe(false);


    f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId: wt.id });
    f.ledger.hubCall(f.lin.sessionId, "worker.end", { workerId: ro.id });
    const endedAgenda = pmAgendaOf(f.db, f.lin.pmId, f.clock.now);
    expect(endedAgenda.outside).toEqual([]);
    expect(agendaCountsOf(endedAgenda)).toMatchObject({ needsPm: 0, running: 0 });
    expect(f.ledger.hubCall(f.lin.sessionId, "status", {}).text).not.toContain("图外：");
  });

  it("excludes side chats and active Task Graph step Workers from outside so running is never double-counted or leaked", () => {
    const graph = f.createGraph({
      title: "图内步骤",
      steps: [{ key: "impl", title: "实现", brief: "实现" }],
    }).data.graph;
    const graphWid = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
    const sideChat = f.ledger.startSideChat({
      pmId: f.lin.pmId,
      clientId: "sc-1",
      title: "侧聊",
      initialText: "随便聊聊",
    });
    const solo = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "独立核查",
      task: "核查",
      noWorktree: true,
      readonly: true,
    }).data.worker;

    const agenda = pmAgendaOf(f.db, f.lin.pmId, f.clock.now);
    expect(agenda.outside).toEqual([
      expect.objectContaining({ kind: "worker_running", workerId: solo.id }),
    ]);
    expect(agenda.outside.some((item) => "workerId" in item && item.workerId === graphWid)).toBe(false);
    expect(agenda.outside.some((item) => "workerId" in item && item.workerId === sideChat.workerId)).toBe(false);
    expect(agendaCountsOf(agenda).running).toBe(2);

    const status = f.ledger.hubCall(f.lin.sessionId, "status", {}).text;
    expect(status).toContain(`Worker #${solo.id}「独立核查」在跑`);
    expect(status).not.toContain("侧聊");
  });

  it("never triggers 15-minute overdue reminders for running off-graph Workers and lists them live in the post-switch preamble", () => {
    const solo = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "长跑排查",
      task: "排查",
      noWorktree: true,
      readonly: true,
    }).data.worker;

    expect(dueAgendaRemindersOf(f.db, f.clock.now + 20 * MINUTE)).toEqual([]);
    expect(f.ledger.runDueAgendaReminders(f.clock.now + 20 * MINUTE)).toBe(0);

    f.ledger.editPersona(f.lin.pmId, { vendor: "codex", model: "gpt-6-luna" }, { kind: "user" });
    const sessions = f.db
      .all<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ? ORDER BY generation", f.lin.conversationId)
      .map((r) => r.id);
    const nextSessionId = sessions.at(-1)!;
    expect(f.pmMessages().filter((m) => m.sessionId === nextSessionId && m.status === "queued")).toEqual([]);
    expect(f.ledger.sessionPreamble(nextSessionId)).toContain(`Worker #${solo.id}「长跑排查」在跑`);
  });

  it("never evicts actionable worker_report items when running off-graph Workers reach PM_AGENDA_OUTSIDE_WORKERS_MAX", () => {
    const runningIds: number[] = [];
    for (let i = 0; i < PM_AGENDA_OUTSIDE_WORKERS_MAX; i++) {
      f.clock.now += 1_000;
      const w = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
        title: `在跑-${i}`,
        task: `任务-${i}`,
        noWorktree: true,
        readonly: true,
      }).data.worker;
      runningIds.push(w.id);
    }

    f.clock.now += 10_000;
    const watchedReport = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "有盯着的汇报",
      task: "做完等发布",
      noWorktree: true,
    }).data.worker;
    f.workerTurn(watchedReport.id, reportBlock({ status: "做完了", summary: "已提交" }));
    f.ledger.hubCall(f.lin.sessionId, "trigger.add", { name: "等发布", on: "hub clock --after 30m", workerId: watchedReport.id, body: "等发布" });

    f.clock.now += 10_000;
    const urgentReport = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "最新待验收汇报",
      task: "紧急修复",
      noWorktree: true,
    }).data.worker;
    f.workerTurn(urgentReport.id, reportBlock({ status: "有问题", summary: "需要确认", questions: "确认吗？" }));

    const agenda = pmAgendaOf(f.db, f.lin.pmId, f.clock.now);
    const workerItems = agenda.outside.filter((item) => item.kind !== "trigger");
    expect(workerItems).toHaveLength(PM_AGENDA_OUTSIDE_WORKERS_MAX + 2);
    expect(workerItems[0]).toMatchObject({ kind: "worker_report", workerId: urgentReport.id, outcome: "problem" });
    expect(workerItems[1]).toMatchObject({ kind: "worker_report", workerId: watchedReport.id, outcome: "done", triggerId: expect.any(Number) });
    expect(workerItems.slice(2).every((item) => item.kind === "worker_running")).toBe(true);
    expect(workerItems[2]).toMatchObject({ kind: "worker_running", workerId: runningIds[0] });
    expect(agendaCountsOf(agenda)).toMatchObject({ needsPm: 1, running: PM_AGENDA_OUTSIDE_WORKERS_MAX, triggers: 1 });
  });

  it("drops open off-graph Workers that became idle after a user-stopped direct chat or a /compact-only turn", () => {
    const directStop = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "用户停掉的",
      task: "先做第一轮",
      noWorktree: true,
    }).data.worker;
    f.workerTurn(directStop.id, reportBlock({ status: "做完了", summary: "第一轮好了" }));
    const directSession = f.workerSessionOf(directStop.id);
    const userMsgId = f.ledger.postUserMessage({ conversationId: directSession.conversation_id, clientId: "u-stop", text: "顺便看一眼" }).messageId;
    f.ledger.applyDriverEvent(directSession.id, { type: "message.delivered", messageIds: [userMsgId], at: ++f.clock.now });
    f.ledger.applyDriverEvent(directSession.id, { type: "message.processing", messageIds: [userMsgId], at: ++f.clock.now });
    expect(pmAgendaOf(f.db, f.lin.pmId, f.clock.now).outside).toEqual([
      expect.objectContaining({ kind: "worker_report", workerId: directStop.id }),
      expect.objectContaining({ kind: "worker_running", workerId: directStop.id }),
    ]);
    f.ledger.requestStop(directSession.conversation_id);
    f.ledger.applyDriverEvent(directSession.id, {
      type: "turn.ended",
      ok: false,
      interrupted: true,
      messageIds: [userMsgId],
      durationMs: 10,
      at: ++f.clock.now,
    });
    expect(pmAgendaOf(f.db, f.lin.pmId, f.clock.now).outside.filter(i => i.kind === "worker_running")).toEqual([]);
    expect(agendaCountsOf(pmAgendaOf(f.db, f.lin.pmId, f.clock.now)).running).toBe(0);

    const compactOnly = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "只压缩上下文",
      task: "初稿",
      noWorktree: true,
    }).data.worker;
    f.workerTurn(compactOnly.id, reportBlock({ status: "做完了", summary: "初稿完成" }));
    const compactSendId = f.ledger.hubCall(f.lin.sessionId, "worker.send", { workerId: compactOnly.id, text: "/compact" }).data.messageId;
    const compactSession = f.workerSessionOf(compactOnly.id);
    expect(pmAgendaOf(f.db, f.lin.pmId, f.clock.now).outside).toContainEqual(
      expect.objectContaining({ kind: "worker_running", workerId: compactOnly.id }),
    );
    f.ledger.applyDriverEvent(compactSession.id, { type: "message.delivered", messageIds: [compactSendId], at: ++f.clock.now });
    f.ledger.applyDriverEvent(compactSession.id, { type: "message.processing", messageIds: [compactSendId], at: ++f.clock.now });
    f.ledger.applyDriverEvent(compactSession.id, {
      type: "context.compacted",
      uuid: "cmp-1",
      trigger: "manual",
      preTokens: 20_000,
      postTokens: 2_000,
      at: ++f.clock.now,
    });
    f.ledger.applyDriverEvent(compactSession.id, {
      type: "turn.ended",
      ok: true,
      interrupted: false,
      messageIds: [compactSendId],
      durationMs: 10,
      at: ++f.clock.now,
    });
    expect(pmAgendaOf(f.db, f.lin.pmId, f.clock.now).outside.some((i) => i.kind === "worker_running" && i.workerId === compactOnly.id)).toBe(false);
  });

  it("tracks background waits, pending sandbox approvals, and queued follow-ups accurately", () => {
    const bgWorker = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "等后台任务",
      task: "跑构建",
      noWorktree: true,
    }).data.worker;
    const bgSession = f.workerSessionOf(bgWorker.id);
    const bgTaskMsgId = f.db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id = ? AND sender = 'pm' ORDER BY id DESC LIMIT 1",
      bgSession.conversation_id,
    )!.id;
    f.ledger.applyDriverEvent(bgSession.id, { type: "message.delivered", messageIds: [bgTaskMsgId], at: ++f.clock.now });
    f.ledger.applyDriverEvent(bgSession.id, { type: "message.processing", messageIds: [bgTaskMsgId], at: ++f.clock.now });
    f.ledger.applyDriverEvent(bgSession.id, { type: "agent.text", uuid: "bg-reply", text: reportBlock({ status: "做完了", summary: "后台在跑" }), at: ++f.clock.now });
    f.ledger.applyDriverEvent(bgSession.id, {
      type: "background.changed",
      count: 1,
      tasks: [{ id: "bg-1", label: "pnpm test", startedAt: f.clock.now }],
      at: ++f.clock.now,
    });
    f.ledger.applyDriverEvent(bgSession.id, { type: "turn.ended", ok: true, interrupted: false, messageIds: [bgTaskMsgId], durationMs: 10, at: ++f.clock.now });
    expect(pmAgendaOf(f.db, f.lin.pmId, f.clock.now).outside).toContainEqual(
      expect.objectContaining({ kind: "worker_running", workerId: bgWorker.id }),
    );
    f.ledger.applyDriverEvent(bgSession.id, { type: "background.changed", count: 0, tasks: [], at: ++f.clock.now });
    f.clock.now += 2 * MINUTE;
    f.ledger.runDueBackgroundWaits(f.clock.now);
    expect(pmAgendaOf(f.db, f.lin.pmId, f.clock.now).outside).toContainEqual(
      expect.objectContaining({ kind: "worker_report", workerId: bgWorker.id, outcome: "done" }),
    );

    const gated = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "等沙箱审批",
      task: "待批",
      noWorktree: true,
    }).data.worker;
    f.db.run(
      `INSERT INTO worker_sandbox_approvals (worker_id, pm_id, conversation_id, step_id, vendor, capabilities_json, task_summary, max_time_ms, status, created_at, updated_at)
       VALUES (?, ?, ?, NULL, 'claude', '[]', '待批', 60000, 'pending', ?, ?)`,
      gated.id,
      f.lin.pmId,
      f.lin.conversationId,
      f.clock.now,
      f.clock.now,
    );
    expect(pmAgendaOf(f.db, f.lin.pmId, f.clock.now).outside.some((i) => "workerId" in i && i.workerId === gated.id)).toBe(false);

    const queuedFollowup = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "排队追问",
      task: "第一步",
      noWorktree: true,
    }).data.worker;
    const qSession = f.workerSessionOf(queuedFollowup.id);
    const firstMsgId = f.db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id = ? AND sender = 'pm' ORDER BY id DESC LIMIT 1",
      qSession.conversation_id,
    )!.id;
    f.ledger.applyDriverEvent(qSession.id, { type: "message.delivered", messageIds: [firstMsgId], at: ++f.clock.now });
    f.ledger.applyDriverEvent(qSession.id, { type: "message.processing", messageIds: [firstMsgId], at: ++f.clock.now });
    f.ledger.hubCall(f.lin.sessionId, "worker.send", { workerId: queuedFollowup.id, text: "接着查第二步" });
    f.ledger.applyDriverEvent(qSession.id, { type: "agent.text", uuid: "q-r1", text: reportBlock({ status: "做完了", summary: "第一步好了" }), at: ++f.clock.now });
    f.ledger.applyDriverEvent(qSession.id, { type: "turn.ended", ok: true, interrupted: false, messageIds: [firstMsgId], durationMs: 10, at: ++f.clock.now });
    expect(pmAgendaOf(f.db, f.lin.pmId, f.clock.now).outside).toContainEqual(
      expect.objectContaining({ kind: "worker_running", workerId: queuedFollowup.id }),
    );
  });

  it("shows running off-graph Worker live over agent-api worker.start -> status -> worker.end -> status", async () => {
    const tokens = createSessionTokens();
    const token = tokens.issue(f.lin.sessionId);
    const app = createAgentApi({
      ledger: f.ledger,
      tokens,
      probeWorkspace: async () => ({ kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false }),
    });
    const headers = { authorization: `Bearer ${token}` };
    try {
      const startRes = await app.inject({
        method: "POST",
        url: hubPath("worker.start"),
        headers,
        payload: { title: "实时端到端：核查", task: "检查运行态", noWorktree: true, readonly: true },
      });
      expect(startRes.statusCode).toBe(200);
      const started = startRes.json<{ ok: true; data: { worker: { id: number } } }>().data.worker;

      const statusWhileRunning = await app.inject({ method: "POST", url: hubPath("status"), headers, payload: {} });
      expect(statusWhileRunning.statusCode).toBe(200);
      expect(statusWhileRunning.json<{ ok: true; text: string }>().text).toContain(`Worker #${started.id}「实时端到端：核查」在跑`);

      const endRes = await app.inject({ method: "POST", url: hubPath("worker.end"), headers, payload: { workerId: started.id } });
      expect(endRes.statusCode).toBe(200);

      const statusAfterEnd = await app.inject({ method: "POST", url: hubPath("status"), headers, payload: {} });
      expect(statusAfterEnd.statusCode).toBe(200);
      expect(statusAfterEnd.json<{ ok: true; text: string }>().text).not.toContain(`Worker #${started.id}`);
    } finally {
      await app.close();
    }
  });

  it("projects oversized Worker reports to <= 2KB on PM delivery while keeping full text in SQLite and worker.show --report", async () => {
    const solo = f.ledger.hubCall(f.lin.sessionId, "worker.start", {
      title: "长篇架构调研",
      task: "全面调研存储层",
      noWorktree: true,
    }).data.worker;
    const longProse = `核心发现：第一段。\n${"细".repeat(4_500)}\n结尾唯一标记-END-999`;
    const fullReport = [
      longProse,
      "",
      REPORT_START,
      "状态: 做完了",
      "摘要: 调研完成，详见正文",
      "问题: 是否按方案 A 推进？",
      REPORT_END,
    ].join("\n");
    f.workerTurn(solo.id, fullReport);

    const reportMsg = f.pmMessages().find((m) => m.workerId === solo.id && m.kind === "worker" && m.text.includes("结尾唯一标记-END-999"))!;
    expect(reportMsg).toBeDefined();
    // SQLite preserves the complete report verbatim.
    expect(f.ledger.getMessage(reportMsg.id)!.text).toContain("结尾唯一标记-END-999");

    // hub worker show <id> --report returns the full untruncated report.
    const shown = f.ledger.hubCall(f.lin.sessionId, "worker.show", { workerId: solo.id, report: "latest" });
    expect(shown.text).toContain("结尾唯一标记-END-999");

    // PM delivery projects the report to <= PM_DELIVERED_WORKER_REPORT_MAX_CHARS with --report pointer.
    const pmText = f.ledger.deliveryOf(reportMsg).text;
    expect([...pmText].length).toBeLessThanOrEqual(PM_DELIVERED_WORKER_REPORT_MAX_CHARS);
    expect(pmText).toContain(`【Worker #${solo.id}（长篇架构调研）的汇报】`);
    expect(pmText).toContain("核心发现：第一段。");
    expect(pmText).not.toContain("结尾唯一标记-END-999");
    expect(pmText).toContain("摘要: 调研完成，详见正文");
    expect(pmText).toContain("问题: 是否按方案 A 推进？");
    expect(pmText).toContain(`hub worker show ${solo.id} --report`);
  });

  it("keeps both ends and the original report number across a change of format", () => {
    const pm = f.lin.sessionId;
    const { id } = f.ledger.hubCall(pm, "worker.start", { title: "Notes", task: "Read", noWorktree: true }).data.worker;
    const raw = "问题 #1234 做完了\n" + "🪴".repeat(3000) + "\nPR: https://example.org/pull/4\nLast finding";
    f.workerTurn(id, raw);
    const message = f.pmMessages().find(m => m.meta?.event === "report")!;
    expect(f.ledger.hubCall(pm, "status", {}).text).toContain("已交回");
    f.ledger.hubCall(pm, "worker.send", { workerId: id, text: "Continue" });
    f.workerTurn(id, reportBlock({ status: "做完了", summary: "Old format" }));
    const preview = f.ledger.deliveryOf(message).text;
    expect(preview).toContain("问题 #1234 做完了");
    expect(preview).toContain("Last finding");
    expect(preview).toContain(`省略 ${[...raw].length - PM_DELIVERED_WORKER_REPORT_BODY_MAX_CHARS} 字`);
    expect(preview).toContain(`hub worker show ${id} --report 1`);
    expect([...preview].length).toBeLessThanOrEqual(PM_DELIVERED_WORKER_REPORT_MAX_CHARS);
    expect(f.ledger.hubCall(pm, "worker.show", { workerId: id, report: 1 }).text).toBe(raw);
    expect(f.ledger.hubCall(pm, "worker.show", { workerId: id, report: "latest" }).text).toContain("摘要: Old format");
  });

  it("uses report prose as lastHandoffLine in graph delivery note without duplicating the Worker report header", async () => {
    const graph = f.createGraph({
      title: "正文交棒验收",
      steps: [{ key: "impl", title: "实现", brief: "完成实现" }],
    }).data.graph;
    const wid = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
    await f.startWorktree(wid);
    f.workerTurn(
      wid,
      `改动了 src/shared/worker.ts 并补全单测。\n\n${REPORT_START}\n状态: 做完了\n摘要: 精简汇报完成\n${REPORT_END}`,
    );
    const deliveryMsg = f.pmSystemMessages().find((m) => m.text.includes(`【任务图 #${graph.id}「正文交棒验收」`));
    expect(deliveryMsg).toBeDefined();
    expect(deliveryMsg!.text).toContain("最后一步的交棒：\n改动了 src/shared/worker.ts 并补全单测。");
    expect(deliveryMsg!.text).not.toContain(`【Worker #${wid}`);
    expect(deliveryMsg!.text).not.toContain("测试：");
  });
});
