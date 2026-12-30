import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { hubPath } from "../../shared/hub.ts";
import { createAgentApi } from "../agent-api/server.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { loadRequest } from "./work-requests.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());

const job = { title: "Review", task: "Check", noWorktree: true };
const grouped = { ...job, newGroup: "Export", requestId: "one" };
const review = { branch: "main", expectedCommit: "1".repeat(40), scope: "local" };
const takeover = { fromWorkerId: 1, workspaceRevision: 4 };
const protections = { review: true, takeover: false, resourceClaims: false };

it("advertises only implemented work capabilities on both surfaces", () => {
  const capabilities = { version: 1, groups: true, taskGraphs: "full", workerQueue: true, workerSearch: true, triggerEvents: true, triggerDelivery: true, manualResume: true, ...protections };
  expect(f.hub("status", {}).data).toMatchObject({ workCapabilities: capabilities });
  expect(f.ledger.snapshot().workCapabilities).toEqual({ ...capabilities, windows: true });
});

it.each([{ review }, { takeover }, { slot: "lab" }, { slot: null }, { slots: ["lab"] }, { pmId: 2 }])(
  "cannot silently discard %j in a ledger start or a replay", extra => {
    const id = f.hub("worker.start", grouped).data.worker.id;
    const args = { ...grouped, ...extra };
    expect(() => f.hub("worker.start", { ...job, ...extra } as never)).toThrow();
    expect(() => f.hub("worker.start", args as never)).toThrow();
    expect(() => f.hub("worker.start", { ...args, requestId: "two" } as never)).toThrow();
    expect(f.db.all("SELECT id FROM workers")).toEqual([{ id }]);
    expect(f.db.all("SELECT id FROM task_groups")).toHaveLength(1);
    expect(f.db.all("SELECT request_id FROM task_group_requests")).toEqual([{ request_id: "one" }]);
  });

it("rejects protected and malformed wire requests before probes or writes", async () => {
  const probeWorkspace = vi.fn(async () => ({ kind: "ok" as const, isRepoWithCommit: false, hasUncommittedChanges: false }));
  const call = f.api({ probeWorkspace });
  const args = { title: "Task", task: "Run", requestId: "retry", newGroup: "Export" };
  const first = (await call("worker.start", args)).json().data.worker.id;
  expect(probeWorkspace).toHaveBeenCalledOnce();
  const counts = () => ["workers", "agent_sessions", "messages", "actions", "worker_endings", "worker_turn_timeouts",
    "task_groups", "task_group_events", "task_group_requests"].map(t => f.db.get("SELECT count(*) n FROM " + t));
  const before = counts();
  for (const extra of [{ takeover }, { slot: "lab" }, { takeover, slot: "lab" }]) {
    expect((await call("worker.start", { ...args, requestId: "next", ...extra })).json()).toMatchObject({ ok: false, message: expect.stringContaining("不支持") });
  }
  for (const extra of [{ review: { ...review, typo: true } }, { takeover: { ...takeover, workspaceRevision: 0 } },
    { slot: "" }, { slot: false }, { slot: "lab", node: "test" }, { review, takeover }, { slotName: "lab" }, { pmId: 10 }]) {
    expect((await call("worker.start", { ...args, ...extra })).json()).toMatchObject({ ok: false, code: "invalid" });
  }
  for (const extra of [{ keepWorktree: true, requestId: "keep" }, { keepWorktree: false }, { requestId: "bad id" }, { keepWorkspace: true }]) {
    const body = { workerId: first, ...extra };
    expect((await call("worker.end", body)).json().ok).toBe(false);
    expect(() => f.hub("worker.end", body as never)).toThrow();
  }
  expect((await call("worker.show", { workerId: first, workspace: true })).json().ok).toBe(false);
  expect((await call("worker.start", { title: "Task", task: "Run", newGroup: "Export" })).json().code).toBe("invalid");
  expect(probeWorkspace).toHaveBeenCalledOnce();
  expect(counts()).toEqual(before);
  expect((await call("worker.start", { ...args, requestId: "next" })).json().ok).toBe(true);
});

it("binds independent receipts to the operation, PM and every nested argument", () => {
  const worker = f.hub("worker.start", job).data.worker;
  const input = { title: "Check", task: "Look", review: { ...review, scope: "local" as const }, requestId: "shared" };
  const lookup = () => loadRequest(f.db, f.pm.pm.id, "worker.start", input);
  f.db.transaction(() => lookup().commit(null, worker.id));
  const reordered = { ...input, review: { scope: "local" as const, expectedCommit: review.expectedCommit, branch: "main" } };
  expect(loadRequest(f.db, f.pm.pm.id, "worker.start", reordered).prior).toMatchObject({ group_id: null, worker_id: worker.id });
  input.review.expectedCommit = "2".repeat(40);
  expect(lookup).toThrow(/request-id/);
  const hold = { workerId: worker.id, keepWorktree: true as const, requestId: input.requestId };
  expect(() => loadRequest(f.db, f.pm.pm.id, "worker.end", hold)).toThrow(/request-id/);
  expect(() => f.hub("group.set", { newGroup: "G", add: [worker.id], requestId: input.requestId })).toThrow(/request-id/);
  const folder = join(f.root, "other");
  mkdirSync(folder);
  const other = f.ledger.createPm({ name: "Other", persona: "", folder });
  const otherStart = f.ledger.hubCall(other.sessionId, "worker.start", { ...grouped, requestId: input.requestId });
  expect(otherStart.data.dispatch?.replayed).toBe(false);
  expect(otherStart.data.worker.id).not.toBe(worker.id);
});

it("rejects project changes during preflight and admits just one concurrent retry", async () => {
  const args = { ...grouped, noWorktree: false };
  const probe = { kind: "ok" as const, isRepoWithCommit: false, hasUncommittedChanges: false };
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const probeWorkspace = vi.fn(async () => probe)
    .mockImplementationOnce(async () => {
      f.db.run("UPDATE projects SET updated_at=updated_at+1 WHERE id=?", f.project.id);
      return probe;
    })
    .mockImplementationOnce(async () => { await ready; return probe; })
    .mockImplementationOnce(async () => { release(); return probe; });
  const call = f.api({ probeWorkspace });
  expect((await call("worker.start", args)).json().code).toBe("conflict");
  expect(f.db.all("SELECT * FROM task_group_requests")).toEqual([]);
  const replies = await Promise.all([call("worker.start", args), call("worker.start", args)]);
  const receipts = replies.map(r => r.json().data.dispatch);
  expect(receipts.map(r => r.replayed)).toEqual(expect.arrayContaining([false, true]));
  expect(receipts[0].workerId).toBe(receipts[1].workerId);
  expect(f.db.all("SELECT id FROM actions WHERE type='session.start'")).toHaveLength(1);
  expect(f.db.all("SELECT id FROM workers")).toEqual([{ id: receipts[0].workerId }]);
});

it("replays a committed dispatch without another vendor refresh or workspace probe", async () => {
  const refreshVendor = vi.fn(async () => {});
  const probeWorkspace = vi.fn(async () => ({ kind: "ok" as const, isRepoWithCommit: false, hasUncommittedChanges: false }));
  const call = f.api({ refreshVendor, probeWorkspace });
  const args = { ...grouped, noWorktree: false, vendor: "claude" };
  const id = (await call("worker.start", args)).json().data.worker.id;
  expect(refreshVendor).toHaveBeenCalledOnce();
  expect(probeWorkspace).toHaveBeenCalledOnce();
  refreshVendor.mockRejectedValue(new Error("offline"));
  const replay = await call("worker.start", args);
  expect(replay.json()).toMatchObject({ ok: true, data: { dispatch: { replayed: true, workerId: id } } });
  expect((await call("worker.start", { ...args, task: "changed" })).json().code).toBe("conflict");
  expect(refreshVendor).toHaveBeenCalledOnce();
  expect(probeWorkspace).toHaveBeenCalledOnce();
});

it("denies foreign targets and expired authority before probing or disclosing a receipt", async () => {
  const folder = join(f.root, "second");
  mkdirSync(folder);
  const other = f.ledger.createPm({ name: "Other", persona: "", folder });
  const foreign = f.ledger.hubCall(other.sessionId, "worker.start", grouped).data.worker;
  const probeWorkspace = vi.fn(async () => ({ kind: "ok" as const, isRepoWithCommit: false, hasUncommittedChanges: false }));
  const call = f.api({ probeWorkspace });
  const args = { ...grouped, noWorktree: false };
  const workerId = (await call("worker.start", args)).json().data.worker.id;
  expect(probeWorkspace).toHaveBeenCalledOnce();
  const missing = await call("worker.start", { ...args, newGroup: undefined, groupId: foreign.taskGroup!.id, requestId: "bad" });
  expect(missing.json().code).toBe("not_found");
  expect((await call("worker.start", { ...args, include: [foreign.id], requestId: "bad" })).json().code).toBe("not_found");
  for (const body of [args, { ...args, slot: "lab" }]) {
    expect(() => f.ledger.hubCall(f.sessionOf(workerId), "worker.start", body)).toThrow(/Worker 只能/);
  }
  f.hub("worker.end", { workerId });
  f.ledger.archivePm(f.pm.pm.id);
  expect((await call("worker.start", args)).json().ok).toBe(false);
  expect(probeWorkspace).toHaveBeenCalledOnce();
  expect(f.db.all("SELECT * FROM task_group_requests")).toHaveLength(2);
});

it("stops preparing a grouped dispatch if the token expires during refresh", async () => {
  const tokens = createSessionTokens();
  const probeWorkspace = vi.fn(async () => ({ kind: "ok" as const, isRepoWithCommit: false, hasUncommittedChanges: false }));
  const app = createAgentApi({ ledger: f.ledger, tokens, probeWorkspace, refreshVendor: async () => tokens.revoke(f.pm.sessionId) });
  const send = (vendor?: string) => app.inject({
    method: "POST", url: hubPath("worker.start"), headers: { authorization: `Bearer ${tokens.issue(f.pm.sessionId)}` },
    payload: { ...grouped, noWorktree: false, requestId: vendor ?? "initial", vendor },
  });
  try {
    expect((await send()).json().ok).toBe(true);
    expect(probeWorkspace).toHaveBeenCalledOnce();
    expect((await send("claude")).json().code).toBe("unauthorized");
    expect(probeWorkspace).toHaveBeenCalledOnce();
    expect(f.db.all("SELECT request_id FROM task_group_requests")).toEqual([{ request_id: "initial" }]);
  } finally { await app.close(); }
});

it("checks the current PM generation before returning or creating receipts", () => {
  const id = f.hub("worker.start", grouped).data.worker.id;
  const next = f.db.run(`INSERT INTO agent_sessions(role,conversation_id,pm_id,vendor,vendor_session_id,cwd,add_dirs,generation,status,created_at,updated_at)
    SELECT role,conversation_id,pm_id,vendor,'next',cwd,add_dirs,generation+1,'idle',created_at,updated_at FROM agent_sessions WHERE id=?`, f.pm.sessionId).lastInsertRowid;
  expect(() => f.hub("worker.start", grouped)).toThrow();
  expect(() => f.hub("worker.start", { ...grouped, requestId: "fresh" })).toThrow();
  expect(f.ledger.hubCall(next, "worker.start", grouped).data.dispatch).toMatchObject({ workerId: id, replayed: true });
});
