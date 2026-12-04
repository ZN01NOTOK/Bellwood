import { mkdirSync } from "node:fs";
import { projectWorktreesDir, workerWorktreePath } from "../shared/paths.ts";
import {
  allowWin32WorkerWorktreeAcl,
  ensureProjectWorktreeBridge,
  ensureWin32ProtectedRootAcl,
  isPathInsideOrEqual,
  normalizePathForComparison,
  selectWorktreeRootForProject,
} from "./platform/index.ts";
import type { Db } from "./store/index.ts";

export function createWorktreePlacementResolver(deps: {
  db: Db;
  dataDir: string;
  worktreesDir: string;
  stateDir: string;
  env: Record<string, string | undefined>;
  log: (line: string) => void;
}) {
  const { db, dataDir, worktreesDir, stateDir, env, log } = deps;
  return async ({ workerId, sessionId, repo, worktreePath }: { workerId: number; sessionId: number; repo: string; worktreePath: string }) => {
    let targetPath = worktreePath;
    if (isPathInsideOrEqual(worktreesDir, worktreePath)) {
      const selected = await selectWorktreeRootForProject({
        projectFolder: repo,
        dataDir,
        defaultWorktreesDir: worktreesDir,
        stateDir,
        log,
        ...(process.platform === "win32"
          ? { protectRoot: (sDir: string, root: string) => ensureWin32ProtectedRootAcl(sDir, root, { env }) }
          : {}),
      });
      if (normalizePathForComparison(selected.root) !== normalizePathForComparison(worktreesDir)) {
        const projectRow = db.get<{ project_id: number | null }>("SELECT project_id FROM workers WHERE id = ?", workerId);
        if (projectRow?.project_id != null) {
          const actualProjDir = projectWorktreesDir(selected.root, projectRow.project_id);
          const defaultProjDir = projectWorktreesDir(worktreesDir, projectRow.project_id);
          ensureProjectWorktreeBridge(defaultProjDir, actualProjDir);
          targetPath = workerWorktreePath(selected.root, projectRow.project_id, workerId);
          const nowMs = Date.now();
          db.run("UPDATE workers SET worktree_path = ?, updated_at = ? WHERE id = ?", targetPath, nowMs, workerId);
          db.run("UPDATE agent_sessions SET cwd = ?, updated_at = ? WHERE id = ?", targetPath, nowMs, sessionId);
        }
      }
    }
    return {
      worktreePath: targetPath,
      prepareDir: async (wtDir: string) => {
        mkdirSync(wtDir, { recursive: true });
        if (process.platform === "win32") {
          await ensureWin32ProtectedRootAcl(stateDir, dataDir, { env });
          await allowWin32WorkerWorktreeAcl(stateDir, workerId, wtDir, { env });
        }
      },
    };
  };
}
