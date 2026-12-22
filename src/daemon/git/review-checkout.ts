import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeTask } from "../../shared/ledger.ts";
import { GIT_PROBE_TIMEOUT_MS } from "../../shared/limits.ts";
import type { WorktreeHandlerDeps } from "../handlers.ts";
import { runGitBackground } from "./git.ts";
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
  const status = await runGitBackground(worktreePath, ["status", "--porcelain", "--ignored"], { isolated: true, timeoutMs: GIT_PROBE_TIMEOUT_MS });
  if (status.code !== 0 || status.stdout || status.stderr || reviewCheckoutIdentity(worktreePath) !== identity) {
    throw new Error("审查目录已变化或无法核对");
  }
  deps.ledger.onWorktreeCreated(workerId, snapshot.sha, undefined, undefined, { sessionId: task.sessionId, generation: review.generation, snapshot });
}
