import { afterEach, beforeEach, expect, it } from "vitest";
import { TURN_HISTORY_RETENTION_DAYS } from "../../shared/limits.ts";
import type { Change } from "../../shared/api.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
let changes: Change[];
beforeEach(() => {
  f = workerOpsFixture();
  changes = [];
  f.ledger.onChange(change => changes.push(change));
});
afterEach(() => f.close());

function start(newGroup?: string) {
  return f.hub("worker.start", { title: "Check", task: "Inspect", noWorktree: true, ...(newGroup && { newGroup, requestId: "start" }) }).data.worker.id;
}

function reply(workerId: number, status = "做完了") {
  const input = f.begin(workerId);
  const text = `=== 汇报 ===\n状态: ${status}\n摘要: Checked\n=== 汇报结束 ===`;
  f.emit(workerId, { type: "agent.text", uuid: "reply-" + input, text, at: f.now() });
  f.end(workerId);
}

function close(workerId: number) {
  f.hub("worker.end", { workerId });
  return changes.find(c => c.type === "worker.ended" && c.data.workerId === workerId);
}

function lookup(workerId: number) {
  return f.ledger.lookupConversations({ ids: [], workerIds: [workerId] }).conversations[0]!;
}

function checkReads(workerId: number) {
  const pm = f.pm.pm.id;
  const { completion } = lookup(workerId);
  expect(completion).toBeDefined();
  expect(f.ledger.snapshot().conversations.find(c => c.workerId === workerId)?.completion).toEqual(completion);
  for (const query of [{ window: "recent" }, { window: "completed" }, { window: "workers", search: "#" + workerId }] as const) {
    const page = f.ledger.taskGroupPage(pm, query);
    expect(page.items).toContainEqual(expect.objectContaining({ workerId, completion }));
  }
  expect(f.ledger.completedWork(pm, null, 10).items).toContainEqual(expect.objectContaining({ workerId, completion }));
  return completion!;
}

it("distinguishes equal-clock success and interrupted follow-up before and after late settlement", () => {
  const workerId = start();
  reply(workerId);
  f.hub("worker.send", { workerId, text: "Follow up" });
  f.begin(workerId);
  const stop = close(workerId);
  f.end(workerId, { interrupted: true, ok: false });
  const legacy = f.ledger.completedWork(f.pm.pm.id, null, 10).items[0]!;
  expect(legacy.outcome).toBe("done");
  const result = checkReads(workerId);
  expect(result).toMatchObject({ outcome: "interrupted", stopSource: "session_ended", endedAt: f.now() });
  expect(stop).toMatchObject({ data: { completion: { outcome: "ended", sourceMessageId: result.sourceMessageId } } });
  expect(result.sourceMessageId).toBeGreaterThan(0);
  expect(changes.findLast(c => c.type === "turn.updated")).toMatchObject({ data: { completion: result } });
  const other = start();
  reply(other);
  close(other);
  expect(checkReads(other)).toMatchObject({ outcome: "done", endedAt: f.now() });
});

it("separates report time, end time and current membership after a successful retry", () => {
  const workerId = start("Release");
  f.begin(workerId);
  f.end(workerId, { ok: false });
  f.hub("worker.send", { workerId, text: "Retry" });
  reply(workerId);
  const reportedAt = f.now();
  f.advance(500);
  const change = close(workerId);
  const completion = checkReads(workerId);
  expect(completion).toMatchObject({ outcome: "done", owner: "worker", taskGroup: { name: "Release" }, reportedAt, endedAt: f.now() });
  expect(change).toMatchObject({ data: { completion } });
  for (const window of [undefined, "members"] as const) {
    const page = f.ledger.taskGroupPage(f.pm.pm.id, { ...(window && { window }), section: "history", groupId: completion.taskGroup!.id });
    expect(page.items).toMatchObject([{ workerId, completion }]);
  }
});

it("keeps a historical graph worker out of the standalone feed", () => {
  const id = start();
  reply(id);
  f.db.run("INSERT INTO graph_worker_evidence VALUES(?)", id);
  expect(close(id)).toMatchObject({ data: { completion: { owner: "graph" } } });
  expect(lookup(id).completion?.owner).toBe("graph");
  expect(f.ledger.taskGroupPage(f.pm.pm.id, { window: "recent" }).items).toEqual([]);
});

it("keeps a dispatched graph worker in its graph after completion", () => {
  const graphId = f.hub("graph.create", { specJson: '{"title":"Example","nodes":[{"key":"a","title":"A"}]}' }).data.graph.id;
  const id = f.hub("worker.start", { graphId, node: "a", task: "Inspect", noWorktree: true }).data.worker.id;
  reply(id);
  const completion = lookup(id).completion!;
  expect(completion).toMatchObject({ owner: "graph", outcome: "done" });
  expect(f.ledger.getMessage(completion.sourceMessageId!)).toMatchObject({ sender: "agent", workerId: id });
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.sourceMessageId') WHERE id=?", completion.reportMessageId!);
  expect(lookup(id).completion?.outcome).toBe("ended");
  f.hub("graph.finish", { graphId, summary: "Done" });
  expect(f.ledger.completedWork(f.pm.pm.id, null, 10).items).toMatchObject([{ kind: "graph", graphId }]);
});

it.each([["有问题", "problem"], ["放弃了", "gave_up"]])("preserves %s", (status, outcome) => {
  const id = start();
  reply(id, status);
  close(id);
  expect(checkReads(id).outcome).toBe(outcome);
});

it("preserves the final failure and distinguishes an explicit stop from an interruption", () => {
  const id = start();
  reply(id);
  f.hub("worker.send", { workerId: id, text: "Retry" });
  f.begin(id);
  f.end(id, { ok: false, error: { subtype: "error", message: "disk full" } });
  close(id);
  expect(checkReads(id)).toMatchObject({ outcome: "failed", reason: "error: disk full" });

  const stopped = start();
  f.begin(stopped);
  f.ledger.requestStop(lookup(stopped).conversation.id);
  f.end(stopped, { ok: false, interrupted: true });
  close(stopped);
  expect(checkReads(stopped)).toMatchObject({ outcome: "cancelled", stopSource: "user" });
});

it.each(["queued", "taken late"])("checks a lower-numbered follow-up that was %s", mode => {
  const workerId = start();
  const first = f.begin(workerId);
  f.hub("worker.send", { workerId, text: "Follow-up" });
  const second = f.messageOf(workerId);
  const text = "=== 汇报 ===\n状态: 做完了\n摘要: Checked\n=== 汇报结束 ===";
  f.emit(workerId, { type: "agent.text", uuid: "reply", text, at: f.now() });
  if (mode === "taken late") f.begin(workerId);
  f.end(workerId, { messageIds: mode === "queued" ? [first] : [first, second] });
  close(workerId);
  const result = checkReads(workerId);
  expect(result.sourceMessageId).toBeGreaterThan(second);
  expect(result.outcome).toBe("ended");
});

it("accepts a recovered input only after the replacement turn has replied", () => {
  const id = start();
  const input = f.begin(id);
  f.end(id, { ok: false, interrupted: true, shutdown: true });
  expect(f.ledger.recoverAfterRestart().resentMessageIds).toEqual([input]);
  reply(id);
  close(id);
  expect(checkReads(id).outcome).toBe("done");
});

it.each(["input", "source", "unverified PASS", "unverified FAIL"])("requires exact evidence for %s", mode => {
  const id = start();
  reply(id);
  close(id);
  const original = checkReads(id);
  expect(original.outcome).toBe("done");
  if (mode === "input") f.db.run("DELETE FROM turn_inputs WHERE turn_id=?", original.turnId!);
  else if (mode === "source") f.db.run("UPDATE messages SET meta=json_set(meta,'$.sourceMessageId',?) WHERE id=?",
    f.messageOf(id), original.reportMessageId!);
  else f.db.run("UPDATE messages SET meta=json_set(meta,'$.reportedVerdict',?) WHERE id=?", mode.split(" ")[1]!, original.reportMessageId!);
  const result = checkReads(id);
  expect(result.outcome).toBe(mode === "unverified FAIL" ? "review_failed" : "ended");
  if (mode === "source") expect(result.sourceMessageId).toBeUndefined();
});

it("keeps a missing turn end neutral and publishes nothing on rollback", () => {
  const workerId = start();
  reply(workerId);
  f.hub("worker.send", { workerId, text: "More" });
  f.begin(workerId);
  f.db.exec(`CREATE TEMP TRIGGER reject_close BEFORE INSERT ON messages
    WHEN NEW.kind='worker' AND json_extract(NEW.meta,'$.event')='ended'
    BEGIN SELECT RAISE(ABORT,'reject close'); END`);
  expect(() => close(workerId)).toThrow(/reject close/);
  expect(lookup(workerId).completion).toBeUndefined();
  f.db.exec("DROP TRIGGER reject_close");
  const change = close(workerId);
  const completion = checkReads(workerId);
  expect(completion.outcome).toBe("ended");
  expect(completion.turnEndedAt).toBeUndefined();
  expect(changes.filter(c => c.type === "worker.ended")).toEqual([change]);
  expect(change).toMatchObject({ data: { completion } });
});

it("distinguishes a legacy report without trigger metadata from an explicitly excluded report", () => {
  const worker = start();
  reply(worker);
  close(worker);
  const id = lookup(worker).completion!.reportMessageId!;
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.triggerKind') WHERE id=?", id);
  expect(checkReads(worker).outcome).toBe("done");
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.triggerKind',NULL) WHERE id=?", id);
  expect(checkReads(worker).outcome).toBe("ended");
});

it("does not reinstate success when a clock adjustment expires a newer failed wake first", () => {
  const workerId = start();
  reply(workerId);
  f.advance(-5_000);
  f.emit(workerId, { type: "turn.started", at: f.now() });
  f.end(workerId, { ok: false, messageIds: [] });
  close(workerId);
  const failed = checkReads(workerId);
  expect(failed.outcome).toBe("failed");
  const message = f.ledger.getMessage(failed.reportMessageId!);
  f.advance(TURN_HISTORY_RETENTION_DAYS * 86_400_000 + 1);
  f.ledger.purgeGrowingTables(f.now(), 2000);
  const result = checkReads(workerId);
  expect(result.outcome).toBe("ended");
  expect(result.sourceMessageId).toBe(failed.sourceMessageId);
  expect(result.turnId).toBeUndefined();
  expect(f.ledger.getMessage(failed.reportMessageId!)).toEqual(message);
  expect(changes.at(-1)).toMatchObject({ data: { evidenceRemoved: true, completion: result } });
});
