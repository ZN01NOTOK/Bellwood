import type { BranchCleanupLedger, ManagedBranchWorkerRef } from "../resources/branch-cleanup.ts";
import type { Db } from "../store/index.ts";
import { graphWorkerSql } from "./task-groups.ts";
import { blocksWorkerCleanup, HAS_WORKER_EXIT_EVIDENCE } from "./workers/exit-evidence.ts";

export function createBranchOwners(db: Db): BranchCleanupLedger {
  return {
    listBranchProjects(target) {
      const filter = target
        ? "f.path=? OR p.id IN (SELECT project_id FROM workers WHERE branch=?)"
        : `p.status='active' OR EXISTS (SELECT 1 FROM task_graphs WHERE project_id=p.id AND status='active')
           OR EXISTS (SELECT 1 FROM workers w WHERE w.project_id=p.id AND w.branch IS NOT NULL
             AND (w.status='open' OR ${HAS_WORKER_EXIT_EVIDENCE} OR ${graphWorkerSql("w")}))`;
      return db.all<{ projectId: number; projectName: string; repoFolder: string; inactive: number }>(
        `SELECT p.id projectId, p.name projectName, f.path repoFolder, p.status != 'active' inactive
         FROM projects p JOIN project_folders f ON f.project_id=p.id AND f.is_main=1 AND f.removed_at IS NULL
         WHERE ${filter} ORDER BY inactive, p.id`, ...(target ? [target.folder, target.branch] : []));
    },
    listManagedBranchWorkers(scope) {
      const byProject = typeof scope === "number";
      const rows = db.all<Omit<ManagedBranchWorkerRef, "inActiveGraph" | "graphHistory"> & { repoFolder: string | null; graph: number; member: number; tracked: number }>(
        `SELECT w.id workerId, w.project_id projectId, f.path repoFolder, w.branch, w.base_commit baseCommit, w.status,
                CASE WHEN w.status='ended' THEN w.updated_at END endedAt,
                (${HAS_WORKER_EXIT_EVIDENCE}) tracked, ${graphWorkerSql("w")} member,
                EXISTS (
                  SELECT 1 FROM task_graphs g
                  JOIN task_graph_steps n ON n.graph_id = g.id, json_each(n.worker_ids_json) j
                 WHERE g.status = 'active' AND j.value = w.id
                ) graph
           FROM workers w
           LEFT JOIN project_folders f ON f.project_id=w.project_id AND f.is_main=1 AND f.removed_at IS NULL
          WHERE ${byProject ? "w.project_id=? AND w.branch != ''" : "w.branch=?"}`,
        byProject ? scope : scope.branch,
      );
      return rows.map(({ graph, member, tracked, ...ref }) => ({
        ...ref, inActiveGraph: !!graph, graphHistory: !!member, exitBlocked: !!tracked && blocksWorkerCleanup(db, ref.workerId),
      }));
    },
  };
}
