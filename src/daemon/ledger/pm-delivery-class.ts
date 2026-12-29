import { PM_NOTICE_BATCH_CHARS, PM_NOTICE_BUSY_MS, PM_NOTICE_IDLE_MS, QUEUED_RECHECK_MS } from "../../shared/limits.ts";
import type { Db } from "../store/index.ts";

// Lifecycle inputs and legacy checklist reminders have their own admission rules.
export const PM_PRIORITY = `CASE
  WHEN m.sender='user' THEN 0
  WHEN m.sender!='system' OR NOT json_valid(m.meta) THEN NULL
  WHEN m.meta->>'$.event' IN
    ('checklist.reminder','handover.requested','session.renewed','turn.continued') THEN NULL
  WHEN m.meta->>'$.event'='pm.wakeup' AND (
    m.meta->>'$.source'='router' OR (m.meta->>'$.source'='task_graph' AND (
      m.meta->>'$.subject.kind'='graph.decision_waiting_pm' OR
      m.meta->>'$.subject.decision' IS NOT NULL OR
      m.meta->>'$.subject.by' IN ('decision','checkpoint_pass')))) THEN 0
  WHEN (m.meta->>'$.event'='trigger.fire' AND EXISTS (
    SELECT 1 FROM trigger_now WHERE trigger_id=m.meta->>'$.triggerId'
      OR trigger_id IN (SELECT value->>'$.triggerId' FROM json_each(m.meta,'$.internal.bundle'))))
    OR EXISTS (SELECT 1 FROM json_each(m.meta,'$.triggerReminders') j
      JOIN trigger_now n ON n.trigger_id=j.value->>'$.triggerId') THEN 1
  ELSE 2 END`;

export interface PmPlan {
  priority: number;
  delay: number;
  following: number[];
}

type Candidate = { id: number; priority: number; created: number };

export function pmPlan(
  db: Db, session: number, id: number, now: number, busy: boolean, isCurrent: (id: number) => boolean, collect = false,
): PmPlan | undefined {
  const current = db.get<Candidate>(
    `SELECT m.id, m.created_at created, ${PM_PRIORITY} priority FROM messages m
       JOIN agent_sessions s ON s.id=m.session_id WHERE m.id=? AND s.id=? AND s.role='pm' AND m.status='queued'`,
    id, session,
  );
  if (current?.priority == null) return;
  const { priority, created } = current;
  const plan = { priority, delay: 0, following: [] as number[] };
  if (!priority) return plan;
  let after = 0;
  for (;;) {
    const ahead = db.get<{ id: number; sender: string }>(
      `SELECT m.id, m.sender FROM messages m WHERE m.session_id=? AND m.status='queued' AND m.id>?
        AND (${PM_PRIORITY}, m.id) < (?, ?) ORDER BY m.id LIMIT 1`, session, after, priority, id,
    );
    if (!ahead) break;
    if (ahead.sender === "user" || isCurrent(ahead.id)) return { ...plan, delay: QUEUED_RECHECK_MS };
    after = ahead.id;
  }
  if (priority === 1) return plan;
  const ended = !busy && db.get(
    "SELECT 1 FROM (SELECT ended_at FROM turns WHERE session_id=? AND status='ended' ORDER BY id DESC LIMIT 1) WHERE ended_at>=?", session, created,
  );
  const remaining = created + (busy ? PM_NOTICE_BUSY_MS : PM_NOTICE_IDLE_MS) - now;
  if (!ended && remaining > 0) return { ...plan, delay: Math.min(remaining, QUEUED_RECHECK_MS) };
  if (collect) plan.following = db.all<{ id: number }>(
    `SELECT m.id FROM messages m WHERE m.session_id=? AND m.status='queued' AND m.id>? AND ${PM_PRIORITY}=2
      ORDER BY m.id LIMIT ?`, session, id, PM_NOTICE_BATCH_CHARS,
  ).map(row => row.id);
  return plan;
}
