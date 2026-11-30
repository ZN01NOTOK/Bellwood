// Invariant: automatic cleanup never deletes main, master, HEAD, checked-out worktree branches, active Worker branches, unmerged branches, or a branch that moved after it was verified; once the signal aborts it never touches the ledger again.
import type { ProjectId, WorkerId } from "../../shared/domain.ts";
import { LedgerRequestError } from "../../shared/index.ts";
import {
  BRANCH_CLEANUP_BATCH_LIMIT,
  BRANCH_MERGED_RETENTION_MS,
  BRANCH_UNMERGED_HOLD_MS,
  MANAGED_BRANCHES_MERGED_MAX,
} from "../../shared/limits.ts";
import { LOG_PREFIX } from "../../shared/names.ts";
import type { BranchRepoUsage, HeldBranchResource } from "../../shared/resources.ts";
import {
  createMergeVerdictCache,
  createRepoLock,
  backgroundGitOptions,
  GitError,
  deleteLocalBranch,
  listLocalBranches,
  type GitOptions,
  type MergeVerdictCache,
  type RepoLock,
} from "../git/index.ts";
import { normalizedRepo } from "../git/repo-lock.ts";

export interface ManagedBranchProject {
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly repoFolder: string;
}

export interface ManagedBranchWorkerRef {
  readonly workerId: WorkerId;
  readonly projectId: ProjectId;
  readonly branch: string;
  readonly baseCommit: string | null;
  readonly status: "open" | "ended";
  readonly inActiveGraph: boolean;
  readonly endedAt: number | null;
}

export interface BranchCleanupLedger {
  listActiveProjectRepos(): ManagedBranchProject[];
  listManagedBranchWorkers(projectId: ProjectId): ManagedBranchWorkerRef[];
}

export interface BranchCleanupOptions {
  readonly ledger: BranchCleanupLedger;
  readonly log: (line: string) => void;
  readonly now?: () => number;
  readonly mergedRetentionMs?: number;
  readonly unmergedHoldMs?: number;
  readonly maxMergedKept?: number;
  readonly batchLimit?: number;
  readonly git?: GitOptions;
  readonly signal?: AbortSignal;
  readonly repoLock?: RepoLock;
  readonly mergeVerdicts?: MergeVerdictCache;
}

export interface BranchCleanupResult {
  readonly deleted: readonly { repoFolder: string; branch: string }[];
  readonly held: readonly HeldBranchResource[];
  readonly repos: readonly BranchRepoUsage[];
  /** False when any active repository scan failed or had a partial branch-verdict error, so its held branches are unknown rather than gone. */
  readonly complete: boolean;
  /** Sorted, deduplicated active project IDs whose repository could not be scanned completely; plain non-git directories are excluded. */
  readonly incompleteProjectIds: readonly ProjectId[];
}

export interface BranchCleanup {
  /**
   * Precondition: none.
   * Postcondition: deletes up to batchLimit eligible merged managed branches not checked out in any worktree and returns summary counts, held unmerged branches, and per-project completeness.
   */
  runOnce(): Promise<BranchCleanupResult>;

  /**
   * Precondition: none.
   * Postcondition: inspects active project repos without mutating git state and returns per-repo counts, held unmerged branches, and per-project completeness.
   */
  inspect(): Promise<Pick<BranchCleanupResult, "held" | "repos" | "complete" | "incompleteProjectIds">>;

  /**
   * Precondition: repoFolder belongs to a known project and branch is a managed hub/* branch not checked out or active.
   * Postcondition: force-deletes the local branch after re-verifying it is not active or checked out; throws if protected or active.
   */
  discardBranch(repoFolder: string, branch: string): Promise<void>;
}

/**
 * Precondition: targetKey is the targetKey value of a resource_decisions row with kind "git_branch".
 * Postcondition: returns the positive integer projectId encoded before the first ":" separator, or null if targetKey is malformed.
 */
export function branchDecisionProjectId(targetKey: string): ProjectId | null {
  const match = /^([1-9]\d*):.+$/.exec(targetKey);
  const id = Number(match?.[1]);
  return Number.isSafeInteger(id) ? id : null;
}

const MANAGED_BRANCH_PREFIX = "hub/";

interface MergedBranch {
  readonly branch: string;
  readonly commit: string;
  readonly endedAt: number;
}

interface RepoScan {
  readonly kind: "scanned";
  readonly complete: boolean;
  readonly activeCount: number;
  readonly mergedEligible: MergedBranch[];
  readonly mergedTotalCount: number;
  readonly held: HeldBranchResource[];
}

function groupWorkersByBranch(workers: readonly ManagedBranchWorkerRef[]): Map<string, ManagedBranchWorkerRef[]> {
  const byBranch = new Map<string, ManagedBranchWorkerRef[]>();
  for (const w of workers) {
    const list = byBranch.get(w.branch);
    if (list === undefined) byBranch.set(w.branch, [w]);
    else list.push(w);
  }
  return byBranch;
}

function isProtectedWorkerSet(refs: readonly ManagedBranchWorkerRef[]): boolean {
  return refs.some((w) => w.status === "open" || w.inActiveGraph);
}

function latestEndedWorker(refs: readonly ManagedBranchWorkerRef[]): ManagedBranchWorkerRef | null {
  let latest: ManagedBranchWorkerRef | null = null;
  for (const w of refs) {
    if (latest === null || (w.endedAt ?? 0) >= (latest.endedAt ?? 0)) latest = w;
  }
  return latest;
}

/**
 * Precondition: options.ledger exposes active project repositories and Worker branch metadata.
 * Postcondition: returns a BranchCleanup coordinator for managed hub/* local branches.
 */
export function createBranchCleanup(options: BranchCleanupOptions): BranchCleanup {
  const {
    ledger,
    log,
    now = Date.now,
    mergedRetentionMs = BRANCH_MERGED_RETENTION_MS,
    unmergedHoldMs = BRANCH_UNMERGED_HOLD_MS,
    maxMergedKept = MANAGED_BRANCHES_MERGED_MAX,
    batchLimit = BRANCH_CLEANUP_BATCH_LIMIT,
    repoLock = createRepoLock(),
    mergeVerdicts = createMergeVerdictCache(),
  } = options;
  const git = backgroundGitOptions(options.git, options.signal);
  const { signal } = git;
  const workersFor = (projects: ManagedBranchProject[]) => projects.flatMap((p) => ledger.listManagedBranchWorkers(p.projectId));

  const scanRepo = async (project: ManagedBranchProject, projects: ManagedBranchProject[]): Promise<RepoScan | { kind: "not_git_repo" | "failed" }> => {
    let branches;
    let snapshot;
    try {
      branches = await listLocalBranches(project.repoFolder, MANAGED_BRANCH_PREFIX, git);
      signal?.throwIfAborted();
      if (branches.length === 0) {
        return { kind: "scanned", complete: true, activeCount: 0, mergedEligible: [], mergedTotalCount: 0, held: [] };
      }
      snapshot = await mergeVerdicts.snapshotRepo(project.repoFolder, git);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof GitError && error.kind === "not_a_repo") return { kind: "not_git_repo" };
      log(`${LOG_PREFIX} 扫描受管分支失败（${project.repoFolder}）：${error instanceof Error ? error.message : String(error)}`);
      return { kind: "failed" };
    }
    signal?.throwIfAborted();
    const workersByBranch = groupWorkersByBranch(workersFor(projects));
    let complete = true;
    const nowMs = now();
    let activeCount = 0;
    const mergedKept: MergedBranch[] = [];
    const mergedEligible: MergedBranch[] = [];
    const held: HeldBranchResource[] = [];

    for (const branch of branches) {
      signal?.throwIfAborted();
      const refs = workersByBranch.get(branch.name) ?? [];
      if (branch.checkedOutPath !== null || isProtectedWorkerSet(refs)) {
        activeCount++;
        continue;
      }
      const latest = latestEndedWorker(refs);
      const endedAt = latest?.endedAt ?? 0;
      let merged: boolean;
      let commitsAhead: number | null = null;
      try {
        if (branch.commit !== snapshot.branchCommits.get(branch.name)) {
          complete = false;
          continue;
        }
        merged = (await mergeVerdicts.resolveBranchVerdict(snapshot, branch.name, null, git)).merged;
        if (!merged && nowMs - endedAt >= unmergedHoldMs) commitsAhead = await mergeVerdicts.countCommitsAhead(snapshot, branch.name, git);
      } catch (error) {
        signal?.throwIfAborted();
        complete = false;
        log(`${LOG_PREFIX} 检查分支合并状态失败（${branch.name}）：${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (merged) {
        if (nowMs - endedAt >= mergedRetentionMs) {
          mergedEligible.push({ branch: branch.name, commit: branch.commit, endedAt });
        } else {
          mergedKept.push({ branch: branch.name, commit: branch.commit, endedAt });
        }
        continue;
      }
      if (nowMs - endedAt >= unmergedHoldMs) {
        held.push({
          kind: "git_branch",
          targetKey: `${project.projectId}:${branch.name}`,
          reason: "unmerged_ended_branch",
          label: branch.name,
          projectId: project.projectId,
          projectName: project.projectName,
          bytes: null,
          detectedAt: endedAt > 0 ? endedAt : nowMs,
          samplePaths: [],
          keptAt: null,
          workerId: latest?.workerId ?? null,
          repoFolder: project.repoFolder,
          branch: branch.name,
          commitsAhead,
        });
      }
    }

    if (mergedKept.length > maxMergedKept) {
      mergedKept.sort((a, b) => a.endedAt - b.endedAt || a.branch.localeCompare(b.branch));
      const excess = mergedKept.length - maxMergedKept;
      for (let i = 0; i < excess; i++) mergedEligible.push(mergedKept[i]!);
    }
    mergedEligible.sort((a, b) => a.endedAt - b.endedAt || a.branch.localeCompare(b.branch));

    return {
      kind: "scanned",
      complete,
      activeCount,
      mergedEligible,
      mergedTotalCount: mergedEligible.length + Math.min(mergedKept.length, maxMergedKept),
      held,
    };
  };

  const collect = async (quota: number): Promise<BranchCleanupResult> => {
    signal?.throwIfAborted();
    const groups = new Map<string, ManagedBranchProject[]>();
    for (const project of ledger.listActiveProjectRepos()) {
      const key = normalizedRepo(project.repoFolder);
      const projects = groups.get(key);
      if (projects) projects.push(project);
      else groups.set(key, [project]);
    }
    const incomplete = new Set<ProjectId>();
    const deleted: Array<{ repoFolder: string; branch: string }> = [];
    const held: HeldBranchResource[] = [];
    const repos: BranchRepoUsage[] = [];
    for (const projects of groups.values()) {
      const project = projects[0]!;
      await repoLock.run(project.repoFolder, async () => {
        const scan = await scanRepo(project, projects);
        if (scan.kind === "not_git_repo") return;
        if (scan.kind === "failed" || (scan.kind === "scanned" && !scan.complete)) {
          for (const p of projects) incomplete.add(p.projectId);
        }
        if (scan.kind !== "scanned") return;
        let removedInRepo = 0;
        for (const item of scan.mergedEligible) {
          if (quota <= 0) break;
          signal?.throwIfAborted();
          // Re-verify worker activity immediately before removing the branch.
          const currentRefs = workersFor(projects).filter((w) => w.branch === item.branch);
          if (isProtectedWorkerSet(currentRefs)) continue;
          try {
            await deleteLocalBranch(project.repoFolder, item.branch, item.commit, git);
            deleted.push({ repoFolder: project.repoFolder, branch: item.branch });
            removedInRepo++;
            quota--;
          } catch (error) {
            signal?.throwIfAborted();
            log(`${LOG_PREFIX} 删除已合并分支失败（${item.branch}）：${error instanceof Error ? error.message : String(error)}`);
          }
        }
        held.push(...scan.held);
        repos.push({
          projectId: project.projectId,
          projectName: project.projectName,
          repoFolder: project.repoFolder,
          activeCount: scan.activeCount,
          mergedCleanableCount: Math.max(0, scan.mergedTotalCount - removedInRepo),
          unmergedHeldCount: scan.held.length,
        });
      }, signal);
    }
    if (deleted.length) log(`${LOG_PREFIX} 已自动清理 ${deleted.length} 个已合并受管分支`);
    return { deleted, held, repos, complete: incomplete.size === 0, incompleteProjectIds: [...incomplete].sort((a, b) => a - b) };
  };

  return {
    async inspect() {
      const { held, repos, complete, incompleteProjectIds } = await collect(0);
      return { held, repos, complete, incompleteProjectIds };
    },
    runOnce: () => collect(batchLimit),
    discardBranch: (repoFolder, branch) => repoLock.run(repoFolder, async () => {
      if (!branch.startsWith(MANAGED_BRANCH_PREFIX) || branch === "main" || branch === "master" || branch === "HEAD") {
        throw new LedgerRequestError("invalid", `Refusing to delete non-managed or protected branch: ${branch}`);
      }
      const normTarget = normalizedRepo(repoFolder);
      const projects = ledger.listActiveProjectRepos().filter((p) => normalizedRepo(p.repoFolder) === normTarget);
      if (!projects.length) {
        throw new LedgerRequestError("invalid", `Repository is not managed by an active project: ${repoFolder}`);
      }
      const refs = workersFor(projects).filter((w) => w.branch === branch);
      if (isProtectedWorkerSet(refs)) {
        throw new LedgerRequestError("conflict", `Branch ${branch} is still used by an active Worker or Task Graph`);
      }
      const listed = await listLocalBranches(repoFolder, MANAGED_BRANCH_PREFIX, git);
      const found = listed.find((b) => b.name === branch);
      if (found === undefined) {
        throw new LedgerRequestError("not_found", `Managed branch ${branch} was not found`);
      }
      if (found.checkedOutPath !== null) {
        throw new LedgerRequestError("conflict", `Branch ${branch} is currently checked out in a worktree`);
      }
      await deleteLocalBranch(repoFolder, branch, found.commit, git);
    }, signal),
  };
}
