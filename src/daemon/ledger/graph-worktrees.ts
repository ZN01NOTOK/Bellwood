import type { WorkerId } from "../../shared/domain.ts";
import { worktreePresence, type GraphWorktree } from "../resources/graph-worktrees.ts";
import type { Db } from "../store/index.ts";
import type { LedgerFiles } from "./context.ts";
import { graphWorkerSql } from "./task-groups.ts";

/** Every directory a task graph member used, including ended graphs and earlier Workers of a step. */
export const listGraphWorktrees = (db: Db, workerIds?: readonly WorkerId[]): GraphWorktree[] =>
  db.all<{ worktreePath: string; repoFolder: string | null }>(
    `SELECT DISTINCT w.worktree_path worktreePath, f.path repoFolder FROM workers w
     LEFT JOIN project_folders f ON f.project_id = w.project_id AND f.is_main = 1 AND f.removed_at IS NULL
     WHERE w.workspace = 'worktree' AND w.worktree_path <> '' AND ${graphWorkerSql("w")}
       ${workerIds === undefined ? "" : `AND w.id IN (${workerIds.join(",")})`}`,
  );

/** Purging a project manager also deletes its Workers' directories, so it waits until the user has removed these. */
export function keepsGraphWorktrees(db: Db, files: Pick<LedgerFiles, "worktreesDir" | "extraWorktreeRoots">, workerIds: readonly WorkerId[]): boolean {
  const roots = [files.worktreesDir, ...(files.extraWorktreeRoots?.() ?? [])];
  return listGraphWorktrees(db, workerIds).some(({ worktreePath }) => worktreePresence(worktreePath, roots) !== "gone");
}
