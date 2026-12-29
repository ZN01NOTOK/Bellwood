import type { Message } from "../../shared/domain.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import type { ReviewEvidence, ReviewFact } from "../../shared/review.ts";
import type { Db } from "../store/index.ts";
import type { LedgerContext, Pending } from "./context.ts";
import type { LedgerSessions } from "./sessions.ts";
import { enqueueSystemWakeupIn } from "./system-wakeups.ts";

const LATER_RESULT = "EXISTS(SELECT 1 FROM worker_review_results n WHERE n.worker_id=r.worker_id AND n.pm_message_id>r.pm_message_id)";
const REPLACED = `(json_extract(r.evidence_json,'$.replaced')=1 OR ${LATER_RESULT}
  OR EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=w.worker_conversation_id AND m.sender IN ('pm','user') AND m.id>r.input_revision)
  OR EXISTS(SELECT 1 FROM turns t WHERE t.conversation_id=w.worker_conversation_id AND t.id>r.turn_id)
  OR EXISTS(SELECT 1 FROM agent_sessions s WHERE s.conversation_id=w.worker_conversation_id AND s.generation>r.generation))`;
const RESULT = "FROM worker_review_results r JOIN workers w ON w.id=r.worker_id WHERE r.pm_message_id=?";

/** A later input, turn, session or report replaces a result. Ending the Worker does not. */
export function reviewReplaced(db: Db, pmMessageId: number): boolean {
  return db.get(`SELECT 1 ${RESULT} AND ${REPLACED}`, pmMessageId) !== undefined;
}

/** Only a later report or PM message may leave a replaced result unannounced; otherwise the PM would keep waiting for it. */
export function reviewMovedOn(db: Db, pmMessageId: number, since?: number): boolean {
  return db.get(`SELECT 1 ${RESULT} AND (${LATER_RESULT}
    OR EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=w.worker_conversation_id AND m.sender='pm' AND m.id>coalesce(?,r.input_revision)))`,
  pmMessageId, since ?? null) !== undefined;
}

export function currentReviewFact<T extends ReviewFact>(db: Db, fact: T, pmMessageId: number): T {
  return fact.verification === "verified" && reviewReplaced(db, pmMessageId) ? { ...fact, replaced: true } : fact;
}

/** Retention deletes the inputs and turns that prove a replacement, so their answer is kept with the result first. */
export function keepReplacedReviewsIn(db: Db, workerId: number): void {
  db.run(`UPDATE worker_review_results SET evidence_json=json_set(evidence_json,'$.replaced',json('true'))
    WHERE json_extract(evidence_json,'$.verification')='verified' AND pm_message_id IN
      (SELECT r.pm_message_id FROM worker_review_results r JOIN workers w ON w.id=r.worker_id WHERE r.worker_id=? AND ${REPLACED})`, workerId);
}

/** A dropped notice needs a substitute unless the PM moved on; a turn already handling it always does, or that turn would be lost. */
export function wakeForReplacedReviewIn(
  ctx: Pick<LedgerContext, "db" | "now" | "enqueue" | "workerExit">, p: Pending, currentSession: LedgerSessions["currentSession"], notice: Message,
): void {
  const row = ctx.db.get<{ worker_id: number; title: string; evidence_json: string }>(
    `SELECT w.id worker_id,w.title,r.evidence_json ${RESULT} AND json_extract(r.evidence_json,'$.verification')='verified' AND ${REPLACED}`, notice.id);
  if (!row) return;
  const taken = notice.status === "processing" || ctx.db.get(
    "SELECT 1 FROM turn_inputs WHERE message_id=? AND taken_at IS NOT NULL", notice.id);
  if (!taken && reviewMovedOn(ctx.db, notice.id)) return;
  const session = currentSession(notice.conversationId);
  if (!session) return;
  const { sha, reportedVerdict } = JSON.parse(row.evidence_json) as ReviewEvidence;
  const show = `${HUB_COMMAND} worker show ${row.worker_id}`;
  enqueueSystemWakeupIn(ctx, p, session, {
    conversationId: notice.conversationId, source: "worker_review", ref: String(notice.id),
    text: `【Worker #${row.worker_id}（${row.title}）的审查结论已不适用】它对 ${sha} 的结论 ${reportedVerdict} 核验成功后，又有新的输入、会话或报告，不能再当作当前结论。` +
      `原报告仍可用 ${show} --report 查看，最新状态用 ${show} 查看。需要当前结论时，请让它重新汇报或重新派一次审查。`,
  });
}
