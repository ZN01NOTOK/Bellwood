// Invariant: a directory or branch any task graph member used is never removed automatically, and an unreadable path counts as still there.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gitCommonDir, type GitOptions } from "../git/git.ts";
import { normalizedRepo } from "../git/repo-lock.ts";
import { isPathStrictlyInside } from "../platform/index.ts";

export interface GraphWorktree {
  readonly worktreePath: string;
  readonly repoFolder: string | null;
}

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** A missing path is gone only while its root is still mounted; otherwise the disk may just be offline. */
export function worktreePresence(worktreePath: string, roots: readonly string[]): "present" | "gone" | "unknown" {
  try {
    lstatSync(worktreePath);
    return "present";
  } catch (error) {
    if (errorCode(error) !== "ENOENT") return "unknown";
  }
  const root = roots.find((r) => isPathStrictlyInside(resolve(r), resolve(worktreePath)));
  return root !== undefined && existsSync(root) ? "gone" : "unknown";
}

/**
 * Precondition: list reads the ledger now, so a Worker that joined a graph since the last call is included.
 * Postcondition: returns a check that is true when any spelling of the path, whatever its case or links, belongs to a graph member.
 */
export function graphWorktreeCheck(list: () => readonly GraphWorktree[]): (worktreePath: string) => boolean {
  const keys = new Map<string, string>();
  const keyOf = (path: string) => normalizedRepo(path).toLowerCase();
  return (worktreePath) => {
    const own = keyOf(worktreePath);
    return list().some(({ worktreePath: path }) => {
      if (path === worktreePath) return true;
      let key = keys.get(path);
      if (key === undefined) keys.set(path, (key = keyOf(path)));
      return key === own;
    });
  };
}

/** Pruning would drop the index and detached HEAD of a graph worktree whose disk is only offline. */
export function graphWorktreeOffline(list: readonly GraphWorktree[], repoFolder: string, roots: readonly string[]): boolean {
  const repo = normalizedRepo(repoFolder);
  return list.some((item) => item.repoFolder !== null && worktreePresence(item.worktreePath, roots) === "unknown" && normalizedRepo(item.repoFolder) === repo);
}

/** False when something else now sits at the path, such as a separate clone or another repository's worktree. */
export async function isWorktreeOfRepo(worktreePath: string, repoFolder: string, git: GitOptions): Promise<boolean> {
  let pointer: string;
  try {
    pointer = readFileSync(join(worktreePath, ".git"), "utf8");
  } catch (error) {
    return errorCode(error) === "ENOENT";
  }
  const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)?.[1];
  if (gitDir === undefined) return false;
  const common = await gitCommonDir(repoFolder, git).catch(() => join(repoFolder, ".git"));
  git.signal?.throwIfAborted();
  return isPathStrictlyInside(normalizedRepo(common), normalizedRepo(resolve(worktreePath, gitDir)));
}
