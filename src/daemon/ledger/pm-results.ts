import { plainReportOf } from "../../shared/worker.ts";
import { PM_RESULTS_PAGE_MAX } from "../../shared/limits.ts";
import type { AgendaOutsideItem } from "../../shared/pm-agenda.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";
import { ordinaryWorkerSql } from "./group-status.ts";
import { userStoppedSql } from "./trigger-history-read.ts";
import { workerTriggersOf } from "./trigger-store.ts";

const IN_FLIGHT = "m.status IN ('queued','delivered','processing')";
const TAKEN = "EXISTS(SELECT 1 FROM turn_inputs i WHERE i.message_id=m.id AND i.taken_at IS NOT NULL)";
const OPEN = "m.meta->>'$.followedBy' IS NULL";
const WORKER_RESULT = `m.kind='worker' AND ${ordinaryWorkerSql}
  AND (m.meta->>'$.event' IN ('report','worktree_failed')
    OR (m.meta->>'$.event'='turn_failed' AND (${userStoppedSql})=0))`;
// The explicit non-agent predicate lets SQLite use messages_conversation_non_agent.
const RESULT_JOINS = `JOIN conversations c ON c.id=m.conversation_id
  LEFT JOIN workers w ON w.id=m.worker_id
  WHERE c.kind='pm' AND m.sender!='agent' AND m.sender='system' AND m.status IS NOT NULL AND m.status!='cancelled'
    AND json_valid(m.meta) AND (
      (m.meta->>'$.trackedResult'=1 AND ${WORKER_RESULT})
      OR (m.meta->>'$.once'=1 AND m.meta->>'$.event'='trigger.fire'))`;
const RESULTS = `FROM messages m ${RESULT_JOINS} AND c.pm_id=?`;
const PENDING = `${OPEN} AND (${IN_FLIGHT} OR ${TAKEN})`;

export function pendingResult(db: Db, session: number, ids: readonly number[]) {
  return db.get<{ id: number }>(`SELECT m.id FROM json_each(?) batch CROSS JOIN messages m ON m.id=batch.value
    ${RESULT_JOINS} AND ${PENDING} AND m.session_id=? AND EXISTS (
      SELECT 1 FROM agent_sessions s WHERE s.id=m.session_id AND s.role='pm' AND s.pm_id=c.pm_id AND s.conversation_id=c.id)
    LIMIT 1`, JSON.stringify(ids), session)?.id;
}

const LEGACY_WAITING = `w.status='open' AND NOT EXISTS (
  SELECT 1 FROM messages n WHERE n.worker_id=w.id AND n.id>m.id
    AND (n.sender IN ('pm','user') OR (n.kind='worker' AND n.meta->>'$.event' IN ('report','turn_failed'))))`;
const LEGACY_LATE = `w.status='ended' AND EXISTS (
  SELECT 1 FROM messages e JOIN turn_inputs i ON i.message_id=m.id
    WHERE e.dedupe_key='worker:'||w.id||':ended' AND i.taken_at IS NOT NULL
      AND (m.id>e.id OR i.after_message_id>=e.id))`;

// A downgrade can produce more unmarked messages, so adoption follows the evidence on each row.
export function recoverLegacyResults(db: Db) {
  db.run(`UPDATE messages AS m SET meta=json_set(meta,'$.trackedResult',json('true'))
    FROM workers w WHERE w.id=m.worker_id AND w.pm_conversation_id=m.conversation_id
      AND m.sender='system' AND m.status IS NOT NULL AND m.status!='cancelled'
      AND json_valid(m.meta) AND m.meta->>'$.trackedResult' IS NULL AND ${OPEN} AND ${WORKER_RESULT}
      AND (${IN_FLIGHT} OR (${TAKEN} AND (${LEGACY_WAITING})) OR (${LEGACY_LATE}))`);
  db.run(`UPDATE messages AS m SET meta=json_set(meta,'$.once',json('true'))
    FROM triggers t WHERE t.once=1 AND t.last_message_id=m.id AND t.status!='closed'
      AND ${IN_FLIGHT} AND m.meta->>'$.event'='trigger.fire' AND m.meta->>'$.once' IS NULL`);
}

type ResultRow = {
  id: number; worker: number | null; title: string; since: number; status: string; summary: string | null; taken: number; total: number;
};

export function resultPage(db: Db, pmId: number, after: number, only?: number) {
  const rows = db.all<ResultRow>(
    `SELECT m.id, m.worker_id worker, coalesce(w.title,m.meta->>'$.name') title, m.created_at since,
      CASE WHEN m.meta->>'$.event'='report' THEN m.meta->>'$.status' ELSE 'turn_failed' END status,
      m.meta->>'$.summary' summary,
      ${TAKEN} taken, count(*) OVER () total ${RESULTS}
      AND ${PENDING} AND m.id<? ${only === undefined ? "" : "AND m.id=?"} ORDER BY m.id DESC LIMIT ?`,
    pmId, after || Number.MAX_SAFE_INTEGER, ...(only === undefined ? [] : [only]), PM_RESULTS_PAGE_MAX,
  );
  const awaited = workerTriggersOf(db, pmId);
  const items = rows.map((row): AgendaOutsideItem => {
    const base = { messageId: row.id, title: row.title, since: row.since, taken: !!row.taken };
    if (row.worker === null) return { ...base, kind: "trigger_result" };
    const outcome = plainReportOf(row) ?? row.status;
    return { ...base, kind: "worker_report", workerId: row.worker, triggerId: awaited.get(row.worker),
      outcome: outcome === "returned" || outcome === "done" || outcome === "problem" || outcome === "gave_up" || outcome === "turn_failed" ? outcome : "unparsed" };
  });
  return { items, remaining: (rows[0]?.total ?? 0) - rows.length, last: rows.at(-1)?.id };
}

export function ackResults(db: Db, pmId: number, ids: number[]) {
  const messageIds = [...new Set(ids)];
  const selected = "m.id IN (SELECT value FROM json_each(?))";
  const params = [pmId, JSON.stringify(messageIds)] as const;
  if (!messageIds.length) throw fail("invalid", "一条都没改。请填已收下的结果消息号。");
  const rows = db.all<{ id: number; taken: number }>(`SELECT m.id, ${TAKEN} taken ${RESULTS} AND ${selected}`, ...params);
  const taken = new Map(rows.map(row => [row.id, row.taken]));
  const waiting = messageIds.filter(id => taken.get(id) === 0);
  const invalid = messageIds.filter(id => !taken.has(id));
  if (waiting.length || invalid.length) throw fail("invalid", [
    "一条都没改。",
    waiting.length ? `还没收下：#${waiting.join("、#")}。` : "",
    invalid.length ? `不是本项目要跟进的结果：#${invalid.join("、#")}。` : "",
    "去掉这些消息号再试。",
  ].join(""));
  db.run(`UPDATE messages SET meta=json_set(meta,'$.followedBy','ack') WHERE id IN
    (SELECT m.id ${RESULTS} AND ${selected} AND ${OPEN})`, ...params);
  return { text: `已停止提醒 ${messageIds.length} 条结果，不代表验收。`, data: { messageIds } };
}

export function followResults(db: Db, pmId: number, session: number, worker: number, turn: number | undefined, action: "send" | "end") {
  if (turn === undefined) return;
  db.run(`UPDATE messages SET meta=json_set(meta,'$.followedBy',?) WHERE id IN (
    SELECT m.id ${RESULTS} AND ${OPEN} AND m.worker_id=?
      AND EXISTS(SELECT 1 FROM turns WHERE session_id=? AND id=? AND status='running')
      AND EXISTS(SELECT 1 FROM turn_inputs i JOIN turns t ON t.id=i.turn_id
        WHERE i.message_id=m.id AND i.taken_at IS NOT NULL AND
          ((t.id=? AND i.role='opening') OR (t.id<? AND t.outcome='ok' AND i.outcome='replied'))))`,
    action, pmId, worker, session, turn, turn, turn);
}
