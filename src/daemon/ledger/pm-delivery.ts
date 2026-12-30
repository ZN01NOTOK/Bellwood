import { withAskReminder } from "./ask-reminder.ts";
import { pendingResult } from "./pm-results.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { hasGrantedBrief } from "./search-cursor.ts";
import { PM_PRIORITY } from "./pm-delivery-class.ts";
import type { AgendaFooter } from "../../shared/pm-agenda.ts";
import { pendingGroupReminder } from "./group-status.ts";
import { workerResult } from "./notice-currency.ts";
import { PM_AGENDA_OUTSIDE_WORKERS_MAX, PM_DELIVERED_WORKER_REPORT_MAX_CHARS } from "../../shared/limits.ts";
import { renderTriggerReminders } from "./trigger-delivery.ts";
import { workerEventOf, workerResultAnchor, type MessageId, type SessionId } from "../../shared/domain.ts";
import type { DeliverySuffix, DriverEvent } from "../../shared/driver.ts";
import type { Ledger } from "../../shared/ledger.ts";
import { deliveryParts, projectDeliveredWorkerReport } from "../../shared/worker.ts";
import { PM_RESULT_HINT, workerRoleMemoryDirNote } from "../prompt.ts";
import type { Db } from "../store/index.ts";
import type { LedgerContext } from "./context.ts";
import {
  memoryAuditReminderFor,
  recordMemoryReminderDeliveredIn,
  rollbackMemoryReminderIn,
} from "./memory-audit-loop.ts";
import { chatNote, quietChats, invalidateReclaimedAgendaIn, pmAgendaFooterFor, recordAgendaDeliveredIn } from "./pm-agenda.ts";

function withResultHint(footer: AgendaFooter, resultHint: AgendaFooter["resultHint"]): AgendaFooter {
  if (!resultHint) return footer;
  if (footer.kind === "none") return { kind: "hint", resultHint, text: PM_RESULT_HINT };
  return { ...footer, resultHint, text: [PM_RESULT_HINT, footer.text].filter(Boolean).join("\n") };
}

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
  const anchor = workerResultAnchor(workerId, event, dedupeKey, result);
  const through = anchor && anchor < id ? anchor : id;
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
  let hasCandidates = false;
  const lines: string[] = [];
  let required = false;
  const receipts = [];
  for (const { id, event, kind } of db.all<{ id: number; event: string; kind: string }>(
    `SELECT id, kind, meta->>'$.event' event FROM messages WHERE id IN (SELECT value FROM json_each(?))
      AND session_id=? AND sender='system' AND json_valid(meta) ORDER BY id`, JSON.stringify(ids), session,
  )) {
    if (kind === "worker" || event === "trigger.fire") hasCandidates = true;
    if (kind !== "worker") continue;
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
    hasCandidates,
    ...(lines.length && { priority: { text: lines.join("\n\n"), required } }),
    ...(last && { triggerReminders: {
      ...last, ...(receipts.length && { earlier: Object.fromEntries(receipts.map(r => [r.messageId, r.runIds])) }),
    } }),
  };
}

function withQuietUpdates(db: Db, session: number, id: number, footer: AgendaFooter): AgendaFooter {
  const owner = db.get<{ id: number }>(`SELECT m.conversation_id id FROM messages m JOIN agent_sessions s ON s.id=m.session_id
    WHERE m.id=? AND s.id=? AND s.role='pm' AND (${PM_PRIORITY})>0`, id, session);
  if (!owner) return footer;
  const rows = db.all<{ id: number; worker: number }>(
    `SELECT id,worker_id worker FROM messages WHERE conversation_id=? AND kind='worker' AND sender='system'
       AND meta->>'$.quiet'=1 AND meta->>'$.toldIn' IS NULL ORDER BY id LIMIT ?`, owner.id, PM_AGENDA_OUTSIDE_WORKERS_MAX);
  const chats = quietChats(db, owner.id).slice(0, PM_AGENDA_OUTSIDE_WORKERS_MAX - rows.length);
  const quiet = [...rows, ...chats].map(row => row.id);
  if (!quiet.length) return footer;
  const note = [rows.length && `用户已收工 Worker #${rows.map(row => row.worker).join("、#")}。`, chatNote(chats)].filter(Boolean).join("\n");
  return footer.kind === "snapshot" ? { ...footer, quiet, text: [footer.text, note].filter(Boolean).join("\n") }
    : { kind: "quiet", quiet, text: note };
}

const searchAuthorization = `# Task authorization

${HUB_COMMAND} search is explicitly authorized for this task as an exception to the Worker manual. Search only this project's visible history. Check the original wording and later changes, then cite message IDs in your report. Use ${HUB_COMMAND} status to confirm the grant is still active.`;

export function createPmDelivery(
  ctx: LedgerContext,
  options?: { readonly roleMemoryDirOf?: (sessionId: SessionId) => string | null },
) {
  const { db, now } = ctx;
  const deliverySuffix = (sessionId: SessionId, messageIds: readonly MessageId[], preamble?: string): DeliverySuffix => {
    const main = messageIds.at(-1);
    if (main === undefined) return { text: "" };
    const t = now();
    const { hasCandidates, ...notice } = noticeSuffix(db, sessionId, messageIds, now);
    const agenda = pmAgendaFooterFor(db, sessionId, messageIds, hasCandidates, t, preamble);
    const footer = withAskReminder(db, sessionId, messageIds, withResultHint(withQuietUpdates(db, sessionId, main, agenda), agenda.resultHint));
    const memory = memoryAuditReminderFor(db, sessionId, t);
    const roleMemoryDir = roleMemoryDirLineFor(db, sessionId, messageIds, options?.roleMemoryDirOf);
    return {
      ...notice,
      ...(hasGrantedBrief(ctx, sessionId, messageIds) && { priority: { source: "user" as const, required: true, text: searchAuthorization } }),
      text: [
        memory?.text ?? "",
        roleMemoryDir ?? "",
      ].filter(Boolean).join("\n"),
      ...(footer.kind !== "none" ? { agenda: footer } : {}),
      ...(memory !== null ? { memoryReminder: memory.owners } : {}),
    };
  };

  const deliveryOf: Ledger["deliveryOf"] = (message) => {
    const parts = deliveryParts(message);
    if (message.sender === "system" && message.kind === "worker") {
      const event = workerEventOf(message);
      if (event?.event === "report") {
        const number = message.id && parts.text.length > PM_DELIVERED_WORKER_REPORT_MAX_CHARS
          ? reportNumber(db, event.workerId, message.id) : undefined;
        parts.text = projectDeliveredWorkerReport(parts.text, { id: event.workerId, title: event.title, natural: number !== undefined && event.status === "unformatted" }, number);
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
      recordAgendaDeliveredIn(db, sessionId, event, t);
      if (event.memoryReminder !== undefined && event.messageIds.includes(event.memoryReminder.messageId)) {
        recordMemoryReminderDeliveredIn(db, event.memoryReminder.messageId, event.memoryReminder.owners, t);
      }
    }
  }

  function pmNotice(session: number, id: MessageId, measure: boolean) {
    const priority = measure ? noticeSuffix(db, session, [id], now, true).priority : undefined;
    return { pending: pendingResult(db, session, [id]) !== undefined, extra: priority ? 2 + priority.text.length : 0 };
  }

  return { deliveryOf, deliverySuffix, pmNotice, recordEventIn };
}
