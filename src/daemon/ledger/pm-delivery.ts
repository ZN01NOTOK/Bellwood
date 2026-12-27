import { pendingGroupReminder } from "./group-status.ts";
import { triggerReminderText } from "./trigger-delivery.ts";
import { workerEventOf, type MessageId, type PmId, type SessionId } from "../../shared/domain.ts";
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

export function createPmDelivery(
  { db, now }: Pick<LedgerContext, "db" | "now">,
  options?: { readonly roleMemoryDirOf?: (sessionId: SessionId) => string | null },
) {
  const deliverySuffix = (sessionId: SessionId, messageIds: readonly MessageId[], preamble?: string): DeliverySuffix => {
    const main = messageIds.at(-1);
    if (main === undefined) return { text: "" };
    const t = now();
    const { busy, worker } = db.get<{ busy: number; worker: number }>(
      `SELECT EXISTS(SELECT 1 FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND session_id=?
         AND sender='user' AND json_valid(meta) AND meta -> '$.sentWhileBusy' = 'true') busy,
       EXISTS(SELECT 1 FROM messages WHERE id=? AND sender='system' AND kind='worker'
         AND json_valid(meta) AND meta ->> '$.event' IN ('ended','worktree_failed')) worker`,
      JSON.stringify(messageIds), sessionId, main,
    )!;
    const priority = worker ? pendingGroupReminder(db, main, sessionId) : undefined;
    const footer = pmAgendaFooterFor(db, sessionId, t, preamble);
    const memory = memoryAuditReminderFor(db, sessionId, t);
    const roleMemoryDir = roleMemoryDirLineFor(db, sessionId, messageIds, options?.roleMemoryDirOf);
    return {
      ...(priority ? { priority } : {}),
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
        parts.text = projectDeliveredWorkerReport(parts.text, { id: event.workerId, title: event.title });
      }
    }
    parts.text += triggerReminderText(db, message, now);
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

  return { deliveryOf, deliverySuffix, recordEventIn };
}
