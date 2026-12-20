import { createActionExecutor } from "../../actions/executor.ts";
import { PassThrough } from "node:stream";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createSessionStore, openStore } from "../../store/index.ts";
import { createLedger } from "../ledger.ts";
import { ClaudeDriver } from "../../../vendors/claude/driver.ts";
import { createLocalTargetPort } from "../../router/target-port.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubArgs } from "../../../shared/hub.ts";
import type { ActionRow } from "../../../shared/actions.ts";
import * as protection from "../../../shared/worker-protection.ts";
import { listActions } from "../../actions/queue.ts";
import { createSessionSendHandler, createWorktreeCreateHandler, type HandlerDeps, type WorktreeHandlerDeps } from "../../handlers.ts";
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
  vi.spyOn(readiness, "idleAndExclusive").mockReturnValue(true);
});
afterEach(async () => {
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
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", drain))).toBe(true);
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

function sandbox() {
  vi.spyOn(readiness, "observesUnsandboxed").mockReturnValue(true);
  f.ledger.patchCapabilities({ kind: "pm", pmId: f.pm.pm.id }, { set: { [COMPUTER_USE_PLUGIN_KEY]: true } });
  const e = start("approval", { vendor: "codex", noOuterSandbox: true, caps: "custom", allow: [COMPUTER_USE] });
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

it.each(["live", "ended"])("keeps a lawful app decision with a %s request but no execution", async mode => {
  const { e, approve } = sandbox();
  approve();
  ready(e);
  const controller = new AbortController();
  const native = f.ledger.appApprovals.request({
    sessionId: e.sessionId, executionId: e.executionId, vendor: "codex", processKey: "process", requestKey: "request",
    capability: COMPUTER_USE, appId: "com.apple.calculator", appName: "Calculator", riskLevel: "low", warning: null,
  }, controller.signal);
  const id = w.appApprovals.store.listPendingSummaries()[0]!.id;
  if (mode === "ended") controller.abort();
  release(e);
  const other = ready(start("second"));
  const allow = () => w.appApprovals.store.decide(id, { decision: "allow", clientId: "click" });
  expect(allow().approval.status).toBe("allowed");
  allow();
  expect(await native).toBe(mode === "live" ? "decline" : "cancel");
  expect(f.db.all("SELECT * FROM messages WHERE session_id=? AND status='queued'", e.sessionId)).toEqual([]);
  if (mode === "ended") expect(f.db.all("SELECT * FROM messages WHERE text LIKE '%手动续发%' AND status IS NULL")).toHaveLength(1);
  release(other);
  expect(exit.current(e.workerId)).toEqual(e);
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
