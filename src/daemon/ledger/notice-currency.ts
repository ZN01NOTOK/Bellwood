import { graphWorkerSql, pendingGroupReminder } from "./group-status.ts";
import { userStoppedSql } from "./trigger-history-read.ts";
import type { MessageId, WorkerId } from "../../shared/domain.ts";
import type { InternalFire } from "../../shared/trigger-delivery.ts";
import type { TriggerEventKey } from "../../shared/trigger-event.ts";
import { isPmNoticeSubject } from "../../shared/pm-notice.ts";
import type { Db } from "../store/index.ts";
import { isPmNoticeCurrent } from "./pm-notices.ts";
import { graphReadySince } from "./pm-agenda.ts";
import { reviewMovedOn, reviewReplaced } from "./review-currency.ts";
import { latestDeliveryNoteId } from "./task-graphs/delivery.ts";
import { parseJsonOr } from "./task-graphs/rows.ts";
import { isTriggerFireCurrent } from "./trigger-store.ts";

interface NoticeRow {
  session_id: number | null;
  internal: string | null;
  status: string | null;
  conversation_id: number;
  worker_id: number | null;
  event: string | null;
  graph_id: number | null;
  trigger_id: number | null;
  deadline_at: number | null;
  created_at: number;
  source: string | null;
  ref: string | null;
  subject_json: string | null;
}

const newerWorkerSource = `EXISTS (SELECT 1 FROM messages n WHERE n.worker_id=w.id AND n.id>m.id
  AND (n.sender IN ('pm','user') OR (n.sender='system' AND n.meta->>'$.event' IN ('report','turn_failed'))))`;

export function workerResult(db: Db, messageId: MessageId) {
  return db.get<{
    independent: number; workerId: number; conversation: number; ended: number; reminders: string | null;
    reminderCurrent: number; event: "report" | "turn_failed"; dedupeKey: string | null; resultTurn: number | null; turnMessageId: number | null;
  }>(
    `SELECT w.id workerId, w.worker_conversation_id conversation, w.status='ended' ended, m.meta->'$.triggerReminders' reminders,
       w.status='open' AND NOT ${newerWorkerSource} reminderCurrent,
       m.meta->>'$.event' event, m.dedupe_key dedupeKey,
       m.meta->>'$.resultTurn' resultTurn, m.meta->>'$.turnMessageId' turnMessageId,
       w.review_json IS NULL AND NOT ${graphWorkerSql("w")} AND m.meta->'$.reviewFact' IS NULL
       AND (m.meta->>'$.event'='report' OR (${userStoppedSql})=0) independent
     FROM messages m JOIN workers w ON w.id=m.worker_id AND w.pm_conversation_id=m.conversation_id
     JOIN agent_sessions s ON s.id=m.session_id AND s.conversation_id=m.conversation_id AND s.pm_id=w.pm_id
     WHERE m.id=? AND m.sender='system' AND m.kind='worker' AND w.kind='task' AND s.role='pm'
       AND m.meta->>'$.event' IN ('report','turn_failed')
       AND m.meta->'$.workerId'=CAST(w.id AS TEXT) AND m.meta->'$.workerConversationId'=CAST(w.worker_conversation_id AS TEXT)
       AND NOT EXISTS(SELECT 1 FROM pm_archives WHERE pm_id=w.pm_id)`, messageId,
  );
}

export function isSystemMessageCurrent(
  db: Db, messageId: MessageId, now: number,
  isInFlight: (id: WorkerId) => boolean, isBackgroundReminderCurrent: (id: MessageId) => boolean,
): boolean {
  const notice = db.get<NoticeRow>(
    `SELECT session_id, conversation_id, worker_id, created_at, status, meta -> '$.internal' AS internal, json_extract(meta, '$.event') AS event,
            json_extract(meta, '$.graphId') AS graph_id, json_extract(meta, '$.triggerId') AS trigger_id, json_extract(meta, '$.deadlineAt') AS deadline_at,
            json_extract(meta, '$.source') AS source, json_extract(meta, '$.ref') AS ref,
            meta -> '$.subject' AS subject_json
       FROM messages WHERE id = ? AND sender = 'system'`,
    messageId,
  );
  if (notice === undefined) return true;
  const subject = subjectOfNotice(db, notice);
  if (subject !== null) {
    return (subject.kind !== "graph.ready_to_finish" ||
      (latestDeliveryNoteId(db, notice.conversation_id, subject.graphId) ?? messageId) <= messageId) &&
      isPmNoticeCurrent(db, subject, notice.conversation_id);
  }
  if (notice.event === "trigger.fire") {
    if (notice.trigger_id === null) return false;
    if (notice.internal === null) return isTriggerFireCurrent(db, notice.trigger_id) ||
      !!db.get("SELECT 1 FROM messages WHERE id=? AND meta->>'$.once'=1 AND NOT EXISTS(SELECT 1 FROM triggers WHERE id=?)", messageId, notice.trigger_id);
    if (notice.status !== "queued") return notice.status === "delivered" || notice.status === "processing";
    const fire = parseJsonOr<InternalFire | null>(notice.internal, null);
    return fire?.triggerId === notice.trigger_id && (fire.bundle ?? [fire]).every(item => currentTriggerVersion(db, item, now))
      && currentTriggerSource(db, fire, notice.conversation_id);
  }
  if (notice.event === "task_graph.ready_to_finish") return false;
  if (notice.event === "pm.wakeup" && notice.source === "app_approval") {
    return db.get(`SELECT 1 FROM worker_app_approvals a JOIN workers w ON w.id = a.worker_id
      WHERE a.id = ? AND a.status = 'allowed' AND w.status = 'open' AND w.worker_conversation_id = ?`, notice.ref, notice.conversation_id) !== undefined;
  }
  if (notice.event === "pm.wakeup" && notice.source === "worker_queue") {
    return db.get(`SELECT 1 FROM worker_queue_entries q JOIN workers w ON w.id = q.worker_id
      WHERE q.worker_id = ? AND w.status = 'open' AND w.pm_conversation_id = ?`,
    Number(notice.ref), notice.conversation_id) !== undefined;
  }
  if (notice.event === "pm.wakeup" && notice.source === "worker_review") return !reviewMovedOn(db, Number(notice.ref), messageId);
  if (notice.event === "pm.wakeup" && notice.source === "task_graph" && notice.subject_json !== null) return false;
  if (notice.event === "worker.max_time_exceeded") {
    return notice.worker_id !== null && isTimeoutCurrent(db, notice, now) && isInFlight(notice.worker_id);
  }
  if (notice.event === "worker.background_wait") return isBackgroundReminderCurrent(messageId);
  if (notice.event === "report" || notice.event === "turn_failed") {
    const result = workerResult(db, messageId);
    if (!result) return false;
    if (result.independent) return true;
  }
  if (notice.worker_id === null || isWorkerNoticeCurrent(db, messageId)) return true;
  return notice.event === "ended" && notice.session_id !== null && pendingGroupReminder(db, messageId, notice.session_id)?.required === true;
}

function subjectOfNotice(db: Db, notice: NoticeRow) {
  if (notice.event === "pm.wakeup" && notice.source === "task_graph" && notice.subject_json !== null) {
    const subject = parseJsonOr<unknown>(notice.subject_json, null);
    return isPmNoticeSubject(subject) ? subject : null;
  }
  if (notice.event !== "task_graph.ready_to_finish" || notice.graph_id === null) return null;
  const graphId = notice.graph_id;
  const graph = db.get<{ pm_id: number }>("SELECT pm_id FROM task_graphs WHERE id = ? AND conversation_id = ?", graphId, notice.conversation_id);
  if (graph === undefined) return null;
  const since = graphReadySince(db, graph.pm_id, graphId);
  if (since === null) return null;
  return { kind: "graph.ready_to_finish" as const, graphId, since };
}

function isTimeoutCurrent(db: Db, notice: NoticeRow, now: number): boolean {
  const timer = db.get<{ deadline_at: number; notified: number }>(
    `SELECT t.deadline_at, t.notified
       FROM worker_turn_timeouts t JOIN workers w ON w.id = t.worker_id
      WHERE t.worker_id = ? AND w.status = 'open' AND w.pm_conversation_id = ?`,
    notice.worker_id, notice.conversation_id,
  );
  return timer !== undefined && timer.notified === 1 && timer.deadline_at <= now &&
    (notice.deadline_at === null ? timer.deadline_at <= notice.created_at : timer.deadline_at === notice.deadline_at);
}

function isWorkerNoticeCurrent(db: Db, messageId: MessageId): boolean {
  const notice = db.get<{ worker_id: number; status: string; event: string | null; completed: number; review: string | null }>(
    `SELECT w.id AS worker_id, w.status, json_extract(m.meta, '$.event') AS event, coalesce(json_extract(m.meta, '$.completedStep'), 0) AS completed,
       json_extract(m.meta,'$.reviewFact.verification') review
       FROM messages m JOIN workers w ON w.id = m.worker_id AND w.pm_conversation_id = m.conversation_id
      WHERE m.id = ? AND m.sender = 'system'`, messageId,
  );
  if (notice === undefined || notice.event === "side_chat_returned") return true;
  if (notice.event === "report" && notice.review) {
    if (notice.review === "verified") return !reviewReplaced(db, messageId);
    return !db.get("SELECT 1 FROM worker_review_results WHERE worker_id=? AND pm_message_id>? LIMIT 1", notice.worker_id, messageId);
  }
  const didNotStart = notice.event === "worktree_failed" ||
    (notice.event === "ended" && db.get(
      "SELECT 1 FROM worker_sandbox_approvals WHERE worker_id = ? AND status = 'rejected'", notice.worker_id,
    ) !== undefined);
  if (notice.status === "ended" && notice.completed !== 1 && !didNotStart) return false;
  // A completed report is still useful while this Worker owns the finished result.
  const step = db.get<{ status: string; waiting_for: string | null; graph_status: string; latest: number | null }>(
    `SELECT s.status, s.waiting_for, g.status AS graph_status, json_extract(s.worker_ids_json, '$[#-1]') AS latest
       FROM task_graph_steps s JOIN task_graphs g ON g.id = s.graph_id
       JOIN workers w ON w.pm_id = g.pm_id
      WHERE w.id = ? AND EXISTS (SELECT 1 FROM json_each(s.worker_ids_json) WHERE value = w.id)
      ORDER BY s.id DESC LIMIT 1`, notice.worker_id,
  );
  if (step === undefined) return notice.status !== "ended" || didNotStart;
  if (step.latest !== notice.worker_id) return false;
  if (didNotStart) return step.graph_status === "active" && step.status === "waiting" && step.waiting_for === "pm";
  return notice.completed !== 1 || (step.graph_status === "active" && step.status === "done");
}

export function currentTriggerVersion(db: Db, version: TriggerEventKey, now: number): boolean {
  return db.get(
    `SELECT 1 FROM triggers WHERE id=? AND revision=? AND pm_id=? AND enabled=1 AND status='active'
      AND (expires_at IS NULL OR expires_at>?)`,
    version.triggerId, version.revision, version.pmId, now,
  ) !== undefined;
}

export function currentTriggerSource(db: Db, source: TriggerEventKey, conversationId: number, creating = false): boolean {
  if (!source.sourceMessageId || !source.workerId || !["report", "review-result", "turn-failed"].includes(source.kind)) return false;
  const row = db.get<{ review: string | null }>(
    `SELECT m.meta->>'$.reviewFact.verification' AS review
       FROM messages m JOIN workers w ON w.id=m.worker_id AND w.pm_conversation_id=m.conversation_id
      WHERE m.id=? AND m.conversation_id=? AND w.pm_id=? AND w.id=? AND w.kind='task'
        AND m.sender='system' AND m.kind='worker' AND m.meta->>'$.event'=?
        AND (m.status IS NULL OR m.status NOT IN ('stopped','cancelled'))
        AND NOT ${newerWorkerSource}`,
    source.sourceMessageId, conversationId, source.pmId, source.workerId, source.kind === "turn-failed" ? "turn_failed" : "report",
  );
  return !!row && (row.review === null || row.review === "verified") && (creating || isWorkerNoticeCurrent(db, source.sourceMessageId));
}
