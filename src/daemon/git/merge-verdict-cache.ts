// Invariant: merge verdicts are keyed by immutable (normalizedRepo, commitSha, targetsKey) tuples inside a bounded LRUCache, and failed git probes are never cached.
import { LRUCache } from "lru-cache";
import { BRANCH_VERDICT_CACHE_MAX } from "../../shared/limits.ts";
import { normalizedRepo } from "./repo-lock.ts";
import { countCommitsAheadOfMain, listBranchesMergedInto, squashMergedCommit } from "./branches.ts";
import { failedGit, GitError, isCommitMergedIntoTargets, isPlainNonGitDirectory, MAIN_TARGET_REFS, runGitBackground, type GitOptions } from "./git.ts";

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
export function createMergeVerdictCache(options?: MergeVerdictCacheOptions): MergeVerdictCache {
  interface Entry {
    ancestry?: boolean;
    squash?: boolean;
    ahead?: number;
  }
  const entries = new LRUCache<string, Entry>({ max: options?.max ?? BRANCH_VERDICT_CACHE_MAX });
  const keyFor = (snapshot: RepoMergeSnapshot, commit: string) => `${snapshot.normalizedRepo}\0${commit}\0${snapshot.targetsKey}`;
  return {
    get size() { return entries.size; },
    async snapshotRepo(repoFolder, git) {
      const run = await runGitBackground(repoFolder, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", ...MAIN_TARGET_REFS], git);
      if (isPlainNonGitDirectory(repoFolder, run)) throw new GitError("not_a_repo", run.stderr);
      if (run.code !== 0) throw failedGit("git for-each-ref", run);
      const branchCommits = new Map<string, string>();
      const targets = new Set<string>();
      for (const line of run.stdout.trim().split("\n")) {
        const [ref, commit] = line.split(" ");
        if (!ref || !commit) continue;
        if (ref.startsWith("refs/heads/")) branchCommits.set(ref.slice("refs/heads/".length), commit);
        if (MAIN_TARGET_REFS.some((target) => target === ref)) targets.add(commit);
      }
      const targetCommits = [...targets];
      const mergedBranches = await listBranchesMergedInto(repoFolder, targetCommits, branchCommits, git);
      return { repoFolder, normalizedRepo: normalizedRepo(repoFolder), targetCommits, targetsKey: targetCommits.join(","), branchCommits, mergedBranches };
    },
    async resolveBranchVerdict(snapshot, branch, baseCommit, git = {}) {
      const commit = snapshot.branchCommits.get(branch);
      if (!commit || commit === baseCommit) return { merged: false, squashMerged: false };
      if (snapshot.mergedBranches.has(branch)) return { merged: true, squashMerged: false };
      const key = keyFor(snapshot, commit);
      let squash = entries.get(key)?.squash;
      if (squash === undefined) {
        squash = await squashMergedCommit(snapshot.repoFolder, `refs/heads/${branch}`, commit, snapshot.targetCommits, git);
        entries.set(key, { ...entries.get(key), squash });
      }
      return { merged: squash, squashMerged: squash };
    },
    async isCommitMerged(snapshot, commit, git) {
      if (snapshot.targetCommits.includes(commit)) return true;
      const key = keyFor(snapshot, commit);
      const cached = entries.get(key)?.ancestry;
      if (cached !== undefined) return cached;
      const ancestry = await isCommitMergedIntoTargets(snapshot.repoFolder, commit, snapshot.targetCommits, git);
      entries.set(key, { ...entries.get(key), ancestry });
      return ancestry;
    },
    async countCommitsAhead(snapshot, branch, git) {
      const commit = snapshot.branchCommits.get(branch);
      const target = snapshot.targetCommits[0];
      if (!commit || !target) return null;
      const key = keyFor(snapshot, commit);
      const cached = entries.get(key)?.ahead;
      if (cached !== undefined) return cached;
      const ahead = await countCommitsAheadOfMain(snapshot.repoFolder, { commit, target }, git);
      if (ahead !== null) entries.set(key, { ...entries.get(key), ahead });
      return ahead;
    },
  };
}

export function roundSnapshots(cache: MergeVerdictCache, git: GitOptions) {
  const snapshots = new Map<string, RepoMergeSnapshot>();
  return async (folder: string) => {
    const key = normalizedRepo(folder);
    let snapshot = snapshots.get(key);
    if (!snapshot) {
      snapshot = await cache.snapshotRepo(folder, git);
      snapshots.set(key, snapshot);
    }
    return snapshot;
  };
}
