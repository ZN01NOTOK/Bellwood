// Invariant: worktree inspection never mutates git state, and explicit discard re-verifies ownership under managed roots before deleting.
import { createHash } from "node:crypto";
import { lstatSync, opendirSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { LedgerRequestError } from "../../shared/index.ts";
import type { WorkerId } from "../../shared/domain.ts";
import type { HeldWorktreeReason, HeldWorktreeResource } from "../../shared/resources.ts";
import { RESOURCES_SAMPLE_PATHS_MAX, RESOURCES_DIR_SCAN_MAX_ENTRIES, RESOURCES_DIR_SCAN_TIMEOUT_MS } from "../../shared/limits.ts";
import {
  deleteLocalBranch,
  GitError,
  inspectWorktreeLink,
  type MergeVerdictCache,
  type RepoLock,
  listLocalBranches,
  probeWorktreeForRemoval,
  type GitOptions,
} from "../git/index.ts";
import { roundSnapshots } from "../git/merge-verdict-cache.ts";
import type { EndedWorktreeCandidate } from "../ledger/index.ts";
import type { BranchCleanupLedger } from "./branch-cleanup.ts";
import { branchGroupFor } from "./branch-owners.ts";
import { measureDirectoryUsage } from "./inspector.ts";

export interface WorktreeHoldDeps {
  readonly branchOwners: BranchCleanupLedger;
  readonly listEndedWorktreeWorkers: () => EndedWorktreeCandidate[];
  readonly isWorkerCleanable: (workerId: WorkerId) => boolean;
  readonly isManagedPath: (worktreePath: string) => boolean;
  readonly discard: (candidate: Ordinary, linked: boolean, expected: BigIntStats) => Promise<void>;
  readonly emptyTrash: () => Promise<void>;
  readonly now: () => number;
  readonly retentionMs: number;
  readonly git: GitOptions;
  readonly repoLock: RepoLock;
  readonly mergeVerdicts: MergeVerdictCache;
}

type Ordinary = Extract<EndedWorktreeCandidate, { review: false }>;

export function sameCandidate(expected: EndedWorktreeCandidate, candidates: EndedWorktreeCandidate[]): boolean {
  const current = candidates.find(c => c.workerId === expected.workerId);
  return !!current && !current.review && current.projectId === expected.projectId && current.branch === expected.branch &&
    current.repoFolder === expected.repoFolder && current.worktreePath === expected.worktreePath &&
    current.endedAt === expected.endedAt && current.baseCommit === expected.baseCommit;
}

function orphanKey(candidate: Ordinary, stat = lstatSync(candidate.worktreePath, { bigint: true })) {
  const { worktreePath, workerId, projectId, repoFolder, branch } = candidate;
  if (!stat.isDirectory() || !stat.ino || !stat.birthtimeNs) throw new Error("Unknown directory identity");
  const identity = [workerId, projectId, repoFolder, branch, realpathSync.native(worktreePath),
    String(stat.dev), String(stat.ino), String(stat.birthtimeNs), String(stat.mtimeNs), String(stat.ctimeNs)];
  return "orphan:" + createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

export function topLevelSample(path: string, limit = RESOURCES_SAMPLE_PATHS_MAX): string[] {
  const directory = opendirSync(path, { bufferSize: limit });
  const names: string[] = [];
  try {
    while (names.length < limit) {
      const entry = directory.readSync();
      if (!entry) break;
      names.push(entry.name);
    }
    return names;
  } finally {
    directory.closeSync();
  }
}

function inspectUnlinked(candidate: Ordinary, link: "unknown" | "orphan") {
  const failed = { targetKey: "unknown:" + candidate.workerId, reason: "probe_failed" as const, dirtyCount: 0, samplePaths: [] };
  if (link === "unknown") return failed;
  try {
    const stat = lstatSync(candidate.worktreePath, { bigint: true });
    const targetKey = orphanKey(candidate, stat);
    const samplePaths = topLevelSample(candidate.worktreePath);
    if (orphanKey(candidate) !== targetKey) return failed;
    return samplePaths.length ? { targetKey, stat, reason: "orphaned_worktree" as const, dirtyCount: samplePaths.length, samplePaths } : null;
  } catch {
    return failed;
  }
}

async function classifyHeldCandidate(
  candidate: Ordinary,
  deps: WorktreeHoldDeps,
  snapshotFor: ReturnType<typeof roundSnapshots>,
  commonDirs: Map<string, string>,
): Promise<{ targetKey?: string; reason: HeldWorktreeReason; dirtyCount: number; samplePaths: string[] } | null> {
  const expired = deps.now() - candidate.endedAt >= deps.retentionMs;
  if (!deps.isManagedPath(candidate.worktreePath)) return null;
  const link = await inspectWorktreeLink(candidate.worktreePath, candidate.repoFolder, deps.git, commonDirs).catch(() => {
    deps.git.signal?.throwIfAborted();
    return "unknown" as const;
  });
  if (link !== "linked") return inspectUnlinked(candidate, link);

  const probe = await probeWorktreeForRemoval(candidate.worktreePath, deps.git);
  if (probe.kind !== "ok") return { reason: "probe_failed", dirtyCount: 0, samplePaths: [] };
  if (probe.inProgress) {
    return {
      reason: "git_op_in_progress",
      dirtyCount: probe.uncommittedCount + probe.untrackedCount,
      samplePaths: probe.samplePaths,
    };
  }
  if (!probe.isRepoWithCommit) return { reason: "probe_failed", dirtyCount: 0, samplePaths: [] };
  if (probe.hasContent) {
    const reason: HeldWorktreeReason = probe.uncommittedCount > 0 ? "uncommitted_changes" : "untracked_files";
    return {
      reason,
      dirtyCount: probe.uncommittedCount + probe.untrackedCount,
      samplePaths: probe.samplePaths,
    };
  }
  if (expired) {
    try {
      const snapshot = await snapshotFor(candidate.repoFolder);
      const merged = (await deps.mergeVerdicts.resolveBranchVerdict(snapshot, candidate.branch, candidate.baseCommit, deps.git)).merged ||
        (probe.head !== null && await deps.mergeVerdicts.isCommitMerged(snapshot, probe.head, deps.git));
      if (!merged) return { reason: "unmerged_branch", dirtyCount: 0, samplePaths: [] };
    } catch {
      deps.git.signal?.throwIfAborted();
      return { reason: "probe_failed", dirtyCount: 0, samplePaths: [] };
    }
  }
  return null;
}

export async function inspectHeldWorktreesFor(deps: WorktreeHoldDeps): Promise<HeldWorktreeResource[]> {
  deps.git.signal?.throwIfAborted();
  const snapshotFor = roundSnapshots(deps.mergeVerdicts, deps.git);
  const commonDirs = new Map<string, string>();
  const candidates = deps
    .listEndedWorktreeWorkers()
    .filter((c): c is Ordinary => !c.review && deps.isManagedPath(c.worktreePath) && deps.isWorkerCleanable(c.workerId));
  const held: HeldWorktreeResource[] = [];
  for (const candidate of candidates) {
    const detail = await deps.repoLock.run(candidate.repoFolder, () => classifyHeldCandidate(candidate, deps, snapshotFor, commonDirs), deps.git.signal);
    if (detail === null || !deps.isManagedPath(candidate.worktreePath)) continue;
    const disk = await measureDirectoryUsage(candidate.worktreePath, {
      maxEntries: RESOURCES_DIR_SCAN_MAX_ENTRIES,
      timeoutMs: RESOURCES_DIR_SCAN_TIMEOUT_MS,
    });
    held.push({
      kind: "worktree",
      targetKey: detail.targetKey ?? String(candidate.workerId),
      ...(detail.targetKey && detail.reason === "probe_failed" ? { discardBlocked: true } : {}),
      reason: detail.reason,
      label: candidate.title ? `#${candidate.workerId} ${candidate.title}` : `Worker #${candidate.workerId}`,
      projectId: candidate.projectId,
      projectName: candidate.projectName ?? null,
      bytes: disk.truncated ? null : disk.bytes,
      detectedAt: candidate.endedAt,
      samplePaths: detail.samplePaths,
      keptAt: null,
      workerId: candidate.workerId,
      branch: candidate.branch,
      worktreePath: candidate.worktreePath,
      dirtyCount: detail.dirtyCount,
    });
  }
  return held;
}

export async function discardWorktreeFor(
  workerId: WorkerId,
  deps: WorktreeHoldDeps,
  options?: { targetKey?: string; deleteBranch?: boolean },
): Promise<{ removedBytes: number }> {
  deps.git.signal?.throwIfAborted();
  if (!deps.isWorkerCleanable(workerId)) {
    throw new LedgerRequestError("conflict", `Worker #${workerId} worktree is active or not eligible for removal`);
  }
  const candidate = deps.listEndedWorktreeWorkers().find((c) => c.workerId === workerId);
  if (candidate === undefined) {
    throw new LedgerRequestError("not_found", `Managed worktree for Worker #${workerId} was not found`);
  }
  if (!deps.isManagedPath(candidate.worktreePath)) {
    throw new LedgerRequestError("invalid", `Refusing to discard worktree outside managed roots for Worker #${workerId}`);
  }
  const disk = await measureDirectoryUsage(candidate.worktreePath, {
    maxEntries: RESOURCES_DIR_SCAN_MAX_ENTRIES,
    timeoutMs: RESOURCES_DIR_SCAN_TIMEOUT_MS,
  });
  await deps.repoLock.run(candidate.repoFolder, async () => {
    deps.git.signal?.throwIfAborted();
    if (candidate.review || !deps.isManagedPath(candidate.worktreePath)) {
      throw new LedgerRequestError("conflict", "Workspace unavailable. Refresh before deleting.");
    }
    const expected = options?.targetKey ?? String(workerId);
    const linkedStat = expected === String(workerId) ? lstatSync(candidate.worktreePath, { bigint: true }) : null;
    const link = await inspectWorktreeLink(candidate.worktreePath, candidate.repoFolder, deps.git);
    deps.git.signal?.throwIfAborted();
    if (!sameCandidate(candidate, deps.listEndedWorktreeWorkers()) ||
        !deps.isWorkerCleanable(workerId) || !deps.isManagedPath(candidate.worktreePath)) {
      throw new LedgerRequestError("conflict", `Worktree for Worker #${workerId} changed during discard`);
    }
    const detail = link === "linked" ? null : inspectUnlinked(candidate, link);
    const stat = link === "linked" ? linkedStat
      : detail?.reason === "orphaned_worktree" && detail.targetKey === expected ? detail.stat : null;
    if (!stat?.isDirectory() || !stat.ino) {
      throw new LedgerRequestError("conflict", "Workspace changed or could not be checked. Refresh before deleting.");
    }
    await deps.discard(candidate, link === "linked", stat);
  }, deps.git.signal);
  await deps.emptyTrash();
  deps.git.signal?.throwIfAborted();
  if (options?.deleteBranch && !candidate.review && candidate.branch.startsWith("hub/")) {
    try {
      const group = await branchGroupFor(deps.branchOwners, deps.repoLock, deps.git, { folder: candidate.repoFolder, branch: candidate.branch }, true);
      if (!group) return { removedBytes: disk.bytes };
      await deps.repoLock.run(candidate.repoFolder, async () => {
        if (!deps.isWorkerCleanable(workerId)) throw new Error("Worker is active");
        let existing;
        try {
          existing = await listLocalBranches(candidate.repoFolder, candidate.branch, deps.git);
        } catch (error) {
          deps.git.signal?.throwIfAborted();
          if (error instanceof GitError && error.kind === "not_a_repo") return;
          if (statSync(candidate.repoFolder, { throwIfNoEntry: false }) === undefined) return;
          throw error;
        }
        const branch = existing.find((b) => b.name === candidate.branch);
        if (branch !== undefined) {
          if (branch.checkedOutPath !== null) throw new Error("Branch is checked out");
          const deleted = await deleteLocalBranch(candidate.repoFolder, branch.name, branch.commit, deps.git,
            () => deps.isWorkerCleanable(workerId) && group.canDelete(branch.name));
          if (!deleted) throw new Error("Branch is in use");
        }
      }, deps.git.signal);
    } catch {
      deps.git.signal?.throwIfAborted();
      throw new LedgerRequestError("conflict", "Workspace removed. Could not delete the branch. Refresh to check it.");
    }
  }
  return { removedBytes: disk.bytes };
}
