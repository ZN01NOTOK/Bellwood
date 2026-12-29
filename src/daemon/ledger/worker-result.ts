import { workerMessageDedupeKey, type WorkerMessageMeta } from "../../shared/domain.ts";
import type { WorkerEndOutcome, WorkerFailure } from "../../shared/task-groups.ts";
import { plainReportOf, type PlainReport } from "../../shared/worker.ts";
import type { Db } from "../store/index.ts";
import { composerBaseOf } from "../vendors/index.ts";
import { ordinaryWorkerSql } from "./group-status.ts";
import { currentReviewFact } from "./review-currency.ts";
import { userStoppedSql } from "./trigger-history-read.ts";

interface ResultRow {
  conversation: number;
  ordinary: number;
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
}

interface Assignment {
  id: number;
  text: string;
  vendor: string;
  status: string;
  turn: number | null;
  taken: number | null;
  outcome: string | null;
}

function latestAssignment(db: Db, conversation: number) {
  let before = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const input = db.get<Assignment>(
      `SELECT m.id,m.text,m.status,s.vendor,i.turn_id turn,i.taken_at taken,i.outcome
       FROM messages m LEFT JOIN agent_sessions s ON s.id=m.session_id
       LEFT JOIN turn_inputs i ON i.message_id=m.id
       WHERE m.conversation_id=? AND m.id<? AND m.sender='pm' AND m.status IS NOT 'cancelled'
       ORDER BY m.id DESC,i.turn_id DESC LIMIT 1`, conversation, before);
    if (!input || input.outcome !== "replied" || !composerBaseOf(input.vendor)?.isCompactCommand(input.text)) return input;
    before = input.id;
  }
}

// A delivered follow-up can predate the reply without the model having taken it.
function coverage(db: Db, row: ResultRow, line: WorkerMessageMeta): "covered" | "unanswered" | "unknown" {
  const input = latestAssignment(db, row.conversation);
  if (!input) return row.ending || line.sourceMessageId || line.turnMessageId ? "unknown" : "covered";
  if (db.get(`SELECT 1 FROM messages WHERE conversation_id=? AND sender='pm'
    AND status IN ('queued','delivered','processing') LIMIT 1`, row.conversation)) return "unanswered";
  if (line.event === "turn_failed" && (input.outcome === "failed" ||
      row.key === workerMessageDedupeKey(line.workerId, line.event, input.id))) return "covered";
  if (input.status === "stopped" || input.status === "failed") return "unanswered";
  if (input.status !== "replied" || input.taken === null || input.outcome !== "replied" || input.turn === null) return "unknown";
  if (line.event === "turn_failed") return "covered";
  const source = line.sourceMessageId;
  if (!source) return line.status === "unformatted" && line.turnMessageId === input.id ? "covered" : "unknown";
  const reply = db.get<{ id: number; cause: string; direct: number }>(
    `SELECT t.id,t.cause,EXISTS(SELECT 1 FROM turn_inputs i JOIN messages m ON m.id=i.message_id
        WHERE i.turn_id=t.id AND m.sender='user' AND i.outcome='replied' AND i.taken_at IS NOT NULL
          AND i.after_message_id<t.reply_message_id) direct
     FROM turns t JOIN messages r ON r.id=t.reply_message_id AND r.session_id=t.session_id
     WHERE t.conversation_id=? AND t.reply_message_id=? AND t.outcome='ok' AND r.sender='agent'`,
    row.conversation, source);
  if (!reply) return "unknown";
  if (reply.id !== input.turn) {
    return reply.id > input.turn && (reply.cause === "self" || reply.direct) ? "covered" : "unanswered";
  }
  const late = db.get<{ after: number | null }>(
    `SELECT i.after_message_id after FROM turn_inputs i JOIN messages m ON m.id=i.message_id
      WHERE i.turn_id=? AND m.sender='pm' AND (i.after_message_id IS NULL OR i.after_message_id>=?) LIMIT 1`, input.turn, source);
  if (late?.after === null) return "unknown";
  return late ? "unanswered" : "covered";
}

function resultRow(db: Db, workerId: number) {
  return db.get<ResultRow>(
    `SELECT w.worker_conversation_id conversation, ${ordinaryWorkerSql} ordinary,
       EXISTS(SELECT 1 FROM conversation_purges WHERE conversation_id=w.worker_conversation_id) purged,
       e.id ending,e.meta->'$.coveredResultMessageId' retained,m.id,m.meta,m.dedupe_key key,${userStoppedSql} stopped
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

function classify(db: Db, workerId: number, row: ResultRow): WorkerResult {
  const { conversation, ordinary, retained, id, meta } = row;
  const unknown = { outcome: "ended" } as const;
  const cancelled = { outcome: "cancelled" } as const;
  if (ordinary && retained === "null") return cancelled;
  if (ordinary && retained !== null && (id === null || retained !== String(id))) return unknown;
  if (id === null || !meta) return cancelled;
  const line = JSON.parse(meta) as WorkerMessageMeta;
  if (line.workerId !== workerId || line.workerConversationId !== conversation) return unknown;
  if (line.event === "worktree_failed") return { id, outcome: "failed", failure: line.event };
  if (ordinary && (line.reviewFact || line.completedStep || (row.ending !== null && id >= row.ending))) return unknown;
  if (line.event === "turn_failed" && row.stopped === -1) return unknown;
  if (ordinary && retained === null) {
    if (row.purged) return unknown;
    const state = coverage(db, row, line);
    if (state === "unanswered") return cancelled;
    if (state === "unknown") return unknown;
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
  return { id, outcome, report: line, plain };
}

export function currentWorkerResult(db: Db, workerId: number): WorkerResult {
  return classify(db, workerId, resultRow(db, workerId));
}

export function retainWorkerResult(db: Db, workerId: number) {
  const row = resultRow(db, workerId);
  if (!row.ordinary || row.ending === null || row.retained !== null) return;
  const result = classify(db, workerId, row);
  if (!result.id && result.outcome === "ended") return;
  // Later batches can no longer distinguish a completed assignment from an unanswered follow-up.
  db.run("UPDATE messages SET meta=json_set(meta,'$.coveredResultMessageId',CAST(? AS INTEGER)) WHERE id=? AND json_type(meta,'$.resultMessageId') IS NULL", result.id ?? null, row.ending);
}
