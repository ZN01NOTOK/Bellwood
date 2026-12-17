import { LedgerRequestError } from "../../../shared/ledger.ts";
import { parseReviewTarget, reviewShaMatches, type ReviewTarget } from "../../../shared/review.ts";
import type { Db } from "../../store/index.ts";
import { lastWorkerIdOf } from "./rows.ts";
import type { TaskNodeDbRow } from "./types.ts";
import { resolveReviewPlan, upstreamDeliveredCommit, type PlanInput } from "./workspace.ts";

export function reviewTargetOfStep(db: Db, node: TaskNodeDbRow): ReviewTarget | null {
  const workerId = lastWorkerIdOf(node);
  if (workerId === null) return null;
  const row = db.get<{ review_json: string | null }>("SELECT review_json FROM workers WHERE id = ?", workerId);
  return parseReviewTarget(row?.review_json ?? null);
}

export function reviewDeliveryProblem(db: Db, input: PlanInput, review: ReviewTarget | null): string | null {
  const snapshot = review?.snapshot;
  if (review === null || snapshot == null) return "这一步没有可以核对的审查记录";
  let branch: string;
  try {
    branch = resolveReviewPlan(db, input).branch;
  } catch (error) {
    if (error instanceof LedgerRequestError) return error.message;
    throw error;
  }
  if (review.branch !== branch) return `被审分支已从 ${review.branch} 改为 ${branch}`;
  const current = upstreamDeliveredCommit(input, db);
  const expected = snapshot.expectedDeliveryCommit;
  if (current === null) return expected == null ? null : `原来交付的提交 ${expected} 已不再对应被审分支 ${branch}`;
  if (reviewShaMatches(current, snapshot.sha)) return null;
  if (expected === undefined) return `旧审查记录只保存了实际核对的提交 ${snapshot.sha}，无法确认它包含当前交付提交 ${current}`;
  if (expected === null) return `开审时没有记录交付提交，现已记录 ${current}，原审查核对的是 ${snapshot.sha}`;
  if (reviewShaMatches(current, expected) || reviewShaMatches(expected, current)) return null;
  return `被审分支 ${branch} 记录的交付提交已从 ${expected} 改为 ${current}，原审查针对的是 ${snapshot.sha}`;
}
