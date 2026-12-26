import type { WorkerLineStatus } from "../../shared/domain.ts";
import { TASK_GROUP_SCAN_ROWS } from "../../shared/limits.ts";
import type { Db } from "../store/index.ts";
import { TURN_STOPPED } from "./workers/text.ts";

export interface HistoryRow {
  at: number;
  briefAt?: number | null;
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
const dispatch = `CASE WHEN e.kind='joined' AND e.message_id IS NULL AND e.other_group_id IS NULL
  AND e.id=(SELECT id FROM task_group_events WHERE worker_id=w.id ORDER BY id LIMIT 1)
  AND e.group_id=(SELECT group_id FROM task_group_requests INDEXED BY task_group_requests_worker
    WHERE worker_id=w.id AND pm_id=w.pm_id ORDER BY rowid LIMIT 1) THEN e.id END dispatch`;

const message = `m.id messageId,json_extract(m.meta,'$.event') event,json_extract(m.meta,'$.status') status,
  json_extract(m.meta,'$.reviewFact.verification') verification,json_extract(m.meta,'$.reviewFact.checkedAt') checkedAt,
  CASE WHEN json_extract(m.meta,'$.event')='turn_failed' THEN json_extract(m.meta,'$.summary')=? ELSE 0 END stopped`;

function windowOf(rows: HistoryRow[]): HistoryWindow {
  rows.reverse();
  const first = rows[0];
  return { rows, truncated: !!first && first.id !== first.firstId };
}

export function groupWindow(db: Db, pmId: number, groupId: number, through: number) {
  return windowOf(db.all<HistoryRow>(`SELECT e.id,e.id eventId,e.kind action,e.at,g.id groupId,1 groupKnown,
    (SELECT min(id) FROM task_group_events WHERE group_id=?) firstId,
    ${role},${dispatch},${message}
    FROM task_groups g JOIN task_group_events e ON e.group_id=g.id
    LEFT JOIN workers w ON w.id=e.worker_id AND w.pm_id=g.pm_id AND w.kind='task'
    ${roles}
    LEFT JOIN messages m ON e.kind='report' AND m.id=e.message_id AND m.worker_id=w.id
      AND m.conversation_id=w.pm_conversation_id AND m.sender='system' AND m.kind='worker'
      AND json_valid(m.meta) AND json_extract(m.meta,'$.taskGroupAtReport.id')=g.id
    WHERE g.pm_id=? AND g.id=? AND e.id<=? ORDER BY e.id DESC LIMIT ?`,
  groupId, TURN_STOPPED, pmId, groupId, through, TASK_GROUP_SCAN_ROWS));
}

const reports = `kind='worker' AND json_valid(meta) AND json_extract(meta,'$.event')='report'`;

// Group receipts survive missing messages. Preserve holes at their original ids when replaying nth.
const evidence = `receipts AS MATERIALIZED (
    SELECT id,kind,message_id,at FROM task_group_events
    WHERE worker_id=(SELECT id FROM workers WHERE pm_id=? AND id=? AND kind='task')
    ORDER BY id LIMIT CASE WHEN (SELECT min(id) FROM originals)=(SELECT firstId FROM origin) THEN ? ELSE 0 END
  ),`;
const missing = `UNION ALL SELECT message_id,at,NULL FROM receipts e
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
    SELECT id,created_at FROM messages WHERE ${scope} AND id<=? ORDER BY id DESC LIMIT ?
  ), ${audit ? evidence : ""} recent AS MATERIALIZED (
    SELECT id,created_at,id source FROM originals ${audit ? missing : ""} ORDER BY id DESC LIMIT ?
  )
  SELECT s.id,s.created_at at,(SELECT firstId FROM origin) firstId,
    ${audit ? "(SELECT max(id) FROM receipts) evidenceEnd," : ""}
    e.id eventId,e.kind action,NULL dispatch,g.id groupId,
    (g.id IS NOT NULL OR (e.id IS NULL AND json_type(m.meta,'$.taskGroupAtReport')='null')) groupKnown,
    ${role},${message}
    FROM recent s LEFT JOIN messages raw ON raw.id=s.source
    LEFT JOIN workers w ON w.id=raw.worker_id AND w.pm_id=? AND w.kind='task' AND w.pm_conversation_id=raw.conversation_id
    ${roles}
    LEFT JOIN messages m ON m.id=s.id AND w.id IS NOT NULL AND m.sender='system' AND m.kind='worker' AND json_valid(m.meta)
    LEFT JOIN task_group_events e ON e.kind='report' AND e.message_id=m.id AND e.worker_id=w.id
    LEFT JOIN task_groups g ON g.id=e.group_id AND g.pm_id=w.pm_id AND g.id=json_extract(m.meta,'$.taskGroupAtReport.id')
    ORDER BY s.id DESC`, ...args, ...args, through, TASK_GROUP_SCAN_ROWS, ...auditArgs, TASK_GROUP_SCAN_ROWS, TURN_STOPPED, pmId));
}

export function startWindow(db: Db, pmId: number) {
  return windowOf(db.all<HistoryRow>(`WITH recent AS MATERIALIZED (
    SELECT id FROM workers WHERE pm_id=? ORDER BY id DESC LIMIT ?
  )
  SELECT s.id,(SELECT min(id) FROM workers WHERE pm_id=?) firstId,w.created_at at,
    e.id eventId,e.kind action,g.id groupId,0 groupKnown,${dispatch},${role},
    m.id messageId,m.created_at briefAt,NULL event,NULL status,NULL verification,NULL checkedAt,0 stopped
    FROM recent s LEFT JOIN workers w ON w.id=s.id AND w.kind='task'
    ${roles}
    LEFT JOIN task_group_events e ON e.id=(SELECT id FROM task_group_events WHERE worker_id=w.id ORDER BY id LIMIT 1)
    LEFT JOIN task_groups g ON g.id=e.group_id AND g.pm_id=w.pm_id
    LEFT JOIN messages m ON m.dedupe_key='pm:worker:'||w.id||':task' AND m.sender='pm'
      AND m.worker_id=w.id AND m.conversation_id=w.worker_conversation_id
    ORDER BY s.id DESC`, pmId, TASK_GROUP_SCAN_ROWS, pmId));
}
