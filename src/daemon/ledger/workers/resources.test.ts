import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openStore } from "../../store/index.ts";
import { PM_ARCHIVE_RETENTION_MS } from "../../../shared/limits.ts";
import { openTestDb } from "../../store/test-helpers.ts";
import { createWorkerExit } from "../../worker-exit.ts";
import { installLedgerGuards } from "../ledger.ts";
import { claimingSlot, workerOpsFixture } from "../test-helpers.ts";
import * as exits from "./exit-evidence.ts";
import * as readiness from "./resource-readiness.ts";
import { assertExecutionIn, reacquireIn, tryReleaseIn } from "./resources.ts";
import * as workers from "./ctx.ts";

const job = { title: "Test", task: "Run" };
let f: ReturnType<typeof workerOpsFixture>;
let w: ReturnType<typeof workers.createWorkersCtx>;
let evidence: ReturnType<typeof exits.createExitEvidence>;
let exit: ReturnType<typeof createWorkerExit>;
beforeEach(() => {
  const db = openTestDb();
  const capture = vi.spyOn(exits, "createExitEvidence");
  exit = createWorkerExit(db, () => { throw new Error("Unexpected launch"); });
  evidence = capture.mock.results[0]!.value;
  const ledger = vi.spyOn(workers, "createWorkersCtx");
  f = workerOpsFixture({ workerExit: exit }, db);
  w = ledger.mock.results[0]!.value;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await exit.close();
  await f.close();
});

function claim(slot = "lab") {
  return claimingSlot(exit, slot, () => f.ledger.hubCall(f.pm.sessionId, "worker.start", job, {
    workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false },
  })).data.worker;
}

it("cannot infer coverage from empty tables even with an observer", () => {
  const start = () => claim();
  expect(start).toThrow(/无法核实/);
  expect(f.db.all("SELECT * FROM workers")).toEqual([]);
});

it("keeps one source per unresolved predecessor without borrowing an execution", () => {
  f.db.run("INSERT INTO worker_resource_holds(slot,legacy_source) VALUES('lab','a'),('lab','b')");
  expect(f.db.all("SELECT worker_id,execution_id FROM worker_resource_holds")).toEqual(
    Array(2).fill({ worker_id: null, execution_id: null }));
});

function covered() {
  return vi.spyOn(readiness, "historyCovered").mockReturnValue(true);
}

function legacyStep() {
  const graph = f.db.run(`INSERT INTO task_graphs(project_id,pm_id,conversation_id,title,status,created_at,updated_at)
    VALUES(?,?,?,'Old','active',1,1)`, f.project.id, f.pm.pm.id, f.pm.conversation.id).lastInsertRowid;
  const step = f.db.run(`INSERT INTO task_graph_steps(graph_id,node_key,title,status,created_at,updated_at)
    VALUES(?,'s','Step','pending',1,1)`, graph).lastInsertRowid;
  f.db.run("INSERT INTO task_graph_step_slots(step_id,slot) VALUES(?,'lab')", step);
  return step;
}

it("does not unlock a name when one of two predecessor records or the step disappears", () => {
  covered();
  const start = () => claim();
  const step = legacyStep();
  f.db.run("INSERT INTO worker_resource_holds(slot,legacy_source) VALUES('lab','a'),('lab','b')");
  f.db.run("DELETE FROM task_graph_steps WHERE id=?", step);
  expect(start).toThrow(/正忙/);
  f.db.run("DELETE FROM worker_resource_holds WHERE slot='lab' AND legacy_source='a'");
  expect(start).toThrow(/正忙/);
  expect(f.db.all("SELECT * FROM worker_executions")).toEqual([]);
  f.db.run("DELETE FROM worker_resource_holds WHERE slot='lab' AND legacy_source='b'");
  expect(start().id).toBeGreaterThan(0);
});

function held() {
  covered();
  const { id } = claim();
  return evidence.current(id)!;
}

function release(e: exits.Execution) {
  const drain = evidence.drain(e)!;
  expect(drain).toBeDefined();
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", drain, () => true))).toBe(true);
  return drain;
}

it("rejects late E1 callbacks after explicit reacquisition on the same session", () => {
  const e = held();
  const check = (target: exits.Execution) => w.write(() => assertExecutionIn(f.db, evidence, "lab", target));
  check(e);
  const ticket = evidence.prepare(e)!;
  expect(ticket.register()).toBe(true);
  expect(ticket.go()).toBe(true);
  const drain = evidence.drain(e)!;
  const idle = vi.fn(() => true);
  const finish = () => w.write(() => tryReleaseIn(f.db, evidence, "lab", drain, idle));
  expect(finish()).toBe(false);
  idle.mockReturnValue(false);
  expect(ticket.finish(ticket.launchId, "verified-empty")).toBe(true);
  expect(finish()).toBe(false);
  expect(idle).toHaveBeenCalledOnce();
  idle.mockClear().mockReturnValue(true);
  expect(w.write(() => tryReleaseIn(f.db, evidence, "wrong", drain, idle))).toBe(false);
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", { ...drain, fence: "wrong" }, idle))).toBe(false);
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", { ...drain, execution: { ...e, generation: 2 } }, idle))).toBe(false);
  expect(idle).not.toHaveBeenCalled();
  expect(finish()).toBe(true);
  expect(idle).toHaveBeenCalledOnce();
  expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
  expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
  const next = w.write(() => reacquireIn(f.db, evidence, "lab", e));
  expect(next).toEqual({ ...e, executionId: expect.any(String) });
  expect(next.executionId).not.toBe(e.executionId);
  check(next);
  expect(() => check(e)).toThrow();
  expect(finish()).toBe(false);
  expect(ticket.finish(ticket.launchId, "verified-empty")).toBe(false);
  expect(evidence.canLaunch(next)).toBe(true);
  expect(f.db.all("SELECT execution_id FROM worker_resource_holds")).toEqual([{ execution_id: next.executionId }]);
});

it("rolls back a nested seal or renewal with the outer transaction", () => {
  const e = held();
  const d = evidence.drain(e)!;
  const finish = () => tryReleaseIn(f.db, evidence, "lab", d, () => true);
  expect(finish).toThrow(/outside/);
  expect(() => w.write(() => w.write(finish))).toThrow(/outer transaction/);
  expect(() => w.write(() => {
    expect(finish()).toBe(true);
    throw new Error("abort seal");
  })).toThrow(/abort seal/);
  expect(evidence.draining(d)).toBeDefined();
  f.db.exec("CREATE TEMP TRIGGER drop_release BEFORE DELETE ON worker_resource_holds BEGIN SELECT RAISE(IGNORE); END");
  w.write(() => expect(finish).toThrow(/释放/));
  expect(evidence.draining(d)).toBeDefined();
  f.db.exec("DROP TRIGGER drop_release");
  expect(w.write(finish)).toBe(true);
  const renew = () => reacquireIn(f.db, evidence, "lab", e);
  expect(() => w.write(() => {
    renew();
    throw new Error("abort renewal");
  })).toThrow(/abort renewal/);
  expect(evidence.current(e.workerId)).toEqual(e);
  expect(evidence.read(e)).toEqual({ state: "confirmed" });
  expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
  expect(w.write(renew).executionId).not.toBe(e.executionId);
});

it.each(["count", "guard", "owner", "unavailable"])("refuses to seal after losing %s evidence", fault => {
  const e = held();
  const drain = evidence.drain(e)!;
  if (fault === "count") f.db.run("UPDATE worker_executions SET registered=1");
  if (fault === "guard") f.db.run("DELETE FROM worker_launch_guards");
  if (fault === "owner") f.db.run("UPDATE worker_executions SET owner='someone-else'");
  if (fault === "unavailable") evidence.unavailable(e);
  expect(evidence.read(e).state).toBe("unknown");
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", drain, () => true))).toBe(false);
  expect(f.db.all("SELECT execution_id FROM worker_resource_holds")).toEqual([{ execution_id: e.executionId }]);
  expect(() => claim()).toThrow(/正忙/);
});

it("rejects direct identity changes, deletion, borrowed executions and name collisions", () => {
  const e = held();
  const other = evidence.current(claim("other").id)!;
  for (const sql of [
    "DELETE FROM worker_resource_holds", "DELETE FROM worker_resource_requests", "DELETE FROM worker_executions",
    "UPDATE worker_executions SET execution_id='changed'", "UPDATE worker_resource_holds SET slot='lab2'",
    "UPDATE worker_resource_requests SET slot='lab2'", "DELETE FROM workers",
    "INSERT INTO worker_resource_holds(slot,legacy_source) VALUES('lab','a')",
  ]) expect(() => f.db.run(sql)).toThrow();
  release(e);
  expect(() => f.db.run("UPDATE worker_resource_requests SET slot='x' WHERE worker_id=?", e.workerId)).toThrow(/fixed_resource/);
  expect(() => f.db.run("DELETE FROM worker_resource_requests WHERE worker_id=?", e.workerId)).toThrow(/fixed_resource/);
  expect(() => f.db.run("INSERT OR REPLACE INTO worker_resource_requests VALUES(?,'x')", e.workerId)).toThrow(/fixed_resource/);
  const insert = (slot: string, id: string) =>
    f.db.run("INSERT INTO worker_resource_holds(slot,worker_id,execution_id) VALUES(?,?,?)", slot, e.workerId, id);
  expect(() => insert("lab", other.executionId)).toThrow(/FOREIGN KEY/);
  expect(() => insert("wrong", e.executionId)).toThrow(/FOREIGN KEY/);
  expect(() => insert("other", e.executionId)).toThrow(/slot_held/);
  f.db.run("INSERT INTO worker_resource_holds(slot,legacy_source) VALUES('lab','unknown')");
  expect(() => insert("lab", e.executionId)).toThrow(/slot_held/);
  expect(() => w.write(() => reacquireIn(f.db, evidence, "lab", e))).toThrow(/正忙/);
  expect(evidence.current(e.workerId)).toEqual(e);
  expect(f.db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("enforces canonical slot names including the SQLite NUL boundary", () => {
  const insert = (slot: string) => f.db.run("INSERT INTO worker_resource_holds(slot,legacy_source) VALUES(?,'a')", slot);
  for (const invalid of ["", "Lab", "lab ", "lab\0x", "a".repeat(33)]) {
    expect(() => insert(invalid)).toThrow(/CHECK/);
  }
  expect(insert("0").changes).toBe(1);
  expect(insert("a-".repeat(16)).changes).toBe(1);
});

it("blocks archived deletion even after an independent seal until the hold is gone", () => {
  const e = held();
  f.ledger.archivePm(f.pm.pm.id);
  const purge = () => f.ledger.purgeExpiredArchivedPms(f.now() + PM_ARCHIVE_RETENTION_MS);
  expect(purge()).toEqual([]);
  expect(evidence.seal(evidence.drain(e)!, () => true)).toBe(true);
  expect(exit.blocksCleanup(e.workerId)).toBe(true);
  expect(purge()).toEqual([]);
  expect(f.db.all("SELECT worker_id FROM worker_resource_holds")).toEqual([{ worker_id: e.workerId }]);
});


it.each(["worker_resource_requests", "worker_resource_holds"])("fails guard installation on a current ledger missing %s", table => {
  f.db.exec(`DROP TABLE ${table}`);
  expect(() => installLedgerGuards(f.db)).toThrow(new RegExp(`no such table: (main\\.)?${table}`));
});

it("keeps holds, interrupted evidence, old inputs and receipts through two store reopens", () => {
  const e = held();
  const ticket = evidence.prepare(e)!;
  expect(ticket.register()).toBe(true);
  f.db.run("INSERT INTO worker_resource_holds(slot,legacy_source) VALUES('other','one'),('other','two')");
  const paths = { stateDir: f.root, dbFile: join(f.root, "restart.sqlite") };
  const snapshot = (db: typeof f.db) => ["worker_resource_holds", "worker_resource_requests", "worker_launch_guards",
    "worker_executions", "worker_pending_launches", "messages", "actions", "task_group_requests"]
    .map(table => db.all(`SELECT * FROM ${table} ORDER BY rowid`));
  const before = snapshot(f.db);
  f.db.exec("DROP TRIGGER IF EXISTS code_worker_resource_lifetime");
  f.db.run("VACUUM INTO ?", paths.dbFile);
  for (let i = 0; i < 2; i++) {
    const { db, migration } = openStore(paths);
    try {
      expect(migration.applied).toEqual([]);
      installLedgerGuards(db);
      expect(() => db.run("DELETE FROM worker_resource_requests WHERE worker_id=?", e.workerId)).toThrow(/fixed_resource/);
      expect(() => db.run("DELETE FROM worker_resource_holds WHERE worker_id=?", e.workerId)).toThrow(/execution_not_sealed/);
      const restarted = exits.createExitEvidence(db);
      expect(restarted.read(e)).toEqual({ state: "unknown", reason: "interrupted" });
      expect(restarted.drain(e)).toBeUndefined();
      expect(() => db.transaction(() => assertExecutionIn(db, restarted, "lab", e))).toThrow();
      expect(() => db.transaction(() => reacquireIn(db, restarted, "lab", e))).toThrow();
      expect(snapshot(db)).toEqual(before);
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    } finally { db.close(); }
  }
});

it("rejects old evidence and a different name before renewing a released claim", () => {
  const e = held();
  release(e);
  const renew = (previous = e, slot = "lab") => w.write(() => reacquireIn(f.db, evidence, slot, previous));
  expect(() => renew(e, "other")).toThrow(/上次执行/);
  const second = renew();
  release(second);
  expect(() => renew(e)).toThrow(/上次执行/);
  vi.mocked(readiness.historyCovered).mockReturnValueOnce(false);
  expect(() => renew(second)).toThrow(/无法核实/);
  f.db.run("DELETE FROM worker_launch_guards");
  expect(() => renew(second)).toThrow(/上次执行/);
  expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
});

it("rechecks the original claim, owner, name and generation for each continuation", () => {
  const e = held();
  const check = (target = e, slot = "lab") => w.write(() => assertExecutionIn(f.db, evidence, slot, target));
  check();
  expect(() => check(e, "other")).toThrow();
  expect(() => check({ ...e, sessionId: f.pm.sessionId })).toThrow();
  expect(() => check({ ...e, generation: 2 })).toThrow();
  expect(() => check({ ...e, workspaceRevision: 1 })).toThrow();
  vi.mocked(readiness.historyCovered).mockReturnValueOnce(false);
  expect(() => check()).toThrow(/无法核实/);
  const d = evidence.drain(e)!;
  expect(() => check()).toThrow();
  expect(evidence.resume(d)).toBe(true);
  check();
  const nextDrain = evidence.drain(e)!;
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", d, () => true))).toBe(false);
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", nextDrain, () => true))).toBe(true);
});

it("does not let a second owner take a released name until explicit retry", () => {
  const e = held();
  const rival = () => claim();
  expect(rival).toThrow(/正忙/);
  release(e);
  expect(f.db.all("SELECT id FROM workers")).toEqual([{ id: e.workerId }]);
  const other = rival().id;
  expect(other).not.toBe(e.workerId);
  expect(() => w.write(() => reacquireIn(f.db, evidence, "lab", e))).toThrow(/正忙/);
  expect(f.db.all("SELECT worker_id FROM worker_resource_holds")).toEqual([{ worker_id: other }]);
  expect(f.db.all("SELECT slot FROM worker_resource_requests")).toHaveLength(2);
  expect(() => f.db.run("INSERT OR REPLACE INTO worker_resource_holds(slot,worker_id,execution_id) VALUES(?,?,?)",
    "lab", e.workerId, e.executionId)).toThrow(/slot_held/);
});

it("leaves ordinary and group-only starts unclaimed", () => {
  const task = { title: job.title, task: job.task, noWorktree: true };
  f.hub("worker.start", task);
  f.hub("worker.start", { ...task, newGroup: "Team", requestId: "req" });
  expect(f.db.all("SELECT id FROM workers")).toHaveLength(2);
  expect(f.db.all("SELECT * FROM task_group_requests")).toHaveLength(1);
  for (const table of ["worker_resource_holds", "worker_resource_requests", "worker_executions", "worker_launch_guards"]) {
    expect(f.db.all(`SELECT * FROM ${table}`)).toEqual([]);
  }
});

it("has no live release path without exclusive driver and business-idle verification", () => {
  const e = held();
  const d = exit.drain(e)!;
  expect(evidence.draining(d)?.pending).toBe(0);
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", d, () => false))).toBe(false);
  expect(evidence.draining(d)).toBeDefined();
  expect(f.db.all("SELECT execution_id FROM worker_resource_holds")).toEqual([{ execution_id: e.executionId }]);
});
