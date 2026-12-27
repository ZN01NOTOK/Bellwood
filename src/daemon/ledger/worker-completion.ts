import { isDeepStrictEqual } from "node:util";
import { workerEventOf } from "../../shared/domain.ts";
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
  backgroundInterrupted: number;
  completedStep: number;
  excluded: number;
  reportStatus: string | null;
  review: number;
  verdict: string | null;
}

function outcome(row: Evidence): WorkerCompletion["outcome"] {
  if (row.failureMessageId || row.outcome === "failed") return "failed";
  if (row.outcome === "interrupted") return row.stopSource === "user" ? "cancelled" : "interrupted";
  if (row.outcome !== "ok" || !row.covered || !row.reportMessageId) return "ended";
  if (row.backgroundInterrupted) return "interrupted";
  if (row.reportStatus === "problem" || row.reportStatus === "gave_up") return row.reportStatus;
  if (row.reportStatus !== "done") return "ended";
  if (row.verdict === "FAIL") return "review_failed";
  if (row.excluded || (row.owner === "graph" && !row.completedStep)) return "ended";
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

// A wake with no input, work or reply can release a drained draft without replacing its turn.
const lastWork = `SELECT max(id) FROM turns u WHERE u.session_id=s.id AND NOT (
  u.id IS json_extract(line.meta,'$.emptyWakeTurnId') AND u.cause='self' AND u.outcome IS 'ok'
  AND u.first_output_id IS NULL AND u.reply_message_id IS NULL
  AND NOT EXISTS(SELECT 1 FROM turn_inputs WHERE turn_id=u.id)
  AND NOT EXISTS(SELECT 1 FROM turn_tools WHERE turn_id=u.id))`;

const evidence = `SELECT w.worker_conversation_id conversationId,w.pm_id pmId,w.id workerId,e.ended_at endedAt,
    CASE WHEN w.kind='side_chat' THEN 'side_chat' WHEN ${GRAPH_WORKER} THEN 'graph' ELSE 'worker' END owner,
    g.id groupId,g.name groupName,t.id turnId,t.ended_at turnEndedAt,t.outcome,t.stop_source stopSource,
    substr(coalesce(t.failure_reason,json_extract(f.meta,'$.summary')),1,${WORKER_LINE_SUMMARY_CHARS}) reason,
    f.id failureMessageId,f.created_at failedAt,line.id reportMessageId,line.created_at reportedAt,src.id sourceMessageId,
    (${covered}) covered,json_extract(line.meta,'$.status') reportStatus,
    json_extract(line.meta,'$.backgroundInterrupted')=1 backgroundInterrupted,
    json_extract(line.meta,'$.completedStep')=1 completedStep,
    json_type(line.meta,'$.triggerKind')='null' excluded,
    (w.review_json IS NOT NULL OR json_extract(line.meta,'$.reportedVerdict') IS NOT NULL
      OR json_extract(line.meta,'$.reportedCommit') IS NOT NULL OR json_extract(line.meta,'$.reviewFact') IS NOT NULL) review,
    CASE WHEN w.review_json IS NULL AND json_extract(line.meta,'$.reportedVerdict')='FAIL' THEN 'FAIL'
      WHEN json_extract(line.meta,'$.triggerKind')='review-result' THEN json_extract(line.meta,'$.reportedVerdict')
      WHEN json_extract(r.evidence_json,'$.verification')='verified' AND NOT coalesce(${REVIEW_REPLACED_SQL},0)
      THEN json_extract(r.evidence_json,'$.reportedVerdict') END verdict
  FROM workers w JOIN worker_endings e ON e.worker_id=w.id AND e.pm_id=w.pm_id
  ${CURRENT_GROUP}
  LEFT JOIN agent_sessions s ON s.id=(SELECT id FROM agent_sessions WHERE conversation_id=w.worker_conversation_id
    ORDER BY generation DESC LIMIT 1) AND s.worker_id=w.id
  LEFT JOIN messages line ON line.id=(SELECT max(id) FROM messages WHERE worker_id=w.id AND conversation_id=w.pm_conversation_id
    AND kind='worker' AND json_valid(meta) AND json_extract(meta,'$.event')='report')
  LEFT JOIN turns t ON t.id=(${lastWork}) AND t.conversation_id=w.worker_conversation_id
    AND json_extract(line.meta,'$.completionSuperseded') IS NOT 1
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

// A clock change can retire the newer turn first. Losing evidence must never revive an older report.
function afterRetention(db: Db, before: Map<number, WorkerCompletion>, results: Map<number, WorkerCompletion>) {
  const superseded: number[] = [];
  for (const [id, prior] of before) {
    const after = results.get(id);
    if (!after?.reportMessageId || !after.turnId) continue;
    const older = prior.turnId && after.turnId < prior.turnId;
    const promoted = prior.outcome !== after.outcome && ["done", "problem", "gave_up", "review_failed"].includes(after.outcome);
    if (older || promoted) superseded.push(after.reportMessageId);
  }
  if (!superseded.length) return results;
  db.run("UPDATE messages SET meta=json_set(meta,'$.completionSuperseded',1) WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(superseded));
  return workerCompletions(db, [...results.keys()]);
}

export function attachCompletions(db: Db, p: Pending) {
  const targets: [number, { completion?: WorkerCompletion }][] = [];
  for (const change of p.changes) {
    if (change.type === "worker.ended") targets.push([change.data.conversationId, change.data]);
    if (change.type === "turn.updated" && change.data.turn.status === "ended") targets.push([change.data.turn.conversationId, change.data]);
    if (change.type === "message.updated") {
      const line = workerEventOf(change.data.message);
      if (line?.event === "report" && line.reviewFact) targets.push([line.workerConversationId, change.data]);
    }
  }
  if (!targets.length && !p.beforeRetention?.size) return;
  const ids = targets.map(([id]) => id);
  if (p.beforeRetention) ids.push(...p.beforeRetention.keys());
  const current = workerCompletions(db, ids);
  const results = p.beforeRetention ? afterRetention(db, p.beforeRetention, current) : current;
  for (const [id, data] of targets) {
    const result = results.get(id);
    if (result) data.completion = result;
  }
  // Older clients already treat the same end identity as idempotent. Do not close triggers twice.
  for (const [id, before] of p.beforeRetention ?? []) {
    const completion = results.get(id);
    if (!completion || isDeepStrictEqual(before, completion)) continue;
    const purge = p.changes.find(c => c.type === "conversation.purged" && c.data.conversationId === id);
    if (purge?.type === "conversation.purged") {
      purge.data.completion = completion;
      continue;
    }
    const { conversationId, workerId, pmId, endedAt } = completion;
    p.changes.push({ type: "worker.ended", data: { conversationId, workerId, pmId, endedAt, completion, evidenceRemoved: true } });
  }
}
