import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runHub } from "../../../hub/cli.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT } from "../../../shared/hub.ts";
import { resolveHubPaths } from "../../../shared/paths.ts";
import {
  TRIGGER_EVENT_ATTACH_MAX, TRIGGER_EVENT_ATTACH_MAX_CHARS, TRIGGER_RATE_WINDOW_MS, TRIGGERS_PER_PM_MAX, WORKER_START_CONFIRM_TTL_MS,
} from "../../../shared/limits.ts";
import type { TriggerEvent } from "../../../shared/trigger-event.ts";
import { startAgentApi } from "../../agent-api/server.ts";
import { createSessionTokens } from "../../agent-api/tokens.ts";
import { workerOpsFixture } from "../test-helpers.ts";
import { recentTriggerEventRuns } from "../trigger-event-runs.ts";
import { saveTriggerEventIn } from "../trigger-store.ts";
import { WorkerStartReminder } from "./before-start.ts";

let f: ReturnType<typeof workerOpsFixture>;
const job = { title: "Investigate", task: "Inspect the records", noWorktree: true, role: "reader" };
const event = { kind: "before-worker-start", serial: 3, status: "done" } as const;

beforeEach(() => {
  f = workerOpsFixture();
  f.hub("role.set", { name: job.role, summary: "Read records", text: "- [rule] Read", reason: "Test" });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

function rule(id: number, config: TriggerEvent, body = "Review the reports") {
  f.db.run("INSERT INTO triggers(id,pm_id,name,command,body,created_at,updated_at) VALUES(?,?,?,'',?,?,?)",
    id, f.pm.pm.id, "Check " + id, body, f.now(), f.now());
  saveTriggerEventIn(f.db, id, config);
}

function start(requestId: string, groupId?: number) {
  return f.hub("worker.start", { ...job, requestId, ...(groupId ? { groupId } : { newGroup: "Research" }) }).data.worker;
}

function report(workerId: number) {
  const input = f.begin(workerId);
  f.emit(workerId, { type: "agent.text", uuid: "reply-" + input, text: "=== 汇报 ===\n状态: 做完了\n摘要: Done\n=== 汇报结束 ===", at: f.now() });
  f.end(workerId);
}

function sequence() {
  const first = start("a");
  const groupId = first.taskGroup!.id;
  report(first.id);
  const second = start("b", groupId);
  report(second.id);
  const third = start("c", groupId);
  report(third.id);
  return { first, second, third, groupId };
}

function prompt(groupId: number, confirmStart?: string, requestId = "next") {
  try {
    f.hub("worker.start", { ...job, groupId, requestId, confirmStart });
  } catch (error) {
    if (!(error instanceof WorkerStartReminder)) throw error;
    const { message } = error;
    expect(message).toMatch(/--request-id [\w.-]+ --confirm-start [\w.-]+$/);
    expect(message).toContain(`--request-id ${requestId} --confirm-start `);
    return { message, token: message.split("--confirm-start ").at(-1)! };
  }
  throw new Error("Worker started before confirmation");
}

function overflow() {
  const a = start("seed-a").taskGroup!.id;
  const b = start("seed-b").taskGroup!.id;
  for (const id of [1, 2, 3]) rule(id, { kind: event.kind, groupId: a });
  rule(4, { kind: event.kind }, "Shared instruction");
  f.db.run("UPDATE triggers SET max_per_hour=1 WHERE id=4");
  return { a, b, runs: () => recentTriggerEventRuns(f.db, 4, f.now()) };
}

it("charges only displayed rules and leaves the omitted rule available for another group", () => {
  const { a, b, runs } = overflow();
  const first = prompt(a);
  expect(first.message).toContain("省略 1 条");
  expect(first.message).not.toContain("Shared instruction");
  expect(prompt(a)).toEqual(first);
  expect(runs()).toMatchObject([{ status: "suppressed", groupId: a, reason: expect.stringContaining("数量") }]);
  expect(f.db.get("SELECT counted_at FROM trigger_event_runs WHERE trigger_id=4")).toEqual({ counted_at: null });
  for (const id of [1, 2, 3]) expect(recentTriggerEventRuns(f.db, id, f.now())).toMatchObject([{ status: "sent" }]);
  const second = prompt(b, undefined, "other");
  expect(second.message).toContain("Shared instruction");
  expect(prompt(b, undefined, "other")).toEqual(second);
  expect(f.hub("worker.start", { ...job, groupId: a, requestId: "next", confirmStart: first.token }).data.dispatch?.replayed).toBe(false);
  f.advance(TRIGGER_RATE_WINDOW_MS - 1);
  start("limited", b);
  expect(runs()).toMatchObject([{ status: "suppressed", reason: "已达每小时提醒上限" }, { status: "sent" }, { status: "suppressed" }]);
  f.advance(1);
  expect(prompt(b, undefined, "available").message).toContain("Shared instruction");
});

it("rechecks quota when a previously omitted rule fits after a pause", () => {
  const { a, b, runs } = overflow();
  const first = prompt(a);
  expect(prompt(b, undefined, "other").message).toContain("Shared instruction");
  f.db.run("UPDATE triggers SET enabled=0,revision=revision+1 WHERE id=1");
  const limited = prompt(a, first.token);
  expect(limited.message).not.toContain("Shared instruction");
  expect(prompt(a).token).toBe(limited.token);
  expect(runs()).toMatchObject([{ groupId: b, status: "sent" }, { groupId: a, status: "suppressed" }]);
});

it("keeps a compacted omission bound and dates quota from its first display", () => {
  const { a, b, runs } = overflow();
  const first = prompt(a);
  f.db.run("UPDATE trigger_event_runs SET detail=NULL WHERE trigger_id=4");
  expect(prompt(a)).toEqual(first);
  f.advance(100);
  f.db.run("UPDATE triggers SET enabled=0,revision=revision+1 WHERE id=1");
  expect(prompt(a, first.token).message).toContain("Shared instruction");
  expect(runs()).toMatchObject([{ status: "sent", firedAt: f.now() }]);
  f.advance(TRIGGER_RATE_WINDOW_MS - 1);
  start("limited", b);
  expect(runs()[0]?.status).toBe("suppressed");
});

it("binds omitted revisions across retries and charges once when a slot opens", () => {
  const { a, runs } = overflow();
  const first = prompt(a);
  f.advance(WORKER_START_CONFIRM_TTL_MS);
  const fresh = prompt(a, first.token);
  expect(fresh.message).toContain("省略 1 条");
  f.db.run("UPDATE triggers SET revision=revision+1 WHERE id=4");
  const revised = prompt(a, fresh.token);
  expect(revised.token).not.toBe(fresh.token);
  expect(runs()).toMatchObject([{ status: "suppressed" }, { status: "suppressed" }]);
  f.db.run("UPDATE triggers SET enabled=0,revision=revision+1 WHERE id=1");
  const visible = prompt(a, revised.token);
  expect(visible.message).toContain("Shared instruction");
  expect(prompt(a).token).toBe(visible.token);
  expect(runs()).toMatchObject([{ status: "sent" }, { status: "suppressed" }]);
  expect(f.hub("worker.start", { ...job, groupId: a, requestId: "next", confirmStart: visible.token }).data.dispatch?.replayed).toBe(false);
});

it("uses real ordered dispatches, invalidates on a follow-up by the same Worker, and skips history after success", () => {
  const { first, second, third, groupId } = sequence();
  rule(1, { ...event, roleId: first.roleId!, groupId });
  const initial = prompt(groupId);
  for (const worker of [first, second, third]) expect(initial.message).toContain("#" + worker.id);
  f.hub("worker.send", { workerId: third.id, text: "Read again" });
  report(third.id);
  const fresh = prompt(groupId, initial.token);
  expect(fresh.token).not.toBe(initial.token);
  expect(recentTriggerEventRuns(f.db, 1, f.now())).toHaveLength(2);
  f.db.run("UPDATE triggers SET revision=revision+1,body='Updated' WHERE id=1");
  const revised = prompt(groupId, fresh.token);
  expect(revised.message).toContain("Updated");
  const other = start("other");
  report(other.id);
  const args = { ...job, requestId: "next", groupId };
  const worker = f.hub("worker.start", { ...args, confirmStart: revised.token }).data.worker;
  const reads = vi.spyOn(f.db, "all");
  expect(f.hub("worker.start", args).data.dispatch).toMatchObject({ replayed: true, workerId: worker.id });
  expect(reads.mock.calls.filter(([sql]) => sql.includes("JOIN task_group_events e"))).toHaveLength(0);
});

it("does not chain parallel dispatches or use a different role or group", () => {
  const first = start("a");
  const groupId = first.taskGroup!.id;
  const second = start("b", groupId);
  const third = start("c", groupId);
  for (const worker of [first, second, third]) report(worker.id);
  const other = start("other");
  rule(1, { ...event, roleId: first.roleId! });
  rule(2, { kind: event.kind, groupId: other.taskGroup!.id });
  rule(3, { kind: event.kind, roleId: first.roleId! });
  expect(f.hub("worker.start", { ...job, role: undefined, groupId, requestId: "bare" }).data.dispatch?.replayed).toBe(false);
  f.db.run("UPDATE triggers SET enabled=0 WHERE id=3");
  expect(start("reader", groupId).id).toBeGreaterThan(third.id);
  expect(f.db.all("SELECT * FROM trigger_event_runs")).toHaveLength(0);
});

it("shares one history window and binds rules omitted from a bounded CLI reminder", async () => {
  const { groupId } = sequence();
  for (let id = 1; id <= TRIGGERS_PER_PM_MAX; id++) rule(id, event, "🌳".repeat(3000));
  const tokens = createSessionTokens();
  const server = await startAgentApi({ ledger: f.ledger, tokens, runDir: join(f.root, "run"),
    hubSock: process.platform === "win32" ? resolveHubPaths({}, f.root).hubSock : join(f.root, "run", "start.sock") });
  const reads = vi.spyOn(f.db, "all");
  let output = "";
  try {
    const code = await runHub({
      argv: ["worker", "start", "--title", job.title, "--role", job.role, "--group-id", String(groupId),
        "--request-id", "next", "--no-worktree", "--stdin"],
      env: { [ENV_HUB_SOCK]: server.socketPath, [ENV_HUB_TOKEN]: tokens.issue(f.pm.sessionId) },
      cwd: f.folder, stdin: () => Readable.from([job.task]), stdout: { write: () => {} }, stderr: { write: s => { output += s; } },
    });
    expect(code, output).toBe(HUB_EXIT.rejected);
  } finally {
    await server.close();
  }
  const message = output.trimEnd();
  expect(reads.mock.calls.filter(([sql]) => sql.includes("JOIN task_group_events e"))).toHaveLength(1);
  expect(message.match(/触发器 #/g)).toHaveLength(TRIGGER_EVENT_ATTACH_MAX);
  expect([...message].length).toBeLessThanOrEqual(TRIGGER_EVENT_ATTACH_MAX_CHARS);
  expect(message).toContain(`省略 ${TRIGGERS_PER_PM_MAX - TRIGGER_EVENT_ATTACH_MAX} 条`);
  expect(message).toMatch(/--request-id next --confirm-start [\w.-]+$/);
  const token = message.split("--confirm-start ").at(-1)!;
  expect(prompt(groupId).token).toBe(token);
  f.db.run("UPDATE triggers SET revision=revision+1 WHERE id=?", TRIGGERS_PER_PM_MAX);
  expect(prompt(groupId, token).token).not.toBe(token);
});

it("rejects stale confirmations when no rules remain active and skips history on a fresh attempt", () => {
  const { groupId } = sequence();
  rule(1, event);
  const { token } = prompt(groupId);
  f.db.run("UPDATE triggers SET enabled=0,revision=revision+1 WHERE id=1");
  const reads = vi.spyOn(f.db, "all");
  const args = { ...job, requestId: "next", groupId };
  expect(() => f.hub("worker.start", { ...args, confirmStart: token })).toThrow(/已失效/);
  expect(f.hub("worker.start", args).data.dispatch?.replayed).toBe(false);
  expect(reads.mock.calls.filter(([sql]) => sql.includes("JOIN task_group_events e"))).toHaveLength(0);
});
