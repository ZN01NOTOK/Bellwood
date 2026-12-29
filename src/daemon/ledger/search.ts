import type { AgentRole, ConversationId, PmId } from "../../shared/domain.ts";
import { SEARCH_SCOPES, type HubArgs, type HubResult, type HubSearchHit } from "../../shared/hub.ts";
import {
  HUB_SEARCH_CURSOR_LENGTH, HUB_SEARCH_CURSOR_TTL_MS, HUB_SEARCH_DEFAULT_LIMIT, HUB_SEARCH_MAX_OUTPUT_BYTES,
  HUB_SEARCH_PAGE_BYTES, HUB_SEARCH_SNIPPET_CHARS,
} from "../../shared/limits.ts";
import { localDayFromMs } from "../../shared/memory.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { assertHubLimit, assertHubLimitAmount, fail, type LedgerContext } from "./context.ts";
import { pagination, searchRevision, type KeywordWindow, type Reader } from "./search-cursor.ts";
import { ranked } from "./search-index.ts";
import { digest, normalize } from "./search-rank.ts";
import { readSearch, startRead } from "./search-read.ts";
import { current } from "./search-sources.ts";

export function snippetOf(text: string, keywords: readonly string[], size = HUB_SEARCH_SNIPPET_CHARS): string {
  const source = text.replace(/\s+/gu, " ");
  const lower = normalize(source);
  const words = keywords.map(word => normalize(word).replace(/\s+/gu, " "));
  const first = (terms: string[]) => terms.map(term => lower.indexOf(term)).filter(i => i >= 0).sort((a, b) => a - b)[0];
  const at = first(words) ?? first(words.flatMap(word => word.split(/[ _]+/u).map(w => w.slice(0, 3)))) ?? 0;
  const length = words.find(w => lower.indexOf(w) === at)?.length ?? 0;
  const center = [...lower.slice(0, at)].length;
  const chars = [...source];
  const from = Math.max(0, Math.min(chars.length - size, center - Math.floor(Math.max(0, size - length) / 2)));
  return (from ? "…" : "") + chars.slice(from, from + size).join("").trim() + (from + size < chars.length ? "…" : "");
}

export function pmConversationIdOf(ctx: LedgerContext, pmId: PmId): ConversationId | null {
  return ctx.db.get<{ id: ConversationId }>("SELECT id FROM conversations WHERE kind = 'pm' AND pm_id = ? ORDER BY id LIMIT 1", pmId)?.id ?? null;
}

function chatWhereLabel(where: string): string {
  return where === "user" ? "用户" : where === "pm" ? "你" : "交接";
}

function formatHitLine(hit: HubSearchHit, label?: string): string {
  const day = localDayFromMs(hit.createdAt);
  if (hit.kind === "message") {
    return `[${hit.createdAt === 0 ? "时间待核实" : day} #${hit.answer ? "a" : ""}${hit.messageId}] ${label ?? chatWhereLabel(hit.where)}：${hit.snippet}`;
  }
  const where = hit.where === "direct" ? (hit.report ? `汇报 #${hit.report} 的直聊节选` : `追发回执 #${hit.messageId} 的直聊节选`) :
    hit.where === "title" ? "标题" : hit.where === "task" ? "任务" : `汇报 #${hit.report}`;
  return `[${day}] Worker #${hit.workerId}“${hit.title}”，${hit.status}，${where}：${hit.snippet}`;
}

function boundary(ctx: LedgerContext, reader: Reader, workers: boolean) {
  const conversation = reader.conversation;
  const last = ctx.db.get<{ id: number }>("SELECT max(id) id FROM messages WHERE conversation_id=?", conversation)!.id ?? 0;
  if (!workers) return { ceiling: last, worker: 0 };
  const worker = ctx.db.get<{ id: number }>(
    "SELECT max(id) id FROM workers WHERE pm_conversation_id=? AND kind='task'", conversation)!.id ?? 0;
  const receipt = reader.pm && ctx.db.get<{ id: number }>(
    `SELECT max(m.id) id FROM task_group_requests q JOIN workers w ON w.id=q.worker_id AND w.pm_id=q.pm_id
     JOIN messages m ON m.dedupe_key='pm:'||q.pm_id||':send:'||q.request_id AND m.worker_id=w.id
     WHERE q.pm_id=(SELECT pm_id FROM conversations WHERE id=?) AND q.group_id IS NULL AND w.kind='task'`, conversation)?.id;
  return { ceiling: Math.max(last, receipt || 0), worker };
}

function start(ctx: LedgerContext, reader: Reader, args: Extract<HubArgs<"search">, { keywords: string[] }>): KeywordWindow {
  if (Object.keys(args).some(k => !["keywords", "scope", "limit"].includes(k))) {
    throw fail("invalid", "关键词只能搭配 --scope 和 --limit");
  }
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
  return {
    ...boundary(ctx, reader, scope === "workers" || scope === "all"), keywords: keywords.map(w => w.trim()), scope, limit,
    expires: ctx.now() + HUB_SEARCH_CURSOR_TTL_MS, offset: 0, version: "",
  };
}

function* keywordsPage(
  ctx: LedgerContext, reader: Reader, state: KeywordWindow, pages: ReturnType<typeof pagination>, threaded: boolean,
): Generator<void | Promise<void>, HubResult<"search">> {
  const { scope, keywords, ceiling, worker } = state;
  const key = JSON.stringify([pages.owner, scope, ceiling, worker, searchRevision(ctx, reader.conversation)]);
  const { version, matches, counts, direct, total, uncertain } = yield* ranked(ctx, reader, state, key, threaded);
  const changed = () => fail("invalid", "记录有变化或续页已过期，请重新运行原关键词查询");
  if (state.version && version !== state.version) throw changed();
  state.version = version;
  const hits: HubSearchHit[] = [];
  const labels = keywords.map((w, i) => `“${w}”${counts[i]} 处`).join("、");
  const header = [
    uncertain && "另有决定人未确认的拍板记录，请用 --scope chat 核实。",
    total ? `搜到 ${total} 处（直接 ${direct}，扩展 ${total - direct}）。${labels}` : `没有搜到匹配记录。${labels}`,
    scope !== "workers" && `按号核对：${HUB_COMMAND} search --at <编号>。浏览：${HUB_COMMAND} search --scope ${scope === "user" ? "user" : "chat"}`,
    (scope === "workers" || scope === "all") && `核对任务或汇报：${HUB_COMMAND} worker show <编号> --task 或 --report <轮次>`,
  ].filter(Boolean).join("\n");
  const more = `本页输出已达上限，继续：${HUB_COMMAND} search --cursor `;
  const update = "此后有新增记录，请重新查询查看更新。";
  let budget = HUB_SEARCH_PAGE_BYTES - Buffer.byteLength(header + more + update + "\n\n\n") - HUB_SEARCH_CURSOR_LENGTH;
  const lines = [header];
  for (const match of matches) {
    const doc = yield* current(ctx.db, reader, state, match);
    if (!doc || digest(doc) !== match.hash) throw changed();
    const receipt = doc.hit.kind === "worker" && doc.hit.where === "direct" && !doc.hit.report;
    doc.hit.snippet = receipt ? doc.text : snippetOf(doc.text, keywords);
    const line = (match.exact ? "" : "扩展 ") + formatHitLine(doc.hit, doc.label);
    budget -= Buffer.byteLength(line) + 1;
    if (budget < 0 && (hits.length || HUB_SEARCH_PAGE_BYTES - budget > HUB_SEARCH_MAX_OUTPUT_BYTES)) break;
    lines.push(line);
    hits.push(doc.hit);
    yield;
  }
  if (matches.length && !hits.length) throw fail("conflict", "单条结果过长，请缩短关键词后重试");
  if (ctx.now() >= state.expires) throw changed();
  if (state.offset) {
    const latest = boundary(ctx, reader, scope === "all" || scope === "workers");
    if (latest.worker > worker || latest.ceiling > ceiling) lines.push(update);
  }
  state.offset += hits.length;
  const cursor = state.offset < total ? pages.encode(state) : undefined;
  if (cursor) lines.push(more + cursor);
  return { text: lines.join("\n"), data: { mode: "search", scope, total, direct, counts, hits, truncated: !!cursor, cursor } };
}

export function* runLedgerSearch(
  ctx: LedgerContext,
  caller: { id: number; generation: number; pmId: PmId; role: AgentRole },
  args: HubArgs<"search">,
  threaded = false,
): Generator<void | Promise<void>, HubResult<"search">> {
  const pm = caller.role === "pm";
  const conversation = pmConversationIdOf(ctx, caller.pmId);
  if (!ctx.db.get(
    `SELECT 1 FROM agent_sessions s LEFT JOIN workers w ON w.id=s.worker_id
     WHERE s.id=? AND s.status!='ended' AND (s.worker_id IS NULL OR w.status!='ended')
       AND NOT EXISTS (SELECT 1 FROM agent_sessions WHERE conversation_id=s.conversation_id AND generation>s.generation)
       AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id=?)`, caller.id, caller.pmId)) {
    throw fail("forbidden", "当前会话不可查阅或续页");
  }
  if (conversation === null) throw fail("not_found", "当前对话不可查阅");
  const reader = { session: caller.id, generation: caller.generation, conversation, pm };
  const pages = pagination(ctx, reader);
  if ("keywords" in args) return yield* keywordsPage(ctx, reader, start(ctx, reader, args), pages, threaded);
  if ("at" in args || "scope" in args) return yield* readSearch(ctx, reader, startRead(ctx, reader, args), pages);
  if (Object.keys(args).length !== 1 || typeof args.cursor !== "string") throw fail("invalid", "--cursor 要单独使用");
  const saved = pages.decode(args.cursor);
  if ("keywords" in saved) return yield* keywordsPage(ctx, reader, saved, pages, threaded);
  return yield* readSearch(ctx, reader, saved, pages);
}
