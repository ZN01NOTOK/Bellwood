import { createHash } from "node:crypto";
import {
  HUB_SEARCH_DEFAULT_AROUND, HUB_SEARCH_PAGE_BYTES, HUB_SEARCH_READ_BATCH, HUB_SEARCH_READ_BYTES,
  HUB_SEARCH_VIEW_MESSAGES, HUB_SEARCH_VIEW_REPLIES, HUB_SEARCH_WALK_BLOCK, HUB_SEARCH_WALK_PAGES,
} from "../../shared/limits.ts";
import type { Proof } from "./search-proof.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";
import type { MessageDbRow } from "./rows.ts";
import { searchChatPage, type SearchChat } from "./search-chat.ts";
import { restart, type Position, type Reader, type SearchView, type SearchWindow } from "./search-cursor.ts";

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
  const [row] = searchChatPage(db, rows, reader.access);
  if (!row) throw fail("not_found", "该消息不可查阅");
  return row;
}

export function* scan(db: Db, reader: Reader, lo: number, hi: number, reverse = false, ordinaryFrom = lo, owner = false) {
  const order = reverse ? "DESC" : "ASC";
  while (lo <= hi) {
    const page = db.all<{ id: number; sender: string; decision: number; size: number | null }>(
      `SELECT id, sender, CASE WHEN kind='text' AND status IS NOT 'cancelled'
         THEN octet_length(text)+coalesce(octet_length(meta),0) END AS size,
         CASE WHEN sender!='user' AND meta IS NOT NULL AND kind='text'
         THEN instr(meta,'needsUser') OR instr(meta,'router') OR instr(meta,'\\u') ELSE 0 END AS decision
       FROM messages WHERE conversation_id=? AND id BETWEEN ? AND ? ORDER BY id ${order} LIMIT ?`,
      reader.conversation, lo, hi, HUB_SEARCH_READ_BATCH);
    if (!page.length) return;
    let bytes = 0;
    const ids: number[] = [];
    for (const { id, size, sender, decision } of page) {
      if (size !== null && (decision || (id >= ordinaryFrom && (!owner || sender === "user")))) {
        if (ids.length && bytes + size > HUB_SEARCH_READ_BYTES) break;
        bytes += size;
        ids.push(id);
      }
      if (reverse) hi = id - 1;
      else lo = id + 1;
    }
    yield ids.length ? db.all<MessageDbRow>(
      `SELECT * FROM messages WHERE id IN (SELECT value FROM json_each(?)) AND conversation_id=? ORDER BY id ${order}`,
      JSON.stringify(ids), reader.conversation) : [];
  }
}

function verify(state: SearchWindow, version: string) {
  if (state.version && state.version !== version) restart(state.query);
  state.version = version;
}

export function answerRow(row: SearchChat, owner: boolean): SearchChat {
  const answer = row.answer!;
  return {
    id: row.id, where: answer.by === "user" ? "user" : "pm", createdAt: answer.at ?? 0,
    label: answer.label, text: owner ? answer.words : answer.text, lookup: row.lookup,
  };
}

export function* contextEvents(db: Db, reader: Reader, state: SearchWindow, at: number, answer = false, around = HUB_SEARCH_DEFAULT_AROUND) {
  const card = lookup(db, reader, at);
  if (answer && !card.answer) throw fail("not_found", "该消息不可查阅");
  const target = answer ? answerRow(card, false) : card;
  const anchor = answer ? yield* replyPosition(card, locator(db, reader.conversation, state.ceiling)) : undefined;
  const center = anchor && anchor[1] !== 2 ? anchor[0] : at;
  function* neighbors(before: boolean) {
    const items: SearchChat[] = [];
    if (around) {
      const left = anchor?.[1] === 1 ? center : center - 1;
      for (const batch of scan(db, reader, before ? 1 : center + 1, before ? left : state.ceiling, before)) {
        for (const row of searchChatPage(db, batch, reader.access)) {
          if (row.id === card.noticeId) continue;
          if (answer && row.id === at) row.answer = undefined;
          items.push(row);
          if (items.length === around) return items;
        }
        yield;
      }
    }
    return items;
  }
  const rows = [target, ...(yield* neighbors(true)).reverse(), ...(yield* neighbors(false))];
  const linked = new Set(rows.map(row => row.original?.id));
  const hash = createHash("sha256");
  const events: ReadEvent[] = [];
  for (const [i, row] of rows.entries()) {
    if (linked.has(row.id)) row.answer = undefined;
    const text = [row.text, row.answer?.label, row.answer?.text].filter(Boolean).join("\n");
    const event: ReadEvent = { row: { ...row, text }, target: !i, reply: !i && answer, position: [i, 0, 0, 0] };
    hash.update(JSON.stringify([row.id, row.createdAt, row.where, row.label, row.lookup, text]));
    events.push(event);
    if (rows.length > 1) yield;
  }
  verify(state, hash.digest("base64url"));
  return events.slice(state.position?.[0] ?? 0);
}

type Page = { lo: number | null; earliest: number; hit: number | null };
export type Locate = (id: number, at: number) => Generator<undefined, number>;

export function locator(db: Db, conversation: number, ceiling: number): Locate {
  const blocks: Float64Array[] = [];
  let count = 0;
  let next = ceiling;
  const page = (hi: number, at: number) => db.get<Page>(
    `SELECT min(id) lo, min(created_at) earliest, max(id) FILTER (WHERE created_at<=?) hit
     FROM (SELECT id,created_at FROM messages WHERE conversation_id=? AND id<=? ORDER BY id DESC LIMIT ?)`,
    at, conversation, hi, HUB_SEARCH_READ_BATCH)!;
  return function* (id, at) {
    for (const [index, block] of blocks.entries()) {
      const size = Math.min(HUB_SEARCH_WALK_BLOCK, count - index * HUB_SEARCH_WALK_BLOCK);
      yield;
      for (let i = 0; i < size; i++) {
        const hi = block[2 * i]!;
        if (hi <= id) return id;
        if (block[2 * i + 1]! > at) continue;
        const { hit } = page(hi, at);
        yield;
        return Math.max(id, hit ?? id);
      }
    }
    for (let hi = next; hi > id;) {
      const { lo, earliest, hit } = page(hi, at);
      yield;
      if (lo === null) break;
      // Only advance the shared boundary past pages another reply can revisit.
      if (count < HUB_SEARCH_WALK_PAGES) {
        const offset = count % HUB_SEARCH_WALK_BLOCK;
        if (!offset) blocks.push(new Float64Array(2 * HUB_SEARCH_WALK_BLOCK));
        const block = blocks.at(-1)!;
        block[2 * offset] = hi;
        block[2 * offset + 1] = earliest;
        count++;
        next = lo - 1;
      }
      if (hit !== null) return Math.max(id, hit);
      hi = lo - 1;
    }
    return id;
  };
}

export function* replyPosition(row: SearchChat, locate: Locate | number): Generator<undefined, Position> {
  const { at, anchor, afterMessage } = row.answer!;
  if (anchor !== undefined) return [anchor, afterMessage ? 1 : 0, at ?? 0, row.id];
  if (at === undefined) return [Number.MAX_SAFE_INTEGER, 2, 0, row.id];
  return [typeof locate === "number" ? locate : yield* locate(row.id, at), 1, at, row.id];
}

function messagePosition(id: number): Position {
  return [id, 0, 0, id];
}

function trim(positions: Position[], resume: Position, max: number) {
  positions.sort(compare);
  const start = positions.findIndex(p => compare(p, resume) >= 0);
  positions.splice(0, start === -1 ? positions.length : start);
  positions.splice(max);
}

export function checkBounds(db: Db, reader: Reader, query: SearchWindow["query"]) {
  if ("at" in query) {
    lookup(db, reader, query.at);
    lookup(db, reader, query.end!);
  } else if (query.after) lookup(db, reader, query.after);
}

function messageStart(ids: number[], position: Position) {
  return ids.findIndex(id => id > position[0] || (id === position[0] && !position[1] && id === position[3]));
}

export function* buildView(db: Db, reader: Reader, state: SearchWindow, proof: Proof | undefined, limit: number) {
  const { query, ceiling } = state;
  const owner = "scope" in query && query.scope === "user";
  const start = "at" in query ? query.at : query.after ?? 0;
  const end = "at" in query ? query.end : undefined;
  const resume = state.position ?? messagePosition(0);
  const ids: number[] = [];
  const replies: Position[] = [];
  const locate = locator(db, reader.conversation, ceiling);
  const hash = createHash("sha256");
  let uncertain = false;
  let overflow = false;
  let partial = false;
  // An earlier question can still have a reply in this interval.
  const ordinaryFrom = "at" in query ? start : start + 1;
  for (const rows of scan(db, reader, 1, ceiling, false, ordinaryFrom, owner)) {
    for (const row of searchChatPage(db, rows, reader.access)) {
      const included = "at" in query ? row.id >= start : row.id > start;
      if (included && !row.original && (!owner || row.userText)) {
        hash.update(JSON.stringify([row.id, row.createdAt, row.where, row.label, row.text]));
        if (ids.length === HUB_SEARCH_VIEW_MESSAGES) {
          partial = true;
          const i = messageStart(ids, resume);
          ids.splice(0, i < 0 ? ids.length : i);
          ids.splice(limit + 1);
        }
        if (!partial || (ids.length <= limit && compare(messagePosition(row.id), resume) >= 0)) ids.push(row.id);
      }
      if (owner && row.noticeId === row.id && !row.original && included) uncertain = true;
      if (!row.answer) continue;
      const key = yield* replyPosition(row, locate);
      if (key[1] !== 2 && (key[0] < start || (key[0] === start && !end && !key[1]) ||
          (end && (key[0] > end || (key[0] === end && key[1] > 0))))) continue;
      if (owner && row.answer.by === "unknown") uncertain = true;
      if (owner && (row.answer.by !== "user" || !row.answer.words)) continue;
      hash.update(JSON.stringify([key, answerRow(row, owner)]));
      replies.push(key);
      if (replies.length > HUB_SEARCH_VIEW_REPLIES) {
        overflow = true;
        trim(replies, resume, limit + 1);
      }
    }
    yield;
  }
  const view: SearchView = { session: reader.session, proof, version: hash.digest("base64url"), ids, replies, uncertain };
  return { view, cacheable: !partial && !overflow };
}

export function* timeline(db: Db, reader: Reader, state: SearchWindow, limit: number, view: SearchView) {
  verify(state, view.version);
  const { query, position = messagePosition(0) } = state;
  const positions = [...view.replies];
  const start = messageStart(view.ids, position);
  if (start >= 0) positions.push(...view.ids.slice(start, start + limit + 1).map(messagePosition));
  trim(positions, position, limit + 1);
  const events: ReadEvent[] = [];
  let bytes = 0;
  for (const key of positions) {
    const row = lookup(db, reader, key[3]);
    if (key[1] || key[0] !== key[3]) {
      if (!row.answer) restart(query);
      const reply = answerRow(row, "scope" in query && query.scope === "user");
      if (key[1] === 2) reply.label = "区间归属待核实，" + reply.label;
      events.push({ row: reply, position: key, reply: true });
    } else events.push({ row, position: key });
    bytes += Buffer.byteLength(events.at(-1)!.row.text) - (events.length === 1 ? state.offset : 0);
    if (bytes >= HUB_SEARCH_PAGE_BYTES || events.length === limit + 1) break;
    yield;
  }
  return { events, uncertain: view.uncertain };
}

export function* hasUpdates(db: Db, reader: Reader, ceiling: number, owner: boolean) {
  const last = db.get<{ id: number }>(
    "SELECT id FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 1", reader.conversation)?.id ?? 0;
  for (const rows of scan(db, reader, ceiling + 1, last, false, ceiling + 1, owner)) {
    if (searchChatPage(db, rows, reader.access).some(row => !owner || row.userText || row.answer?.by === "user")) return true;
    yield;
  }
}
