import { createActionExecutor } from "../../actions/executor.ts";
import { PassThrough, Writable } from "node:stream";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createSessionStore, openStore } from "../../store/index.ts";
import { createSessionTmpStore } from "../../session-tmp.ts";
import { createLedger } from "../ledger.ts";
import { ClaudeDriver } from "../../../vendors/claude/driver.ts";
import { CodexDriver } from "../../../vendors/codex/driver.ts";
import { answerCodexAppApproval, createCodexAppApprovalState } from "../../../vendors/codex/app-approval.ts";
import { answerServerRequest } from "../../../vendors/codex/server-requests.ts";
import type { CodexDriverHost, Proc, SessionState } from "../../../vendors/codex/driver-state.ts";
import { APP_APPROVAL_WAIT_MAX_MS, PM_ARCHIVE_RETENTION_MS, WORKER_RELEASE_RETRY_MS } from "../../../shared/limits.ts";
import { createLocalTargetPort } from "../../router/target-port.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubArgs } from "../../../shared/hub.ts";
import type { ActionRow } from "../../../shared/actions.ts";
import * as protection from "../../../shared/worker-protection.ts";
import { listActions } from "../../actions/queue.ts";
import { createMultiVendorDriver } from "../../driver/multi-driver.ts";
import { createSessionEndHandler, createSessionSendHandler, createWorktreeCreateHandler, type HandlerDeps, type WorktreeHandlerDeps } from "../../handlers.ts";
import { openTestDb } from "../../store/test-helpers.ts";
import { createWorkerExit } from "../../worker-exit.ts";
import { workerOpsFixture } from "../test-helpers.ts";
import * as exits from "./exit-evidence.ts";
import * as readiness from "./resource-readiness.ts";
import { tryReleaseIn } from "./resources.ts";
import * as workers from "./ctx.ts";
import { COMPUTER_USE, COMPUTER_USE_INVENTORY, COMPUTER_USE_PLUGIN_KEY } from "../../../../test/sandbox-approval-fixture.ts";

let f: ReturnType<typeof workerOpsFixture>;
let w: ReturnType<typeof workers.createWorkersCtx>;
let evidence: ReturnType<typeof exits.createExitEvidence>;
const go = vi.fn();
let exit: ReturnType<typeof createWorkerExit>;
beforeEach(() => {
  const db = openTestDb();
  const capture = vi.spyOn(exits, "createExitEvidence");
  go.mockClear();
  exit = createWorkerExit(db, ({ launchId }) => {
    let finish!: () => void;
    const closed = new Promise<void>(resolve => { finish = resolve; });
    let sent = false;
    return { launchId, observerPid: undefined, stdin: null, stdout: new PassThrough(), stderr: new PassThrough(),
      ready: Promise.resolve(true), started: Promise.resolve(null), main: Promise.resolve({ kind: "failed", errno: 2 }),
      go() { go(launchId); sent = true; finish(); return true; }, cancel() { finish(); return true; },
      tree: closed.then(() => ({ launchId, kind: sent ? "empty" as const : "cancelled" as const })), closed, signal: () => false };
  });
  evidence = capture.mock.results[0]!.value;
  const ledger = vi.spyOn(workers, "createWorkersCtx");
  f = workerOpsFixture({ workerExit: exit, workerPlatform: "darwin" }, db);
  w = ledger.mock.results[0]!.value;
  vi.spyOn(protection, "missingProtections").mockImplementation(keys => keys.filter(k => k !== "resourceClaims"));
  vi.spyOn(readiness, "historyCovered").mockReturnValue(true);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await exit.close();
  await f.close();
});

function start(requestId = "first", extra: Partial<HubArgs<"worker.start">> = {}, session = f.pm.sessionId) {
  const args = { title: "Test", task: "Run", slot: "lab", requestId, ...extra };
  const dispatchScope = f.ledger.inspectDispatch!(session, args);
  const { id } = f.ledger.hubCall(session, "worker.start", args, {
    dispatchScope, workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false }, capabilityInventory: COMPUTER_USE_INVENTORY,
  }).data.worker;
  return exit.current(id)!;
}

function ready(e = start()) {
  f.ledger.onWorktreeCreated(e.workerId, "abc", undefined, e.executionId);
  const brief = f.messageOf(e.workerId);
  expect(sendAction(brief).params.executionId).toBe(e.executionId);
  f.db.run("UPDATE messages SET status='stopped' WHERE id=?", brief);
  f.db.run("UPDATE actions SET status='done'");
  return e;
}

function release(e: exits.Execution) {
  const drain = evidence.drain(e)!;
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", drain, () => true))).toBe(true);
}

function sendAction(id: number) {
  return listActions(f.db).reverse().find((a): a is ActionRow<"session.send"> =>
    a.type === "session.send" && a.params.messageId === id)!;
}

function entries(e: exits.Execution) {
  const conversationId = workers.workerRow(w, e.workerId)!.worker_conversation_id;
  return {
    post: (clientId = "post") => f.ledger.postUserMessage({ conversationId, clientId, text: "hello" }).messageId,
    pm: () => f.hub("worker.send", { workerId: e.workerId, text: "continue" }).data.messageId,
    router: () => f.ledger.hubCall(f.pm.sessionId, "worker.send", { workerId: e.workerId, text: "forward" }, { routerDeliveryId: "route" }).data.messageId,
    wake: () => w.write(p => w.messages.enqueueWakeupIn(p, { conversationId, source: "app_approval", ref: "4", text: "wake" })).id,
  };
}

function endFixture(complete = true) {
  const e = ready(start("first", { vendor: "claude" }));
  const { sessionId, workerId } = e;
  const store = createSessionStore(f.db);
  const prepareLaunch = async () => { throw new Error("Unexpected launch"); };
  const options = { workerExit: exit, store, executablePath: "unused", prepareLaunch, onSessionQuiescent: exit.recheck };
  class Driver extends ClaudeDriver {
    closing() {
      const st = this.state(sessionId);
      let finish!: () => void;
      const exited = new Promise<void>(resolve => { finish = resolve; });
      st.proc = { closing: "idle", exited } as NonNullable<typeof st.proc>;
      return () => { st.proc = null; finish(); };
    }
  }
  const vendor = new Driver(options);
  const driver = createMultiVendorDriver({ store, drivers: { claude: vendor } });
  exit.setDriver(driver);
  const deliver = (executionId = e.executionId, id = f.messageOf(workerId)) =>
    driver.send(sessionId, { messageIds: [id], executionId, source: "system", rider: true, text: "reminder" });
  const revoke = vi.fn();
  const reap = vi.fn(async () => ({ complete }));
  const sessionTmp = createSessionTmpStore({ ledgerFile: join(f.root, "state", "session-tmp.json"), tmpRoot: f.root });
  const remove = vi.spyOn(sessionTmp, "remove");
  const ended = vi.fn();
  const handle = createSessionEndHandler({
    driver, ledger: f.ledger, workerExit: exit, tokens: { revoke }, reapSessionProcesses: reap,
    sessionTmp, onSessionEnded: ended,
  });
  const action = () => listActions(f.db).find((a): a is ActionRow<"session.end"> =>
    a.type === "session.end" && a.params.sessionId === sessionId)!;
  const stop = () => {
    f.hub("worker.end", { workerId });
    return action();
  };
  store.update(sessionId, { status: "running", pid: 9999999 });
  return { e, store, vendor, deliver, handle, action, stop, revoke, reap, remove, ended, sessionTmp };
}

it.each(["released", "renewed", "held", "never delivered", "unverified"])("persists the end action after %s", async mode => {
  const { e, store, deliver, handle, stop, revoke, reap, ended, remove } = endFixture(mode !== "unverified");
  if (mode !== "never delivered") expect(await deliver()).toEqual({ kind: "queued" });
  if (mode === "released" || mode === "renewed") release(e);
  if (mode === "renewed") entries(e).pm();
  const current = exit.current(e.workerId)!;
  expect(current.executionId === e.executionId).toBe(mode !== "renewed");
  const holds = () => f.db.all("SELECT * FROM worker_resource_holds");
  const before = holds();
  const action = stop();
  expect(action.params.executionId).toBe(current.executionId);
  expect(f.ledger.isWorkerCleanable(e.workerId)).toBe(false);
  expect(await handle(action)).toEqual({ kind: "done" });
  expect(store.get(e.sessionId)).toMatchObject({ status: "ended", pid: null });
  expect(revoke).toHaveBeenCalledWith(e.sessionId);
  expect(reap).toHaveBeenCalledWith(e.sessionId, true);
  expect(ended).toHaveBeenCalledOnce();
  expect(holds()).toEqual(mode === "unverified" ? before : []);
  expect(exit.read(current).state).toBe(mode === "unverified" ? "unknown" : "confirmed");
  expect(f.ledger.isWorkerCleanable(e.workerId)).toBe(mode !== "unverified");
  expect(remove).toHaveBeenCalledTimes(mode === "unverified" ? 0 : 1);
});

it.each(["throw", "noop"])("retries a failed terminal write (%s) before reporting completion", async mode => {
  const { e, store, deliver, handle, stop, revoke, reap, ended } = endFixture();
  await deliver();
  const action = stop();
  vi.spyOn(store, "update").mockImplementationOnce(id => {
    if (mode === "throw") throw new Error("write failed");
    return store.get(id)!;
  });
  await expect(handle(action)).rejects.toThrow(mode === "throw" ? "write failed" : "not ended");
  for (const effect of [revoke, reap, ended]) expect(effect).not.toHaveBeenCalled();
  expect(await handle(action)).toEqual({ kind: "done" });
  expect(store.get(e.sessionId)).toMatchObject({ status: "ended", pid: null });
});

it("rejects a missing or stale end identity before marking an undelivered session", async () => {
  const { e, store, vendor, stop, handle, revoke } = endFixture();
  const mark = vi.spyOn(vendor, "markEnding");
  const action = stop();
  for (const params of [{ executionId: undefined }, { executionId: "old" }, { generation: e.generation + 1 }]) {
    expect(await handle({ ...action, params: { ...action.params, ...params } })).toEqual({ kind: "done", skipped: true });
  }
  expect(store.get(e.sessionId)).toMatchObject({ status: "running", pid: 9999999 });
  expect(mark).not.toHaveBeenCalled();
  expect(revoke).not.toHaveBeenCalled();
  expect(await handle(action)).toEqual({ kind: "done" });
  expect(mark).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledOnce();
});

it.each(["exclusive", "exit"])("discards an end superseded during the driver's %s wait and on replay", async wait => {
  const { e, store, vendor, deliver, handle, action, revoke, reap, remove, ended } = endFixture();
  const { sessionId, generation } = e;
  const unlock = wait === "exclusive" ? await vendor.acquireSessionExclusive(sessionId) : vendor.closing();
  expect(unlock).toBeTypeOf("function");
  w.write(p => w.enqueue(p, { type: "session.end", params: { sessionId, generation } }));
  const old = action();
  const mark = vi.spyOn(vendor, "markEnding");
  const pending = handle(old);
  expect(mark).toHaveBeenCalledOnce();
  release(e);
  const id = entries(e).post();
  const next = exit.current(e.workerId)!;
  unlock!();
  expect(await pending).toEqual({ kind: "done", skipped: true });
  expect(await handle(old)).toEqual({ kind: "done", skipped: true });
  expect(mark).toHaveBeenCalledOnce();
  expect(store.get(sessionId)).toMatchObject({ status: "running", pid: 9999999 });
  for (const effect of [revoke, reap, remove, ended]) expect(effect).not.toHaveBeenCalled();
  expect(await deliver(next.executionId, id)).toEqual({ kind: "queued" });
});

it("does not let an old send resume after a probe even when the same input is retried", async () => {
  const e = ready();
  const id = entries(e).post();
  const old = sendAction(id);
  let resume!: () => void;
  const barrier = new Promise<void>(resolve => { resume = resolve; });
  const send = vi.fn(async () => ({ kind: "written" }));
  const enrich = vi.fn();
  const probe = vi.fn(async () => { await barrier; return null; });
  const handler = createSessionSendHandler({
    workerExit: exit, ledger: { ...f.ledger, workerHandoffNavTarget: () => ({ sources: [{ key: "a" }] }),
      reconcileWorktreeBranches: undefined, enrichWorkerHandoffNav: enrich },
    driver: { send }, sessions: { get: () => null }, probeHandoffGitNav: probe,
  } as unknown as HandlerDeps);
  const pending = handler(old);
  expect(probe).toHaveBeenCalledOnce();
  f.db.run("UPDATE messages SET status='failed' WHERE id=?", id);
  release(e);
  f.ledger.retryMessage(id);
  const next = exit.current(e.workerId)!;
  expect(next.executionId).not.toBe(e.executionId);
  resume();
  await pending;
  await handler(sendAction(id));
  expect(send.mock.calls).toHaveLength(1);
  expect(enrich).toHaveBeenCalledTimes(1);
  expect(sendAction(id).id).not.toBe(old.id);
  expect(sendAction(id).params.executionId).toBe(next.executionId);
  f.ledger.onActionFailed(old, "late");
  expect(f.ledger.getMessage(id)?.status).toBe("queued");
});

it.each(["post", "pm", "router", "wake"] as const)("rejects busy %s and requires an explicit retry", key => {
  const e = ready();
  const input = entries(e);
  const id = input.post("first");
  f.db.run("UPDATE messages SET status='failed' WHERE id=?", id);
  release(e);
  const other = ready(start("second"));
  const snapshot = () => ["messages","actions","worker_resource_holds","worker_turn_timeouts"].map(table => f.db.all(`SELECT * FROM ${table}`));
  const before = snapshot();
  expect(input.post("first")).toBe(id);
  expect(() => input[key]()).toThrow(/资源正忙/);
  expect(() => f.ledger.retryMessage(id)).toThrow(/资源正忙/);
  expect(snapshot()).toEqual(before);
  release(other);
  expect(exit.current(e.workerId)).toEqual(e);
  const sent = input[key]();
  expect(sendAction(sent).params.executionId).not.toBe(e.executionId);
  expect(sendAction(sent).params.executionId).toBe(exit.current(e.workerId)!.executionId);
});

function sandbox(pm = f.pm) {
  vi.spyOn(readiness, "observesUnsandboxed").mockReturnValue(true);
  f.ledger.patchCapabilities({ kind: "pm", pmId: pm.pm.id }, { set: { [COMPUTER_USE_PLUGIN_KEY]: true } });
  const e = start(`approval-${pm.sessionId}`, { vendor: "codex", noOuterSandbox: true, caps: "custom", allow: [COMPUTER_USE] }, pm.sessionId);
  const card = f.ledger.snapshot().pendingSandboxApprovals![0]!;
  return { e, card, approve: () => f.ledger.decideSandboxApproval!(card.id, { clientId: "click", decision: "approve" }) };
}

it("holds an inert brief until approval commits with the claim", () => {
  const { e, approve, card } = sandbox();
  const brief = f.messageOf(e.workerId);
  const inert = () => {
    expect(f.ledger.getMessage(brief)?.status).toBe("stopped");
    expect(f.ledger.snapshot().pendingSandboxApprovals).toContainEqual(card);
    expect(f.db.get("SELECT * FROM worker_resource_holds WHERE worker_id=?", e.workerId)).toBeUndefined();
    expect(f.db.get("SELECT * FROM actions WHERE json_extract(params,'$.workerId')=?", e.workerId)).toBeUndefined();
  };
  inert();
  f.ledger.recoverAfterRestart();
  inert();
  const other = ready(start("second"));
  expect(approve).toThrow(/资源正忙/);
  inert();
  release(other);
  approve();
  expect(f.ledger.getMessage(brief)?.status).toBe("queued");
  ready(e);
});

function grantMarker(id: number, db = f.db) {
  return db.get<{ marker: number | null }>(
    "SELECT json_extract(meta,'$.unconfirmedAppGrant') marker FROM messages WHERE id=(SELECT message_id FROM worker_app_approvals WHERE id=?)", id,
  )!.marker;
}

function appFixture(pm = f.pm) {
  const { e, approve } = sandbox(pm);
  approve();
  ready(e);
  const state = createCodexAppApprovalState();
  const request = (requestKey: string, executionId = e.executionId) => ({
    sessionId: e.sessionId, executionId, vendor: "codex", processKey: state.processKey, requestKey,
    capability: COMPUTER_USE, appId: "com.apple.calculator", appName: "Calculator", riskLevel: "low", warning: null,
  } as const);
  const ask = (key: string, controller = new AbortController(), executionId?: string) =>
    f.ledger.appApprovals.request(request(key, executionId), controller.signal);
  const receive = async (key: string, executionId = e.executionId) => {
    const stdin = new PassThrough();
    await answerCodexAppApproval({ gate: f.ledger.appApprovals, state, request: request(key, executionId), requestId: key, stdin });
    return JSON.parse(stdin.read().toString()).result.action;
  };
  const notices = () => f.db.all("SELECT conversation_id,session_id,status,text FROM messages WHERE text LIKE '%手动续发%'");
  const queued = () => f.db.all<{ id: number }>("SELECT id FROM messages WHERE session_id=? AND status='queued'", e.sessionId);
  const allow = (id: number) => f.ledger.decideAppApproval!(id, { decision: "allow", clientId: "click" });
  const checkNotice = (id: number) => expect(notices()).toEqual([{
    conversation_id: pm.conversation.id, session_id: null, status: null, text: expect.stringContaining(`Worker #${e.workerId} 未恢复（app:${id}）`),
  }]);
  return { e, state, request, ask, receive, allow, notices, queued, checkNotice };
}

it.each(["live", "ended"])("keeps a lawful app decision with a %s request but no execution", async mode => {
  const { e, ask, allow, queued, checkNotice } = appFixture();
  const controller = new AbortController();
  const native = ask("first", controller);
  const id = w.appApprovals.store.listPendingSummaries()[0]!.id;
  if (mode === "ended") controller.abort();
  release(e);
  const other = ready(start("second"));
  expect(allow(id).approval.status).toBe("allowed");
  allow(id);
  expect(await native).toBe(mode === "live" ? "decline" : "cancel");
  expect(queued()).toEqual([]);
  checkNotice(id);
  release(other);
  expect(exit.current(e.workerId)).toEqual(e);
});

it.each(["stale", "mixed", "cancelled", "ended"])("settles %s app waits once without stealing a free slot", async mode => {
  const { e, ask, receive, allow, queued, notices, checkNotice } = appFixture();
  const first = new AbortController();
  const second = new AbortController();
  const a = ask("one", first);
  const b = ask("two", second);
  const id = w.appApprovals.store.listPendingSummaries()[0]!.id;
  release(e);
  if (mode === "ended") { first.abort(); second.abort(); }
  if (mode === "mixed" || mode === "cancelled") {
    const post = entries(e).post();
    f.db.run("UPDATE messages SET status='stopped' WHERE id=?", post);
  }
  const current = exit.current(e.workerId)!;
  const last = new AbortController();
  const c = mode === "mixed" ? receive("three", current.executionId) :
    mode === "cancelled" ? ask("three", last, current.executionId) : undefined;
  if (mode === "cancelled") last.abort();
  const actions = listActions(f.db);
  expect(allow(id).approval.status).toBe("allowed");
  allow(id);
  const answer = mode === "ended" ? "cancel" : "decline";
  expect(await Promise.all([a, b])).toEqual([answer, answer]);
  if (mode === "mixed" || mode === "cancelled") expect(await c).toBe(mode === "mixed" ? "accept" : "cancel");
  if (mode === "ended") {
    expect(queued()).toHaveLength(1);
    const next = exit.current(e.workerId)!;
    expect(next.executionId).not.toBe(e.executionId);
    expect(sendAction(queued()[0]!.id).params.executionId).toBe(next.executionId);
  } else {
    expect(listActions(f.db)).toEqual(actions);
    expect(exit.current(e.workerId)).toEqual(current);
    expect(queued()).toEqual([]);
  }
  if (mode === "stale" || mode === "cancelled") checkNotice(id);
  else expect(notices()).toEqual([]);
});

it.each(["accept", "decline", "closed"])("tracks the last native permission check (%s)", async mode => {
  const { e, state, request, allow, queued, notices, checkNotice } = appFixture();
  const written: string[] = [];
  const stdin = new PassThrough();
  stdin.on("data", line => written.push(JSON.parse(line).result.action));
  if (mode === "closed") stdin.destroy();
  const answer = answerCodexAppApproval({ state, request: request("1"), requestId: 1,
    gate: f.ledger.appApprovals, valid: () => mode !== "decline", stdin });
  const id = w.appApprovals.store.listPendingSummaries()[0]!.id;
  expect(allow(id).approval.status).toBe("allowed");
  await answer;
  expect(written).toEqual(mode === "closed" ? [] : [mode]);
  expect(queued()).toEqual([]);
  if (mode === "accept") expect(notices()).toEqual([]);
  else if (mode === "closed") checkUnknown(id, e.workerId, notices());
  else checkNotice(id);
});

it.each([true, false])("offers only decisions a waiting native request can receive (message present: %s)", async present => {
  const { state, request, allow, notices } = appFixture();
  const written: string[] = [];
  const stdin = new PassThrough();
  stdin.on("data", line => written.push(JSON.parse(line).result.action));
  const answer = answerCodexAppApproval({ state, request: request("1"), requestId: 1, gate: f.ledger.appApprovals, stdin });
  const read = () => f.ledger.waitingCards(f.pm.pm.id, null);
  const offered = () => read().cards.map(card => card.origin === "app" && card.approval.decisions);
  expect(offered()).toEqual([["allow", "deny"]]);
  const card = f.ledger.snapshot().pendingAppApprovals![0]!;
  if (!present) f.db.run("DELETE FROM messages WHERE id = ?", card.messageId);

  const before = read();
  const expected = present ? ["allow", "deny"] : ["deny"];
  expect(offered()).toEqual([expected]);
  expect(f.ledger.snapshot().pendingAppApprovals![0]!.decisions).toEqual(expected);
  if (present) {
    expect(allow(card.id).approval.status).toBe("allowed");
    allow(card.id);
  } else {
    expect(() => allow(card.id)).toThrow(/card not found/);
    expect(() => allow(card.id)).toThrow(/card not found/);
    expect(read()).toEqual(before);
    expect(w.appApprovals.store.getById(card.id)).toMatchObject({ status: "pending", decidedBy: null, decisionClientId: null });
    expect(written).toEqual([]);
    f.ledger.decideAppApproval!(card.id, { decision: "deny", clientId: "no" });
  }
  await answer;
  expect(written).toEqual([present ? "accept" : "decline"]);
  expect(notices()).toEqual([]);
  expect(read().cards).toEqual([]);
  expect(read().seq).toBeGreaterThan(before.seq);
});

it("keeps the offer at deny for a card whose message names another approval", () => {
  const { ask, allow } = appFixture();
  void ask("first");
  const card = f.ledger.snapshot().pendingAppApprovals![0]!;
  f.db.run("UPDATE messages SET meta = json_set(meta, '$.appApprovalRef.approvalId', 99) WHERE id = ?", card.messageId);
  expect(f.ledger.snapshot().pendingAppApprovals![0]!.decisions).toEqual(["deny"]);
  expect(() => allow(card.id)).toThrow(/card not found/);
  expect(w.appApprovals.store.getById(card.id)!.status).toBe("pending");
});

function blockedGrant() {
  const { state, e, allow, queued, notices, request } = appFixture();
  let finish!: (error?: Error) => void;
  let started!: () => void;
  const writing = new Promise<void>(resolve => { started = resolve; });
  const stdin = new Writable({ highWaterMark: 1, write(_chunk, _encoding, callback) { finish = callback; started(); } });
  stdin.on("error", () => {});
  const write = vi.spyOn(stdin, "write");
  const host = {
    row: () => ({ cwd: f.folder }), log: vi.fn(),
    canLaunch: (session: SessionState) => exit.allowed(session.id, "model", session.executionId),
  } as unknown as CodexDriverHost;
  const appApprovals = { state, gate: f.ledger.appApprovals, computerUseServers: ["cua_repl"] };
  const proc = { child: { stdin }, appApprovals, threadId: "t" } as unknown as Proc;
  const st = { id: e.sessionId, executionId: e.executionId, proc } as SessionState;
  const send = (id: number) => answerServerRequest(host, st, proc, id, "mcpServer/elicitation/request", {
    threadId: "t", serverName: "cua_repl", mode: "form",
    _meta: { connector_id: "computer-use", codex_approval_kind: "mcp_tool_call", tool_params: { app: "com.apple.calculator" } },
  });
  send(1);
  const id = w.appApprovals.store.listPendingSummaries()[0]!.id;
  const lines = () => write.mock.calls.map(([line]) => {
    const { id, result } = JSON.parse(String(line));
    return [id, result.action];
  });
  return { state, st, e, stdin, send, id, lines, writing, finish: (err?: Error) => finish(err), click: () => allow(id), queued, notices, request };
}

it.each(["success", "error", "close", "cancel", "exit", "timeout", "shutdown"])("keeps a blocked grant through replay until %s", async mode => {
  if (mode === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { e, state, stdin, send, id, lines, writing, finish, click, queued, notices } = blockedGrant();
  const actions = listActions(f.db);
  expect(click().approval.status).toBe("allowed");
  click();
  await writing;
  expect(f.db.inTransaction).toBe(false);
  expect(grantMarker(id)).toBe(id);
  send(1);
  click();
  expect(grantMarker(id)).toBe(id);
  expect(notices()).toEqual([]);
  expect(lines()).toEqual([[1, "accept"]]);
  if (mode === "close") stdin.destroy();
  if (mode === "cancel") state.waits.get("1")!.abort();
  if (mode === "exit") f.ledger.appApprovals.processEnded(e.sessionId, state.processKey);
  if (mode === "timeout") vi.advanceTimersByTime(APP_APPROVAL_WAIT_MAX_MS);
  if (mode === "shutdown") f.ledger.close();
  if (mode === "success" || mode === "error") finish(mode === "error" ? new Error("late write error") : undefined);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(state.waits.size).toBe(0);
  expect(stdin.listenerCount("close")).toBe(0);
  expect(grantMarker(id)).toBe(mode === "shutdown" ? id : null);
  if (mode !== "success" && mode !== "error") finish();
  if (mode !== "shutdown") click();
  if (mode === "success" || mode === "shutdown") expect(notices()).toEqual([]);
  else checkUnknown(id, e.workerId, notices());
  expect(lines()).toEqual([[1, "accept"]]);
  expect(queued()).toEqual([]);
  expect(listActions(f.db)).toEqual(actions);
  expect(exit.current(e.workerId)).toEqual(e);
  if (mode === "shutdown") restartGrantTwice(e, id, true);
});

it.each(["first", "second", "neither"])("aggregates two writes when %s confirms the grant", async confirmed => {
  const { e, state, id, send, click, lines, notices, finish, writing, queued } = blockedGrant();
  send(2);
  click();
  await writing;
  expect(lines()).toEqual([[1, "accept"], [2, "accept"]]);
  if (confirmed !== "first") state.waits.get("1")!.abort();
  finish();
  click();
  expect(grantMarker(id)).toBe(confirmed === "first" ? null : id);
  expect(notices()).toEqual([]);
  finish(confirmed === "second" ? undefined : new Error("late error"));
  await new Promise<void>(resolve => setImmediate(resolve));
  click();
  expect(grantMarker(id)).toBeNull();
  expect(state.waits.size).toBe(0);
  expect(queued()).toEqual([]);
  if (confirmed === "neither") checkUnknown(id, e.workerId, notices());
  else expect(notices()).toEqual([]);
  expect(lines()).toEqual([[1, "accept"], [2, "accept"]]);
});

it("drops a revoked grant when the Worker ends before the write callback", async () => {
  const { e, id, click, finish, writing, notices, lines } = blockedGrant();
  click();
  await writing;
  expect(grantMarker(id)).toBe(id);
  f.hub("worker.end", { workerId: e.workerId });
  expect(w.appApprovals.store.getById(id)?.status).toBe("revoked");
  expect(grantMarker(id)).toBeNull();
  finish(new Error("late error"));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(notices()).toEqual([]);
  expect(lines()).toEqual([[1, "accept"]]);
});

it("checks the original execution after commit even if its replacement can launch", async () => {
  const { st, e, id, click, lines, notices, finish, writing } = blockedGrant();
  click();
  release(e);
  entries(e).post();
  st.executionId = exit.current(e.workerId)!.executionId;
  expect(st.executionId).not.toBe(e.executionId);
  expect(exit.allowed(st.id, "model", st.executionId)).toBe(true);
  await writing;
  finish();
  expect(lines()).toEqual([[1, "decline"]]);
  expect(grantMarker(id)).toBeNull();
  expect(notices()).toHaveLength(1);
});

it("keeps same-app decisions and manual notices in the originating PM conversation", async () => {
  const pm = f.ledger.createPm({ name: "Other", persona: "", vendor: "claude" });
  const folder = join(f.root, "other");
  mkdirSync(folder);
  f.ledger.hubCall(pm.sessionId, "project.create", { folder });
  const other = appFixture(pm);
  const old = other.ask("same");
  const id = w.appApprovals.store.listPendingSummaries()[0]!.id;
  release(other.e);
  const local = appFixture();
  const live = local.receive("same");
  const localId = w.appApprovals.store.listPendingSummaries()[0]!.id;
  expect(other.allow(id).approval.pmId).toBe(pm.pm.id);
  expect(await old).toBe("decline");
  expect(w.appApprovals.store.getById(localId)?.status).toBe("pending");
  expect(local.allow(localId).approval.pmId).toBe(f.pm.pm.id);
  expect(await live).toBe("accept");
  other.checkNotice(id);
  expect([...local.queued(), ...other.queued()]).toEqual([]);
});

it("handles cancellation between the decision and delivery without waking a Worker", async () => {
  const { ask, allow, checkNotice, queued } = appFixture();
  const controller = new AbortController();
  const native = ask("cancel", controller);
  const id = w.appApprovals.store.listPendingSummaries()[0]!.id;
  const settle = w.messages.settleAskIn;
  vi.spyOn(w.messages, "settleAskIn").mockImplementationOnce((p, message, result) => {
    settle(p, message, result);
    p.after.push(() => controller.abort());
  });
  allow(id);
  expect(await native).toBe("cancel");
  expect(queued()).toEqual([]);
  checkNotice(id);
});

it("does not publish approval side effects before commit or on a late decision", async () => {
  const { e, ask, allow, notices, queued } = appFixture();
  const controller = new AbortController();
  const native = ask("rollback", controller);
  const { store, broker } = w.appApprovals;
  const id = store.listPendingSummaries()[0]!.id;
  release(e);
  vi.spyOn(w.messages, "settleAskIn").mockImplementationOnce(() => { throw new Error("rollback"); });
  expect(() => allow(id)).toThrow("rollback");
  expect(store.getById(id)?.status).toBe("pending");
  controller.abort();
  expect(await native).toBe("cancel");
  expect(notices()).toEqual([]);
  broker.processEnded(e.sessionId, store.getById(id)!.processKey);
  expect(() => allow(id)).toThrow(/already ended/);
  expect(queued()).toEqual([]);
  expect(notices()).toEqual([]);
});

function failManualNotice() {
  f.db.exec(`CREATE TEMP TRIGGER fail_notice BEFORE INSERT ON messages WHEN NEW.text LIKE '%手动续发%'
    BEGIN SELECT RAISE(ABORT,'injected_notice_write_failure'); END;`);
  return () => f.db.exec("DROP TRIGGER fail_notice");
}

it("rolls back an ineligible grant with its manual notice and settles only on retry", async () => {
  const { e, ask, allow, queued, notices, checkNotice } = appFixture();
  const native = ask("first");
  const { store, broker } = w.appApprovals;
  const card = store.listPendingSummaries()[0]!;
  release(e);
  const other = ready(start("second"));
  const restore = failManualNotice();
  expect(() => allow(card.id)).toThrow("injected_notice_write_failure");
  expect(store.getById(card.id)?.status).toBe("pending");
  expect(f.ledger.getMessage(card.messageId!)?.meta).not.toHaveProperty("answered");
  expect(broker.recipients(card.id)).toBe("ineligible");
  expect(notices()).toEqual([]);
  restore();
  expect(allow(card.id).approval.status).toBe("allowed");
  expect(await native).toBe("decline");
  allow(card.id);
  checkNotice(card.id);
  expect(queued()).toEqual([]);
  expect(exit.current(other.workerId)).toEqual(other);
});

it("never writes a native grant until its recovery marker commits", async () => {
  const { state, request, allow, notices } = appFixture();
  const writes: Array<[string, boolean]> = [];
  const stdin = new PassThrough();
  stdin.on("data", line => writes.push([JSON.parse(line).result.action, f.db.inTransaction]));
  const native = answerCodexAppApproval({
    gate: f.ledger.appApprovals, state, request: request("1"), requestId: 1, stdin,
  });
  const { store } = w.appApprovals;
  const card = store.listPendingSummaries()[0]!;
  f.db.exec(`CREATE TEMP TRIGGER fail_marker BEFORE UPDATE OF meta ON messages
    WHEN json_extract(NEW.meta,'$.unconfirmedAppGrant') IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'injected_marker_failure'); END;`);
  expect(() => allow(card.id)).toThrow("injected_marker_failure");
  expect(store.getById(card.id)?.status).toBe("pending");
  expect(writes).toEqual([]);
  f.db.exec("DROP TRIGGER fail_marker");
  allow(card.id);
  await native;
  allow(card.id);
  expect(writes).toEqual([["accept", false]]);
  expect(notices()).toEqual([]);
});

function checkUnknown(id: number, workerId: number, rows: unknown[]) {
  expect(rows).toEqual([{
    conversation_id: f.pm.conversation.id, session_id: null, status: null,
    text: expect.stringMatching(new RegExp(`Worker #${workerId}.*app:${id}.*无法核实.*手动续发`)),
  }]);
  expect(JSON.stringify(rows)).not.toMatch(/未恢复|未收到|无人收到/);
}

function restartGrantTwice(e: exits.Execution, id: number, unknown: boolean) {
  const paths = { stateDir: f.root, dbFile: join(f.root, "grant.sqlite") };
  f.db.run("VACUUM INTO ?", paths.dbFile);
  for (let boot = 1; boot <= 2; boot++) {
    const { db } = openStore(paths);
    const ledger = createLedger(db, { pmHomeRoot: join(f.root, "pm"), userHome: f.root });
    try {
      ledger.recoverAfterRestart();
      expect(grantMarker(id, db)).toBeNull();
      expect(db.get("SELECT status FROM worker_app_approvals WHERE id=?", id)).toEqual({ status: "revoked" });
      expect(() => ledger.decideAppApproval!(id, { decision: "allow", clientId: "click" })).toThrow(/ended/);
      const rows = db.all("SELECT conversation_id,session_id,status,text FROM messages WHERE text LIKE '%手动续发%'");
      if (unknown) checkUnknown(id, e.workerId, rows);
      else expect(rows).toEqual([]);
      expect(db.all("SELECT id FROM messages WHERE session_id=? AND status='queued'", e.sessionId)).toEqual([]);
      expect(db.get("SELECT execution_id FROM worker_resource_holds")).toEqual({ execution_id: e.executionId });
    } finally {
      ledger.close();
      db.close();
    }
  }
}

it.each(["retry", "restart", "sent", "mixed"])("recovers a committed native grant once after %s", async mode => {
  const { e, state, request, allow, queued, notices } = appFixture();
  const writes: string[] = [];
  const stdin = new PassThrough();
  stdin.on("data", line => {
    writes.push(JSON.parse(line).result.action);
    if (mode === "sent") {
      f.db.exec(`CREATE TEMP TRIGGER fail_ack BEFORE UPDATE OF meta ON messages
        BEGIN SELECT RAISE(ABORT,'injected_ack_failure'); END;`);
    }
  });
  const send = (key: string, valid: boolean) => answerCodexAppApproval({
    gate: f.ledger.appApprovals, state, request: request(key), requestId: key, valid: () => valid, stdin,
  });
  const first = send("one", mode === "sent" || mode === "mixed");
  const second = mode === "mixed" ? send("two", false) : undefined;
  const card = w.appApprovals.store.listPendingSummaries()[0]!;
  const restore = failManualNotice();
  const actions = listActions(f.db);
  expect(allow(card.id).approval.status).toBe("allowed");
  await Promise.all([first, second]);
  const expected = mode === "mixed" ? ["accept", "decline"] : [mode === "sent" ? "accept" : "decline"];
  expect(writes).toEqual(expected);
  expect(notices()).toEqual([]);
  expect(f.ledger.getMessage(card.messageId!)?.meta).not.toHaveProperty("unconfirmedAppGrant");
  expect(grantMarker(card.id)).toBe(mode === "mixed" ? null : card.id);
  if (mode === "retry") {
    expect(() => allow(card.id)).toThrow("injected_notice_write_failure");
    expect(w.appApprovals.store.getById(card.id)?.status).toBe("allowed");
    expect(notices()).toEqual([]);
  }
  restore();
  if (mode === "sent") f.db.exec("DROP TRIGGER fail_ack");
  if (mode === "retry" || mode === "mixed") {
    expect(allow(card.id).approval.status).toBe("allowed");
    allow(card.id);
    if (mode === "retry") checkUnknown(card.id, e.workerId, notices());
    else expect(notices()).toEqual([]);
  }
  expect(writes).toEqual(expected);
  expect(queued()).toEqual([]);
  expect(listActions(f.db)).toEqual(actions);
  restartGrantTwice(e, card.id, mode !== "mixed");
});

it.each([true, false])("handles an uncertain native write with a second recipient, accepted=%s", async accepted => {
  const { e, state, request, allow, notices, queued } = appFixture();
  const writes: string[] = [];
  const stdin = new PassThrough();
  stdin.on("data", line => writes.push(JSON.parse(line).result.action));
  vi.spyOn(stdin, "write").mockImplementationOnce(line => {
    writes.push(JSON.parse(String(line)).result.action);
    throw new Error("uncertain write");
  });
  const answer = (key: string, valid: boolean) => answerCodexAppApproval({
    gate: f.ledger.appApprovals, state, request: request(key), requestId: key, valid: () => valid, stdin,
  });
  const pending = [answer("1", true), answer("2", accepted)];
  const id = w.appApprovals.store.listPendingSummaries()[0]!.id;
  expect(allow(id).approval.status).toBe("allowed");
  await Promise.all(pending);
  allow(id);
  expect(writes).toEqual(["accept", accepted ? "accept" : "decline"]);
  expect(queued()).toEqual([]);
  if (accepted) expect(notices()).toEqual([]);
  else checkUnknown(id, e.workerId, notices());
});

it("resumes shared failures in Worker order and records the losing original input", () => {
  const first = ready(start("one", { vendor: "agy" }));
  release(first);
  const folder = join(f.root, "other");
  mkdirSync(folder);
  const pm = f.ledger.createPm({ name: "Other", persona: "", vendor: "claude" });
  f.ledger.hubCall(pm.sessionId, "project.create", { folder });
  const second = ready(start("two", { vendor: "agy" }, pm.sessionId));
  release(second);
  const failure = (e: exits.Execution) => {
    const id = f.messageOf(e.workerId);
    f.db.run("UPDATE messages SET status='failed' WHERE id=?", id);
    return id;
  };
  const a = failure(first);
  const b = failure(second);
  const card = f.db.run("INSERT INTO user_blockers(kind,vendor,device,status,created_at,updated_at) VALUES('vendor_signed_out','agy','test','open',1,1)").lastInsertRowid;
  for (const [e, id] of [[second, b], [first, a]] as const) {
    f.db.run("INSERT INTO user_blocker_workers(blocker_id,worker_id,message_ids_json) VALUES(?,?,?)", card, e.workerId, JSON.stringify([id]));
  }
  vi.spyOn(w.ctx, "vendorAvailability").mockReturnValue("available");
  expect(f.ledger.recheckUserBlocker!(card).resolved).toBe(true);
  expect(f.ledger.getMessage(a)?.status).toBe("queued");
  expect(f.ledger.getMessage(b)?.status).toBe("failed");
  expect(f.db.all("SELECT worker_id FROM worker_resource_holds")).toEqual([{ worker_id: first.workerId }]);
  expect(f.db.all("SELECT text FROM messages WHERE text LIKE ? AND status IS NULL", `%blocker:${card}%#${b}%手动续发%`)).toHaveLength(1);
  expect(f.ledger.recheckUserBlocker!(card).resolved).toBe(true);
});

it("checks ownership again after registration immediately before go", async () => {
  const e = ready();
  const launch = exit.bind(e.sessionId, "model", e.executionId)!;
  const attempt = () => launch.start({ command: "fixture", args: [], env: {}, cwd: f.folder, mode: "session" });
  await expect(attempt()).rejects.toThrow("ENOENT");
  expect(go).toHaveBeenCalledTimes(1);
  const prepare = evidence.prepare;
  vi.spyOn(evidence, "prepare").mockImplementationOnce(target => {
    const ticket = prepare(target)!;
    return { ...ticket, register() {
      const ok = ticket.register();
      expect(ok).toBe(true);
      vi.mocked(readiness.historyCovered).mockReturnValue(false);
      return ok;
    } };
  });
  await expect(attempt()).rejects.toThrow(/launch denied/);
  expect(go).toHaveBeenCalledTimes(1);
  await exit.shutdown();
  expect(f.db.all("SELECT * FROM worker_pending_launches")).toEqual([]);
});

it("blocks stale pump, requeue, and launch bindings after same-session renewal", async () => {
  const e = ready();
  const sid = e.sessionId;
  const id = entries(e).post();
  class Driver extends ClaudeDriver {
    delay() {
      const st = this.deliveryState(sid, e.executionId, [id]);
      st.pending.push({ messageIds: [id], source: "user", text: "old", prefixes: [], resend: false });
      return () => this.pump(st);
    }
  }
  const prepareLaunch = vi.fn(async () => { throw new Error("Reached prepare"); });
  const options = { workerExit: exit, store: createSessionStore(f.db), executablePath: "unused", prepareLaunch };
  const driver = new Driver(options);
  const pump = driver.delay();
  const bound = exit.bind(sid, "model", e.executionId)!;
  expect(bound.valid()).toBe(true);
  f.db.run("UPDATE messages SET status='failed' WHERE id=?", id);
  release(e);
  f.ledger.retryMessage(id);
  const next = exit.current(e.workerId)!;
  expect(bound.valid()).toBe(false);
  expect(exit.bind(sid, "model")!.valid()).toBe(false);
  expect(exit.bind(sid, "model", e.executionId)!.valid()).toBe(false);
  await pump();
  await expect(driver.start(sid, e.executionId)).rejects.toThrow(/blocked/);
  await expect(driver.start(sid)).rejects.toThrow(/blocked/);
  expect(prepareLaunch).not.toHaveBeenCalled();
  await expect(driver.start(sid, next.executionId)).rejects.toThrow(/Reached prepare/);
  expect(prepareLaunch).toHaveBeenCalledOnce();
  f.db.run("UPDATE messages SET status='delivered' WHERE id=?", id);
  for (const executionId of [undefined, e.executionId, next.executionId]) {
    f.emit(e.workerId, { type: "message.requeued", messageIds: [id], at: f.now(), executionId });
    expect(f.ledger.getMessage(id)?.status).toBe(executionId === next.executionId ? "queued" : "delivered");
  }
});

it("does not rerun legacy inputs on either restart", () => {
  const e = ready();
  const ids = ["queued", "delivered", "processing"].map(status => {
    const id = entries(e).post(status);
    f.db.run("UPDATE messages SET status=?,meta=NULL WHERE id=?", status, id);
    return id;
  });
  f.db.run("UPDATE actions SET params=json_remove(params,'$.executionId') WHERE type='session.send'");
  const paths = { stateDir: f.root, dbFile: join(f.root, "restart.sqlite") };
  f.db.run("VACUUM INTO ?", paths.dbFile);
  for (let boot = 1; boot <= 2; boot++) {
    const { db } = openStore(paths);
    const ledger = createLedger(db, { pmHomeRoot: join(f.root, "pm"), userHome: f.root });
    try {
      const recovered = ledger.recoverAfterRestart();
      expect(recovered.resentMessageIds).toEqual([]);
      for (const id of ids) expect(ledger.getMessage(id)?.status).toBe("stopped");
      expect(db.get("SELECT execution_id FROM worker_resource_holds")).toEqual({ execution_id: e.executionId });
    } finally {
      ledger.close();
      db.close();
    }
  }
});

it("checks the target port and does not reserve on replay, rewind or stop", async () => {
  const e = ready();
  const port = createLocalTargetPort({ deviceId: "local", deviceName: "test", ledger: f.ledger });
  const forward = (clientId: string) => port.executeOp({ kind: "worker.send", clientId, workerId: e.workerId, text: "forward" });
  const sent = await forward("first");
  const id = entries(e).post();
  f.db.run("UPDATE messages SET status='stopped' WHERE session_id=? AND status='queued'", e.sessionId);
  release(e);
  const other = ready(start("second"));
  await expect(forward("first")).resolves.toEqual(sent);
  await expect(forward("retry")).rejects.toMatchObject({ code: "conflict" });
  release(other);
  const conversationId = workers.workerRow(w, e.workerId)!.worker_conversation_id;
  expect(f.ledger.rewindLastUserMessage(conversationId)?.id).toBe(id);
  f.ledger.requestStop(conversationId);
  f.hub("worker.end", { workerId: e.workerId });
  expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
});

it("does not authorize an old checkout or callback with the next execution", async () => {
  const e = start();
  const action = listActions(f.db).find(a => a.type === "worktree.create")!;
  if (action.type !== "worktree.create") throw new Error("Missing checkout");
  expect(action.params.executionId).toBe(e.executionId);
  const task = f.ledger.getWorktreeTask(e.workerId)!;
  const addWorktree = vi.fn(async () => ({ baseCommit: "abc" }));
  let finish!: () => void;
  const handler = createWorktreeCreateHandler({
    workerExit: exit, ledger: { ...f.ledger, getWorktreeTask: () => ({ ...task, setupCommand: "run" }) },
    addWorktree, setupLogPath: () => "unused",
    setup: { start: (job: Parameters<WorktreeHandlerDeps["setup"]["start"]>[0]) => {
      finish = () => job.onDone({ kind: "ok", command: "run", timeoutMs: 0, durationMs: 1, tail: "", exitCode: 0, signal: null, error: null, logPath: "unused", logError: null });
      return true;
    } },
  } as unknown as WorktreeHandlerDeps);
  await handler(action);
  expect(addWorktree).toHaveBeenCalledOnce();
  release(e);
  const next = w.write(p => exit.admit(p, e.sessionId));
  expect(next).not.toBe(e.executionId);
  await handler(action);
  finish();
  expect(addWorktree).toHaveBeenCalledOnce();
  expect(f.ledger.getWorktreeTask(e.workerId)).not.toBeNull();
  expect(f.ledger.getMessage(f.messageOf(e.workerId))?.status).toBe("stopped");
  expect(listActions(f.db).filter(a => a.type === "session.start")).toEqual([]);
});

it("does not carry a rider or unbound input across executions", () => {
  const e = ready();
  f.emit(e.workerId, { type: "agent.tool", name: "Edit", uuid: "edit", toolUseId: "edit", input: {}, at: f.now(), executionId: e.executionId });
  const rider = listActions(f.db).find(a => a.type === "session.send" && a.params.rider);
  if (rider?.type !== "session.send") throw new Error("Missing rider");
  expect(rider.params.executionId).toBe(e.executionId);
  const old = entries(e).post();
  f.db.run("UPDATE messages SET meta=NULL WHERE id=?", old);
  release(e);
  const next = entries(e).pm();
  expect(f.ledger.getMessage(rider.params.messageId)?.status).toBe("stopped");
  expect(f.ledger.getMessage(old)?.status).toBe("stopped");
  expect(f.ledger.getMessage(next)?.status).toBe("queued");
  expect(sendAction(next).params.executionId).not.toBe(e.executionId);
});

it("requires an explicit origin even when the message has a valid binding", async () => {
  const e = ready();
  const id = entries(e).post();
  const action = sendAction(id);
  const params = { ...action.params, executionId: undefined };
  expect(() => w.write(p => w.enqueue(p, { type: "session.send", params }))).toThrow(/执行状态/);
  f.db.run("UPDATE actions SET params=json_remove(params,'$.executionId') WHERE id=?", action.id);
  const send = vi.fn();
  const handler = createSessionSendHandler({ ledger: f.ledger, driver: { send }, workerExit: exit } as unknown as HandlerDeps);
  expect(await handler({ ...action, params })).toEqual({ kind: "done", skipped: true });
  expect(send).not.toHaveBeenCalled();
  expect(f.ledger.getMessage(id)?.status).toBe("stopped");
});

it.each(["error", "later"])("retires a running send on a late %s without touching its replacement", async mode => {
  const e = ready();
  const id = entries(e).post();
  const old = sendAction(id);
  let resume!: () => void;
  const barrier = new Promise<void>(resolve => { resume = resolve; });
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const executor = createActionExecutor(f.db, f.ledger, { now: f.now, checkAction: exit.gate.checkAction });
  executor.register("session.send", async () => {
    enter();
    await barrier;
    if (mode === "error") throw new Error("late failure");
    return { kind: "later", delayMs: 100 };
  });
  executor.start();
  try {
    await entered;
    f.db.run("UPDATE messages SET status='failed' WHERE id=?", id);
    release(e);
    f.ledger.retryMessage(id);
  } finally {
    resume();
    await executor.stop();
  }
  expect(listActions(f.db).find(a => a.id === old.id)?.status).toBe("done");
  expect(sendAction(id).status).toBe("pending");
  expect(f.ledger.getMessage(id)?.status).toBe("queued");
});

it("keeps names local, rejects unauthorized sends and leaves ordinary work unbound", async () => {
  const e = ready();
  const db = openTestDb();
  const runtime = createWorkerExit(db, () => { throw new Error("Unexpected launch"); });
  const peer = workerOpsFixture({ workerExit: runtime }, db);
  try {
    const args = { title: "Peer", task: "Inspect", slot: "lab", requestId: "first" };
    const result = peer.ledger.hubCall(peer.pm.sessionId, "worker.start", args, {
      dispatchScope: peer.ledger.inspectDispatch!(peer.pm.sessionId, args),
      workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false },
    });
    const remote = runtime.current(result.data.worker.id)!;
    expect(remote.executionId).not.toBe(e.executionId);
    expect(runtime.allowed(remote.sessionId, undefined, remote.executionId)).toBe(true);
    expect(exit.allowed(e.sessionId, undefined, e.executionId)).toBe(true);
    const ordinary = f.hub("worker.start", { noWorktree: true, title: "Plain", task: "Run" }).data.worker;
    const id = f.hub("worker.send", { workerId: ordinary.id, text: "Continue" }).data.messageId;
    expect(sendAction(id).params).not.toHaveProperty("executionId");
    expect(f.db.all("SELECT worker_id FROM worker_resource_requests")).toEqual([{ worker_id: e.workerId }]);
    release(e);
    const stranger = f.ledger.createPm({ name: "Stranger", persona: "", vendor: "claude" });
    expect(() => f.ledger.hubCall(stranger.sessionId, "worker.send", { workerId: e.workerId, text: "no" })).toThrow();
    expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
  } finally {
    await runtime.close();
    await peer.close();
  }
});

it("rejects unobserved no-outer-sandbox launches before any provisional claim", () => {
  f.ledger.patchCapabilities({ kind: "pm", pmId: f.pm.pm.id }, { set: { [COMPUTER_USE_PLUGIN_KEY]: true } });
  expect(() => start("blocked", { vendor: "codex", noOuterSandbox: true, caps: "custom", allow: [COMPUTER_USE] })).toThrow(/系统沙箱/);
  expect(f.db.all("SELECT * FROM worker_resource_requests")).toEqual([]);
  expect(f.db.all("SELECT * FROM workers")).toEqual([]);
});

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function connectCodex() {
  const store = createSessionStore(f.db);
  const options = { workerExit: exit, store, executablePath: "unused", prepareLaunch: async () => { throw Error("Unexpected launch"); },
    onSessionQuiescent: (id: number) => f.ledger.onSessionQuiescent!(id) };
  const driver = new CodexDriver(options);
  exit.setDriver(createMultiVendorDriver({ store, drivers: { codex: driver } }));
  return driver;
}

it("holds through the last native write even when the first clears the card", async () => {
  const { e, id, send, click, writing, finish } = blockedGrant();
  connectCodex();
  send(2);
  exit.recheck(e.sessionId);
  await flush();
  expect(exit.read(e)).toEqual({ state: "busy", reason: "open" });
  click();
  await writing;
  finish();
  await flush();
  expect(grantMarker(id)).toBeNull();
  exit.recheck(e.sessionId);
  await flush();
  expect(exit.read(e)).toEqual({ state: "busy", reason: "open" });
  finish();
  await flush();
  expect(exit.read(e).state).toBe("confirmed");
  expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
});

it.each(["success", "error", "close", "cancel", "exit", "revoke", "shutdown"])("holds through a cached approval write until %s", async mode => {
  const { e, id, state, stdin, send, click, lines, writing, finish, queued, notices } = blockedGrant();
  const driver = connectCodex();
  const acquire = vi.spyOn(driver, "acquireSessionExclusive");
  const actions = listActions(f.db);
  click();
  await writing;
  send(2);
  await flush();
  expect(grantMarker(id)).toBe(id);
  expect(lines()).toEqual([[1, "accept"], [2, "accept"]]);
  finish();
  await flush();
  expect(grantMarker(id)).toBeNull();
  expect(stdin.writableNeedDrain).toBe(true);
  exit.recheck(e.sessionId);
  await flush();
  expect(exit.read(e)).toEqual({ state: "busy", reason: "open" });
  expect(() => start("rival")).toThrow(/正忙/);
  expect(acquire).not.toHaveBeenCalled();
  expect(state.writes.size).toBe(1);
  send(2);
  if (mode === "success" || mode === "error") finish(mode === "error" ? new Error("write failed") : undefined);
  if (mode === "close") stdin.destroy();
  if (mode === "cancel") state.waits.get("2")!.abort();
  if (mode === "exit") f.ledger.appApprovals.processEnded(e.sessionId, state.processKey);
  if (mode === "revoke") f.hub("worker.end", { workerId: e.workerId });
  if (mode === "shutdown") f.ledger.close();
  await flush();
  expect(state.waits.size).toBe(0);
  expect(state.writes.size).toBe(0);
  expect(stdin.listenerCount("close")).toBe(0);
  if (mode !== "success" && mode !== "error") finish();
  await flush();
  expect(lines()).toEqual([[1, "accept"], [2, "accept"]]);
  expect(queued()).toEqual([]);
  expect(notices()).toEqual([]);
  if (mode !== "revoke") expect(listActions(f.db)).toEqual(actions);
  if (mode === "shutdown" || mode === "revoke") {
    expect(exit.read(e).state).toBe("busy");
  } else {
    expect(acquire).toHaveBeenCalledOnce();
    expect(exit.read(e).state).toBe("confirmed");
    expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
  }
});

it("does not count a cached approval as the first grant receipt", async () => {
  const { e, state, id, click, writing, finish, notices, queued, request } = blockedGrant();
  click();
  await writing;
  const other = createCodexAppApprovalState();
  const stdin = new PassThrough();
  await answerCodexAppApproval({ gate: f.ledger.appApprovals, state: other,
    request: { ...request("2"), processKey: other.processKey }, requestId: 2, stdin });
  expect(JSON.parse(stdin.read().toString()).result.action).toBe("accept");
  f.ledger.appApprovals.processEnded(e.sessionId, other.processKey);
  click();
  expect(state.writes.size).toBe(1);
  expect(grantMarker(id)).toBe(id);
  finish(new Error("first failed"));
  await flush();
  checkUnknown(id, e.workerId, notices());
  expect(queued()).toEqual([]);
});

it("declines a cached approval superseded before the native write", async () => {
  const { e, st, state, click, writing, finish, send, notices, lines } = blockedGrant();
  click();
  await writing;
  finish();
  await flush();
  send(2);
  expect(w.appApprovals.broker.busy(e.workerId)).toBe(true);
  release(e);
  const next = entries(e).pm();
  st.executionId = exit.current(e.workerId)!.executionId;
  await flush();
  expect(lines()).toEqual([[1, "accept"], [2, "decline"]]);
  finish();
  expect(state.waits.size).toBe(0);
  expect(w.appApprovals.broker.busy(e.workerId)).toBe(false);
  expect(notices()).toEqual([]);
  expect(sendAction(next).params.executionId).toBe(st.executionId);
  expect(st.executionId).not.toBe(e.executionId);
});

it("protects an archived directory until end cleanup and keeps unrelated legacy sources", async () => {
  const { e, handle, action } = endFixture();
  exit.recheck(e.sessionId);
  await flush();
  expect(exit.read(e).state).toBe("confirmed");
  f.db.run("INSERT INTO worker_resource_holds(slot,legacy_source) VALUES('lab','older')");
  f.ledger.archivePm(f.pm.pm.id);
  const purge = () => f.ledger.purgeExpiredArchivedPms(f.now() + PM_ARCHIVE_RETENTION_MS);
  expect(purge()).toEqual([]);
  await handle(action());
  expect(purge()).toEqual([f.pm.pm.id]);
  expect(f.db.all("SELECT * FROM worker_resource_requests")).toEqual([]);
  expect(f.db.all("SELECT legacy_source FROM worker_resource_holds")).toEqual([{ legacy_source: "older" }]);
});

it("retains the original claim for input accepted while the driver yields its process", async () => {
  const { e, vendor } = endFixture();
  const close = vendor.closing();
  exit.recheck(e.sessionId);
  await flush();
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(true);
  expect(f.db.inTransaction).toBe(false);
  const id = entries(e).post();
  close();
  await flush();
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(false);
  expect(exit.allowed(e.sessionId, "model", e.executionId)).toBe(true);
  expect(sendAction(id).params.executionId).toBe(e.executionId);
  expect(f.ledger.getMessage(id)?.status).toBe("queued");
  expect(() => start("rival")).toThrow(/正忙/);
});

function blockRelease() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const failure = vi.spyOn(console, "error").mockImplementation(() => {});
  f.db.exec("CREATE TEMP TRIGGER fail_release BEFORE DELETE ON worker_resource_holds BEGIN SELECT RAISE(ABORT,'no_release'); END");
  return { failure, restore: () => f.db.exec("DROP TRIGGER fail_release") };
}

it("rechecks the live lease inside the transaction and rolls back a rejected delete", async () => {
  const { e, vendor } = endFixture();
  const check = vendor.workerSessionClosed.bind(vendor);
  let checkedInTransaction = false;
  const closed = vi.spyOn(vendor, "workerSessionClosed").mockImplementation((id, ended) => {
    const held = check(id, ended);
    if (held && f.db.inTransaction) checkedInTransaction = true;
    return held;
  });
  const { failure, restore } = blockRelease();
  exit.recheck(e.sessionId);
  await flush();
  expect(checkedInTransaction).toBe(true);
  expect(failure).toHaveBeenCalledWith("Worker release failed", expect.objectContaining({ message: expect.stringContaining("no_release") }));
  expect(exit.read(e)).toEqual({ state: "busy", reason: "draining" });
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(true);
  expect(f.db.get("SELECT execution_id FROM worker_resource_holds")).toEqual({ execution_id: e.executionId });
  expect(() => start("rival")).toThrow(/正忙/);
  vi.advanceTimersByTime(WORKER_RELEASE_RETRY_MS);
  await flush();
  vi.advanceTimersByTime(WORKER_RELEASE_RETRY_MS);
  await flush();
  expect(failure).toHaveBeenCalledTimes(2);
  expect(exit.read(e)).toEqual({ state: "busy", reason: "draining" });
  const calls = closed.mock.calls.length;
  restore();
  exit.recheck(e.sessionId);
  await flush();
  expect(closed.mock.calls.length).toBeGreaterThan(calls);
  expect(exit.read(e).state).toBe("confirmed");
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(false);
  expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
});

it.each(["idle", "ended"])("recovers a rolled-back %s release without a new event", async mode => {
  const { e, handle, stop, remove, ended, reap, vendor, sessionTmp } = endFixture();
  const dir = sessionTmp.allocate(e.sessionId);
  const { failure, restore } = blockRelease();
  if (mode === "ended") await handle(stop());
  else exit.recheck(e.sessionId);
  await flush();
  expect(failure).toHaveBeenCalledOnce();
  expect(exit.read(e)).toEqual({ state: "busy", reason: "draining" });
  expect(remove).not.toHaveBeenCalled();
  expect(existsSync(dir)).toBe(true);
  expect(f.ledger.isWorkerCleanable(e.workerId)).toBe(false);
  expect(() => start("rival")).toThrow(/正忙/);
  const actions = listActions(f.db);
  restore();
  vi.advanceTimersByTime(WORKER_RELEASE_RETRY_MS);
  await flush();
  expect(exit.read(e).state).toBe("confirmed");
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(false);
  expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
  exit.recheck(e.sessionId);
  await flush();
  for (const effect of [remove, ended, reap]) expect(effect).toHaveBeenCalledTimes(mode === "ended" ? 1 : 0);
  await remove.mock.results[0]?.value;
  expect(existsSync(dir)).toBe(mode === "idle");
  expect(listActions(f.db)).toEqual(actions);
  expect(start("rival").workerId).not.toBe(e.workerId);
});

it("retains the failed idle lease through rollback and resumes only committed input", async () => {
  const { e, vendor } = endFixture();
  const { restore } = blockRelease();
  exit.recheck(e.sessionId);
  await flush();
  const fence = () => f.db.get("SELECT fence FROM worker_executions WHERE worker_id=?", e.workerId);
  const before = fence();
  const actions = listActions(f.db);
  f.db.exec("CREATE TEMP TRIGGER fail_input BEFORE INSERT ON actions BEGIN SELECT RAISE(ABORT,'no_input'); END");
  expect(() => entries(e).pm()).toThrow(/no_input/);
  expect(fence()).toEqual(before);
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(true);
  expect(listActions(f.db)).toEqual(actions);
  f.db.exec("DROP TRIGGER fail_input");
  const id = entries(e).post();
  expect(fence()).not.toEqual(before);
  restore();
  vi.advanceTimersByTime(WORKER_RELEASE_RETRY_MS);
  await flush();
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(false);
  expect(exit.allowed(e.sessionId, "model", e.executionId)).toBe(true);
  expect(sendAction(id).params.executionId).toBe(e.executionId);
  expect(() => start("rival")).toThrow(/正忙/);
});

it("hands a failed idle lease to end and retries the terminal fence only on a later event after exhaustion", async () => {
  const { e, vendor, handle, stop, remove, ended } = endFixture();
  const { failure, restore } = blockRelease();
  exit.recheck(e.sessionId);
  await flush();
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(true);
  const action = stop();
  await flush();
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(false);
  await handle(action);
  const check = vendor.workerSessionClosed.bind(vendor);
  vi.spyOn(vendor, "workerSessionClosed").mockImplementationOnce((id, terminal) => {
    exit.recheck(id);
    return check(id, terminal);
  });
  vi.advanceTimersByTime(WORKER_RELEASE_RETRY_MS);
  await flush();
  expect(failure).toHaveBeenCalledTimes(3);
  expect(remove).not.toHaveBeenCalled();
  expect(() => start("rival")).toThrow(/正忙/);
  restore();
  f.ledger.onSessionQuiescent!(e.sessionId);
  f.ledger.onSessionQuiescent!(e.sessionId);
  await flush();
  expect(exit.read(e).state).toBe("confirmed");
  expect(ended).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledOnce();
});

it.each(["fence", "replacement", "shutdown", "close", "ledger"])("discards a release retry after %s", async mode => {
  const { e, handle, stop, remove } = endFixture();
  const { restore } = blockRelease();
  if (mode === "replacement" || mode === "shutdown") exit.recheck(e.sessionId);
  else await handle(stop());
  await flush();
  expect(exit.read(e)).toEqual({ state: "busy", reason: "draining" });
  restore();
  if (mode === "fence") f.db.run("UPDATE worker_executions SET fence='changed' WHERE worker_id=?", e.workerId);
  if (mode === "replacement") {
    const { fence } = f.db.get<{ fence: string }>("SELECT fence FROM worker_executions WHERE worker_id=?", e.workerId)!;
    expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", { execution: e, fence }, () => true))).toBe(true);
    entries(e).pm();
    expect(exit.current(e.workerId)?.executionId).not.toBe(e.executionId);
  }
  if (mode === "shutdown") await exit.shutdown();
  if (mode === "close") await exit.close();
  if (mode === "ledger") f.ledger.close();
  const holds = () => f.db.all("SELECT * FROM worker_resource_holds");
  const before = holds();
  const reads = vi.spyOn(f.db, "get");
  vi.advanceTimersByTime(WORKER_RELEASE_RETRY_MS);
  await flush();
  if (mode === "replacement" || mode === "fence") expect(reads).toHaveBeenCalled();
  else expect(reads).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(holds()).toEqual(before);
  expect(before).toHaveLength(1);
});

it("waits for competing exclusivity and a real driver before releasing", async () => {
  const e = ready(start("first", { vendor: "codex" }));
  const missing = createMultiVendorDriver({ store: createSessionStore(f.db), drivers: {} });
  exit.setDriver(missing);
  exit.recheck(e.sessionId);
  await flush();
  expect(exit.read(e).state).toBe("busy");
  const vendor = connectCodex();
  const unlock = await vendor.acquireSessionExclusive(e.sessionId);
  expect(unlock).toBeTypeOf("function");
  exit.recheck(e.sessionId);
  await flush();
  expect(exit.read(e).state).toBe("busy");
  expect(() => start("rival")).toThrow(/正忙/);
  unlock!();
  await flush();
  expect(exit.read(e).state).toBe("confirmed");
});

it("allows a checklist rider to expire after an actual turn, even with its send pending", async () => {
  const e = ready(start("first", { vendor: "codex" }));
  connectCodex();
  const id = entries(e).pm();
  const at = f.now();
  const { workerId, executionId } = e;
  for (const type of ["message.delivered", "message.processing"] as const) {
    f.emit(workerId, { type, messageIds: [id], at, executionId });
  }
  f.emit(workerId, { type: "agent.tool", name: "Edit", uuid: "tool", toolUseId: "tool", input: {}, at, executionId });
  const rider = listActions(f.db).find(a => a.type === "session.send" && a.params.rider);
  if (rider?.type !== "session.send") throw new Error("Missing reminder");
  f.end(workerId, { executionId });
  await f.ledger.settleDriverEvents!();
  await flush();
  expect(exit.read(e).state).toBe("busy");
  const action = sendAction(id);
  f.db.run("UPDATE actions SET next_attempt_at=? WHERE id=?", at + 1000, rider.id);
  const executor = createActionExecutor(f.db, f.ledger, { checkAction: exit.gate.checkAction, now: f.now });
  executor.register("session.send", row => {
    expect(row.id).toBe(action.id);
    return { kind: "done" };
  });
  let resolve!: () => void;
  const done = new Promise<void>(r => { resolve = r; });
  const original = f.ledger.onSessionQuiescent!;
  vi.spyOn(f.ledger, "onSessionQuiescent").mockImplementation(sid => { original(sid); if (sid === e.sessionId) resolve(); });
  executor.start();
  try {
    await done;
    await flush();
    expect(exit.read(e).state).toBe("confirmed");
    expect(f.ledger.getMessage(rider.params.messageId)?.status).toBe("queued");
    const next = entries(e).post();
    expect(f.ledger.getMessage(rider.params.messageId)?.status).toBe("stopped");
    expect(sendAction(next).params.executionId).not.toBe(e.executionId);
  } finally {
    await executor.stop();
  }
});

it("keeps the exact execution if PM input arrives at the last drain check", async () => {
  const { e, vendor } = endFixture();
  const check = vendor.workerSessionClosed.bind(vendor);
  let id: number | undefined;
  vi.spyOn(vendor, "workerSessionClosed").mockImplementation((sid, ended) => {
    const result = check(sid, ended);
    if (!id && result && !f.db.inTransaction && exit.read(e).state === "busy" &&
        f.db.get("SELECT 1 FROM worker_executions WHERE execution_id=? AND phase='draining'", e.executionId)) {
      id = entries(e).pm();
    }
    return result;
  });
  exit.recheck(e.sessionId);
  await flush();
  expect(id).toBeDefined();
  expect(sendAction(id!).params.executionId).toBe(e.executionId);
  expect(f.ledger.getMessage(id!)?.status).toBe("queued");
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(false);
  expect(exit.allowed(e.sessionId, "model", e.executionId)).toBe(true);
  expect(() => start("rival")).toThrow(/正忙/);
});

it("does not touch the store after closing with a lease acquisition outstanding", async () => {
  const { e, vendor } = endFixture();
  const close = vendor.closing();
  const reads = vi.spyOn(f.db, "get");
  exit.recheck(e.sessionId);
  await flush();
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(true);
  expect(reads).toHaveBeenCalled();
  await exit.close();
  reads.mockClear();
  close();
  await flush();
  expect(vendor.isSessionExclusiveHeld(e.sessionId)).toBe(false);
  expect(reads).not.toHaveBeenCalled();
});

it("coalesces checks on a single session with a month of unrelated action history", async () => {
  const { e, vendor } = endFixture();
  const plain = f.hub("worker.start", { noWorktree: true, title: "Plain", task: "Unbound" }).data.worker;
  const acquire = vi.spyOn(vendor, "acquireSessionExclusive");
  f.db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<50000)
    INSERT INTO actions(type,dedupe_key,params,status,next_attempt_at,created_at,updated_at)
      SELECT 'session.send','9999:'||i,'{"sessionId":9999}', 'done',0,0,0 FROM ids`);
  const reads = vi.spyOn(f.db, "get");
  const before = performance.now();
  for (let i = 0; i < 1000; i++) exit.recheck(e.sessionId);
  exit.recheck(f.sessionOf(plain.id));
  exit.recheck(f.pm.sessionId);
  await flush();
  const calls = reads.mock.calls.filter(([sql]) => sql.includes("SELECT 1 FROM actions WHERE status"));
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.length).toBeLessThanOrEqual(4);
  for (const [sql, ...params] of calls) {
    const plan = f.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, ...params);
    expect(plan.some(row => row.detail.includes("SEARCH actions"))).toBe(true);
  }
  expect(acquire.mock.calls).toEqual([[e.sessionId]]);
  expect(exit.read(e).state).toBe("confirmed");
  console.info({ batchMs: performance.now() - before, queries: calls.length });
});

it("retains the claim through a background report until the wait actually settles", async () => {
  const { e } = endFixture();
  const { workerId, executionId } = e;
  const at = f.now();
  f.emit(workerId, { type: "turn.started", at, executionId });
  f.emit(workerId, { type: "background.changed", count: 1, tasks: [{ id: "a", label: "watch", startedAt: at }], at, executionId });
  f.emit(workerId, { type: "agent.text", text: "Waiting", uuid: "draft", at, executionId });
  f.end(workerId, { messageIds: [], executionId });
  await f.ledger.settleDriverEvents!();
  await flush();
  expect(w.backgroundWaits.waitOf(e.sessionId)?.activeCount).toBe(1);
  expect(exit.read(e).state).toBe("busy");
  f.emit(workerId, { type: "background.changed", count: 0, tasks: [], at, executionId });
  await flush();
  expect(w.backgroundWaits.waitOf(e.sessionId)?.activeCount).toBe(0);
  expect(exit.read(e).state).toBe("busy");
  f.advance(60_001);
  f.ledger.runDueBackgroundWaits(f.now());
  expect(w.backgroundWaits.waitOf(e.sessionId)).toBeNull();
  await flush();
  expect(exit.read(e).state).toBe("confirmed");
});

it("releases a stopped checkout with no first turn through its completion notification", async () => {
  const e = start("checkout", { vendor: "codex" });
  connectCodex();
  const brief = f.messageOf(e.workerId);
  const executor = createActionExecutor(f.db, f.ledger, { checkAction: exit.gate.checkAction, now: f.now });
  let finish!: () => void;
  const started = new Promise<void>(r => { finish = r; });
  executor.register("worktree.create", () => {
    expect(f.ledger.onSetupStarted(e.workerId, e.executionId)).toBe(true);
    finish();
    return { kind: "done" };
  });
  executor.start();
  try {
    await started;
    await flush();
    expect(exit.read(e).state).toBe("busy");
    f.ledger.requestStop(workers.workerRow(w, e.workerId)!.worker_conversation_id);
    f.ledger.onWorktreeCreated(e.workerId, "commit", undefined, e.executionId);
    await flush();
    expect(f.ledger.getMessage(brief)?.status).toBe("stopped");
    expect(exit.read(e).state).toBe("confirmed");
    expect(listActions(f.db).some(action => action.type === "session.start" && action.params.sessionId === e.sessionId)).toBe(false);
  } finally {
    await executor.stop();
  }
});

it("does not lose a competing driver's unlock notification during acquisition", async () => {
  const e = ready(start("first", { vendor: "codex" }));
  const vendor = connectCodex();
  const release = await vendor.acquireSessionExclusive(e.sessionId);
  expect(release).toBeTypeOf("function");
  const acquire = vi.spyOn(vendor, "acquireSessionExclusive");
  exit.recheck(e.sessionId);
  queueMicrotask(release!);
  await flush();
  expect(acquire).toHaveBeenCalledTimes(2);
  expect(exit.read(e).state).toBe("confirmed");
});

it.each(["idle", "end"])("retains the original open execution on failed first drain at %s and two restarts", async mode => {
  const { e, handle, stop, sessionTmp, remove } = endFixture();
  const dir = sessionTmp.allocate(e.sessionId);
  const failure = vi.spyOn(console, "error").mockImplementation(() => {});
  f.db.exec("CREATE TEMP TRIGGER no_drain BEFORE UPDATE OF phase ON worker_executions WHEN NEW.phase='draining' BEGIN SELECT RAISE(ABORT,'no_drain'); END");
  const end = mode === "end" ? stop() : undefined;
  if (end) await expect(handle(end)).rejects.toThrow(/no_drain/);
  else {
    exit.recheck(e.sessionId);
    await flush();
    expect(failure).toHaveBeenCalled();
  }
  expect(exit.read(e)).toEqual({ state: "busy", reason: "open" });
  expect(remove).not.toHaveBeenCalled();
  expect(() => start("rival")).toThrow(/正忙/);
  const paths = { stateDir: f.root, dbFile: join(f.root, "failed-drain.sqlite") };
  f.db.run("VACUUM INTO ?", paths.dbFile);
  for (const boot of [1, 2]) {
    const { db } = openStore(paths);
    const runtime = createWorkerExit(db, () => { throw Error("no launch"); });
    const ledger = createLedger(db, { workerExit: runtime, userHome: f.root, pmHomeRoot: join(f.root, "pm") });
    try {
      ledger.recoverAfterRestart();
      expect(runtime.drain(e), String(boot)).toBeUndefined();
      expect(runtime.blocksCleanup(e.workerId)).toBe(true);
      expect(ledger.isWorkerCleanable(e.workerId)).toBe(false);
      expect(runtime.current(e.workerId)).toEqual(e);
      expect(db.get("SELECT execution_id FROM worker_resource_holds")).toEqual({ execution_id: e.executionId });
      expect(existsSync(dir)).toBe(true);
    } finally { ledger.close(); await runtime.close(); db.close(); }
  }
  f.db.exec("DROP TRIGGER no_drain");
  if (end) await handle(end);
  else exit.recheck(e.sessionId);
  await flush();
  expect(exit.read(e)).toEqual({ state: "confirmed" });
  expect(remove).toHaveBeenCalledTimes(end ? 1 : 0);
});
