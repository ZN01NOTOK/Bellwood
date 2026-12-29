import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { probeWorkspace } from "./git/git.ts";
import { createLedger } from "./ledger/index.ts";
import { activeStop } from "./ledger/manual-stop.ts";
import { ClaudeDriver } from "../vendors/claude/driver.ts";
import { listActions } from "./actions/index.ts";
import { createSessionEndHandler, createSessionStartHandler } from "./handlers.ts";
import { createMultiVendorDriver } from "./driver/multi-driver.ts";
import { createSessionStore } from "./store/index.ts";
import { workerOpsFixture } from "./ledger/test-helpers.ts";
import { openTestDb } from "./store/test-helpers.ts";
import { createWorkerExit, openWorkerExit } from "./worker-exit.ts";

function fresh(f: ReturnType<typeof workerOpsFixture>) {
  return f.ledger.hubCall(f.pm.sessionId, "worker.start", { title: "Work", task: "Test" },
    { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } }).data.worker;
}

it("covers independent fresh checkouts from creation and never replays an interrupted launch", async () => {
  const db = openTestDb();
  const runtime = createWorkerExit(db, () => { throw new Error("observer unavailable"); });
  const f = workerOpsFixture({ workerExit: runtime }, db);
  try {
    const { id } = fresh(f);
    const e = runtime.current(id)!;
    expect(e.sessionId).toBe(f.sessionOf(id));
    const ordinary = f.hub("worker.start", { title: "Other", task: "Test", noWorktree: true }).data.worker;
    expect(runtime.current(ordinary.id)).toBeUndefined();
    const run = runtime.bind(e.sessionId)!;
    await expect(run.start({ command: "git", args: [], cwd: f.folder, env: {}, mode: "inherit" })).rejects.toThrow("observer unavailable");
    expect(runtime.read(e).state).toBe("unknown");
    expect(runtime.allowed(e.sessionId)).toBe(false);
    expect(runtime.allowed(f.sessionOf(ordinary.id))).toBe(true);
    db.run("DELETE FROM actions WHERE type='worktree.create'");
    f.ledger.recoverAfterRestart();
    expect(db.all("SELECT * FROM actions WHERE type='worktree.create'")).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it("cannot downgrade a covered Worker after loss of its entire execution summary", async () => {
  const db = openTestDb();
  const runtime = createWorkerExit(db, () => { throw new Error("unreachable"); });
  const f = workerOpsFixture({ workerExit: runtime }, db);
  try {
    const { id } = fresh(f);
    const sid = f.sessionOf(id);
    expect(runtime.allowed(sid)).toBe(true);
    db.run("DELETE FROM worker_executions WHERE worker_id=?", id);
    expect(runtime.allowed(sid)).toBe(false);
    expect(() => runtime.bind(sid)).toThrow();
    expect(createWorkerExit(db).allowed(sid)).toBe(false);
  } finally {
    await f.close();
  }
});

it("rejects new input while draining and keeps unfinished executions out of worktree cleanup", async () => {
  const db = openTestDb();
  const runtime = createWorkerExit(db, () => { throw new Error("unexpected launch"); });
  const f = workerOpsFixture({ workerExit: runtime }, db);
  try {
    const { id, workerConversationId } = fresh(f);
    f.ledger.onWorktreeCreated(id, "a".repeat(40));
    const post = (clientId: string) => f.ledger.postUserMessage({ conversationId: workerConversationId, clientId, text: clientId });
    const first = post("before");
    const d = runtime.drain(runtime.current(id)!)!;
    expect(post("before")).toEqual(first);
    expect.soft(() => post("during")).toThrow();
    expect(() => f.hub("worker.send", { workerId: id, text: "during" })).toThrow();
    expect.soft(db.get("SELECT 1 FROM messages WHERE text='during'")).toBeUndefined();
    f.hub("worker.end", { workerId: id });
    db.run("UPDATE agent_sessions SET status='ended' WHERE id=?", f.sessionOf(id));
    f.ledger.refreshSessionState(f.sessionOf(id));
    expect.soft(f.ledger.isWorkerCleanable(id)).toBe(false);
    expect(runtime.seal(d, () => true)).toBe(true);
    expect(f.ledger.isWorkerCleanable(id)).toBe(true);
  } finally {
    await f.close();
  }
});

it("retains unknown evidence if end cleanup fails after token revocation", async () => {
  const db = openTestDb();
  const runtime = createWorkerExit(db, () => { throw new Error("unexpected launch"); });
  const f = workerOpsFixture({ workerExit: runtime }, db);
  try {
    const { id } = fresh(f);
    const e = runtime.current(id)!;
    f.hub("worker.end", { workerId: id });
    const action = listActions(db).find((a) => a.type === "session.end");
    if (action?.type !== "session.end") throw new Error("Missing end action");
    const revoked: number[] = [];
    const end = createSessionEndHandler({
      ledger: f.ledger, driver: createMultiVendorDriver({ store: createSessionStore(db), drivers: {} }),
      tokens: { revoke: (id) => { revoked.push(id); } },
      reapSessionProcesses: async () => { throw new Error("reaping failed"); },
      workerExit: runtime,
    });
    await end({ ...action, params: { ...action.params, generation: e.generation + 1 } });
    expect.soft(revoked).toEqual([]);
    expect.soft(runtime.read(e).state).toBe("busy");
    await end(action);
    expect(revoked).toEqual([e.sessionId]);
    expect(runtime.read(e)).toEqual({ state: "unknown", reason: "lost" });
    expect(f.ledger.isWorkerCleanable(id)).toBe(false);
  } finally {
    await f.close();
  }
});

it("does not start a model before checkout and setup commit or reuse a mismatched session", async () => {
  const db = openTestDb();
  const runtime = createWorkerExit(db, () => { throw new Error("unexpected launch"); });
  const f = workerOpsFixture({ workerExit: runtime }, db);
  try {
    const { id } = fresh(f);
    const sid = f.sessionOf(id);
    const opts = { workerExit: runtime, store: createSessionStore(db), executablePath: "unused",
      prepareLaunch: async () => { throw new Error("reached preparation"); } };
    const driver = new ClaudeDriver(opts);
    expect(f.ledger.onSetupStarted(id)).toBe(true);
    await expect.soft(driver.start(sid)).rejects.toThrow("Worker launch blocked");
    f.ledger.onWorktreeCreated(id, "a".repeat(40));
    await expect(driver.start(sid)).rejects.toThrow("reached preparation");
    db.run("UPDATE agent_sessions SET worker_id=NULL WHERE id=?", sid);
    expect.soft(runtime.allowed(sid)).toBe(false);
    expect(() => runtime.bind(sid)).toThrow();
  } finally {
    await f.close();
  }
});

class LaunchProbe extends ClaudeDriver {
  async attempt(id: number) {
    const { row } = await this.resolveLaunchFiles(this.state(id), null);
    return this.spawnDetachedChild(row, "unused", "bwrap", ["--unshare-pid"], row.cwd, {});
  }
}

it("rechecks credentials and stops at the observer handshake before allowing the target", async () => {
  const db = openTestDb();
  let revision = "a";
  let starts = 0;
  let onReady = () => {};
  const runtime = createWorkerExit(db, ({ launchId }) => {
    let resolve!: () => void;
    const done = new Promise<void>((finish) => { resolve = finish; });
    return {
      launchId, observerPid: undefined, stdin: null, stdout: new PassThrough(), stderr: new PassThrough(),
      ready: Promise.resolve().then(() => { onReady(); return true; }),
      started: Promise.resolve(null), main: Promise.resolve({ kind: "failed", errno: 2 }),
      go() { starts++; resolve(); return true; }, cancel() { resolve(); return true; },
      tree: done.then(() => ({ launchId, kind: starts ? "empty" as const : "cancelled" as const })),
      closed: done, signal: () => false,
    };
  });
  const f = workerOpsFixture({ workerExit: runtime }, db);
  try {
    const { id } = fresh(f);
    const sid = f.sessionOf(id);
    f.ledger.onWorktreeCreated(id, "a".repeat(40));
    db.run("UPDATE agent_sessions SET cwd=? WHERE id=?", f.folder, sid);
    const opts = { workerExit: runtime, store: createSessionStore(db), executablePath: "unused",
      prepareLaunch: async () => ({ promptFile: "unused", env: {}, fingerprint: "test" }), credentialRevision: async () => revision };
    const driver = new LaunchProbe(opts);
    onReady = () => { revision = "b"; };
    await expect(driver.attempt(sid)).rejects.toThrow();
    expect.soft(starts).toBe(0);
    onReady = () => driver.invalidateAuth();
    await expect(driver.attempt(sid)).rejects.toThrow();
    onReady = () => { void driver.interrupt(sid); };
    await expect(driver.attempt(sid)).rejects.toThrow();
    expect.soft(starts).toBe(0);
    onReady = () => {};
    await expect(driver.attempt(sid)).rejects.toThrow("ENOENT");
    expect(starts).toBe(1);
    expect(runtime.allowed(sid)).toBe(true);
  } finally {
    await f.close();
  }
});

it("settles a stopped preparation without sending the brief, even on a late success", async () => {
  const db = openTestDb();
  const runtime = createWorkerExit(db, () => { throw new Error("unexpected launch"); });
  const f = workerOpsFixture({ workerExit: runtime }, db);
  try {
    const worker = fresh(f);
    const sid = f.sessionOf(worker.id);
    const message = f.messageOf(worker.id);
    expect(f.ledger.onSetupStarted(worker.id)).toBe(true);
    f.ledger.requestStop(worker.workerConversationId);
    expect(f.ledger.waitsForStop!(sid)).toBe(true);
    f.ledger.onWorktreeCreated(worker.id, "a".repeat(40));
    expect(f.ledger.waitsForStop!(sid)).toBe(false);
    expect.soft(f.ledger.getMessage(message)?.status).toBe("stopped");
    const sends = () => listActions(db).filter((a) => a.type === "session.send" && a.params.sessionId === sid);
    expect.soft(sends()).toHaveLength(0);
    const stop = activeStop(db, worker.workerConversationId)!;
    expect(() => f.hub("worker.send", { workerId: worker.id, text: "Continue" })).toThrow(`--resume ${stop}`);
    expect(sends()).toHaveLength(0);
    f.hub("worker.send", { workerId: worker.id, text: "Continue", resume: stop });
    expect(sends()).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it("keeps ordinary checkouts and their dirty reminder when a prior protected Worker cannot resume", async () => {
  const db = openTestDb();
  const runtime = createWorkerExit(db, () => { throw new Error("unexpected launch"); });
  const f = workerOpsFixture({ workerExit: runtime, workerPlatform: "linux" }, db);
  const workspace = { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: true } as const;
  try {
    expect(openWorkerExit(db, undefined, () => true)).toBeUndefined();
    const args = { title: "Check", task: "Test" };
    expect(() => f.ledger.hubCall(f.pm.sessionId, "worker.start", { ...args, readonly: true }, { workspace })).toThrow(/只读/);
    expect(db.get("SELECT 1 FROM workers")).toBeUndefined();
    const old = f.ledger.hubCall(f.pm.sessionId, "worker.start", args, { workspace }).data.worker;
    const oldSession = f.sessionOf(old.id);
    f.ledger.close();
    const recovered = openWorkerExit(db, undefined, () => true)!;
    const ledger = createLedger(db, { workerExit: recovered, osSandboxed: () => true, pmHomeRoot: join(f.root, "state", "pm-home"), userHome: f.root });
    try {
      expect(recovered.allowed(oldSession)).toBe(false);
      const next = ledger.hubCall(f.pm.sessionId, "worker.start", args, { workspace });
      expect(next.text).toContain("主文件夹里有没提交的改动");
      expect(next.data.worker.workspace).toBe("worktree");
      expect(recovered.allowed(f.sessionOf(next.data.worker.id))).toBe(true);
      expect(recovered.bind(f.sessionOf(next.data.worker.id))).toBeUndefined();
      expect(recovered.allowed(oldSession)).toBe(false);
    } finally {
      ledger.close();
    }
  } finally {
    await f.close();
  }
});

it("does not treat broken repository metadata as permission to start in the main folder", async () => {
  const f = workerOpsFixture();
  try {
    expect(await probeWorkspace(f.folder, { metadataOnly: true })).toMatchObject({ kind: "ok", isRepoWithCommit: false });
    mkdirSync(join(f.folder, ".git"));
    expect(await probeWorkspace(f.folder, { metadataOnly: true })).toMatchObject({ kind: "failed" });
  } finally {
    await f.close();
  }
});

it("does not retry a protected startup after stop cancels the queued brief", async () => {
  const db = openTestDb();
  const runtime = createWorkerExit(db, () => { throw new Error("unexpected launch"); });
  const f = workerOpsFixture({ workerExit: runtime }, db);
  try {
    const worker = fresh(f);
    f.ledger.onWorktreeCreated(worker.id, "a".repeat(40));
    const sid = f.sessionOf(worker.id);
    const action = listActions(db).find((a) => a.type === "session.start" && a.params.sessionId === sid);
    if (action?.type !== "session.start") throw new Error("Missing start action");
    const driver = createMultiVendorDriver({ store: createSessionStore(db), drivers: {} });
    let starts = 0;
    driver.start = async () => { starts++; throw new Error("retry"); };
    const start = createSessionStartHandler({ driver, workerExit: runtime });
    await expect(start(action)).rejects.toThrow("retry");
    f.ledger.requestStop(worker.workerConversationId);
    expect(f.ledger.getMessage(f.messageOf(worker.id))?.status).toBe("cancelled");
    expect(await start(action)).toEqual({ kind: "done", skipped: true });
    expect(starts).toBe(1);
  } finally {
    await f.close();
  }
});
