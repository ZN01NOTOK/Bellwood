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
const done = `=== 汇报 ===\n状态: 做完了\n摘要: OK\nPR: ${pr}\n=== 汇报结束 ===`;

function finish(title: string, again: boolean) {
  const { id: workerId } = start(title);
  f.begin(workerId);
  f.emit(workerId, { type: "agent.text", at: f.now(), uuid: title, text: done });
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
  f.db.run(`UPDATE messages SET dedupe_key=substr(dedupe_key,1,instr(dedupe_key,':turn:')-1),meta=json_remove(meta,'$.resultTurn')
    WHERE meta->>'$.event'='report' AND meta->>'$.resultTurn' IS NOT NULL`);
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.finalResult','$.answeredPmInput','$.maintenanceOnly') WHERE worker_id=?", completed);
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
  f.db.run("UPDATE messages SET meta=json_set(meta,'$.finalResult',CAST(? AS INTEGER)) WHERE worker_id=? AND meta->>'$.event'='ended'", other.id, completed);
  expect(page()[1]).toMatchObject({ outcome: "ended", prUrl: null });
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.finalResult') WHERE meta->>'$.event'='ended'");
  expect(page().map(i => [i.outcome, i.prUrl])).toEqual([["ended", null], ["ended", null]]);
});

it("requires the report to cover the PM input even when the input predates the reply", () => {
  for (const mode of ["queued", "taken", "next", "late"]) {
    const { id } = start(mode);
    const first = f.begin(id);
    const { messageId } = f.hub("worker.send", { workerId: id, text: "Also check Y" }).data;
    f.emit(id, { type: "message.delivered", messageIds: [messageId], midTurn: true, at: f.now() });
    const take = () => f.emit(id, { type: "message.processing", messageIds: [messageId], at: f.now() });
    if (mode === "taken") take();
    f.emit(id, { type: "agent.text", uuid: mode, text: done, at: f.now() });
    if (mode === "late") take();
    f.end(id, { messageIds: mode === "taken" || mode === "late" ? [first, messageId] : [first] });
    if (mode === "next") {
      take();
      f.emit(id, { type: "agent.text", uuid: "second", text: done.replace("42", "43"), at: f.now() });
      f.end(id);
    }
    f.hub("worker.end", { workerId: id });
  }
  const check = () => expect(f.ledger.completedWork(f.pm.pm.id, null, 10).items).toMatchObject([
    { title: "late", outcome: "cancelled", prUrl: null },
    { title: "next", outcome: "done", prUrl: pr.replace("42", "43") },
    { title: "taken", outcome: "done", prUrl: pr },
    { title: "queued", outcome: "cancelled", prUrl: null },
  ]);
  check();
  f.db.run("UPDATE actions SET status='done' WHERE status='pending'");
  while (f.ledger.purgeExpiredWorkerConversations(f.now() + WORKER_RETENTION_MS, 3).more) check();
  check();
});

it("distinguishes a user stop, empty reply, plain report and give-up across history views", () => {
  for (const title of ["gave_up", "superseded", "stop", "empty", "plain"]) {
    const { id: workerId, workerConversationId, taskGroup } = start(title);
    const groupId = taskGroup!.id;
    f.begin(workerId);
    if (title === "stop") f.ledger.requestStop(workerConversationId);
    if (title === "plain") f.emit(workerId, { type: "agent.text", at: f.now(), uuid: title, text: "Read it" });
    if (title === "gave_up" || title === "superseded") {
      f.emit(workerId, { type: "agent.text", at: f.now(), uuid: title, text: done.replace("做完了", "放弃了") });
    }
    f.end(workerId, { ok: title !== "stop", interrupted: title === "stop" });
    if (title === "superseded") f.hub("worker.send", { workerId, text: "Again" });
    f.hub("worker.end", { workerId });
    const outcome = title === "gave_up" ? "failed" : title === "plain" ? "ended" : "cancelled";
    for (const query of [{ window: "completed" }, { window: "workers", search: "#" + workerId },
      { window: "members", groupId, section: "history" }] as const) {
      expect(f.ledger.taskGroupPage(f.pm.pm.id, query).items[0]).toMatchObject({ workerId, outcome });
    }
    if (title === "empty" || title === "plain") expect(f.hub("group.show", { groupId, workerId }).text).toContain(title === "plain" ? "已交回" : "没有留下说明");
  }
});
