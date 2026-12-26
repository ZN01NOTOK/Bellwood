import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TriggerEventInput } from "../../shared/trigger-event.ts";
import { listActions } from "../actions/index.ts";
import { checkInput } from "../triggers/check-protocol.ts";
import { matchTriggerEventIn } from "./trigger-event-match.ts";
import { canDeliverSystemMessage } from "../handlers.ts";
import { workerOpsFixture } from "./test-helpers.ts";
import { recentTriggerEventRuns, updateTriggerEventRunIn } from "./trigger-event-runs.ts";
import { publishTriggerResultsIn } from "./trigger-event-summary.ts";
import * as reads from "./trigger-history-read.ts";
import * as context from "./workers/ctx.ts";
import type { WorkersCtx } from "./workers/types.ts";

let f: ReturnType<typeof workerOpsFixture>;
let w: WorkersCtx;
const job = { title: "Check", task: "Inspect", noWorktree: true };
const start = () => f.hub("worker.start", job).data.worker.id;
const add = (body: string, event: TriggerEventInput = { kind: "report" }) =>
  f.hub("trigger.add", { name: body, body, event }).data.trigger.id;
const run = (id: number) => recentTriggerEventRuns(f.db, id, f.now())[0];
const text = (id: number) => f.ledger.deliveryOf(f.ledger.getMessage(id)!).text;
const show = (triggerId: number) => f.hub("trigger.show", { triggerId }).data.trigger;
const status = (id: number) => f.ledger.getMessage(id)?.status;
const wake = { kind: "report", wake: true } as const;

beforeEach(() => {
  const factory = vi.spyOn(context, "createWorkersCtx");
  f = workerOpsFixture({ workerPlatform: "darwin", readonlyKernelSandboxed: () => true });
  w = factory.mock.results[0]!.value;
  factory.mockRestore();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

function report(workerId: number) {
  const id = f.begin(workerId);
  f.emit(workerId, { type: "agent.text", uuid: "reply-" + id, at: f.now(),
    text: "=== 汇报 ===\n状态: 做完了\n摘要: Checked\n=== 汇报结束 ===" });
  f.end(workerId);
  return f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND meta->>'event'='report' ORDER BY id DESC LIMIT 1", workerId)!.id;
}

it("merges fixed wakes and replaces only the outstanding bundle on revision changes", () => {
  const a = add("first", wake), b = add("second", wake), c = add("third", wake);
  const workerId = start();
  const original = report(workerId);
  const first = run(a)!.messageId!;
  expect([a,b,c].map(id => run(id)?.messageId)).toEqual([first,first,first]);
  expect(text(first)).toContain("third");
  expect(text(first)).toContain(`消息 #${original}`);
  f.hub("trigger.edit", { triggerId: b, body: "edited" });
  const next = run(a)!.messageId!;
  expect(next).not.toBe(first);
  expect(status(first)).toBe("stopped");
  expect(text(next)).not.toContain("second");
  expect(run(b)?.status).toBe("cancelled");
  f.hub("trigger.remove", { triggerId: a });
  const last = run(c)!.messageId!;
  expect(status(next)).toBe("stopped");
  expect(text(last)).toContain("third");
  expect(status(last)).toBe("queued");
  f.hub("trigger.pause", { triggerId: c });
  expect([status(last), status(original)]).toEqual(["stopped","queued"]);
  expect(run(c)?.status).toBe("cancelled");
});

it("cancels a wake on follow-up without touching another worker's wake", () => {
  const id = add("check", wake);
  const workerId = start();
  report(workerId);
  const one = run(id)!.messageId!;
  report(start());
  const two = run(id)!.messageId!;
  f.hub("worker.send", { workerId, text: "retry" });
  expect([status(one),status(two)]).toEqual(["stopped","queued"]);
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.delivered", messageIds: [two], at: f.now() });
  expect(show(id)).toMatchObject({ lastFireAt: f.now(), lastMessageId: two, lastStatus: "sent", lastError: null });
});

it("keeps the silent source id for an explicit wake, with no attachment or extra original send", () => {
  const event = { kind: "report", serial: 2 } as const;
  const serial = add("graph-serial", event);
  const attached = add("quiet"), independent = add("wake", wake);
  const graph = f.ledger.hubCall(f.pm.sessionId, "graph.create", {
    specJson: JSON.stringify({ title: "Plan", goal: "Check", steps: [{ key: "one", title: "One", brief: "Check" }] }),
  }, { workspace: { kind: "ok", isRepoWithCommit: false, hasUncommittedChanges: false } }).data.graph;
  const source = report(graph.nodes[0]!.activeWorkerId!);
  expect(run(serial)).toBeUndefined();
  expect(f.hub("trigger.test", { event }).data).toMatchObject({ unknown: 0, matched: 0, complete: true });
  expect(run(attached)).toMatchObject({ status: "cancelled", sourceMessageId: source, reason: "原流程未通知 PM" });
  expect(status(source)).toBeNull();
  expect(listActions(f.db).some(a => a.type === "session.send" && a.params.messageId === source)).toBe(false);
  const notice = run(independent)!.messageId!;
  expect(canDeliverSystemMessage(f.ledger, f.pm.sessionId, notice)).toBe(true);
  expect(text(notice)).toContain(`消息 #${source}`);
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.taskGroupAtReport') WHERE id=?", source);
  expect(f.hub("trigger.test", { event }).data).toMatchObject({
    unknown: 1, matched: 0, complete: false, examples: [{ sourceId: String(source), reason: "group_missing" }],
  });
  expect(run(serial)).toBeUndefined();
});

it("shares one historical read per scope, filters first and returns the actual chain", () => {
  const read = vi.spyOn(reads, "groupWindow");
  const simple = add("simple");
  const strict = add("strict", { kind: "report", serial: 2, status: "problem" });
  report(start());
  expect(run(simple)).toBeDefined();
  expect(run(strict)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  const serial = add("chain", { kind: "report", serial: 2 });
  add("longer", { kind: "report", serial: 3 });
  report(start());
  expect(run(serial)).toBeUndefined();
  expect(show(serial)).toMatchObject({ lastStatus: null, lastError: null });
  const first = f.hub("worker.start", { ...job, requestId: "one", newGroup: "Plan" }).data.worker;
  const source = report(first.id);
  const other = f.hub("worker.start", { ...job, requestId: "two", groupId: first.taskGroup!.id }).data.worker;
  const next = report(other.id);
  expect(read).toHaveBeenCalledTimes(2);
  expect(text(next)).toContain(`Worker #${first.id}（消息 #${source}） → Worker #${other.id}（消息 #${next}）`);
  const missing = f.hub("worker.start", { ...job, requestId: "three", groupId: first.taskGroup!.id }).data.worker;
  f.db.run("DELETE FROM task_group_requests WHERE worker_id=?", missing.id);
  report(missing.id);
  expect(run(serial)).toMatchObject({ status: "unknown", reason: "dispatch_unverified" });
  expect(show(serial)).toMatchObject({ lastStatus: "skipped", lastError: null });
});

it("isolates a late exception after binding without publishing a ghost reminder or wake", () => {
  const a = add("fixed"), b = add("independent", wake);
  const id = start();
  const emit = w.options.onTriggerEventIn!;
  w.options.onTriggerEventIn = (p, fact) => {
    emit(p, fact);
    expectAttached = !!f.ledger.getMessage(fact.messageId)?.meta?.triggerReminders;
    throw new Error("injected");
  };
  let expectAttached = false;
  const published: unknown[] = [];
  f.ledger.onChange(change => {
    if (change.type === "message.created" && change.data.message.meta?.event === "report") published.push(change.data.message.meta.triggerReminders);
  });
  const source = report(id);
  expect(expectAttached).toBe(true);
  expect(published).toEqual([undefined]);
  expect([run(a),run(b)]).toEqual([undefined,undefined]);
  expect(text(source)).not.toContain("fixed");
  expect(listActions(f.db).filter(a => a.type === "session.send" && a.params.sessionId === f.pm.sessionId)).toMatchObject([{ params: { messageId: source } }]);
});

it("publishes suppression and failure without disabling active rules or losing the original", () => {
  const updates: number[] = [];
  f.ledger.onChange(c => { if (c.type === "trigger.updated") updates.push(c.data.trigger.id); });
  const rules = ["a", "b", "c", "d"].map(body => add(body));
  updates.length = 0;
  report(start());
  expect(show(rules[3]!)).toMatchObject({ lastStatus: "skipped", lastError: null, enabled: true });
  expect(updates).toContain(rules[3]);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  f.db.exec(`CREATE TEMP TRIGGER reject_binding BEFORE UPDATE OF meta ON messages WHEN NEW.meta->'triggerReminders' IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  updates.length = 0;
  const id = report(start());
  expect(error).toHaveBeenCalled();
  expect(status(id)).toBe("queued");
  expect(show(rules[0]!)).toMatchObject({ lastStatus: "failed", lastError: null, enabled: true });
  expect(updates).toContain(rules[0]);
});

it("stages one minimal check input after filtering and deduplicates a replay", () => {
  const rule = add("script", { kind: "report", check: "inspect" });
  add("script2", { kind: "report", check: "inspect" });
  add("not eligible", { kind: "report", check: "inspect", status: "problem" });
  const schedule = vi.fn();
  const read = vi.spyOn(reads, "messageWindow");
  w.options.onTriggerEventIn = (p, fact) => {
    matchTriggerEventIn(w.ctx, p, fact, schedule);
    if (fact.kind === "report") matchTriggerEventIn(w.ctx, p, fact, schedule);
  };
  const workerId = start();
  const messageId = report(workerId);
  expect(read).toHaveBeenCalledTimes(1);
  expect(schedule).toHaveBeenCalledTimes(2);
  expect(schedule.mock.calls[0]![2]).toBe(schedule.mock.calls[1]![2]);
  expect(run(rule)).toMatchObject({ status: "checking", delivery: "wake", sourceMessageId: messageId });
  const input = JSON.parse(checkInput(schedule.mock.calls[0]![2]));
  expect(input.event).toEqual({ kind: "report", workerId, messageId, role: null, groupId: null, status: "done", reportedCommit: null, prUrl: null });
  expect(input.history).toMatchObject({ scope: "worker", throughMessageId: messageId, items: [{ workerId, status: "done" }] });
  expect(JSON.stringify(input)).not.toContain("Checked");
  expect(text(messageId)).not.toContain("script");
});

it.each([
  ["unknown", "external text", "skipped", null],
  ["suppressed", "timeout", "skipped", null],
  ["failed", "external text", "failed", null],
  ["failed", "timeout", "failed", "timeout"],
] as const)("limits lastError for %s (%s) to known failure codes", (result, reason, lastStatus, lastError) => {
  const id = add("check", { kind: "report", check: "inspect" });
  w.options.onTriggerEventIn = (p, fact) => matchTriggerEventIn(w.ctx, p, fact, () => {});
  report(start());
  const runId = run(id)!.id;
  w.write(p => {
    updateTriggerEventRunIn(f.db, runId, { status: result, reason, updatedAt: f.now() });
    publishTriggerResultsIn(f.db, p, [runId]);
  });
  expect(show(id)).toMatchObject({ lastStatus, lastError });
  expect(run(id)?.reason).toBe(reason);
});

it("drops a failed scheduler's after-commit effects without losing the original attachment", () => {
  const check = add("check", { kind: "report", check: "inspect" });
  add("keep-me");
  const after = vi.fn();
  w.options.onTriggerEventIn = (p, fact) => matchTriggerEventIn(w.ctx, p, fact, staged => {
    staged.after.push(after);
    throw new Error("untrusted");
  });
  const id = report(start());
  expect(after).not.toHaveBeenCalled();
  expect(show(check)).toMatchObject({ lastStatus: "failed", lastError: "launch", enabled: true });
  expect(text(id)).toContain("keep-me");
});

it("counts merged notifications once for the PM and individually for the matching rules", () => {
  const ids = Array.from({ length: 3 }, (_, i) => add("check" + i, wake));
  for (let i = 0; i < 8; i++) {
    report(start());
    const first = run(ids[0]!)!;
    expect(first.status).toBe("prepared");
    for (const id of ids) expect(run(id)?.messageId).toBe(first.messageId);
    f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.delivered", messageIds: [first.messageId!], at: f.now() });
    for (const id of ids) expect(run(id)?.status).toBe("sent");
  }
});

it("keeps the newest result when older fixed and script wakes arrive at the same timestamp", async () => {
  const fixed = add("fixed", wake);
  const check = add("script", { kind: "report", check: "inspect-private" });
  f.ledger.triggerChecks.install(async () => ({ result: "match" }));
  const capture = async () => {
    report(start());
    await new Promise<void>(resolve => setImmediate(resolve));
    return [fixed, check].map(id => ({ id, messageId: run(id)!.messageId! }));
  };
  const older = await capture();
  const newer = await capture();
  for (const { messageId } of [...newer, ...older]) {
    f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.delivered", messageIds: [messageId], at: f.now() });
  }
  for (const { id, messageId } of newer) {
    expect(show(id)).toMatchObject({ lastMessageId: messageId, lastStatus: "sent" });
    expect(recentTriggerEventRuns(f.db, id, f.now()).map(r => r.status)).toEqual(["sent", "sent"]);
  }
  const pending = await capture();
  for (const { id, messageId } of pending) {
    f.hub("trigger.pause", { triggerId: id });
    expect(status(messageId)).toBe("stopped");
    expect(run(id)?.status).toBe("cancelled");
    expect(show(id)).toMatchObject({ enabled: false, lastMessageId: newer.find(item => item.id === id)!.messageId });
  }
  expect(JSON.stringify(f.db.all("SELECT text,meta FROM messages"))).not.toContain("inspect-private");
});
