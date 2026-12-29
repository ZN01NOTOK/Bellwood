import type { WorkerMessageMeta } from "../../shared/domain.ts";
import type { WorkerEndOutcome, WorkerFailure } from "../../shared/task-groups.ts";
import { plainReportOf, type PlainReport } from "../../shared/worker.ts";
import type { Db } from "../store/index.ts";
import { composerBaseOf } from "../vendors/index.ts";
import { ordinaryWorkerSql } from "./group-status.ts";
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
}

interface WorkerResult {
  outcome: WorkerEndOutcome;
  failure?: WorkerFailure;
  report?: WorkerMessageMeta;
  id?: number;
  plain?: PlainReport;
}

function laterAssignment(db: Db, conversation: number, after: number): boolean {
  for (;;) {
    const next = db.get<{ id: number; text: string; status: string; vendor: string }>(
      `SELECT m.id,m.text,m.status,s.vendor FROM messages m LEFT JOIN agent_sessions s ON s.id=m.session_id
       WHERE m.conversation_id=? AND m.id>? AND m.sender='pm' AND m.status IS NOT 'cancelled'
       ORDER BY m.id LIMIT 1`, conversation, after);
    if (!next) return false;
    if (next.status !== "replied" || !composerBaseOf(next.vendor)?.isCompactCommand(next.text)) return true;
    after = next.id;
  }
}

function resultRow(db: Db, workerId: number) {
  return db.get<ResultRow>(
    `SELECT w.worker_conversation_id conversation, ${ordinaryWorkerSql} ordinary,
       EXISTS(SELECT 1 FROM conversation_purges WHERE conversation_id=w.worker_conversation_id) purged,
       e.id ending,e.meta->'$.resultMessageId' retained,m.id,m.meta,${userStoppedSql} stopped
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
  if (retained === null) {
    if (ordinary && row.purged) return unknown;
    if (ordinary && line.sourceMessageId && !db.get(
      "SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND sender='agent'", line.sourceMessageId, conversation)) return unknown;
    if (laterAssignment(db, conversation, id)) return cancelled;
  }
  if (line.event === "turn_failed" && row.stopped === 1) return cancelled;
  if (line.event === "turn_failed") return { id, outcome: "failed", failure: line.event };
  const plain = plainReportOf(line, !!ordinary);
  const outcome = line.status === "done" ? "done" : plain === "returned" ? "ended" : "cancelled";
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
  db.run("UPDATE messages SET meta=json_set(meta,'$.resultMessageId',CAST(? AS INTEGER)) WHERE id=?", result.id ?? null, row.ending);
}
