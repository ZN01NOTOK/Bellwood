import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ENV_SESSION_OWNER_TAG, PM_ARCHIVE_RETENTION_MS, TURN_COMPLETION_RETRY_MAX_MS } from "../shared/limits.ts";
import { resolveHubPaths, workerSetupLogPath } from "../shared/paths.ts";
import { listActions } from "./actions/index.ts";
import { createMultiVendorDriver } from "./driver/multi-driver.ts";
import { createSessionEndHandler } from "./handlers.ts";
import { workerOpsFixture } from "./ledger/test-helpers.ts";
import type { ListTaggedProcessesOptions } from "./platform/index.ts";
import type { ProcessLedger } from "./process-ledger.ts";
import { startDaemonResources } from "./resources/daemon-wiring.ts";
import { createSessionProcessReaper } from "./resources/session-processes.ts";
import { createDaemonSessionScope } from "./session-tmp.ts";
import { createSessionStore } from "./store/index.ts";
import { openTestDb } from "./store/test-helpers.ts";
import { createWorkerExit } from "./worker-exit.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function fixture() {
  const db = openTestDb();
  const runtime = createWorkerExit(db, () => { throw new Error("unexpected launch"); });
  const f = workerOpsFixture({ workerExit: runtime }, db);
  const { id } = f.ledger.hubCall(f.pm.sessionId, "worker.start", { title: "Work", task: "Test" },
    { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } }).data.worker;
  f.ledger.onWorktreeCreated(id, "a".repeat(40));
  const e = runtime.current(id)!;
  const sid = e.sessionId;
  const paths = resolveHubPaths({ AGENT_HUB_HOME: f.root }, f.root);
  const reopen = () => createDaemonSessionScope({ ledgerFile: paths.sessionTmpFile, env: {} });
  const scope = reopen();
  const dirs = [scope.tmp.allocate(sid), scope.sideChatMemory.allocate(sid).path];
  const procRoot = join(f.root, "proc");
  mkdirSync(procRoot);
  const platform: ListTaggedProcessesOptions & { procRoot: string } = { platform: "linux", procRoot };
  const processes = createSessionProcessReaper({ db, tagNonce: scope.tagNonce, ownerTag: scope.ownerTag, sessionTmp: scope.tmp, platform });
  const revoke = vi.fn();
  const end = async (sessionId = sid, reap: Parameters<typeof createSessionEndHandler>[0]["reapSessionProcesses"] | null = processes.reapSession) => {
    const action = listActions(db).find((a) => a.type === "session.end" && a.params.sessionId === sessionId);
    if (action?.type !== "session.end") throw new Error("Missing end action");
    return createSessionEndHandler({
      ledger: f.ledger, driver: createMultiVendorDriver({ store: createSessionStore(db), drivers: {} }),
      tokens: { revoke }, sessionTmp: scope.tmp, sideChatMemory: scope.sideChatMemory, workerExit: runtime, reapSessionProcesses: reap ?? undefined,
    })(action);
  };
  const stop = () => f.hub("worker.end", { workerId: id });
  const close = async () => {
    await runtime.close();
    for (const entry of scope.tmp.listTracked()) await scope.tmp.remove(entry.sessionId);
    for (const entry of scope.sideChatMemory.listTracked()) await scope.sideChatMemory.remove(entry.sessionId);
    scope.sideChatMemory.cleanupEmptyRoot();
    await f.close();
  };
  const resourcesFor = () => {
    const sessionScope = reopen();
    return startDaemonResources({
      db, paths, ledger: f.ledger, sessionScope, sessionProcesses: processes, runningTriggerIds: () => new Set(),
      worktrees: { runOnce: async () => [], scheduleReviewCleanup() {}, inspectHeldWorktrees: async () => [],
        discardWorktree: async () => ({ removedBytes: 0 }), stop: async () => {} },
      processLedger: { size: 0 } as ProcessLedger, feishuPosts: { prunePosts: () => 0 }, feishuOfflineInbox: { expire: () => [] },
      uploadsDir: paths.uploadsDir, sentFilesDir: paths.sentFilesDir, extraWorktreeRoots: () => [], log() {},
    });
  };
  return { resourcesFor, db, f, runtime, id, sid, e, paths, reopen, scope, dirs, platform, processes, revoke, end, stop, close };
}

it.each(["scan", "cwd", "survivor", "missing result", "missing adapter", "legacy"] as const)("retains protected files and worktree on incomplete reap (%s)", async (failure) => {
  const { f, runtime, id, sid, e, scope, dirs, platform, revoke, end, stop, close } = fixture();
  try {
    if (failure === "scan") platform.procRoot += "-missing";
    if (failure === "cwd" || failure === "survivor") {
      const proc = join(platform.procRoot, "9999999");
      const add = () => {
        mkdirSync(proc);
        writeFileSync(join(proc, "environ"), ENV_SESSION_OWNER_TAG + "=" + scope.ownerEnv(sid));
      };
      if (failure === "cwd") add();
      else Object.assign(platform, { cwdOf: async (pids: number[]) => {
        if (!pids.length) add();
        return new Map(pids.map(pid => [pid, dirs[0]!]));
      } });
    }
    stop();
    const adapter = failure === "missing adapter" ? null : failure === "missing result" ? async () => {} : failure === "legacy" ? async () => [] : undefined;
    await end(sid, adapter);
    expect(revoke).toHaveBeenCalledWith(sid);
    expect.soft(runtime.read(e).state).toBe("unknown");
    expect.soft(f.ledger.isWorkerCleanable(id)).toBe(false);
    expect(dirs.map(existsSync)).toEqual([true, true]);
  } finally {
    await close();
  }
});

it.skipIf(process.platform !== "linux")("isolates unreadable environments to this session's roots and preserves ordinary cleanup", async () => {
  const { f, sid, scope, platform, processes, end, close } = fixture();
  try {
    const other = f.hub("worker.start", { title: "Other", task: "Test", noWorktree: true }).data.worker;
    const peer = f.sessionOf(other.id);
    const tmp = scope.tmp.allocate(peer);
    const proc = join(platform.procRoot, "9999999");
    mkdirSync(join(proc, "environ"), { recursive: true });
    symlinkSync(tmp, join(proc, "cwd"));
    expect(await processes.reapSession(sid, true)).toEqual({ complete: true });
    expect(await processes.reapSession(peer, true)).toEqual({ complete: false });
    f.hub("worker.end", { workerId: other.id });
    platform.procRoot += "-missing";
    await end(peer);
    expect(existsSync(tmp)).toBe(false);
    expect(existsSync(scope.tmp.get(sid)!)).toBe(true);
  } finally {
    await close();
  }
});

it("ignores an obsolete reap and keeps a replacement execution's directories", async () => {
  const { db, runtime, id, sid, dirs, end, stop, close } = fixture();
  try {
    stop();
    const result = await end(sid, async () => {
      db.run("UPDATE worker_executions SET execution_id='replacement' WHERE worker_id=?", id);
      return { complete: true };
    });
    expect(result).toMatchObject({ skipped: true });
    expect(runtime.read(runtime.current(id))).toEqual({ state: "busy", reason: "open" });
    expect(dirs.every(existsSync)).toBe(true);
  } finally {
    await close();
  }
});

it("does not block a protected peer or promote a lost summary on restart", async () => {
  const { db, f, runtime, id, scope, dirs, end, stop, close } = fixture();
  try {
    const other = f.ledger.hubCall(f.pm.sessionId, "worker.start", { title: "Other", task: "Test" },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } }).data.worker;
    f.ledger.onWorktreeCreated(other.id, "b".repeat(40));
    const peer = f.sessionOf(other.id);
    const tmp = scope.tmp.allocate(peer);
    stop();
    db.run("DELETE FROM worker_executions WHERE worker_id=?", id);
    await end();
    f.hub("worker.end", { workerId: other.id });
    await end(peer);
    expect(runtime.blocksCleanup(other.id)).toBe(false);
    await runtime.close();
    expect(existsSync(tmp)).toBe(false);
    const sealed = scope.tmp.allocate(peer);
    await scope.sweepStartupOrphans(db);
    expect(existsSync(sealed)).toBe(false);
    expect(dirs.every(existsSync)).toBe(true);
  } finally {
    await close();
  }
});

it("protects ended directories across restart, resource cleanup and discard while leaving unrelated sessions cleanable", async () => {
  const { resourcesFor, db, f, id, paths, sid, reopen, scope, dirs, stop, close } = fixture();
  try {
    const other = f.hub("worker.start", { title: "Other", task: "Test", noWorktree: true }).data.worker;
    const peer = f.sessionOf(other.id);
    const clean = scope.tmp.allocate(peer);
    f.hub("worker.end", { workerId: other.id });
    stop();
    const store = createSessionStore(db);
    for (const id of [sid, peer]) store.update(id, { status: "ended", pid: null });
    mkdirSync(paths.setupLogsDir, { recursive: true });
    const log = workerSetupLogPath(paths.setupLogsDir, id);
    writeFileSync(log, "setup");
    utimesSync(log, 1, 1);
    const resources = resourcesFor();
    try {
      const inspector = resources.inspector;
      const held = (await inspector.inspect()).held.filter((item) => item.kind === "temp_dir");
      expect.soft(held.map((item) => item.sessionId)).toEqual([peer]);
      for (const [index, path] of dirs.entries()) {
        const targetKey = (index ? "scmem:" : "") + basename(path);
        await expect.soft(inspector.decide({ kind: "temp_dir", action: "discard", targetKey })).rejects.toThrow();
      }
      await inspector.runCleanup();
      expect.soft(existsSync(log)).toBe(true);
      expect(existsSync(clean)).toBe(false);
      expect.soft(dirs.map(existsSync)).toEqual([true, true]);
    } finally {
      await resources.stop();
    }
    await reopen().sweepStartupOrphans(db);
    expect(dirs.map(existsSync)).toEqual([true, true]);
  } finally {
    await close();
  }
});

it("keeps the archived project and its files while the protected end is unresolved", async () => {
  const { db, f, sid, dirs, stop, end, close } = fixture();
  try {
    const cwd = db.get<{ cwd: string }>("SELECT cwd FROM agent_sessions WHERE id=?", sid)!.cwd;
    mkdirSync(cwd, { recursive: true });
    stop();
    f.ledger.archivePm(f.pm.pm.id);
    const purge = () => f.ledger.purgeExpiredArchivedPms(f.now() + PM_ARCHIVE_RETENTION_MS);
    expect(purge()).toEqual([]);
    expect([...dirs, cwd].every(existsSync)).toBe(true);
    await end();
    expect(purge()).toEqual([f.pm.pm.id]);
    expect(existsSync(cwd)).toBe(false);
  } finally {
    await close();
  }
});

it.each(["before", "after", "unpersisted", "background", "closed", "stale", "restart"] as const)("rechecks a rolled back receipt (%s)", async (order) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { db, f, runtime, id, sid, e, dirs, scope, reopen, end, stop, close } = fixture();
  try {
    f.begin(id);
    const operation = order === "unpersisted" ? "INSERT" : "DELETE";
    db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE ${operation} ON turn_completions BEGIN SELECT RAISE(ABORT,'retry'); END`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    f.end(id);
    expect(f.ledger.waitsForTurnCompletion(sid)).toBe(true);
    const retry = () => {
      db.exec("DROP TRIGGER fail_receipt");
      f.advance(TURN_COMPLETION_RETRY_MAX_MS);
      vi.advanceTimersByTime(TURN_COMPLETION_RETRY_MAX_MS);
      expect(f.ledger.waitsForTurnCompletion(sid)).toBe(false);
    };
    if (order === "before") retry();
    const remove = vi.spyOn(scope.tmp, "remove");
    stop();
    await end();
    if (order !== "before") {
      expect(runtime.read(e)).toEqual({ state: "busy", reason: "draining" });
      expect.soft(dirs.map(existsSync)).toEqual([true, true]);
      if (order === "closed" || order === "restart") await runtime.close();
      if (order === "stale") db.run("UPDATE agent_sessions SET generation=generation+1 WHERE id=?", sid);
      if (order === "background") {
        db.exec(`CREATE TEMP TRIGGER late_background AFTER DELETE ON turn_completions BEGIN
          INSERT OR REPLACE INTO session_background_tasks VALUES(OLD.session_id,1); END`);
      }
      retry();
      if (order === "restart") {
        const restarted = createWorkerExit(db);
        restarted.bindEnd(e)?.finish(true, async () => { await scope.tmp.remove(sid); });
        await Promise.resolve();
        expect(restarted.read(e)).toEqual({ state: "unknown", reason: "interrupted" });
        await reopen().sweepStartupOrphans(db);
      }
      if (order === "stale" || order === "closed" || order === "restart") {
        expect(remove).not.toHaveBeenCalled();
        expect(dirs.every(existsSync)).toBe(true);
        expect(f.ledger.isWorkerCleanable(id)).toBe(false);
        return;
      }
      if (order === "background") {
        expect(runtime.read(e).state).toBe("busy");
        expect(dirs.every(existsSync)).toBe(true);
        const reads = vi.spyOn(db, "get");
        const exitReads = () => reads.mock.calls.filter((call) => call.includes(e.executionId));
        f.ledger.refreshSessionState(f.pm.sessionId);
        expect.soft(exitReads()).toHaveLength(0);
        f.ledger.refreshSessionState(sid);
        expect(exitReads().length).toBeGreaterThan(0);
      }
    }
    expect(runtime.read(e).state).toBe("confirmed");
    expect(f.ledger.isWorkerCleanable(id)).toBe(true);
    await end();
    f.ledger.refreshSessionState(sid);
    expect(remove).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(dirs.map(existsSync)).toEqual([false, false]));
  } finally {
    await close();
  }
});

it("keeps a detached branch through another project until its archived owner seals", async () => {
  const { resourcesFor, db, f, id, stop, end, close } = fixture();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com",
    "-c", "commit.gpgsign=false", ...args], {
      cwd: f.folder, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(f.root, "empty") },
    }).trim();
  try {
    const { branch } = db.get<{ branch: string }>("SELECT branch FROM workers WHERE id=?", id)!;
    git("init", "-q", "-b", "main");
    git("commit", "-qm", "base", "--allow-empty");
    const folder = join(f.root, "linked");
    git("worktree", "add", "-q", "-b", branch, folder);
    git("-C", folder, "checkout", "-q", "--detach");
    f.ledger.createPm({ name: "Linked", folder, persona: "" });
    stop();
    f.ledger.archivePm(f.pm.pm.id);
    db.run("UPDATE workers SET updated_at=1 WHERE id=?", id);
    const resources = resourcesFor();
    try {
      await resources.inspector.runCleanup();
      expect.soft(git("branch", "--list", branch)).toBe(branch);
      await end();
      await resources.inspector.runCleanup();
      expect(git("branch", "--list", branch)).toBe("");
    } finally {
      await resources.stop();
    }
  } finally {
    await close();
  }
});

it.each(["receipt", "approval"] as const)("releases once after a late %s without a driver queue", async (blocker) => {
  const { db, f, runtime, id, sid, e, scope, stop, end, close } = fixture();
  try {
    stop();
    if (blocker === "receipt") {
      db.run("INSERT INTO turn_completions(session_id,event,facts,next_attempt_at) VALUES(?, '{}', '{}', 0)", sid);
      db.run("INSERT INTO turn_completion_watermarks(session_id,sequence) VALUES(?,1)", sid);
    } else {
      db.run(`INSERT INTO worker_sandbox_approvals(worker_id,pm_id,conversation_id,vendor,capabilities_json,task_summary,max_time_ms,status,created_at,updated_at)
        VALUES(?,?,?,'claude','[]','',1,'revoked',0,0)`, id, f.pm.pm.id, f.pm.conversation.id);
      db.run(`INSERT INTO worker_app_approvals(worker_id,session_id,sandbox_approval_id,pm_id,conversation_id,vendor,process_key,app_id,app_name,status,created_at,expires_at,updated_at)
        VALUES(?,?,1,?,?,'claude','late','test','test','pending',0,1,0)`, id, sid, f.pm.pm.id, f.pm.conversation.id);
    }
    const remove = vi.spyOn(scope.tmp, "remove");
    await end();
    expect(runtime.read(e).state).toBe("busy");
    if (blocker === "receipt") f.ledger.recoverAfterRestart();
    else f.ledger.appApprovals.processEnded(sid, "late");
    expect(runtime.read(e).state).toBe("confirmed");
    f.ledger.refreshSessionState(sid);
    expect(remove).toHaveBeenCalledTimes(1);
  } finally {
    await close();
  }
});
