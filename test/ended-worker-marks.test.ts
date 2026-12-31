import { afterEach, beforeEach, expect, it } from "vitest";
import { workerOpsFixture } from "../src/daemon/ledger/test-helpers.ts";
import { WORKER_RETENTION_MS } from "../src/shared/limits.ts";
import type { WorkPage } from "../src/shared/task-groups.ts";
import { endLive, web, workerMarks } from "./worker-marks.ts";

const { overFact } = await web("next/workbench/work/work-rows.ts");
const { historyLines } = await web("next/workbench/work/group-order.ts");

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());

type Worker = ReturnType<typeof start>;

const start = () => {
  const { worker } = f.hub("worker.start", { title: "Check", newGroup: "Checks", requestId: "start", task: "Check", noWorktree: true }).data;
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.naturalReport') WHERE dedupe_key=?", `pm:worker:${worker.id}:task`);
  return worker;
};
const reply = ({ id }: Worker, text: string, ok = true) => {
  f.begin(id);
  if (text) f.emit(id, { type: "agent.text", uuid: text, text, at: f.now() });
  f.end(id, { ok });
};
const formatted = (status: string, more = "") => `=== 汇报 ===\n状态: ${status}\n摘要: Checked\n${more}=== 汇报结束 ===`;
const verdict = (value: string) => formatted("做完了", `结论: ${value}\n验证提交: ${"a".repeat(40)}\n`);
const send = ({ id }: Worker) => f.hub("worker.send", { workerId: id, text: "Also the tests" });
const failToAnswerUser = ({ id, workerConversationId }: Worker) => {
  const messageIds = [f.ledger.postUserMessage({ conversationId: workerConversationId, clientId: "ask", text: "Which file?" }).messageId];
  for (const type of ["message.delivered", "message.processing"] as const) f.emit(id, { type, messageIds, at: f.now() });
  f.end(id, { messageIds, ok: false });
};

/** The mark of one Worker in every place of the desktop that lists it. */
function marksOf({ id }: Worker, reload = false) {
  const page = (query: object) => f.ledger.taskGroupPage(f.pm.pm.id, query) as WorkPage;
  const done = page({ window: "completed" });
  const group = f.db.get<{ id: number }>("SELECT max(id) id FROM task_groups")!.id;
  const [member] = historyLines([page({ window: "members", section: "history", groupId: group })], f.now());
  const item = done.kind === "completed" ? done.items[0] : undefined;
  if (item?.kind !== "worker" || item.workerId !== id || member?.workerId !== id) throw new Error("The Worker is not listed");
  return { ...workerMarks(f.ledger, f.pm.pm.id, id, { reload }), done: overFact(item, "").state, member: member.fact.state };
}

it.each<[string, string, (worker: Worker) => void]>([
  ["answers in its own words", "done", (worker) => reply(worker, "I could not make it work.")],
  ["reports a problem", "done", (worker) => reply(worker, formatted("有问题"))],
  ["reports that a review failed", "done", (worker) => reply(worker, verdict("FAIL"))],
  ["claims a PASS that nobody verified", "done", (worker) => reply(worker, verdict("PASS"))],
  ["gives up", "error", (worker) => reply(worker, formatted("放弃了"))],
  ["fails its turn", "error", (worker) => reply(worker, "Halfway", false)],
  ["answers, and then fails to answer the user", "error", (worker) => { reply(worker, "Fixed."); failToAnswerUser(worker); }],
  ["leaves no words", "cancelled", (worker) => reply(worker, "")],
  ["is let go before it says anything", "cancelled", () => {}],
  ["is let go before it answers the work that was added", "cancelled", (worker) => { reply(worker, "Fixed."); send(worker); }],
])("shows the result in Done as one mark everywhere for a Worker that %s: at once, after a reload and after a clean-up", (_name, mark, work) => {
  const worker = start();
  work(worker);
  expect(endLive(f.ledger, worker.id, () => f.hub("worker.end", { workerId: worker.id }))).toBe(mark);
  const listed = { tab: mark, list: mark, done: mark, member: mark };
  const { chat = mark, ...rest } = marksOf(worker) as Record<string, string>;
  expect({ chat, ...rest }).toEqual({ chat: mark, ...listed });
  expect(marksOf(worker, true)).toEqual(listed);
  f.db.run("UPDATE agent_sessions SET status='ended',pid=NULL WHERE worker_id=?", worker.id);
  f.db.run("UPDATE actions SET status='done'");
  expect(f.ledger.purgeExpiredWorkerConversations(f.now() + WORKER_RETENTION_MS).purged).toEqual([worker.id]);
  expect(marksOf(worker, true)).toEqual(listed);
});
