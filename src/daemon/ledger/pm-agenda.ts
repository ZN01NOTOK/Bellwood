import { resultPage } from "./pm-results.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { pendingAsksSection } from "../../shared/pending-asks.ts";
import { systemMessageDedupeKey, type ConversationId, type MessageId, type PmId, type SessionId, type TaskGraphId } from "../../shared/domain.ts";
import { HANDOVER_USER_WORDS_ENTRY_MAX_CHARS, PM_AGENDA_GRAPHS_MAX, PM_RECENT_REQUESTS, PM_AGENDA_OUTSIDE_WORKERS_MAX } from "../../shared/limits.ts";
import {
  isGraphBlockNeedsPm, isGraphReadyNeedsPm, isOutsideWorkerNeedsPm,
  preambleAgendaSection, readyAgendaRef,
  type AgendaFooter, type AgendaGraphBlock, type AgendaOutsideItem, type AgendaStepLine, type PmAgenda,
} from "../../shared/pm-agenda.ts";
import type { Db } from "../store/index.ts";
import { CHECKLIST_REMINDER_SQL } from "./checklist-reminders.ts";
import { pendingAsksOfPm } from "./pending-asks.ts";
import { WORKER_REPORT_STATUS_LABELS, parseWorkerReport } from "../../shared/worker.ts";
import { lastWorkerIdOf, parseJsonOr, readStoredArtifact } from "./task-graphs/rows.ts";
import { slotViewsOf, type StepSlotView } from "./task-graphs/slots.ts";
import { GRAPH_TRIGGER_SQL, graphTriggersOf, waitingTriggersOf } from "./trigger-store.ts";
import type { TriggerId } from "../../shared/trigger.ts";
import { QUEUE_WAITING_SQL } from "./workers/queue-state.ts";

const graphSteps = `SELECT s.id, s.node_key, s.title, s.status, s.waiting_for, s.active_worker_id, s.worker_ids_json, s.artifact_json, s.gate_question,
         sl.slot, coalesce(st.state_since, s.updated_at) AS since,
         EXISTS (SELECT 1 FROM worker_sandbox_approvals a WHERE a.step_id = s.id AND a.worker_id = s.active_worker_id AND a.status = 'pending') AS approval,
         EXISTS (SELECT 1 FROM user_blocker_steps b WHERE b.step_id = s.id) AS blocker
    FROM task_graph_steps s LEFT JOIN task_graph_step_states st ON st.step_id = s.id
    LEFT JOIN task_graph_step_slots sl ON sl.step_id = s.id`;

interface AgendaStepRow {
  id: number;
  node_key: string;
  title: string;
  status: string;
  waiting_for: string | null;
  active_worker_id: number | null;
  worker_ids_json: string;
  artifact_json: string | null;
  gate_question: string | null;
  slot: string | null;
  since: number;
  approval: number;
  blocker: number;
}

interface GraphSummaryRow {
  id: TaskGraphId;
  title: string;
  steps: number;
  done: number;
  pending: number;
  running: number;
  waiting_user: number;
  waiting_pm: number;
  latest_step: number | null;
  done_keys: string;
  oldest_wait: number | null;
}

const graphSummaryColumns = `g.id, g.title, count(s.id) AS steps,
         count(CASE WHEN s.status = 'done' THEN 1 END) AS done,
         count(CASE WHEN s.status = 'pending' AND sl.queued_at IS NULL THEN 1 END) AS pending,
         count(CASE WHEN s.status = 'running' THEN 1 END) AS running,
         count(CASE WHEN s.waiting_for = 'pm' THEN 1 END) AS waiting_pm,
         count(CASE WHEN s.waiting_for = 'user' THEN 1 END) AS waiting_user,
         max(coalesce(st.state_since, s.updated_at)) AS latest_step,
         min(CASE WHEN s.waiting_for = 'pm' THEN coalesce(st.state_since, s.updated_at) END) AS oldest_wait`;
const activeGraphSummaries = `FROM task_graphs g LEFT JOIN task_graph_steps s ON s.graph_id = g.id
    LEFT JOIN task_graph_step_states st ON st.step_id = s.id
    LEFT JOIN task_graph_step_slots sl ON sl.step_id = s.id
   WHERE g.status = 'active' AND g.pm_id = ?`;

const graphReady = (row: GraphSummaryRow): boolean => row.steps > 0 && row.steps === row.done;

function waitingReason(db: Db, row: AgendaStepRow): string {
  const { artifact, checkpointPending } = readStoredArtifact(row.artifact_json);
  if (artifact?.reviewVerdict === "FAIL") return "审查判 FAIL";
  if (checkpointPending) return "检查点";
  if (row.gate_question !== null) return row.gate_question;
  const workerId = row.active_worker_id ?? lastWorkerIdOf(row);
  if (workerId === null) return "";
  const latest = db.get<{ event: string; status: string | null; summary: string | null; text: string }>(
    `SELECT meta ->> '$.event' AS event, meta ->> '$.status' AS status, meta ->> '$.summary' AS summary, text
       FROM messages WHERE worker_id = ? AND kind = 'worker' AND json_valid(meta)
        AND meta ->> '$.event' IN ('report', 'turn_failed', 'worktree_failed') ORDER BY id DESC LIMIT 1`,
    workerId,
  );
  if (latest === undefined) return "";
  if (latest.event === "turn_failed") return latest.summary || "本轮失败";
  if (latest.event === "worktree_failed") return latest.summary || "工作区未能启动";
  if (latest.status === "problem" || latest.status === "gave_up") return [WORKER_REPORT_STATUS_LABELS[latest.status], latest.summary].filter(Boolean).join("：");
  const parsed = parseWorkerReport(latest.text);
  if (parsed.kind === "ok" && parsed.report.deviation !== null) return `有偏离：${parsed.report.deviation}`;
  if (latest.status === "unformatted") return "汇报没按格式";
  return "";
}

/** Null for a pending step: one queued for a free slot starts in the drain that follows this write, so it waits on nobody. */
function stepLineOf(db: Db, row: AgendaStepRow, slots: ReadonlyMap<number, StepSlotView>): AgendaStepLine | null {
  const base = { key: row.node_key, title: row.title, since: row.since };
  if (row.status === "running") return { ...base, state: { kind: "running", workerId: row.active_worker_id, slot: row.slot } };
  if (row.status === "pending") {
    const queue = slots.get(row.id)?.queue;
    return row.slot === null || queue === undefined ? null : { ...base, state: { kind: "queued_slot", slot: row.slot, ...queue } };
  }
  if (row.waiting_for === "pm") return { ...base, state: { kind: "waiting_pm", reason: waitingReason(db, row) } };
  const reason = row.approval ? "确认 Worker 沙箱" : row.blocker ? "动手" : "拍板";
  return { ...base, state: { kind: "waiting_user", reason } };
}

function graphBlockOf(db: Db, row: GraphSummaryRow, triggerId: TriggerId | null): AgendaGraphBlock {
  const ready = graphReady(row);
  const oldestNeedsPmSince = ready ? row.latest_step : row.oldest_wait;
  const rows = ready ? [] : db.all<AgendaStepRow>(
    `${graphSteps} WHERE s.graph_id = ? AND (s.status IN ('running', 'waiting') OR (s.status = 'pending' AND sl.queued_at IS NOT NULL))
       ORDER BY CASE WHEN s.waiting_for = 'pm' THEN 0 ELSE 1 END, s.sort_order, s.id`,
    row.id,
  );
  const slots = slotViewsOf(db, rows.filter((step) => step.status === "pending").map((step) => step.id));
  const steps = rows.flatMap((step) => stepLineOf(db, step, slots) ?? []);
  return {
    graphId: row.id, title: row.title, stepCount: row.steps, doneCount: row.done, pendingCount: row.pending,
    readyToFinish: ready, steps, doneKeys: parseJsonOr<string[]>(row.done_keys, []), triggerId,
    needsPm: isGraphBlockNeedsPm({ readyToFinish: ready, triggerId, oldestNeedsPmSince, steps }), oldestNeedsPmSince,
  };
}

const OUTSIDE_WORKER_RUNNING_SQL =
  `NOT EXISTS (SELECT 1 FROM worker_sandbox_approvals a WHERE a.worker_id = w.id AND a.status = 'pending')
   AND (
     (w.workspace = 'worktree' AND w.base_commit IS NULL)
     OR EXISTS (SELECT 1 FROM turns t WHERE t.conversation_id = w.worker_conversation_id AND t.status = 'running')
     OR EXISTS (SELECT 1 FROM agent_sessions a JOIN turn_background_waits b ON b.session_id = a.id WHERE a.worker_id = w.id)
     OR EXISTS (
       SELECT 1 FROM messages m
        WHERE m.conversation_id = w.worker_conversation_id
          AND m.status IN ('queued', 'delivered', 'processing')
          AND NOT ${CHECKLIST_REMINDER_SQL}
     )
   )`;

function runningWorkers(db: Db, pmId: PmId): AgendaOutsideItem[] {
  return db.all<{ workerId: number; title: string; since: number }>(
    `SELECT w.id workerId, w.title, coalesce((SELECT max(created_at) FROM messages
       WHERE worker_id=w.id AND sender IN ('pm','user')), w.created_at) since FROM workers w
      WHERE w.pm_id=? AND w.status='open' AND ${OUTSIDE_WORKER_RUNNING_SQL}
        AND NOT EXISTS (SELECT 1 FROM worker_side_chats sc WHERE sc.worker_id=w.id)
        AND NOT EXISTS (SELECT 1 FROM task_graph_steps s WHERE s.active_worker_id=w.id)
        AND NOT ${QUEUE_WAITING_SQL("w.id")} ORDER BY since, w.id LIMIT ?`, pmId, PM_AGENDA_OUTSIDE_WORKERS_MAX,
  ).map(row => ({ kind: "worker_running", ...row }));
}

function triggerItems(db: Db, pmId: PmId): AgendaOutsideItem[] {
  return waitingTriggersOf(db, pmId).map(({ id, name, createdAt, graphId, workerId }) => ({
    kind: "trigger", triggerId: id, name, since: createdAt, graphId, workerId,
  }));
}

export function pmAgendaOf(db: Db, pmId: PmId, now: number, after = 0): PmAgenda {
  const rows = db.all<GraphSummaryRow & { graph_count: number }>(
    `SELECT count(*) OVER () AS graph_count, ${graphSummaryColumns},
            json_group_array(s.node_key) FILTER (WHERE s.status = 'done') AS done_keys
       ${activeGraphSummaries}
      GROUP BY g.id
      ORDER BY coalesce(oldest_wait, CASE WHEN steps > 0 AND steps = done AND NOT ${GRAPH_TRIGGER_SQL} THEN latest_step END) IS NULL,
               coalesce(oldest_wait, CASE WHEN steps > 0 AND steps = done AND NOT ${GRAPH_TRIGGER_SQL} THEN latest_step END),
               g.updated_at DESC, g.id DESC
      LIMIT ?`,
    pmId, PM_AGENDA_GRAPHS_MAX,
  );
  const page = resultPage(db, pmId, after);
  const triggers = graphTriggersOf(db, rows.map((row) => row.id));
  return {
    pmId, at: now, graphs: rows.map((row) => graphBlockOf(db, row, triggers.get(row.id)?.triggerId ?? null)),
    omittedGraphs: (rows[0]?.graph_count ?? 0) - rows.length, outside: [...page.items, ...triggerItems(db, pmId), ...runningWorkers(db, pmId)],
    moreResults: page.remaining ? `还有 ${page.remaining} 条，用 ${HUB_COMMAND} status --after ${page.last} 看` : undefined,
    userCards: pendingAsksOfPm(db, pmId).length,
  };
}

export function graphReadySince(db: Db, pmId: PmId, graphId: TaskGraphId): number | null {
  const row = db.get<GraphSummaryRow>(`SELECT ${graphSummaryColumns} ${activeGraphSummaries} AND g.id = ? GROUP BY g.id`, pmId, graphId);
  return row !== undefined && graphReady(row) ? row.latest_step : null;
}

export function isPmAgendaItemOpen(db: Db, pmId: PmId, ref: string): boolean {
  const ready = /^graph:(\d+):ready@(\d+)$/u.exec(ref);
  if (ready !== null) {
    const graphId = Number(ready[1]);
    const since = graphReadySince(db, pmId, graphId);
    const triggerId = graphTriggersOf(db, [graphId]).get(graphId)?.triggerId ?? null;
    return since === Number(ready[2]) && isGraphReadyNeedsPm({ readyToFinish: since !== null, triggerId, oldestNeedsPmSince: since });
  }
  const step = /^graph:(\d+):step:(.+):waiting_pm@(\d+)$/u.exec(ref);
  if (step !== null) {
    return db.get(
      `SELECT 1 FROM task_graphs g JOIN task_graph_steps s ON s.graph_id = g.id
        LEFT JOIN task_graph_step_states st ON st.step_id = s.id
        WHERE g.id = ? AND g.pm_id = ? AND g.status = 'active' AND s.node_key = ? AND s.status = 'waiting' AND s.waiting_for = 'pm'
          AND coalesce(st.state_since, s.updated_at) = ?`,
      Number(step[1]), pmId, step[2]!, Number(step[3]),
    ) !== undefined;
  }
  const result = /^result:(\d+)@(\d+)$/u.exec(ref);
  if (!result) return false;
  const item = resultPage(db, pmId, 0, Number(result[1])).items[0];
  return item?.since === Number(result[2]) && (item.kind === "trigger_result" ||
    (item.kind === "worker_report" && isOutsideWorkerNeedsPm(item)));
}

interface CursorRow {
  version: number;
  last_message_id: MessageId | null;
  compaction_id: number;
}

/** `preamble` is the opening brief written in the same input; when it already shows the whole list, the first snapshot is recorded without repeating it. */
export function pmAgendaFooterFor(db: Db, sessionId: SessionId, now: number, preamble?: string): AgendaFooter {
  const session = db.get<{ pm_id: PmId; conversation_id: ConversationId }>("SELECT pm_id, conversation_id FROM agent_sessions WHERE id = ? AND role = 'pm' AND pm_id IS NOT NULL AND conversation_id IS NOT NULL", sessionId);
  if (session === undefined) return { kind: "none" };
  const row = db.get<CursorRow>("SELECT * FROM pm_agenda_cursors WHERE session_id = ?", sessionId);
  const compactionKey = systemMessageDedupeKey(session.conversation_id, { event: "context.compacted", sessionId, uuid: "*", trigger: null });
  const compactionId = db.get<{ id: MessageId | null }>("SELECT max(id) AS id FROM messages WHERE dedupe_key GLOB ?", compactionKey)?.id ?? 0;
  if (row && row.last_message_id !== null && compactionId <= row.compaction_id) return { kind: "none" };
  if (!row && !compactionId && !db.get("SELECT 1 FROM agent_sessions WHERE conversation_id=? AND id<?", session.conversation_id, sessionId)) return { kind: "none" };
  const agenda = pmAgendaOf(db, session.pm_id, now);
  const lines: string[] = [];
  const section = preambleAgendaSection(agenda, now);
  if ((agenda.graphs.length || agenda.outside.length) && !preamble?.includes(section)) lines.push(section);
  if (agenda.userCards) {
    const cards = pendingAsksSection(pendingAsksOfPm(db, session.pm_id), now);
    if (!preamble?.includes(cards)) lines.push(cards);
  }
  if (!preamble) {
    const recent = db.all<{ id: number; text: string | null }>(`SELECT id, CASE WHEN length(text)<=? THEN text END text
      FROM messages WHERE conversation_id=?
      AND sender='user' AND status IN ('replied','failed','stopped') AND coalesce(meta->>'$.rewound',0)=0 ORDER BY id DESC LIMIT ?`,
      HANDOVER_USER_WORDS_ENTRY_MAX_CHARS, session.conversation_id, PM_RECENT_REQUESTS);
    if (recent.length) lines.push("最近的用户要求：", ...recent.reverse().map(row => row.text === null
      ? `长消息 #${row.id}，用 ${HUB_COMMAND} search --at ${row.id} 查原文` : JSON.stringify(row.text)));
  }
  return { kind: "snapshot", version: (row?.version ?? 0) + 1, lines: [], text: lines.join("\n"), compactionId };
}

export function quietChats(db: Db, conversation: number) {
  return db.all<{ id: number; worker: number }>(`SELECT m.id,w.id worker FROM workers w
    JOIN messages m ON m.conversation_id=w.worker_conversation_id AND m.worker_id=w.id
    WHERE w.pm_conversation_id=? AND m.sender='agent' AND m.kind='text' AND m.meta->>'$.quiet'=1
      AND m.meta->>'$.toldIn' IS NULL ORDER BY m.id LIMIT ?`, conversation, PM_AGENDA_OUTSIDE_WORKERS_MAX);
}

export function chatNote(rows: { worker: number }[]) {
  return rows.length ? `用户与 Worker #${[...new Set(rows.map(r => r.worker))].join("、#")} 有新直聊。` : "";
}

export function invalidateReclaimedAgendaIn(db: Db, sessionId: SessionId, messageIds: readonly MessageId[]): void {
  db.run(`UPDATE messages SET meta=json_remove(meta,'$.toldIn') WHERE (conversation_id=(SELECT conversation_id FROM agent_sessions WHERE id=?)
    OR conversation_id IN (SELECT worker_conversation_id FROM workers WHERE pm_conversation_id=(SELECT conversation_id FROM agent_sessions WHERE id=?)))
    AND meta->>'$.quiet'=1 AND meta->>'$.toldIn' IN (SELECT value FROM json_each(?))`, sessionId, sessionId, JSON.stringify(messageIds));
  db.run(
    `UPDATE pm_agenda_cursors SET last_message_id = NULL
      WHERE session_id = ? AND EXISTS (
        SELECT 1 FROM messages m WHERE m.id IN (SELECT value FROM json_each(?))
          AND m.session_id = ? AND m.status = 'delivered' AND m.id = pm_agenda_cursors.last_message_id
      )`,
    sessionId, JSON.stringify(messageIds), sessionId,
  );
}

export function recordAgendaDeliveredIn(db: Db, sessionId: SessionId, messageId: MessageId, footer: AgendaFooter, now: number): void {
  if (footer.kind === "none") return;
  if (footer.quiet) db.run(`UPDATE messages SET meta=json_set(meta,'$.toldIn',CAST(? AS INTEGER))
    WHERE id IN (SELECT value FROM json_each(?)) AND meta->>'$.quiet'=1`, messageId, JSON.stringify(footer.quiet));
  if (footer.kind !== "snapshot") return;
  // A late write to a superseded session must not recreate the row the switch deleted.
  db.run(
    `INSERT INTO pm_agenda_cursors (session_id, version, lines_json, deltas_since_snapshot, last_message_id, delivered_at, compaction_id)
     SELECT ?, ?, ?, 0, ?, ?, ? WHERE NOT EXISTS (
       SELECT 1 FROM agent_sessions s JOIN agent_sessions n ON n.conversation_id = s.conversation_id AND n.generation > s.generation
        WHERE s.id = ?
     )
     ON CONFLICT (session_id) DO UPDATE SET version = excluded.version, lines_json = excluded.lines_json,
       deltas_since_snapshot = 0,
       last_message_id = excluded.last_message_id, delivered_at = excluded.delivered_at, compaction_id = excluded.compaction_id
     WHERE pm_agenda_cursors.version < excluded.version`,
    sessionId, footer.version, JSON.stringify(footer.lines), messageId, now, footer.compactionId ?? 0, sessionId,
  );
}

export function dropAgendaCursorIn(db: Db, sessionId: SessionId): void {
  db.run("DELETE FROM pm_agenda_cursors WHERE session_id = ?", sessionId);
}

export function isReadyAgendaNoticeCurrent(db: Db, pmId: PmId, graphId: TaskGraphId, since: number): boolean {
  return isPmAgendaItemOpen(db, pmId, readyAgendaRef(graphId, since));
}
