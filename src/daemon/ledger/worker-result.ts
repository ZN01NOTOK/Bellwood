import { workerReportSource } from "../../shared/worker-result-key.ts";
import { reviewPrNumber } from "../git/pr.ts";
import type { WorkerMessageMeta } from "../../shared/domain.ts";
import type { WorkerEndOutcome, WorkerEndState, WorkerFailure } from "../../shared/task-groups.ts";
import { parseWorkerReport, plainReportOf, type PlainReport } from "../../shared/worker.ts";
import type { Db } from "../store/index.ts";
import { effectiveAssignment, legacyCoverage, type Attribution } from "./worker-coverage.ts";
import { ordinaryWorkerSql } from "./group-status.ts";
import { currentReviewFact } from "./review-currency.ts";
import { userStoppedSql } from "./trigger-history-read.ts";

interface ResultRow {
  conversation: number;
  kind: string;
  review: number;
  ordinary: number;
  endState: WorkerEndState | null;
  purged: number;
  ending: number | null;
  retained: string | null;
  id: number | null;
  meta: string | null;
  stopped: number;
  key: string | null;
}

interface WorkerResult {
  outcome: WorkerEndOutcome;
  failure?: WorkerFailure;
  report?: WorkerMessageMeta;
  id?: number;
  plain?: PlainReport;
  observedPr?: string | null;
}

type ResultMeta = WorkerMessageMeta & { answeredPmInput?: Attribution; triggerKind?: string | null };

function resultRow(db: Db, workerId: number) {
  return db.get<ResultRow>(
    `SELECT w.worker_conversation_id conversation, w.kind, w.review_json IS NOT NULL review, ${ordinaryWorkerSql} ordinary,
       e.meta->>'$.endState' endState,
       EXISTS(SELECT 1 FROM conversation_purges WHERE conversation_id=w.worker_conversation_id) purged,
       e.id ending,e.meta->'$.finalResult' retained,m.id,m.meta,m.dedupe_key key,${userStoppedSql} stopped
     FROM workers w
     LEFT JOIN messages e ON e.dedupe_key='worker:'||w.id||':ended'
       AND e.conversation_id=w.pm_conversation_id AND e.worker_id=w.id AND e.sender='system' AND e.kind='worker'
       AND json_valid(e.meta) AND e.meta->>'$.event'='ended' AND e.meta->>'$.workerId'=w.id
       AND e.meta->>'$.workerConversationId'=w.worker_conversation_id
     LEFT JOIN messages m ON m.id=(SELECT id FROM messages WHERE worker_id=w.id AND conversation_id=w.pm_conversation_id
       AND sender='system' AND kind='worker' AND json_valid(meta)
       AND meta->>'$.event' IN ('report','turn_failed','worktree_failed') ORDER BY id DESC LIMIT 1)
     WHERE w.id=?`, workerId)!;
}

export function observedReportPr(line: WorkerMessageMeta) {
  return line.status === "unformatted" && line.resultTurn != null &&
    line.sourceMessageId === (line.observedPrSourceId ?? null) &&
    typeof line.prUrl === "string" && reviewPrNumber(line.prUrl) !== null ? line.prUrl : null;
}

function classify(db: Db, workerId: number, row: ResultRow): WorkerResult {
  const { conversation, ordinary, retained, id, meta } = row;
  const unknown = { outcome: "ended" } as const;
  const cancelled = { outcome: "cancelled" } as const;
  if (ordinary && retained === "null") return cancelled;
  if (ordinary && retained !== null && (id === null || retained !== String(id))) return unknown;
  if (id === null || !meta) return cancelled;
  const line = JSON.parse(meta) as ResultMeta;
  if (line.workerId !== workerId || line.workerConversationId !== conversation) return unknown;
  if (ordinary && line.event === "report" && (line.resultTurn !== undefined || line.answeredPmInput !== undefined) && !workerReportSource({
    worker_id: workerId, worker_conversation_id: conversation, ordinary, dedupe_key: row.key ?? "",
  }, line)) return unknown;
  if (line.event === "worktree_failed") return { id, outcome: "failed", failure: line.event };
  if (ordinary && (line.reviewFact || line.completedStep || (row.ending !== null && id >= row.ending))) return unknown;
  if (line.event === "turn_failed" && row.stopped === -1 && retained === null && line.answeredPmInput === undefined) return unknown;
  if (ordinary && retained === null) {
    if (row.purged) return unknown;
    const assignment = effectiveAssignment(db, { id: workerId, worker_conversation_id: conversation }, "current", line.answeredPmInput);
    if (assignment !== undefined || row.ending || line.sourceMessageId || line.turnMessageId) {
      const answered = line.answeredPmInput === undefined ? legacyCoverage(db, line, row.key) : line.answeredPmInput;
      if (answered === "unknown" || assignment === undefined) return unknown;
      if (answered !== assignment || db.get(`SELECT 1 FROM messages WHERE conversation_id=? AND sender='pm'
        AND (status IN ('queued','delivered','processing') OR (id=? AND meta->>'$.pendingTurn'>=?)) LIMIT 1`,
      conversation, assignment, line.resultTurn ?? 0)) return cancelled;
    }
  }
  if (line.event === "turn_failed") {
    if (row.stopped === 1) return cancelled;
    return { id, outcome: "failed", failure: line.event };
  }
  const plain = plainReportOf(line, !!ordinary);
  const review = line.reviewFact && currentReviewFact(db, line.reviewFact, id);
  if (review?.replaced || review?.verification === "superseded") return unknown;
  const outcome = line.status === "gave_up" || line.reportedVerdict === "FAIL" ? "failed"
    : line.status === "done" && (!review || review.verification === "verified") ? "done" : "ended";
  return { id, outcome, report: line, plain, observedPr: ordinary ? observedReportPr(line) : null };
}

export function currentWorkerResult(db: Db, workerId: number): WorkerResult {
  return classify(db, workerId, resultRow(db, workerId));
}

/** Whether the assignment that still applies was let go before the Worker was through with it. Nothing tells once its messages are gone. */
function leftOpen(db: Db, workerId: number, row: ResultRow, line: ResultMeta, result: WorkerResult) {
  const worker = { id: workerId, worker_conversation_id: row.conversation };
  const id = effectiveAssignment(db, worker, "current");
  const task = id === undefined ? undefined : db.get<{ status: string | null; asked: number }>(
    "SELECT status,meta->>'$.pendingTurn' IS NOT NULL asked FROM messages WHERE id=?", id)!;
  const open = task !== undefined && task.status !== "failed" && id !== effectiveAssignment(db, worker, "continuation");
  if (!row.ordinary) return open || result.outcome === "cancelled";
  // A reply without words settles nothing for the PM, but the Worker did finish its assignment.
  const finished = task && !open && !task.asked && id! < row.id! && line.event === "report" && plainReportOf(line) === "empty";
  return result.outcome === "cancelled" && !finished;
}

/** A PASS counts only while the proof that the ledger verified it is on record and nothing came after it. */
function reviewPassed(db: Db, row: ResultRow, line: ResultMeta, result: WorkerResult) {
  if (line.reviewFact) return result.outcome === "done";
  if (line.completedStep) return true;
  if (line.triggerKind !== "review-result" || row.purged || db.get(
    `SELECT 1 FROM messages WHERE conversation_id=? AND sender IN ('pm','user') AND id>?`, row.conversation, row.id)) return false;
  const parsed = parseWorkerReport(db.get<{ text: string }>("SELECT text FROM messages WHERE id=?", row.id)!.text);
  return parsed.kind === "ok" && parsed.report.verdict === "PASS";
}

/** A review needs a verified PASS. Other work needs only an answer to its last assignment, whatever that says. */
function decideEnd(db: Db, workerId: number, row: ResultRow): WorkerEndState {
  if (row.kind === "side_chat") return "done";
  const result = classify(db, workerId, row);
  if (!row.meta) return result.outcome === "cancelled" ? "cancelled" : "done";
  const line = JSON.parse(row.meta) as ResultMeta;
  if (line.event === "worktree_failed") return "failed";
  if (row.review) {
    if (line.event === "report") return reviewPassed(db, row, line, result) ? "done" : "failed";
    return result.outcome === "cancelled" ? "cancelled" : "failed";
  }
  if (line.completedStep) return "done";
  if (leftOpen(db, workerId, row, line, result)) return "cancelled";
  return line.event === "report" && line.status !== "gave_up" && !line.reportedVerdict ? "done" : "failed";
}

/** What the ledger kept when the Worker ended. One that ended before that was kept is judged by the evidence still on record. */
export function endStateOf(db: Db, workerId: number): WorkerEndState {
  const row = resultRow(db, workerId);
  return row.endState ?? decideEnd(db, workerId, row);
}

/** A review can be verified after its Worker ended. */
export function renewEndState(db: Db, workerId: number) {
  const row = resultRow(db, workerId);
  if (row.ending === null) return null;
  db.run("UPDATE messages SET meta=json_set(meta,'$.endState',?) WHERE id=?", decideEnd(db, workerId, row), row.ending);
  return row.ending;
}

function selected(result: WorkerResult): Attribution {
  return result.id ?? (result.outcome === "ended" ? "unknown" : null);
}

export function resultAtClose(db: Db, workerId: number) {
  const row = resultRow(db, workerId);
  return { endState: decideEnd(db, workerId, row), ...(row.ordinary ? { finalResult: selected(classify(db, workerId, row)) } : {}) };
}

export function retainWorkerResult(db: Db, workerId: number) {
  const row = resultRow(db, workerId);
  if (row.endState === null) renewEndState(db, workerId);
  if (!row.ordinary || row.retained !== null || row.purged) return;
  if (row.ending !== null) {
    db.run("UPDATE messages SET meta=json_set(meta,'$.finalResult',json(?)) WHERE id=?",
      JSON.stringify(selected(classify(db, workerId, row))), row.ending);
  } else if (row.id && row.meta) {
    const line = JSON.parse(row.meta) as ResultMeta;
    if (line.answeredPmInput !== undefined || line.event === "worktree_failed" || line.workerId !== workerId ||
        line.workerConversationId !== row.conversation || line.reviewFact || line.completedStep) return;
    const answered = line.event === "turn_failed" && row.stopped !== 0
      ? row.stopped === 1 ? null : "unknown" : legacyCoverage(db, line, row.key);
    db.run("UPDATE messages SET meta=json_set(meta,'$.answeredPmInput',json(?)) WHERE id=?", JSON.stringify(answered), row.id);
  }
}
