import { createHash } from "node:crypto";
import { HUB_REQUEST_TIMEOUT_MS, HUB_SEARCH_DEFAULT_AROUND, HUB_SEARCH_READ_BATCH, HUB_SEARCH_WINDOW_CARDS } from "../../shared/limits.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";
import type { MessageDbRow } from "./rows.ts";
import { searchChatPage, type SearchChat } from "./search-chat.ts";
import { restart, type Position, type Reader, type SearchWindow } from "./search-cursor.ts";

export interface ReadEvent {
  position: Position;
  row: SearchChat;
  target?: boolean;
  reply?: boolean;
}

function compare(a: Position, b: Position) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3];
}

function lookup(db: Db, reader: Reader, id: number) {
  const rows = db.all<MessageDbRow>("SELECT * FROM messages WHERE conversation_id=? AND id=?", reader.conversation, id);
  const [row] = searchChatPage(db, rows, reader.pm);
  if (!row) throw fail("not_found", "该消息不可查阅");
  return row;
}

function* scan(db: Db, reader: Reader, lo: number, hi: number, reverse = false, source: "chat" | "cards" | "user" = "chat") {
  const filter = source === "cards" ? `AND meta IS NOT NULL AND (
    (sender='agent' AND instr(meta,'needsUser')) OR (sender='system' AND instr(meta,'router')) OR instr(meta,'\\u'))` :
    source === "user" ? "AND sender='user'" : "";
  while (lo <= hi) {
    const rows = db.all<MessageDbRow>(
      `SELECT * FROM messages WHERE conversation_id=? AND kind='text' AND id BETWEEN ? AND ?
       ${filter}
       ORDER BY id ${reverse ? "DESC" : "ASC"} LIMIT ?`, reader.conversation, lo, hi, HUB_SEARCH_READ_BATCH);
    if (performance.now() - reader.started > HUB_REQUEST_TIMEOUT_MS) {
      throw fail("conflict", "查询时间过长，请重试或用 --at 缩小范围");
    }
    yield* searchChatPage(db, rows, reader.pm);
    if (rows.length < HUB_SEARCH_READ_BATCH) break;
    if (reverse) hi = rows.at(-1)!.id - 1;
    else lo = rows.at(-1)!.id + 1;
  }
}

function* cards(db: Db, reader: Reader, state: SearchWindow) {
  if (state.cardIds) {
    for (let i = 0; i < state.cardIds.length; i += HUB_SEARCH_READ_BATCH) {
      const ids = state.cardIds.slice(i, i + HUB_SEARCH_READ_BATCH);
      const rows = db.all<MessageDbRow>(
        "SELECT * FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND conversation_id=? ORDER BY id",
        JSON.stringify(ids), reader.conversation);
      yield* searchChatPage(db, rows, reader.pm);
    }
    return;
  }
  const ids: number[] = [];
  for (const row of scan(db, reader, 1, state.ceiling, false, "cards")) {
    if (!row.label || row.where !== "pm") continue;
    if (ids.length <= HUB_SEARCH_WINDOW_CARDS) ids.push(row.id);
    yield row;
  }
  if (ids.length <= HUB_SEARCH_WINDOW_CARDS) state.cardIds = ids;
}

function verify(state: SearchWindow, version: string) {
  if (state.version && state.version !== version) restart(state.query);
  state.version = version;
}

function answerRow(row: SearchChat, owner: boolean): SearchChat {
  const answer = row.answer!;
  return {
    id: row.id, where: answer.by === "user" ? "user" : "pm", createdAt: answer.at ?? 0,
    label: answer.label, text: owner ? answer.words : answer.text, lookup: row.lookup,
  };
}

export function contextEvents(db: Db, reader: Reader, state: SearchWindow, at: number, answer = false, around = HUB_SEARCH_DEFAULT_AROUND) {
  const card = lookup(db, reader, at);
  if (answer && !card.answer) throw fail("not_found", "该消息不可查阅");
  const target = answer ? answerRow(card, false) : card;
  const anchor = answer ? replyPosition(db, reader.conversation, card, state.ceiling) : undefined;
  const center = anchor && anchor[1] !== 2 ? anchor[0] : at;
  function neighbors(before: boolean) {
    const items: SearchChat[] = [];
    if (around) {
      const left = anchor?.[1] === 1 ? center : center - 1;
      for (const row of scan(db, reader, before ? 1 : center + 1, before ? left : state.ceiling, before)) {
        if (row.id === card.noticeId) continue;
        if (answer && row.id === at) row.answer = undefined;
        items.push(row);
        if (items.length === around) break;
      }
    }
    return items;
  }
  const rows = [target, ...neighbors(true).reverse(), ...neighbors(false)];
  const linked = new Set(rows.map(row => row.original?.id));
  const hash = createHash("sha256");
  const events = rows.map((row, i) => {
    if (linked.has(row.id)) row.answer = undefined;
    const text = [row.text, row.answer?.label, row.answer?.text].filter(Boolean).join("\n");
    const event: ReadEvent = { row: { ...row, text }, target: !i, reply: !i && answer, position: [i, 0, 0, 0] };
    hash.update(JSON.stringify(event));
    return event;
  });
  verify(state, hash.digest("base64url"));
  return events.slice(state.position?.[0] ?? 0);
}

function replyPosition(db: Db, conversation: number, row: SearchChat, ceiling: number): Position {
  const { at, anchor, afterMessage } = row.answer!;
  if (anchor !== undefined) return [anchor, afterMessage ? 1 : 0, at ?? 0, row.id];
  if (at === undefined) return [Number.MAX_SAFE_INTEGER, 2, 0, row.id];
  const earlier = db.get<{ id: number }>(
    "SELECT id FROM messages WHERE conversation_id=? AND id<=? AND created_at<=? ORDER BY id DESC LIMIT 1", conversation, ceiling, at);
  return [Math.max(row.id, earlier?.id ?? 0), 1, at, row.id];
}

export function timeline(db: Db, reader: Reader, state: SearchWindow, limit: number) {
  const { query, position, ceiling } = state;
  const owner = "scope" in query && query.scope === "user";
  const start = "at" in query ? query.at : query.after ?? 0;
  const end = "at" in query ? query.end : undefined;
  if (start) lookup(db, reader, start);
  if (end) lookup(db, reader, end);
  const events: ReadEvent[] = [];
  const version = createHash("sha256");
  const sort = () => events.sort((a, b) => compare(a.position, b.position));
  const resume = position ?? [start, "at" in query ? 0 : 1, 0, 0];
  for (const row of scan(db, reader, resume[0], ceiling, false, owner ? "user" : "chat")) {
    if (row.original || (owner && !row.userText)) continue;
    const key: Position = [row.id, 0, 0, row.id];
    if (compare(key, resume) < 0) continue;
    events.push({ row, position: key });
    if (events.length > limit) break;
  }
  // Answers can originate on any older card, including cards before the lower bound.
  let uncertain = false;
  for (const row of cards(db, reader, state)) {
    if (!owner && row.id >= start) version.update(JSON.stringify(row));
    if (owner && row.noticeId === row.id && !row.original && row.id > start) uncertain = true;
    if (!row.answer) continue;
    const key = replyPosition(db, reader.conversation, row, ceiling);
    if (key[1] !== 2 && (key[0] < start || (end && (key[0] > end || (key[0] === end && key[1] > 0))))) continue;
    if (owner && row.answer.by === "unknown") uncertain = true;
    if (owner && (row.answer.by !== "user" || !row.answer.words)) continue;
    const reply = answerRow(row, owner);
    if (key[1] === 2) reply.label = "区间归属待核实，" + reply.label;
    const event = { row: reply, position: key, reply: true };
    version.update(JSON.stringify(event));
    if (compare(key, resume) < 0) continue;
    events.push(event);
    if (events.length > 2 * (limit + 1)) sort().splice(limit + 1);
  }
  verify(state, version.digest("base64url"));
  return { events: sort().slice(0, limit + 1), uncertain };
}

export function hasUpdates(db: Db, reader: Reader, state: SearchWindow) {
  const { query, ceiling } = state;
  if ("at" in query) return false;
  for (const row of scan(db, reader, ceiling + 1, Number.MAX_SAFE_INTEGER)) {
    if (query.scope === "chat" || row.userText || row.answer?.by === "user") return true;
  }
  return false;
}
