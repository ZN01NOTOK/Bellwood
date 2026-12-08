import { existsSync } from "node:fs";
import type { UpstreamGitNav } from "../../shared/handoff-nav.ts";
import type { WorkerHandoffNavSourceTarget } from "../../shared/ledger.ts";
import { GIT_PROBE_TIMEOUT_MS, HANDOFF_NAV_FILES_MAX } from "../../shared/limits.ts";
import { isAncestorCommit, probeDiffNumstat, probeUncommittedCount, resolveCommit, type GitOptions } from "./git.ts";

const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;

function shortSha(sha: string): string {
  return sha.slice(0, 8);
}

async function resolveHeadSha(
  gitDir: string,
  source: WorkerHandoffNavSourceTarget,
  options: GitOptions,
): Promise<string | null> {
  if (source.branch) {
    const byBranch = await resolveCommit(gitDir, `refs/heads/${source.branch}`, options);
    if (byBranch !== null) return byBranch;
  }
  if (source.worktreePath && existsSync(source.worktreePath)) {
    const byWorktree = await resolveCommit(source.worktreePath, "HEAD", options);
    if (byWorktree !== null) return byWorktree;
  }
  if (source.recordedHead && HEX_SHA_RE.test(source.recordedHead.trim())) {
    return resolveCommit(gitDir, source.recordedHead.trim(), options);
  }
  return null;
}

async function resolveBranchBaseSha(
  gitDir: string,
  baseCommit: string | null,
  options: GitOptions,
): Promise<string | null> {
  if (baseCommit && HEX_SHA_RE.test(baseCommit.trim())) {
    const resolved = await resolveCommit(gitDir, baseCommit.trim(), options);
    if (resolved !== null) return resolved;
  }
  return resolveCommit(gitDir, "HEAD", options);
}

export async function probeHandoffGitNav(
  repoFolder: string | null,
  source: WorkerHandoffNavSourceTarget,
  options: GitOptions = {},
): Promise<UpstreamGitNav | null> {
  if (options.signal?.aborted) return null;
  if (!source.branch && !source.worktreePath && !source.recordedHead) return null;
  const gitDir =
    repoFolder && existsSync(repoFolder)
      ? repoFolder
      : source.worktreePath && existsSync(source.worktreePath)
        ? source.worktreePath
        : null;
  if (gitDir === null) return null;

  const gitOpts: GitOptions = {
    timeoutMs: options.timeoutMs ?? GIT_PROBE_TIMEOUT_MS,
    ...(options.signal ? { signal: options.signal } : {}),
  };

  try {
    const [headSha, branchBaseSha] = await Promise.all([
      resolveHeadSha(gitDir, source, gitOpts),
      resolveBranchBaseSha(gitDir, source.baseCommit, gitOpts),
    ]);
    if (headSha === null || branchBaseSha === null || options.signal?.aborted) return null;

    let scope: UpstreamGitNav["scope"] = "branch";
    let baseSha = branchBaseSha;
    if (source.isReviewStep && source.prevVerifiedSha && HEX_SHA_RE.test(source.prevVerifiedSha.trim())) {
      const prevSha = await resolveCommit(gitDir, source.prevVerifiedSha.trim(), gitOpts);
      if (
        prevSha !== null &&
        prevSha !== headSha &&
        (await isAncestorCommit(gitDir, prevSha, headSha, gitOpts))
      ) {
        scope = "since_last_review";
        baseSha = prevSha;
      }
    }

    if (options.signal?.aborted) return null;
    const [diffStats, uncommittedCount] = await Promise.all([
      probeDiffNumstat(gitDir, "", { ...gitOpts, range: { from: baseSha, to: headSha } }),
      source.worktreePath ? probeUncommittedCount(source.worktreePath, gitOpts) : Promise.resolve(0),
    ]);
    if (diffStats === null) return null;

    let totalAdded = 0;
    let totalDeleted = 0;
    for (const item of diffStats) {
      totalAdded += item.added ?? 0;
      totalDeleted += item.deleted ?? 0;
    }
    const sorted = [...diffStats].sort(
      (a, b) => (b.added ?? 0) + (b.deleted ?? 0) - ((a.added ?? 0) + (a.deleted ?? 0)) || a.file.localeCompare(b.file),
    );
    return {
      range: `${shortSha(baseSha)}..${shortSha(headSha)}`,
      scope,
      baseSha,
      headSha,
      ...(scope === "since_last_review" ? { branchBaseSha } : {}),
      files: sorted.slice(0, HANDOFF_NAV_FILES_MAX),
      totalFiles: diffStats.length,
      totalAdded,
      totalDeleted,
      uncommittedCount,
    };
  } catch {
    return null;
  }
}
