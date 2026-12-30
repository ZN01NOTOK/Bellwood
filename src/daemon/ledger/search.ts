import type { Proof } from "./search-proof.ts";
import type { AgentRole, ConversationId, PmId } from "../../shared/domain.ts";
import { SEARCH_SCOPES, type HubArgs, type HubResult, type HubSearchHit } from "../../shared/hub.ts";
import {
  HUB_SEARCH_CURSOR_LENGTH, HUB_SEARCH_CURSOR_TTL_MS, HUB_SEARCH_DEFAULT_LIMIT, HUB_SEARCH_MAX_OUTPUT_BYTES,
  HUB_SEARCH_PAGE_BYTES,
} from "../../shared/limits.ts";
import { localDayFromMs } from "../../shared/memory.ts";
import { HUB_COMMAND } from "../../shared/names.ts";
import { assertHubLimit, assertHubLimitAmount, fail, type LedgerContext } from "./context.ts";
import { pagination, type KeywordWindow, type Reader, type SearchWindow } from "./search-cursor.ts";
import { ranked } from "./search-index.ts";
import { snippetOf } from "./search-snippet.ts";
import { digest } from "./search-rank.ts";
import { readSearch, startRead } from "./search-read.ts";
import { current } from "./search-sources.ts";
import { hasUpdates } from "./search-timeline.ts";

function pmConversationIdOf(ctx: LedgerContext, pmId: PmId): ConversationId | null {
  return ctx.db.get<{ id: ConversationId }>("SELECT id FROM conversations WHERE kind = 'pm' AND pm_id = ? ORDER BY id LIMIT 1", pmId)?.id ?? null;
}

function chatWhereLabel(where: string): string {
  return where === "user" ? "用户" : where === "pm" ? "你" : "交接";
}

function formatHitLine(hit: HubSearchHit): string {
  const day = localDayFromMs(hit.createdAt);
  if (hit.kind === "message") {
    return `[${hit.createdAt === 0 ? "时间待核实" : day} #${hit.answer ? "a" : ""}${hit.messageId}] ${hit.label ?? chatWhereLabel(hit.where)}：${hit.snippet}`;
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
    "SELECT max(id) id FROM workers WHERE pm_conversation_id=? AND kind='task' AND (? IS NULL OR project_id=?)",
    conversation, reader.project ?? null, reader.project ?? null)!.id ?? 0;
  const receipt = reader.access !== "side_chat" && ctx.db.get<{ id: number }>(
    `SELECT max(m.id) id FROM task_group_requests q JOIN workers w ON w.id=q.worker_id AND w.pm_id=q.pm_id
     JOIN messages m ON m.dedupe_key='pm:'||q.pm_id||':send:'||q.request_id AND m.worker_id=w.id
     WHERE q.pm_id=(SELECT pm_id FROM conversations WHERE id=?) AND q.group_id IS NULL AND w.kind='task'
       AND (? IS NULL OR w.project_id=?)`, conversation, reader.project ?? null, reader.project ?? null)?.id;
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
  ctx: LedgerContext, reader: Reader, state: KeywordWindow, pages: ReturnType<typeof pagination>, deadline: number, proof?: Proof,
): Generator<void | Promise<void>, HubResult<"search">> {
  const { scope, keywords, ceiling, worker } = state;
  const page = yield* ranked(ctx, reader, state, deadline, proof);
  const changed = () => fail("invalid", "记录有变化或续页已过期，请重新运行原关键词查询");
  if (!page) throw changed();
  const { version, matches, counts, direct, total, uncertain } = page;
  state.version = version;
  const hits: HubSearchHit[] = [];
  const labels = keywords.map((w, i) => `“${w}”${counts[i]} 处`).join("、");
  const header = [
    state.literalOnly && "索引容量不足，按来源顺序分批做字面匹配，不含分词和词形扩展。",
    uncertain && "另有决定人未确认的拍板记录，请用 --scope chat 核实。",
    total ? `搜到 ${total} 处（直接 ${direct}，扩展 ${total - direct}）。${labels}` : `没有搜到匹配记录。${labels}`,
    scope !== "workers" && `按号核对：${HUB_COMMAND} search --at <编号>。浏览：${HUB_COMMAND} search --scope ${scope === "user" ? "user" : "chat"}`,
    reader.access !== "task" && (scope === "workers" || scope === "all") && `核对任务或汇报：${HUB_COMMAND} worker show <编号> --task 或 --report <轮次>`,
  ].filter(Boolean).join("\n");
  const more = `本页输出已达上限，继续：${HUB_COMMAND} search --cursor `;
  const update = "此后有新增记录，请重新查询查看更新。";
  let budget = HUB_SEARCH_PAGE_BYTES - Buffer.byteLength(header + more + update + "\n\n\n") - HUB_SEARCH_CURSOR_LENGTH;
  const lines = [header];
  for (const match of matches) {
    const doc = yield* current(ctx.db, reader, state, match);
    if (!doc || digest(doc) !== match.hash) throw changed();
    const receipt = doc.hit.kind === "worker" && doc.hit.where === "direct" && !doc.hit.report;
    doc.hit.snippet = receipt ? doc.text : snippetOf(doc.text, keywords.filter((_, i) => match.mask & (1 << i)));
    const line = (match.exact ? "" : "扩展 ") + formatHitLine(doc.hit);
    budget -= Buffer.byteLength(line) + 1;
    if (budget < 0 && (hits.length || HUB_SEARCH_PAGE_BYTES - budget > HUB_SEARCH_MAX_OUTPUT_BYTES)) break;
    lines.push(line);
    hits.push(doc.hit);
    yield;
  }
  if (matches.length && !hits.length) throw fail("conflict", "单条结果过长，请缩短关键词后重试");
  if (ctx.now() >= state.expires) throw changed();
  if (state.offset ? scope === "user" : scope === "chat" || scope === "all") {
    if (yield* hasUpdates(ctx.db, reader, ceiling, scope === "user")) lines.push(update);
  } else if (state.offset) {
    const latest = boundary(ctx, reader, scope === "all" || scope === "workers");
    if (latest.worker > worker || latest.ceiling > ceiling) lines.push(update);
  }
  state.offset += hits.length;
  const cursor = state.offset < total ? pages.encode(state) : undefined;
  if (cursor) lines.push(more + cursor);
  return { text: lines.join("\n"), data: { mode: "search", scope, total, direct, counts, hits, truncated: !!cursor, cursor,
    ...(state.literalOnly && { literalOnly: true }) } };
}

export function runLedgerSearch(
  ctx: LedgerContext,
  caller: { id: number; generation: number; pmId: PmId; role: AgentRole; searchGrant?: { conversation: number; project: number } },
  args: HubArgs<"search">,
  deadline = Infinity,
) {
  function authorize() {
    const conversation = caller.searchGrant?.conversation ?? pmConversationIdOf(ctx, caller.pmId);
    if (!ctx.db.get(
      `SELECT 1 FROM agent_sessions s LEFT JOIN workers w ON w.id=s.worker_id
       WHERE s.id=? AND s.status!='ended' AND (s.worker_id IS NULL OR w.status!='ended')
         AND NOT EXISTS (SELECT 1 FROM agent_sessions WHERE conversation_id=s.conversation_id AND generation>s.generation)
         AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id=?)`, caller.id, caller.pmId)) {
      throw fail("forbidden", "当前会话不可查阅或续页");
    }
    if (conversation === null) throw fail("not_found", "当前对话不可查阅");
    return conversation;
  }
  const access = caller.role === "pm" ? "pm" : caller.searchGrant ? "task" : "side_chat";
  const conversation = authorize();
  const reader: Reader = { session: caller.id, generation: caller.generation, conversation, access, project: caller.searchGrant?.project };
  const pages = pagination(ctx, reader);
  let state: KeywordWindow | SearchWindow;
  let continuation = false;
  if ("keywords" in args) state = start(ctx, reader, args);
  else if ("at" in args || "scope" in args) state = startRead(ctx, reader, args);
  else {
    if (Object.keys(args).length !== 1 || typeof args.cursor !== "string") throw fail("invalid", "--cursor 要单独使用");
    state = pages.decode(args.cursor);
    continuation = true;
  }
  const tail = () => "keywords" in state || ("scope" in state.query && state.query.scope === "user")
    ? 0 : boundary(ctx, reader, false).ceiling;
  const read = (proof?: Proof) => "keywords" in state
    ? keywordsPage(ctx, reader, { ...state }, pages, deadline, proof)
    : readSearch(ctx, reader, { ...state }, pages, proof);
  return {
    read, conversation, ceiling: state.ceiling, tail, continuation,
    mode: "keywords" in state ? "keywords" : "at" in state.query ? "at" : "browse",
    check() {
      if (authorize() !== conversation) throw fail("forbidden", "当前对话已变化，请重新查询");
    },
  };
}
