import type { HubCallContext } from "../../../shared/ledger.ts";
import type { ReviewStart, ReviewVersion } from "../../../shared/review.ts";
import type { Db } from "../../store/index.ts";
import type { StartProtection } from "../../../shared/worker-protection.ts";
import { reviewCheckoutIdentity } from "../../git/review-checkout.ts";
import { fail } from "../context.ts";
import type { WorkerDbRow } from "../rows.ts";
import type { WorkersCtx } from "./types.ts";

export function registerReviewIn(w: WorkersCtx, id: number, request: NonNullable<StartProtection["review"]>, context: HubCallContext) {
  const version = context.reviewPreflight;
  if (!context.dispatchScope || !version || version.branch !== request.branch || version.sha !== request.expectedCommit.toLowerCase() ||
      ("scope" in request && (request.scope === "local" ? version.remote !== null :
        version.remote?.name !== request.remote || version.pr?.url !== request.prUrl))) {
    throw fail("invalid", "缺少与请求匹配的审查预检结果");
  }
  w.db.run("INSERT INTO worker_review_requests(worker_id,preflight_json) VALUES(?,?)", id, JSON.stringify(version));
}

export function reviewRequestOf(w: WorkersCtx, id: number) {
  const row = w.db.get<{ preflight_json: string; checkout_identity: string | null }>(
    "SELECT preflight_json,checkout_identity FROM worker_review_requests WHERE worker_id=?", id);
  if (!row) throw new Error("缺少独立审查的请求记录");
  return { preflight: JSON.parse(row.preflight_json) as ReviewVersion, identity: row.checkout_identity };
}

export function reviewStart(db: Db, id: number): ReviewStart {
  const row = db.get<{ preflight_json: string; start_snapshot_json: string | null; failure_reason: string | null }>(
    "SELECT preflight_json,start_snapshot_json,failure_reason FROM worker_review_requests WHERE worker_id=?", id);
  if (!row) throw new Error("缺少独立审查的请求记录");
  return {
    preflight: JSON.parse(row.preflight_json) as ReviewVersion,
    snapshot: row.start_snapshot_json ? JSON.parse(row.start_snapshot_json) as ReviewVersion : null,
    failure: row.failure_reason,
  };
}

export function recordReviewCheckout(w: WorkersCtx, workerId: number, path: string, identity: string): boolean {
  return w.write(() => w.db.run(
    `UPDATE worker_review_requests SET checkout_identity=? WHERE worker_id=? AND checkout_identity IS NULL
     AND EXISTS(SELECT 1 FROM workers WHERE id=? AND worktree_path=? AND base_commit IS NULL)`,
    identity, workerId, workerId, path).changes === 1);
}

export function commitReviewIn(w: WorkersCtx, worker: WorkerDbRow, base: string, snapshot?: ReviewVersion) {
  const { preflight, identity } = reviewRequestOf(w, worker.id);
  if (!snapshot || !identity || base !== preflight.sha || snapshot.sha !== base || snapshot.branch !== preflight.branch ||
      !worker.worktree_path || reviewCheckoutIdentity(worker.worktree_path) !== identity) {
    throw new Error("缺少与审查目标匹配的检出证据");
  }
  w.db.run("UPDATE worker_review_requests SET start_snapshot_json=? WHERE worker_id=?", JSON.stringify(snapshot), worker.id);
  w.db.run("UPDATE workers SET review_json=json_set(review_json,'$.snapshot',json(?)) WHERE id=?", JSON.stringify(snapshot), worker.id);
  return snapshot;
}
