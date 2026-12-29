import {
  type AgentRole,
  utf8Bytes,
  type ConversationId,
  type PmId,
} from "../../shared/domain.ts";
import {
  SEARCH_SCOPES,
  type HubArgs,
  type HubResult,
  type HubSearchHit,
  type SearchScope,
} from "../../shared/hub.ts";
import { hubLimitMaximum } from "../../shared/hub-limits.ts";
import {
  HUB_SEARCH_DEFAULT_LIMIT,
  HUB_SEARCH_MAX_LIMIT,
  HUB_SEARCH_MAX_OUTPUT_BYTES,
  HUB_SEARCH_SCAN_BATCH,
  HUB_SEARCH_SCAN_MAX_MESSAGES,
  HUB_SEARCH_SNIPPET_CHARS,
} from "../../shared/limits.ts";
import { localDayFromMs } from "../../shared/memory.ts";
import { readSearch } from "./search-read.ts";
import { matchingTasks, matchingWorkerMessages } from "./search-workers.ts";
import { assertHubLimit, assertHubLimitAmount, fail, type LedgerContext } from "./context.ts";
import type { MessageDbRow } from "./rows.ts";
import { systemWakeupKey } from "./system-wakeups.ts";
import { cardLiteral, searchChatPage, type SearchChat } from "./search-chat.ts";

const CHAT_PAGE_SIZE = HUB_SEARCH_MAX_LIMIT + 1;

interface RankedHit {
  anchor?: number;
  label?: string;
  at: number;
  tieId: number;
  order: number;
  hit: HubSearchHit;
}

function escapeLikePattern(keyword: string): string {
  return `%${keyword.replace(/[\\%_]/g, "\\$&")}%`;
}

function matchesAll(text: string, words: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return words.every((w) => lower.includes(w));
}

function clipByCharsAndBytes(text: string, maxChars: number, maxBytes: number): { text: string; truncated: boolean } {
  if (maxChars <= 0 || maxBytes <= 0) return { text: "", truncated: text.length > 0 };
  if (text.length <= maxChars && utf8Bytes(text) <= maxBytes) return { text, truncated: false };
  const chars = [...text];
  let end = Math.min(chars.length, maxChars);
  let bytes = 0;
  let kept = 0;
  for (let i = 0; i < end; i++) {
    const ch = chars[i]!;
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    kept = i + 1;
  }
  end = kept;
  return { text: chars.slice(0, end).join(""), truncated: end < chars.length };
}

export function snippetOf(text: string, keywords: readonly string[], size = HUB_SEARCH_SNIPPET_CHARS): string {
  const normalized = text.replace(/\s+/g, " ");
  const chars = [...normalized];
  const lower = normalized.toLowerCase();
  const first = keywords.map((k) => lower.indexOf(k)).filter((i) => i >= 0);
  const at = first.length === 0 ? 0 : Math.min(...first);
  const matchLen = Math.min([...keywords.find((k) => lower.indexOf(k) === at) ?? ""].length, size);
  const startChar = [...lower.slice(0, at)].length;
  const room = size - matchLen;
  let from = Math.max(0, startChar - Math.floor(room / 2));
  const to = Math.min(chars.length, from + size);
  from = Math.max(0, to - size);
  return `${from > 0 ? "…" : ""}${chars.slice(from, to).join("").trim()}${to < chars.length ? "…" : ""}`;
}

export function pmConversationIdOf(ctx: LedgerContext, pmId: PmId): ConversationId | null {
  return ctx.db.get<{ id: ConversationId }>("SELECT id FROM conversations WHERE kind = 'pm' AND pm_id = ? ORDER BY id LIMIT 1", pmId)?.id ?? null;
}

function chatWhereLabel(where: SearchChat["where"]): string {
  return where === "user" ? "用户" : where === "pm" ? "你" : "交接";
}

function formatHitLine({ hit, label }: RankedHit): string {
  const day = localDayFromMs(hit.createdAt);
  if (hit.kind === "message") {
    return `[${hit.createdAt === 0 ? "时间待核实" : day} #${hit.messageId}] ${label ?? chatWhereLabel(hit.where)}：${hit.snippet}`;
  }
  const where = hit.where === "direct" ? (hit.report ? `汇报 #${hit.report} 的直聊节选` : `追发回执 #${hit.messageId} 的直聊节选`) :
    hit.where === "title" ? "标题" : hit.where === "task" ? "任务" : `汇报 #${hit.report}`;
  return `[${day}] Worker #${hit.workerId}“${hit.title}”，${hit.status}，${where}：${hit.snippet}`;
}

function emptySearchText(scope: SearchScope, label: string): string {
  if (scope === "user") return `没有搜到同时包含 ${label} 的用户原话。`;
  if (scope === "chat") return `没有搜到同时包含 ${label} 的对话原话或交接。`;
  if (scope === "workers") return `没有搜到同时包含 ${label} 的 Worker 标题、任务说明或汇报。`;
  return `没有搜到同时包含 ${label} 的对话原话、交接或 Worker 记录。`;
}

function chatOrder(a: RankedHit, b: RankedHit): number {
  if (a.anchor !== undefined && b.anchor !== undefined) {
    return b.anchor - a.anchor || b.order - a.order || b.at - a.at || b.tieId - a.tieId;
  }
  return b.at - a.at || b.tieId - a.tieId;
}

function chatFilters(conversationId: ConversationId, words: readonly string[], pm: boolean, newest: number) {
  // LIKE folds ASCII only. Kelvin sign and dotted I also lowercase to ASCII, the latter adds a combining dot.
  const safe = words.flatMap(word => word.split(/[ik]|\u0307|(?![a-z])\p{Cased}/gu));
  const literal = cardLiteral(safe);
  const pattern = literal ?? safe.sort((a, b) => b.length - a.length)[0];
  const cardMatch = literal ? `(meta LIKE ? OR instr(meta, '\\u') OR id IN (
    SELECT ask_message_id FROM router_items WHERE conversation_id = ? AND kind = 'decision'
    AND (options_json LIKE ? OR resolution_json LIKE ? OR instr(options_json, '\\u') OR instr(resolution_json, '\\u'))))` : "1";
  const matchArgs = literal ? [`%${literal}%`, conversationId, `%${literal}%`, `%${literal}%`] : [];
  // Once full, only an answer on an older card can outrank the retained hits.
  const late = `sender = 'agent' AND meta IS NOT NULL AND ${cardMatch} AND (
    instr(meta,'"decision"') OR instr(meta,'"gateRef"') OR instr(meta, '\\u') OR id IN (
      SELECT ask_message_id FROM router_items WHERE conversation_id = ? AND kind='decision' AND status='resolved')) AND NOT EXISTS (
        SELECT 1 FROM messages n WHERE n.dedupe_key = ? || json_extract(CASE WHEN json_valid(page.meta) THEN page.meta END, '$.decision.ref')
          AND n.id < ? AND n.id > page.id AND n.conversation_id = ? AND n.status IS NOT 'cancelled')`;
  const folded = pattern && /\p{Cased}/u.test(pattern);
  const plain = !pattern ? "instr(casefold(text), ?)" : folded ? "text LIKE ? ESCAPE '\\'" : "instr(text, ?)";
  // An in-window card is checked independently. Older or unlocated cards may only be found through the notice.
  const outside = Math.max(0, newest - HUB_SEARCH_SCAN_MAX_MESSAGES);
  const notice = pm ? `json_extract(meta, '$.source') = 'router' AND
    (coalesce(json_extract(meta, '$.askMessageId'), 0) <= ? OR ${plain})` : "0";
  const candidates = `CASE WHEN sender = 'system' THEN
    CASE json_extract(CASE WHEN json_valid(meta) THEN meta END, '$.event')
      WHEN 'session.renewed' THEN ${plain}
      WHEN 'pm.wakeup' THEN ${notice}
    END
    ELSE ${plain} OR (meta IS NOT NULL AND (
      (sender = 'agent' AND ${cardMatch}) OR instr(meta, '"attachments"') OR instr(meta, '\\u')))
    END`;
  const arg = folded ? escapeLikePattern(pattern) : pattern || words[0]!;
  return {
    ordinary: { where: candidates, args: [arg, ...(pm ? [outside, arg] : []), arg, ...matchArgs] },
    late: (cursor: number) => ({
      where: late,
      args: [...matchArgs, conversationId, systemWakeupKey(conversationId, "router", ""), cursor, conversationId],
    }),
  };
}

function mixedSnippet(row: SearchChat, answer: NonNullable<SearchChat["answer"]>, words: readonly string[]): string {
  const questionWords = words.filter(w => !answer.text.toLowerCase().includes(w));
  const replyWords = words.filter(w => !row.text.toLowerCase().includes(w));
  const unselected = row.unselected?.some(opt => questionWords.some(w => opt.toLowerCase().includes(w)));
  const prefix = unselected ? "提问（含未选项）：" : "提问：";
  const separator = ` / ${answer.source}：`;
  const limit = Math.floor((HUB_SEARCH_SNIPPET_CHARS - prefix.length - separator.length) / 2);
  return prefix + snippetOf(row.text, questionWords, limit) + separator + snippetOf(answer.text, replyWords, limit);
}

function searchChatHits(
  ctx: LedgerContext,
  conversationId: ConversationId,
  scope: Exclude<SearchScope, "workers">,
  words: readonly string[],
  pm: boolean,
): { hits: RankedHit[]; overflow: boolean; uncertain: boolean } {
  const hits: RankedHit[] = [];
  let uncertain = false;
  let remaining = HUB_SEARCH_SCAN_MAX_MESSAGES;
  let floor: number | undefined;
  const newest = ctx.db.get<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1", conversationId)?.id ?? 0;
  const filters = chatFilters(conversationId, words, pm, newest);
  let cursor = Number.MAX_SAFE_INTEGER;
  let full = false;

  function collect(row: SearchChat): void {
    const { id, answer, noticeId } = row;
    if (scope === "user" && !uncertain && ((answer && answer.by === "unknown" && matchesAll(answer.words, words)) ||
        (noticeId === id && matchesAll(row.text, words)))) uncertain = true;
    const body = scope === "user" ? row.userText : row.text;
    const reply = scope === "user" ? answer?.by === "user" ? answer.words : undefined : answer?.text;
    const inReply = reply && matchesAll(reply, words);
    if (full && !inReply) return;
    const inBody = !inReply && body && matchesAll(body, words);
    const text = inReply ? reply : inBody ? body : body && reply ? `${body}\n${reply}` : "";
    if (!text || (!inReply && !inBody && !matchesAll(text, words))) return;

    const mixed = !inReply && !inBody && answer;
    const event = inReply ? answer : undefined;
    const at = event ? event.at ?? 0 : row.createdAt;
    const anchor = event ? event.anchor : id;
    hits.push({
      at, anchor, tieId: id, order: event?.afterMessage ? 1 : 0,
      label: mixed ? `${row.label} / ${mixed.label}` : event?.label ?? row.label,
      hit: { kind: "message", messageId: id, where: event?.by === "user" ? "user" : row.where,
        createdAt: at, snippet: mixed ? mixedSnippet(row, mixed, words) : snippetOf(text, words) },
    });
  }

  const linked = new Set<number>();
  while (remaining > 0) {
    const filter = full ? filters.late(cursor) : filters.ordinary;
    const ids = ctx.db.all<{ id: number }>(
      `SELECT id FROM (
         SELECT id, sender, meta${full ? "" : ", text"} FROM messages
         WHERE conversation_id = ? AND kind = 'text' AND id < ? ORDER BY id DESC LIMIT ?
       ) page WHERE ${filter.where} LIMIT ?`,
      conversationId, cursor, remaining, ...filter.args, HUB_SEARCH_SCAN_BATCH);
    let next = cursor;
    const wasFull: boolean = full;
    for (let i = 0; i < ids.length; i += CHAT_PAGE_SIZE) {
      const page = ids.slice(i, i + CHAT_PAGE_SIZE).map(row => row.id);
      next = page.at(-1)!;
      const rows = ctx.db.all<MessageDbRow>(
        "SELECT * FROM messages WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id DESC", JSON.stringify(page));
      for (const row of searchChatPage(ctx.db, rows, pm)) {
        if (linked.has(row.id)) continue;
        if (row.original) {
          if (newest - row.original.id >= HUB_SEARCH_SCAN_MAX_MESSAGES) {
            floor ??= ctx.db.get<{ id: number }>(
              "SELECT id FROM messages WHERE conversation_id = ? AND kind = 'text' ORDER BY id DESC LIMIT 1 OFFSET ?",
              conversationId, HUB_SEARCH_SCAN_MAX_MESSAGES - 1)?.id ?? 0;
          }
          if (row.original.id >= (floor ?? 0)) {
            linked.add(row.original.id);
            collect(row.original);
            continue;
          }
        }
        if (full && !row.answer) continue;
        collect(row);
      }
      if (hits.length > HUB_SEARCH_MAX_LIMIT) {
        hits.sort(chatOrder);
        hits.splice(HUB_SEARCH_MAX_LIMIT + 1);
        if (!full && hits.every(hit => hit.anchor !== undefined && hit.anchor >= next)) {
          full = true;
          break;
        }
      }
    }
    if (wasFull === full && ids.length < HUB_SEARCH_SCAN_BATCH) break;
    remaining -= ctx.db.get<{ n: number }>(
      "SELECT count(*) AS n FROM messages WHERE conversation_id = ? AND kind = 'text' AND id >= ? AND id < ?",
      conversationId, next, cursor)!.n;
    cursor = next;
  }
  hits.sort(chatOrder);
  return { hits: hits.slice(0, HUB_SEARCH_MAX_LIMIT), overflow: hits.length > HUB_SEARCH_MAX_LIMIT, uncertain };
}

function searchWorkerHits(
  ctx: LedgerContext,
  pmId: PmId,
  words: readonly string[],
  patterns: readonly string[],
  pm: boolean,
): { hits: RankedHit[]; overflow: boolean } {
  const targetCount = HUB_SEARCH_MAX_LIMIT + 1;
  const found: RankedHit[] = [];

  for (const w of matchingTasks(ctx.db, pmId, patterns)) {
    if (found.length >= targetCount) break;
    const status = w.status === "ended" ? "已收工" : "进行中";
    if (matchesAll(w.title, words)) {
      found.push({
        at: w.created_at,
        tieId: w.id,
        order: 0,
        hit: { kind: "worker", workerId: w.id, title: w.title, status, where: "title", createdAt: w.created_at, snippet: snippetOf(w.title, words) },
      });
    }
    if (matchesAll(w.task, words)) {
      found.push({
        at: w.created_at,
        tieId: w.id,
        order: 1,
        hit: { kind: "worker", workerId: w.id, title: w.title, status, where: "task", createdAt: w.created_at, snippet: snippetOf(w.task, words) },
      });
    }
  }

  let reportMatched = 0;
  for (const { row: r, report, body, direct } of matchingWorkerMessages(ctx.db, pmId, patterns, pm)) {
    const inBody = body && matchesAll(body, words);
    const text = inBody ? body : direct;
    if (!text || (!inBody && !matchesAll(text, words))) continue;
    found.push({
      at: r.created_at,
      tieId: r.worker_id,
      order: 1 + r.id,
      hit: {
        kind: "worker",
        workerId: r.worker_id,
        title: r.title,
        status: r.worker_status === "ended" ? "已收工" : "进行中",
        where: inBody ? "report" : "direct",
        messageId: r.id,
        ...(report === null ? {} : { report }),
        createdAt: r.created_at,
        snippet: snippetOf(text, words),
      },
    });
    reportMatched += 1;
    if (reportMatched >= targetCount) break;
  }

  found.sort((a, b) => b.at - a.at || b.tieId - a.tieId || b.order - a.order);
  return { hits: found.slice(0, HUB_SEARCH_MAX_LIMIT), overflow: found.length > HUB_SEARCH_MAX_LIMIT };
}

function searchByKeywords(
  ctx: LedgerContext,
  pmId: PmId,
  pm: boolean,
  args: { keywords: string[]; scope?: SearchScope; limit?: number },
): HubResult<"search"> {
  const { keywords, scope = "all", limit = HUB_SEARCH_DEFAULT_LIMIT } = args;
  if (!Array.isArray(keywords) || keywords.length === 0 || keywords.some((k) => typeof k !== "string" || k.trim() === "")) {
    throw fail("invalid", "要至少一个关键词，且不能是空的");
  }
  assertHubLimit("search.keywords", keywords);
  for (const keyword of keywords) assertHubLimit("search.keyword", keyword);
  if (!(SEARCH_SCOPES as readonly string[]).includes(scope)) {
    throw fail("invalid", `--scope 只能是 ${SEARCH_SCOPES.join("、")}`);
  }
  if (!Number.isSafeInteger(limit) || limit < 1) throw fail("invalid", "--limit 要写正整数");
  assertHubLimitAmount("search.limit", limit);

  const words = keywords.map((k) => k.trim().toLowerCase());
  const patterns = words.map(escapeLikePattern);
  const merged: RankedHit[] = [];
  let overflow = false;
  let hint = "";

  if (scope !== "workers") {
    const conversationId = pmConversationIdOf(ctx, pmId);
    if (conversationId !== null) {
      const chat = searchChatHits(ctx, conversationId, scope, words, pm);
      if (chat.uncertain) hint = "另有决定人未确认的拍板记录，请用 --scope chat 核实。\n";
      merged.push(...chat.hits);
      if (chat.overflow) overflow = true;
    }
  }
  if (scope === "all" || scope === "workers") {
    const workers = searchWorkerHits(ctx, pmId, words, patterns, pm);
    let next = 0;
    for (const worker of workers.hits) {
      while (next < merged.length && merged[next]!.at >= worker.at) next++;
      merged.splice(next++, 0, worker);
    }
    if (workers.overflow) overflow = true;
  }

  if (merged.length > HUB_SEARCH_MAX_LIMIT) overflow = true;
  const capped = merged.slice(0, HUB_SEARCH_MAX_LIMIT);
  const label = keywords.map((k) => `“${k}”`).join(" ");
  if (capped.length === 0) {
    return { text: hint + emptySearchText(scope, label), data: { mode: "search", scope, total: 0, truncated: false, hits: [] } };
  }

  const worstHeader = `${hint}搜到超过 ${HUB_SEARCH_MAX_LIMIT} 处包含 ${label}，最新的在前（输出已达上限，仅列前 ${HUB_SEARCH_MAX_LIMIT} 处，可加关键词或 --scope 缩小范围）：\n`;
  const budget = Math.max(256, HUB_SEARCH_MAX_OUTPUT_BYTES - utf8Bytes(worstHeader));
  const hits: HubSearchHit[] = [];
  const lines: string[] = [];
  let usedBytes = 0;
  let byteTruncated = false;

  for (const item of capped.slice(0, limit)) {
    const line = formatHitLine(item);
    const addedBytes = (lines.length > 0 ? 1 : 0) + utf8Bytes(line);
    if (lines.length > 0 && usedBytes + addedBytes > budget) {
      byteTruncated = true;
      break;
    }
    const finalLine = lines.length === 0 && addedBytes > budget ? clipByCharsAndBytes(line, line.length, budget).text : line;
    if (finalLine !== line) byteTruncated = true;
    lines.push(finalLine);
    hits.push(item.hit);
    usedBytes += (lines.length > 1 ? 1 : 0) + utf8Bytes(finalLine);
  }

  const total = capped.length;
  const truncated = byteTruncated || overflow || total > hits.length;
  const totalText = overflow ? `超过 ${HUB_SEARCH_MAX_LIMIT} 处` : `${total} 处`;
  let more = "";
  if (byteTruncated) {
    more = `（输出已达上限，仅列前 ${hits.length} 处，可加关键词或 --scope 缩小范围）`;
  } else if (overflow) {
    more =
      hits.length < HUB_SEARCH_MAX_LIMIT
        ? `（还有更多没列，用 --limit 调大，上限 ${hubLimitMaximum("search.limit")}）`
        : `（还有更多没列，已达 --limit 上限 ${hubLimitMaximum("search.limit")}，可加关键词或 --scope 缩小范围）`;
  } else if (total > hits.length) {
    more = `（还有 ${total - hits.length} 处没列，用 --limit 调大，上限 ${hubLimitMaximum("search.limit")}）`;
  }

  return {
    text: `${hint}搜到 ${totalText}包含 ${label}，最新的在前${more}：\n${lines.join("\n")}`,
    data: { mode: "search", scope, total, truncated, hits },
  };
}

export function* runLedgerSearch(
  ctx: LedgerContext,
  caller: { id: number; generation: number; pmId: PmId; role: AgentRole },
  args: HubArgs<"search">,
): Generator<void, HubResult<"search">> {
  const pm = caller.role === "pm";
  if ("keywords" in args) {
    if (Object.keys(args).some(k => !["keywords", "scope", "limit"].includes(k))) {
      throw fail("invalid", "关键词只能搭配 --scope 和 --limit");
    }
    return searchByKeywords(ctx, caller.pmId, pm, args);
  }
  const conversation = pmConversationIdOf(ctx, caller.pmId);
  if (!ctx.db.get(
    `SELECT 1 FROM agent_sessions s LEFT JOIN workers w ON w.id=s.worker_id
     WHERE s.id=? AND s.status!='ended' AND (s.worker_id IS NULL OR w.status!='ended')
       AND NOT EXISTS (SELECT 1 FROM agent_sessions WHERE conversation_id=s.conversation_id AND generation>s.generation)
       AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id=?)`, caller.id, caller.pmId)) {
    throw fail("forbidden", "当前会话不可查阅或续页");
  }
  if (conversation === null) throw fail("not_found", "当前对话不可查阅");
  return yield* readSearch(ctx, { session: caller.id, generation: caller.generation, conversation, pm }, args);
}
