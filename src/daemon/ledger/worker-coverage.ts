import { workerMessageDedupeKey, type WorkerMessageMeta } from "../../shared/domain.ts";
import { MAX_COMMAND_HINT_CHARS } from "../../shared/limits.ts";
import type { Db } from "../store/index.ts";
import { composerBaseOf } from "../vendors/index.ts";
import { ordinaryWorkerSql } from "./group-status.ts";

export type Attribution = number | null | "unknown";

type Worker = { id: number; worker_conversation_id: number };

export function ordinaryWorker(db: Db, id: number) {
  return !!db.get(`SELECT 1 FROM workers w WHERE w.id=? AND ${ordinaryWorkerSql}`, id);
}

const legacySilentCompact = `t.outcome='ok' AND t.first_output_id IS NULL AND i.outcome='replied' AND i.taken_at IS NOT NULL
  AND EXISTS(SELECT 1 FROM messages c WHERE c.conversation_id=t.conversation_id AND c.sender='system'
    AND c.id>i.after_message_id AND c.created_at BETWEEN t.started_at AND t.ended_at
    AND c.meta->>'$.event'='context.compacted' AND c.meta->>'$.sessionId'=t.session_id AND c.meta->>'$.trigger'='manual')`;

export function markMaintenance(db: Db, workerId: number, turn: number) {
  if (!ordinaryWorker(db, workerId)) return;
  const inputs = db.all<{ id: number; text: string; vendor: string }>(
    `SELECT m.id,substr(m.text,1,?) text,s.vendor FROM turn_inputs i JOIN messages m ON m.id=i.message_id
     JOIN agent_sessions s ON s.id=m.session_id WHERE i.turn_id=? AND i.taken_at IS NOT NULL AND i.outcome='replied'
       AND m.worker_id=? AND m.sender='pm' AND m.meta->>'$.maintenanceOnly' IS NOT 1`, MAX_COMMAND_HINT_CHARS, turn, workerId);
  for (const input of inputs) {
    if (composerBaseOf(input.vendor)?.isCompactCommand(input.text)) {
      db.run("UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.maintenanceOnly',json('true')) WHERE id=?", input.id);
    }
  }
}

export function retainLegacyMaintenance(db: Db, ids: string) {
  const rows = db.all<{ worker: number; turn: number }>(
    `SELECT DISTINCT s.worker_id worker,t.id turn FROM turns t JOIN agent_sessions s ON s.id=t.session_id
       JOIN turn_inputs i ON i.turn_id=t.id JOIN messages m ON m.id=i.message_id
      WHERE t.id IN (SELECT value FROM json_each(?)) AND s.worker_id IS NOT NULL AND m.sender='pm'
        AND m.meta->>'$.maintenanceOnly' IS NOT 1 AND ${legacySilentCompact}`, ids);
  for (const row of rows) markMaintenance(db, row.worker, row.turn);
}

export function effectiveAssignment(db: Db, worker: Worker, mode: "current" | "continuation", covered?: Attribution) {
  let before = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const input = db.get<{ id: number }>(
      `SELECT id FROM messages WHERE conversation_id=? AND worker_id=? AND id<? AND sender='pm' AND status IS NOT 'cancelled'
         AND (?='current' OR status='replied' OR (status='stopped' AND meta->>'$.supersededBySteer'=1))
         AND meta->>'$.maintenanceOnly' IS NOT 1 ORDER BY id DESC LIMIT 1`, worker.worker_conversation_id, worker.id, before, mode);
    if (!input || input.id === covered) return input?.id;
    const legacy = db.get<{ text: string; vendor: string }>(
      `SELECT substr(m.text,1,?) text,s.vendor FROM turn_inputs i JOIN turns t ON t.id=i.turn_id JOIN agent_sessions s ON s.id=t.session_id
       JOIN messages m ON m.id=i.message_id WHERE i.message_id=? AND ${legacySilentCompact}`, MAX_COMMAND_HINT_CHARS, input.id);
    if (!legacy || !composerBaseOf(legacy.vendor)?.isCompactCommand(legacy.text)) return input.id;
    before = input.id;
  }
}

// Only inputs taken before the reply can be credited to it, even if delivery happened earlier.
function assignmentOfTurn(db: Db, worker: Worker, turn: number, source: number | null, failed: boolean): Attribution | undefined {
  const input = db.get<{ id: number | null; missed: number }>(
    `SELECT max(m.id) id, max(i.taken_at IS NULL OR i.outcome IS NOT 'replied' OR
       (? IS NOT NULL AND (i.after_message_id IS NULL OR i.after_message_id>=?))) missed
     FROM turn_inputs i JOIN messages m ON m.id=i.message_id JOIN turns t ON t.id=i.turn_id
     WHERE i.turn_id=? AND t.conversation_id=? AND m.conversation_id=t.conversation_id AND m.worker_id=?
       AND m.sender='pm' AND m.status IS NOT 'cancelled'`, source, source, turn, worker.worker_conversation_id, worker.id)!;
  if (input.id === null) return undefined;
  return !failed && input.missed ? null : input.id;
}

export function assignmentForDelivery(
  db: Db, worker: Worker, turn: number | null | undefined, anchor: number | null, source: number | null, failed: boolean,
): Attribution {
  if (turn != null) {
    const assignment = assignmentOfTurn(db, worker, turn, source, failed);
    if (assignment !== undefined) return assignment;
  }
  if (failed && anchor && db.get("SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND worker_id=? AND sender='pm'",
    anchor, worker.worker_conversation_id, worker.id)) {
    return anchor;
  }
  // A forwarded continuation can answer a steered assignment, but never a queued one.
  return effectiveAssignment(db, worker, "continuation") ?? "unknown";
}

export function legacyCoverage(db: Db, line: WorkerMessageMeta, key: string | null): Attribution {
  const worker = { id: line.workerId, worker_conversation_id: line.workerConversationId };
  const source = line.sourceMessageId ?? null;
  const failed = line.event === "turn_failed";
  const anchor = failed ? Number(key?.split(":").at(-1)) : line.turnMessageId;
  if (failed && (!anchor || !Number.isSafeInteger(anchor) || workerMessageDedupeKey(line.workerId, "turn_failed", anchor) !== key)) return "unknown";
  if (!failed && !source && line.status !== "unformatted") return "unknown";
  const turn = source ? db.get<{ id: number; continued: number }>(
    `SELECT t.id,t.cause='self' OR EXISTS(
       SELECT 1 FROM turn_inputs i JOIN messages u ON u.id=i.message_id WHERE i.turn_id=t.id AND u.sender='user'
         AND u.conversation_id=t.conversation_id AND i.taken_at IS NOT NULL AND i.outcome='replied'
         AND i.after_message_id<t.reply_message_id) continued
     FROM turns t JOIN messages m ON m.id=t.reply_message_id AND m.session_id=t.session_id
     WHERE t.conversation_id=? AND t.reply_message_id=? AND t.outcome='ok' AND m.sender='agent'
       AND m.conversation_id=t.conversation_id`,
    line.workerConversationId, source) : anchor ? db.get<{ id: number }>(
    `SELECT t.id FROM turn_inputs i JOIN turns t ON t.id=i.turn_id WHERE i.message_id=? AND t.conversation_id=?
       ORDER BY t.id DESC LIMIT 1`, anchor, line.workerConversationId) : undefined;
  if (!turn) return "unknown";
  const assigned = assignmentOfTurn(db, worker, turn.id, source, failed);
  if (assigned !== undefined) return assigned;
  if (!source || !("continued" in turn) || !turn.continued) return "unknown";
  const prior = effectiveAssignment(db, worker, "continuation");
  if (!prior) return "unknown";
  return db.get(
    `SELECT 1 FROM turn_inputs i JOIN messages m ON m.id=i.message_id JOIN turns t ON t.id=i.turn_id
     WHERE i.message_id=? AND t.conversation_id=? AND t.id<? AND i.taken_at IS NOT NULL
       AND (i.outcome='replied' OR (i.outcome='stopped' AND m.meta->>'$.supersededBySteer'=1
         AND m.meta->>'$.supersededAfterId'<?))`, prior, line.workerConversationId, turn.id, source) ? prior : "unknown";
}
