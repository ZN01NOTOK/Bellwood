import { workerReportSource } from "../../shared/worker-result-key.ts";
import { reviewPrNumber } from "../git/pr.ts";
import type { WorkerMessageMeta } from "../../shared/domain.ts";
import type { WorkerEndOutcome, WorkerEndState, WorkerFailure } from "../../shared/task-groups.ts";
import { plainReportOf, type PlainReport } from "../../shared/worker.ts";
import type { Db } from "../store/index.ts";
import { effectiveAssignment, legacyCoverage, type Attribution } from "./worker-coverage.ts";
import { ordinaryWorkerSql } from "./group-status.ts";
import { currentReviewFact } from "./review-currency.ts";
import { userStoppedSql } from "./trigger-history-read.ts";

interface ResultRow {
  conversation: number;
  kind: string;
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

type ResultMeta = WorkerMessageMeta & { answeredPmInput?: Attribution };

function resultRow(db: Db, workerId: number, before = Number.MAX_SAFE_INTEGER) {
  return db.get<ResultRow>(
    `SELECT w.worker_conversation_id conversation, w.kind, ${ordinaryWorkerSql} ordinary,
       e.meta->>'$.endState' endState,
       EXISTS(SELECT 1 FROM conversation_purges WHERE conversation_id=w.worker_conversation_id) purged,
       e.id ending,e.meta->'$.finalResult' retained,m.id,m.meta,m.dedupe_key key,${userStoppedSql} stopped
     FROM workers w
     LEFT JOIN messages e ON e.dedupe_key='worker:'||w.id||':ended'
       AND e.conversation_id=w.pm_conversation_id AND e.worker_id=w.id AND e.sender='system' AND e.kind='worker'
       AND json_valid(e.meta) AND e.meta->>'$.event'='ended' AND e.meta->>'$.workerId'=w.id
       AND e.meta->>'$.workerConversationId'=w.worker_conversation_id
     LEFT JOIN messages m ON m.id=(SELECT id FROM messages WHERE worker_id=w.id AND conversation_id=w.pm_conversation_id
       AND sender='system' AND kind='worker' AND json_valid(meta) AND id<?
       AND meta->>'$.event' IN ('report','turn_failed','worktree_failed') ORDER BY id DESC LIMIT 1)
     WHERE w.id=?`, before, workerId)!;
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

/** The assignment that still applies, and the reply of the last turn that took it. None is left once its messages are gone. */
function lastTask(db: Db, workerId: number, row: ResultRow) {
  const worker = { id: workerId, worker_conversation_id: row.conversation };
  const id = effectiveAssignment(db, worker, "current");
  if (id === undefined) return null;
  const task = db.get<{ status: string | null; asked: number; reply: number | null }>(
    `SELECT status,meta->>'$.pendingTurn' IS NOT NULL asked,(SELECT t.reply_message_id FROM turn_inputs i JOIN turns t ON t.id=i.turn_id
       WHERE i.message_id=messages.id ORDER BY t.id DESC LIMIT 1) reply FROM messages WHERE id=?`, id)!;
  return { id, ...task, open: task.status !== "failed" && id !== effectiveAssignment(db, worker, "continuation") };
}

function plainEnd(db: Db, workerId: number, row: ResultRow, line: ResultMeta | null): WorkerEndState | null {
  const before = line?.event === "turn_failed" ? resultRow(db, workerId, row.id!) : null;
  if (before?.meta) {
    if (row.purged) return null;
    // A failed answer to the user changes nothing about an assignment that was already settled.
    if (db.get("SELECT 1 FROM messages WHERE id=? AND sender='user'", line!.turnMessageId ?? null)) {
      const end = plainEnd(db, workerId, { ...before, retained: null }, JSON.parse(before.meta) as ResultMeta);
      if (end === "done" || end === "failed") return end;
    }
  }
  const result = classify(db, workerId, row);
  if (result.id !== undefined) return result.failure || result.report?.status === "gave_up" ? "failed" : "done";
  if (result.outcome !== "cancelled") return null;
  if (line?.event !== "report" || plainReportOf(line) !== "empty") return "cancelled";
  // A reply without words settles nothing for the PM, but the Worker did finish its assignment.
  const task = lastTask(db, workerId, row);
  return task ? !task.open && task.status !== "failed" && !task.asked && task.id < row.id! ? "done" : "cancelled" : null;
}

/** A review or a step of a graph. A review that waits to be verified is handed in, but has no line for the PM yet. */
function stepEnd(db: Db, workerId: number, row: ResultRow, line: ResultMeta | null): WorkerEndState | null {
  const task = lastTask(db, workerId, row);
  if (!task) return row.purged ? null : "cancelled";
  if (task.open) return "cancelled";
  const from = task.reply ?? task.id;
  const queued = db.get<{ id: number | null }>(`SELECT max(params->>'$.reportMessageId') id FROM actions
    WHERE type='review.verify' AND params->>'$.workerId'=?`, workerId)!.id ?? 0;
  if (line && row.id! > Math.max(from, queued)) {
    if (line.event === "turn_failed") return row.stopped === 1 ? "cancelled" : row.stopped === 0 ? "failed" : null;
    return line.status === "gave_up" ? "failed" : "done";
  }
  if (queued >= from) return "done";
  return row.ending === null ? "cancelled" : null;
}

/** Whether the last assignment was handed back, whatever that says and whatever a review found. Null when the record does not tell. */
function decideEnd(db: Db, workerId: number, row: ResultRow): WorkerEndState | null {
  if (row.kind === "side_chat") return "done";
  const line = row.meta ? JSON.parse(row.meta) as ResultMeta : null;
  if (line?.event === "worktree_failed") return "failed";
  if (line?.completedStep) return "done";
  return row.ordinary ? plainEnd(db, workerId, row, line) : stepEnd(db, workerId, row, line);
}

/** What the ledger kept when the Worker ended. One that ended before that was kept is judged by the evidence still on record. */
export function endStateOf(db: Db, workerId: number): { endState?: WorkerEndState } {
  const row = resultRow(db, workerId);
  const endState = row.endState ?? decideEnd(db, workerId, row);
  return endState ? { endState } : {};
}

function selected(result: WorkerResult): Attribution {
  return result.id ?? (result.outcome === "ended" ? "unknown" : null);
}

export function resultAtClose(db: Db, workerId: number) {
  const row = resultRow(db, workerId);
  return { ...endStateOf(db, workerId), ...(row.ordinary ? { finalResult: selected(classify(db, workerId, row)) } : {}) };
}

export function retainWorkerResult(db: Db, workerId: number) {
  const row = resultRow(db, workerId);
  const { endState } = endStateOf(db, workerId);
  if (row.ending !== null && row.endState === null && endState) {
    db.run("UPDATE messages SET meta=json_set(meta,'$.endState',?) WHERE id=?", endState, row.ending);
  }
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
