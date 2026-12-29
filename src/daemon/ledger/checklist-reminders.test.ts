import { afterEach, beforeEach, expect, it } from "vitest";
import { CHECKLIST_REMINDER_EVENT, isChecklistReminder, type SessionId } from "../../shared/domain.ts";
import type { DriverEvent } from "../../shared/driver.ts";
import { CHECKLIST_REMINDER_RETENTION_MS, CHECKLIST_REMINDERS_MAX_ROWS } from "../../shared/limits.ts";
import { CHECKLIST_REMINDER_SQL } from "./checklist-reminders.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture(); });
afterEach(async () => { await f.close(); });

const emit = (event: DriverEvent, sessionId: SessionId) => f.ledger.applyDriverEvent(sessionId, event);
const tool = (name: string, id: string, sessionId: SessionId) => emit({
  type: "agent.tool", name, uuid: id, toolUseId: id, input: {}, at: f.now(),
}, sessionId);
const reminders = () => f.db.all<{ id: number }>(`SELECT id FROM messages WHERE ${CHECKLIST_REMINDER_SQL} ORDER BY id`);

function startWorker() {
  const { worker } = f.hub("worker.start", { title: "Edit", task: "Make the edit.", vendor: "claude", noWorktree: true }).data;
  const sessionId = f.sessionOf(worker.id);
  const conversationId = worker.workerConversationId;
  emit({ type: "turn.started", at: f.now() }, sessionId);
  return { sessionId, conversationId };
}

it("does not enqueue reminders for edits or repeated commands", () => {
  const { sessionId } = startWorker();
  tool("Edit", "edit", sessionId);
  tool("Bash", "one", sessionId);
  tool("Bash", "two", sessionId);
  expect(reminders()).toEqual([]);
});

it("prunes terminal reminder rows by age and count without removing ordinary messages", () => {
  const { sessionId, conversationId: id } = startWorker();
  const old = f.now() - CHECKLIST_REMINDER_RETENTION_MS - 1;
  f.db.run(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
     SELECT ?, ?, 'system', 'text', 'Reminder', ?, 'retention-' || i, 'replied',
       CASE WHEN i = ? THEN ? ELSE ? END, CASE WHEN i = ? THEN ? ELSE ? END FROM n`,
    CHECKLIST_REMINDERS_MAX_ROWS + 1, id, sessionId, JSON.stringify({ event: CHECKLIST_REMINDER_EVENT }),
    CHECKLIST_REMINDERS_MAX_ROWS + 1, old, f.now(), CHECKLIST_REMINDERS_MAX_ROWS + 1, old, f.now(),
  );
  expect(f.ledger.messagesBefore(id, Number.MAX_SAFE_INTEGER).messages.some(isChecklistReminder)).toBe(false);
  expect(f.ledger.messagesAfter(id, 0, 100).some(isChecklistReminder)).toBe(false);
  expect(f.ledger.snapshot().conversations.find(entry => entry.conversation.id === id)!.messages.some(isChecklistReminder)).toBe(false);
  const { messageId } = f.ledger.postUserMessage({ conversationId: f.pm.conversation.id, clientId: "ordinary", text: "Ordinary message" });
  expect(f.ledger.purgeGrowingTables(f.now(), 10)).toEqual({ rows: 2, more: false });
  expect(f.ledger.getMessage(messageId)?.text).toBe("Ordinary message");
  expect(f.db.get<{ count: number }>(`SELECT count(*) AS count FROM messages WHERE ${CHECKLIST_REMINDER_SQL}`)?.count).toBe(CHECKLIST_REMINDERS_MAX_ROWS - 1);
});

it("retires reminders written during a rollback even when no migrations are pending", () => {
  const { sessionId, conversationId } = startWorker();
  const messageId = f.db.run(
    `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
     VALUES (?, ?, 'system', 'text', 'Reminder', ?, 'legacy', 'queued', 1, 1)`,
    conversationId, sessionId, JSON.stringify({ event: CHECKLIST_REMINDER_EVENT }),
  ).lastInsertRowid;
  const action = f.db.run(
    `INSERT INTO actions (type, dedupe_key, params, next_attempt_at, created_at, updated_at)
     VALUES ('session.send', 'legacy', ?, 1, 1, 1)`,
    JSON.stringify({ sessionId, messageId, source: "system", rider: true }),
  );
  const recovered = f.ledger.recoverAfterRestart();
  expect(recovered.requeuedMessageIds).not.toContain(messageId);
  expect(f.ledger.getMessage(messageId)?.status).toBe("stopped");
  expect(f.db.get("SELECT status FROM actions WHERE id = ?", action.lastInsertRowid)).toMatchObject({ status: "done" });
});
