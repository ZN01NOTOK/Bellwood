import type { ReviewVerifyParams } from "../../../shared/actions.ts";
import type { AgentSessionRow, WorkerLineStatus, WorkerMessageMeta } from "../../../shared/domain.ts";
import { MAX_NODE_ARTIFACT_COMMIT_CHARS } from "../../../shared/limits.ts";
import { reviewFactText, type ReviewCheck, type ReviewEvidence, type ReviewFact } from "../../../shared/review.ts";
import { workerReportHeader, type ParsedWorkerReport } from "../../../shared/worker.ts";
import type { Db } from "../../store/index.ts";
import type { Pending } from "../context.ts";
import { currentReviewFact, reviewMovedOn, reviewReplaced } from "../review-currency.ts";
import { toMessage, type MessageDbRow, type WorkerDbRow } from "../rows.ts";
import { currentGroup } from "../task-groups.ts";
import { renewEndState } from "../worker-result.ts";
import { mainFolderOf, workerSession } from "./ctx.ts";
import { insertLine } from "./lines.ts";
import { reviewRequestOf, reviewStart } from "./review-start.ts";
import { workerTriggerIn } from "./trigger-events.ts";
import type { WorkersCtx } from "./types.ts";

type ResultRow = { pm_message_id: number; evidence_json: string };

function inputRevision(db: Db, worker: WorkerDbRow) {
  return db.get<{ id: number }>(
    "SELECT id FROM messages WHERE conversation_id=? AND sender IN ('pm','user') ORDER BY id DESC LIMIT 1", worker.worker_conversation_id,
  )?.id ?? 0;
}

function sourceTurn(db: Db, session: AgentSessionRow, source: number | null) {
  return db.get<{ id: number; outcome: string }>(
    "SELECT id,outcome FROM turns WHERE session_id=? AND reply_message_id=? ORDER BY id DESC LIMIT 1", session.id, source);
}

/** A queued input can be read after a report with a higher id, so only its recorded place in the turn proves the report covers it. */
function hasUncoveredInput(db: Db, worker: WorkerDbRow, turnId: number, source: number | null): boolean {
  return db.get(
    `SELECT 1 FROM turn_inputs i JOIN messages m ON m.id=i.message_id
      WHERE i.turn_id=? AND m.sender IN ('pm','user') AND coalesce(i.after_message_id>=?,1)
     UNION ALL
     SELECT 1 FROM messages WHERE conversation_id=? AND sender IN ('pm','user') AND status IN ('queued','delivered','processing') LIMIT 1`,
    turnId, source, worker.worker_conversation_id,
  ) !== undefined;
}

function invalidReason(parsed: ParsedWorkerReport, sha: string, incomplete: boolean) {
  if (incomplete) return "本轮中断、已被替代或仍有待处理输入";
  if (parsed.kind !== "ok") return "汇报格式无效";
  if (parsed.report.status !== "done" || parsed.report.deviation) return "审查未完成或存在偏离";
  if (!parsed.report.verdict) return "缺少有效的审查结论";
  if (parsed.report.verifiedCommit !== sha) return "验证提交须与检出的完整提交号一致";
  return null;
}

export function insertReviewReportIn(w: WorkersCtx, p: Pending, worker: WorkerDbRow, input: {
  turnMessageId: number; source: number | null; status: WorkerLineStatus; summary: string; prUrl: string | null;
  parsed: ParsedWorkerReport; body: string; incomplete: boolean;
}) {
  const { db } = w;
  const { source, turnMessageId, status, summary, parsed, body, prUrl } = input;
  if (source !== null && db.get("SELECT 1 FROM worker_review_results WHERE worker_id=? AND report_message_id=?", worker.id, source)) return;
  const session = workerSession(w, worker);
  const turn = sourceTurn(db, session, source);
  const revision = inputRevision(db, worker);
  const group = currentGroup(db, worker.id) ?? null;
  const sha = worker.base_commit!;
  const incomplete = input.incomplete || turn?.outcome !== "ok" || revision > turnMessageId || hasUncoveredInput(db, worker, turn.id, source);
  const reason = invalidReason(parsed, sha, incomplete);
  const fact: ReviewFact = { sha, verification: reason ? "invalid" : "pending", reason, checkedAt: null };
  const verdict = parsed.kind === "ok" ? parsed.report.verdict : null;
  const commit = parsed.kind === "ok" ? parsed.report.verifiedCommit : null;
  const reportedCommit = commit && commit.length <= MAX_NODE_ARTIFACT_COMMIT_CHARS ? commit : null;
  const pmMessageId = insertLine(w, p, worker, {
    event: "report", turnMessageId, status, summary, prUrl,
    deliver: `${reviewFactText(fact, verdict)}\n\n${body}`, wakePm: !!reason,
    reportMeta: { taskGroupAtReport: group, turnMessageId, sourceMessageId: source, reportedCommit, reportedVerdict: verdict, reviewFact: fact },
  });
  if (pmMessageId === undefined) return;
  const evidence: ReviewEvidence = {
    ...fact, reportedStatus: status, reportedVerdict: verdict, reportedCommit, reportedAt: w.now(),
    pmMessageId, sourceMessageId: source, turnId: turn?.id ?? null, groupAtReport: group?.id ?? null,
  };
  db.run(`INSERT INTO worker_review_results
    (pm_message_id,worker_id,report_message_id,turn_message_id,turn_id,session_id,generation,input_revision,evidence_json)
    VALUES(?,?,?,?,?,?,?,?,?)`, pmMessageId, worker.id, source, turnMessageId, evidence.turnId, session.id, session.generation, revision, JSON.stringify(evidence));
  if (reason === null && source !== null) {
    w.enqueue(p, { type: "review.verify", params: { workerId: worker.id, turnMessageId, reportMessageId: source } });
  }
}

export function reviewEvidence(db: Db, id: number, pmMessageId?: number) {
  const row = db.get<{ evidence_json: string }>(
    `SELECT evidence_json FROM worker_review_results WHERE worker_id=? AND (? IS NULL OR pm_message_id=?) ORDER BY pm_message_id DESC LIMIT 1`,
    id, pmMessageId ?? null, pmMessageId ?? null);
  if (!row) return undefined;
  const evidence = JSON.parse(row.evidence_json) as ReviewEvidence;
  return currentReviewFact(db, evidence, evidence.pmMessageId);
}

const pending = "json_extract(evidence_json,'$.verification')='pending'";
export function pendingVerification(db: Db, id: number) {
  return !!db.get(`SELECT 1 FROM worker_review_results WHERE worker_id=? AND ${pending} LIMIT 1`, id);
}

function findPending(db: Db, params: ReviewVerifyParams) {
  return db.get<ResultRow>(
    `SELECT pm_message_id,evidence_json FROM worker_review_results WHERE worker_id=? AND report_message_id=? AND turn_message_id=? AND ${pending}`,
    params.workerId, params.reportMessageId, params.turnMessageId);
}

export function independentVerifyTask(w: WorkersCtx, worker: WorkerDbRow, params?: ReviewVerifyParams) {
  if (!params || worker.id !== params.workerId || !findPending(w.db, params)) return null;
  const { snapshot } = reviewStart(w.db, worker.id);
  const { identity } = reviewRequestOf(w, worker.id);
  if (!snapshot || !identity || !worker.worktree_path || !worker.project_id) throw new Error("缺少开审证据");
  return {
    repo: mainFolderOf(w, worker.project_id), branch: snapshot.branch, snapshot,
    independent: { path: worker.worktree_path, identity, version: snapshot },
  };
}

function publishReviewIn(w: WorkersCtx, p: Pending, worker: WorkerDbRow, id: number, fact: ReviewFact, wake: boolean) {
  const row = w.db.get<MessageDbRow>("SELECT * FROM messages WHERE id=? AND conversation_id=? AND worker_id=?", id, worker.pm_conversation_id, worker.id);
  if (!row) return;
  const meta = JSON.parse(row.meta!) as WorkerMessageMeta;
  const header = workerReportHeader(worker.id, meta.title);
  const prefix = header + "\n\n" + reviewFactText(meta.reviewFact!, meta.reportedVerdict);
  if (!row.text.startsWith(prefix)) throw new Error("待核验的原报告已变化");
  const text = header + "\n\n" + reviewFactText(fact, meta.reportedVerdict) + row.text.slice(prefix.length);
  const session = wake && !w.persona.isPmArchived(worker.pm_id) ? w.sessions.currentSession(worker.pm_conversation_id) : null;
  const updated = w.db.get<MessageDbRow>(
    `UPDATE messages SET text=?,meta=?,session_id=?,status=?,updated_at=? WHERE id=? AND status IS NULL RETURNING *`,
    text, JSON.stringify({ ...meta, reviewFact: fact }), session?.id ?? null, session ? "queued" : null, w.now(), id);
  if (!updated) return;
  p.changes.push({ type: "message.updated", data: { message: toMessage(updated) } });
  if (fact.verification === "verified") {
    workerTriggerIn(w, p, worker, updated, {
      kind: "review-result", status: "done", groupId: meta.taskGroupAtReport?.id, prUrl: meta.prUrl ?? null,
      reportedCommit: meta.reportedCommit, reportedVerdict: meta.reportedVerdict,
    });
  }
  if (session) w.enqueue(p, { type: "session.send", params: { sessionId: session.id, messageId: id, source: "system" } });
}

export function settleReviewIn(w: WorkersCtx, p: Pending, worker: WorkerDbRow, params: ReviewVerifyParams, check?: ReviewCheck) {
  const row = findPending(w.db, params);
  if (!row) return;
  const evidence = JSON.parse(row.evidence_json) as ReviewEvidence;
  const stale = reviewReplaced(w.db, row.pm_message_id);
  const matched = check?.state === "matched" && check.snapshot.sha === evidence.sha;
  const fact: ReviewFact = {
    sha: evidence.sha, checkedAt: w.now(),
    verification: stale ? "superseded" : matched ? "verified" : check?.state === "invalid" ? "invalid" : "unavailable",
    reason: stale || matched ? null : check && check.state !== "matched" ? check.reason : "核验未完成",
  };
  const result: ReviewEvidence = { ...evidence, ...fact, check, groupAtVerification: currentGroup(w.db, worker.id)?.id ?? null };
  const changed = w.db.run(`UPDATE worker_review_results SET evidence_json=? WHERE pm_message_id=? AND ${pending}`,
    JSON.stringify(result), row.pm_message_id);
  if (!changed.changes) return;
  publishReviewIn(w, p, worker, row.pm_message_id, fact, !stale || !reviewMovedOn(w.db, row.pm_message_id));
  const ending = worker.status === "ended" ? renewEndState(w.db, worker.id) : null;
  if (ending !== null) p.changes.push({ type: "message.updated", data: { message: w.messages.getMessage(ending)! } });
}
