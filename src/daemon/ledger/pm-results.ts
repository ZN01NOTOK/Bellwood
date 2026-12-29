import { PM_RESULTS_PAGE_MAX } from "../../shared/limits.ts";
import type { AgendaOutsideItem } from "../../shared/pm-agenda.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";
import { graphWorkerSql } from "./group-status.ts";
import { userStoppedSql } from "./trigger-history-read.ts";
import { workerTriggersOf } from "./trigger-store.ts";

const RESULTS = `FROM messages m
  JOIN conversations c ON c.id=m.conversation_id
  LEFT JOIN workers w ON w.id=m.worker_id
  WHERE c.pm_id=? AND c.kind='pm' AND m.sender='system' AND m.status IS NOT NULL AND m.status!='cancelled'
    AND json_valid(m.meta) AND (
      (m.kind='worker' AND w.kind='task' AND w.review_json IS NULL AND NOT ${graphWorkerSql("w")}
        AND (m.meta->>'$.event' IN ('report','worktree_failed')
          OR (m.meta->>'$.event'='turn_failed' AND (${userStoppedSql})=0)))
      OR (m.meta->>'$.event'='trigger.fire' AND (m.meta->>'$.once'=1 OR
        EXISTS(SELECT 1 FROM triggers t WHERE t.id=m.meta->>'$.triggerId' AND t.once=1))))`;
const TAKEN = "EXISTS(SELECT 1 FROM turn_inputs i WHERE i.message_id=m.id AND i.taken_at IS NOT NULL)";
const OPEN = "m.meta->>'$.followedBy' IS NULL";

type ResultRow = {
  id: number; worker: number | null; title: string; since: number; outcome: string; taken: number; total: number;
};

export function resultPage(db: Db, pmId: number, after: number, only?: number) {
  const rows = db.all<ResultRow>(
    `SELECT m.id, m.worker_id worker, coalesce(w.title,m.meta->>'$.name') title, m.created_at since,
      CASE WHEN m.meta->>'$.event'='report' THEN m.meta->>'$.status' ELSE 'turn_failed' END outcome,
      ${TAKEN} taken, count(*) OVER () total ${RESULTS}
      AND ${OPEN} AND m.id>? ${only === undefined ? "" : "AND m.id=?"} ORDER BY m.id LIMIT ?`,
    pmId, after, ...(only === undefined ? [] : [only]), PM_RESULTS_PAGE_MAX,
  );
  const awaited = workerTriggersOf(db, pmId);
  const items = rows.map((row): AgendaOutsideItem => {
    const base = { messageId: row.id, title: row.title, since: row.since, taken: !!row.taken };
    if (row.worker === null) return { ...base, kind: "trigger_result" };
    const outcome = row.outcome;
    return { ...base, kind: "worker_report", workerId: row.worker, triggerId: awaited.get(row.worker),
      outcome: outcome === "done" || outcome === "problem" || outcome === "gave_up" || outcome === "turn_failed" ? outcome : "unparsed" };
  });
  return { items, remaining: (rows[0]?.total ?? 0) - rows.length, last: rows.at(-1)?.id };
}

export function ackResults(db: Db, pmId: number, ids: number[]) {
  const messageIds = [...new Set(ids)];
  const selected = "m.id IN (SELECT value FROM json_each(?))";
  const params = [pmId, JSON.stringify(messageIds)] as const;
  const count = db.get<{ n: number }>(`SELECT count(*) n ${RESULTS} AND ${selected} AND ${TAKEN}`, ...params);
  if (!messageIds.length || count?.n !== messageIds.length) throw fail("invalid", "请只填本项目已收下的结果消息编号");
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
