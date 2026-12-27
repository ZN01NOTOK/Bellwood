import { REPORT_END, REPORT_START } from "../../shared/worker.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HistoryQuery, HistoryScope } from "../../shared/history.ts";
import { HISTORY_WORK_SCAN_ROWS, HUB_SEARCH_MAX_OUTPUT_BYTES } from "../../shared/limits.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => { vi.unstubAllEnvs(); return f.close(); });
const job = { title: "Research", task: "Find evidence", noWorktree: true };
const grant = (history: HistoryScope[] = ["chat"], requestId = "one") => ({ ...job, history, requestId });
const start = (args = grant()) => f.hub("worker.start", args).data.worker.id;
const query = (id: number, args: HistoryQuery = { scope: "chat"}) => f.ledger.hubCall(f.sessionOf(id), "history", args).data;
function message(text: string, meta: object = {}, sender = "user", status: string | null = "replied") {
  return Number(f.db.run(`INSERT INTO messages(conversation_id,session_id,sender,kind,text,meta,status,dedupe_key,created_at,updated_at)
    SELECT conversation_id,id,?,'text',?,?,?,hex(randomblob(16)),?,? FROM agent_sessions WHERE id=?`,
    sender, text, JSON.stringify(meta), status, f.now(), f.now(), f.pm.sessionId).lastInsertRowid);
}

it("binds pages to current authority and never restores a revoked grant on retry", () => {
  const id = start();
  const other = start(grant(["chat"], "two"));
  message("needle earlier");
  message("needle later");
  const args = { scope: "chat", keywords: ["needle"], limit: 1 } as const;
  const request = { ...args, keywords: [...args.keywords] };
  const { cursor } = query(id, request);
  expect(cursor).toBeTruthy();
  const next = { ...request, cursor };
  expect(query(id, next).records).toMatchObject([{ text: "needle earlier"}]);
  expect(() => query(other, next)).toThrow(/续页/);
  expect(() => query(id, { ...next, keywords: ["other"] })).toThrow(/续页/);
  expect(() => query(id, { scope: "work"})).toThrow(/权限/);
  expect(() => start(grant(["work"]))).toThrow(/request-id/);
  for (let i = 0; i < 2; i++) f.hub("worker.revoke-history", { workerId: id });
  expect(f.hub("worker.start", grant()).text).toContain("撤销");
  expect(f.ledger.hubCall(f.sessionOf(id), "status", {}).text).toContain("撤销");
  expect(() => query(id, next)).toThrow(/权限/);
  expect(JSON.stringify(f.db.all("SELECT * FROM hub_calls"))).not.toMatch(/needle/);
});

it("suspends grants and reads without blocking revocation", () => {
  const id = start();
  vi.stubEnv("AGENT_HUB_DISABLE_WORKER_HISTORY", "1");
  expect(f.hub("status", {}).data).toMatchObject({ workCapabilities: { workerHistory: false }});
  expect(() => query(id)).toThrow(/权限/);
  expect(() => start(grant(["chat"], "new"))).toThrow();
  f.hub("worker.revoke-history", { workerId: id });
  vi.unstubAllEnvs();
  expect(() => query(id)).toThrow(/权限/);
});

it("denies blind, default, ended and archived tasks and rolls back grant failures", () => {
  for (const extra of [{}, { blind: true, requestId: "blind"}] as const) {
    const id = f.hub("worker.start", { ...job, ...extra }).data.worker.id;
    expect(() => query(id)).toThrow(/权限/);
  }
  for (const extra of [{ history: [] }, { history: ["all"] }, { history: ["work", "work"] }, { blind: true }, { node: "x"}, { review: {}}]) {
    expect(() => f.hub("worker.start", { ...grant(), ...extra } as never)).toThrow();
  }
  const id = start();
  expect(query(id).records).toEqual([]);
  f.hub("worker.end", { workerId: id });
  expect(() => query(id)).toThrow(/权限/);
  const open = start(grant(["chat"], "open"));
  f.db.exec("CREATE TEMP TRIGGER reject_history BEFORE INSERT ON worker_history BEGIN SELECT RAISE(ABORT,'failed'); END");
  expect(() => start(grant(["chat"], "failed"))).toThrow();
  expect(f.db.all("SELECT id FROM workers")).toHaveLength(4);
  f.ledger.archivePm(f.pm.pm.id);
  f.ledger.unarchivePm(f.pm.pm.id);
  expect(() => query(open)).toThrow(/权限/);
});

it("bounds serialized pages and reconstructs escaped multilingual material", () => {
  const id = start();
  const text = '字😃"\\\n'.repeat(5000);
  message(text, { attachments: [{ path: "private"}] });
  let cursor: string | undefined;
  let joined = "";
  do {
    const page = query(id, { scope: "chat", cursor });
    expect(Buffer.byteLength(JSON.stringify({ ok: true, text: "", data: page }))).toBeLessThanOrEqual(HUB_SEARCH_MAX_OUTPUT_BYTES);
    joined += (page.records[0] as { fragment: string }).fragment;
    cursor = page.cursor;
  } while (cursor);
  expect(JSON.parse(joined).text).toBe(text);
});

it("separates delivered text from cards, execution facts and handover internals", () => {
  const id = start(grant(["chat", "decisions", "handovers", "work"]));
  const queued = message("hidden", {}, "user", "queued");
  message("hidden", { rewound: true });
  message("hidden", { handover: true }, "agent", null);
  message("hidden", { needsUser: true, blockerRef: { blockerId: 4 }}, "agent", null);
  const note = "only note\n\n用户随消息附了下面的文件，完整路径如下，用读文件的工具按路径读取：\n- `/hidden/1234567890abcdef/item`";
  const card = message("why", { needsUser: true, answered: true, answerNote: note }, "agent", null);
  message("closed", { needsUser: true, answered: true, closed: true }, "agent", null);
  message("no evidence", { needsUser: true, answered: true }, "agent", null);
  const visible = message("public", { attachments: [{ path: "hidden"}] });
  const reply = message("reply", {}, "agent", null);
  expect(query(id).records).toMatchObject([{ id: reply }, { id: visible }]);
  expect(query(id, { scope: "chat", at: visible, around: 1 }).records).toMatchObject([{ id: reply }, { id: visible }]);
  expect(() => query(id, { scope: "chat", at: queued })).toThrow(/不可查/);
  expect(query(id, { scope: "decisions"}).records).toMatchObject([{ state: "unknown"}, { state: "closed"}, { id: card, state: "answered"}]);
  expect(query(id, { scope: "decisions", state: "answered"}).records).toMatchObject([{ answer: "supplement", note: "only note", hasAttachments: true }]);
  expect(query(id, { scope: "decisions", message: card }).records).toHaveLength(1);
  f.db.run(`INSERT INTO handovers(conversation_id,from_session_id,auto,method,status,cut_message_id,text,preamble,created_at,updated_at)
    VALUES (?,?,1,'copy','ready',?,'summary','hidden',1,1)`, f.project.conversationId, f.pm.sessionId, visible);
  const handovers = query(id, { scope: "handovers"});
  expect(handovers.records).toMatchObject([{ summary: "summary", cut: visible, firstInput: "unverifiable"}]);
  expect(JSON.stringify(handovers)).not.toContain("hidden");
  const { lastInsertRowid: reportId } = f.db.run(`INSERT INTO messages(conversation_id,worker_id,sender,kind,text,meta,dedupe_key,created_at,updated_at)
    VALUES (?,?,'system','worker','result','{"event":"report","directChatSummary":"hidden"}','report',1,1)`, f.project.conversationId, id);
  const report = query(id, { scope: "work", worker: id, message: reportId });
  expect(report.records).toMatchObject([{ text: "result", worker: id, message: reportId }]);
  expect(JSON.stringify(report)).not.toContain("hidden");
  expect(query(id, { scope: "work", keywords: ["result"] }).records).toEqual(report.records);
  expect(query(id, { scope: "work", worker: id }).records).toMatchObject([{ task: job.task }]);
});

it("keeps empty scan pages resumable beyond the old search horizon and ignores new arrivals", () => {
  const id = start();
  const old = message("unique");
  f.db.run(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<30001)
    INSERT INTO messages(conversation_id,session_id,sender,kind,text,status,dedupe_key,created_at,updated_at)
    SELECT ?,?,'user','text','x','replied','history-'||n,1,1 FROM seq`, f.project.conversationId, f.pm.sessionId);
  const search = (cursor?: string) => query(id, { scope: "chat", keywords: ["unique"], cursor });
  let page = search();
  expect(page.records).toEqual([]);
  expect(page.cursor).toBeTruthy();
  message("unique");
  while (page.cursor) page = search(page.cursor);
  expect(page.records).toMatchObject([{ id: old }]);
  f.db.run("UPDATE messages SET meta=? WHERE id=?", JSON.stringify({ rewound: true }), old);
  expect(() => query(id, { scope: "chat", at: old })).toThrow(/不可查/);
});

it("rejects stale sessions and missing project boundaries", () => {
  const id = start();
  const session = f.sessionOf(id);
  expect(query(id).records).toEqual([]);
  f.db.run(`INSERT INTO agent_sessions(role,conversation_id,worker_id,vendor,vendor_session_id,cwd,add_dirs,generation,status,created_at,updated_at)
    SELECT role,conversation_id,worker_id,vendor,'next',cwd,add_dirs,generation+1,'idle',created_at,updated_at FROM agent_sessions WHERE id=?`, session);
  expect(() => f.ledger.hubCall(session, "history", { scope: "chat"})).toThrow(/权限/);
  f.db.run("UPDATE messages SET meta='{}' WHERE json_extract(meta,'$.event')='project.created'");
  expect(() => query(id)).toThrow(/起点/);
});

it.each(["stopped", "failed"])("requires evidence of delivery for a %s input", status => {
  const id = start();
  const at = message("input", {}, "user", status);
  const turn = f.db.run(`INSERT INTO turns(session_id,conversation_id,cause,status,outcome,started_at,ended_at,duration_ms,updated_at)
    VALUES (?,?,'input','ended',?,1,2,1,2)`, f.pm.sessionId, f.project.conversationId, status === "failed" ? "failed" : "interrupted");
  f.db.run("INSERT INTO turn_inputs(turn_id,message_id,role,outcome) VALUES (?,?,'opening',?)", turn.lastInsertRowid, at, status);
  expect(query(id).records).toEqual([]);
  expect(() => query(id, { scope: "chat", at })).toThrow(/不可查/);
  f.db.run("UPDATE turn_inputs SET taken_at=1 WHERE message_id=?", at);
  expect(query(id, { scope: "chat", at, outcome: true }).records).toMatchObject([{ id: at, turns: [{ inputOutcome: status }] }]);
});

it("retains interrupted and resumed inputs in turn order without exposing failure details", () => {
  const id = start();
  const at = message("same");
  const reply = message("same", {}, "agent", null);
  for (const interrupted of [true, false]) {
    const turn = f.db.run(`INSERT INTO turns(session_id,conversation_id,cause,status,outcome,stop_source,started_at,ended_at,
      duration_ms,reply_message_id,failure_reason,updated_at) VALUES (?,?,'input','ended',?,?,1,2,1,?,'hidden',2)`,
      f.pm.sessionId, f.project.conversationId, interrupted ? "interrupted" : "ok", interrupted ? "crash" : null, interrupted ? null : reply);
    f.db.run("INSERT INTO turn_inputs(turn_id,message_id,role,taken_at,outcome) VALUES (?,?,?,1,?)",
      turn.lastInsertRowid, at, interrupted ? "mid_turn" : "opening", interrupted ? "interrupted" : "replied");
  }
  const result = query(id, { scope: "chat", at, outcome: true });
  expect(result.records).toMatchObject([{ turns: [
    { role: "mid_turn", outcome: "interrupted", stopSource: "crash", reply: null },
    { role: "opening", inputOutcome: "replied", reply },
  ] }]);
  expect(JSON.stringify(result)).not.toContain("hidden");
});

it("checks ownership and the project creation marker even for exact reads", () => {
  const id = start();
  const at = message("private");
  const pm = f.ledger.createPm({ name: "other", vendor: "claude", persona: ""});
  f.db.run("UPDATE messages SET conversation_id=? WHERE id=?", pm.conversation.id, at);
  expect(() => query(id, { scope: "chat", at })).toThrow(/不可查/);
  const old = message("before project");
  f.db.run("UPDATE messages SET id=? WHERE json_extract(meta,'$.event')='project.created'", old + 1);
  expect(() => query(id, { scope: "chat", at: old })).toThrow(/不可查/);
  expect(query(id).records).toEqual([]);
  f.db.run("UPDATE workers SET pm_id=? WHERE id=?", pm.pm.id, id);
  expect(() => query(id)).toThrow(/权限/);
});

it("rejects queued grants, trigger starts and untrusted query shapes", () => {
  const head = f.hub("worker.start", { ...grant(), queue: "lane"}).data.worker.id;
  const next = f.hub("worker.start", { ...grant(["chat"], "later"), queue: "lane"}).data.worker.id;
  expect(query(head).records).toEqual([]);
  expect(() => query(next)).toThrow(/权限/);
  for (const extra of [{ pmId: 1 }, { workerId: "sensitive"}, { keywords: [" "] }, { at: 0 }, { limit: 101 }, { around: 21 }, { sender: "any"}]) {
    expect(() => query(head, { scope: "chat", ...extra } as never)).toThrow(/history/);
  }
  expect(JSON.stringify(f.db.all("SELECT * FROM hub_calls"))).not.toContain("sensitive");
  message("trigger", { event: "trigger.fire"}, "system", "processing");
  expect(() => start(grant(["chat"], "trigger"))).toThrow(/手动派工/);
});

it("retains a project decision after the original card is cleaned, with no inferred message ID", () => {
  const id = start(grant(["decisions"]));
  f.hub("ask", { text: "Which?", options: ["A", "B"] });
  const card = f.db.get<{ id: number; message: number }>("SELECT id, ask_message_id message FROM router_items WHERE kind='decision'")!;
  f.db.run("UPDATE router_items SET status='resolved', resolution_json=? WHERE id=?",
    JSON.stringify({ chosenOption: "B", note: "extra", resolvedAt: 123, clientId: "hidden" }), card.id);
  const before = query(id, { scope: "decisions", message: card.message });
  expect(before.records).toMatchObject([{ id: card.message, answer: "both", answeredAt: 123, originalMissing: false }]);
  f.db.run("DELETE FROM messages WHERE id=?", card.message);
  const after = query(id, { scope: "decisions", state: "answered" });
  expect(after.records).toMatchObject([{ id: null, item: card.id, choice: "B", note: "extra", originalMissing: true }]);
  expect(JSON.stringify(after)).not.toContain("hidden");
  expect(() => query(id, { scope: "decisions", message: card.message })).toThrow(/不可查/);
});

it("cannot splice a modified record onto a fragment or read it after revocation", () => {
  const id = start();
  const at = message("text".repeat(4000));
  const args = { scope: "chat", at, around: 0 } as const;
  const { cursor } = query(id, args);
  expect(cursor).toBeTruthy();
  expect(query(id, { ...args, cursor }).records).toHaveLength(1);
  f.db.run("UPDATE messages SET text='changed' WHERE id=?", at);
  expect(() => query(id, { ...args, cursor })).toThrow(/续页/);
  f.hub("worker.revoke-history", { workerId: id });
  expect(() => query(id, { ...args, cursor })).toThrow(/权限/);
});

it("keeps group lifecycle reminders separate from history and never transfers a grant on reopening", () => {
  const request = { ...grant(), newGroup: "Evidence" };
  const first = f.hub("worker.start", request).data.worker;
  const groupId = first.taskGroup!.id;
  const plain = f.hub("worker.start", { ...job, groupId, requestId: "plain" }).data.worker;
  const group = () => f.db.get("SELECT status,reminder_worker_id FROM task_group_status WHERE id=?", groupId);
  const queued = (id: number) => f.ledger.snapshot().conversations.find(c => c.conversation.id === f.project.conversationId)!
    .messages.filter(m => m.workerId === id && m.kind === "worker" && m.meta?.event === "ended" && m.status === "queued");
  expect(query(first.id).records).toEqual([]);
  expect(() => query(plain.id)).toThrow(/权限/);
  f.hub("worker.end", { workerId: plain.id });
  expect(queued(plain.id)).toHaveLength(0);
  expect(group()).toEqual({ status: "open", reminder_worker_id: null });
  f.hub("worker.end", { workerId: first.id });
  expect(queued(first.id)).toHaveLength(1);
  expect(group()).toEqual({ status: "open", reminder_worker_id: first.id });
  f.hub("group.set", { groupId, status: "closed", requestId: "close" });
  expect(group()).toEqual({ status: "closed", reminder_worker_id: null });
  expect(f.hub("worker.start", request).data.dispatch?.replayed).toBe(true);
  const later = { ...grant(["work"], "later"), groupId };
  expect(() => f.hub("worker.start", later)).toThrow(/已收工/);
  f.hub("group.set", { groupId, status: "open", requestId: "reopen" });
  const next = f.hub("worker.start", later).data.worker;
  expect(query(next.id, { scope: "work", worker: first.id }).records).toMatchObject([{ task: job.task }]);
  expect(() => query(next.id)).toThrow(/权限/);
  expect(() => query(first.id)).toThrow(/权限/);
  expect(next.taskGroup?.id).toBe(groupId);
  expect(group()).toEqual({ status: "open", reminder_worker_id: null });
});

it.each(["report", "turn-failed"] as const)("blocks attached %s reminders through delivery, retry and rule expiry", kind => {
  const { sessionId } = f.pm;
  const manual = start();
  const args = { ...grant(["chat", "decisions", "handovers", "work"], "queued"), queue: "lane" };
  const inspect = () => f.ledger.inspectDispatch!(sessionId, args);
  const dispatchScope = inspect();
  const rule = f.hub("trigger.add", { name: "Check", body: "Follow up", event: { kind } }).data.trigger;
  const worker = f.hub("worker.start", job).data.worker.id;
  f.begin(worker);
  if (kind === "report") {
    f.emit(worker, { type: "agent.text", uuid: "done", at: f.now(),
      text: `${REPORT_START}\n状态: 做完了\n摘要: Ready\n${REPORT_END}` });
    f.end(worker);
  } else f.end(worker, { ok: false, error: { subtype: "failed", message: "failure" } });
  const notice = f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND json_type(meta,'$.triggerReminders')='array'", worker)!.id;
  const delivery = () => f.ledger.deliveryOf(f.ledger.getMessage(notice)!).text;
  expect(delivery()).toContain("Follow up");
  const event = (type: "message.delivered" | "message.requeued" | "message.processing") =>
    f.ledger.applyDriverEvent(sessionId, { type, messageIds: [notice], at: f.now() });
  event("message.delivered");
  expect(inspect).toThrow(/手动派工/);
  expect(() => f.ledger.hubCall(sessionId, "worker.start", args, { dispatchScope })).toThrow(/手动派工/);
  event("message.requeued");
  event("message.delivered");
  event("message.processing");
  f.db.run("UPDATE triggers SET enabled=0,revision=revision+1 WHERE id=?", rule.id);
  expect(delivery()).not.toContain("Follow up");
  expect(() => f.hub("worker.start", args)).toThrow(/手动派工/);
  expect(() => start()).toThrow(/手动派工/);
  f.hub("worker.revoke-history", { workerId: manual });
  f.hub("worker.start", job);
  expect(f.db.all("SELECT worker_id FROM worker_history WHERE revoked_at IS NULL")).toEqual([]);
  f.ledger.applyDriverEvent(sessionId, { type: "turn.ended", messageIds: [notice], at: f.now(), ok: true, interrupted: false, durationMs: 1 });
  expect(f.hub("worker.start", args).data.worker.id).toBeGreaterThan(worker);
});

it("resumes empty report pages without admitting later inserts or reusing deleted message IDs", () => {
  const worker = start(grant(["work"]));
  const insert = (key: string) => f.db.run(`INSERT INTO messages
    (conversation_id,worker_id,sender,kind,text,meta,dedupe_key,created_at,updated_at)
    VALUES (?,?,'system','worker','Needle','{"event":"report"}',?,1,1)`,
    f.project.conversationId, worker, key).lastInsertRowid;
  const original = insert("original");
  f.db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
    INSERT INTO messages(conversation_id,worker_id,sender,kind,text,meta,dedupe_key,created_at,updated_at)
    SELECT ?,?,'system','worker','Other','{"event":"report"}','round-'||i,1,1 FROM n`,
    HISTORY_WORK_SCAN_ROWS, f.project.conversationId, worker);
  const removed = insert("removed");
  expect(f.db.get("SELECT max(id) id FROM messages")).toEqual({ id: removed });
  f.db.run("DELETE FROM messages WHERE id=?", removed);
  const search = (cursor?: string) => query(worker, { scope: "work", keywords: ["Needle"], cursor });
  const first = search();
  expect(first.records).toEqual([]);
  expect(first.cursor).toBeTruthy();
  const later = insert("later");
  expect(later).toBeGreaterThan(removed);
  expect(search(first.cursor).records).toMatchObject([{ message: original }]);
  expect(search().records).toMatchObject([{ message: later }]);
  const get = (message: number) => query(worker, { scope: "work", worker, message });
  expect(get(original).records).toMatchObject([{ worker, message: original, text: "Needle" }]);
  for (const id of [removed, f.messageOf(worker), Number.MAX_SAFE_INTEGER]) expect(() => get(id)).toThrow(/记录不可查/);
  const other = f.hub("worker.start", job).data.worker.id;
  expect(() => query(worker, { scope: "work", worker: other, message: original })).toThrow(/记录不可查/);
  expect(() => query(worker, { scope: "work", worker, report: 1 } as never)).toThrow(/history/);
});

it("reassembles one long report with its original verification facts after another report arrives", () => {
  const worker = start(grant(["work"]));
  const text = '字😃"\\\n'.repeat(5000);
  const reviewFact = { sha: "a".repeat(40), verification: "verified", checkedAt: 123 };
  const add = (key: string, body: string) => f.db.run(`INSERT INTO messages
    (conversation_id,worker_id,sender,kind,text,meta,dedupe_key,created_at,updated_at)
    VALUES (?,?,'system','worker',?,?,?,1,1)`, f.project.conversationId, worker, body,
    JSON.stringify({ event: "report", reviewFact, reportedVerdict: "PASS" }), key);
  const { lastInsertRowid: message } = add("first", text);
  let cursor: string | undefined;
  let joined = "";
  do {
    const page = query(worker, { scope: "work", worker, message, cursor });
    if (!cursor) add("second", "later");
    expect(Buffer.byteLength(JSON.stringify({ ok: true, text: "", data: page }))).toBeLessThanOrEqual(HUB_SEARCH_MAX_OUTPUT_BYTES);
    const part = page.records[0] as { offset: number; fragment: string };
    expect(part.offset).toBe(joined.length);
    joined += part.fragment;
    cursor = page.cursor;
  } while (cursor);
  expect(JSON.parse(joined)).toMatchObject({ text, message, reviewFact, reportedVerdict: "PASS", currentValidity: "unverified" });
});
