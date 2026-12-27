import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WORKER_START_CONFIRM_TTL_MS } from "../../../shared/limits.ts";
import { workerOpsFixture } from "../test-helpers.ts";
import { recentTriggerEventRuns } from "../trigger-event-runs.ts";
import { saveTriggerEventIn } from "../trigger-store.ts";
import { WorkerStartReminder, type BeforeWorkerStart } from "./before-start.ts";

const job = { title: "Investigate", task: "Read the records", noWorktree: true };
const hit = { triggerId: 15, result: "match" as const, factsKey: "M3", evidence: "#1 #2 #3" };
let f: ReturnType<typeof workerOpsFixture>;
let args: typeof job & { groupId: number; requestId: string };
const match = vi.fn<BeforeWorkerStart>();
const log = vi.fn();

beforeEach(() => {
  match.mockReset().mockReturnValue([hit]);
  log.mockClear();
  f = workerOpsFixture({ beforeWorkerStart: match, log });
  f.db.run("INSERT INTO triggers(id,pm_id,name,command,body,created_at,updated_at) VALUES(15,?,'check','','Check prior work',1,1)", f.pm.pm.id);
  saveTriggerEventIn(f.db, 15, { kind: "before-worker-start" });
  const seed = f.hub("worker.start", { ...job, newGroup: "Research", requestId: "seed" });
  args = { ...job, groupId: seed.data.dispatch!.groupId, requestId: "retry" };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

function reminder(extra = {}) {
  try {
    f.hub("worker.start", { ...args, ...extra });
  } catch (error) {
    if (!(error instanceof WorkerStartReminder)) throw error;
    expect(error.message).toContain("尚未派出 Worker");
    expect(error.message).toContain("触发器 #15：Check prior work\n依据：#1 #2 #3");
    expect(error.message).toMatch(/--request-id [\w.-]+ --confirm-start [\w.-]+$/);
    return error.message.split("--confirm-start ").at(-1)!;
  }
  throw new Error("Unexpected dispatch");
}

it("stops before writes and admits one concurrent confirmation, replaying even without a token", async () => {
  const post = f.api();
  const writes = vi.spyOn(f.db, "run");
  const counts = () => ["workers", "actions", "agent_sessions", "task_groups", "task_group_events", "task_group_requests", "messages"]
    .map(table => f.db.get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n);
  const before = counts();
  const confirmStart = reminder();
  expect(reminder()).toBe(confirmStart);
  expect(counts()).toEqual(before);
  const mutations = () => writes.mock.calls.map(([sql]) => sql).filter(s => /INSERT|DELETE|UPDATE/i.test(s) && !s.includes("hub_calls") && !s.includes("trigger_event_runs"));
  expect(mutations()).toEqual([]);
  const send = () => post("worker.start", { ...args, confirmStart });
  const replies = await Promise.all([send(), send()]);
  const dispatches = replies.map(r => r.json().data.dispatch);
  expect(dispatches.map(d => d.replayed)).toEqual(expect.arrayContaining([false, true]));
  expect(dispatches[0].workerId).toBe(dispatches[1].workerId);
  expect(mutations().filter(s => /INSERT INTO workers\b/i.test(s))).toHaveLength(1);
  expect(counts().map((n, i) => n - before[i]!)).toEqual([1, expect.any(Number), 1, 0, 1, 1, expect.any(Number)]);
  expect(f.db.all("SELECT id FROM actions WHERE type='session.start'")).toHaveLength(2);
  expect(match).toHaveBeenCalledTimes(3);
  f.advance(WORKER_START_CONFIRM_TTL_MS);
  f.db.run("UPDATE triggers SET enabled=0,revision=revision+1 WHERE id=15");
  expect((await send()).json().data.dispatch.replayed).toBe(true);
  expect(f.hub("worker.start", args).data.worker.id).toBe(dispatches[0].workerId);
  expect(() => f.hub("worker.start", { ...args, task: "Changed" })).toThrow(/request-id/);
  expect(match).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(f.db.all("SELECT args,result FROM hub_calls"))).not.toContain(confirmStart);
});

it("binds the request, role, rule revision and fresh evidence even with identical text", () => {
  const role = "reader";
  const setRole = (summary: string) => f.hub("role.set", { name: role, summary, text: "- [rule] Read", reason: "Test" });
  setRole("Read records");
  const confirmStart = reminder({ role });
  expect(match).toHaveBeenCalledWith({
    pmId: f.pm.pm.id, projectId: f.project.id, groupId: args.groupId, roleId: expect.any(Number), requestId: args.requestId, now: f.now(),
  }, [expect.objectContaining({ id: 15 })]);
  for (const change of [{ task: "New" }, { requestId: "other" }, { queue: "lab" }, { history: ["chat"] }, { blind: true }]) {
    expect(reminder({ role, confirmStart, ...change })).not.toBe(confirmStart);
  }
  f.db.run("UPDATE triggers SET revision=revision+1 WHERE id=15");
  const revised = reminder({ role, confirmStart });
  expect(revised).not.toBe(confirmStart);
  setRole("Read new records");
  const updated = reminder({ role, confirmStart: revised });
  expect(updated).not.toBe(revised);
  f.db.run("UPDATE triggers SET enabled=0,revision=revision+1 WHERE id=15");
  expect(() => f.hub("worker.start", { ...args, role, confirmStart: updated })).toThrow(/原提醒已失效/);
  expect(f.hub("worker.start", { ...args, role }).data.dispatch?.replayed).toBe(false);
});

it("rejects tampering, expiry, unauthorized callers and newly restricted turns", () => {
  const confirmStart = reminder();
  reminder({ confirmStart: confirmStart.slice(0, -1) + (confirmStart.endsWith("A") ? "B" : "A") });
  f.advance(WORKER_START_CONFIRM_TTL_MS);
  const retry = { ...args, confirmStart: reminder({ confirmStart }) };
  const workerId = f.hub("worker.list", {}).data.workers[0]!.id;
  expect(() => f.ledger.hubCall(f.sessionOf(workerId), "worker.start", retry)).toThrow(/Worker/);
  const origin = { kind: "feishu", openId: "ou_guest1", name: "guest", role: "guest", mode: "shared", guestTier: "collaborator", context: [] };
  f.db.run(`INSERT INTO messages(conversation_id,session_id,sender,kind,text,meta,dedupe_key,status,created_at,updated_at)
    VALUES(?,?,'user','text','group',?,'guest','processing',1,1)`, f.pm.conversation.id, f.pm.sessionId, JSON.stringify({ origin }));
  expect(() => f.hub("worker.start", retry)).toThrow(/访客/);
  expect(match).toHaveBeenCalledTimes(3);
  expect(f.db.all("SELECT id FROM workers")).toHaveLength(1);
});

it("skips unrelated starts and isolates matcher failures", async () => {
  const post = f.api();
  f.hub("worker.start", job);
  f.hub("worker.start", { ...job, group: String(args.groupId) });
  const confirmStart = "1." + "x".repeat(43);
  for (const body of [{ ...job, confirmStart }, { ...args, requestId: undefined, confirmStart }, { ...args, confirmStart: "bad" }]) {
    expect((await post("worker.start", body)).json()).toMatchObject({ ok: false });
  }
  expect(match).not.toHaveBeenCalled();
  match.mockImplementation(() => {
    f.db.run("UPDATE task_groups SET name='Unexpected'");
    throw new Error("broken matcher");
  });
  const workers = f.db.all("SELECT id FROM workers");
  expect(() => f.hub("worker.start", { ...args, confirmStart })).toThrow(/无法核对原确认/);
  expect(f.db.all("SELECT id FROM workers")).toEqual(workers);
  expect(f.hub("worker.start", args).data.worker.taskGroup?.name).toBe("Research");
  expect(f.db.get("SELECT name FROM task_groups")).toEqual({ name: "Research" });
  expect(log).toHaveBeenCalledWith(expect.stringContaining("before-worker-start failed"));
});

it("replays a lost reminder at the rate limit without counting it twice", () => {
  f.db.run("UPDATE triggers SET max_per_hour=1 WHERE id=15");
  const original = reminder();
  f.advance(100);
  const retry = reminder();
  expect(retry).not.toBe(original);
  const runs = () => recentTriggerEventRuns(f.db, 15, f.now());
  expect(runs()).toMatchObject([{ status: "sent", sourceId: expect.stringMatching(/^retry:/), groupId: args.groupId }]);
  expect(f.hub("worker.start", { ...args, requestId: "other" }).data.dispatch?.replayed).toBe(false);
  expect(runs()).toMatchObject([{ status: "suppressed" }, { status: "sent" }]);
  expect(f.hub("worker.start", { ...args, confirmStart: original }).data.dispatch?.replayed).toBe(false);
  expect(runs()).toHaveLength(2);
});

it("assigns new source identities on changed facts and preserves unknown results", () => {
  const first = reminder();
  match.mockReturnValue([{ ...hit, factsKey: "M4" }]);
  const second = reminder({ confirmStart: first });
  expect(second).not.toBe(first);
  match.mockReturnValue([{ triggerId: 15, result: "unknown", factsKey: "M5", reason: "truncated" }]);
  expect(f.hub("worker.start", args).data.dispatch?.replayed).toBe(false);
  const runs = recentTriggerEventRuns(f.db, 15, f.now());
  expect(new Set(runs.map(r => r.sourceId)).size).toBe(3);
  expect(runs).toMatchObject([{ status: "unknown", reason: "truncated" }, { status: "sent" }, { status: "sent" }]);
});

it("requires a fresh decision when a second rule matches or one of the matched rules pauses", () => {
  const first = reminder();
  f.db.run("INSERT INTO triggers(id,pm_id,name,command,body,created_at,updated_at) VALUES(16,?,'second','','Second',1,1)", f.pm.pm.id);
  saveTriggerEventIn(f.db, 16, { kind: "before-worker-start" });
  match.mockReturnValue([{ ...hit, triggerId: 16 }, hit]);
  const both = reminder({ confirmStart: first });
  expect(both).not.toBe(first);
  f.db.run("UPDATE triggers SET enabled=0,revision=revision+1 WHERE id=16");
  const remaining = reminder({ confirmStart: both });
  expect(remaining).not.toBe(both);
  expect(f.hub("worker.start", { ...args, confirmStart: remaining }).data.dispatch?.replayed).toBe(false);
  for (const id of [15, 16]) expect(recentTriggerEventRuns(f.db, id, f.now())).toHaveLength(1);
});

it("publishes the same dispatch result in show, snapshots and live updates, including rejected starts", () => {
  const updates: unknown[] = [];
  f.ledger.onChange(c => { if (c.type === "trigger.updated") updates.push(c.data.trigger); });
  const verify = (status: string) => {
    const { trigger, runs } = f.hub("trigger.show", { triggerId: 15 }).data;
    expect(runs[0]?.eventRun?.status).toBe(status);
    const expected = { id: 15, lastStatus: status, lastFireAt: f.now(), lastError: null };
    expect(trigger).toMatchObject(expected);
    expect(f.ledger.snapshot().triggers).toMatchObject([expected]);
    expect(updates.splice(0)).toMatchObject([expected]);
  };
  f.db.run("UPDATE triggers SET max_per_hour=1 WHERE id=15");
  reminder();
  verify("sent");
  reminder();
  expect(updates).toHaveLength(0);
  f.hub("worker.start", { ...args, requestId: "second" });
  verify("suppressed");
  match.mockReturnValue([{ triggerId: 15, result: "unknown", factsKey: "M5", reason: "truncated" }]);
  f.hub("worker.start", { ...args, requestId: "third" });
  verify("unknown");
});

it("rejects an outstanding confirmation at the ledger boundary after rollback", () => {
  const confirmStart = reminder();
  vi.stubEnv("AGENT_HUB_DISABLE_TRIGGER_EVENTS", "1");
  try {
    expect(() => f.hub("worker.start", { ...args, confirmStart })).toThrow(/已失效/);
    expect(f.db.all("SELECT id FROM workers")).toHaveLength(1);
    expect(match).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllEnvs();
  }
});
