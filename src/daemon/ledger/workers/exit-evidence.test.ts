import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MAX_PENDING_LAUNCHES, MAX_PENDING_WORKER_LAUNCHES, WORKER_RETENTION_MS } from "../../../shared/limits.ts";
import { workerSetupLogPath } from "../../../shared/paths.ts";
import { migrate, openStore } from "../../store/index.ts";
import { createLedgerContext } from "../context.ts";
import { workerOpsFixture } from "../test-helpers.ts";
import { createLedgerWorkerRetention } from "../worker-retention.ts";
import { createExitEvidence, type Execution } from "./exit-evidence.ts";
import * as readiness from "./resource-readiness.ts";
import { enrollResourceIn } from "./resources.ts";

let f: ReturnType<typeof workerOpsFixture>;
let evidence: ReturnType<typeof createExitEvidence>;
beforeEach(() => {
  f = workerOpsFixture();
  evidence = createExitEvidence(f.db);
});
afterEach(() => f.close());

function session(workerId: number, generation: number, db = f.db) {
  const sessionId = db.run(`INSERT INTO agent_sessions(role,conversation_id,worker_id,vendor_session_id,cwd,generation,created_at,updated_at)
    SELECT 'worker',worker_conversation_id,id,?,'.',?,?,? FROM workers WHERE id=?`,
    randomUUID(), generation, f.now(), f.now(), workerId).lastInsertRowid;
  return { workerId, sessionId, generation };
}

function createWorker(db = f.db) {
  const pmId = f.pm.pm.id;
  const conversation = db.run("INSERT INTO conversations(kind,pm_id,title,created_at) VALUES('worker',?,'Task',?)", pmId, f.now()).lastInsertRowid;
  const worker = db.run(`INSERT INTO workers(project_id,pm_id,pm_conversation_id,worker_conversation_id,title,task,workspace,status,created_at,updated_at)
    VALUES(?,?,?,?,'W','Task','main','open',?,?)`, f.project.id, pmId, f.pm.conversation.id, conversation, f.now(), f.now()).lastInsertRowid;
  return { ...session(worker, 1, db), workspaceRevision: null };
}

const ready = () => true;
const state = (e: Execution) => evidence.read(e).state;

function launch(e: Execution) {
  const ticket = evidence.prepare(e)!;
  expect(ticket.register()).toBe(true);
  expect(ticket.go()).toBe(true);
  return ticket;
}

it("rolls back only the failed enrollment when a direct caller catches a resource conflict", () => {
  using _coverage = vi.spyOn(readiness, "historyCovered").mockReturnValue(true);
  const { db } = f;
  const enroll = (slot: string) => enrollResourceIn(db, evidence, slot, createWorker);
  const snapshot = () => ["conversations", "workers", "agent_sessions", "worker_launch_guards", "worker_executions",
    "worker_resource_requests", "worker_resource_holds"].map(table => db.all(`SELECT * FROM ${table} ORDER BY rowid`));
  const committed = db.transaction(() => {
    const winner = enroll("lab");
    expect(evidence.current(winner.workerId)).toEqual(winner);
    const before = snapshot();
    expect(() => enroll("lab")).toThrow(/正忙/);
    db.exec(`CREATE TEMP TRIGGER reject_hold BEFORE INSERT ON worker_resource_holds
      BEGIN SELECT RAISE(ABORT,'hold rejected'); END`);
    expect(() => enroll("other")).toThrow(/hold rejected/);
    return before;
  });
  expect(snapshot()).toEqual(committed);
});

it("requires creation coverage for a zero-launch seal and never backfills an ordinary Worker", () => {
  const { id } = f.hub("worker.start", { task: "Run", title: "Old", noWorktree: true }).data.worker;
  const old = { workerId: id, sessionId: f.sessionOf(id), generation: 1, workspaceRevision: null };
  expect(evidence.read(evidence.current(id)).state).toBe("unknown");
  expect(() => evidence.enroll(() => old)).toThrow();
  const e = evidence.enroll(() => ({ ...createWorker(), workspaceRevision: 4 }));
  expect(state(e)).toBe("busy");
  expect(evidence.drain({ ...e, workspaceRevision: 3 })).toBeUndefined();
  expect(evidence.seal(evidence.drain(e)!, ready)).toBe(true);
  expect(state(e)).toBe("confirmed");
  expect(state({ ...e, sessionId: old.sessionId })).toBe("unknown");
  expect(state({ ...e, workspaceRevision: null })).toBe("unknown");
  expect(evidence.prepare(e)).toBeUndefined();
  f.db.run("DELETE FROM worker_executions WHERE worker_id=?", e.workerId);
  expect(state(e)).toBe("unknown");
  expect(evidence.current(e.workerId)).toBeUndefined();
  expect(f.db.all("SELECT worker_id FROM worker_launch_guards")).toEqual([{ worker_id: e.workerId }]);
  expect(() => evidence.enroll(() => e)).toThrow();
});

it("never treats an invalid revision as absent or leaves partial enrollment behind", () => {
  for (const workspaceRevision of [NaN, 0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => evidence.enroll(() => ({ ...createWorker(), workspaceRevision }))).toThrow();
  }
  expect(f.db.all("SELECT id FROM workers")).toEqual([]);
  expect(f.db.all("SELECT worker_id FROM worker_launch_guards")).toEqual([]);
  const e = evidence.enroll(createWorker);
  const invalid = { ...e, workspaceRevision: NaN };
  expect(evidence.canLaunch(e)).toBe(true);
  expect(evidence.canLaunch(invalid)).toBe(false);
  expect(evidence.seal(evidence.drain(e)!, ready)).toBe(true);
  expect(state(invalid)).toBe("unknown");
});

it("keeps the execution discoverable but unusable when its guard disappears", () => {
  const a = evidence.enroll(createWorker);
  const b = evidence.enroll(createWorker);
  expect(evidence.seal(evidence.drain(b)!, ready)).toBe(true);
  expect(evidence.canLaunch(a)).toBe(true);
  expect(state(b)).toBe("confirmed");
  f.db.run("DELETE FROM worker_launch_guards");
  expect(evidence.canLaunch(a)).toBe(false);
  for (const e of [a, b]) {
    expect(evidence.current(e.workerId)).toEqual(e);
    expect(state(e)).toBe("unknown");
    expect(evidence.drain(e)).toBeUndefined();
    expect(evidence.renew(e, e)).toBeUndefined();
  }
});

it("only records observer failure against its exact unsealed execution", () => {
  const first = evidence.enroll(createWorker);
  expect(evidence.seal(evidence.drain(first)!, ready)).toBe(true);
  evidence.unavailable(first);
  const next = evidence.renew(first, first)!;
  evidence.unavailable(first);
  evidence.unavailable({ ...next, sessionId: f.pm.sessionId });
  expect(evidence.canLaunch(next)).toBe(true);
  const staged = evidence.prepare(next)!;
  expect(staged.register()).toBe(true);
  evidence.unavailable(next);
  expect(evidence.canLaunch(next)).toBe(false);
  expect(staged.go()).toBe(false);
  expect(staged.finish(staged.launchId, "not-started")).toBe(true);
  expect(evidence.read(next)).toEqual({ state: "unknown", reason: "lost" });
  expect(evidence.drain(next)).toBeUndefined();
});

it("refuses a seal if the guard changes inside the final recheck", () => {
  const e = evidence.enroll(createWorker);
  expect(evidence.seal(evidence.drain(e)!, () => {
    evidence.unavailable(e);
    return true;
  })).toBe(false);
  expect(state(e)).toBe("unknown");
});

it("rechecks session status independently of an open Worker", () => {
  const e = evidence.enroll(createWorker);
  const staged = evidence.prepare(e)!;
  f.db.run("UPDATE agent_sessions SET status='running' WHERE id=?", e.sessionId);
  expect(staged.register()).toBe(true);
  f.db.run("UPDATE agent_sessions SET status='broken' WHERE id=?", e.sessionId);
  expect(evidence.canLaunch(e)).toBe(false);
  expect(staged.go()).toBe(false);
  expect(staged.finish(staged.launchId, "not-started")).toBe(true);
  const d = evidence.drain(e)!;
  expect(evidence.resume(d)).toBe(false);
  f.db.run("UPDATE agent_sessions SET status='idle' WHERE id=?", e.sessionId);
  expect(evidence.resume(d)).toBe(true);
});

it("settles only the matching launch, drains in either order and isolates unrelated B", () => {
  const a = evidence.enroll(createWorker);
  const b = evidence.enroll(createWorker);
  const one = launch(a);
  const two = launch(a);
  const other = launch(b);
  expect(new Set([one.launchId, two.launchId, other.launchId]).size).toBe(3);
  const drain = evidence.drain(a)!;
  expect(two.finish(two.launchId, "verified-empty")).toBe(true);
  expect(two.finish(two.launchId, "verified-empty")).toBe(false);
  expect(state(a)).toBe("busy");
  expect(evidence.seal(drain, ready)).toBe(false);
  expect(one.finish(one.launchId, "verified-empty")).toBe(true);
  expect(evidence.seal(drain, ready)).toBe(true);
  expect(state(a)).toBe("confirmed");
  expect(state(b)).toBe("busy");
  expect(f.db.all("SELECT launch_id FROM worker_pending_launches")).toEqual([{ launch_id: other.launchId }]);
});

it("rejects duplicate tickets, invalid counts and deletion of a Worker with a pending launch", () => {
  const e = evidence.enroll(createWorker);
  const t = launch(e);
  expect(() => f.db.run("INSERT INTO worker_pending_launches(launch_id, execution_id) VALUES(?,?)",
    t.launchId, e.executionId)).toThrow(/UNIQUE/);
  expect(() => f.db.run("UPDATE worker_executions SET settled=2")).toThrow(/CHECK/);
  expect(() => f.db.run("UPDATE worker_executions SET phase='sealed'")).toThrow(/CHECK/);
  expect(() => f.db.run("UPDATE worker_launch_guards SET unavailable=2")).toThrow(/CHECK/);
  expect(() => f.db.run("UPDATE worker_pending_launches SET lost=-1")).toThrow(/CHECK/);
  expect(() => f.db.run("DELETE FROM workers WHERE id=?", e.workerId)).toThrow(/FOREIGN KEY/);
  expect(t.finish(t.launchId, "verified-empty")).toBe(true);
  expect(evidence.seal(evidence.drain(e)!, ready)).toBe(true);
  f.db.run("DELETE FROM workers WHERE id=?", e.workerId);
  expect(evidence.current(e.workerId)).toBeUndefined();
  expect(f.db.all("SELECT * FROM worker_launch_guards")).toEqual([]);
});

it("replaces only the exact sealed execution and folds repeated periods in one generation", () => {
  const first = evidence.enroll(createWorker);
  const old = launch(first);
  expect(evidence.renew(first, first)).toBeUndefined();
  expect(old.finish(old.launchId, "verified-empty")).toBe(true);
  const drain = evidence.drain(first)!;
  expect(evidence.seal(drain, ready)).toBe(true);
  const second = evidence.renew(first, first)!;
  expect(second.executionId).not.toBe(first.executionId);
  expect(state(first)).toBe("unknown");
  expect(evidence.drain(first)).toBeUndefined();
  const current = launch(second);
  expect(old.finish(old.launchId, "verified-empty")).toBe(false);
  expect(evidence.seal(drain, ready)).toBe(false);
  const next = evidence.drain(second)!;
  expect(evidence.seal(next, ready)).toBe(false);
  expect(current.finish(current.launchId, "verified-empty")).toBe(true);
  expect(evidence.seal(next, ready)).toBe(true);
  expect(evidence.renew(first, first)).toBeUndefined();
  expect(f.db.all("SELECT registered,settled FROM worker_executions")).toEqual([{ registered: 1, settled: 1 }]);
  expect(f.db.all("SELECT * FROM worker_pending_launches")).toEqual([]);
});

it("rejects stale session generations before go and rejects cross-Worker bindings", () => {
  const e = evidence.enroll(createWorker);
  const b = evidence.enroll(createWorker);
  expect(evidence.prepare({ ...e, workerId: b.workerId })).toBeUndefined();
  expect(evidence.prepare({ ...e, generation: 2 })).toBeUndefined();
  const pending = evidence.prepare(e)!;
  expect(pending.register()).toBe(true);
  session(e.workerId, 2);
  expect(pending.go()).toBe(false);
  expect(state(e)).toBe("unknown");
  expect(evidence.drain(e)).toBeUndefined();
  expect(evidence.prepare(b)).toBeDefined();
});

it("permits a new generation only after the previous seal", () => {
  const e = evidence.enroll(createWorker);
  expect(evidence.seal(evidence.drain(e)!, ready)).toBe(true);
  const next = session(e.workerId, 2);
  expect(evidence.renew(e, e)).toBeUndefined();
  const current = evidence.renew(e, { ...next, workspaceRevision: null })!;
  expect(state(current)).toBe("busy");
  expect(evidence.prepare(e)).toBeUndefined();
});

it.each(["lost", "wrong id", "not-started", "missing row", "bad count"] as const)("keeps %s unknown across late receipts", fault => {
  const e = evidence.enroll(createWorker);
  const ticket = launch(e);
  const drain = evidence.drain(e)!;
  if (fault === "missing row") f.db.run("DELETE FROM worker_pending_launches WHERE launch_id=?", ticket.launchId);
  else if (fault === "bad count") f.db.run("UPDATE worker_executions SET registered=registered+1");
  else expect(ticket.finish(fault === "wrong id" ? randomUUID() : ticket.launchId, fault === "wrong id" ? "verified-empty" : fault)).toBe(false);
  expect(ticket.finish(ticket.launchId, "verified-empty")).toBe(false);
  expect(state(e)).toBe("unknown");
  expect(evidence.seal(drain, ready)).toBe(false);
  expect(evidence.resume(drain)).toBe(false);
});

it("requires commit before go and permits one proved cancellation before go", () => {
  const e = evidence.enroll(createWorker);
  const ticket = evidence.prepare(e)!;
  expect(ticket.go()).toBe(false);
  expect(() => f.db.transaction(() => {
    expect(ticket.register()).toBe(true);
    expect(ticket.go()).toBe(false);
    throw new Error("abort");
  })).toThrow("abort");
  expect(ticket.go()).toBe(false);
  expect(ticket.register()).toBe(false);
  const cancelled = evidence.prepare(e)!;
  expect(cancelled.register()).toBe(true);
  expect(cancelled.finish(cancelled.launchId, "not-started")).toBe(true);
  expect(cancelled.go()).toBe(false);
  expect(cancelled.register()).toBe(false);
  expect(evidence.seal(evidence.drain(e)!, ready)).toBe(true);
});

it("never revives a disconnected monitor on late ready or after rollback of a cancellation", () => {
  const e = evidence.enroll(createWorker);
  const disconnected = evidence.prepare(e)!;
  expect(disconnected.finish(disconnected.launchId, "lost")).toBe(false);
  expect(disconnected.register()).toBe(false);
  const cancelled = evidence.prepare(e)!;
  expect(cancelled.register()).toBe(true);
  expect(() => f.db.transaction(() => {
    expect(cancelled.finish(cancelled.launchId, "not-started")).toBe(true);
    throw new Error("abort");
  })).toThrow("abort");
  expect(cancelled.go()).toBe(false);
  expect(evidence.seal(evidence.drain(e)!, ready)).toBe(false);
});

it("rolls back both halves of registration and settlement, even inside a caught savepoint", () => {
  const e = evidence.enroll(createWorker);
  const ticket = evidence.prepare(e)!;
  f.db.exec(`CREATE TEMP TRIGGER fail_count BEFORE UPDATE OF registered,settled ON worker_executions
    BEGIN SELECT RAISE(ABORT,'counter fault'); END`);
  f.db.transaction(() => expect(() => ticket.register()).toThrow(/counter fault/));
  expect(f.db.all("SELECT * FROM worker_pending_launches")).toEqual([]);
  f.db.exec("DROP TRIGGER fail_count");
  const active = launch(e);
  expect(active.go()).toBe(false);
  expect(() => f.db.transaction(() => {
    expect(active.finish(active.launchId, "verified-empty")).toBe(true);
    throw new Error("abort");
  })).toThrow("abort");
  const drain = evidence.drain(e)!;
  expect(evidence.seal(drain, ready)).toBe(false);
  expect(f.db.all("SELECT launch_id FROM worker_pending_launches")).toEqual([{ launch_id: active.launchId }]);
});

it("fences ready callbacks, appended input and a delayed drain in the same execution", () => {
  const e = evidence.enroll(createWorker);
  const delayed = evidence.prepare(e)!;
  const staged = evidence.prepare(e)!;
  expect(staged.register()).toBe(true);
  const first = evidence.drain(e)!;
  expect(evidence.prepare(e)).toBeUndefined();
  expect(staged.go()).toBe(false);
  expect(staged.finish(staged.launchId, "not-started")).toBe(true);
  const noInput = () => {
    expect(f.db.inTransaction).toBe(true);
    return !f.db.get("SELECT 1 FROM messages WHERE session_id=? AND status='queued'", e.sessionId);
  };
  f.hub("worker.send", { workerId: e.workerId, text: "one more" });
  expect(evidence.seal(first, noInput)).toBe(false);
  expect(evidence.resume(first)).toBe(true);
  expect(delayed.register()).toBe(false);
  expect(evidence.prepare(e)).toBeDefined();
  const second = evidence.drain(e)!;
  expect(evidence.seal(first, ready)).toBe(false);
  expect(evidence.resume(first)).toBe(false);
  f.begin(e.workerId);
  f.end(e.workerId);
  expect(evidence.seal(second, noInput)).toBe(true);
});

it("stops admitting before shutdown but accepts outstanding terminal receipts", () => {
  const e = evidence.enroll(createWorker);
  const active = launch(e);
  const readyOnly = evidence.prepare(e)!;
  const staged = evidence.prepare(e)!;
  expect(staged.register()).toBe(true);
  evidence.stopLaunching();
  let attempts = 0;
  expect(() => evidence.enroll(() => { attempts++; return createWorker(); })).toThrow();
  expect(attempts).toBe(0);
  expect(evidence.prepare(e)).toBeUndefined();
  expect(readyOnly.register()).toBe(false);
  expect(staged.go()).toBe(false);
  expect(staged.finish(staged.launchId, "not-started")).toBe(true);
  expect(active.finish(active.launchId, "verified-empty")).toBe(true);
  expect(evidence.seal(evidence.drain(e)!, ready)).toBe(true);
  expect(evidence.renew(e, e)).toBeUndefined();
});

it("rechecks an actual Worker end at registration, go and resume without discarding a live launch", () => {
  const e = evidence.enroll(createWorker);
  const active = launch(e);
  const delayed = evidence.prepare(e)!;
  const staged = evidence.prepare(e)!;
  expect(staged.register()).toBe(true);
  f.hub("worker.end", { workerId: e.workerId });
  expect(delayed.register()).toBe(false);
  expect(staged.go()).toBe(false);
  expect(staged.finish(staged.launchId, "not-started")).toBe(true);
  const drain = evidence.drain(e)!;
  expect(evidence.resume(drain)).toBe(false);
  expect(evidence.seal(drain, ready)).toBe(false);
  expect(active.finish(active.launchId, "verified-empty")).toBe(true);
  expect(evidence.seal(drain, ready)).toBe(true);
  expect(evidence.renew(e, e)).toBeUndefined();
});

it("holds pending launches at capacity without evicting them or affecting ordinary work", () => {
  const e = evidence.enroll(createWorker);
  const tickets = Array.from({ length: MAX_PENDING_WORKER_LAUNCHES }, () => launch(e));
  expect(evidence.prepare(e)?.register()).toBe(false);
  expect(f.hub("worker.start", { task: "Run", title: "B", noWorktree: true }).data.worker.id).not.toBe(e.workerId);
  for (const t of tickets) expect(t.finish(t.launchId, "verified-empty")).toBe(true);
  expect(launch(e)).toBeDefined();
});

it("retains unresolved and sealed evidence through actual conversation cleanup", () => {
  const a = evidence.enroll(createWorker);
  const b = evidence.enroll(createWorker);
  const pending = launch(a);
  expect(pending.finish(pending.launchId, "lost")).toBe(false);
  expect(evidence.seal(evidence.drain(b)!, ready)).toBe(true);
  for (const e of [a, b]) f.hub("worker.end", { workerId: e.workerId });
  f.db.run("UPDATE actions SET status='done'");
  expect(f.ledger.purgeExpiredWorkerConversations(f.now() + WORKER_RETENTION_MS).purged).toEqual([a.workerId, b.workerId]);
  expect(state(a)).toBe("unknown");
  expect(state(b)).toBe("confirmed");
  expect(f.db.all("SELECT launch_id FROM worker_pending_launches")).toEqual([{ launch_id: pending.launchId }]);
  expect(() => f.db.run("DELETE FROM worker_executions WHERE worker_id=?", a.workerId)).toThrow(/FOREIGN KEY/);
});

it("refuses new registrations at the ledger limit and frees space only on settlement", () => {
  const e = evidence.enroll(createWorker);
  const first = launch(e);
  f.db.transaction(() => {
    for (let left = MAX_PENDING_LAUNCHES - 1; left > 0; left -= MAX_PENDING_WORKER_LAUNCHES) {
      const other = evidence.enroll(createWorker);
      const n = Math.min(left, MAX_PENDING_WORKER_LAUNCHES);
      f.db.run(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<?)
        INSERT INTO worker_pending_launches(launch_id,execution_id) SELECT ?||':'||i,? FROM ids`, n, other.executionId, other.executionId);
      f.db.run("UPDATE worker_executions SET registered=? WHERE execution_id=?", n, other.executionId);
    }
  });
  expect(evidence.prepare(e)!.register()).toBe(false);
  expect(first.finish(first.launchId, "verified-empty")).toBe(true);
  launch(e);
  expect(f.db.get("SELECT COUNT(*) AS n FROM worker_pending_launches")).toEqual({ n: MAX_PENDING_LAUNCHES });
});

it("reopens twice without replaying, forgetting or auto-sealing interrupted work", () => {
  const paths = { stateDir: f.root, dbFile: join(f.root, "restart.sqlite") };
  f.db.run("VACUUM INTO ?", paths.dbFile);
  const { db } = openStore(paths);
  const pending: string[] = [];
  const cases = new Map<Execution, string>();
  let sealed, complete, failedRecovery;
  try {
    evidence = createExitEvidence(db);
    const enroll = () => evidence.enroll(() => createWorker(db));
    for (const stage of ["registered", "started", "before-commit", "lost"]) {
      const e = enroll();
      const t = evidence.prepare(e)!;
      expect(t.register()).toBe(true);
      if (stage !== "registered") expect(t.go()).toBe(true);
      const d = evidence.drain(e)!;
      if (stage === "before-commit") {
        expect(() => db.transaction(() => {
          expect(t.finish(t.launchId, "verified-empty")).toBe(true);
          expect(evidence.seal(d, ready)).toBe(true);
          throw new Error("interrupted");
        })).toThrow("interrupted");
      }
      if (stage === "lost") expect(t.finish(t.launchId, "lost")).toBe(false);
      pending.push(t.launchId);
      cases.set(e, stage === "lost" ? "lost" : "interrupted");
    }
    complete = enroll();
    failedRecovery = enroll();
    const unavailable = enroll();
    evidence.unavailable(unavailable);
    cases.set(unavailable, "lost");
    const t = launch(complete);
    expect(t.finish(t.launchId, "verified-empty")).toBe(true);
    expect(evidence.drain(complete)).toBeDefined();
    sealed = enroll();
    expect(evidence.seal(evidence.drain(sealed)!, ready)).toBe(true);
    const snapshot = () => ["worker_executions", "worker_launch_guards", "worker_pending_launches"]
      .map(t => db.all(`SELECT * FROM ${t} ORDER BY rowid`));
    const before = snapshot();
    db.exec("PRAGMA user_version=77");
    expect(migrate(db).applied).toContain(78);
    expect(snapshot()).toEqual(before);
  } finally { db.close(); }
  for (let i = 0; i < 2; i++) {
    const reopened = openStore(paths);
    try {
      expect(reopened.migration.applied).toEqual([]);
      evidence = createExitEvidence(reopened.db);
      for (const [e, reason] of cases) {
        expect(evidence.current(e.workerId)).toEqual(e);
        expect(evidence.read(e)).toEqual({ state: "unknown", reason });
        expect(evidence.drain(e)).toBeUndefined();
        expect(evidence.prepare(e)).toBeUndefined();
        expect(evidence.renew(e, e)).toBeUndefined();
      }
      expect(state(sealed)).toBe("confirmed");
      expect(reopened.db.all("SELECT launch_id FROM worker_pending_launches ORDER BY rowid")).toEqual(pending.map(launch_id => ({ launch_id })));
      if (i === 0) {
        evidence.unavailable(failedRecovery);
        expect(state(complete)).toBe("unknown");
        expect(evidence.seal(evidence.drain(complete)!, ready)).toBe(true);
      }
      expect(evidence.drain(failedRecovery)).toBeUndefined();
      expect(evidence.read(failedRecovery)).toEqual({ state: "unknown", reason: "lost" });
      expect(state(complete)).toBe("confirmed");
    } finally { reopened.db.close(); }
  }
});

it("reclaims purged launch files and logs only after the pending launch seals", () => {
  const e = evidence.enroll(createWorker);
  const ticket = launch(e);
  f.hub("worker.end", { workerId: e.workerId });
  f.db.run("UPDATE actions SET status='done'");
  f.db.run("UPDATE agent_sessions SET status='ended' WHERE id=?", e.sessionId);
  const launchDir = join(f.root, "launch");
  const setupLogsDir = join(f.root, "setup");
  const dir = join(launchDir, String(e.sessionId));
  const log = workerSetupLogPath(setupLogsDir, e.workerId);
  mkdirSync(dir, { recursive: true });
  mkdirSync(setupLogsDir);
  writeFileSync(log, "test");
  const sweep = () => createLedgerWorkerRetention(createLedgerContext(f.db, {}), { launchDir, setupLogsDir })
    .purgeBatch(f.now() + WORKER_RETENTION_MS).purged;
  expect(sweep()).toEqual([e.workerId]);
  expect.soft([dir, log].map(existsSync)).toEqual([true, true]);
  expect(sweep()).toEqual([]);
  expect.soft([dir, log].map(existsSync)).toEqual([true, true]);
  expect(ticket.finish(ticket.launchId, "verified-empty")).toBe(true);
  expect(evidence.seal(evidence.drain(e)!, ready)).toBe(true);
  expect(sweep()).toEqual([]);
  expect([dir, log].map(existsSync)).toEqual([false, false]);
});
