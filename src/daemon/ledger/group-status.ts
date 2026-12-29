import { workerEventOf, workerMessageDedupeKey, type Message } from "../../shared/domain.ts";
import { workerLineText } from "../../shared/worker.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import type { TaskGroup } from "../../shared/task-groups.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";

export const LIVE_MEMBER = `SELECT 1 FROM task_group_events e JOIN workers w ON w.id=e.worker_id
  WHERE e.group_id=g.id AND e.kind='joined' AND e.left_id IS NULL AND w.status='open'`;

export function hasLiveMember(db: Db, id: number) {
  return !!db.get(`SELECT 1 FROM task_groups g WHERE id=? AND EXISTS(${LIVE_MEMBER})`, id);
}

export function assertOpen(db: Db, id: number) {
  if (db.get("SELECT 1 FROM task_group_status WHERE id=? AND status='closed'", id)) {
    throw fail("conflict", `G${id} 已收工。要继续请先用 ${HUB_COMMAND} group set ${id} --status open 重开`);
  }
}

export function changeStatus(db: Db, group: TaskGroup, status: "open" | "closed") {
  if (status === "closed" && hasLiveMember(db, group.id)) {
    throw fail("conflict", `G${group.id} 还有在岗 Worker（包括等待和排队者），请先用 ${HUB_COMMAND} group show ${group.id} 核对`);
  }
  return db.run(`UPDATE task_group_status SET status=?,idle_revision=idle_revision+1,reminder_worker_id=NULL
    WHERE id=? AND status!=?`, status, group.id, status).changes > 0;
}

export function groupReminder(id: number) {
  return `\nG${id} 最后一名 Worker 已收工，组仍未收工。`;
}

export function markLastEnd(db: Db, workerId: number) {
  return db.run(`UPDATE task_group_status AS g SET reminder_worker_id=? WHERE id=(
    SELECT group_id FROM task_group_events WHERE worker_id=? AND kind='joined' AND left_id IS NULL
  ) AND status='open' AND NOT EXISTS(${LIVE_MEMBER})`, workerId, workerId).changes > 0;
}

export const graphWorkerSql = (alias: "w" | "workers") =>
  `(EXISTS(SELECT 1 FROM graph_worker_evidence WHERE worker_id=${alias}.id)
    OR (${alias}.review_json IS NOT NULL AND NOT EXISTS(SELECT 1 FROM worker_review_requests WHERE worker_id=${alias}.id)))`;

export const ordinaryWorkerSql = `w.kind='task' AND w.review_json IS NULL AND NOT ${graphWorkerSql("w")}`;

export const latestWorkerResultSql = `m.id=(
  SELECT id FROM messages WHERE worker_id=w.id AND kind='worker' AND json_valid(meta)
    AND meta->>'$.event' IN ('report','turn_failed','worktree_failed')
  ORDER BY id DESC LIMIT 1)
  AND NOT EXISTS (SELECT 1 FROM messages n WHERE n.conversation_id=w.worker_conversation_id
    AND n.sender='pm' AND n.id>m.id AND n.status IS NOT 'cancelled')`;

export function pendingGroupReminder(db: Db, messageId: number, sessionId: number) {
  const row = db.get<{
    id: number; event: "ended" | "worktree_failed"; purpose: string | null; rejected: number;
    title: string; text: string; legacy: number; worker_id: number; dedupe_key: string;
  }>(`SELECT g.id, m.worker_id, m.dedupe_key, m.meta ->> '$.event' event, m.meta ->> '$.endPurpose' purpose,
      json_type(m.meta,'$.endPurpose') IS NULL legacy, w.title, m.text,
      EXISTS(SELECT 1 FROM worker_sandbox_approvals WHERE worker_id=w.id AND status='rejected') rejected
    FROM messages m JOIN workers w ON w.id=m.worker_id AND w.pm_conversation_id=m.conversation_id
    JOIN task_group_status g ON g.reminder_worker_id=w.id
    JOIN task_groups t ON t.id=g.id AND t.pm_id=w.pm_id
    JOIN agent_sessions s ON s.id=m.session_id AND s.conversation_id=m.conversation_id AND s.pm_id=w.pm_id
    WHERE m.id=? AND m.session_id=? AND m.sender='system' AND m.kind='worker'
      AND m.status IN ('queued','delivered','processing') AND json_valid(m.meta)
      AND m.meta ->> '$.event' IN ('ended','worktree_failed') AND m.meta -> '$.workerId'=CAST(w.id AS TEXT)
      AND m.meta -> '$.workerConversationId'=CAST(w.worker_conversation_id AS TEXT)
      AND w.kind='task' AND w.status='ended' AND NOT ${graphWorkerSql("w")}
      AND s.role='pm' AND s.status NOT IN ('ended','broken')
      AND s.id=(SELECT id FROM agent_sessions WHERE conversation_id=m.conversation_id ORDER BY generation DESC LIMIT 1)
      AND NOT EXISTS(SELECT 1 FROM pm_archives WHERE pm_id=w.pm_id)
      AND NOT EXISTS(SELECT 1 FROM turn_inputs WHERE message_id=m.id AND taken_at IS NOT NULL)
      AND g.status='open' AND NOT EXISTS(${LIVE_MEMBER})`, messageId, sessionId);
  if (!row || row.dedupe_key !== workerMessageDedupeKey(row.worker_id, row.event, null)) return;
  if (row.event === "worktree_failed" || row.rejected) return { text: groupReminder(row.id), required: false };
  // Before purpose was recorded a pruned rejection also looked like an ordinary end.
  if (row.purpose === "empty_group" || (row.legacy && row.text === workerLineText({
    title: row.title, event: "ended", readonly: false, status: null, summary: null,
  }))) return { text: groupReminder(row.id), required: true };
}

export function consumeGroupReminder(db: Db, message: Message) {
  if (message.sender !== "system") return;
  const line = workerEventOf(message);
  if ((line?.event === "ended" || line?.event === "worktree_failed") && line.workerId === message.workerId &&
      message.dedupeKey === workerMessageDedupeKey(line.workerId, line.event, null)) {
    db.run("UPDATE task_group_status SET reminder_worker_id=NULL WHERE reminder_worker_id=?", line.workerId);
  }
}

// Each counter lives as long as its group, even if another project or a Worker conversation is purged.
export function idleRevision(db: Db, pmId: number) {
  return db.get<{ n: number }>(
    "SELECT coalesce(sum(idle_revision),0) n FROM task_groups JOIN task_group_status USING(id) WHERE pm_id=?", pmId)!.n;
}

export function idleChanges(db: Db, pmId: number, ids: number[]) {
  const revision = idleRevision(db, pmId);
  return ids.map(id => {
    const group = db.get<{ name: string; status: "open" | "closed" }>(
      "SELECT name,status FROM task_groups JOIN task_group_status USING(id) WHERE id=? AND pm_id=?", id, pmId)!;
    return { id, ...group, revision };
  });
}

export function openGroupSnapshot(db: Db) {
  const rows = db.all<{ id: number; revision: number }>(`SELECT pm_id id,sum(idle_revision) revision
    FROM task_groups JOIN task_group_status USING(id) GROUP BY pm_id HAVING max(status='open')`);
  return { openGroupPmIds: rows.map(row => row.id), idleRevisions: Object.fromEntries(rows.map(row => [row.id, row.revision])) };
}
