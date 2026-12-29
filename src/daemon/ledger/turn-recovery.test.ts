import { PM_NOTICE_IDLE_MS } from "../../shared/limits.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listActions } from "../actions/index.ts";
import { makeHarness } from "../driver/test-helpers.ts";
import { canDeliverSystemMessage, createSessionSendHandler } from "../handlers.ts";
import { createSessionStore } from "../store/index.ts";
import { join } from "node:path";
import { TURN_RECOVERY_MAX_ATTEMPTS } from "../../shared/limits.ts";
import { AGENT_VENDORS } from "../../shared/vendors.ts";
import { SHUTDOWN_INTERRUPTED_REASON } from "./turns.ts";
import { createLedger } from "./ledger.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(async () => { await f.close(); });

const graph = () => f.hub("graph.create", { specJson: '{"title":"Example","nodes":[{"key":"a","title":"A"}]}' }).data.graph.id;
const task = (graphId: number) => ({ node: "a", graphId, task: "Inspect" });
const failures = (workerId: number) => f.db.all<{ id: number; text: string; status: string }>(
  "SELECT id, text, status FROM messages WHERE worker_id = ? AND json_extract(meta, '$.event') = 'turn_failed'", workerId,
);

async function receiveFailure(workerId: number, reason: string) {
  f.advance(PM_NOTICE_IDLE_MS);
  const [notice, duplicate] = failures(workerId);
  expect(duplicate).toBeUndefined();
  expect(notice).toMatchObject({ text: expect.stringContaining(reason), status: "queued" });
  const action = listActions(f.db).find((a) => a.type === "session.send" && a.params.sessionId === f.pm.sessionId && f.ledger.getMessage(a.params.messageId)?.status === "queued");
  if (action?.type !== "session.send") throw new Error("Missing PM send action");
  const t = makeHarness({ driver: { canDeliverSystemMessage: canDeliverSystemMessage.bind(null, f.ledger) } });
  try {
    t.addSession({ id: f.pm.sessionId });
    t.driver.onEvent((sessionId, event) => f.ledger.applyDriverEvent(sessionId, event));
    const handle = createSessionSendHandler({
      ledger: f.ledger, driver: t.driver, sessions: createSessionStore(f.db),
      tokens: { revoke: vi.fn() }, now: f.now,
    });
    expect(await handle(action)).toEqual({ kind: "done" });
    await t.waitFor("turn.ended");
    expect(t.stdinTexts()).toEqual([expect.stringContaining(reason)]);
    await f.ledger.settleDriverEvents();
    expect(f.ledger.getMessage(notice!.id)?.status).toBe("replied");
  } finally {
    await t.cleanup();
  }
}

it.each(["recoverable", "unrecoverable"])("accounts for a %s brief after shutdown", async (kind) => {
  const graphId = graph();
  const { id: workerId } = f.hub("worker.start", { ...task(graphId), noWorktree: true }).data.worker;
  const id = f.begin(workerId);
  f.end(workerId, { messageIds: [id], ok: false, interrupted: true, shutdown: true });
  if (kind === "unrecoverable") f.ledger.stopMessage(id, f.sessionOf(workerId));

  const recovered = f.ledger.recoverAfterRestart();
  if (kind === "recoverable") {
    expect(recovered.resentMessageIds).toEqual([id]);
    expect(f.hub("worker.show", { workerId }).text).toMatch(/上一轮：被打断.*守护进程/);
    expect(failures(workerId)).toEqual([]);
  } else {
    expect(recovered.resentMessageIds).toEqual([]);
    f.ledger.recoverAfterRestart();
    await receiveFailure(workerId, "没能自动重发");
    expect(f.hub("graph.show", { graphId }).data.graph.nodes[0]).toMatchObject({ status: "waiting", waitingFor: "pm" });
  }
});

it.each(AGENT_VENDORS)("does not call a %s interrupt without a stop request a user stop", (vendor) => {
  const { id: workerId } = f.hub("worker.start", { title: "Worker", task: "Inspect", noWorktree: true, vendor }).data.worker;
  f.begin(workerId);
  f.end(workerId, { ok: false, interrupted: true });
  const [notice] = failures(workerId);
  expect(notice?.text).toContain("这一轮没做完：被系统中断");
  expect(notice?.text).not.toContain("用户亲手停了");
});

it("keeps a user stop stopped across restart", async () => {
  const { id: workerId } = f.hub("worker.start", { title: "Worker", task: "Inspect", noWorktree: true }).data.worker;
  const id = f.begin(workerId);
  f.ledger.requestStop(f.db.get<{ id: number }>("SELECT worker_conversation_id AS id FROM workers WHERE id = ?", workerId)!.id);
  f.end(workerId, { ok: false, interrupted: true });
  expect(f.ledger.recoverAfterRestart().resentMessageIds).toEqual([]);
  await receiveFailure(workerId, "用户亲手停了");
  expect(f.ledger.getMessage(id)?.status).toBe("stopped");
});

it.each(["shutdown receipt", "shutdown exit", "restart after crash"])("keeps the user stop source through %s", (terminal) => {
  const { id: workerId, workerConversationId } = f.hub("worker.start", { title: "Worker", task: "Inspect", noWorktree: true }).data.worker;
  const id = f.begin(workerId);
  f.ledger.requestStop(workerConversationId);
  if (terminal === "shutdown receipt") {
    f.end(workerId, { ok: false, interrupted: true, shutdown: true });
  } else if (terminal === "shutdown exit") {
    f.emit(workerId, { type: "session.exited", reason: "shutdown", exitCode: 0, signal: null, hadResult: false, messageIds: [id], at: f.now() });
  }

  expect(f.ledger.recoverAfterRestart().resentMessageIds).toEqual([]);
  expect(f.ledger.getMessage(id)?.status).toBe("stopped");
  expect(f.db.get("SELECT status, stop_source FROM turns WHERE session_id = ?", f.sessionOf(workerId))).toEqual({ status: "ended", stop_source: "user" });
  expect(failures(workerId).some(({ text }) => text.includes("没能自动重发"))).toBe(false);
});

it("shows the final launch failure after successful setup as the last turn", async () => {
  const graphId = graph();
  const { id: workerId } = f.hub("worker.start", { ...task(graphId), vendor: "agy" }).data.worker;
  const sessionId = f.sessionOf(workerId);
  f.ledger.onSetupStarted(workerId);
  f.ledger.onWorktreeCreated(workerId, "abc123", {
    kind: "ok", command: "true", exitCode: 0, signal: null, error: null, timeoutMs: 10,
    durationMs: 1, tail: "", logPath: "setup.log", logError: null,
  });
  const id = f.messageOf(workerId);
  const actions = listActions(f.db);
  expect(actions).toContainEqual(expect.objectContaining({ type: "session.start", params: expect.objectContaining({ sessionId }) }));
  const action = actions.find((a) => a.type === "session.send" && a.params.messageId === id);
  if (action?.type !== "session.send") throw new Error("Missing brief send action");
  f.emit(workerId, { type: "session.exited", reason: "startup_failed", exitCode: 1, signal: null, hadResult: false, messageIds: [], at: f.now() });
  const reason = "spawn_failed: model not recognized";
  f.ledger.onActionFailed(action, reason);
  const show = f.hub("worker.show", { workerId }).text;
  expect(show).toMatch(/上一轮：.*spawn_failed: model not recognized/);
  await receiveFailure(workerId, reason);
  expect(f.hub("graph.show", { graphId }).data.graph.nodes[0]).toMatchObject({ status: "waiting", waitingFor: "pm" });
});

it("caps resends of a taken input across repeated daemon restarts", () => {
  const { id: workerId } = f.hub("worker.start", { title: "Worker", task: "Inspect", noWorktree: true }).data.worker;
  const id = f.begin(workerId);
  const session = f.sessionOf(workerId);
  const sid = [id];
  f.ledger.close();

  for (let attempt = 0; attempt <= TURN_RECOVERY_MAX_ATTEMPTS; attempt++) {
    const ledger = createLedger(f.db, { pmHomeRoot: join(f.root, "state", "pm-home"), now: f.now });
    try {
      f.advance(1_000);
      const capped = attempt === TURN_RECOVERY_MAX_ATTEMPTS;
      expect(ledger.recoverAfterRestart().resentMessageIds).toEqual(capped ? [] : sid);
      expect(ledger.recoverAfterRestart().resentMessageIds).toEqual([]);
      if (capped) {
        expect(ledger.getMessage(id)?.status).toBe("stopped");
      } else {
        ledger.applyDriverEvent(session, { type: "message.delivered", messageIds: sid, at: f.now() });
        ledger.applyDriverEvent(session, { type: "message.processing", messageIds: sid, at: f.now() });
        f.advance(1_000);
        ledger.applyDriverEvent(session, { type: "turn.ended", messageIds: sid, at: f.now(), ok: false, interrupted: true, shutdown: true, durationMs: null });
      }
    } finally {
      ledger.close();
    }
  }

  const attempts = f.db.all<{ id: number; cause: string; parent_turn_id: number | null; stop_source: string }>(
    "SELECT id, cause, parent_turn_id, stop_source FROM turns WHERE session_id = ? ORDER BY id", session,
  );
  expect(attempts).toHaveLength(TURN_RECOVERY_MAX_ATTEMPTS + 1);
  expect(attempts[0]).toMatchObject({ cause: "input", stop_source: "crash", parent_turn_id: null });
  for (const [index, turn] of attempts.slice(1).entries()) {
    expect(turn).toMatchObject({ cause: "recovery", stop_source: "shutdown", parent_turn_id: attempts[index]!.id });
  }
});

it("recovers without crashing when a self-started continuation turn is interrupted by shutdown", async () => {
  const graphId = graph();
  const { id: workerId } = f.hub("worker.start", { ...task(graphId), noWorktree: true }).data.worker;
  const initMsg = f.begin(workerId);
  f.emit(workerId, { type: "agent.text", uuid: "u-self-1", text: "waiting for background command", at: f.now() });
  f.end(workerId, { messageIds: [initMsg], ok: true });

  f.advance(1_000);
  f.emit(workerId, { type: "turn.started", at: f.now() });
  f.end(workerId, { messageIds: [], ok: false, interrupted: true, shutdown: true });

  expect(f.ledger.recoverAfterRestart().resentMessageIds).toEqual([]);
  expect(f.ledger.recoverAfterRestart().resentMessageIds).toEqual([]);
  await receiveFailure(workerId, "没能自动重发");
  expect(f.hub("graph.show", { graphId }).data.graph.nodes[0]).toMatchObject({ status: "waiting", waitingFor: "pm" });
});

it("recovers without crashing when a system-only turn is interrupted by shutdown", async () => {
  const { id: workerId, workerConversationId } = f.hub("worker.start", { title: "Worker", task: "Inspect", noWorktree: true }).data.worker;
  const sessionId = f.sessionOf(workerId);
  const initMsg = f.begin(workerId);
  f.emit(workerId, { type: "agent.text", uuid: "u-sys-1", text: "first turn done", at: f.now() });
  f.end(workerId, { messageIds: [initMsg], ok: true });

  f.advance(1_000);
  const sysId = f.db.run(
    `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
     VALUES (?, ?, ?, 'system', 'text', 'system ping', 'sys:test:1', 'delivered', ?, ?)`,
    workerConversationId, sessionId, workerId, f.now(), f.now(),
  ).lastInsertRowid;
  f.emit(workerId, { type: "message.processing", messageIds: [sysId], at: f.now() });
  f.end(workerId, { messageIds: [sysId], ok: false, interrupted: true, shutdown: true });
  f.db.run("UPDATE messages SET status = 'stopped' WHERE id = ?", sysId);

  expect(f.ledger.recoverAfterRestart().resentMessageIds).toEqual([]);
  expect(f.ledger.recoverAfterRestart().resentMessageIds).toEqual([]);
  await receiveFailure(workerId, "没能自动重发");
});

it("skips side chats and inputless legacy shutdown turns during restart recovery", async () => {
  const { id: workerId } = f.hub("worker.start", { title: "Worker", task: "Inspect", noWorktree: true }).data.worker;
  const sessionId = f.sessionOf(workerId);
  f.db.run("DELETE FROM messages WHERE session_id = ?", sessionId);
  f.db.run(
    "INSERT INTO session_steps (session_id, kind, summary, at) VALUES (?, 'turn_ended', ?, ?)",
    sessionId, SHUTDOWN_INTERRUPTED_REASON, f.now(),
  );
  expect(() => f.ledger.recoverAfterRestart()).not.toThrow();
  expect(failures(workerId)).toEqual([]);

  const scFix = workerOpsFixture({ readonlyKernelSandboxed: () => true });
  try {
    const sc = scFix.ledger.startSideChat({ pmId: scFix.pm.pm.id, clientId: "sc-restart-test" });
    const scSession = scFix.sessionOf(sc.workerId);
    scFix.ledger.applyDriverEvent(scSession, { type: "turn.started", at: scFix.now() });
    scFix.ledger.applyDriverEvent(scSession, { type: "turn.ended", messageIds: [], ok: false, interrupted: true, shutdown: true, durationMs: null, at: scFix.now() });
    expect(() => scFix.ledger.recoverAfterRestart()).not.toThrow();
    expect(scFix.db.all("SELECT id FROM messages WHERE worker_id = ? AND json_extract(meta, '$.event') = 'turn_failed'", sc.workerId)).toEqual([]);
  } finally {
    await scFix.close();
  }
});

it("notifies PM without crashing when an empty recovery turn settles with no inputs", async () => {
  const { id: workerId, workerConversationId } = f.hub("worker.start", { title: "Worker", task: "Inspect", noWorktree: true }).data.worker;
  const sessionId = f.sessionOf(workerId);
  const initMsg = f.begin(workerId);
  f.end(workerId, { messageIds: [initMsg], ok: true });

  f.advance(1_000);
  f.db.run(
    `INSERT INTO turns (session_id, conversation_id, cause, status, started_at, updated_at)
     VALUES (?, ?, 'recovery', 'running', ?, ?)`,
    sessionId, workerConversationId, f.now(), f.now(),
  );
  f.end(workerId, { messageIds: [], ok: true });
  await f.ledger.settleDriverEvents();

  await receiveFailure(workerId, "没有调用工具也没有文字产出");
});
