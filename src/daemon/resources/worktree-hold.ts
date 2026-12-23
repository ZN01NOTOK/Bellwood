// Invariant: worktree inspection never mutates git state, and explicit discard re-verifies ownership under managed roots before deleting.
import { lstatSync, statSync } from "node:fs";
import { LedgerRequestError } from "../../shared/index.ts";
import type { WorkerId } from "../../shared/domain.ts";
import type { HeldWorktreeReason, HeldWorktreeResource } from "../../shared/resources.ts";
import { RESOURCES_DIR_SCAN_MAX_ENTRIES, RESOURCES_DIR_SCAN_TIMEOUT_MS } from "../../shared/limits.ts";
import {
  deleteLocalBranch,
  GitError,
  inspectWorktreeLink,
  type MergeVerdictCache,
  type RepoLock,
  listLocalBranches,
  probeOrphanContent,
  probeWorktreeForRemoval,
  resolveCommit,
  type GitOptions,
} from "../git/index.ts";
import { roundSnapshots } from "../git/merge-verdict-cache.ts";
import type { EndedWorktreeCandidate } from "../ledger/index.ts";
import type { BranchCleanupLedger } from "./branch-cleanup.ts";
import { branchGroupFor } from "./branch-owners.ts";
import { graphWorktreeCheck, isWorktreeOfRepo, type GraphWorktree } from "./graph-worktrees.ts";
import { measureDirectoryUsage } from "./inspector.ts";

export interface WorktreeHoldDeps {
  readonly branchOwners: BranchCleanupLedger;
  readonly listEndedWorktreeWorkers: () => EndedWorktreeCandidate[];
  readonly listGraphWorktrees: () => readonly GraphWorktree[];
  readonly isWorkerCleanable: (workerId: WorkerId) => boolean;
  readonly isManagedPath: (worktreePath: string) => boolean;
  readonly moveToTrash: (candidate: EndedWorktreeCandidate, linked: boolean) => Promise<void>;
  readonly emptyTrash: () => Promise<void>;
  readonly now: () => number;
  readonly retentionMs: number;
  readonly git: GitOptions;
  readonly repoLock: RepoLock;
  readonly mergeVerdicts: MergeVerdictCache;
}

type HeldDetail = { reason: HeldWorktreeReason; dirtyCount: number; samplePaths: string[] };

async function classifyGraphCandidate(
  candidate: EndedWorktreeCandidate,
  deps: WorktreeHoldDeps,
  snapshotFor: ReturnType<typeof roundSnapshots>,
): Promise<HeldDetail> {
  if (!deps.isManagedPath(candidate.worktreePath) || !(await isWorktreeOfRepo(candidate.worktreePath, candidate.repoFolder, deps.git))) {
    return { reason: "unverified_path", dirtyCount: 0, samplePaths: [] };
  }
  const detail = await classifyHeldCandidate(candidate, deps, snapshotFor);
  if (detail === null) return { reason: "graph_history", dirtyCount: 0, samplePaths: [] };
  // Review directories were never the user's to save, so their contents alone need no decision.
  return candidate.review ? { ...detail, reason: "graph_history" } : detail;
}

async function classifyHeldCandidate(
  candidate: EndedWorktreeCandidate,
  deps: WorktreeHoldDeps,
  snapshotFor: ReturnType<typeof roundSnapshots>,
): Promise<HeldDetail | null> {
  const expired = deps.now() - candidate.endedAt >= deps.retentionMs;
  if (inspectWorktreeLink(candidate.worktreePath) === "orphan") {
    let tip: string | null = null;
    try {
      if (!candidate.review) tip = await resolveCommit(candidate.repoFolder, `refs/heads/${candidate.branch}`, deps.git);
    } catch {
      deps.git.signal?.throwIfAborted();
      return { reason: "probe_failed", dirtyCount: 0, samplePaths: [] };
    }
    const content = await probeOrphanContent(candidate.repoFolder, candidate.worktreePath, tip, {
      ...deps.git,
      baseCommit: candidate.baseCommit,
      includeSamples: true,
    });
    if (content.kind !== "ok") return { reason: "probe_failed", dirtyCount: 0, samplePaths: [] };
    if (content.hasContent) {
      const samplePaths = content.samplePaths ?? [];
      return { reason: "untracked_files", dirtyCount: content.dirtyCount ?? Math.max(1, samplePaths.length), samplePaths };
    }
    return null;
  }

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
  if (expired && !candidate.review) {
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
  const usedByGraph = graphWorktreeCheck(deps.listGraphWorktrees);
  const held: HeldWorktreeResource[] = [];
  // Kept directories pile up, so they share one scan budget; the ones past it show no size.
  let keptScanMs = RESOURCES_DIR_SCAN_TIMEOUT_MS;
  for (const candidate of deps.listEndedWorktreeWorkers()) {
    if (lstatSync(candidate.worktreePath, { throwIfNoEntry: false }) === undefined) continue;
    const graph = usedByGraph(candidate.worktreePath);
    if (!graph && (candidate.review || !deps.isManagedPath(candidate.worktreePath))) continue;
    if (!deps.isWorkerCleanable(candidate.workerId)) continue;
    const classify = graph ? classifyGraphCandidate : classifyHeldCandidate;
    const detail = await deps.repoLock.run(candidate.repoFolder, () => classify(candidate, deps, snapshotFor), deps.git.signal);
    if (detail === null) continue;
    const kept = detail.reason === "graph_history" || detail.reason === "unverified_path";
    let disk: { bytes: number } | null = null;
    if (detail.reason !== "unverified_path" && (!kept || keptScanMs > 0)) {
      const startedAt = performance.now();
      disk = await measureDirectoryUsage(candidate.worktreePath, {
        maxEntries: RESOURCES_DIR_SCAN_MAX_ENTRIES,
        timeoutMs: kept ? keptScanMs : RESOURCES_DIR_SCAN_TIMEOUT_MS,
      });
      if (kept) keptScanMs -= performance.now() - startedAt;
    }
    held.push({
      kind: "worktree",
      targetKey: String(candidate.workerId),
      reason: detail.reason,
      label: candidate.title ? `#${candidate.workerId} ${candidate.title}` : `Worker #${candidate.workerId}`,
      projectId: candidate.projectId,
      projectName: candidate.projectName ?? null,
      bytes: disk?.bytes ?? null,
      detectedAt: candidate.endedAt,
      samplePaths: detail.samplePaths,
      keptAt: kept ? candidate.endedAt : null,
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
  options?: { deleteBranch?: boolean },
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
    if (!deps.isWorkerCleanable(workerId) || !deps.isManagedPath(candidate.worktreePath)) {
      throw new LedgerRequestError("conflict", `Worktree for Worker #${workerId} changed during discard`);
    }
    if (graphWorktreeCheck(deps.listGraphWorktrees)(candidate.worktreePath) && !(await isWorktreeOfRepo(candidate.worktreePath, candidate.repoFolder, deps.git))) {
      throw new LedgerRequestError("conflict", `${candidate.worktreePath} is no longer the worktree recorded for Worker #${workerId}. Check it yourself`);
    }
    await deps.moveToTrash(candidate, inspectWorktreeLink(candidate.worktreePath) !== "orphan");
  }, deps.git.signal);
  await deps.emptyTrash();
  deps.git.signal?.throwIfAborted();
  if (options?.deleteBranch && !candidate.review && candidate.branch.startsWith("hub/")) {
    const group = await branchGroupFor(deps.branchOwners, deps.repoLock, deps.git, { folder: candidate.repoFolder, branch: candidate.branch }, true);
    if (!group) return { removedBytes: disk.bytes };
    await deps.repoLock.run(candidate.repoFolder, async () => {
      if (!deps.isWorkerCleanable(workerId)) return;
      let existing;
      try {
        existing = await listLocalBranches(candidate.repoFolder, candidate.branch, deps.git);
      } catch (error) {
        deps.git.signal?.throwIfAborted();
        if (error instanceof GitError && error.kind === "not_a_repo") return;
        if (statSync(candidate.repoFolder, { throwIfNoEntry: false }) === undefined) return;
        throw error;
      }
      const branch = existing.find((b) => b.name === candidate.branch && b.checkedOutPath === null);
      if (branch !== undefined) {
        await deleteLocalBranch(candidate.repoFolder, branch.name, branch.commit, deps.git,
          () => deps.isWorkerCleanable(workerId) && group.canDelete(branch.name));
      }
    }, deps.git.signal);
  }
  return { removedBytes: disk.bytes };
}
