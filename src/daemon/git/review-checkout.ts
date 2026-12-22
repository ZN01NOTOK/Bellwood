import { compareReviewCheckout, reviewCheckoutIdentity } from "./review-registration.ts";
import type { WorktreeTask } from "../../shared/ledger.ts";
import type { ReviewWorkspace, ReviewCheck, ReviewVersion } from "../../shared/review.ts";
import { GIT_PROBE_TIMEOUT_MS } from "../../shared/limits.ts";
import type { WorktreeHandlerDeps } from "../handlers.ts";
import { failedGit, gitCommonDir, rejectReviewFilters, resolveCommit, runGitBackground } from "./git.ts";
import { requireReviewMatch, verifyReviewRefs, verifyReviewTarget } from "./review-target.ts";
export { reviewCheckoutIdentity };

type Review = NonNullable<Extract<WorktreeTask["checkout"], { kind: "review" }>["independent"]>;

/** Thrown only when the checkout is known to differ. Every other failure means the check itself had no answer. */
class CheckoutChangedError extends Error {}

function assertSameCheckout(path: string, identity: string) {
  const state = compareReviewCheckout(path, identity);
  if (state === "changed") throw new CheckoutChangedError("审查目录已被替换或不属于当前会话");
  if (state === "unknown") throw new Error("无法读取审查目录，不能确认它是否属于当前会话");
}

export async function assertReviewWorkspace(target: ReviewWorkspace, cwd: string, signal?: AbortSignal) {
  const { path, sha, repo, identity } = target;
  if (path !== cwd) throw new CheckoutChangedError("审查目录已被替换或不属于当前会话");
  assertSameCheckout(path, identity);
  const probe = { isolated: true, timeoutMs: GIT_PROBE_TIMEOUT_MS, signal };
  await rejectReviewFilters(path, signal);
  const status = await runGitBackground(path, ["status", "--porcelain", "--ignored", "--untracked-files=all"], probe);
  if (status.code !== 0) throw failedGit("git status", status);
  if (status.stdout) throw new CheckoutChangedError("审查目录有改动");
  // Git exits 0 after skipping a folder it could not read, so a warning alone proves neither clean nor changed.
  if (status.stderr) throw failedGit("git status", status);
  if (await gitCommonDir(repo, probe) !== await gitCommonDir(path, probe)) throw new CheckoutChangedError("审查目录所属仓库已变化");
  const symbolic = await runGitBackground(path, ["symbolic-ref", "-q", "HEAD"], probe);
  if (symbolic.code !== 0 && symbolic.code !== 1) throw failedGit("git symbolic-ref", symbolic);
  const head = await resolveCommit(path, "HEAD", probe);
  if (symbolic.code === 1 && head === null) throw new Error("无法读取审查目录的当前提交");
  assertSameCheckout(path, identity);
  if (symbolic.code === 0 || head !== sha) throw new CheckoutChangedError(`审查目录必须保持 detached HEAD，提交为 ${sha}`);
}

export async function openReviewCheckout(
  deps: WorktreeHandlerDeps, task: WorktreeTask, review: Review,
  placement: { worktreePath: string; prepareDir?: (path: string) => void | Promise<void> },
) {
  const { workerId, repo } = task;
  const { worktreePath } = placement;
  const { preflight } = review;
  const signal = deps.shutdownSignal;
  signal?.throwIfAborted();
  const initial = await verifyReviewRefs(repo, preflight, signal);
  requireReviewMatch(initial);
  signal?.throwIfAborted();
  let identity = review.identity;
  if (!identity) {
    const result = await deps.addWorktree({
      ...placement, repoFolder: repo, branch: null, base: preflight.sha, freshReview: true, signal,
    });
    identity = reviewCheckoutIdentity(worktreePath);
    if (!result.created || result.baseCommit !== preflight.sha || !identity || identity !== result.reviewIdentity ||
        !deps.ledger.recordReviewCheckout?.(workerId, worktreePath, identity)) {
      throw new Error("无法确认审查目录归属");
    }
  }
  assertSameCheckout(worktreePath, identity);
  signal?.throwIfAborted();
  const snapshot = requireReviewMatch(await verifyReviewTarget(repo, worktreePath, preflight, signal));
  await assertReviewWorkspace({ repo, path: worktreePath, sha: snapshot.sha, identity }, worktreePath, signal);
  signal?.throwIfAborted();
  deps.ledger.onWorktreeCreated(workerId, snapshot.sha, undefined, undefined, { sessionId: task.sessionId, generation: review.generation, snapshot });
}

export async function checkReviewCheckout(
  repo: string, target: { path: string; identity: string; version: ReviewVersion }, signal?: AbortSignal,
): Promise<ReviewCheck> {
  const { path, identity, version } = target;
  const owned = compareReviewCheckout(path, identity);
  if (owned !== "same") return { state: owned === "changed" ? "invalid" : "unavailable", reason: "checkout" };
  const check = await verifyReviewTarget(repo, path, version, signal);
  if (check.state !== "matched") return check;
  try {
    await assertReviewWorkspace({ path, repo, identity, sha: version.sha }, path, signal);
  } catch (error) {
    if (signal?.aborted && error === signal.reason) throw error;
    return { state: error instanceof CheckoutChangedError ? "invalid" : "unavailable", reason: "checkout" };
  }
  return check;
}
