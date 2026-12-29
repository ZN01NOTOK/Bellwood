import {
  type AgentRole,
  utf8Bytes,
  type ConversationId,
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
  HUB_SEARCH_SCAN_BATCH,
  HUB_SEARCH_SCAN_MAX_MESSAGES,
  HUB_SEARCH_SCAN_MAX_WORKERS,
  HUB_SEARCH_SNIPPET_CHARS,
} from "../../shared/limits.ts";
import { localDayFromMs } from "../../shared/memory.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { unwrapWorkerReportText } from "../../shared/worker.ts";
import { assertHubLimit, assertHubLimitAmount, fail, type LedgerContext } from "./context.ts";
import type { MessageDbRow, WorkerDbRow } from "./rows.ts";
import { searchChatPage, type SearchChat } from "./search-chat.ts";

const CHAT_PAGE_SIZE = 200;
const AROUND_PAGE_SIZE = 50;

interface RankedHit {
  anchor?: number;
  label?: string;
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

function pmConversationIdOf(ctx: LedgerContext, pmId: PmId): ConversationId | null {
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
  const where = hit.where === "title" ? "标题" : hit.where === "task" ? "任务" : `汇报 #${hit.report}`;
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

function* chatCandidates(ctx: LedgerContext, conversationId: ConversationId, word: string) {
  const meta = "CASE WHEN json_valid(meta) THEN meta END";
  const card = `sender = 'agent' AND json_type(${meta}, '$.needsUser') IS 'true'`;
  const ordinaryWhere = `NOT (${card}) AND (
    (sender = 'system' AND json_extract(${meta}, '$.event') IN ('session.renewed', 'pm.wakeup'))
    OR (sender = 'user' AND json_type(${meta}, '$.attachments') = 'array')
    OR (sender IN ('user','agent') AND instr(casefold(text), ?) > 0))`;
  const boundaries = [Number.MAX_SAFE_INTEGER];
  for (let scanned = 0; scanned < HUB_SEARCH_SCAN_MAX_MESSAGES; scanned += HUB_SEARCH_SCAN_BATCH) {
    const size = Math.min(HUB_SEARCH_SCAN_BATCH, HUB_SEARCH_SCAN_MAX_MESSAGES - scanned);
    const floor = ctx.db.get<{ id: number }>(
      "SELECT id FROM messages WHERE conversation_id = ? AND kind = 'text' AND id < ? ORDER BY id DESC LIMIT 1 OFFSET ?",
      conversationId, boundaries.at(-1)!, size - 1)?.id ?? 0;
    boundaries.push(floor);
    if (!floor) break;
  }

  // An old card can carry the latest reply, so visit all cards before limiting ordinary matches.
  for (const cards of [true, false]) {
    for (let i = 1; i < boundaries.length; i++) {
      let cursor = boundaries[i - 1]!;
      for (;;) {
        const rows = ctx.db.all<MessageDbRow>(
          `SELECT * FROM messages WHERE conversation_id = ? AND kind = 'text' AND id >= ? AND id < ?
             AND ${cards ? card : ordinaryWhere} ORDER BY id DESC LIMIT ?`,
          conversationId, boundaries[i]!, cursor, ...(cards ? [] : [word]), CHAT_PAGE_SIZE);
        if (rows.length) yield { rows, cards };
        if (rows.length < CHAT_PAGE_SIZE) break;
        cursor = rows.at(-1)!.id;
      }
    }
  }
}

function searchChatHits(
  ctx: LedgerContext,
  conversationId: ConversationId,
  scope: Exclude<SearchScope, "workers">,
  words: readonly string[],
  pm: boolean,
): { hits: RankedHit[]; overflow: boolean; uncertain: boolean } {
  const hits: RankedHit[] = [];
  const linked = new Set<number>();
  let uncertain = false;

  function collect(row: SearchChat): void {
    const { id, answer, noticeId } = row;
    if (noticeId === id && linked.has(id)) return;
    if (noticeId !== undefined && noticeId !== id) linked.add(noticeId);
    if (scope === "user" && !uncertain && ((answer && answer.by === "unknown" && matchesAll(answer.words, words)) ||
        (noticeId === id && matchesAll(row.text, words)))) uncertain = true;
    const body = scope === "user" ? row.userText : row.text;
    const reply = scope === "user" ? answer?.by === "user" ? answer.words : undefined : answer?.text;
    const inReply = reply && matchesAll(reply, words);
    const inBody = body && matchesAll(body, words);
    const text = inReply ? reply : inBody ? body : body && reply ? `${body}\n${reply}` : "";
    if (!text || (!inReply && !inBody && !matchesAll(text, words))) return;

    const event = !inReply && inBody ? undefined : answer;
    const at = event ? event.at ?? 0 : row.createdAt;
    const anchor = event ? event.anchor : id;
    hits.push({
      at, anchor, tieId: id, order: event?.afterMessage ? 1 : 0,
      label: event?.label ?? row.label,
      hit: { kind: "message", messageId: id, where: event?.by === "user" ? "user" : row.where,
        createdAt: at, snippet: snippetOf(text, words) },
    });
  }

  let ordinary = 0;
  for (const { rows, cards } of chatCandidates(ctx, conversationId, words[0]!)) {
    const previous = hits.length;
    for (const row of searchChatPage(ctx.db, rows, pm)) collect(row);
    if (!cards) ordinary += hits.length - previous;
    if (hits.length > HUB_SEARCH_MAX_LIMIT) {
      hits.sort(chatOrder);
      hits.splice(HUB_SEARCH_MAX_LIMIT + 1);
    }
    if (ordinary > HUB_SEARCH_MAX_LIMIT) break;
  }
  hits.sort(chatOrder);
  return { hits: hits.slice(0, HUB_SEARCH_MAX_LIMIT), overflow: hits.length > HUB_SEARCH_MAX_LIMIT, uncertain };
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
    const workers = searchWorkerHits(ctx, pmId, words, patterns);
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

function collectAroundMessages(
  ctx: LedgerContext,
  conversationId: ConversationId,
  at: MessageId,
  pm: boolean,
  direction: "before" | "after",
  count: number,
  skipId?: number,
): SearchChat[] {
  if (count <= 0) return [];
  const collected: SearchChat[] = [];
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
    for (const classified of searchChatPage(ctx.db, rows, pm, true)) {
      if (classified.id === skipId) continue;
      collected.push(classified);
      if (collected.length >= count) break;
    }
    if (rows.length < pageLimit) break;
    cursor = rows.at(-1)!.id;
  }
  return collected;
}

function formatAtEntryBlock(
  item: SearchChat,
  isTarget: boolean,
  maxBytes: number,
): { entry: HubSearchAtEntry; block: string; truncated: boolean } {
  const prefix = `[${localDayFromMs(item.createdAt)} #${item.id}] ${item.label ?? chatWhereLabel(item.where)}${isTarget ? "（目标）" : ""}：`;
  const suffix = isTarget
    ? "…（已按输出上限截断）"
    : `…（已截断，单独查看用 \`${HUB_COMMAND} search --at ${item.id} --around 0\`）`;
  const text = item.answer ? [item.text, item.answer.label, item.answer.text].join("\n") : item.text;
  const prefixBytes = utf8Bytes(prefix);
  const fullBody = clipByCharsAndBytes(text, HUB_SEARCH_AT_ENTRY_MAX_CHARS, Math.max(0, maxBytes - prefixBytes));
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
    text,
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
  pm: boolean,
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
  const [target] = searchChatPage(ctx.db, [row], pm, true);
  if (!target) throw fail("not_found", `消息 #${at} 不可查阅（可能已撤回、属于内部交接轮次或非正文消息）`);

  const before = collectAroundMessages(ctx, conversationId, at, pm, "before", around);
  const after = collectAroundMessages(ctx, conversationId, at, pm, "after", around, target.noticeId);

  const neighbors = [...before, ...after];
  const shown = new Set([target, ...neighbors].map(row => row.originalId));
  for (const row of neighbors) {
    if (shown.has(row.id)) row.answer = undefined;
  }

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

export function runLedgerSearch(ctx: LedgerContext, caller: { pmId: PmId; role: AgentRole }, rawArgs: HubArgs<"search">): HubResult<"search"> {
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
    return searchAtMessage(ctx, caller.pmId, caller.role === "pm", rawArgs as { at: MessageId; around?: number });
  }
  return searchByKeywords(ctx, caller.pmId, caller.role === "pm", rawArgs as { keywords: string[]; scope?: SearchScope; limit?: number });
}
