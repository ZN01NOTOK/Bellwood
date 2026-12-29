import { afterEach, beforeEach, expect, it } from "vitest";
import { WORKER_RETENTION_MS } from "../../shared/limits.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());

function start(title: string) {
  return f.hub("worker.start", { title, newGroup: title, requestId: title, task: "Read", noWorktree: true }).data.worker;
}

const pr = "https://example.org/pull/42";
function finish(title: string, again: boolean) {
  const { id: workerId } = start(title);
  f.begin(workerId);
  f.emit(workerId, { type: "agent.text", at: f.now(), uuid: title, text: `=== 汇报 ===\n状态: 做完了\n摘要: OK\nPR: ${pr}\n=== 汇报结束 ===` });
  f.end(workerId);
  f.hub("worker.send", { workerId, text: "/compact" });
  f.begin(workerId);
  f.emit(workerId, { type: "context.compacted", at: f.now(), uuid: title, trigger: "manual", preTokens: 5000, postTokens: 100 });
  f.end(workerId);
  if (again) f.hub("worker.send", { workerId, text: "New assignment" });
  f.hub("worker.end", { workerId });
  return workerId;
}

it("retains only the result that still applied at close, even across partial purges", () => {
  const completed = finish("compact", false);
  const cancelled = finish("again", true);
  const page = () => f.ledger.completedWork(f.pm.pm.id, null, 10).items;
  const check = () => expect(page()).toMatchObject([
    { workerId: cancelled, outcome: "cancelled", prUrl: null },
    { workerId: completed, outcome: "done", prUrl: pr },
  ]);
  check();
  f.db.run("UPDATE actions SET status='done' WHERE status='pending'");
  const at = f.now() + WORKER_RETENTION_MS;
  while (f.ledger.purgeExpiredWorkerConversations(at, 2).more) check();
  check();
  expect(f.db.get("SELECT 1 FROM messages WHERE sender='pm'")).toBeUndefined();
  const original = f.hub("worker.show", { workerId: cancelled, report: 1 });
  expect(original.text).toContain(pr);
  const other = f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND meta->>'$.event'='report'", cancelled)!;
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.resultMessageId',CAST(? AS INTEGER)) WHERE worker_id=? AND meta->>'$.event'='ended'", other.id, completed);
  expect(page()[1]).toMatchObject({ outcome: "ended", prUrl: null });
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.resultMessageId') WHERE meta->>'$.event'='ended'");
  expect(page().map(i => [i.outcome, i.prUrl])).toEqual([["ended", null], ["ended", null]]);
});

it("distinguishes a user stop, an empty response and a plain report across history views", () => {
  for (const title of ["stop", "empty", "plain"]) {
    const { id: workerId, workerConversationId, taskGroup } = start(title);
    const groupId = taskGroup!.id;
    f.begin(workerId);
    if (title === "stop") f.ledger.requestStop(workerConversationId);
    if (title === "plain") f.emit(workerId, { type: "agent.text", at: f.now(), uuid: title, text: "Read it" });
    f.end(workerId, { ok: title !== "stop", interrupted: title === "stop" });
    f.hub("worker.end", { workerId });
    const outcome = title === "plain" ? "ended" : "cancelled";
    for (const query of [{ window: "completed" }, { window: "workers", search: "#" + workerId },
      { window: "members", groupId, section: "history" }] as const) {
      expect(f.ledger.taskGroupPage(f.pm.pm.id, query).items[0]).toMatchObject({ workerId, outcome });
    }
    if (title !== "stop") expect(f.hub("group.show", { groupId, workerId }).text).toContain(title === "plain" ? "已交回" : "没有留下说明");
  }
});
