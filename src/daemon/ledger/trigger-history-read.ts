import type { WorkerLineStatus } from "../../shared/domain.ts";
import { TASK_GROUP_SCAN_ROWS } from "../../shared/limits.ts";
import type { Db } from "../store/index.ts";

export interface HistoryRow {
  at: number;
  briefAt?: number | null;
  briefGroupId?: number | null;
  explicitGroupStart?: number | null;
  waiting?: number;
  eventId: number | null;
  action: string | null;
  dispatch: number | null;
  groupId: number | null;
  groupKnown: number;
  workerId: number | null;
  roleId: number | null;
  role: string | null;
  messageId: number | null;
  event: string | null;
  status: WorkerLineStatus | null;
  verification: string | null;
  checkedAt: number | null;
  stopped: number;
  silent?: number;
  firstId: number;
  evidenceEnd?: number | null;
  id: number;
}

export interface HistoryWindow {
  rows: HistoryRow[];
  truncated: boolean;
}

const role = `w.id workerId,r.id roleId,r.name role`;
const roles = `LEFT JOIN worker_role_assignments a ON a.worker_id=w.id
  LEFT JOIN worker_roles r ON r.id=a.role_id AND r.project_id=w.project_id`;

// An edit can join an existing Worker, but only a grouped dispatch records both ids in one receipt.
const original = `e.kind='joined' AND e.message_id IS NULL AND e.other_group_id IS NULL
  AND e.id=(SELECT id FROM task_group_events WHERE worker_id=w.id ORDER BY id LIMIT 1)
  AND e.group_id=(SELECT group_id FROM task_group_requests INDEXED BY task_group_requests_worker
    WHERE worker_id=w.id AND pm_id=w.pm_id ORDER BY rowid LIMIT 1)`;
const dispatch = `CASE WHEN ${original} THEN e.id END dispatch`;
const brief = `LEFT JOIN messages b ON b.dedupe_key='pm:worker:'||w.id||':task' AND b.sender='pm'
  AND b.worker_id=w.id AND b.conversation_id=w.worker_conversation_id
  LEFT JOIN worker_queue_entries q ON q.worker_id=w.id`;
const explicit = `json_extract(CASE WHEN json_valid(b.meta) THEN b.meta ELSE q.pending_start END,'$.explicitGroupStart') explicitGroupStart`;

// An unbroken original membership proves the group even for notices without a report receipt.
const failureGroup = `CASE WHEN json_type(m.meta,'$.triggerGroupId') IS NOT NULL THEN (
  SELECT id FROM task_groups WHERE id=json_extract(m.meta,'$.triggerGroupId') AND pm_id=w.pm_id
) WHEN json_extract(m.meta,'$.event')='turn_failed' THEN (
  SELECT e.group_id FROM task_group_events e JOIN task_groups tg ON tg.id=e.group_id AND tg.pm_id=w.pm_id
  WHERE e.worker_id=w.id AND e.left_id IS NULL AND ${original}
) ELSE g.id END`;

const report = `m.id messageId,json_extract(m.meta,'$.status') status,
  coalesce(json_extract(m.meta,'$.reviewFact.verification'),CASE
    WHEN json_extract(m.meta,'$.triggerKind')='report' THEN NULL
    WHEN json_extract(m.meta,'$.triggerKind')='review-result' THEN 'graph-result'
    WHEN json_type(m.meta,'$.triggerKind')='null' THEN 'excluded'
    WHEN w.review_json IS NOT NULL THEN 'unconfirmed'
    WHEN json_extract(m.meta,'$.event')='report' THEN 'report-unconfirmed' END) verification`;
const message = `${report},m.session_id IS NULL silent,json_extract(m.meta,'$.event') event,json_extract(m.meta,'$.reviewFact.checkedAt') checkedAt`;

// Vendor errors can have the same wording as a user stop. Only a unique turn proves the source.
export const userStoppedSql = `CASE WHEN json_extract(m.meta,'$.triggerKind')='turn-failed' THEN 0
  WHEN json_type(m.meta,'$.triggerKind')='null' THEN 1
  WHEN json_extract(m.meta,'$.event')='turn_failed' THEN (
  SELECT CASE WHEN count(*)=1 THEN coalesce(max(userStop),-1) ELSE -1 END FROM (
    SELECT CASE WHEN t.conversation_id=w.worker_conversation_id AND t.outcome IN ('failed','interrupted','empty_recovery')
      THEN t.stop_source IS 'user' OR i.stop_source IS 'user' END userStop
    FROM turn_inputs i JOIN turns t ON t.id=i.turn_id
    WHERE i.message_id=CAST(substr(m.dedupe_key,length('worker:'||w.id||':turn_failed:')+1) AS INTEGER)
      AND m.dedupe_key='worker:'||w.id||':turn_failed:'||i.message_id
    LIMIT 2
  )
) ELSE 0 END`;

function windowOf(rows: HistoryRow[]): HistoryWindow {
  rows.reverse();
  const first = rows[0];
  return { rows, truncated: !!first && first.id !== first.firstId };
}

export function groupWindow(db: Db, pmId: number, groupId: number, through: number, starts = false) {
  return windowOf(db.all<HistoryRow>(`SELECT e.id,e.id eventId,e.kind action,e.at,g.id groupId,1 groupKnown,
    (SELECT min(id) FROM task_group_events WHERE group_id=?) firstId,
    ${role},${dispatch},${message},0 stopped ${starts ? "," + explicit : ""}
    FROM task_groups g JOIN task_group_events e ON e.group_id=g.id
    LEFT JOIN workers w ON w.id=e.worker_id AND w.pm_id=g.pm_id AND w.kind='task'
    ${roles}
    ${starts ? brief : ""}
    LEFT JOIN messages m ON e.kind='report' AND m.id=e.message_id AND m.worker_id=w.id
      AND m.conversation_id=w.pm_conversation_id AND m.sender='system' AND m.kind='worker'
      AND json_valid(m.meta) AND json_extract(m.meta,'$.taskGroupAtReport.id')=g.id
    WHERE g.pm_id=? AND g.id=? AND e.id<=? ORDER BY e.id DESC LIMIT ?`,
  groupId, pmId, groupId, through, TASK_GROUP_SCAN_ROWS));
}

const reports = `kind='worker' AND json_valid(meta) AND json_extract(meta,'$.event')='report'`;

// Group receipts survive missing messages. Preserve holes at their original ids when replaying nth.
const evidence = `receipts AS MATERIALIZED (
    SELECT id,kind,message_id,at FROM task_group_events
    WHERE worker_id=(SELECT id FROM workers WHERE pm_id=? AND id=? AND kind='task')
    ORDER BY id LIMIT CASE WHEN (SELECT min(id) FROM originals)=(SELECT firstId FROM origin) THEN ? ELSE 0 END
  ),`;
const missing = `UNION ALL SELECT message_id,at,NULL,NULL FROM receipts e
  WHERE kind='report' AND message_id<=? AND message_id NOT IN (SELECT id FROM originals)`;

export function messageWindow(db: Db, pmId: number, through: number, workerId?: number) {
  const scope = workerId === undefined
    ? "conversation_id=(SELECT id FROM conversations WHERE kind='pm' AND pm_id=? ORDER BY id LIMIT 1)"
    : `worker_id=(SELECT id FROM workers WHERE pm_id=? AND id=? AND kind='task') AND ${reports}`;
  const args = workerId === undefined ? [pmId] : [pmId, workerId];
  const audit = workerId !== undefined;
  const auditArgs = audit ? [...args, TASK_GROUP_SCAN_ROWS, through] : [];
  return windowOf(db.all<HistoryRow>(`WITH origin AS MATERIALIZED (
    SELECT min(id) firstId FROM messages WHERE ${scope}
  ), originals AS MATERIALIZED (
    SELECT id,created_at,worker_id,conversation_id FROM messages WHERE ${scope} AND id<=? ORDER BY id DESC LIMIT ?
  ), ${audit ? evidence : ""} recent AS MATERIALIZED (
    SELECT * FROM originals ${audit ? missing : ""} ORDER BY id DESC LIMIT ?
  )
  SELECT s.id,s.created_at at,(SELECT firstId FROM origin) firstId,
    ${audit ? "(SELECT max(id) FROM receipts) evidenceEnd," : ""}
    e.id eventId,e.kind action,NULL dispatch,${audit ? "g.id" : failureGroup} groupId,
    CASE WHEN m.meta->>'event'='turn_failed' THEN json_type(m.meta,'$.triggerGroupId') IS 'null'
      ELSE g.id IS NOT NULL OR (e.id IS NULL AND json_type(m.meta,'$.taskGroupAtReport') IS 'null') END groupKnown,
    ${role},${audit ? `${report},'report' event,NULL checkedAt,0 stopped` : `${message},${userStoppedSql} stopped`}
    FROM recent s
    LEFT JOIN workers w ON w.id=s.worker_id AND w.pm_id=? AND w.kind='task' AND w.pm_conversation_id=s.conversation_id
    ${roles}
    LEFT JOIN messages m ON m.id=s.id AND w.id IS NOT NULL AND m.sender='system' ${audit ? "" : "AND m.kind='worker' AND json_valid(m.meta)"}
    LEFT JOIN task_group_events e ON e.kind='report' AND e.message_id=m.id AND e.worker_id=w.id
    LEFT JOIN task_groups g ON g.id=e.group_id AND g.pm_id=w.pm_id AND g.id=json_extract(m.meta,'$.taskGroupAtReport.id')
    ORDER BY s.id DESC`, ...args, ...args, through, TASK_GROUP_SCAN_ROWS, ...auditArgs, TASK_GROUP_SCAN_ROWS, pmId));
}

export function startWindow(db: Db, pmId: number) {
  return windowOf(db.all<HistoryRow>(`WITH recent AS MATERIALIZED (
    SELECT id FROM workers WHERE pm_id=? ORDER BY id DESC LIMIT ?
  )
  SELECT s.id,(SELECT min(id) FROM workers WHERE pm_id=?) firstId,w.created_at at,
    e.id eventId,e.kind action,g.id groupId,${dispatch},${role},
    json_type(CASE WHEN json_valid(b.meta) THEN b.meta END,'$.triggerGroupId') IS 'null' groupKnown,
    b.id messageId,b.created_at briefAt,NULL event,NULL status,NULL verification,NULL checkedAt,0 stopped,
    ${explicit},q.pending_start IS NOT NULL waiting,
    CASE WHEN json_type(CASE WHEN json_valid(b.meta) THEN b.meta END,'$.triggerGroupId') IS NOT NULL THEN
      (SELECT id FROM task_groups WHERE id=json_extract(b.meta,'$.triggerGroupId') AND pm_id=w.pm_id)
      WHEN e.left_id IS NULL AND ${original} THEN g.id END briefGroupId
    FROM recent s LEFT JOIN workers w ON w.id=s.id AND w.kind='task'
    ${roles}
    LEFT JOIN task_group_events e ON e.id=(SELECT id FROM task_group_events WHERE worker_id=w.id ORDER BY id LIMIT 1)
    LEFT JOIN task_groups g ON g.id=e.group_id AND g.pm_id=w.pm_id
    ${brief}
    ORDER BY s.id DESC`, pmId, TASK_GROUP_SCAN_ROWS, pmId));
}
