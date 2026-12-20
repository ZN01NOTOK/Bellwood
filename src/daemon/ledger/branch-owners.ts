import type { BranchCleanupLedger, ManagedBranchWorkerRef } from "../resources/branch-cleanup.ts";
import type { Db } from "../store/index.ts";
import { blocksWorkerCleanup, HAS_WORKER_EXIT_EVIDENCE } from "./workers/exit-evidence.ts";

export function createBranchOwners(db: Db): BranchCleanupLedger {
  return {
    listBranchProjects(scope) {
      const target = typeof scope === "object" ? scope : undefined;
      const filter = target
        ? "f.path=? OR EXISTS (SELECT 1 FROM workers WHERE project_id=p.id AND branch=?)"
        : `p.status='active' OR EXISTS (SELECT 1 FROM task_graphs WHERE project_id=p.id AND status='active')
           OR EXISTS (SELECT 1 FROM workers w WHERE w.project_id=p.id AND w.branch IS NOT NULL
             AND (w.status='open' OR ${HAS_WORKER_EXIT_EVIDENCE}))`;
      return db.all<{ projectId: number; projectName: string; repoFolder: string; inactive: number }>(
        `SELECT p.id projectId, p.name projectName, f.path repoFolder, p.status != 'active' inactive
         FROM projects p JOIN project_folders f ON f.project_id=p.id AND f.is_main=1 AND f.removed_at IS NULL
         WHERE ${scope === "active" ? "p.status='active'" : filter} ORDER BY inactive, p.id`, ...(target ? [target.folder, target.branch] : []));
    },
    listManagedBranchWorkers(projectId, branch) {
      const rows = db.all<Omit<ManagedBranchWorkerRef, "inActiveGraph"> & { graph: number; tracked: number }>(
        `SELECT w.id workerId, w.project_id projectId, w.branch, w.base_commit baseCommit, w.status,
                CASE WHEN w.status='ended' THEN w.updated_at END endedAt,
                (${HAS_WORKER_EXIT_EVIDENCE}) tracked,
                EXISTS (
                  SELECT 1 FROM task_graphs g
                  JOIN task_graph_steps n ON n.graph_id = g.id, json_each(n.worker_ids_json) j
                 WHERE g.status = 'active' AND j.value = w.id
                ) graph
           FROM workers w
          WHERE w.project_id = ? AND w.branch != '' AND (? IS NULL OR w.branch=?)`,
        projectId, branch ?? null, branch ?? null,
      );
      return rows.map(({ graph, tracked, ...ref }) => ({
        ...ref, inActiveGraph: !!graph, exitBlocked: !!tracked && blocksWorkerCleanup(db, ref.workerId),
      }));
    },
  };
}
