import { PM_ARCHIVE_RETENTION_MS } from "../../shared/limits.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(() => f.close());

const job = { title: "Export", task: "Check", noWorktree: true };
const start = (requestId: string, groupId?: number) =>
  f.hub("worker.start", { ...job, requestId, ...(groupId ? { groupId } : { newGroup: "Export" }) }).data.worker;
const end = (workerId: number) => f.hub("worker.end", { workerId });
const idle = () => f.ledger.taskGroupPage(f.pm.pm.id, { window: "idle" }).items;
const change = (groupId: number, status: "open" | "closed", requestId: string) =>
  f.hub("group.set", { groupId, status, requestId });
const notices = () => f.ledger.snapshot().conversations.find(c => c.conversation.pmId === f.pm.pm.id && c.conversation.kind === "pm")!
  .messages.filter(m => m.kind === "worker" && m.status === "queued" && f.ledger.deliverySuffix!(f.pm.sessionId, [m.id]).priority !== undefined);

it("keeps empty groups until explicit closure and rejects stale starts and duplicate transitions", () => {
  const one = start("a");
  const groupId = one.taskGroup!.id;
  const two = start("b", groupId);
  end(one.id);
  expect(notices()).toHaveLength(0);
  expect(() => change(groupId, "closed", "close")).toThrow(/在岗/);
  expect(idle()).toEqual([]);
  expect(end(two.id).text).toContain("G1 has no Workers left and is still open.");
  expect(end(two.id).text).not.toContain("G1");
  expect(notices()).toHaveLength(0);
  expect(idle()).toEqual([one.taskGroup]);
  const next = start("c", groupId);
  expect(notices()).toHaveLength(0);
  expect(idle()).toEqual([]);
  f.ledger.endWorkerConversation(next.workerConversationId);
  expect(notices()).toHaveLength(1);
  expect(change(groupId, "closed", "close").data.changed).toBe(true);
  expect(idle()).toEqual([]);
  expect(notices()).toHaveLength(0);
  expect(() => start("d", groupId)).toThrow(/已收工/);
  expect(start("c", groupId).id).toBe(next.id);
  expect(f.hub("group.show", { groupId }).data.items).toHaveLength(3);
  change(groupId, "open", "resume");
  expect(change(groupId, "closed", "close").data.replayed).toBe(true);
  expect(idle()).toEqual([one.taskGroup]);
  expect(start("d", groupId).taskGroup).toEqual(one.taskGroup);
});

it("stays silent when moving the last live member, without ending it", () => {
  const a = start("a");
  const b = start("b");
  const args = { groupId: b.taskGroup!.id, add: [a.id], fromGroupId: a.taskGroup!.id };
  expect(f.hub("group.set", args).text).not.toContain("G1");
  expect(f.hub("group.set", args).text).not.toContain("--status closed");
  expect(idle()).toEqual([a.taskGroup]);
  expect(f.hub("worker.show", { workerId: a.id }).data.worker.status).toBe("open");
});

it("invalidates an idle cursor even when closing and reopening different groups leaves the total unchanged", () => {
  for (const name of ["a", "b", "c"]) end(start(name).id);
  change(1, "closed", "one");
  const page = (cursor?: string) => f.ledger.taskGroupPage(f.pm.pm.id, { window: "idle", limit: 1, cursor });
  const next = page().next!;
  expect(page(next).items).toMatchObject([{ id: 2 }]);
  change(3, "closed", "three");
  change(1, "open", "reopen");
  expect(() => page(next)).toThrow(/更新/);
  expect(page(page().next!).items).toMatchObject([{ id: 1 }]);
});

it("keeps a reported Worker on duty and sends only the PM a reminder after actual closure", () => {
  const a = start("report");
  f.begin(a.id);
  f.emit(a.id, { type: "agent.text", uuid: "reply", text: "=== 汇报 ===\n状态: 做完了\n摘要: Ready\n=== 汇报结束 ===", at: f.now() });
  f.end(a.id);
  expect(() => change(a.taskGroup!.id, "closed", "early")).toThrow(/在岗/);
  expect(notices()).toEqual([]);
  f.ledger.endWorkerConversation(a.workerConversationId);
  const queued = notices();
  expect(queued.map(m => m.meta?.event)).toEqual(["report", "ended"]);
  const notice = queued[1];
  expect(notice?.text).not.toContain("--status");
  expect(notice?.sessionId).toBe(f.pm.sessionId);
  expect(f.db.all("SELECT id FROM actions WHERE type='session.send' AND json_extract(params,'$.messageId')=?", notice!.id)).toHaveLength(1);
});

it("isolates idle cursors from a different PM's purge without losing same-size replacements", () => {
  for (const name of ["a", "b", "c"]) end(start(name).id);
  change(3, "closed", "hide");
  const page = (cursor?: string) => f.ledger.taskGroupPage(f.pm.pm.id, { window: "idle", limit: 1, cursor });
  const other = f.ledger.createPm({ name: "Other", persona: "", folder: f.root });
  const b = f.ledger.hubCall(other.sessionId, "worker.start", { ...job, newGroup: "B", requestId: "b" }).data.worker;
  f.ledger.hubCall(other.sessionId, "worker.end", { workerId: b.id });
  const first = page();
  expect(first.items).toMatchObject([{ id: 2 }]);
  expect(page(first.next!).items).toMatchObject([{ id: 1 }]);
  f.ledger.archivePm(other.pm.id);
  f.ledger.purgeExpiredArchivedPms(f.now() + PM_ARCHIVE_RETENTION_MS + 1);
  expect(f.db.get("SELECT id FROM task_groups WHERE pm_id=?", other.pm.id)).toBeUndefined();
  expect.soft(() => page(first.next!)).not.toThrow();
  change(1, "closed", "one");
  change(3, "open", "three");
  expect(() => page(first.next!)).toThrow(/更新/);
  const fresh = page();
  expect(fresh.items).toMatchObject([{ id: 3 }]);
  expect(page(fresh.next!).items).toMatchObject([{ id: 2 }]);
  f.hub("group.set", { groupId: 2, name: "New name" });
  expect(() => page(fresh.next!)).toThrow(/更新/);
  const renamed = page();
  start("more", 2);
  end(start("extra").id);
  expect(() => page(renamed.next!)).toThrow(/更新/);
});

it("publishes idle placement before the first event that retires the live row", () => {
  const worker = start("end");
  const events: string[] = [];
  f.ledger.onChange(change => {
    if (change.type === "project.updated" && change.data.taskGroupsChanged?.idleChanges?.some(g => g.id === worker.taskGroup!.id && g.status === "open")) events.push("idle");
    if (change.type === "message.created" || change.type === "worker.ended") events.push(change.type);
  });
  end(worker.id);
  expect(events).toEqual(["idle", "message.created", "worker.ended"]);
});

it("keeps idle groups out of status and delivers user closures on background batches only", () => {
  const a = start("a");
  const b = start("b", a.taskGroup!.id);
  f.ledger.endWorkerConversation(a.workerConversationId);
  expect(notices()).toHaveLength(0);
  const user = f.ledger.postUserMessage({ conversationId: f.pm.conversation.id, clientId: "user", text: "进展" });
  expect(f.ledger.deliverySuffix!(f.pm.sessionId, [user.messageId]).agenda).toBeUndefined();
  f.ledger.endWorkerConversation(b.workerConversationId);
  const c = start("c");
  f.ledger.endWorkerConversation(c.workerConversationId);
  const messageIds = notices().map(m => m.id);
  expect(messageIds).toHaveLength(2);
  const messageId = messageIds.at(-1)!;
  const batch = () => f.ledger.deliverySuffix!(f.pm.sessionId, messageIds);
  const footer = batch().agenda!;
  expect(footer.text).toBe(`用户已收工 Worker #${a.id}。`);
  expect(batch().priority?.text.match(/G\d+ has no Workers left and is still open\./gu)).toEqual([
    "G1 has no Workers left and is still open.", "G2 has no Workers left and is still open.",
  ]);
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.delivered", messageIds, at: f.now(), agenda: { messageId, footer } });
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.processing", messageIds, at: f.now() });
  expect(batch().agenda).toBeUndefined();
  expect(batch().priority).toBeUndefined();
  expect(idle()).toHaveLength(2);
  expect(f.hub("status", {}).text).not.toMatch(/G1|Export|任务组/);
});

it("recovers only the original end receipt after a group changes and a late result arrives", () => {
  const worker = start("first");
  f.begin(worker.id);
  f.emit(worker.id, { type: "agent.text", uuid: "risk", text: "=== 汇报 ===\n状态: 有问题\n摘要: Risk\n=== 汇报结束 ===", at: f.now() });
  f.end(worker.id);
  const id = f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND meta->>'event'='report'", worker.id)!.id;
  const args = { workerId: worker.id, requestId: "lost" };
  const receipt = f.hub("worker.end", args);
  expect(receipt.text).toContain("G1 has no Workers left");
  start("second", 1);
  for (const type of ["message.delivered", "message.processing"] as const) {
    f.ledger.applyDriverEvent(f.pm.sessionId, { type, messageIds: [id], at: f.now() });
  }
  const turnId = f.db.get<{ id: number }>("SELECT id FROM turns WHERE status='running' AND session_id=?", f.pm.sessionId)!.id;
  expect(f.hub("worker.end", { ...args, turnId }).text).toBe(receipt.text);
  expect(f.hub("worker.end", { ...args, requestId: "fresh", turnId }).text).not.toContain("G1");
  expect(f.hub("status", {}).text).toContain(`消息 #${id}`);
  expect(() => f.hub("worker.end", { workerId: 2, requestId: "lost" })).toThrow(/request-id/);
  expect(f.hub("worker.show", { workerId: 2 }).data.worker.status).toBe("open");
});
