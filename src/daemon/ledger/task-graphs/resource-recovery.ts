import type { Db } from "../../store/index.ts";
import { beginResourceRecovery, needsResourceRecovery, recoveringResources } from "../workers/resource-readiness.ts";
import { requiresWorkerResources } from "../workers/resource-schema.ts";
import { createWorkerExit, openWorkerExit, type WorkerExit } from "../../worker-exit.ts";
import { readLedgerFile } from "../../process-ledger.ts";

const members = `SELECT n.id step_id,n.active_worker_id worker_id FROM task_graph_steps n WHERE n.active_worker_id IS NOT NULL
  UNION SELECT n.id,j.value FROM task_graph_steps n,json_each(CASE WHEN json_valid(n.worker_ids_json) THEN n.worker_ids_json ELSE '[]' END) j`;

function quarantine(db: Db, workerId: number | null, slot: string, source: string) {
  db.run(`INSERT INTO worker_launch_guards(worker_id,unavailable) SELECT id,1 FROM workers WHERE id=?
    ON CONFLICT(worker_id) DO UPDATE SET unavailable=1`, workerId);
  const holder = db.get<{ worker_id: number }>("SELECT worker_id FROM worker_resource_holds WHERE slot=? AND worker_id IS NOT NULL", slot);
  if (holder) {
    db.run("UPDATE worker_launch_guards SET unavailable=1 WHERE worker_id=?", holder.worker_id);
    return;
  }
  db.run("INSERT OR IGNORE INTO worker_resource_holds(slot,legacy_source) VALUES(?,?)", slot, source);
}

function legacySteps(db: Db, processes?: string) {
  const starts = new Map(processes ? readLedgerFile(processes).map(entry => [entry.pid, entry.startTime]) : []);
  const unknown = db.get(`WITH members AS (${members})
    SELECT 1 FROM task_graph_steps WHERE CASE WHEN json_valid(worker_ids_json) THEN json_type(worker_ids_json)!='array' ELSE 1 END
    UNION ALL SELECT 1 FROM members WHERE typeof(worker_id)!='integer' OR worker_id<=0
    UNION ALL SELECT 1 FROM members m JOIN task_graph_steps n ON n.id=m.step_id WHERE n.active_worker_id IS NOT m.worker_id
    UNION ALL SELECT 1 FROM graph_worker_evidence e WHERE NOT EXISTS (SELECT 1 FROM members WHERE worker_id=e.worker_id)
    UNION ALL SELECT 1 FROM sqlite_sequence WHERE name='task_graph_steps' AND seq>(SELECT count(*) FROM task_graph_steps)
    LIMIT 1`);
  db.run("INSERT INTO worker_resource_coverage(id,unscoped) VALUES(1,?)", Number(!!unknown));
  db.run(`INSERT INTO worker_launch_guards(worker_id,unavailable)
    SELECT worker_id,1 FROM graph_worker_evidence WHERE worker_id NOT IN (SELECT worker_id FROM (${members}) WHERE worker_id IS NOT NULL)
    ON CONFLICT(worker_id) DO UPDATE SET unavailable=1`);
  for (const row of db.all<{ step_id: number; slot: string }>(
    "SELECT s.* FROM task_graph_step_slots s JOIN task_graph_steps n ON n.id=s.step_id WHERE n.status='running' AND n.active_worker_id IS NULL")) {
    quarantine(db, null, row.slot, `step:${row.step_id}:unbound`);
  }
  for (const row of db.all<{ worker_id: number; step_id: number; slot: string }>(
    `WITH members AS (${members})
     SELECT m.*,s.slot FROM members m JOIN task_graph_step_slots s USING(step_id)
     LEFT JOIN worker_resource_steps r ON r.worker_id=m.worker_id WHERE r.step_id IS NOT m.step_id`)) {
    const pid = db.get<{ pid: number }>("SELECT pid FROM agent_sessions WHERE worker_id=? AND pid IS NOT NULL ORDER BY generation DESC LIMIT 1", row.worker_id)?.pid;
    const process = pid ? `:pid:${pid}:start:${starts.get(pid) ?? "unknown"}` : "";
    quarantine(db, row.worker_id, row.slot, `step:${row.step_id}:worker:${row.worker_id}${process}`);
  }
}

export function prepareResources(db: Db, exit?: WorkerExit, processes?: string) {
  if (recoveringResources(db) && exit) return exit;
  if (!needsResourceRecovery(db)) {
    if (!exit && requiresWorkerResources(db) && db.get("SELECT 1 FROM worker_resource_requests LIMIT 1")) return openWorkerExit(db, undefined, () => false);
    return exit;
  }
  const runtime = exit ?? createWorkerExit(db);
  db.transaction(() => {
    if (!db.get("SELECT 1 FROM worker_resource_coverage")) legacySteps(db, processes);
    for (const row of db.all<{ worker_id: number; slot: string; held: string | null; conflict: number; residual: number }>(
      `SELECT r.*,h.execution_id held,
        EXISTS(SELECT 1 FROM task_graph_steps n LEFT JOIN task_graph_step_slots s ON n.id=s.step_id
          JOIN task_graphs g ON g.id=n.graph_id JOIN workers w ON w.id=n.active_worker_id
          WHERE n.active_worker_id=r.worker_id AND (s.slot IS NOT r.slot OR n.id IS NOT o.step_id
            OR w.pm_id IS NOT g.pm_id OR w.project_id IS NOT g.project_id)) conflict,
        EXISTS(SELECT 1 FROM agent_sessions a WHERE a.worker_id=r.worker_id AND (a.pid IS NOT NULL
          OR EXISTS(SELECT 1 FROM session_background_tasks b WHERE b.session_id=a.id)
          OR EXISTS(SELECT 1 FROM turns t WHERE t.session_id=a.id AND t.status='running'))) residual
       FROM worker_resource_requests r LEFT JOIN worker_resource_steps o USING(worker_id)
       LEFT JOIN worker_resource_holds h USING(worker_id,slot)`)) {
      const e = runtime.current(row.worker_id);
      const state = runtime.read(e);
      if (!row.conflict && e && row.held === e.executionId && state.state === "unknown" && state.reason === "interrupted") {
        // A restarted daemon cannot authorize a fresh running transition from a former binding.
        db.run(`UPDATE worker_launch_guards SET unavailable=1 WHERE worker_id=? AND EXISTS (
          SELECT 1 FROM task_graph_steps WHERE active_worker_id=?)`, row.worker_id, row.worker_id);
        continue;
      }
      if (!row.conflict && !row.residual && !row.held && state.state === "confirmed") continue;
      quarantine(db, row.worker_id, row.slot, `worker:${row.worker_id}`);
    }
    for (const row of db.all<{ worker_id: number; step_id: number; slot: string }>(
      `SELECT n.active_worker_id worker_id,s.step_id,s.slot FROM task_graph_steps n JOIN task_graph_step_slots s ON s.step_id=n.id
       LEFT JOIN worker_resource_steps o ON o.worker_id=n.active_worker_id
       LEFT JOIN worker_resource_requests r ON r.worker_id=n.active_worker_id
       WHERE n.active_worker_id IS NOT NULL AND (o.step_id IS NOT n.id OR r.slot IS NOT s.slot)
         AND NOT EXISTS (SELECT 1 FROM worker_launch_guards WHERE worker_id=n.active_worker_id AND unavailable=1
           AND EXISTS (SELECT 1 FROM worker_resource_holds WHERE slot=s.slot))`)) {
      quarantine(db, row.worker_id, row.slot, `step:${row.step_id}:worker:${row.worker_id}`);
    }
  });
  beginResourceRecovery(db, runtime.gate.available);
  return runtime;
}
