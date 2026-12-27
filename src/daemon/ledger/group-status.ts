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
  return `\nG${id} 已无在岗 Worker，任务组仍未收工。请自行核对，办完或用户要求结束时用 ${HUB_COMMAND} group set ${id} --status closed 收工。未完就保留，继续派人用 --group-id ${id}。不要把提醒转给用户或例行要求拍板。`;
}

export function markLastEnd(db: Db, workerId: number) {
  return db.run(`UPDATE task_group_status AS g SET reminder_worker_id=? WHERE id=(
    SELECT group_id FROM task_group_events WHERE worker_id=? AND kind='joined' AND left_id IS NULL
  ) AND status='open' AND NOT EXISTS(${LIVE_MEMBER})`, workerId, workerId).changes > 0;
}

export function pendingGroupReminder(db: Db, workerId: number) {
  const group = db.get<{ id: number }>("SELECT id FROM task_group_status WHERE reminder_worker_id=?", workerId);
  return group ? groupReminder(group.id) : "";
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
