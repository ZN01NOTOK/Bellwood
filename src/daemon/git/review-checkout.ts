import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeTask } from "../../shared/ledger.ts";
import type { ReviewWorkspace } from "../../shared/review.ts";
import { GIT_PROBE_TIMEOUT_MS } from "../../shared/limits.ts";
import type { WorktreeHandlerDeps } from "../handlers.ts";
import { gitCommonDir, rejectReviewFilters, resolveCommit, runGitBackground } from "./git.ts";
import { requireReviewMatch, verifyReviewRefs, verifyReviewTarget } from "./review-target.ts";

export function reviewCheckoutIdentity(path: string): string | null {
  try {
    const root = lstatSync(path, { bigint: true });
    const link = lstatSync(join(path, ".git"), { bigint: true });
    if (!root.isDirectory() || !link.isFile() || !root.ino || !link.ino) return null;
    return JSON.stringify([realpathSync.native(path), ...[root, link].map(s => `${s.dev}:${s.ino}:${s.birthtimeNs}`)]);
  } catch {
    return null;
  }
}

type Review = NonNullable<Extract<WorktreeTask["checkout"], { kind: "review" }>["independent"]>;

export async function assertReviewWorkspace(target: ReviewWorkspace, cwd: string, signal?: AbortSignal) {
  const { path, sha, repo, identity } = target;
  if (path !== cwd || reviewCheckoutIdentity(path) !== identity) throw new Error("审查目录已被替换或不属于当前会话");
  const probe = { isolated: true, timeoutMs: GIT_PROBE_TIMEOUT_MS, signal };
  await rejectReviewFilters(path, signal);
  const status = await runGitBackground(path, ["status", "--porcelain", "--ignored", "--untracked-files=all"], probe);
  if (status.code !== 0 || status.stdout || status.stderr) throw new Error("审查目录有改动或无法确认干净");
  if (await gitCommonDir(repo, probe) !== await gitCommonDir(path, probe)) throw new Error("审查目录所属仓库已变化");
  const symbolic = await runGitBackground(path, ["symbolic-ref", "-q", "HEAD"], probe);
  if (symbolic.code !== 1 || await resolveCommit(path, "HEAD", probe) !== sha || reviewCheckoutIdentity(path) !== identity) {
    throw new Error(`审查目录必须保持 detached HEAD，提交为 ${sha}`);
  }
}

export async function openReviewCheckout(
  deps: WorktreeHandlerDeps, task: WorktreeTask, review: Review,
  placement: { worktreePath: string; prepareDir?: (path: string) => void | Promise<void> },
) {
  const { workerId, repo } = task;
  const { worktreePath } = placement;
  const { preflight } = review;
  requireReviewMatch(await verifyReviewRefs(repo, preflight));
  let identity = review.identity;
  if (!identity) {
    const result = await deps.addWorktree({
      ...placement, repoFolder: repo, branch: null, base: preflight.sha, freshReview: true,
    });
    identity = reviewCheckoutIdentity(worktreePath);
    if (!result.created || result.baseCommit !== preflight.sha || !identity ||
        !deps.ledger.recordReviewCheckout?.(workerId, worktreePath, identity)) {
      throw new Error("无法确认审查目录归属");
    }
  }
  if (reviewCheckoutIdentity(worktreePath) !== identity) throw new Error("审查目录已被替换");
  const snapshot = requireReviewMatch(await verifyReviewTarget(repo, worktreePath, preflight));
  await assertReviewWorkspace({ repo, path: worktreePath, sha: snapshot.sha, identity }, worktreePath, deps.shutdownSignal);
  deps.ledger.onWorktreeCreated(workerId, snapshot.sha, undefined, undefined, { sessionId: task.sessionId, generation: review.generation, snapshot });
}
