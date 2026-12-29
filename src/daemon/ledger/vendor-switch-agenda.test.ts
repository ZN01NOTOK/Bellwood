import { isGraphReadyNotice } from "../../shared/pm-notice.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { systemEventOf, type Message, type SystemMessageMeta } from "../../shared/domain.ts";
import { PM_AGENDA_PREAMBLE_HEADING } from "../../shared/pm-agenda.ts";
import { createPmFrictionFixture, reportBlock, type PmFrictionFixture } from "./pm-friction-fixture.ts";
import { SYSTEM_EVENT_IN_SWITCH_LOG, formatGenerationMessage } from "./vendor-switch-context.ts";

function systemMessage(id: number, meta: SystemMessageMeta, text: string): Message {
  return {
    id,
    conversationId: 1,
    sessionId: 1,
    workerId: null,
    sender: "system",
    kind: "text",
    text,
    meta,
    collapsed: false,
    dedupeKey: `k:${id}`,
    status: "replied",
    failureReason: null,
    createdAt: id * 100,
    updatedAt: id * 100,
  };
}

describe("S4: the graph is done, accept it, meets a handover", () => {
  it("S4.3: a vendor switch keeps a Task Graph wakeup the old session read", () => {
    const wake = systemMessage(10, { event: "pm.wakeup", source: "task_graph", ref: "graph-turned:141:auto-done:review:1" }, "【任务图 #141「取消残留」】轮到了：merge，等你处理。");
    const kept = formatGenerationMessage(wake, 2);
    expect(kept).not.toBeNull();
    expect(kept ?? "").toContain("轮到了：merge");
  });

  it("S4.6 (regression): the delivery note and trigger messages stay in the vendor-switch log, and every event kind has an entry", () => {
    const ready = systemMessage(11, { event: "task_graph.ready_to_finish", graphId: 141, seq: 1 }, "【任务图 #141「取消残留」全部步骤做完，等你交付】");
    expect(formatGenerationMessage(ready, 2)).toContain("#141");
    expect(SYSTEM_EVENT_IN_SWITCH_LOG["trigger.fire"]).toBe(true);
    expect(SYSTEM_EVENT_IN_SWITCH_LOG["worker.background_wait"]).toBe(true);
    expect(SYSTEM_EVENT_IN_SWITCH_LOG["worker_role.changed"]).toBe(false);
    expect(SYSTEM_EVENT_IN_SWITCH_LOG["turn.steer_interrupted"]).toBe(false);
    expect(SYSTEM_EVENT_IN_SWITCH_LOG["turn.continued"]).toBe(false);
    expect(Object.keys(SYSTEM_EVENT_IN_SWITCH_LOG).length).toBe(21);
  });

  describe("with a ledger", () => {
    let f: PmFrictionFixture;

    beforeEach(() => {
      f = createPmFrictionFixture();
    });

    afterEach(() => {
      f.close();
    });

    async function readGraphAndWait(): Promise<number> {
      const graph = f.createGraph({ title: "取消残留", steps: [{ key: "impl", title: "实现", brief: "实现" }] }).data.graph;
      const wid = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
      await f.startWorktree(wid);
      f.workerTurn(wid, reportBlock({ status: "做完了", summary: "实现好了" }));
      const note = f.pmSystemMessages().find(isGraphReadyNotice)!;
      f.pmReplyTo(note.id, "暂不合并，等检查通过后合并");
      return graph.id;
    }

    const pmSessions = () =>
      f.db.all<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ? ORDER BY generation", f.lin.conversationId).map((r) => r.id);

    it("S4.2: after an idle vendor switch or session renewal with nothing queued, the preamble opens with what waits for the PM and the new session stays silent", async () => {
      const graphId = await readGraphAndWait();
      f.ledger.editPersona(f.lin.pmId, { vendor: "codex", model: "gpt-6-luna" }, { kind: "user" });
      const sessions = pmSessions();
      expect(sessions).toHaveLength(2);
      const switched = sessions[1]!;

      const preamble = f.ledger.sessionPreamble(switched)!;
      expect(preamble).toContain(PM_AGENDA_PREAMBLE_HEADING);
      expect(preamble.split(PM_AGENDA_PREAMBLE_HEADING)[1]).toContain(`图 #${graphId}「取消残留」1 个步骤，全部做完，等你验收交付`);
      expect(preamble).not.toContain("## 未完结的任务图（账本实时状态）");
      expect(f.pmMessages().filter((m) => m.sessionId === switched && m.status === "queued")).toEqual([]);

      const { handoverId } = f.ledger.renewSession(f.lin.pmId);
      expect(f.ledger.claimHandover()?.handoverId).toBe(handoverId);
      f.ledger.handoverForked(handoverId, { kind: "native", ref: { forker: "codex", handle: { forkId: "f-idle" } } });
      f.ledger.handoverWritten(handoverId, {
        text: "交接：等检查后交付",
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, context: 0 },
      });
      const renewed = pmSessions().at(-1)!;
      expect(renewed).not.toBe(switched);
      expect(f.ledger.sessionPreamble(renewed)).toContain(`图 #${graphId}「取消残留」1 个步骤，全部做完，等你验收交付`);
      expect(f.pmMessages().filter((m) => m.sessionId === renewed && m.status === "queued")).toEqual([]);
    });

    it("S4.2 (regression): the first real message (user turn or system notice) combines with the preamble to establish v1, and restart sends nothing", async () => {
      await readGraphAndWait();
      f.ledger.editPersona(f.lin.pmId, { vendor: "codex", model: "gpt-6-luna" }, { kind: "user" });
      const next = pmSessions()[1]!;
      expect(f.pmMessages().filter((m) => m.sessionId === next && m.status === "queued")).toEqual([]);

      const firstUser = f.ledger.postUserMessage({ conversationId: f.lin.conversationId, clientId: "first-user", text: "看下进展" }).messageId;
      const preamble = f.ledger.sessionPreamble(next)!;
      const first = f.ledger.deliverySuffix!(next, [firstUser], preamble);
      expect(first.text).not.toContain("【清单");
      expect(first.agenda).toMatchObject({ kind: "snapshot", version: 1 });
      f.ledger.applyDriverEvent(next, { type: "message.delivered", messageIds: [firstUser], agenda: { messageId: firstUser, footer: first.agenda! }, at: ++f.clock.now });
      f.ledger.applyDriverEvent(next, { type: "message.processing", messageIds: [firstUser], preamble: true, at: ++f.clock.now });
      f.ledger.applyDriverEvent(next, { type: "turn.ended", ok: true, interrupted: false, messageIds: [firstUser], durationMs: 10, at: ++f.clock.now });

      const later = f.ledger.postUserMessage({ conversationId: f.lin.conversationId, clientId: "after-switch", text: "接着说" }).messageId;
      expect(f.ledger.deliverySuffix!(next, [later]).agenda).toBeUndefined();
      f.ledger.applyDriverEvent(next, { type: "message.delivered", messageIds: [later], at: ++f.clock.now });
      f.ledger.applyDriverEvent(next, { type: "message.processing", messageIds: [later], at: ++f.clock.now });
      f.ledger.applyDriverEvent(next, { type: "turn.ended", ok: true, interrupted: false, messageIds: [later], durationMs: 10, at: ++f.clock.now });


      const solo = f.ledger.hubCall(next, "worker.start", { title: "后台验证", task: "验证", noWorktree: true }).data.worker;
      f.ledger.editPersona(f.lin.pmId, { vendor: "claude", model: "claude-opus-4-6" }, { kind: "user" });
      const third = pmSessions()[2]!;
      expect(f.pmMessages().filter((m) => m.sessionId === third && m.status === "queued")).toEqual([]);

      f.workerTurn(solo.id, reportBlock({ status: "做完了", summary: "验证通过" }));
      const reportNotice = f.pmMessages().find((m) => m.sessionId === third && m.workerId === solo.id && m.status === "queued")!;
      const thirdPreamble = f.ledger.sessionPreamble(third)!;
      const reportFirst = f.ledger.deliverySuffix!(third, [reportNotice.id], thirdPreamble);
      expect(reportFirst.text).not.toContain("【清单");
      expect(reportFirst.agenda).toMatchObject({ kind: "snapshot", version: 1 });
      f.ledger.applyDriverEvent(third, {
        type: "message.delivered",
        messageIds: [reportNotice.id],
        agenda: { messageId: reportNotice.id, footer: reportFirst.agenda! },
        at: ++f.clock.now,
      });
      f.ledger.applyDriverEvent(third, { type: "message.processing", messageIds: [reportNotice.id], preamble: true, at: ++f.clock.now });
      f.ledger.applyDriverEvent(third, { type: "turn.ended", ok: true, interrupted: false, messageIds: [reportNotice.id], durationMs: 10, at: ++f.clock.now });

      const afterReport = f.ledger.postUserMessage({ conversationId: f.lin.conversationId, clientId: "after-report", text: "收到吗" }).messageId;
      expect(f.ledger.deliverySuffix!(third, [afterReport]).agenda).toBeUndefined();
      f.ledger.applyDriverEvent(third, { type: "message.delivered", messageIds: [afterReport], at: ++f.clock.now });
      f.ledger.applyDriverEvent(third, { type: "message.processing", messageIds: [afterReport], at: ++f.clock.now });
      f.ledger.applyDriverEvent(third, { type: "turn.ended", ok: true, interrupted: false, messageIds: [afterReport], durationMs: 10, at: ++f.clock.now });

      f.ledger.recoverAfterRestart();
      expect(f.pmMessages().filter((m) => m.sessionId === third && m.status === "queued")).toEqual([]);
    });

    it("S4.2: without the preamble in the same input, the first input still carries the snapshot", async () => {
      await readGraphAndWait();
      f.ledger.editPersona(f.lin.pmId, { vendor: "codex", model: "gpt-6-luna" }, { kind: "user" });
      const next = pmSessions()[1]!;
      const firstId = f.ledger.postUserMessage({ conversationId: f.lin.conversationId, clientId: "no-preamble", text: "看下状态" }).messageId;
      expect(f.ledger.deliverySuffix!(next, [firstId]).agenda?.text).toContain(PM_AGENDA_PREAMBLE_HEADING);
    });

    it("a handover deletes the old session's list cursor, and a late write to that session does not bring it back", async () => {
      await readGraphAndWait();
      const old = pmSessions()[0]!;
      const cursorRows = (sessionId: number) => f.db.all("SELECT session_id FROM pm_agenda_cursors WHERE session_id = ?", sessionId).length;
      f.db.run("INSERT INTO pm_agenda_cursors(session_id,version,lines_json,deltas_since_snapshot,delivered_at,compaction_id) VALUES(?,1,'[]',0,?,0)",old,f.clock.now);
      expect(cursorRows(old)).toBe(1);
      const written = f.pmSystemMessages().find(isGraphReadyNotice)!.id;

      f.ledger.editPersona(f.lin.pmId, { vendor: "codex", model: "gpt-6-luna" }, { kind: "user" });
      expect(pmSessions()).toHaveLength(2);
      expect(cursorRows(old)).toBe(0);
      const footer = { kind: "snapshot" as const, version: 2, lines: [], text: "【清单 v2】" };
      f.ledger.applyDriverEvent(old, { type: "message.delivered", messageIds: [written], agenda: { messageId: written, footer }, at: ++f.clock.now });
      expect(cursorRows(old)).toBe(0);
    });

    it("S4.4: a restart right after the switch leaves the new session silent", async () => {
      await readGraphAndWait();
      f.ledger.editPersona(f.lin.pmId, { vendor: "codex", model: "gpt-6-luna" }, { kind: "user" });
      const next = pmSessions()[1]!;
      f.ledger.recoverAfterRestart();
      expect(f.pmMessages().filter((m) => m.sessionId === next && m.status === "queued")).toEqual([]);
    });

    it("S4.1 (regression): a delivery note still queued at a switch moves to the new session once", async () => {
      const graph = f.createGraph({ title: "排队中的交付单", steps: [{ key: "impl", title: "实现", brief: "实现" }] }).data.graph;
      const wid = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
      await f.startWorktree(wid);
      f.workerTurn(wid, reportBlock({ status: "做完了", summary: "实现好了" }));
      const note = f.pmSystemMessages().find(isGraphReadyNotice)!;
      expect(note.status).toBe("queued");

      f.ledger.editPersona(f.lin.pmId, { vendor: "codex", model: "gpt-6-luna" }, { kind: "user" });
      const next = pmSessions().at(-1)!;
      const moved = f.ledger.getMessage(note.id)!;
      expect(moved).toMatchObject({ status: "queued", sessionId: next });
      expect(f.pmSystemMessages().filter(isGraphReadyNotice)).toHaveLength(1);
    });

    it("keeps a pm.wakeup arriving during in_session handover writing queued and migrates it to the new session on switch", async () => {
      const graph = f.createGraph({ title: "切代期间完成", steps: [{ key: "impl", title: "实现", brief: "实现" }] }).data.graph;
      const wid = f.showGraph(graph.id).nodes[0]!.activeWorkerId!;
      await f.startWorktree(wid);

      const oldSession = pmSessions()[0]!;
      const { handoverId } = f.ledger.renewSession(f.lin.pmId);
      expect(f.ledger.claimHandover()?.handoverId).toBe(handoverId);
      f.ledger.handoverFailed(handoverId, { kind: "unsupported", detail: "no native fork" });
      f.ledger.runAutoRenew();

      const request = f.pmSystemMessages().find((m) => systemEventOf(m)?.event === "handover.requested")!;
      f.ledger.applyDriverEvent(oldSession, { type: "message.delivered", messageIds: [request.id], at: ++f.clock.now });
      f.ledger.applyDriverEvent(oldSession, { type: "message.processing", messageIds: [request.id], at: ++f.clock.now });

      f.workerTurn(wid, reportBlock({ status: "做完了", summary: "交接写作中做完" }));
      const wakeup = f.pmSystemMessages().find(isGraphReadyNotice)!;
      expect(wakeup).toMatchObject({ sessionId: oldSession, status: "queued" });
      expect(f.ledger.waitsForHandover(wakeup.id)).toBe(true);

      f.enqueued.length = 0;
      f.ledger.applyDriverEvent(oldSession, { type: "agent.text", uuid: "ho-body", text: "交接：实现步骤在跑", at: ++f.clock.now });
      f.ledger.applyDriverEvent(oldSession, { type: "turn.ended", ok: true, interrupted: false, messageIds: [request.id], durationMs: 20, at: ++f.clock.now });

      const sessions = pmSessions();
      expect(sessions).toHaveLength(2);
      const next = sessions[1]!;
      expect(f.ledger.waitsForHandover(wakeup.id)).toBe(false);
      expect(f.pmMessages().filter((m) => m.sessionId === next && m.status === "queued").map((m) => m.id)).toEqual([wakeup.id]);
      expect(f.enqueued).toContainEqual(
        expect.objectContaining({ type: "session.send", params: { sessionId: next, messageId: wakeup.id, source: "system" } }),
      );
    });

    it("creates no proactive wakeup notice when switching or renewing after a failed normal turn or user Stop", async () => {
      await readGraphAndWait();
      const s1 = pmSessions()[0]!;

      const failedMsg = f.ledger.postUserMessage({ conversationId: f.lin.conversationId, clientId: "turn-fail", text: "查一下失败原因" }).messageId;
      f.ledger.applyDriverEvent(s1, { type: "message.delivered", messageIds: [failedMsg], at: ++f.clock.now });
      f.ledger.applyDriverEvent(s1, { type: "message.processing", messageIds: [failedMsg], at: ++f.clock.now });
      f.ledger.applyDriverEvent(s1, {
        type: "turn.ended",
        ok: false,
        interrupted: false,
        error: { subtype: "error_during_execution", message: "API Error: 500" },
        messageIds: [failedMsg],
        durationMs: 15,
        at: ++f.clock.now,
      });
      expect(f.ledger.getMessage(failedMsg)?.status).toBe("failed");

      f.ledger.editPersona(f.lin.pmId, { vendor: "codex", model: "gpt-6-luna" }, { kind: "user" });
      const s2 = pmSessions()[1]!;
      expect(f.pmMessages().filter((m) => m.sessionId === s2 && m.status === "queued")).toEqual([]);

      const stoppedMsg = f.ledger.postUserMessage({ conversationId: f.lin.conversationId, clientId: "turn-stop", text: "先停下" }).messageId;
      f.ledger.applyDriverEvent(s2, { type: "message.delivered", messageIds: [stoppedMsg], at: ++f.clock.now });
      f.ledger.applyDriverEvent(s2, { type: "message.processing", messageIds: [stoppedMsg], at: ++f.clock.now });
      f.ledger.requestStop(f.lin.conversationId);
      f.ledger.applyDriverEvent(s2, {
        type: "turn.ended",
        ok: false,
        interrupted: true,
        messageIds: [stoppedMsg],
        durationMs: 15,
        at: ++f.clock.now,
      });
      expect(f.ledger.getMessage(stoppedMsg)?.status).toBe("stopped");

      const { handoverId } = f.ledger.renewSession(f.lin.pmId);
      expect(f.ledger.claimHandover()?.handoverId).toBe(handoverId);
      f.ledger.handoverForked(handoverId, { kind: "native", ref: { forker: "codex", handle: { forkId: "f-after-stop" } } });
      f.ledger.handoverWritten(handoverId, {
        text: "交接：用户刚停了一轮",
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, context: 0 },
      });
      const s3 = pmSessions()[2]!;
      expect(f.pmMessages().filter((m) => m.sessionId === s3 && m.status === "queued")).toEqual([]);
    });
  });
});
