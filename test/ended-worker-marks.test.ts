import { afterEach, beforeEach, expect, it } from "vitest";
import { workerOpsFixture } from "../src/daemon/ledger/test-helpers.ts";
import { WORKER_RETENTION_MS } from "../src/shared/limits.ts";
import type { WorkPage } from "../src/shared/task-groups.ts";
import { web, workerMarks } from "./worker-marks.ts";

const { overFact } = await web("next/workbench/work/work-rows.ts");
const { historyLines } = await web("next/workbench/work/group-order.ts");

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());

type Fixture = ReturnType<typeof workerOpsFixture>;
type Worker = ReturnType<typeof start>;

const start = (natural = true) => {
  const { worker } = f.hub("worker.start", { title: "Check", newGroup: "Checks", requestId: "start", task: "Check", noWorktree: true }).data;
  if (natural) f.emit(worker.id, { type: "session.started", at: f.now(), resumed: false, model: null, tools: [] });
  else f.db.run("UPDATE messages SET meta=json_remove(meta,'$.naturalReport') WHERE dedupe_key=?", `pm:worker:${worker.id}:task`);
  return worker;
};
const reply = ({ id }: Worker, text: string, over: Parameters<Fixture["end"]>[1] = {}) => {
  f.begin(id);
  if (text) f.emit(id, { type: "agent.text", uuid: text, text, at: f.now() });
  f.end(id, over);
};
const formatted = (status: string, more = "") => `=== 汇报 ===\n状态: ${status}\n摘要: Checked\n${more}=== 汇报结束 ===`;
const workerOutcomes = ({ id }: Worker) =>
  f.db.get<{ n: number }>("SELECT count(*) n FROM messages WHERE worker_id=? AND meta->>'$.event' IN ('report','turn_failed')", id)!.n;
const send = ({ id }: Worker, text: string) => f.hub("worker.send", { workerId: id, text });
const ask = ({ id }: Worker) => {
  f.begin(id);
  f.db.run(`INSERT INTO messages(conversation_id,worker_id,sender,kind,text,meta,dedupe_key,created_at,updated_at)
    VALUES(?,?,'system','text','Choose',?,'question',?,?)`, f.pm.conversation.id, id, JSON.stringify({ event: "question", workerId: id }), f.now(), f.now());
  f.end(id);
};
const askAsUser = ({ id, workerConversationId }: Worker, text: string, ok = true) => {
  const messageIds = [f.ledger.postUserMessage({ conversationId: workerConversationId, clientId: text, text }).messageId];
  for (const type of ["message.delivered", "message.processing"] as const) f.emit(id, { type, messageIds, at: f.now() });
  f.emit(id, { type: "agent.text", uuid: text, text: "Sure", at: f.now() });
  f.end(id, { messageIds, ok });
};

/** The mark of one Worker in every place of the desktop that lists it. */
function marksOf({ id }: Worker, reload = false) {
  const page = (query: object) => f.ledger.taskGroupPage(f.pm.pm.id, query) as WorkPage;
  const done = page({ window: "completed" });
  const group = f.db.get<{ id: number }>("SELECT max(id) id FROM task_groups")!.id;
  const [member] = historyLines([page({ window: "members", section: "history", groupId: group })], f.now());
  const item = done.kind === "completed" ? done.items[0] : undefined;
  if (item?.kind !== "worker" || item.workerId !== id || member?.workerId !== id) throw new Error("The Worker is not listed");
  return {
    ...workerMarks(f.ledger, f.pm.pm.id, id, { reload }),
    done: overFact(item, "").state,
    member: member.fact.state,
  };
}

/** An older ledger did not keep how a Worker ended. */
const forget = ({ id }: Worker) => f.db.run("UPDATE messages SET meta=json_remove(meta,'$.endState') WHERE worker_id=?", id);
const clean = ({ id }: Worker) => {
  f.db.run("UPDATE agent_sessions SET status='ended',pid=NULL WHERE worker_id=?", id);
  f.db.run("UPDATE actions SET status='done'");
  expect(f.ledger.purgeExpiredWorkerConversations(f.now() + WORKER_RETENTION_MS).purged).toEqual([id]);
};

const commit = "a".repeat(40);
it.each<[string, string, (worker: Worker) => void, boolean?]>([
  ["answers in its own words", "done", (worker) => reply(worker, "The parser is fixed.")],
  ["says in its own words that it did not work", "done", (worker) => reply(worker, "I could not make it work.")],
  ["answers, and is then only asked something by the user", "done", (worker) => { reply(worker, "Fixed."); askAsUser(worker, "Which file?"); }],
  ["answers, and then fails twice to answer the user", "done", (worker) => { reply(worker, "Fixed."); askAsUser(worker, "Which file?", false); askAsUser(worker, "And now?", false); }],
  ["leaves no words, and then fails to answer the user", "done", (worker) => { reply(worker, ""); askAsUser(worker, "Which file?", false); }],
  ["fails at the work that was added", "error", (worker) => { reply(worker, "Fixed."); send(worker, "Also the tests"); reply(worker, "Halfway", { ok: false }); }],
  ["fails at the work that was added, and then to answer the user", "error", (worker) => {
    reply(worker, "Fixed."); send(worker, "Also the tests"); reply(worker, "Halfway", { ok: false }); askAsUser(worker, "What broke?", false);
  }],
  ["fails to answer the user, and is let go before it answers the work that was added", "cancelled", (worker) => {
    reply(worker, "Fixed."); askAsUser(worker, "Which file?", false); send(worker, "Also the tests");
  }],
  ["only asks, and then fails on the answer of the user", "error", (worker) => { ask(worker); askAsUser(worker, "The first", false); }],
  ["gives up, and then fails to answer the user", "error", (worker) => { reply(worker, formatted("放弃了")); askAsUser(worker, "Why?", false); }, false],
  ["answers the work that was added", "done", (worker) => { reply(worker, "Fixed."); send(worker, "Also the tests"); reply(worker, "Added."); }],
  ["leaves no words", "done", (worker) => reply(worker, "")],
  ["reports its work done", "done", (worker) => reply(worker, formatted("做完了")), false],
  ["reports the commit of its work", "done", (worker) => reply(worker, formatted("做完了", `验证提交: ${commit}\n`)), false],
  ["reports a problem", "done", (worker) => reply(worker, formatted("有问题")), false],
  ["is let go before it answers the work that was added", "cancelled", (worker) => { reply(worker, "Fixed."); send(worker, "Also the tests"); }],
  ["leaves no words, and is let go before it answers the work that was added", "cancelled", (worker) => { reply(worker, ""); send(worker, "Also the tests"); }],
  ["leaves no words, and only asks about the work that was added", "cancelled", (worker) => { reply(worker, ""); send(worker, "Also the tests"); ask(worker); }],
  ["is let go before it says anything", "cancelled", () => {}],
  ["fails its turn", "error", (worker) => reply(worker, "Halfway", { ok: false })],
  ["gives up", "error", (worker) => reply(worker, formatted("放弃了")), false],
  ["reports that a review failed", "done", (worker) => reply(worker, formatted("做完了", `结论: FAIL\n验证提交: ${commit}\n`)), false],
  ["claims a PASS that nobody verified", "done", (worker) => reply(worker, formatted("做完了", `结论: PASS\n验证提交: ${commit}\n`)), false],
])("shows one mark everywhere for an ended Worker that %s, also after a reload and in an old ledger", (_name, mark, work, natural = true) => {
  const worker = start(natural);
  work(worker);
  f.hub("worker.end", { workerId: worker.id });
  const listed = { tab: mark, list: mark, done: mark, member: mark };
  const said = workerOutcomes(worker) > 0;
  expect(marksOf(worker)).toEqual(said ? { ...listed, chat: mark } : listed);
  expect(marksOf(worker, true)).toEqual(listed);
  forget(worker);
  expect(marksOf(worker, true)).toEqual(listed);
  clean(worker);
  expect(marksOf(worker, true)).toEqual(listed);
  // Cleaned before the end was kept: nothing tells an answer without words from work that was let go, or whose turn failed after an earlier result.
  forget(worker);
  const lines = f.db.all<{ event: string }>("SELECT meta->>'$.event' event FROM messages WHERE worker_id=? AND meta->>'$.event' IN ('report','turn_failed') ORDER BY id", worker.id);
  const left = work.toString().includes('reply(worker, "")') || (lines.length > 1 && lines.at(-1)!.event === "turn_failed") ? "notDone" : mark;
  expect(marksOf(worker, true)).toEqual({ tab: left, list: left, done: left, member: left });
});
