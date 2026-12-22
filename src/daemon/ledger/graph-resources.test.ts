import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { probeWorkspace } from "../git/git.ts";
import { DEFAULT_MIGRATIONS_DIR, loadMigrations, openStore } from "../store/index.ts";
import { openTestDb, writeMigrationManifest } from "../store/test-helpers.ts";
import { prepareResources } from "./task-graphs/resource-recovery.ts";
import { createLedger } from "./ledger.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WORK_CAPABILITIES } from "../../shared/task-groups.ts";
import { createWorkerExit } from "../worker-exit.ts";
import { workerOpsFixture } from "./test-helpers.ts";
import { freeSlotsWithWaiters, slotConflictOf, slotHolderOf, slotWaitersOf } from "./task-graphs/slots.ts";
import * as workers from "./workers/ctx.ts";
import * as exits from "./workers/exit-evidence.ts";
import { tryReleaseIn } from "./workers/resources.ts";

let f: ReturnType<typeof workerOpsFixture>;
let exit: ReturnType<typeof createWorkerExit>;
let w: ReturnType<typeof workers.createWorkersCtx>;
let evidence: ReturnType<typeof exits.createExitEvidence>;
const workspace = { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } as const;
beforeEach(() => {
  Object.assign(WORK_CAPABILITIES, { resourceClaims: true });
  const db = openTestDb();
  const capture = vi.spyOn(exits, "createExitEvidence");
  exit = createWorkerExit(db, () => { throw new Error("Unexpected launch"); });
  evidence = capture.mock.results[0]!.value;
  const ledger = vi.spyOn(workers, "createWorkersCtx");
  f = workerOpsFixture({ workerExit: exit }, db);
  w = ledger.mock.results[0]!.value;
  f.ledger.recoverAfterRestart();
});
afterEach(async () => {
  Object.assign(WORK_CAPABILITIES, { resourceClaims: false });
  vi.restoreAllMocks();
  await exit.close();
  await f.close();
});

function graph(title: string, extra: object = {}) {
  const spec = { title, steps: [{ key: "use", title: "Use", brief: "Go", deps: [], slot: "lab", ...extra }] };
  return f.ledger.hubCall(f.pm.sessionId, "graph.create", { specJson: JSON.stringify(spec) }, { workspace }).data.graph;
}

function start(requestId = "first", slot = "lab") {
  const job = { title: "Test", task: "Run", slot, requestId };
  const dispatchScope = f.ledger.inspectDispatch!(f.pm.sessionId, job);
  return f.ledger.hubCall(f.pm.sessionId, "worker.start", job, { dispatchScope, workspace }).data.worker;
}

function queueRows(db = f.db) {
  return db.all(`SELECT n.graph_id, n.status, n.waiting_for, n.active_worker_id, s.queued_at
    FROM task_graph_steps n JOIN task_graph_step_slots s ON s.step_id=n.id
    WHERE s.queued_at IS NOT NULL ORDER BY s.queued_at,s.step_id`);
}

function freeQueue() {
  mkdirSync(join(f.folder, ".git"));
  writeFileSync(join(f.folder, ".git", "HEAD"), "a".repeat(40) + "\n");
  const owner = graph("Manual", { brief: undefined });
  const second = graph("Second", { brief: undefined });
  f.hub("graph.patch", { graphId: second.id, specJson: JSON.stringify({ updateSteps: [{ key: "use", brief: "Later" }] }) });
  f.db.run("UPDATE task_graph_steps SET status='running',waiting_for=NULL WHERE graph_id=?", owner.id);
  const first = graph("First");
  f.advance(100);
  f.hub("worker.start", { graphId: second.id, node: "use" });
  f.db.run("UPDATE task_graph_steps SET status='waiting',waiting_for='pm' WHERE graph_id=?", owner.id);
  expect(freeSlotsWithWaiters(f.db)).toEqual(["lab"]);
  return [first.id, second.id] as const;
}

it("preserves a free FIFO across repeated observer and switch changes before dispatching only its head", async () => {
  const queuedAt = f.now();
  const [first, second] = freeQueue();
  const original = queueRows();
  const messages = (db = f.db) => db.all("SELECT id FROM messages WHERE conversation_id=?", f.pm.conversation.id);
  expect(original).toEqual([first, second].map((graph_id, i) => ({
    graph_id, status: "pending", waiting_for: null, active_worker_id: null, queued_at: queuedAt + i * 100,
  })));
  const paths = { stateDir: f.root, dbFile: join(f.root, "queued.sqlite") };
  f.db.run("VACUUM INTO ?", paths.dbFile);
  for (const [resourceClaims, observed] of [[false, true], [true, false], [false, false], [true, true]] as const) {
    Object.assign(WORK_CAPABILITIES, { resourceClaims });
    const { db } = openStore(paths);
    const runtime = createWorkerExit(db, observed ? () => { throw Error("Unexpected launch"); } : undefined);
    const ledger = createLedger(db, { workerExit: runtime, userHome: f.root, dataHome: join(f.root, "state"),
      pmHomeRoot: join(f.root, "pm"), worktreesDir: join(f.root, "worktrees"), osSandboxed: () => true });
    try {
      const commit = (label: string) => ledger.createPm({ name: `${label}-${resourceClaims}-${observed}`, persona: "" });
      commit("Before");
      expect(queueRows(db)).toEqual(original);
      const changes: number[] = [];
      ledger.onChange(change => { if (change.type === "task_graph.updated") changes.push(change.data.graph.id); });
      ledger.recoverAfterRestart();
      expect(changes).toContain(second);
      changes.length = 0;
      commit("After");
      commit("Again");
      expect(changes).toEqual([]);
      if (resourceClaims && observed) {
        expect(queueRows(db)).toEqual([original[1]]);
        expect(slotHolderOf(db, "lab")).toMatchObject({ graphId: first });
        expect(db.all("SELECT * FROM workers")).toHaveLength(1);
        expect(db.all("SELECT * FROM actions WHERE type='worktree.create'")).toHaveLength(1);
        expect(db.all("SELECT * FROM worker_resource_holds")).toHaveLength(1);
      } else {
        expect(queueRows(db)).toEqual(original);
        expect(slotHolderOf(db, "lab")).toBeNull();
        expect(freeSlotsWithWaiters(db)).toEqual([]);
        expect(db.all("SELECT * FROM workers")).toEqual([]);
        expect(db.all("SELECT * FROM worker_resource_holds")).toEqual([]);
        expect(messages(db)).toEqual(messages());
      }
    } finally { ledger.close(); await runtime.close(); db.close(); }
  }
});

it.each(["disabled", "stopping"])("keeps queue positions on recompute and manual dispatch while %s", mode => {
  const [first, second] = freeQueue();
  const original = queueRows();
  if (mode === "disabled") Object.assign(WORK_CAPABILITIES, { resourceClaims: false });
  else exit.stopLaunching();
  const patch = (spec: object) => f.ledger.hubCall(f.pm.sessionId, "graph.patch", { graphId: first, specJson: JSON.stringify(spec) }, { workspace });
  const manual = (graphId: number) => f.ledger.hubCall(f.pm.sessionId, "worker.start", { graphId, node: "use" }, { workspace });
  expect(patch({ title: "Edited" }).text).toContain("资源监护");
  expect(() => manual(first)).toThrow(/资源监护/);
  expect(() => manual(second)).toThrow(/资源监护/);
  expect(() => f.db.run("UPDATE task_graph_steps SET status='running' WHERE graph_id=?", second)).toThrow(/slot_held/);
  expect(queueRows()).toEqual(original);
  f.advance(100);
  const third = graph("Third");
  expect(third.nodes[0]!.status).toBe("pending");
  expect(third.nodes[0]!.slotQueue).toBeUndefined();
  expect(slotWaitersOf(f.db, "lab").map(row => row.graph_id)).toEqual([first, second, third.id]);
  expect(graph("Fresh", { slot: "other" }).nodes[0]).toMatchObject({ status: "waiting", waitingFor: "pm" });
  f.ledger.archivePm(f.pm.pm.id);
  expect(slotWaitersOf(f.db, "lab")).toEqual([]);
  f.ledger.unarchivePm(f.pm.pm.id);
  expect(queueRows().slice(0, 2)).toEqual(original);
  patch({ addSteps: [{ key: "before", title: "Before", deps: [] }], addEdges: [{ from: "before", to: "use" }] });
  f.hub("graph.cancel", { graphId: third.id });
  expect(queueRows()).toEqual([original[1]]);
  expect(f.db.all("SELECT * FROM workers")).toEqual([]);
  if (mode === "disabled") {
    Object.assign(WORK_CAPABILITIES, { resourceClaims: true });
    w.write(() => {});
    expect(slotHolderOf(f.db, "lab")).toMatchObject({ graphId: second });
  }
});

it("keeps a real dispatch rejection actionable after the queue resumes", () => {
  const [first, second] = freeQueue();
  Object.assign(WORK_CAPABILITIES, { resourceClaims: false });
  f.hub("graph.patch", { graphId: first, specJson: JSON.stringify({ updateSteps: [{ key: "use", readonly: true }] }) });
  expect(queueRows()).toHaveLength(2);
  Object.assign(WORK_CAPABILITIES, { resourceClaims: true });
  w.write(() => {});
  expect(f.hub("graph.show", { graphId: first }).data.graph.nodes[0]).toMatchObject({ status: "waiting", waitingFor: "pm", activeWorkerId: null });
  expect(slotHolderOf(f.db, "lab")).toMatchObject({ graphId: second });
  expect(queueRows()).toEqual([]);
  expect(f.db.all("SELECT id FROM messages WHERE text LIKE '%自动开工未成功%'")).toHaveLength(1);
});

it("allows verified release after disabling new claims but refuses fresh claims and skips no waiter", () => {
  const owner = start();
  const e = exit.current(owner.id)!;
  f.ledger.onWorktreeCreated(owner.id, "abc", undefined, e.executionId);
  f.db.run("UPDATE actions SET status='done'");
  f.db.run("UPDATE messages SET status='replied' WHERE id=?", f.messageOf(owner.id));
  const first = graph("Next");
  const second = graph("Last");
  const original = queueRows();
  Object.assign(WORK_CAPABILITIES, { resourceClaims: false });
  expect(() => start("new", "other")).toThrow(/resourceClaims/);
  const drain = evidence.drain(e)!;
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", drain, () => false))).toBe(false);
  expect(slotHolderOf(f.db, "lab")).toEqual({ busy: true });
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", drain, () => true))).toBe(true);
  expect(slotHolderOf(f.db, "lab")).toBeNull();
  expect(() => f.hub("worker.send", { workerId: owner.id, text: "More" })).toThrow();
  expect(queueRows()).toEqual(original);
  Object.assign(WORK_CAPABILITIES, { resourceClaims: true });
  expect(() => start("cut")).toThrow(/正忙/);
  w.write(() => {});
  expect(slotHolderOf(f.db, "lab")).toMatchObject({ graphId: first.id });
  expect(slotWaitersOf(f.db, "lab").map(row => row.graph_id)).toEqual([second.id]);
  expect(exit.allowed(e.sessionId, undefined, e.executionId)).toBe(false);
});

it("keeps a detached predecessor ahead of graph and independent contenders", () => {
  const a = graph("First");
  const id = a.nodes[0]!.activeWorkerId!;
  expect(id).toBeGreaterThan(0);
  f.ledger.onWorktreeCreated(id, "abc", undefined, evidence.current(id)!.executionId);
  const b = graph("Second");
  expect(b.nodes[0]!.slotQueue?.position).toBe(1);
  f.hub("worker.end", { workerId: id });
  expect(f.db.all("SELECT active_worker_id FROM task_graph_steps")).toEqual([{ active_worker_id: null }, { active_worker_id: null }]);
  expect(freeSlotsWithWaiters(f.db)).toEqual([]);
  expect(() => start()).toThrow(/正忙/);
  const e = evidence.current(id)!;
  expect(slotHolderOf(f.db, "lab")).toEqual({ busy: true });
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", evidence.drain(e)!, () => true))).toBe(true);
  expect(f.hub("graph.show", { graphId: b.id }).data.graph.nodes[0]!.activeWorkerId).toBeGreaterThan(id);
});

it("rolls back a late graph transition failure including the timer", () => {
  const timers = vi.spyOn(w.maxTimeTimers, "set");
  f.db.exec("CREATE TEMP TRIGGER abort_dispatch BEFORE UPDATE OF status ON task_graph_steps WHEN NEW.status='running' BEGIN SELECT RAISE(ABORT,'late failure'); END");
  const result = graph("First");
  expect(result.nodes[0]).toMatchObject({ status: "waiting", activeWorkerId: null, workerIds: [] });
  for (const table of ["workers", "worker_executions", "worker_resource_holds", "worker_turn_timeouts"]) expect(f.db.all("SELECT * FROM " + table)).toEqual([]);
  expect(timers).not.toHaveBeenCalled();
  f.db.exec("DROP TRIGGER abort_dispatch");
  expect(graph("Second").nodes[0]!.status).toBe("running");
  expect(timers).toHaveBeenCalledOnce();
});

it("queues graphs behind an independent owner and lets only the first waiter through", () => {
  const owner = start();
  const e = exit.current(owner.id)!;
  f.ledger.onWorktreeCreated(owner.id, "abc", undefined, e.executionId);
  const a = graph("Next");
  const b = graph("Last");
  expect(a.nodes[0]!.slotQueue).toEqual({ holder: { busy: true }, position: 1 });
  expect(b.nodes[0]!.slotQueue).toEqual({ holder: { busy: true }, position: 2 });
  const running = (id: number) => f.db.run("UPDATE task_graph_steps SET status='running' WHERE graph_id=?", id);
  expect(() => running(a.id)).toThrow(/slot_held/);
  expect(() => f.db.run("UPDATE task_graph_steps SET status='running', active_worker_id=? WHERE graph_id=?", owner.id, a.id)).toThrow(/slot_held/);
  expect(start("other", "second").id).toBeGreaterThan(owner.id);
  expect(f.db.transaction(() => tryReleaseIn(f.db, evidence, "lab", evidence.drain(e)!, () => true))).toBe(true);
  expect(freeSlotsWithWaiters(f.db)).toEqual(["lab"]);
  expect(() => running(b.id)).toThrow(/slot_held/);
  expect(() => start("cut")).toThrow(/正忙/);
  expect(f.hub("graph.show", { graphId: a.id }).data.graph.nodes[0]!.status).toBe("running");
  expect(f.hub("graph.show", { graphId: b.id }).data.graph.nodes[0]!.slotQueue).toMatchObject({ position: 1, holder: { graphId: a.id } });
  expect(f.db.all("SELECT * FROM task_group_requests WHERE request_id='cut'")).toEqual([]);
});

it("reports unchecked local edits on fresh manual graph checkouts with and without a slot", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.folder });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "base");
  const checked = async () => {
    const target = graph("Checked", { brief: undefined, slot: undefined });
    return f.ledger.hubCall(f.pm.sessionId, "worker.start", { graphId: target.id, node: "use", task: "Go" },
      { workspace: await probeWorkspace(f.folder) }).text;
  };
  expect(await checked()).not.toMatch(/未检查|没提交的改动/);
  writeFileSync(join(f.folder, "dirty"), "local");
  const dirty = await checked();
  expect(dirty).toContain("主文件夹里有没提交的改动");
  expect(dirty).not.toContain("未检查");
  const api = f.api({ workerExit: exit });
  for (const extra of [{ slot: undefined }, { slot: "lab" }, { slot: undefined, review: true, base: "feature" }]) {
    const target = graph("Manual", { brief: undefined, ...extra });
    const response = (await api("worker.start", { graphId: target.id, node: "use", task: "Go" })).json();
    expect(response.data.worker.workspace).toBe("worktree");
    expect(response.text).toContain("未检查主文件夹的未提交改动");
    expect(response.text).toContain("只包含已提交的内容");
    expect(response.text).not.toContain("主文件夹里有没提交的改动");
  }
});

it("binds a manual step without sandbox approval and refuses a replacement or a borrowed binding", () => {
  const a = graph("Manual", { brief: undefined });
  const args = { graphId: a.id, node: "use", task: "Go" };
  const manual = () => f.ledger.hubCall(f.pm.sessionId, "worker.start", args, { workspace }).data.worker;
  const worker = manual();
  const e = exit.current(worker.id)!;
  expect(f.db.get("SELECT step_id FROM worker_resource_steps WHERE worker_id=?", worker.id))
    .toEqual(f.db.get("SELECT id step_id FROM task_graph_steps WHERE graph_id=?", a.id));
  expect(exit.allowed(e.sessionId, undefined, e.executionId)).toBe(true);
  expect(manual).toThrow(/不能换人/);
  const other = start("other", "other");
  expect(() => f.db.run("UPDATE task_graph_steps SET active_worker_id=?", other.id)).toThrow(/slot_held/);
  expect(() => f.db.run("UPDATE worker_resource_steps SET step_id=step_id+1")).toThrow(/fixed_resource/);
  expect(f.db.get("SELECT status FROM workers WHERE id=?", worker.id)).toEqual({ status: "open" });
  f.db.run("UPDATE task_graph_steps SET active_worker_id=NULL,status='waiting',waiting_for='pm'");
  expect(exit.allowed(e.sessionId, undefined, e.executionId)).toBe(false);
  expect(() => f.db.run("UPDATE task_graph_steps SET status='running',waiting_for=NULL")).toThrow(/slot_held/);
  expect(() => start()).toThrow(/正忙/);
});

it("checks other steps even for a matching live execution when a former owner's guard becomes unavailable", () => {
  const target = graph("Manual", { brief: undefined });
  const old = graph("Former").nodes[0]!.activeWorkerId!;
  const e = exit.current(old)!;
  f.ledger.onWorktreeCreated(old, "abc", undefined, e.executionId);
  f.db.run("UPDATE task_graph_steps SET status='waiting', waiting_for='pm' WHERE active_worker_id=?", old);
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", evidence.drain(e)!, () => true))).toBe(true);
  const args = { graphId: target.id, node: "use", task: "Go" };
  const current = f.ledger.hubCall(f.pm.sessionId, "worker.start", args, { workspace }).data.worker;
  const step = f.db.get<{ id: number }>("SELECT id FROM task_graph_steps WHERE graph_id=?", target.id)!.id;
  expect(slotConflictOf(f.db, step, current.id)).toBeNull();
  expect(slotConflictOf(f.db, step, old)?.holder).toMatchObject({ workerId: current.id });
  f.db.run("UPDATE messages SET status='queued' WHERE id=?", f.messageOf(old));
  f.db.run("UPDATE worker_launch_guards SET unavailable=1 WHERE worker_id=?", old);
  expect(slotConflictOf(f.db, step, current.id)).not.toBeNull();
  expect(exit.allowed(f.sessionOf(current.id), undefined, exit.current(current.id)!.executionId)).toBe(false);
});

it("reserves running without a binding and rejects unchecked combinations before creating a Worker", () => {
  graph("Manual", { brief: undefined });
  f.db.run("UPDATE task_graph_steps SET status='running',waiting_for=NULL");
  expect(() => start()).toThrow(/正忙/);
  expect(graph("Queue").nodes[0]!.slotQueue?.position).toBe(1);
  expect(graph("Unsupported", { slot: "two", readonly: true }).nodes[0]).toMatchObject({ status: "waiting", activeWorkerId: null });
  expect(f.db.all("SELECT * FROM workers")).toEqual([]);
  expect(f.hub("worker.start", { title: "Normal", task: "Run", noWorktree: true }).data.worker.id).toBeGreaterThan(0);
});

it("reacquires after sealing, and never lets a stale action follow the new execution", () => {
  const id = graph("Retry").nodes[0]!.activeWorkerId!;
  const e = exit.current(id)!;
  f.ledger.onWorktreeCreated(id, "abc", undefined, e.executionId);
  const action = { type: "session.start", params: { generation: 1, sessionId: e.sessionId, executionId: e.executionId } } as const;
  expect(exit.gate.checkAction(action)).toBe(true);
  f.db.run("UPDATE actions SET status='done'");
  f.db.run("UPDATE messages SET status='replied' WHERE id=?", f.messageOf(id));
  f.db.run("UPDATE task_graph_steps SET status='waiting', waiting_for='pm'");
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", evidence.drain(e)!, () => true))).toBe(true);
  const rival = start();
  const other = exit.current(rival.id)!;
  const send = () => f.hub("worker.send", { workerId: id, text: "Go" });
  expect(send).toThrow(/正忙/);
  expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", evidence.drain(other)!, () => true))).toBe(true);
  const msg = send().data.messageId;
  expect(exit.current(id)!.executionId).not.toBe(e.executionId);
  expect(exit.gate.inputId(e.sessionId, msg)).toBe(exit.current(id)!.executionId);
  expect(exit.gate.checkAction(action)).toBe(false);
  expect(f.db.get("SELECT status FROM task_graph_steps")).toEqual({ status: "running" });
});

it.each(["active", "detached", "purged"])("upgrades a legacy %s owner before replay, without borrowing an execution", async kind => {
  const dir = join(f.root, "old");
  mkdirSync(dir);
  for (const file of readdirSync(DEFAULT_MIGRATIONS_DIR)) {
    if (Number(file.slice(0, 4)) <= 80) cpSync(join(DEFAULT_MIGRATIONS_DIR, file), join(dir, file));
  }
  writeMigrationManifest(dir);
  const paths = { stateDir: f.root, dbFile: join(f.root, "old.sqlite") };
  const old = workerOpsFixture({}, openStore(paths, { migrationsDir: dir }).db);
  const spec = { title: "Old", steps: [{ key: "use", title: "Use", brief: "Go", slot: "lab", deps: [] }] };
  const issue = () => old.ledger.hubCall(old.pm.sessionId, "graph.create", { specJson: JSON.stringify(spec) }, { workspace }).data.graph;
  const owner = issue();
  const id = owner.nodes[0]!.activeWorkerId!;
  const sid = old.sessionOf(id);
  const brief = old.messageOf(id);
  const waiter = issue();
  expect(waiter.nodes[0]!.slotQueue?.position).toBe(1);
  old.db.run("UPDATE agent_sessions SET pid=987654 WHERE id=?", sid);
  old.db.run("INSERT INTO session_background_tasks VALUES(?,1)", sid);
  old.db.run("UPDATE actions SET status='running' WHERE type='worktree.create'");
  if (kind === "detached") old.db.run("UPDATE task_graph_steps SET active_worker_id=NULL,status='waiting',waiting_for='pm' WHERE graph_id=?", owner.id);
  if (kind === "purged") old.db.run("DELETE FROM task_graph_steps WHERE graph_id=?", owner.id);
  await old.close();
  const file = join(f.root, "processes");
  writeFileSync(file, JSON.stringify({ entries: [{ pid: 987654, startTime: "old-start", purpose: "redacted", ownsGroup: false }] }));
  for (const boot of [1, 2]) {
    const { db, migration } = openStore(paths);
    const later = loadMigrations(DEFAULT_MIGRATIONS_DIR).map(m => m.version).filter(version => version > 80);
    expect(migration.applied).toEqual(boot === 1 ? later : []);
    const runtime = prepareResources(db, createWorkerExit(db, () => { throw Error("no launch"); }), file)!;
    const ledger = createLedger(db, { workerExit: runtime, dataHome: join(f.root, "state"), userHome: f.root, pmHomeRoot: join(f.root, "pm"), osSandboxed: () => true });
    const check = () => {
      expect(slotHolderOf(db, "lab")).toEqual({ busy: true });
      expect(db.get("SELECT active_worker_id FROM task_graph_steps WHERE graph_id=?", waiter.id)).toEqual({ active_worker_id: null });
      expect(runtime.blocksCleanup(id)).toBe(true);
      expect(runtime.allowed(sid)).toBe(false);
      expect(runtime.current(id)).toBeUndefined();
      expect(runtime.gate.checkAction({ type: "worktree.create", params: { workerId: id } })).toBe(false);
      expect(db.get("SELECT pid FROM agent_sessions WHERE id=?", sid)).toEqual({ pid: 987654 });
      expect(db.get("SELECT count FROM session_background_tasks WHERE session_id=?", sid)).toEqual({ count: 1 });
    };
    try {
      ledger.createPm({ name: "Before " + boot, persona: "" });
      check();
      ledger.recoverAfterRestart();
      check();
      expect(ledger.getMessage(brief)?.status).toBe("stopped");
      expect(db.get("SELECT status FROM actions WHERE type='worktree.create'")).toEqual({ status: "done" });
      if (kind === "active") {
        expect(db.get("SELECT legacy_source FROM worker_resource_holds")).toEqual({ legacy_source: expect.stringContaining(":pid:987654:start:old-start") });
        expect(() => db.run("DELETE FROM worker_resource_holds")).toThrow(/slot_held/);
        expect(slotHolderOf(db, "other")).toBeNull();
      } else expect(slotHolderOf(db, "other")).toEqual({ busy: true });
      if (boot === 1) db.run("DELETE FROM task_graph_steps WHERE graph_id=?", owner.id);
      const folder = join(f.root, "control-" + boot);
      mkdirSync(folder);
      const pm = ledger.createPm({ name: "Control " + boot, persona: "", folder });
      expect(ledger.hubCall(pm.sessionId, "worker.start", { task: "Check", title: "Plain", noWorktree: true }).data.worker.id).toBeGreaterThan(id);
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    } finally {
      ledger.close();
      await runtime.close();
      db.close();
    }
  }
});

it("defers the first free queue until restart reconciliation is complete", async () => {
  const e = exit.current(start().id)!;
  f.ledger.onWorktreeCreated(e.workerId, "abc", undefined, e.executionId);
  const b = graph("Second");
  expect(f.db.transaction(() => tryReleaseIn(f.db, evidence, "lab", evidence.drain(e)!, () => true))).toBe(true);
  const paths = { stateDir: f.root, dbFile: join(f.root, "copy.sqlite") };
  f.db.run("VACUUM INTO ?", paths.dbFile);
  const { db } = openStore(paths);
  const runtime = createWorkerExit(db, () => { throw Error("not dispatched"); });
  const ledger = createLedger(db, { workerExit: runtime, dataHome: join(f.root, "state"), userHome: f.root, pmHomeRoot: join(f.root, "pm"), osSandboxed: () => true, worktreesDir: join(f.root, "worktrees") });
  try {
    ledger.createPm({ name: "Before", persona: "" });
    const node = () => db.get("SELECT status FROM task_graph_steps WHERE graph_id=?", b.id);
    expect(node()).toEqual({ status: "pending" });
    ledger.recoverAfterRestart();
    expect(node()).toEqual({ status: "running" });
    expect(db.get("SELECT count(*) n FROM worker_resource_holds")).toEqual({ n: 1 });
  } finally { ledger.close(); await runtime.close(); db.close(); }
});

it("keeps slot reads indexed beside a month of unrelated activity", () => {
  const current = graph("Active");
  const e = exit.current(current.nodes[0]!.activeWorkerId!)!;
  f.db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<30000)
    INSERT INTO messages(conversation_id,session_id,sender,kind,text,dedupe_key,status,created_at,updated_at)
    SELECT ${f.pm.conversation.id},${f.pm.sessionId},'user','text','past','history:'||i,'replied',0,0 FROM ids;
    WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<50000)
    INSERT INTO session_steps(session_id,kind,at,summary) SELECT ${f.pm.sessionId},'tool',i,'read' FROM ids;`);
  const reads = vi.spyOn(f.db, "get");
  const at = performance.now();
  for (let i = 0; i < 100; i++) expect(exit.allowed(e.sessionId, undefined, e.executionId)).toBe(true);
  const queries = reads.mock.calls.filter(([sql]) => sql.includes("FROM task_graph_step_slots s"));
  expect(queries.length).toBe(100);
  const [sql, ...args] = queries[0]!;
  const plan = f.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, ...args);
  expect(plan.some(row => row.detail.includes("task_graph_step_slots_slot"))).toBe(true);
  expect(plan.some(row => row.detail.includes("SCAN m"))).toBe(false);
  console.info({ checks: queries.length, elapsedMs: performance.now() - at });
});

it.each(["guard", "execution", "pid", "interrupted"])("isolates a graph after restart with %s evidence", async fault => {
  const id = graph("Owner").nodes[0]!.activeWorkerId!;
  const e = exit.current(id)!;
  f.ledger.onWorktreeCreated(id, "abc", undefined, e.executionId);
  f.db.run("UPDATE task_graph_steps SET status='waiting',waiting_for='pm'");
  if (fault !== "interrupted") {
    expect(w.write(() => tryReleaseIn(f.db, evidence, "lab", evidence.drain(e)!, () => true))).toBe(true);
    if (fault === "guard") f.db.run("DELETE FROM worker_launch_guards");
    if (fault === "execution") f.db.run("DELETE FROM worker_executions");
    if (fault === "pid") f.db.run("UPDATE agent_sessions SET pid=987654 WHERE id=?", e.sessionId);
  }
  const paths = { stateDir: f.root, dbFile: join(f.root, "reopen.sqlite") };
  f.db.run("VACUUM INTO ?", paths.dbFile);
  for (const boot of [1, 2]) {
    const { db } = openStore(paths);
    const runtime = createWorkerExit(db, () => { throw Error("Unexpected launch"); });
    const ledger = createLedger(db, { workerExit: runtime, userHome: f.root, pmHomeRoot: join(f.root, "pm") });
    try {
      ledger.recoverAfterRestart();
      expect(runtime.blocksCleanup(id), String(boot)).toBe(true);
      expect(runtime.allowed(e.sessionId, "model", e.executionId)).toBe(false);
      expect(slotHolderOf(db, "lab")).toEqual({ busy: true });
      expect(() => db.run("UPDATE task_graph_steps SET status='running',waiting_for=NULL")).toThrow(/slot_held/);
      expect(() => ledger.hubCall(f.pm.sessionId, "worker.send", { workerId: id, text: "Reopen" })).toThrow();
      expect(db.get("SELECT count(*) n FROM worker_resource_holds")).toEqual({ n: 1 });
    } finally { ledger.close(); await runtime.close(); db.close(); }
  }
});
