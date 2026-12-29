import type { HubArgs, HubResult, HubSearchAtEntry } from "../../shared/hub.ts";
import {
  HUB_SEARCH_CURSOR_TTL_MS,
  HUB_SEARCH_CURSOR_LENGTH,
  HUB_SEARCH_DEFAULT_LIMIT,
  HUB_SEARCH_MAX_LIMIT,
  HUB_SEARCH_PAGE_BYTES,
} from "../../shared/limits.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { assertHubLimitAmount, fail, type LedgerContext } from "./context.ts";
import { pagination, restart, searchRevision, type Reader, type ReadQuery, type SearchWindow } from "./search-cursor.ts";
import { buildView, checkBounds, contextEvents, hasUpdates, timeline, type ReadEvent } from "./search-timeline.ts";

function validate(query: ReadQuery) {
  const id = (n: number) => Number.isSafeInteger(n) && n > 0;
  if ("at" in query) {
    const { at, end, around, answer } = query;
    if (Object.keys(query).some(k => !["at", "end", "around", "answer"].includes(k)) ||
        !id(at) || (answer !== undefined && answer !== true) ||
        (end !== undefined && (!id(end) || end < at || answer || around !== undefined))) {
      throw fail("invalid", "请用 --at 消息号、--at a消息号 或 --at 起始消息号-结束消息号");
    }
    if (around !== undefined) {
      if (!Number.isSafeInteger(around) || around < 0) throw fail("invalid", "--around 要写非负整数");
      assertHubLimitAmount("search.around", around);
    }
  } else {
    const { scope, after, limit = HUB_SEARCH_DEFAULT_LIMIT } = query;
    if (Object.keys(query).some(k => !["scope", "after", "limit"].includes(k)) ||
        (scope !== "user" && scope !== "chat") || (after !== undefined && !id(after))) {
      throw fail("invalid", "浏览请用 --scope user 或 chat，可加 --after 消息号");
    }
    if (!id(limit)) throw fail("invalid", "--limit 要写正整数");
    assertHubLimitAmount("search.limit", limit);
  }
}

function format(event: ReadEvent, offset: number, budget: number) {
  const { row, target, reply } = event;
  const { id, where, createdAt } = row;
  const label = row.label ?? (where === "user" ? "用户" : where === "pm" ? "你" : "交接");
  const date = createdAt ? new Date(createdAt).toISOString() : "时间待核实";
  const header = `[${date} #${reply ? "a" : ""}${id}] ${label}${target ? "（目标）" : ""}：`;
  const lookup = row.lookup ? `详情：\`${row.lookup}\`\n` : "";
  const bytes = Buffer.from(row.text);
  const split = offset || bytes.length + Buffer.byteLength(lookup + header) > budget;
  const prefix = split ? `${lookup}${offset}/${bytes.length} 字节\n${header}` : lookup + header;
  let end = Math.min(offset + budget - Buffer.byteLength(prefix), bytes.length);
  while (end > offset && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  if (end <= offset) return;
  const text = bytes.toString("utf8", offset, end);
  const entry: HubSearchAtEntry = {
    messageId: id, where, createdAt, text, label, offsetBytes: offset,
    ...(target && { target }), ...(reply && { answer: true }), ...(end < bytes.length && { truncated: true }),
  };
  return { entry, end, block: prefix + text };
}

export function* readSearch(
  ctx: LedgerContext, reader: Reader, args: Exclude<HubArgs<"search">, { keywords: string[] }>,
): Generator<void, HubResult<"search">> {
  const { db } = ctx;
  const pages = pagination(ctx, reader);
  let state: SearchWindow;
  if (!("at" in args) && !("scope" in args)) {
    if (Object.keys(args).length !== 1 || typeof args.cursor !== "string") throw fail("invalid", "--cursor 要单独使用");
    state = pages.decode(args.cursor);
  } else {
    validate(args);
    const ceiling = ("at" in args && args.end) || db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id=? ORDER BY id DESC LIMIT 1", reader.conversation)?.id || 0;
    state = { query: { ...args }, ceiling, expires: ctx.now() + HUB_SEARCH_CURSOR_TTL_MS, version: "", offset: 0 };
  }
  const { query } = state;
  const single = "at" in query && !query.end;
  const limit = single ? HUB_SEARCH_MAX_LIMIT : "at" in query ? HUB_SEARCH_DEFAULT_LIMIT : query.limit ?? HUB_SEARCH_DEFAULT_LIMIT;
  let events: ReadEvent[];
  let uncertain = false;
  if (single) {
    events = yield* contextEvents(db, reader, state, query.at, query.answer, query.around);
  } else {
    checkBounds(db, reader, query);
    const key = JSON.stringify([pages.owner, query, state.ceiling]);
    const revision = searchRevision(ctx, reader.conversation);
    let view = pages.views.get(key);
    if (!view || view.revision !== revision) {
      const built = yield* buildView(db, reader, state, revision, limit);
      view = built.view;
      if (built.cacheable) pages.views.set(key, view);
    }
    ({ events, uncertain } = yield* timeline(db, reader, state, limit, view));
  }
  const warning = uncertain ? "另有决定人未确认的拍板记录，请用 --scope chat 核实。\n" : "";
  const hint = "此后有新增记录，请重新查询查看更新。\n";
  const update = (yield* hasUpdates(db, reader, state)) ? hint : "";
  if (ctx.now() >= state.expires) restart(query);
  const parts: { entry: HubSearchAtEntry; block: string }[] = [];
  const more = `本页已按输出上限截断，继续：${HUB_COMMAND} search --cursor `;
  let budget = HUB_SEARCH_PAGE_BYTES - Buffer.byteLength(warning + hint + more + "\n") - HUB_SEARCH_CURSOR_LENGTH;
  let cursor: string | undefined;
  for (const event of events) {
    const item = parts.length < limit && format(event, state.offset, budget - 2);
    if (item) {
      parts.push(item);
      budget -= Buffer.byteLength(item.block) + 2;
      state.offset = item.entry.truncated ? item.end : 0;
      if (!state.offset) continue;
    }
    state.position = event.position;
    cursor = pages.encode(state);
    break;
  }
  if (single && !query.answer && !state.position && !cursor && parts.some(p => p.entry.target)) parts.sort((a, b) => a.entry.messageId - b.entry.messageId);
  const entries = parts.map(p => p.entry);
  const footer = cursor ? more + cursor : "已到本次查询末尾。";
  const text = parts.map(p => p.block).concat(warning + update + footer).join("\n\n");
  const data = { entries, truncated: !!cursor, cursor };
  return { text, data: single ? { mode: "at", messageId: query.at, ...data } : { mode: "browse", ...data } };
}
