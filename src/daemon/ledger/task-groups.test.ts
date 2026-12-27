import type { Change } from "../../shared/api.ts";
import { PM_ARCHIVE_RETENTION_MS, WORKER_RETENTION_MS } from "../../shared/limits.ts";
import { createSessionStore } from "../store/index.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());
const job = { title: "Export", task: "Investigate", noWorktree: true };

it("includes an ended worker by id and retries one dispatch without merging numeric labels", () => {
  const a = f.hub("worker.start", { ...job, group: "12" }).data.worker;
  f.hub("worker.end", { workerId: a.id });
  const other = f.hub("worker.start", { ...job, group: "12" }).data.worker;
  const args = { ...job, newGroup: "Export", include: [a.id], requestId: "dispatch" };
  const b = f.hub("worker.start", args).data.worker;
  expect(b.taskGroup).toEqual({ id: expect.any(Number), name: "Export" });
  expect(f.hub("worker.start", args).data.worker.id).toBe(b.id);
  expect(f.hub("worker.list", {}).data.workers).toMatchObject([
    { id: a.id, taskGroup: b.taskGroup }, { id: other.id, workerGroup: "12" }, { id: b.id, taskGroup: b.taskGroup },
  ]);
  expect(f.ledger.completedWork(f.pm.pm.id, null, 1).items[0]).toMatchObject({ workerId: a.id, taskGroup: b.taskGroup });
  expect(() => f.hub("worker.start", { ...args, task: "Other" })).toThrow(/request-id/);
});

function start(requestId: string, name = "Export") {
  const worker = f.hub("worker.start", { ...job, newGroup: name, requestId }).data.worker;
  return { workerId: worker.id, groupId: worker.taskGroup!.id };
}

function report(id: number, body: string) {
  const input = f.begin(id);
  f.emit(id, { type: "agent.text", uuid: "reply-" + input, text: body, at: f.now() });
  f.end(id);
  return f.db.get<{ id: number; text: string }>("SELECT id,text FROM messages WHERE worker_id=? AND kind='worker' AND json_extract(meta,'$.event')='report' ORDER BY id DESC LIMIT 1", id)!;
}

it("inherits only the original reply version for report summaries and original pages", () => {
  for (const legacy of [false, true]) {
    const { workerId, groupId } = start("ref-" + legacy);
    const input = f.begin(workerId);
    expect(f.ledger.getMessage(input)?.meta?.referenceVersion).toBeUndefined();
    f.emit(workerId, { type: "agent.text", uuid: "reply", text: "[[G12]]", at: f.now() });
    const id = f.db.get<{ id: number }>("SELECT id FROM messages WHERE session_id=? AND sender='agent'", f.sessionOf(workerId))!.id;
    expect(f.ledger.getMessage(id)?.meta?.referenceVersion).toBe(1);
    if (legacy) f.db.run("UPDATE messages SET meta=NULL WHERE id=?", id);
    f.end(workerId);
    const page = f.ledger.taskGroupPage(f.pm.pm.id, { groupId, workerId });
    if (page.kind !== "reports") throw Error("missing reports");
    const report = page.items[0]!;
    expect(f.ledger.getMessage(report.messageId)?.meta?.referenceVersion).toBe(legacy ? undefined : 1);
    const original = f.ledger.taskGroupPage(f.pm.pm.id, { groupId, messageId: report.messageId });
    if (original.kind !== "original") throw Error("missing original");
    expect(report.referenceVersion).toBe(legacy ? undefined : 1);
    expect(original.items[0]?.referenceVersion).toBe(report.referenceVersion);
  }
});

it("separates a reported FAIL from completion, scopes originals after a move, and preserves them across conversation purge", () => {
  const { workerId, groupId } = start("first");
  const other = start("second");
  const sha = "a".repeat(40);
  const first = report(workerId, `=== 汇报 ===\n状态: 做完了\n摘要: Missing field\n结论: FAIL\n验证提交: ${sha}\n=== 汇报结束 ===`);
  expect(f.hub("group.show", { groupId }).data).toMatchObject({ items: [{ status: "open", latestReport: {
    messageId: first.id, reportedCommit: sha, reportedVerdict: "FAIL", status: "done", source: { kind: "group", group: { id: groupId } },
  } }] });
  const events: Change[] = [];
  f.ledger.onChange(e => events.push(e));
  const before = f.db.all("SELECT * FROM workers");
  const move = { groupId: other.groupId, add: [workerId], fromGroupId: groupId };
  expect(() => f.hub("group.set", { groupId: other.groupId, add: [workerId] })).toThrow(/--from/);
  f.hub("group.set", move);
  f.hub("group.set", move);
  expect(events).toMatchObject([{ type: "project.updated", data: { taskGroupsChanged: {
    groupIds: [groupId, other.groupId], workerIds: [workerId], current: { id: other.groupId, name: "Export" },
  } } }]);
  expect(f.db.all("SELECT * FROM workers")).toEqual(before);
  expect(f.hub("group.show", { groupId }).data.items).toEqual([]);
  expect(() => f.hub("group.show", { groupId, workerId })).toThrow(/归属/);
  expect(f.hub("group.show", { groupId: other.groupId, workerId }).data).toMatchObject({ items: [{ beforeJoin: true, source: { group: { id: groupId } } }] });
  f.hub("worker.send", { workerId, text: "next" });
  const second = report(workerId, "Another version");
  f.hub("worker.end", { workerId });
  expect(() => f.hub("group.show", { groupId, messageId: second.id })).toThrow(/原汇报/);
  expect(f.hub("group.show", { groupId, history: true }).data.items).toMatchObject([
    { kind: "left", otherGroupId: other.groupId }, { kind: "report", messageId: first.id }, { kind: "joined" },
  ]);
  createSessionStore(f.db).update(f.sessionOf(workerId), { status: "ended", pid: null });
  f.db.run("UPDATE actions SET status='done' WHERE status IN ('pending','running')");
  expect(f.ledger.purgeExpiredWorkerConversations(f.now() + WORKER_RETENTION_MS).purged).toContain(workerId);
  expect(f.hub("group.show", { groupId, messageId: first.id }).data.items).toMatchObject([{ text: first.text }]);
  expect(f.hub("worker.show", { workerId, report: 1 }).text).toContain(sha);
  expect(f.hub("worker.show", { workerId, report: "latest" }).text).toContain("Another version");
  expect(f.ledger.taskGroupPage(f.pm.pm.id, { groupId: other.groupId, section: "history" }).items).toMatchObject([
    { workerId, purgedAt: expect.any(Number), latestReport: { messageId: second.id, beforeJoin: false, reportedVerdict: null } },
  ]);
});

it("keeps ungrouped distinct from unknown and never restores a retired label", () => {
  const a = f.hub("worker.start", { ...job, group: "12" }).data.worker;
  const msg = report(a.id, "legacy report");
  f.hub("worker.end", { workerId: a.id });
  const initial = f.db.all("SELECT * FROM worker_endings");
  f.advance(200);
  const args = { newGroup: "12", add: [a.id, a.id], requestId: "organize" };
  const updates: unknown[] = [];
  f.ledger.onChange(e => { if (e.type === "project.updated") updates.push(e.data.taskGroupsChanged); });
  const groupId = f.hub("group.set", args).data.group.id;
  expect(f.hub("group.set", args).data.replayed).toBe(true);
  const query = { groupId, workerId: a.id };
  expect(f.hub("group.show", query).data.items).toMatchObject([{ source: { kind: "ungrouped" }, beforeJoin: true }]);
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.taskGroupAtReport') WHERE id=?", msg.id);
  expect(f.hub("group.show", query).data.items).toMatchObject([{ source: { kind: "unknown" } }]);
  f.hub("group.set", { groupId, name: "New" });
  f.hub("group.set", { groupId, remove: [a.id] });
  expect(updates).toMatchObject([
    { workerIds: [a.id], current: { id: groupId, name: "12" } },
    { workerIds: [], current: { id: groupId, name: "New" } },
    { workerIds: [a.id], current: null },
  ]);
  expect(f.hub("group.show", { groupId, history: true }).data.items).toMatchObject([{ kind: "left" }, { kind: "renamed" }, { kind: "joined", legacyLabel: "12" }]);
  const current = f.ledger.lookupConversations({ ids: [], workerIds: [a.id] }).conversations[0]!;
  expect(current.workerGroup).toBeUndefined();
  expect(current.taskGroup).toBeUndefined();
  expect(f.db.all("SELECT * FROM worker_endings")).toEqual(initial);
  expect(f.hub("worker.start", { ...job, groupId, requestId: "resume" }).data.worker.taskGroup?.id).toBe(groupId);
});

it("rolls back changes, messages, starts and timeouts on validation and late audit failures", () => {
  const actions: string[] = [];
  const changes: string[] = [];
  f.ledger.onActionEnqueued(e => actions.push(e.type));
  f.ledger.onChange(e => changes.push(e.type));
  const a = start("seed");
  expect(actions).toContain("session.start");
  expect(changes).toContain("project.updated");
  actions.length = changes.length = 0;
  const counts = () => ["workers", "messages", "agent_sessions", "actions", "task_groups", "task_group_events", "task_group_requests", "worker_turn_timeouts"]
    .map(table => f.db.get(`SELECT count(*) n FROM ${table}`));
  const before = counts();
  expect(() => f.hub("worker.start", { ...job, newGroup: "bad", requestId: "bad", include: [a.workerId] })).toThrow(/收工/);
  f.db.exec("CREATE TEMP TRIGGER abort_audit BEFORE INSERT ON hub_calls WHEN NEW.ok=1 BEGIN SELECT RAISE(ABORT,'audit failed'); END");
  expect(() => start("failure")).toThrow(/audit failed/);
  expect(counts()).toEqual(before);
  expect([...changes, ...actions]).toEqual([]);
  f.db.exec("DROP TRIGGER abort_audit");
  start("failure");
  expect(actions.filter(t => t === "session.start")).toHaveLength(1);
});

it("blocks foreign PMs, Workers, side chats and guest turns including replay, then cleans up with the PM", () => {
  const a = start("seed");
  const side = f.ledger.startSideChat({ pmId: f.pm.pm.id, clientId: "side", title: "Side" });
  const foreign = f.ledger.createPm({ name: "Other", persona: "" });
  const query = { groupId: a.groupId };
  expect(() => f.ledger.hubCall(foreign.sessionId, "group.show", query)).toThrow(/没有/);
  for (const id of [a.workerId, side.workerId]) {
    expect(() => f.ledger.hubCall(f.sessionOf(id), "group.show", query)).toThrow();
    expect(() => f.ledger.hubCall(f.sessionOf(id), "group.set", { ...query, name: "bad" })).toThrow();
  }
  expect(() => f.hub("group.set", { ...query, add: [side.workerId] })).toThrow(/侧聊/);
  const origin = { kind: "feishu", openId: "ou_guest1", name: "guest", role: "guest", mode: "shared", guestTier: "collaborator", context: [] };
  f.db.run(`INSERT INTO messages(conversation_id,session_id,sender,kind,text,meta,dedupe_key,status,created_at,updated_at)
    VALUES(?,?,'user','text','group',?,'guest','processing',1,1)`, f.pm.conversation.id, f.pm.sessionId, JSON.stringify({ origin }));
  expect(() => start("seed")).toThrow(/访客/);
  expect(() => f.hub("group.show", query)).toThrow(/访客/);
  expect(() => f.hub("group.set", { ...query, name: "bad" })).toThrow(/访客/);
  expect(f.hub("worker.list", {}).text).not.toContain("任务组");
  f.db.run("UPDATE messages SET status='replied' WHERE dedupe_key='guest'");
  f.hub("worker.end", { workerId: a.workerId });
  f.ledger.archivePm(f.pm.pm.id);
  expect(() => f.hub("group.set", { ...query, name: "bad" })).toThrow();
  f.ledger.purgeExpiredArchivedPms(f.now() + PM_ARCHIVE_RETENTION_MS + 1);
  expect(f.db.all("SELECT * FROM task_groups")).toEqual([]);
  expect(f.db.all("SELECT * FROM task_group_events")).toEqual([]);
  expect(f.db.all("SELECT * FROM task_group_requests")).toEqual([]);
  expect(f.db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("pages 421 ended members by real end time, pins the CLI roster and invalidates changed desktop sections", () => {
  const { groupId, workerId } = start("page");
  const other = start("another");
  const seed = Array.from({ length: 421 }, (_, i) => {
    const conv = f.db.run("INSERT INTO conversations(kind,pm_id,title,created_at) VALUES('worker',?,'Item',1)", f.pm.pm.id).lastInsertRowid;
    const id = f.db.run(`INSERT INTO workers(project_id,pm_id,pm_conversation_id,worker_conversation_id,title,task,workspace,status,created_at,updated_at)
      VALUES(?,?,?,?,'Item','Task','main','ended',1,1)`, f.project.id, f.pm.pm.id, f.pm.conversation.id, conv).lastInsertRowid;
    const at = 100 + i % 7;
    f.db.run("INSERT INTO worker_endings(worker_id,pm_id,ended_at) VALUES(?,?,?)", id, f.pm.pm.id, at);
    return { id, at };
  });
  const ids = seed.map(r => r.id);
  for (let i = 0; i < ids.length; i += 50) f.hub("group.set", { groupId, add: ids.slice(i, i + 50) });
  const read = (section?: "history" | "active", cursor?: string) => {
    const page = f.ledger.taskGroupPage(f.pm.pm.id, { groupId, section, cursor });
    if (page.kind !== "members") throw Error("missing roster");
    return page;
  };
  const all = (first: ReturnType<typeof read>) => {
    const values = first.items.map(m => m.workerId);
    let cursor = first.next;
    while (cursor) {
      const page = read(first.section, cursor);
      values.push(...page.items.map(m => m.workerId));
      cursor = page.next;
    }
    return values;
  };
  const expected = seed.sort((a, b) => b.at - a.at || b.id - a.id).map(r => r.id);
  const done = read("history");
  const window = (cursor?: string, around?: string) => f.ledger.taskGroupPage(f.pm.pm.id, { window: "completed", cursor, around });
  const desktop: number[] = [];
  let cursor: string | undefined;
  do {
    const page = window(cursor);
    if (page.kind !== "completed") throw Error("missing feed");
    desktop.push(...page.items.map(item => item.kind === "worker" ? item.workerId : -1));
    cursor = page.next ?? undefined;
  } while (cursor);
  expect(desktop).toEqual(expected);
  const last = window(undefined, "worker:" + expected[410]);
  expect(last.items).toContainEqual(expect.objectContaining({ workerId: expected[410] }));
  expect(last.previous).toBeTruthy();
  const previous = window(last.previous!);
  expect(window(previous.next!).items).toEqual(last.items);
  expect(() => f.ledger.taskGroupPage(f.pm.pm.id, { window: "workers", search: "Item", cursor: previous.next! })).toThrow();
  expect(all(done)).toEqual(expected);
  const initial = read();
  expect(() => read(undefined, done.next!)).toThrow(/游标/);
  expect(() => read(undefined, initial.next + "x")).toThrow(/游标/);
  f.hub("group.set", { groupId, name: "Renamed" });
  expect(all(done)).toEqual(expected);
  f.hub("group.set", { groupId: other.groupId, add: [ids[0]!], fromGroupId: groupId });
  expect(() => read("history", done.next!)).toThrow(/过期/);
  const moved = read("history");
  f.hub("worker.end", { workerId });
  expect(() => read("history", moved.next!)).toThrow(/过期/);
  expect(all(initial)).toEqual([...ids.toReversed(), workerId]);
  expect(all(read("history"))).toEqual([workerId, ...expected.filter(id => id !== ids[0])]);
  expect(all(read())).toEqual([...ids.slice(1).toReversed(), workerId]);
});

it("does not lose sparse alias hits or duplicate groups across rename and same-time event pages", () => {
  const { groupId } = start("first", "Original");
  for (let i = 0; i < 215; i++) f.hub("group.set", { groupId, name: "Name" + i });
  const { groupId: second } = start("second", "Original");
  const first = f.hub("group.show", { name: "Original", limit: 1 }).data;
  expect(first.items).toMatchObject([{ id: second }]);
  expect(() => f.hub("group.show", { name: "other", cursor: first.next! })).toThrow(/游标/);
  const empty = f.hub("group.show", { name: "Original", cursor: first.next! }).data;
  expect(empty.items).toEqual([]);
  expect(empty.next).toBeTruthy();
  f.hub("group.set", { groupId, name: "Original" });
  expect(f.hub("group.show", { name: "Original", cursor: empty.next! }).data).toMatchObject({
    items: [{ id: groupId, name: "Name214", matchedName: "Original" }], next: null,
  });
  const history = f.hub("group.show", { groupId, history: true, limit: 1 }).data;
  f.hub("group.set", { groupId, name: "Later" });
  expect(f.hub("group.show", { groupId, history: true, cursor: history.next! }).data.items[0]).toMatchObject({ name: "Name214" });
});

it("refuses an outdated source and every graph participant even after graph cleanup", () => {
  const a = start("one");
  const b = start("two");
  const c = start("three");
  const move = { add: [a.workerId], fromGroupId: a.groupId };
  f.hub("group.set", { ...move, groupId: b.groupId });
  expect(() => f.hub("group.set", { ...move, groupId: c.groupId })).toThrow(/原组/);
  const first = f.hub("worker.start", job).data.worker.id;
  const second = f.hub("worker.start", job).data.worker.id;
  f.db.run("INSERT INTO task_graphs(id,pm_id,project_id,conversation_id,title,goal,status,created_at,updated_at) VALUES(1,?,?,?,'g','goal','active',1,1)",
    f.pm.pm.id, f.project.id, f.pm.conversation.id);
  f.db.run(`INSERT INTO task_graph_steps(id,graph_id,node_key,title,brief,status,created_at,updated_at,active_worker_id)
    VALUES(1,1,'s','Step','Brief','pending',1,1,?)`, first);
  f.db.run("UPDATE task_graph_steps SET active_worker_id=NULL,worker_ids_json=? WHERE id=1", JSON.stringify([second]));
  f.db.run("DELETE FROM task_graph_steps WHERE id=1");
  for (const workerId of [first, second]) {
    expect(() => f.hub("group.set", { groupId: a.groupId, add: [workerId] })).toThrow(/任务图/);
  }
  expect(() => f.hub("worker.start", { ...job, node: "s", groupId: a.groupId, requestId: "node" })).toThrow(/--node/);
});

it("keeps a pinned roster from disclosing a moved worker's subsequent report", () => {
  const { groupId, workerId } = start("old");
  const other = start("new");
  const first = report(workerId, "original");
  f.hub("worker.start", { ...job, groupId, requestId: "add" });
  const page = f.hub("group.show", { groupId, limit: 1 }).data;
  f.hub("group.set", { groupId: other.groupId, add: [workerId], fromGroupId: groupId });
  f.hub("worker.send", { workerId, text: "new" });
  const later = report(workerId, "new group");
  expect(f.hub("group.show", { groupId: other.groupId, workerId }).data.items[0]).toMatchObject({ messageId: later.id });
  expect(f.hub("group.show", { groupId, cursor: page.next! }).data.items[0]).toMatchObject({ workerId, latestReport: { messageId: first.id } });
});

it("pages original Unicode text by message ID and loses access to a pre-join report on removal", () => {
  const a = f.hub("worker.start", job).data.worker;
  const original = report(a.id, "🪵".repeat(8500));
  const { groupId } = start("next");
  f.hub("group.set", { groupId, add: [a.id] });
  const query = { groupId, messageId: original.id };
  let cursor: string | undefined;
  const chunks: string[] = [];
  do {
    const page = f.hub("group.show", { ...query, cursor }).data;
    if (page.kind !== "original") throw Error("missing original");
    chunks.push(page.items[0]!.text);
    cursor = page.next ?? undefined;
  } while (cursor);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.join("")).toEqual(original.text);
  f.hub("group.set", { groupId, remove: [a.id] });
  expect(() => f.hub("group.show", query)).toThrow(/原汇报/);
});

it("rejects the full batch if its last worker belongs to another PM", () => {
  const other = f.ledger.createPm({ name: "Other", persona: "" });
  const { groupId } = start("here");
  const valid = f.hub("worker.start", { ...job, group: "12" }).data.worker;
  const foreign = f.ledger.startSideChat({ pmId: other.pm.id, clientId: "another", title: "Private" });
  expect(() => f.hub("group.set", { groupId, add: [valid.id, foreign.workerId] })).toThrow(/找不到/);
  expect(f.hub("worker.show", { workerId: valid.id }).data.worker.workerGroup).toBe("12");
  expect(f.hub("group.show", { groupId }).data.items).toHaveLength(1);
});

it("anchors desktop name, alias and Worker searches without widening a group or PM", () => {
  const pmId = f.pm.pm.id;
  const one = start("one", "Éxport");
  const two = start("two", "Éxport");
  const legacy = f.hub("worker.start", { ...job, group: "12" }).data.worker;
  const first = f.ledger.taskGroupPage(pmId, { window: "groups", search: "éxport", limit: 1 });
  expect(first.items).toMatchObject([{ id: two.groupId }]);
  expect(first.total).toBe(2);
  expect(first.next).toBeTruthy();
  f.hub("group.set", { groupId: one.groupId, name: "CSV" });
  expect(() => f.ledger.taskGroupPage(pmId, { window: "groups", search: "éxport", cursor: first.next! })).toThrow(/更新/);
  expect(f.ledger.taskGroupPage(pmId, { window: "groups", search: "Éxport" }).items).toMatchObject([
    { id: one.groupId, matchedName: "Éxport" }, { id: two.groupId },
  ]);
  expect(f.ledger.taskGroupPage(pmId, { window: "groups", search: "g" + one.groupId }).items).toMatchObject([{ id: one.groupId }]);
  expect(f.ledger.taskGroupPage(pmId, { window: "workers", search: "12" }).items).toMatchObject([{ workerId: legacy.id, workerGroup: "12" }]);
  expect(f.ledger.taskGroupPage(pmId, { window: "workers", search: "#" + one.workerId }).items).toMatchObject([{ workerId: one.workerId }]);
  const other = f.ledger.createPm({ name: "Invisible", persona: "" }).pm.id;
  expect(f.ledger.taskGroupPage(other, { window: "workers", search: "#" + one.workerId }).items).toEqual([]);
  for (const window of ["members", "activity", "reports"] as const) {
    const query = { window, groupId: one.groupId, section: window === "members" ? "active" as const : undefined,
      workerId: window === "reports" ? one.workerId : undefined };
    expect(() => f.ledger.taskGroupPage(other, query)).toThrow(/项目/);
    expect(f.ledger.taskGroupPage(pmId, query)).toMatchObject({ group: { id: one.groupId } });
  }
});

it("reads forwarded replies from the original message and never stamps replayed history", () => {
  const { conversation, sessionId } = f.pm;
  const text = "[[G12]]";
  const { messageId } = f.ledger.postUserMessage({ conversationId: conversation.id, text, clientId: "forward" });
  const messageIds = [messageId], at = f.now();
  f.ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds, at });
  f.ledger.applyDriverEvent(sessionId, { type: "message.processing", messageIds, at });
  const event = { type: "agent.text" as const, uuid: "first", text, at };
  f.ledger.applyDriverEvent(sessionId, event);
  f.ledger.applyDriverEvent(sessionId, { type: "turn.ended", messageIds, at, ok: true, interrupted: false, durationMs: 1 });
  const { request, reply } = f.ledger.turnReplyOf(messageId)!;
  expect(request.meta?.referenceVersion).toBeUndefined();
  expect(reply?.meta?.referenceVersion).toBe(1);
  f.db.run("UPDATE messages SET meta=NULL WHERE id=?", reply!.id);
  f.ledger.applyDriverEvent(sessionId, event);
  expect(f.ledger.turnReplyOf(messageId)?.reply?.meta).toBeNull();
});

it("enables only project-backed side chat replies", () => {
  const other = f.ledger.createPm({ name: "No project", vendor: "claude", persona: "" });
  for (const pmId of [f.pm.pm.id, other.pm.id]) {
    const { workerId, conversationId } = f.ledger.startSideChat({ pmId, clientId: "chat-" + pmId });
    f.emit(workerId, { type: "agent.text", uuid: "side", text: "[[G12]]", at: f.now() });
    const id = f.db.get<{ id: number }>("SELECT id FROM messages WHERE conversation_id=? AND sender='agent'", conversationId)!.id;
    expect(f.ledger.getMessage(id)?.meta?.referenceVersion).toBe(pmId === other.pm.id ? undefined : 1);
  }
});
