import { splitAgentText } from "../../shared/attachments.ts";
import { askOf, systemMessageDedupeKey } from "../../shared/domain.ts";
import type { HistoryQuery } from "../../shared/history.ts";
import { HISTORY_SCAN_ROWS, HUB_SEARCH_DEFAULT_AROUND } from "../../shared/limits.ts";
import { unwrapWorkerReportText } from "../../shared/worker.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";
import type { HistoryOwner } from "./history-access.ts";
import { readRouterItem } from "./router.ts";
import { toMessage, type MessageDbRow } from "./rows.ts";
import { reference, REPORT } from "./task-group-pages.ts";

type Context = HistoryOwner & { db: Db; start: number };
type Key = { id: number };
const MAX = Number.MAX_SAFE_INTEGER;
const batch = HISTORY_SCAN_ROWS + 1;
export const missing = () => fail("not_found", "记录不可查");
export function historyContext(db: Db, owner: HistoryOwner): Context {
  const event = { event: "project.created", projectId: owner.project } as const;
  const marker = db.get<Key>(`SELECT id FROM messages WHERE conversation_id=? AND sender='system' AND kind='text'
      AND dedupe_key=? AND json_extract(meta,'$.event')='project.created' AND json_extract(meta,'$.projectId')=?`,
    owner.conversation, systemMessageDedupeKey(owner.conversation, event), owner.project);
  if (!marker) throw fail("forbidden", "项目起点无法核实，历史覆盖不完整");
  return { ...owner, db, start: marker.id };
}

// Queued inputs can stop or fail before delivery, even with a reserved turn.
const chat = `kind='text' AND worker_id IS NULL AND (meta IS NULL OR json_valid(meta))
  AND ((sender='user' AND json_extract(meta,'$.rewound') IS NOT 1
      AND (status IN ('delivered','processing','replied') OR (status IN ('stopped','failed') AND EXISTS (
        SELECT 1 FROM turn_inputs i JOIN turns t ON t.id=i.turn_id WHERE i.message_id=messages.id
          AND t.conversation_id=messages.conversation_id AND i.taken_at IS NOT NULL))))
    OR (sender='agent' AND json_extract(meta,'$.needsUser') IS NOT 1 AND json_extract(meta,'$.handover') IS NOT 1))`;

function readChat(c: Context, id: number) {
  const m = c.db.get<Pick<MessageDbRow, "sender" | "text" | "created_at" | "status">>(
    `SELECT sender,text,created_at,status FROM messages WHERE id=? AND conversation_id=? AND id>? AND ${chat}`, id, c.conversation, c.start);
  if (!m) return;
  return { id, sender: m.sender === "agent" ? "pm" : "user", text: splitAgentText(m.text).text, createdAt: m.created_at, status: m.status };
}

function outcome(c: Context, id: number) {
  const turns = c.db.all<{ turn: number; reply: number | null }>(`SELECT t.id turn,t.status,t.outcome,t.stop_source stopSource,
      i.role,i.taken_at takenAt,i.outcome inputOutcome,i.stop_source inputStop,
      CASE WHEN i.outcome='replied' AND i.taken_at IS NOT NULL AND t.reply_message_id>coalesce(i.after_message_id,0)
        THEN t.reply_message_id END reply
    FROM turn_inputs i JOIN turns t ON t.id=i.turn_id WHERE i.message_id=? AND t.conversation_id=? ORDER BY t.id LIMIT ?`, id, c.conversation, batch);
  if (turns.length === batch) throw fail("invalid", "处理轮次超出扫描范围，无法确认完整结果");
  return turns.map(t => ({
    ...t, reply: t.reply && c.db.get(`SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND id>? AND sender='agent' AND ${chat}`,
      t.reply, c.conversation, c.start) ? t.reply : null,
  }));
}

function chatRows(c: Context, q: Extract<HistoryQuery, { scope: "chat" }>, high: number, before: number) {
  const { db, conversation, start } = c;
  if (q.at) {
    const target = readChat(c, q.at);
    if (!target) throw missing();
    if (q.outcome) return [{ id: q.at, read: () => ({ ...target, turns: outcome(c, target.id) }) }];
    const count = q.around ?? HUB_SEARCH_DEFAULT_AROUND;
    const adjacent = (older: boolean) => db.all<Key>(`SELECT id FROM messages WHERE conversation_id=? AND id>? AND id<=?
      AND id ${older ? "<" : ">"} ? AND ${chat} ORDER BY id ${older ? "DESC" : "ASC"} LIMIT ?`, conversation, start, high, target.id, count);
    return [...adjacent(false).reverse(), target, ...adjacent(true)].filter(r => r.id <= before).map(({ id }) => ({ id, read: () => readChat(c, id) }));
  }
  return db.all<Key>(`SELECT id FROM messages WHERE conversation_id=? AND id>? AND id<=? AND kind='text'
    AND sender IN ('agent','user') ORDER BY id DESC LIMIT ?`, conversation, start, Math.min(before, (q.before ?? MAX) - 1), batch)
    .map(({ id }) => ({ id, read: () => {
      const row = readChat(c, id);
      return !q.sender || row?.sender === q.sender ? row : undefined;
    } }));
}

function decision(c: Context, id: number) {
  const { db, conversation, pm, project } = c;
  const original = id > 0 ? db.get<MessageDbRow>("SELECT * FROM messages WHERE id=? AND conversation_id=? AND sender='agent' AND kind='text'", id, conversation) : undefined;
  const m = original && toMessage(original);
  const ask = m && askOf(m);
  if (m && (!ask || m.meta?.blockerRef || m.meta?.appApprovalRef || m.meta?.sandboxApprovalRef || m.meta?.handover)) return;
  const itemId = id < 0 ? -id : db.get<Key>("SELECT id FROM router_items WHERE ask_message_id=? AND kind='decision'", id)?.id;
  const item = itemId ? readRouterItem(db, itemId) : undefined;
  if (item && (item.pmId !== pm || item.projectId !== project || item.conversationId !== conversation)) return;
  if (item && item.kind !== "decision") return;
  if (m?.meta?.gateRef && !ask?.gateRef) return;
  if (ask?.gateRef && !db.get("SELECT 1 FROM task_graphs WHERE id=? AND pm_id=? AND project_id=? AND conversation_id=?",
      ask.gateRef.graphId, pm, project, conversation)) return;
  if (!ask && !item) return;
  const resolution = item?.resolution;
  const choice = resolution?.chosenOption ?? ask?.chosenOption ?? null;
  const raw = resolution?.note ?? ask?.answerNote ?? "";
  const { text, attachments } = splitAgentText(raw);
  const note = text.trim() ? text : null;
  const supplement = !!note || !!attachments.length;
  const closed = ask?.closed || (item && !["pending", "resolved"].includes(item.status));
  const answered = ask?.answered || item?.status === "resolved";
  const state = closed ? "closed" : !answered ? "waiting" : choice || supplement ? "answered" : "unknown";
  return { id: m?.id ?? null, item: item?.id, graph: ask?.gateRef?.graphId, question: m?.text ?? item?.question, originalMissing: !m,
    options: ask?.options ?? item?.options, recommended: ask?.recommended, state,
    ...(state === "answered" ? { choice, note, hasAttachments: !!attachments.length,
      answer: choice ? supplement ? "both" : "choice" : "supplement", answeredAt: resolution?.resolvedAt ?? null } : {}),
    askedAt: m?.createdAt ?? item?.createdAt, updatedAt: m?.updatedAt ?? item?.updatedAt };
}

function decisions(c: Context, q: Extract<HistoryQuery, { scope: "decisions" }>, high: number, before: number) {
  const { db, conversation, start } = c;
  // A deleted card loses its message reference. Its decision still has an explicit project and conversation.
  const orphaned = q.message || (before > 0 && before !== MAX) ? [] : db.all<Key>(
    `SELECT id FROM router_items WHERE conversation_id=? AND project_id=? AND pm_id=? AND kind='decision'
      AND ask_message_id IS NULL AND id<=? ORDER BY id DESC LIMIT ?`,
    conversation, c.project, c.pm, Math.abs(before), batch);
  const messages = db.all<Key>(`SELECT id FROM messages WHERE conversation_id=? AND id>? AND id<=? AND sender='agent' AND kind='text'
    AND json_valid(meta) AND json_extract(meta,'$.needsUser')=1 ORDER BY id DESC LIMIT ?`,
    conversation, q.message ? Math.max(start, q.message - 1) : start, Math.min(before < 0 ? high : before, high, q.message ?? MAX), batch - orphaned.length);
  const ids = [...orphaned.map(r => -r.id), ...messages.map(r => r.id)];
  return ids.map(id => ({ id, read: () => {
    const record = decision(c, id);
    return !q.state || record?.state === q.state ? record : undefined;
  } }));
}

function handovers(c: Context, before: number, at?: number) {
  return c.db.all<Key>(`SELECT h.id FROM handovers h
    JOIN agent_sessions s ON s.id=h.from_session_id AND s.conversation_id=h.conversation_id AND s.role='pm' AND s.pm_id=?
    WHERE h.conversation_id=? AND h.cut_message_id>=? AND h.id<=?
      AND (h.to_session_id IS NULL OR EXISTS(SELECT 1 FROM agent_sessions t WHERE t.id=h.to_session_id AND t.conversation_id=h.conversation_id
        AND t.role='pm' AND t.pm_id=s.pm_id)) ORDER BY h.id DESC LIMIT ?`, c.pm, c.conversation, c.start, before, batch)
    .filter(r => !at || r.id === at).map(({ id }) => ({ id, read: () => c.db.get(`SELECT id,method,status,cut_message_id cut,
      from_session_id fromSession,to_session_id toSession,created_at createdAt,switched_at switchedAt,auto,
      CASE WHEN status IN ('switched','ready') THEN text END summary,'unverifiable' firstInput FROM handovers WHERE id=?`, id) }));
}

const ordinary = "pm_id=? AND project_id=? AND pm_conversation_id=? AND kind='task'";

function report(c: Context, message: number) {
  const r = c.db.get<{ id: number; worker_id: number; conversation_id: number; created_at: number; meta: string; text: string; title: string }>(
    `SELECT m.id,m.worker_id,m.conversation_id,m.created_at,m.meta,m.text,w.title
      FROM messages m JOIN workers w ON w.id=m.worker_id WHERE m.id=?`, message)!;
  const { reportedVerdict, reportedCommit, status, reviewFact } = reference(c.db, r);
  const number = c.db.get<{ n: number }>(`SELECT count(*) n FROM messages WHERE worker_id=? AND conversation_id=?
    AND id>? AND id<=? AND ${REPORT}`, r.worker_id, c.conversation, c.start, message)!.n;
  const text = unwrapWorkerReportText({ id: r.worker_id, title: r.title }, r.text);
  return { worker: r.worker_id, title: r.title, report: number, message, createdAt: r.created_at, text: splitAgentText(text).text,
    reportedVerdict, reportedCommit, status, currentValidity: "unverified",
    reviewFact: reviewFact && { sha: reviewFact.sha, verification: reviewFact.verification, checkedAt: reviewFact.checkedAt, replaced: reviewFact.replaced },
  };
}

function work(c: Context, q: Extract<HistoryQuery, { scope: "work" }>, high: number, before: number) {
  const { db, pm, project, conversation, start } = c;
  const workers = db.all<Key>(`SELECT id FROM workers WHERE ${ordinary} AND id<=? AND (? IS NULL OR id=?) ORDER BY id DESC LIMIT ?`,
    pm, project, conversation, before, q.worker ?? null, q.worker ?? null, batch);
  const tasks = workers.map(({ id }) => ({ id, read: () => {
    const w = db.get<{ title: string; task: string; status: string }>("SELECT title,task,status FROM workers WHERE id=?", id)!;
    return { worker: id, title: w.title, status: w.status, task: splitAgentText(w.task).text };
  }}));
  if ((q.worker && !q.report) || tasks.length === batch) return tasks;
  // Negative positions continue through report messages after the task list.
  const reports = db.all<Key>(`SELECT id FROM messages WHERE conversation_id=? AND id>? AND id<=? AND ${REPORT}
    AND worker_id IN (SELECT id FROM workers WHERE ${ordinary} AND (? IS NULL OR id=?))
    ORDER BY id ${q.report ? "ASC" : "DESC"} LIMIT ? OFFSET ?`,
    conversation, start, before < 0 ? -before : high, pm, project, conversation, q.worker ?? null, q.worker ?? null,
    q.report ? 1 : batch - tasks.length, (q.report ?? 1) - 1);
  const items = reports.map(({ id }) => ({ id: -id, read: () => report(c, id)}));
  return q.report ? items : [...tasks, ...items];
}

export function candidates(c: Context, q: HistoryQuery, high: number, before: number) {
  switch (q.scope) {
    case "chat": return chatRows(c, q, high, before);
    case "decisions": return decisions(c, q, high, before);
    case "handovers": return handovers(c, Math.min(before, q.id ?? MAX), q.id);
    case "work": return work(c, q, high, before);
  }
}
