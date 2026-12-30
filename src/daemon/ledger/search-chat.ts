import type { Reader } from "./search-cursor.ts";
import { win32 } from "node:path";
import { ATTACHMENTS_HEADING, attachmentsOf, splitAgentText, type Attachment } from "../../shared/attachments.ts";
import { askOf, isHandoverTraffic, systemEventOf, type AskMeta, type Message, type TaskDecision } from "../../shared/domain.ts";
import { feishuOriginOf } from "../../shared/feishu.ts";
import { splitAskCardText } from "../../shared/hub-limits.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import type { RouterDecisionItem } from "../../shared/router.ts";
import type { Db } from "../store/index.ts";
import { UPLOAD_ID } from "../uploads.ts";
import { approvalLabels, approvalStatusLabel, stepSource } from "./ask-history.ts";
import { routerAskStatus, stepAskStatus } from "./pending-asks.ts";
import { routerDecisionText, resolveWakeupRef, toRouterItem, type RouterItemDbRow } from "./router.ts";
import { toMessage, type MessageDbRow } from "./rows.ts";
import { systemWakeupKey } from "./system-wakeups.ts";
import { decisionOf } from "./task-graphs/rows.ts";

export interface SearchChat {
  id: number;
  where: "user" | "pm" | "handover";
  label?: string;
  createdAt: number;
  text: string;
  userText?: string;
  noticeId?: number;
  original?: SearchChat;
  lookup?: string;
  answer?: {
    text: string;
    source: string;
    label: string;
    words: string;
    by: "user" | "pm" | "unknown";
    at: number | undefined;
    anchor: number | undefined;
    afterMessage: boolean;
  };
}

function withNames(text: string, attachments: Attachment[]): string {
  return [text, ...attachments.map(a => a.name.split(/[\\/]/u).at(-1))].filter(Boolean).join("\n");
}

function uploadEntry(line: string) {
  const raw = line.replace(/^\s*[-*+]\s+/u, "");
  const fence = /^`+/u.exec(raw)?.[0] ?? "";
  if (!win32.isAbsolute(raw.slice(fence.length))) return;
  const [file] = splitAgentText(`${ATTACHMENTS_HEADING}\n${line}`).attachments;
  const end = fence ? raw.indexOf(fence, fence.length) : -1;
  const path = file?.path ?? raw.slice(fence.length, end < 0 ? undefined : end);
  const { dir, base, root } = win32.parse(path);
  if (!base || dir === root) return;
  const suffix = file || end < 0 ? "" : raw.slice(end + fence.length);
  const folder = win32.dirname(dir);
  return {
    folder: path.startsWith("/") ? folder : win32.normalize(folder).toLowerCase(),
    known: !!file || UPLOAD_ID.test(win32.basename(dir)),
    wrapped: line.startsWith("- `"),
    text: (file?.name ?? base) + suffix,
  };
}

export function searchableAttachmentText(note: string): string {
  if (!note.includes(ATTACHMENTS_HEADING)) return note;
  const lines = note.split(/\r?\n/u);
  const result: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const heading = lines[i]!;
    if (!heading.trimEnd().endsWith(ATTACHMENTS_HEADING)) {
      result.push(heading);
      continue;
    }
    const start = i;
    while (/^\s*(?:[-*+]\s+|`*(?:[a-z]:)?[\\/])/iu.test(lines[i + 1] ?? "")) i++;
    const entries = lines.slice(start + 1, i + 1).map(uploadEntry);
    const roots = new Set(entries.flatMap(entry => entry?.known ? [entry.folder] : []));
    // Without a valid upload id, only the first explicitly wrapped path can establish a root.
    const first = entries[0];
    if (!roots.size && first?.wrapped) roots.add(first.folder);
    if (!roots.size) {
      result.push(lines.slice(start, i + 1).join("\n"));
      continue;
    }
    const items = entries.map((entry, index) => entry && roots.has(entry.folder) ? entry.text : lines[start + index + 1]);
    result.push(heading.slice(0, heading.lastIndexOf(ATTACHMENTS_HEADING)) + items.join("\n"));
  }
  return result.join("\n");
}

function visible(m: Message): boolean {
  return m.kind === "text" && m.status !== "cancelled" && m.meta?.rewound !== true && !isHandoverTraffic(m);
}

function noticeRef(m: Message): string | null {
  const event = systemEventOf(m);
  if (event?.event !== "pm.wakeup" || event.source !== "router" || typeof event.ref !== "string" ||
      !/^router-resolve:[1-9]\d*:[\s\S]+$/u.test(event.ref) || !visible(m) ||
      m.dedupeKey !== systemWakeupKey(m.conversationId, "router", event.ref)) return null;
  return event.ref;
}

export function delivered(m: Pick<Message, "status" | "meta">): boolean {
  return m.status === "delivered" || m.status === "processing" || m.status === "replied" ||
    (m.status === "stopped" && m.meta?.deliveryConfirmed === true);
}

const UNKNOWN = "拍板记录，决定人未确认";

// Only the delivered text is readable after retention. A legacy question can itself contain note delimiters.
function verifiedNote(m: Message, ask: AskMeta, notice: Message): string | undefined {
  const note = ask.answerNote ?? "";
  const raw = m.text.trim();
  const split = raw && splitAskCardText(raw, false);
  const questions = split && split.ok ? [split.card.question, raw] : [raw];
  for (const question of questions) {
    if (notice.text === routerDecisionText(question, ask.chosenOption ?? null, note)) {
      return searchableAttachmentText(notice.text.slice(notice.text.length - note.length));
    }
  }
}

function plain(m: Message, access: Reader["access"]): SearchChat | null {
  const base = { id: m.id, createdAt: m.createdAt, text: m.text };
  if (m.sender === "user") {
    const text = withNames(m.text, attachmentsOf(m));
    if (!text.trim()) return null;
    const origin = feishuOriginOf(m);
    if (m.meta?.origin != null && origin?.role !== "owner") {
      return { ...base, where: "user", text, label: origin?.role === "guest" ? "访客" : "来源未确认" };
    }
    return { ...base, where: "user", text, userText: text };
  }
  if (!m.text.trim()) return null;
  if (m.sender === "agent") return { ...base, where: "pm", ...(access === "task" && { label: "项目经理" }) };
  if (systemEventOf(m)?.event === "session.renewed") return { ...base, where: "handover" };
  if (access !== "side_chat" && delivered(m) && noticeRef(m)) {
    return { ...base, where: "pm", noticeId: m.id, label: `${UNKNOWN}（原卡关联不可确认，可能重复）`, text: searchableAttachmentText(m.text) };
  }
  return null;
}

interface Card {
  m: Message;
  ask: AskMeta;
  item?: RouterDecisionItem;
  step?: TaskDecision;
  approval?: string;
  notice?: Message;
}

function loadItems(db: Db, cards: Map<number, Card>, conversationId: number): void {
  const ids = [...cards.values()].filter(({ ask }) => !ask.gateRef && !ask.blockerRef && !ask.appApprovalRef && !ask.sandboxApprovalRef);
  if (!ids.length) return;
  const rows = db.all<RouterItemDbRow>(
    `SELECT i.* FROM router_items i JOIN conversations c ON c.id = i.conversation_id AND c.pm_id = i.pm_id
     WHERE i.conversation_id = ? AND i.kind = 'decision'
       AND i.ask_message_id IN (SELECT value FROM json_each(?)) ORDER BY i.id`,
    conversationId, JSON.stringify(ids.map(c => c.m.id)));
  for (const row of rows) {
    const item = toRouterItem(row);
    if (item.kind === "decision") cards.get(row.ask_message_id!)!.item = item;
  }
}

function loadSteps(db: Db, cards: Map<number, Card>, conversationId: number): void {
  const steps = [...cards.values()].filter(c => c.ask.gateRef && !savedDecision(c.m));
  if (!steps.length) return;
  const rows = db.all<{ id: number; decision_json: string }>(
    `SELECT s.gate_ask_message_id AS id, s.decision_json FROM json_each(?) j
     JOIN task_graphs g ON g.id = j.value ->> 'graphId' AND g.conversation_id = ?
     JOIN task_graph_steps s ON s.graph_id = g.id AND s.node_key = j.value ->> 'nodeKey'
       AND s.gate_ask_message_id = j.value ->> 'id' WHERE s.decision_json IS NOT NULL`,
    JSON.stringify(steps.map(c => ({ id: c.m.id, ...c.ask.gateRef }))), conversationId);
  for (const row of rows) {
    const step = decisionOf(row);
    const card = cards.get(row.id)!;
    if (step && step.choice === (card.ask.chosenOption ?? null) && (step.note || "") === (card.ask.answerNote ?? "")) card.step = step;
  }
}

function loadApprovals(db: Db, cards: Map<number, Card>, conversationId: number): void {
  for (const field of ["appApprovalRef", "sandboxApprovalRef"] as const) {
    const refs = [...cards.values()].filter(c => c.ask[field]).map(c => ({ id: c.m.id, ...c.ask[field] }));
    if (!refs.length) continue;
    const table = field === "appApprovalRef" ? "worker_app_approvals" : "worker_sandbox_approvals";
    for (const row of db.all<{ id: number; status: string }>(
      `SELECT a.message_id AS id, a.status FROM json_each(?) j JOIN ${table} a
       ON a.id = j.value ->> 'approvalId' AND a.worker_id = j.value ->> 'workerId'
       AND a.message_id = j.value ->> 'id' AND a.conversation_id = ?`, JSON.stringify(refs), conversationId)) {
      cards.get(row.id)!.approval = row.status;
    }
  }
}

function savedDecision(m: Message) {
  const d = m.meta?.decision;
  if (!d || typeof d !== "object" || !("at" in d) || typeof d.at !== "number") return;
  if ("ref" in d && typeof d.ref === "string") return { ref: d.ref, at: d.at };
  if ("by" in d && (d.by === "pm" || d.by === "user" || d.by === "unknown") && "after" in d && typeof d.after === "number") {
    return { by: d.by, after: d.after, at: d.at } as const;
  }
}

function loadNotices(db: Db, cards: Map<number, Card>, conversationId: number): void {
  const keys = new Map<string, Card>();
  for (const card of cards.values()) {
    const { item, m, ask } = card;
    if (ask.gateRef || ask.closed || ask.blockerRef || ask.appApprovalRef || ask.sandboxApprovalRef) continue;
    const ref = item ? item.status === "resolved" && item.resolution?.clientId && resolveWakeupRef(item.id, item.resolution.clientId)
      : savedDecision(m)?.ref;
    if (ref) keys.set(systemWakeupKey(conversationId, "router", ref), card);
  }
  if (!keys.size) return;
  // Drive the unique lookup from the keys so SQLite does not scan the conversation for every batch.
  for (const row of db.all<MessageDbRow>(
    `SELECT m.* FROM json_each(?) j CROSS JOIN messages m ON m.dedupe_key = j.value
     WHERE m.conversation_id = ?`, JSON.stringify([...keys.keys()]), conversationId)) {
    const n = toMessage(row);
    const card = keys.get(n.dedupeKey)!;
    if (n.id > card.m.id && noticeRef(n) && (n.meta?.askMessageId === undefined || n.meta.askMessageId === card.m.id)) {
      card.notice = n;
    }
  }
}

const cardLabels = {
  raw: "通知原文（未拆分）",
  hint: "有补充说明",
  missing: "补充说明原文当前不可查",
  selected: "已选",
  custom: "已回答，未选择选项",
  unknown: "已结束，回答内容未知",
  note: "补充说明",
  answered: "已回答",
  recommended: "推荐",
  unselected: "未选",
  status: "状态",
} as const;

function answerOf(card: Card, access: Reader["access"]): SearchChat["answer"] {
  const { m, ask, item, step, notice } = card;
  const status = item ? routerAskStatus(item) : stepAskStatus(ask, m.updatedAt);
  if (status.state !== "answered" || ask.closed) return;
  const saved = savedDecision(m);
  const by = ask.gateRef && saved?.by ? saved.by : step ? stepSource(step.decidedBy, step.clientId) : "unknown";
  const at = ask.gateRef ? saved?.at ?? step?.decidedAt : item?.resolution?.resolvedAt ?? saved?.at ?? notice?.createdAt;
  const anchor = ask.gateRef ? saved?.after : notice?.id;
  const choice = item?.resolution ? status.choice : ask.chosenOption;
  const note = ask.gateRef || item ? status.note : null;
  const shown = access !== "side_chat" && notice && delivered(notice) ? notice : undefined;
  const verified = shown && (!item || access === "task") ? verifiedNote(m, ask, shown) : undefined;
  const detail = note && access === "pm" ? searchableAttachmentText(note) : verified ?? "";
  const unparsed = shown && !item && verified === undefined ? `${cardLabels.raw}：\n${searchableAttachmentText(shown.text)}` : "";
  const hint = access !== "pm" && note && !detail ? (access === "task" ? "有补充说明，请项目经理核实" : cardLabels.hint) :
    !detail && !unparsed && ask.answerNote ? cardLabels.missing : "";
  const source = by === "user" ? "用户答复" : by === "pm" ? "PM 定案" : UNKNOWN;
  const time = at === undefined ? "时间待核实" : new Date(at).toISOString();
  const label = `${source}（${time}${shown ? `，通知 #${shown.id}` : ""}）`;
  const outcome = choice ? `${cardLabels.selected}「${choice}」` : detail || hint ? cardLabels.custom : cardLabels.unknown;
  const text = [outcome, detail && `${cardLabels.note}：${detail}`, hint, unparsed].filter(Boolean).join("\n");
  return { text, source, label, words: [choice, detail].filter(Boolean).join("\n"), by, at, anchor, afterMessage: ask.gateRef !== undefined };
}

function projectCard(card: Card, access: Reader["access"]): SearchChat {
  const { m, ask, item, notice } = card;
  const approval = ask.appApprovalRef || ask.sandboxApprovalRef;
  const closed = ask.closed || item?.status === "superseded";
  const answer = approval || ask.blockerRef ? undefined : answerOf(card, access);
  const choice = item?.resolution ? item.resolution.chosenOption : ask.chosenOption;
  const status = approval ? approvalStatusLabel(ask, card.approval) : closed ? approvalLabels.closed :
    answer || ask.answered ? cardLabels.answered : approvalLabels.pending;
  const values = ask.options ?? item?.options ?? [];
  const options = values.map((opt, i) => {
    const recommended = opt === ask.recommended ? cardLabels.recommended : "";
    const selected = answer && opt !== choice ? cardLabels.unselected : "";
    const flags = [recommended, selected].filter(Boolean).join("，");
    return `${i + 1}. ${opt}${flags ? `（${flags}）` : ""}`;
  });
  const lookup = ask.gateRef ? `--message ${m.id}` : item?.id;
  const rejected = answer && ask.recommended && ask.recommended !== choice ? "，推荐项未选" : "";
  const text = [m.text, ...options, `${cardLabels.status}：${status}`].join("\n");
  return {
    id: m.id, where: "pm", label: `提问（${new Date(m.createdAt).toISOString()}${rejected}）`, createdAt: m.createdAt, text, answer,
    lookup: access !== "task" && answer && lookup !== undefined ? `${HUB_COMMAND} ask show ${lookup}` : undefined,
    noticeId: answer && access !== "side_chat" && notice && delivered(notice) ? notice.id : undefined,
  };
}

export function searchChatPage(db: Db, rows: MessageDbRow[], access: Reader["access"], resolveLinks = true): SearchChat[] {
  const messages = rows.filter(row => access !== "task" || row.worker_id === null).map(toMessage).filter(visible);
  const cards = new Map<number, Card>();
  for (const m of messages) {
    const ask = askOf(m);
    if (ask) cards.set(m.id, { m, ask });
  }
  if (cards.size) {
    const conversationId = messages[0]!.conversationId;
    loadItems(db, cards, conversationId);
    loadSteps(db, cards, conversationId);
    loadApprovals(db, cards, conversationId);
    loadNotices(db, cards, conversationId);
  }
  const results = messages.flatMap(m => {
    const card = cards.get(m.id);
    return (card ? projectCard(card, access) : plain(m, access)) ?? [];
  });
  if (resolveLinks && access !== "side_chat") linkNotices(db, messages, results, access);
  return results;
}

function linkNotices(db: Db, messages: Message[], results: SearchChat[], access: Reader["access"]): void {
  const linked = new Map<number, SearchChat>();
  for (const card of results) {
    if (card.answer && card.noticeId) linked.set(card.noticeId, card);
  }
  const refs = messages.flatMap(m => {
    if (linked.has(m.id)) return [];
    const ref = noticeRef(m);
    return ref && delivered(m) ? [{ id: m.meta?.askMessageId, item: Number(ref.split(":")[1]) }] : [];
  });
  const rows = !refs.length ? [] : db.all<MessageDbRow>(
    `SELECT DISTINCT m.* FROM json_each(?) j
      LEFT JOIN router_items i ON i.id = j.value ->> 'item' AND i.kind = 'decision'
      JOIN messages m ON m.id = coalesce(j.value ->> 'id', i.ask_message_id)
     WHERE m.conversation_id = ? AND m.sender = 'agent'`,
    JSON.stringify(refs), messages[0]!.conversationId);
  for (const card of searchChatPage(db, rows, access, false)) {
    if (card.answer && card.noticeId) linked.set(card.noticeId, card);
  }
  for (const notice of results) {
    const card = linked.get(notice.id);
    if (!card?.answer) continue;
    notice.original = card;
    notice.lookup = card.lookup;
    notice.label = `${UNKNOWN}（原消息 #${card.id}）`;
    notice.text = card.answer.text;
  }
}
