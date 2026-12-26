import { recentTriggerEventRuns } from "./trigger-event-runs.ts";
import type { ConversationId, MessageId } from "../../shared/domain.ts";
import { TRIGGER_RUN_REPLY_PREVIEW_CHARS, TRIGGER_SHOW_RUNS_MAX } from "../../shared/limits.ts";
import type { TriggerId, TriggerRecord, TriggerRunState, TriggerRunSummary } from "../../shared/trigger.ts";
import type { Db } from "../store/index.ts";

interface TriggerRunRow {
  id: MessageId;
  fired_at: number;
  has_run_meta: number;
  status: string | null;
  reply_preview: string | null;
}

// Runs recorded while the rule was still a schedule keep their old key.
const RUN_EVENTS = ["trigger.fire", "schedule.run"] as const;

function runState(row: TriggerRunRow): TriggerRunState {
  if (!row.has_run_meta) return "cleaned";
  switch (row.status) {
    case "replied": return "read";
    case "failed":
    case "stopped":
    case "cancelled": return "failed";
    default: return "waiting";
  }
}

function runsOfKey(db: Db, conversationId: ConversationId, prefix: string): TriggerRunSummary[] {
  // The unary plus keeps SQLite from choosing the index for the whole conversation.
  return db.all<TriggerRunRow>(
    `WITH runs AS (
       SELECT id, session_id, status, dedupe_key, CASE WHEN json_valid(meta) THEN meta END AS run_meta
         FROM messages
        WHERE dedupe_key >= ? AND dedupe_key < ? AND +conversation_id = ? AND sender = 'system'
        ORDER BY length(dedupe_key) DESC, dedupe_key DESC LIMIT ?
     )
     SELECT r.id, CAST(substr(r.dedupe_key, ?) AS INTEGER) AS fired_at,
            json_extract(r.run_meta, '$.event') IS 'trigger.fire' AS has_run_meta, r.status,
            substr(reply.text, 1, ?) AS reply_preview
       FROM runs r LEFT JOIN messages reply ON reply.id = json_extract(r.run_meta, '$.replyId')
        AND json_type(r.run_meta, '$.replyId') IN ('integer', 'real')
        AND reply.conversation_id = ? AND reply.session_id = r.session_id AND reply.sender = 'agent' AND reply.kind = 'text'`,
    prefix, `${prefix.slice(0, -1)};`, conversationId, TRIGGER_SHOW_RUNS_MAX,
    prefix.length + 1, TRIGGER_RUN_REPLY_PREVIEW_CHARS, conversationId,
  ).map((row) => {
    const state = runState(row);
    return { messageId: row.id, firedAt: row.fired_at, state, replyPreview: state === "read" ? row.reply_preview : null };
  });
}

const newestFirst = (runs: TriggerRunSummary[]): TriggerRunSummary[] =>
  runs.sort((a, b) => b.firedAt - a.firedAt).slice(0, TRIGGER_SHOW_RUNS_MAX);

export function recentTriggerRuns(db: Db, conversationId: ConversationId, triggerId: TriggerId): TriggerRunSummary[] {
  return newestFirst(RUN_EVENTS.flatMap((event) => runsOfKey(db, conversationId, `system:${conversationId}:${event}:${triggerId}:`)));
}

/** Adds the last run when retention already removed its message, so the rule does not look as if it never fired. */
export function withCleanedLastRun(trigger: TriggerRecord, runs: readonly TriggerRunSummary[]): TriggerRunSummary[] {
  if (trigger.lastFireAt === null) return [...runs];
  const missing = trigger.lastMessageId === null
    ? trigger.lastStatus === "sent" && !runs.some((run) => run.firedAt === trigger.lastFireAt)
    : !runs.some((run) => run.messageId === trigger.lastMessageId);
  if (!missing) return [...runs];
  return newestFirst([...runs, { messageId: null, firedAt: trigger.lastFireAt, state: "cleaned", replyPreview: null }]);
}

export function eventRunSummaries(db: Db, trigger: TriggerRecord, now: number): TriggerRunSummary[] {
  return recentTriggerEventRuns(db, trigger.id, now).map(eventRun => {
    const messageId = eventRun.messageId ?? null;
    const message = messageId === null ? undefined : db.get<TriggerRunRow>(
      `SELECT m.id, m.status, 1 AS has_run_meta, substr(reply.text, 1, ?) AS reply_preview
         FROM messages m JOIN conversations c ON c.id = m.conversation_id
         LEFT JOIN messages reply ON reply.id = json_extract(CASE WHEN json_valid(m.meta) THEN m.meta END, '$.replyId')
          AND reply.conversation_id = c.id AND reply.session_id = m.session_id AND reply.sender = 'agent' AND reply.kind = 'text'
        WHERE m.id = ? AND c.pm_id = ?`,
      TRIGGER_RUN_REPLY_PREVIEW_CHARS, messageId, trigger.pmId,
    );
    const state = message ? runState(message) : eventRun.status === "failed" ? "failed" : messageId === null ? "waiting" : "cleaned";
    return { messageId, firedAt: eventRun.firedAt, state, replyPreview: state === "read" ? message?.reply_preview ?? null : null, eventRun };
  });
}
