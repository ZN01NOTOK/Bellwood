import { pendingGroupReminder } from "./group-status.ts";
import { workerResult } from "./notice-currency.ts";
import { PM_DELIVERED_WORKER_REPORT_MAX_CHARS } from "../../shared/limits.ts";
import { renderTriggerReminders } from "./trigger-delivery.ts";
import { workerEventOf, workerMessageDedupeKey, type MessageId, type PmId, type SessionId } from "../../shared/domain.ts";
import type { DeliverySuffix, DriverEvent } from "../../shared/driver.ts";
import type { Ledger } from "../../shared/ledger.ts";
import { pendingAsksNote } from "../../shared/pending-asks.ts";
import { PM_AGENDA_BUSY_LINE } from "../../shared/pm-agenda.ts";
import { deliveryParts, projectDeliveredWorkerReport } from "../../shared/worker.ts";
import { workerRoleMemoryDirNote } from "../prompt.ts";
import type { Db } from "../store/index.ts";
import type { LedgerContext } from "./context.ts";
import {
  memoryAuditReminderFor,
  recordMemoryReminderDeliveredIn,
  rollbackMemoryReminderIn,
} from "./memory-audit-loop.ts";
import { pendingAsksOfPm } from "./pending-asks.ts";
import { invalidateReclaimedAgendaIn, pmAgendaFooterFor, recordAgendaDeliveredIn } from "./pm-agenda.ts";

function roleMemoryDirLineFor(
  db: Db,
  sessionId: SessionId,
  messageIds: readonly MessageId[],
  roleMemoryDirOf?: (sessionId: SessionId) => string | null,
): string | null {
  if (roleMemoryDirOf === undefined) return null;
  const hasFirstTaskMessage = db.get(
    `SELECT 1
       FROM messages m
       JOIN workers w ON w.id = m.worker_id
       JOIN worker_role_assignments wra ON wra.worker_id = w.id
      WHERE m.id IN (SELECT value FROM json_each(?))
        AND m.session_id = ?
        AND m.sender = 'pm'
        AND w.kind = 'task'
        AND m.dedupe_key = 'pm:worker:' || w.id || ':task'
      LIMIT 1`,
    JSON.stringify(messageIds),
    sessionId,
  ) !== undefined;
  if (!hasFirstTaskMessage) return null;
  const dir = roleMemoryDirOf(sessionId);
  return dir === null ? null : workerRoleMemoryDirNote(dir);
}

// A follow-up can arrive while the driver is holding the original message.
function resultSuffix(db: Db, id: MessageId, now: () => number) {
  const result = workerResult(db, id);
  if (!result?.independent) return;
  const { workerId, conversation, ended, reminders, reminderCurrent, event, dedupeKey } = result;
  // An input written mid-turn may belong to the next turn even though it predates this result.
  const anchor = Number(dedupeKey?.split(":").at(-1));
  const through = Number.isSafeInteger(anchor) && anchor > 0 && anchor < id && dedupeKey === workerMessageDedupeKey(workerId, event, anchor)
    ? anchor : id;
  const later = db.get<{ pm: number | null; input: number | null }>(
    `SELECT max(CASE WHEN sender='pm' THEN id END) pm, max(id) input FROM messages
      WHERE worker_id=? AND conversation_id=? AND id>? AND sender IN ('pm','user')`, workerId, conversation, through,
  )!;
  const lines: string[] = [];
  if (!reminderCurrent || later.input) {
    const when = later.pm && later.pm > id ? "这条写在你上次给它发话之前。"
      : later.input ? "这轮没有处理后来的消息。" : "";
    const status = ended ? "该 Worker 已收工。" : "";
    lines.push(`【系统】以上是 Worker #${workerId} 先前那轮的结果。${when}${status}上面的续发和收工提示只适用于当时。`);
  }
  const included = reminderCurrent && reminders
    ? renderTriggerReminders(db, { id, sender: "system", meta: { triggerReminders: JSON.parse(reminders) } }, now) : undefined;
  if (included?.text) lines.push(included.text.trimStart());
  return {
    ...(lines.length && { priority: { text: lines.join("\n\n"), required: true } }),
    ...(reminders && { triggerReminders: { messageId: id, runIds: included?.runIds ?? [] } }),
  };
}

function reportNumber(db: Db, workerId: number, id: MessageId) {
  if (!workerResult(db, id)?.independent) return;
  return db.get<{ n: number }>(
    `SELECT count(*) n FROM messages WHERE worker_id=? AND id<=? AND kind='worker'
       AND json_valid(meta) AND meta->>'$.event'='report' HAVING max(id)=?`, workerId, id, id,
  )?.n;
}

function noticeSuffix(db: Db, session: number, ids: readonly number[], now: () => number, labelled = ids.length > 1) {
  const lines: string[] = [];
  let required = false;
  const receipts = [];
  for (const { id, event } of db.all<{ id: number; event: string }>(
    `SELECT id, meta->>'$.event' event FROM messages WHERE id IN (SELECT value FROM json_each(?))
      AND session_id=? AND sender='system' AND kind='worker' AND json_valid(meta) ORDER BY id`, JSON.stringify(ids), session,
  )) {
    const result = event === "report" || event === "turn_failed" ? resultSuffix(db, id, now) : undefined;
    const priority = event === "ended" || event === "worktree_failed" ? pendingGroupReminder(db, id, session) : result?.priority;
    if (priority) {
      lines.push(labelled ? `【消息 #${id} 的补充】\n${priority.text}` : priority.text);
      required ||= priority.required;
    }
    if (result?.triggerReminders) receipts.push(result.triggerReminders);
  }
  const last = receipts.pop();
  return {
    ...(lines.length && { priority: { text: lines.join("\n\n"), required } }),
    ...(last && { triggerReminders: {
      ...last, ...(receipts.length && { earlier: Object.fromEntries(receipts.map(r => [r.messageId, r.runIds])) }),
    } }),
  };
}

export function createPmDelivery(
  { db, now }: Pick<LedgerContext, "db" | "now">,
  options?: { readonly roleMemoryDirOf?: (sessionId: SessionId) => string | null },
) {
  const deliverySuffix = (sessionId: SessionId, messageIds: readonly MessageId[], preamble?: string): DeliverySuffix => {
    const main = messageIds.at(-1);
    if (main === undefined) return { text: "" };
    const t = now();
    const busy = db.get(
      `SELECT 1 FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND session_id=?
        AND sender='user' AND json_valid(meta) AND meta -> '$.sentWhileBusy' = 'true' LIMIT 1`, JSON.stringify(messageIds), sessionId,
    );
    const footer = pmAgendaFooterFor(db, sessionId, t, preamble);
    const memory = memoryAuditReminderFor(db, sessionId, t);
    const roleMemoryDir = roleMemoryDirLineFor(db, sessionId, messageIds, options?.roleMemoryDirOf);
    return {
      ...noticeSuffix(db, sessionId, messageIds, now),
      text: [
        busy ? PM_AGENDA_BUSY_LINE : "",
        footer.kind === "none" ? "" : footer.text,
        memory?.text ?? "",
        roleMemoryDir ?? "",
      ].filter(Boolean).join("\n"),
      ...(footer.kind === "snapshot" || footer.kind === "delta" ? { agenda: footer } : {}),
      ...(memory !== null ? { memoryReminder: memory.owners } : {}),
    };
  };

  const deliveryOf: Ledger["deliveryOf"] = (message) => {
    const parts = deliveryParts(message);
    if (message.sender === "user" && message.workerId === null) {
      const pmId = db.get<{ pm_id: PmId | null }>("SELECT pm_id FROM conversations WHERE id = ? AND kind = 'pm'", message.conversationId)?.pm_id;
      const note = pmId == null ? null : pendingAsksNote(pendingAsksOfPm(db, pmId), now());
      if (note !== null) parts.prefixes = [...parts.prefixes, note];
    }
    if (message.sender === "system" && message.kind === "worker") {
      const event = workerEventOf(message);
      if (event?.event === "report") {
        const number = message.id && parts.text.length > PM_DELIVERED_WORKER_REPORT_MAX_CHARS
          ? reportNumber(db, event.workerId, message.id) : undefined;
        parts.text = projectDeliveredWorkerReport(parts.text, { id: event.workerId, title: event.title }, number);
      }
      if (message.meta?.triggerReminders && message.id && workerResult(db, message.id)?.independent) return parts;
    }
    parts.text += renderTriggerReminders(db, message, now)?.text ?? "";
    return parts;
  };

  function recordEventIn(sessionId: SessionId, event: DriverEvent): void {
    const t = now();
    if (event.type === "message.requeued" || event.type === "message.cancelled") {
      invalidateReclaimedAgendaIn(db, sessionId, event.messageIds);
      rollbackMemoryReminderIn(db, sessionId, event.messageIds, t);
    } else if (event.type === "message.delivered") {
      if (event.agenda !== undefined && event.messageIds.includes(event.agenda.messageId)) {
        recordAgendaDeliveredIn(db, sessionId, event.agenda.messageId, event.agenda.footer, t);
      }
      if (event.memoryReminder !== undefined && event.messageIds.includes(event.memoryReminder.messageId)) {
        recordMemoryReminderDeliveredIn(db, event.memoryReminder.messageId, event.memoryReminder.owners, t);
      }
    }
  }

  function pmNoticeExtraChars(session: number, id: MessageId) {
    const priority = noticeSuffix(db, session, [id], now, true).priority;
    return priority ? 2 + priority.text.length : 0;
  }

  return { deliveryOf, deliverySuffix, pmNoticeExtraChars, recordEventIn };
}
