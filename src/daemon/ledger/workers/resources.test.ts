import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HubArgs } from "../../../shared/hub.ts";
import * as protection from "../../../shared/worker-protection.ts";
import { openStore } from "../../store/index.ts";
import { PM_ARCHIVE_RETENTION_MS } from "../../../shared/limits.ts";
import { openTestDb } from "../../store/test-helpers.ts";
import { createWorkerExit } from "../../worker-exit.ts";
import { installLedgerGuards } from "../ledger.ts";
import { workerOpsFixture } from "../test-helpers.ts";
import * as exits from "./exit-evidence.ts";
import * as readiness from "./resource-readiness.ts";
import { assertExecutionIn, reacquireIn, tryReleaseIn } from "./resources.ts";
import { queueStep, writeStepSlot } from "../task-graphs/slots.ts";
import * as workers from "./ctx.ts";
import { startIn } from "./start.ts";

const job = { title: "Test", task: "Run", slot: "lab", requestId: "req" };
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

function preflight(args: HubArgs<"worker.start"> = job, session = f.pm.sessionId) {
  const dispatchScope = f.ledger.inspectDispatch!(session, args);
  expect(dispatchScope).toBeDefined();
  return () => f.ledger.hubCall(session, "worker.start", args, {
    dispatchScope, workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false },
  }).data.worker;
}

function allowInput() {
  vi.spyOn(protection, "missingProtections").mockImplementation(keys => keys.filter(k => k !== "resourceClaims"));
}

it("keeps the public gate and rejects isolated request ids", () => {
  expect(() => f.hub("worker.start", job)).toThrow(/resourceClaims/);
  const orphan = { title: "Test", task: "Run", requestId: "req", noWorktree: true };
  expect(() => f.hub("worker.start", orphan)).toThrow(/request-id/);
  expect(() => f.ledger.inspectDispatch!(f.pm.sessionId, orphan)).toThrow(/request-id/);
  expect(f.db.all("SELECT * FROM workers")).toEqual([]);
});

it("cannot infer coverage from empty tables even with an observer", () => {
  allowInput();
  const start = preflight();
  expect(start).toThrow(/无法核实/);
  expect(f.db.all("SELECT * FROM workers")).toEqual([]);
});

it("keeps one source per unresolved predecessor without borrowing an execution", () => {
  f.db.run("INSERT INTO worker_resource_holds(slot,legacy_source) VALUES('lab','a'),('lab','b')");
  expect(f.db.all("SELECT worker_id,execution_id FROM worker_resource_holds")).toEqual(
    Array(2).fill({ worker_id: null, execution_id: null }));
});

function covered() {
  allowInput();
  return vi.spyOn(readiness, "historyCovered").mockReturnValue(true);
}

function secondProject() {
  const folder = join(f.root, "other");
  mkdirSync(folder);
  const { sessionId } = f.ledger.createPm({ name: "Second", persona: "", vendor: "claude" });
  f.ledger.hubCall(sessionId, "project.create", { folder });
  return sessionId;
}

function watch() {
  const events: string[] = [];
  const record = (type: string) => events.push(f.db.inTransaction ? "early" : type);
  f.ledger.onChange(e => record(e.type));
  f.ledger.onActionEnqueued(e => record(e.type));
  const timers = vi.spyOn(w.maxTimeTimers, "set");
  const snapshot = () => ({
    rows: ["workers", "conversations", "agent_sessions", "messages", "actions", "task_groups", "task_group_events",
      "task_group_requests", "worker_turn_timeouts", "worker_resource_requests", "worker_resource_holds",
      "worker_executions", "worker_launch_guards", "task_graph_step_slots"].map(table => f.db.all(`SELECT * FROM ${table}`)),
    events: [...events], timers: timers.mock.calls.length,
  });
  return { events, snapshot };
}

it("commits once after two preflights and rolls back the competing project including its group and member", () => {
  covered();
  const other = secondProject();
  const earlier = f.hub("worker.start", { task: "Old", title: "Old", noWorktree: true }).data.worker.id;
  f.hub("worker.end", { workerId: earlier });
  const args = { ...job, newGroup: "Group", include: [earlier] };
  const lose = preflight(args);
  const win = preflight(job, other);
  const { events, snapshot } = watch();
  const before = snapshot();
  const owner = win();
  expect(owner.taskGroup).toBeUndefined();
  expect(events).toEqual(expect.arrayContaining(["message.created", "worktree.create"]));
  expect(events).not.toContain("early");
  const committed = snapshot();
  expect(committed.timers).toBeGreaterThan(before.timers);
  expect(f.db.all("SELECT worker_id,group_id FROM task_group_requests")).toEqual([{ worker_id: owner.id, group_id: null }]);
  expect(f.db.all("SELECT * FROM task_groups")).toEqual([]);
  expect(lose).toThrow(/本机资源正忙/);
  expect(preflight(job, other)().id).toBe(owner.id);
  expect(preflight({ ...job, slot: "other" }, other)).toThrow(/request-id/);
  expect(preflight({ ...job, task: "Other" }, other)).toThrow(/request-id/);
  expect(snapshot()).toEqual(committed);
  const next = preflight({ ...args, slot: "other" })();
  expect(next.taskGroup?.name).toBe("Group");
  expect(f.db.all("SELECT worker_id FROM task_group_events WHERE kind='joined' ORDER BY id"))
    .toEqual([{ worker_id: earlier }, { worker_id: next.id }]);
  expect(f.db.all("SELECT slot FROM worker_resource_holds ORDER BY slot")).toEqual([{ slot: "lab" }, { slot: "other" }]);
});

it.each([false, true])("discards notifications and timers after a late abort, grouped=%s", grouped => {
  covered();
  const start = preflight(grouped ? { ...job, newGroup: "Test" } : job);
  const { events, snapshot } = watch();
  const before = snapshot();
  f.db.exec(`CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON hub_calls WHEN NEW.ok=1
    AND EXISTS (SELECT 1 FROM worker_turn_timeouts) AND EXISTS (SELECT 1 FROM worker_resource_holds)
    AND EXISTS (SELECT 1 FROM task_group_requests) AND EXISTS (SELECT 1 FROM actions WHERE type='worktree.create')
    BEGIN SELECT RAISE(ABORT,'late abort'); END`);
  expect(start).toThrow(/late abort/);
  expect(snapshot()).toEqual(before);
  f.db.exec("DROP TRIGGER fail_audit");
  const worker = start();
  expect(events).toContain("worktree.create");
  expect(snapshot().timers).toBeGreaterThan(before.timers);
  const committed = snapshot();
  expect(start().id).toBe(worker.id);
  expect(snapshot()).toEqual(committed);
});

it("rejects unsupported workspaces, stale scopes and guest replay", () => {
  covered();
  expect(preflight({ ...job, noWorktree: true })).toThrow(/监护/);
  const stale = preflight();
  f.db.run("UPDATE projects SET updated_at=updated_at+1");
  expect(stale).toThrow(/预检/);
  const start = preflight();
  const { id } = start();
  expect(() => f.ledger.hubCall(f.sessionOf(id), "worker.start", job)).toThrow();
  const origin = { kind: "feishu", openId: "ou_guest1", name: "guest", role: "guest", mode: "shared", guestTier: "collaborator", context: [] };
  f.db.run(`INSERT INTO messages(conversation_id,session_id,sender,kind,text,meta,dedupe_key,status,created_at,updated_at)
    VALUES(?,?,'user','text','group',?,'guest','processing',1,1)`, f.pm.conversation.id, f.pm.sessionId, JSON.stringify({ origin }));
  expect(start).toThrow(/访客/);
  expect(() => preflight()).toThrow(/访客/);
});

function legacyStep() {
  const graph = f.db.run(`INSERT INTO task_graphs(project_id,pm_id,conversation_id,title,status,created_at,updated_at)
    VALUES(?,?,?,'Old','active',1,1)`, f.project.id, f.pm.pm.id, f.pm.conversation.id).lastInsertRowid;
  const step = f.db.run(`INSERT INTO task_graph_steps(graph_id,node_key,title,status,created_at,updated_at)
    VALUES(?,'s','Step','pending',1,1)`, graph).lastInsertRowid;
  writeStepSlot(f.db, step, job.slot);
  return step;
}

it("respects a running step without a Worker and each live FIFO position without queuing", () => {
  covered();
  const session = secondProject();
  const start = preflight(job, session);
  const step = legacyStep();
  // Test the business transaction before a separate failed hub audit can dispatch the free graph waiter.
  const caller = w.persona.pmSession(session)!;
  const check = () => {
    const before = f.db.all("SELECT * FROM task_graph_step_slots");
    expect(() => w.write(p => startIn(w, p, caller, job, {
      workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false },
    }))).toThrow(/本机资源正忙/);
    expect(f.db.all("SELECT * FROM task_graph_step_slots")).toEqual(before);
    expect(f.db.all("SELECT * FROM workers")).toEqual([]);
  };
  f.db.run("UPDATE task_graph_steps SET status='running' WHERE id=?", step);
  check();
  f.db.run("UPDATE task_graph_steps SET status='pending' WHERE id=?", step);
  queueStep(f.db, step, 17);
  check();
  f.db.run("INSERT INTO pm_archives VALUES(?,1)", f.pm.pm.id);
  expect(start().id).toBeGreaterThan(0);
  expect(f.db.all("SELECT queued_at FROM task_graph_step_slots")).toEqual([{ queued_at: 17 }]);
});

it("does not unlock a name when one of two predecessor records or the step disappears", () => {
  covered();
  const start = preflight();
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
  const id = preflight()().id;
  return evidence.current(id)!;
}

function release(e: exits.Execution) {
  const drain = evidence.drain(e)!;
  expect(drain).toBeDefined();
  vi.spyOn(readiness, "idleAndExclusive").mockReturnValue(true);
  expect(w.write(() => tryReleaseIn(f.db, evidence, job.slot, drain))).toBe(true);
  return drain;
}

it("rejects late E1 callbacks after explicit reacquisition on the same session", () => {
  const e = held();
  const check = (target: exits.Execution) => w.write(() => assertExecutionIn(f.db, evidence, job.slot, target));
  check(e);
  const ticket = evidence.prepare(e)!;
  expect(ticket.register()).toBe(true);
  expect(ticket.go()).toBe(true);
  const drain = evidence.drain(e)!;
  const finish = () => w.write(() => tryReleaseIn(f.db, evidence, job.slot, drain));
  expect(finish()).toBe(false);
  const idle = vi.spyOn(readiness, "idleAndExclusive").mockReturnValue(true);
  expect(finish()).toBe(false);
  idle.mockReturnValue(false);
  expect(ticket.finish(ticket.launchId, "verified-empty")).toBe(true);
  expect(finish()).toBe(false);
  expect(idle).toHaveBeenCalledOnce();
  idle.mockClear().mockReturnValue(true);
  expect(w.write(() => tryReleaseIn(f.db, evidence, "wrong", drain))).toBe(false);
  expect(w.write(() => tryReleaseIn(f.db, evidence, job.slot, { ...drain, fence: "wrong" }))).toBe(false);
  expect(w.write(() => tryReleaseIn(f.db, evidence, job.slot, { ...drain, execution: { ...e, generation: 2 } }))).toBe(false);
  expect(idle).not.toHaveBeenCalled();
  expect(finish()).toBe(true);
  expect(idle).toHaveBeenCalledWith(f.db, job.slot, e, drain.fence);
  expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
  expect(preflight()().id).toBe(e.workerId);
  expect(f.db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
  const next = w.write(() => reacquireIn(f.db, evidence, job.slot, e));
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
  vi.spyOn(readiness, "idleAndExclusive").mockReturnValue(true);
  const finish = () => tryReleaseIn(f.db, evidence, job.slot, d);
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
  const renew = () => reacquireIn(f.db, evidence, job.slot, e);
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
  vi.spyOn(readiness, "idleAndExclusive").mockReturnValue(true);
  if (fault === "count") f.db.run("UPDATE worker_executions SET registered=1");
  if (fault === "guard") f.db.run("DELETE FROM worker_launch_guards");
  if (fault === "owner") f.db.run("UPDATE worker_executions SET owner='someone-else'");
  if (fault === "unavailable") evidence.unavailable(e);
  expect(evidence.read(e).state).toBe("unknown");
  expect(w.write(() => tryReleaseIn(f.db, evidence, job.slot, drain))).toBe(false);
  expect(f.db.all("SELECT execution_id FROM worker_resource_holds")).toEqual([{ execution_id: e.executionId }]);
  expect(preflight({ ...job, requestId: "other" })).toThrow(/正忙/);
});

it("rejects direct identity changes, deletion, borrowed executions and name collisions", () => {
  const e = held();
  const other = evidence.current(preflight({ ...job, slot: "other", requestId: "second" })().id)!;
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
  expect(() => w.write(() => reacquireIn(f.db, evidence, job.slot, e))).toThrow(/正忙/);
  expect(evidence.current(e.workerId)).toEqual(e);
  expect(f.db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("enforces canonical slot names including the SQLite NUL boundary", () => {
  const insert = (slot: string) => f.db.run("INSERT INTO worker_resource_holds(slot,legacy_source) VALUES(?,'a')", slot);
  for (const invalid of ["", "Lab", "lab ", "lab\0x", "a".repeat(33)]) {
    expect(() => insert(invalid)).toThrow(/CHECK/);
    expect(() => f.hub("worker.start", { ...job, slot: invalid })).toThrow(/--slot/);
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

it("permits ordinary cleanup after release and keeps unrelated legacy sources", () => {
  const e = held();
  release(e);
  f.db.run("INSERT INTO worker_resource_holds(slot,legacy_source) VALUES('lab','older')");
  f.ledger.archivePm(f.pm.pm.id);
  expect(f.ledger.purgeExpiredArchivedPms(f.now() + PM_ARCHIVE_RETENTION_MS)).toEqual([f.pm.pm.id]);
  expect(f.db.all("SELECT * FROM worker_resource_requests")).toEqual([]);
  expect(f.db.all("SELECT legacy_source FROM worker_resource_holds")).toEqual([{ legacy_source: "older" }]);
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
      expect(() => db.transaction(() => assertExecutionIn(db, restarted, job.slot, e))).toThrow();
      expect(() => db.transaction(() => reacquireIn(db, restarted, job.slot, e))).toThrow();
      expect(snapshot(db)).toEqual(before);
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    } finally { db.close(); }
  }
});

it("rejects old evidence and a different name before renewing a released claim", () => {
  const e = held();
  release(e);
  const renew = (previous = e, slot = job.slot) => w.write(() => reacquireIn(f.db, evidence, slot, previous));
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
  const check = (target = e, slot = job.slot) => w.write(() => assertExecutionIn(f.db, evidence, slot, target));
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
  vi.spyOn(readiness, "idleAndExclusive").mockReturnValue(true);
  expect(w.write(() => tryReleaseIn(f.db, evidence, job.slot, d))).toBe(false);
  expect(w.write(() => tryReleaseIn(f.db, evidence, job.slot, nextDrain))).toBe(true);
});

it("does not let a second owner take a released name until explicit retry", () => {
  const e = held();
  const rival = preflight({ ...job, requestId: "contender" });
  expect(rival).toThrow(/正忙/);
  release(e);
  expect(f.db.all("SELECT id FROM workers")).toEqual([{ id: e.workerId }]);
  const other = rival().id;
  expect(other).not.toBe(e.workerId);
  expect(() => w.write(() => reacquireIn(f.db, evidence, job.slot, e))).toThrow(/正忙/);
  expect(f.db.all("SELECT worker_id FROM worker_resource_holds")).toEqual([{ worker_id: other }]);
  expect(f.db.all("SELECT slot FROM worker_resource_requests")).toHaveLength(2);
  expect(() => f.db.run("INSERT OR REPLACE INTO worker_resource_holds(slot,worker_id,execution_id) VALUES(?,?,?)",
    job.slot, e.workerId, e.executionId)).toThrow(/slot_held/);
});

it("leaves ordinary and group-only starts unclaimed", () => {
  const task = { title: job.title, task: job.task, noWorktree: true };
  f.hub("worker.start", task);
  f.hub("worker.start", { ...task, newGroup: "Team", requestId: job.requestId });
  expect(f.db.all("SELECT id FROM workers")).toHaveLength(2);
  expect(f.db.all("SELECT * FROM task_group_requests")).toHaveLength(1);
  for (const table of ["worker_resource_holds", "worker_resource_requests", "worker_executions", "worker_launch_guards"]) {
    expect(f.db.all(`SELECT * FROM ${table}`)).toEqual([]);
  }
});

it("discards only the failed protected start if its caller catches the conflict inside a write", () => {
  covered();
  const caller = w.persona.pmSession(f.pm.sessionId)!;
  const { snapshot } = watch();
  const before = snapshot();
  let committed = false;
  w.write(p => {
    p.after.push(() => { committed = true; });
    const attempt = (id: string) => startIn(w, p, caller, { ...job, newGroup: id, requestId: id }, {
      workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false },
    });
    attempt("winner");
    const afterWinner = snapshot();
    expect(afterWinner.timers).toBe(before.timers);
    expect(afterWinner.events).toEqual([]);
    expect(() => attempt("loser")).toThrow(/正忙/);
    expect(snapshot()).toEqual(afterWinner);
  });
  expect(committed).toBe(true);
  expect(snapshot().timers).toBe(before.timers + 1);
  expect(snapshot().events.filter(t => t === "session.created")).toHaveLength(1);
  expect(f.db.all("SELECT name FROM task_groups")).toEqual([{ name: "winner" }]);
});

it("has no live release path without exclusive driver and business-idle verification", () => {
  const e = held();
  const d = exit.drain(e)!;
  expect(evidence.draining(d)?.pending).toBe(0);
  expect(w.write(() => tryReleaseIn(f.db, evidence, job.slot, d))).toBe(false);
  expect(evidence.draining(d)).toBeDefined();
  expect(f.db.all("SELECT execution_id FROM worker_resource_holds")).toEqual([{ execution_id: e.executionId }]);
});

it("refuses admission before inserting a Worker when no observer is available", async () => {
  covered();
  const ordinary = workerOpsFixture();
  try {
    const { ledger, pm, db } = ordinary;
    const dispatchScope = ledger.inspectDispatch!(pm.sessionId, job);
    expect(() => ledger.hubCall(pm.sessionId, "worker.start", job, {
      dispatchScope, workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false },
    })).toThrow(/监护/);
    expect(db.all("SELECT * FROM workers")).toEqual([]);
    expect(db.all("SELECT * FROM task_group_requests")).toEqual([]);
  } finally { await ordinary.close(); }
});
