import { agentTextOf } from "../../shared/attachments.ts";
import {
  isHandoverTraffic,
  systemEventOf,
  utf8Bytes,
  type ConversationId,
  type Message,
  type MessageId,
  type PmId,
} from "../../shared/domain.ts";
import {
  SEARCH_SCOPES,
  type HubArgs,
  type HubResult,
  type HubSearchAtEntry,
  type HubSearchHit,
  type SearchScope,
} from "../../shared/hub.ts";
import { hubLimitMaximum } from "../../shared/hub-limits.ts";
import {
  HUB_SEARCH_AT_ENTRY_MAX_CHARS,
  HUB_SEARCH_DEFAULT_AROUND,
  HUB_SEARCH_DEFAULT_LIMIT,
  HUB_SEARCH_MAX_LIMIT,
  HUB_SEARCH_MAX_OUTPUT_BYTES,
  HUB_SEARCH_SCAN_MAX_MESSAGES,
  HUB_SEARCH_SCAN_MAX_WORKERS,
  HUB_SEARCH_SNIPPET_CHARS,
} from "../../shared/limits.ts";
import { localDayFromMs } from "../../shared/memory.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { isRewoundMessage } from "../../shared/rewind.ts";
import { unwrapWorkerReportText } from "../../shared/worker.ts";
import { assertHubLimit, assertHubLimitAmount, fail, type LedgerContext } from "./context.ts";
import { toMessage, type MessageDbRow, type WorkerDbRow } from "./rows.ts";
import { formatPmAgentText } from "./vendor-switch-context.ts";

const CHAT_PAGE_SIZE = 200;
const AROUND_PAGE_SIZE = 50;

type ChatWhere = "user" | "pm" | "handover";

interface ClassifiedMessage {
  id: MessageId;
  where: ChatWhere;
  createdAt: number;
  text: string;
}

interface RankedHit {
  at: number;
  tieId: number;
  order: number;
  hit: HubSearchHit;
}

interface ReportSearchRow {
  worker_id: number;
  id: number;
  text: string;
  created_at: number;
  title: string;
  status: WorkerDbRow["status"];
  report_num: number;
}

function escapeLikePattern(keyword: string): string {
  return `%${keyword.replace(/[\\%_]/g, "\\$&")}%`;
}

function likeClauses(column: string, count: number): string {
  return Array.from({ length: count }, () => `${column} LIKE ? ESCAPE '\\'`).join(" AND ");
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

export function snippetOf(text: string, keywords: readonly string[]): string {
  const chars = [...text.replace(/\s+/g, " ")];
  const lower = chars.map((c) => c.toLowerCase()).join("");
  const first = keywords.map((k) => lower.indexOf(k)).filter((i) => i >= 0);
  const at = first.length === 0 ? 0 : Math.min(...first);
  const matchLen = Math.min([...keywords.find((k) => lower.indexOf(k) === at) ?? ""].length, HUB_SEARCH_SNIPPET_CHARS);
  const startChar = [...lower.slice(0, at)].length;
  const room = HUB_SEARCH_SNIPPET_CHARS - matchLen;
  let from = Math.max(0, startChar - Math.floor(room / 2));
  const to = Math.min(chars.length, from + HUB_SEARCH_SNIPPET_CHARS);
  from = Math.max(0, to - HUB_SEARCH_SNIPPET_CHARS);
  return `${from > 0 ? "…" : ""}${chars.slice(from, to).join("").trim()}${to < chars.length ? "…" : ""}`;
}

/** Single predicate shared by keyword search and --at so rewound and handover-writing messages stay excluded everywhere. */
function classifySearchableChatMessage(msg: Message, db: LedgerContext["db"]): ClassifiedMessage | null {
  if (msg.kind !== "text") return null;
  if (isRewoundMessage(msg) || isHandoverTraffic(msg)) return null;
  if (msg.sender === "user") {
    if (msg.status === "cancelled") return null;
    const text = agentTextOf(msg);
    return text.trim() === "" ? null : { id: msg.id, where: "user", createdAt: msg.createdAt, text };
  }
  if (msg.sender === "agent") {
    const text = formatPmAgentText(msg, db);
    return text.trim() === "" ? null : { id: msg.id, where: "pm", createdAt: msg.createdAt, text };
  }
  if (msg.sender === "system" && systemEventOf(msg)?.event === "session.renewed") {
    return msg.text.trim() === "" ? null : { id: msg.id, where: "handover", createdAt: msg.createdAt, text: msg.text };
  }
  return null;
}

function pmConversationIdOf(ctx: LedgerContext, pmId: PmId): ConversationId | null {
  return ctx.db.get<{ id: ConversationId }>("SELECT id FROM conversations WHERE kind = 'pm' AND pm_id = ? ORDER BY id LIMIT 1", pmId)?.id ?? null;
}

function chatWhereLabel(where: ChatWhere): string {
  return where === "user" ? "用户" : where === "pm" ? "你" : "交接";
}

function formatHitLine(hit: HubSearchHit): string {
  const day = localDayFromMs(hit.createdAt);
  if (hit.kind === "message") {
    return `[${day} #${hit.messageId}] ${chatWhereLabel(hit.where)}：${hit.snippet}`;
  }
  const where = hit.where === "title" ? "标题" : hit.where === "task" ? "任务" : `汇报 #${hit.report}`;
  return `[${day}] Worker #${hit.workerId}“${hit.title}”，${hit.status}，${where}：${hit.snippet}`;
}

function emptySearchText(scope: SearchScope, label: string): string {
  if (scope === "user") return `没有搜到同时包含 ${label} 的用户原话。`;
  if (scope === "chat") return `没有搜到同时包含 ${label} 的对话原话或交接。`;
  if (scope === "workers") return `没有搜到同时包含 ${label} 的 Worker 标题、任务说明或汇报。`;
  return `没有搜到同时包含 ${label} 的对话原话、交接或 Worker 记录。`;
}

function searchChatHits(
  ctx: LedgerContext,
  conversationId: ConversationId,
  scope: Exclude<SearchScope, "workers">,
  words: readonly string[],
  patterns: readonly string[],
): { hits: RankedHit[]; overflow: boolean } {
  const senderFilter =
    scope === "user"
      ? "m.sender = 'user'"
      : "(m.sender IN ('user', 'agent') OR (m.sender = 'system' AND COALESCE(json_extract(CASE WHEN json_valid(m.meta) THEN m.meta END, '$.event'), '') = 'session.renewed'))";
  const textWhere = likeClauses("m.text", patterns.length);
  const targetCount = HUB_SEARCH_MAX_LIMIT + 1;
  const hits: RankedHit[] = [];
  let before = Number.MAX_SAFE_INTEGER;
  let fetched = 0;

  while (hits.length < targetCount && fetched < HUB_SEARCH_SCAN_MAX_MESSAGES) {
    const pageLimit = Math.min(CHAT_PAGE_SIZE, HUB_SEARCH_SCAN_MAX_MESSAGES - fetched);
    const rows = ctx.db.all<MessageDbRow>(
      `SELECT * FROM (
         SELECT * FROM messages
         WHERE conversation_id = ? AND kind = 'text'
         ORDER BY id DESC
         LIMIT ?
       ) m
       WHERE m.id < ? AND ${senderFilter} AND ${textWhere}
       ORDER BY m.id DESC
       LIMIT ?`,
      conversationId,
      HUB_SEARCH_SCAN_MAX_MESSAGES,
      before,
      ...patterns,
      pageLimit,
    );
    if (rows.length === 0) break;
    fetched += rows.length;
    for (const row of rows) {
      const classified = classifySearchableChatMessage(toMessage(row), ctx.db);
      if (classified === null || !matchesAll(classified.text, words)) continue;
      hits.push({
        at: classified.createdAt,
        tieId: classified.id,
        order: 0,
        hit: {
          kind: "message",
          messageId: classified.id,
          where: classified.where,
          createdAt: classified.createdAt,
          snippet: snippetOf(classified.text, words),
        },
      });
      if (hits.length >= targetCount) break;
    }
    if (rows.length < pageLimit) break;
    before = rows.at(-1)!.id;
  }

  return { hits: hits.slice(0, HUB_SEARCH_MAX_LIMIT), overflow: hits.length > HUB_SEARCH_MAX_LIMIT };
}

function searchWorkerHits(
  ctx: LedgerContext,
  pmId: PmId,
  words: readonly string[],
  patterns: readonly string[],
): { hits: RankedHit[]; overflow: boolean } {
  const titleWhere = likeClauses("w.title", patterns.length);
  const taskWhere = likeClauses("w.task", patterns.length);
  const reportWhere = likeClauses("r.text", patterns.length);
  const targetCount = HUB_SEARCH_MAX_LIMIT + 1;
  const found: RankedHit[] = [];

  const workers = ctx.db.all<Pick<WorkerDbRow, "id" | "title" | "task" | "status" | "created_at">>(
    `SELECT * FROM (
       SELECT id, title, task, status, created_at FROM workers
       WHERE pm_id = ?
       ORDER BY id DESC
       LIMIT ?
     ) w
     WHERE (${titleWhere}) OR (${taskWhere})
     ORDER BY w.created_at DESC, w.id DESC
     LIMIT ?`,
    pmId,
    HUB_SEARCH_SCAN_MAX_WORKERS,
    ...patterns,
    ...patterns,
    targetCount,
  );

  for (const w of workers) {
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

  const reports = ctx.db.all<ReportSearchRow>(
    `SELECT * FROM (
       SELECT m.worker_id, m.id, m.text, m.created_at, w.title, w.status,
              ROW_NUMBER() OVER (PARTITION BY m.worker_id ORDER BY m.id) AS report_num
       FROM messages m
       JOIN (
         SELECT id, title, status FROM workers WHERE pm_id = ? ORDER BY id DESC LIMIT ?
       ) w ON w.id = m.worker_id
       WHERE m.kind = 'worker' AND json_extract(m.meta, '$.event') = 'report'
     ) r
     WHERE ${reportWhere}
     ORDER BY r.created_at DESC, r.worker_id DESC, r.report_num DESC
     LIMIT ?`,
    pmId,
    HUB_SEARCH_SCAN_MAX_WORKERS,
    ...patterns,
    HUB_SEARCH_SCAN_MAX_MESSAGES,
  );

  let reportMatched = 0;
  for (const r of reports) {
    const body = unwrapWorkerReportText({ id: r.worker_id, title: r.title }, r.text);
    if (!matchesAll(body, words)) continue;
    found.push({
      at: r.created_at,
      tieId: r.worker_id,
      order: 1 + r.report_num,
      hit: {
        kind: "worker",
        workerId: r.worker_id,
        title: r.title,
        status: r.status === "ended" ? "已收工" : "进行中",
        where: "report",
        report: r.report_num,
        createdAt: r.created_at,
        snippet: snippetOf(body, words),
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

  if (scope !== "workers") {
    const conversationId = pmConversationIdOf(ctx, pmId);
    if (conversationId !== null) {
      const chat = searchChatHits(ctx, conversationId, scope, words, patterns);
      merged.push(...chat.hits);
      if (chat.overflow) overflow = true;
    }
  }
  if (scope === "all" || scope === "workers") {
    const workers = searchWorkerHits(ctx, pmId, words, patterns);
    merged.push(...workers.hits);
    if (workers.overflow) overflow = true;
  }

  merged.sort((a, b) => b.at - a.at || b.tieId - a.tieId || b.order - a.order);
  if (merged.length > HUB_SEARCH_MAX_LIMIT) overflow = true;
  const capped = merged.slice(0, HUB_SEARCH_MAX_LIMIT);
  const label = keywords.map((k) => `“${k}”`).join(" ");
  if (capped.length === 0) {
    return { text: emptySearchText(scope, label), data: { mode: "search", scope, total: 0, truncated: false, hits: [] } };
  }

  const worstHeader = `搜到超过 ${HUB_SEARCH_MAX_LIMIT} 处包含 ${label}，最新的在前（输出已达上限，仅列前 ${HUB_SEARCH_MAX_LIMIT} 处，可加关键词或 --scope 缩小范围）：\n`;
  const budget = Math.max(256, HUB_SEARCH_MAX_OUTPUT_BYTES - utf8Bytes(worstHeader));
  const hits: HubSearchHit[] = [];
  const lines: string[] = [];
  let usedBytes = 0;
  let byteTruncated = false;

  for (const item of capped.slice(0, limit)) {
    const line = formatHitLine(item.hit);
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
    text: `搜到 ${totalText}包含 ${label}，最新的在前${more}：\n${lines.join("\n")}`,
    data: { mode: "search", scope, total, truncated, hits },
  };
}

function collectAroundMessages(
  ctx: LedgerContext,
  conversationId: ConversationId,
  at: MessageId,
  direction: "before" | "after",
  count: number,
): ClassifiedMessage[] {
  if (count <= 0) return [];
  const collected: ClassifiedMessage[] = [];
  let cursor = at;
  let scanned = 0;
  const op = direction === "before" ? "<" : ">";
  const order = direction === "before" ? "DESC" : "ASC";

  while (collected.length < count && scanned < HUB_SEARCH_SCAN_MAX_MESSAGES) {
    const pageLimit = Math.min(AROUND_PAGE_SIZE, HUB_SEARCH_SCAN_MAX_MESSAGES - scanned);
    const rows = ctx.db.all<MessageDbRow>(
      `SELECT * FROM messages
       WHERE conversation_id = ? AND kind = 'text' AND id ${op} ?
       ORDER BY id ${order}
       LIMIT ?`,
      conversationId,
      cursor,
      pageLimit,
    );
    if (rows.length === 0) break;
    scanned += rows.length;
    for (const row of rows) {
      const classified = classifySearchableChatMessage(toMessage(row), ctx.db);
      if (classified === null) continue;
      collected.push(classified);
      if (collected.length >= count) break;
    }
    if (rows.length < pageLimit) break;
    cursor = rows.at(-1)!.id;
  }
  return collected;
}

function formatAtEntryBlock(
  item: ClassifiedMessage,
  isTarget: boolean,
  maxBytes: number,
): { entry: HubSearchAtEntry; block: string; truncated: boolean } {
  const prefix = `[${localDayFromMs(item.createdAt)} #${item.id}] ${chatWhereLabel(item.where)}${isTarget ? "（目标）" : ""}：`;
  const suffix = isTarget
    ? "…（已按输出上限截断）"
    : `…（已截断，单独查看用 \`${HUB_COMMAND} search --at ${item.id} --around 0\`）`;
  const prefixBytes = utf8Bytes(prefix);
  const fullBody = clipByCharsAndBytes(item.text, HUB_SEARCH_AT_ENTRY_MAX_CHARS, Math.max(0, maxBytes - prefixBytes));
  if (!fullBody.truncated) {
    return {
      entry: {
        messageId: item.id,
        where: item.where,
        createdAt: item.createdAt,
        text: fullBody.text,
        ...(isTarget ? { target: true } : {}),
      },
      block: `${prefix}${fullBody.text}`,
      truncated: false,
    };
  }
  const clipped = clipByCharsAndBytes(
    item.text,
    HUB_SEARCH_AT_ENTRY_MAX_CHARS,
    Math.max(0, maxBytes - prefixBytes - utf8Bytes(suffix)),
  );
  return {
    entry: {
      messageId: item.id,
      where: item.where,
      createdAt: item.createdAt,
      text: clipped.text,
      ...(isTarget ? { target: true } : {}),
      truncated: true,
    },
    block: `${prefix}${clipped.text}${suffix}`,
    truncated: true,
  };
}

function searchAtMessage(
  ctx: LedgerContext,
  pmId: PmId,
  args: { at: MessageId; around?: number },
): HubResult<"search"> {
  const { at, around = HUB_SEARCH_DEFAULT_AROUND } = args;
  if (!Number.isSafeInteger(at) || at < 1) throw fail("invalid", "--at 要写正整数消息号");
  if (!Number.isSafeInteger(around) || around < 0) throw fail("invalid", "--around 要写非负整数");
  assertHubLimitAmount("search.around", around);

  const conversationId = pmConversationIdOf(ctx, pmId);
  if (conversationId === null) throw fail("not_found", `找不到消息 #${at}（可能不存在或不属于当前对话）`);
  const row = ctx.db.get<MessageDbRow>("SELECT * FROM messages WHERE id = ? AND conversation_id = ?", at, conversationId);
  if (row === undefined) throw fail("not_found", `找不到消息 #${at}（可能不存在或不属于当前对话）`);
  const target = classifySearchableChatMessage(toMessage(row), ctx.db);
  if (target === null) throw fail("not_found", `消息 #${at} 不可查阅（可能已撤回、属于内部交接轮次或非正文消息）`);

  const before = collectAroundMessages(ctx, conversationId, at, "before", around);
  const after = collectAroundMessages(ctx, conversationId, at, "after", around);

  const worstHeader = `消息 #${at} 上下文（共 ${around * 2 + 1} 条，部分内容已按输出上限截断或省略）：\n`;
  const budget = Math.max(256, HUB_SEARCH_MAX_OUTPUT_BYTES - utf8Bytes(worstHeader));
  const targetBlock = formatAtEntryBlock(target, true, budget);
  const kept: Array<{ id: MessageId; entry: HubSearchAtEntry; block: string }> = [
    { id: target.id, entry: targetBlock.entry, block: targetBlock.block },
  ];
  let usedBytes = utf8Bytes(targetBlock.block);
  let truncated = targetBlock.truncated;

  // Expand symmetrically from the target so the target and its closest neighbors survive byte caps.
  for (let d = 0; d < around; d++) {
    for (const neighbor of [before[d], after[d]]) {
      if (neighbor === undefined) continue;
      const remaining = budget - usedBytes - 2;
      if (remaining < 128) {
        truncated = true;
        continue;
      }
      const formatted = formatAtEntryBlock(neighbor, false, remaining);
      const addedBytes = 2 + utf8Bytes(formatted.block);
      if (usedBytes + addedBytes > budget) {
        truncated = true;
        continue;
      }
      kept.push({ id: neighbor.id, entry: formatted.entry, block: formatted.block });
      usedBytes += addedBytes;
      if (formatted.truncated) truncated = true;
    }
  }

  kept.sort((a, b) => a.id - b.id);
  const header = `消息 #${at} 上下文（共 ${kept.length} 条${truncated ? "，部分内容已按输出上限截断或省略" : ""}）：`;
  return {
    text: `${header}\n${kept.map((item) => item.block).join("\n\n")}`,
    data: { mode: "at", messageId: at, truncated, entries: kept.map((item) => item.entry) },
  };
}

export function runLedgerSearch(ctx: LedgerContext, caller: { pmId: PmId }, rawArgs: HubArgs<"search">): HubResult<"search"> {
  const args = rawArgs as Record<string, unknown>;
  const hasAt = args.at !== undefined;
  const hasKeywords = args.keywords !== undefined;
  if (hasAt && (hasKeywords || args.scope !== undefined || args.limit !== undefined)) {
    throw fail("invalid", "--at 不能和关键词、--scope 或 --limit 同时用");
  }
  if (!hasAt && args.around !== undefined) {
    throw fail("invalid", "--around 要配合 --at <消息号> 一起用");
  }
  if (hasAt) {
    return searchAtMessage(ctx, caller.pmId, rawArgs as { at: MessageId; around?: number });
  }
  return searchByKeywords(ctx, caller.pmId, rawArgs as { keywords: string[]; scope?: SearchScope; limit?: number });
}
