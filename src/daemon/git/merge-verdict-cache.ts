// Invariant: merge verdicts are keyed by immutable (normalizedRepo, commitSha, targetsKey) tuples inside a bounded LRUCache, and failed git probes are never cached.
import type { GitOptions } from "./git.ts";

export interface RepoMergeSnapshot {
  readonly repoFolder: string;
  readonly normalizedRepo: string;
  readonly targetCommits: readonly string[];
  readonly targetsKey: string;
  readonly branchCommits: ReadonlyMap<string, string>;
  readonly mergedBranches: ReadonlySet<string>;
}

export interface BranchMergeVerdict {
  readonly merged: boolean;
  readonly squashMerged: boolean;
}

export interface MergeVerdictCacheOptions {
  readonly max?: number;
}

export interface MergeVerdictCache {
  readonly size: number;

  /**
   * Precondition: repoFolder is a candidate project repository folder.
   * Postcondition: resolves all local refs/heads/* branch tips and MAIN_TARGET_REFS commits in one git for-each-ref call, then computes ancestry-merged branches once per distinct target commit; throws GitError("not_a_repo") for plain non-git directories and GitError("git_failed" | "timeout") for corrupt/missing/unreadable repositories.
   */
  snapshotRepo(repoFolder: string, options?: GitOptions): Promise<RepoMergeSnapshot>;

  /**
   * Precondition: snapshot was produced by snapshotRepo for the target repository in the current round.
   * Postcondition: returns merged/squashMerged status for branch using snapshot data and the bounded commit-keyed LRU cache (returning unmerged immediately when branch is absent or equals baseCommit, and ancestry-merged without extra git calls); never caches thrown errors or timeouts.
   */
  resolveBranchVerdict(
    snapshot: RepoMergeSnapshot,
    branch: string,
    baseCommit: string | null,
    options?: GitOptions,
  ): Promise<BranchMergeVerdict>;

  /**
   * Precondition: snapshot was produced by snapshotRepo for the target repository in the current round and commit is a full commit SHA.
   * Postcondition: returns true if commit is in snapshot.targetCommits or an ancestor of any target commit, caching the result by (normalizedRepo, commit, targetsKey) without caching thrown errors or timeouts.
   */
  isCommitMerged(snapshot: RepoMergeSnapshot, commit: string, options?: GitOptions): Promise<boolean>;

  /**
   * Precondition: snapshot was produced by snapshotRepo for the target repository in the current round.
   * Postcondition: returns the commit count ahead of the primary main target for branch (or null if unavailable), caching by (normalizedRepo, branchCommit, targetsKey) without caching thrown errors.
   */
  countCommitsAhead(snapshot: RepoMergeSnapshot, branch: string, options?: GitOptions): Promise<number | null>;
}

/**
 * Precondition: options.max, when provided, is a positive integer (defaulting to BRANCH_VERDICT_CACHE_MAX).
 * Postcondition: returns a bounded, commit-keyed MergeVerdictCache shared by worktree and branch cleanup.
 */
export function createMergeVerdictCache(_options?: MergeVerdictCacheOptions): MergeVerdictCache {
  throw new Error("Not implemented");
}
