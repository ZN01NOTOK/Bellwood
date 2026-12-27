import { WORKER_LINE_SUMMARY_CHARS } from "../../shared/limits.ts";
import type { WorkerCompletion } from "../../shared/task-groups.ts";
import type { StopSource, TurnOutcome } from "../../shared/turn.ts";
import type { Db } from "../store/index.ts";
import type { Pending } from "./context.ts";
import { REVIEW_REPLACED_SQL } from "./review-currency.ts";
import { CURRENT_GROUP, GRAPH_WORKER } from "./worker-ownership.ts";

interface Evidence {
  conversationId: number;
  pmId: number;
  workerId: number;
  groupId: number | null;
  groupName: string | null;
  endedAt: number;
  owner: WorkerCompletion["owner"];
  turnId: number | null;
  turnEndedAt: number | null;
  outcome: TurnOutcome | null;
  stopSource: StopSource | null;
  reason: string | null;
  failureMessageId: number | null;
  failedAt: number | null;
  reportMessageId: number | null;
  reportedAt: number | null;
  sourceMessageId: number | null;
  covered: number;
  reportStatus: string | null;
  review: number;
  verdict: string | null;
}

function outcome(row: Evidence): WorkerCompletion["outcome"] {
  if (row.failureMessageId || row.outcome === "failed") return "failed";
  if (row.outcome === "interrupted") return row.stopSource === "user" ? "cancelled" : "interrupted";
  if (row.outcome !== "ok" || !row.covered || !row.reportMessageId) return "ended";
  if (row.reportStatus === "problem" || row.reportStatus === "gave_up") return row.reportStatus;
  if (row.reportStatus !== "done") return "ended";
  if (row.verdict === "FAIL") return "review_failed";
  return row.review && row.verdict !== "PASS" ? "ended" : "done";
}

// Input ids alone miss queued messages taken after the reply, and recovery can take the same input again.
const covered = `src.id=t.reply_message_id AND src.session_id=t.session_id
  AND (t.cause='self' OR EXISTS(SELECT 1 FROM turn_inputs i WHERE i.turn_id=t.id AND i.taken_at IS NOT NULL))
  AND NOT EXISTS(SELECT 1 FROM turn_inputs i JOIN messages m ON m.id=i.message_id
    WHERE i.turn_id=t.id AND m.sender IN ('pm','user') AND
      (i.outcome IS NOT 'replied' OR i.taken_at IS NULL OR i.after_message_id IS NULL OR i.after_message_id>=src.id))
  AND NOT EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=w.worker_conversation_id
    AND m.sender IN ('pm','user') AND m.status IS NOT 'cancelled' AND
      (m.id>src.id OR m.status IN ('queued','delivered','processing')
        OR (m.status IN ('stopped','failed') AND m.id>coalesce((SELECT max(message_id) FROM turn_inputs WHERE turn_id=t.id),0)
          AND NOT EXISTS(SELECT 1 FROM turn_inputs i WHERE i.message_id=m.id))))`;

const evidence = `SELECT w.worker_conversation_id conversationId,w.pm_id pmId,w.id workerId,e.ended_at endedAt,
    CASE WHEN w.kind='side_chat' THEN 'side_chat' WHEN ${GRAPH_WORKER} THEN 'graph' ELSE 'worker' END owner,
    g.id groupId,g.name groupName,t.id turnId,t.ended_at turnEndedAt,t.outcome,t.stop_source stopSource,
    substr(coalesce(t.failure_reason,json_extract(f.meta,'$.summary')),1,${WORKER_LINE_SUMMARY_CHARS}) reason,
    f.id failureMessageId,f.created_at failedAt,line.id reportMessageId,line.created_at reportedAt,src.id sourceMessageId,
    (${covered}) covered,json_extract(line.meta,'$.status') reportStatus,
    (w.review_json IS NOT NULL OR json_extract(line.meta,'$.reportedVerdict') IS NOT NULL
      OR json_extract(line.meta,'$.reportedCommit') IS NOT NULL OR json_extract(line.meta,'$.reviewFact') IS NOT NULL) review,
    CASE WHEN w.review_json IS NULL AND json_extract(line.meta,'$.reportedVerdict')='FAIL' THEN 'FAIL'
      WHEN json_extract(r.evidence_json,'$.verification')='verified' AND NOT coalesce(${REVIEW_REPLACED_SQL},0)
      THEN json_extract(r.evidence_json,'$.reportedVerdict') END verdict
  FROM workers w JOIN worker_endings e ON e.worker_id=w.id AND e.pm_id=w.pm_id
  ${CURRENT_GROUP}
  LEFT JOIN agent_sessions s ON s.id=(SELECT id FROM agent_sessions WHERE conversation_id=w.worker_conversation_id
    ORDER BY generation DESC LIMIT 1) AND s.worker_id=w.id
  LEFT JOIN turns t ON t.id=(SELECT max(id) FROM turns WHERE session_id=s.id) AND t.conversation_id=w.worker_conversation_id
  LEFT JOIN messages line ON line.id=(SELECT max(id) FROM messages WHERE worker_id=w.id AND conversation_id=w.pm_conversation_id
    AND kind='worker' AND json_valid(meta) AND json_extract(meta,'$.event')='report')
  LEFT JOIN messages src ON src.id=json_extract(line.meta,'$.sourceMessageId') AND src.conversation_id=w.worker_conversation_id
    AND src.worker_id=w.id AND src.sender='agent' AND src.kind='text'
  LEFT JOIN worker_review_results r ON r.pm_message_id=line.id AND r.worker_id=w.id AND r.report_message_id=src.id
    AND r.turn_id=t.id AND r.session_id=s.id AND r.generation=s.generation
  LEFT JOIN messages f ON t.id IS NULL AND f.id=(SELECT max(id) FROM messages WHERE worker_id=w.id
    AND conversation_id=w.pm_conversation_id AND kind='worker' AND json_valid(meta) AND json_extract(meta,'$.event')='worktree_failed')
  WHERE w.worker_conversation_id IN (SELECT value FROM json_each(?)) AND w.status='ended'`;

export function workerCompletions(db: Db, conversations: readonly number[]) {
  const results = new Map<number, WorkerCompletion>();
  if (!conversations.length) return results;
  for (const row of db.all<Evidence>(evidence, JSON.stringify(conversations))) {
    const { conversationId, pmId, workerId, endedAt, owner } = row;
    results.set(conversationId, {
      conversationId, pmId, workerId, endedAt, owner, taskGroup: row.groupId ? { id: row.groupId, name: row.groupName! } : null,
      outcome: outcome(row),
      ...(row.turnId && { turnId: row.turnId, turnEndedAt: row.turnEndedAt ?? undefined }),
      ...(row.stopSource && { stopSource: row.stopSource }),
      ...(row.reason && { reason: row.reason }),
      ...(row.failureMessageId && { failureMessageId: row.failureMessageId, failedAt: row.failedAt! }),
      ...(row.sourceMessageId && { sourceMessageId: row.sourceMessageId, reportMessageId: row.reportMessageId!, reportedAt: row.reportedAt! }),
    });
  }
  return results;
}

export function attachCompletions(db: Db, p: Pending) {
  const changes = p.changes.filter(c => c.type === "worker.ended" || c.type === "turn.updated");
  if (!changes.length) return;
  const ids = changes.flatMap(c => c.type === "worker.ended" ? [c.data.conversationId] :
    c.data.turn.status === "ended" ? [c.data.turn.conversationId] : []);
  const results = workerCompletions(db, ids);
  for (const change of changes) {
    const result = results.get(change.type === "worker.ended" ? change.data.conversationId : change.data.turn.conversationId);
    if (result) change.data.completion = result;
  }
}
