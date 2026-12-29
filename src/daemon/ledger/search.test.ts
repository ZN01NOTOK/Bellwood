import { agentTextOf, ATTACHMENTS_HEADING } from "../../shared/attachments.ts";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentMessageDedupeKey, utf8Bytes, type ConversationId, type MessageId, type PmId, type SessionId, type WorkerId } from "../../shared/domain.ts";
import type { DriverEvent } from "../../shared/driver.ts";
import type { HubArgs } from "../../shared/hub.ts";
import { LedgerRequestError, type LedgerErrorCode } from "../../shared/ledger.ts";
import {
  HUB_SEARCH_AT_ENTRY_MAX_CHARS,
  HUB_SEARCH_DEFAULT_LIMIT,
  HUB_SEARCH_MAX_AROUND,
  HUB_SEARCH_MAX_KEYWORD_CHARS,
  HUB_SEARCH_MAX_KEYWORDS,
  HUB_SEARCH_MAX_LIMIT,
  HUB_SEARCH_MAX_OUTPUT_BYTES,
  HUB_SEARCH_SNIPPET_CHARS,
  WORKER_RETENTION_MS,
} from "../../shared/limits.ts";
import { type Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createResolveFolder } from "./files.ts";
import { createLedger, type SqliteLedger } from "./index.ts";
import { searchableAttachmentText } from "./search-chat.ts";
import { snippetOf } from "./search-snippet.ts";

let db: Db;
let root: string;
let now: number;
let ledger: SqliteLedger;
let lin: { pmId: PmId; conversationId: ConversationId; sessionId: SessionId };
let zhou: { pmId: PmId; conversationId: ConversationId; sessionId: SessionId };
let main: string;
let msgSeq = 0;

const T0 = Date.UTC(2026, 11, 10, 4, 0, 0);

beforeEach(() => {
  db = openTestDb();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-search-")));
  const dataHome = join(root, ".agent-hub");
  main = join(root, "work", "repo");
  mkdirSync(main, { recursive: true });
  main = realpathSync.native(main);
  now = T0;
  msgSeq = 0;
  ledger = createLedger(db, {
    now: () => now,
    pmHomeRoot: join(dataHome, "pm-home"),
    dataHome,
    worktreesDir: join(dataHome, "worktrees"),
    resolveFolder: createResolveFolder({ dataHome, userHome: root }),
    osSandboxed: () => true,
    readonlyKernelSandboxed: () => true,
  });
  const a = ledger.createPm({ name: "小林", persona: "" });
  const b = ledger.createPm({ name: "阿周", persona: "" });
  lin = { pmId: a.pm.id, conversationId: a.conversation.id, sessionId: a.sessionId };
  zhou = { pmId: b.pm.id, conversationId: b.conversation.id, sessionId: b.sessionId };
  ledger.hubCall(lin.sessionId, "project.create", { folder: main }, {});
});

afterEach(() => {
  ledger.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const advance = (ms = 1_000) => {
  now += ms;
  return now;
};

function expectLedgerError(fn: () => unknown, code: LedgerErrorCode, pattern?: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(LedgerRequestError);
  expect((caught as LedgerRequestError).code).toBe(code);
  if (pattern !== undefined) expect((caught as LedgerRequestError).message).toMatch(pattern);
}

function workerSessionOf(workerId: WorkerId): SessionId {
  return db.get<{ id: SessionId }>("SELECT id FROM agent_sessions WHERE worker_id = ?", workerId)!.id;
}

function emit(sessionId: SessionId, event: DriverEvent): void {
  ledger.applyDriverEvent(sessionId, event);
}

function postChatTurn(
  pm: { conversationId: ConversationId; sessionId: SessionId },
  userText: string,
  replyText?: string,
): { userId: MessageId; replyId?: MessageId } {
  const cid = `c-${++msgSeq}`;
  const posted = ledger.postUserMessage({ conversationId: pm.conversationId, clientId: cid, text: userText });
  emit(pm.sessionId, { type: "message.delivered", messageIds: [posted.messageId], at: advance() });
  emit(pm.sessionId, { type: "message.processing", messageIds: [posted.messageId], at: advance() });
  let replyId: MessageId | undefined;
  if (replyText !== undefined) {
    const uuid = `u-${msgSeq}`;
    emit(pm.sessionId, { type: "agent.text", uuid, text: replyText, at: advance() });
    replyId = db.get<{ id: MessageId }>("SELECT id FROM messages WHERE dedupe_key = ?", agentMessageDedupeKey(pm.sessionId, uuid))!.id;
  }
  emit(pm.sessionId, { type: "turn.ended", ok: true, interrupted: false, messageIds: [posted.messageId], durationMs: 100, at: advance() });
  return { userId: posted.messageId, ...(replyId !== undefined ? { replyId } : {}) };
}

function insertRenewedHandover(conversationId: ConversationId, text: string): MessageId {
  const t = advance();
  return db.get<{ id: MessageId }>(
    `INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
     VALUES (?, 'system', 'text', ?, ?, ?, ?, ?) RETURNING id`,
    conversationId,
    text,
    JSON.stringify({ event: "session.renewed", sessionId: lin.sessionId, fromSessionId: lin.sessionId }),
    `test:renewed:${++msgSeq}`,
    t,
    t,
  )!.id;
}

function startTask(title: string, task: string, caller = lin.sessionId): WorkerId {
  advance();
  return ledger.hubCall(caller, "worker.start", { title, task, noWorktree: true }, {}).data.worker.id;
}

const reportBlock = (summary: string, extra = "") =>
  `${extra}\n\n=== 汇报 ===\n状态: 做完了\n摘要: ${summary}\n=== 汇报结束 ===`;

function reportTurn(workerId: WorkerId, text: string, inputId?: number) {
  const first = db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key = ?", `pm:worker:${workerId}:task`)!.id;
  const hasReport = db.get<{ n: number }>(
    "SELECT count(*) AS n FROM messages WHERE worker_id = ? AND kind = 'worker' AND json_extract(meta, '$.event') = 'report'",
    workerId,
  )!.n;
  const id = inputId ?? (hasReport === 0 ? first : ledger.hubCall(lin.sessionId, "worker.send", { workerId, text: "接着做" }, {}).data.messageId);
  const sid = workerSessionOf(workerId);
  emit(sid, { type: "message.delivered", messageIds: [id], at: advance() });
  emit(sid, { type: "message.processing", messageIds: [id], at: advance() });
  emit(sid, { type: "agent.text", uuid: `rt-${workerId}-${id}`, text, at: advance() });
  emit(sid, { type: "turn.ended", ok: true, interrupted: false, messageIds: [id], durationMs: 100, at: advance() });
  return db.get<{ id: number }>("SELECT max(id) id FROM messages WHERE kind='worker' AND worker_id=?", workerId)!.id;
}

function callSearch(args: HubArgs<"search">, caller = lin.sessionId) {
  return ledger.hubCall(caller, "search", args, {});
}

describe("hub search: unified keyword search", () => {
  it("searches user messages, PM replies, session.renewed handovers, and Worker title/task/reports in one query", () => {
    const { userId, replyId } = postChatTurn(lin, "暗号 K7-QX：用户原话定下阈值 0.37", "收到，已确认 K7-QX 方案");
    const handoverId = insertRenewedHandover(lin.conversationId, "1. 当前目标：沿用 K7-QX 规范");
    const w = startTask("落地 K7-QX", "按 K7-QX 补测试");
    reportTurn(w, reportBlock("K7-QX 验证通过", "已按 K7-QX 完成改动"));

    const res = callSearch({ keywords: ["k7-qx"] });
    expect(res.data.mode).toBe("search");
    if (res.data.mode !== "search") throw new Error("unreachable");

    expect(res.data.total).toBe(6);
    expect(res.data.truncated).toBe(false);
    expect(res.data.hits).toHaveLength(6);
    expect(res.data.hits.map((h) => (h.kind === "message" ? `${h.where}#${h.messageId}` : `${h.where}#${h.workerId}`))).toEqual([
      `title#${w}`,
      `task#${w}`,
      `pm#${replyId}`,
      `handover#${handoverId}`,
      `user#${userId}`,
      `report#${w}`,
    ]);
    expect(res.text).toContain("搜到 6 处（直接 6，扩展 0）。“k7-qx”");
    expect(res.text).toContain(`#${userId}] 用户：`);
    expect(res.text).toContain(`#${replyId}] 你：`);
    expect(res.text).toContain(`#${handoverId}] 交接：`);
    expect(res.text).toContain(`Worker #${w}“落地 K7-QX”，进行中，汇报 #1：`);

    const userOnly = callSearch({ keywords: ["K7-QX"], scope: "user" });
    expect(userOnly.data.mode === "search" && userOnly.data.hits).toMatchObject([{ kind: "message", messageId: userId, where: "user" }]);

    const chatOnly = callSearch({ keywords: ["K7-QX"], scope: "chat" });
    expect(chatOnly.data.mode === "search" && chatOnly.data.hits.map((h) => h.where)).toEqual(["pm", "handover", "user"]);

    const workersOnly = callSearch({ keywords: ["K7-QX"], scope: "workers" });
    expect(workersOnly.data.mode === "search" && workersOnly.data.hits.map((h) => h.where)).toEqual(["title", "task", "report"]);
  });

  it("supports multi-keyword OR, case-insensitive ASCII, Chinese substrings, and literal LIKE wildcards", () => {
    const w1 = startTask("A", "修 Login 页面的 Timeout");
    const w2 = startTask("B", "修登录页面");
    postChatTurn(lin, "环境变量 %PATH% 和 foo_bar\\baz 必须原样保留");

    const both = callSearch({ keywords: ["LOGIN", "timeout"], scope: "workers" });
    expect(both.data.mode === "search" && both.data.hits.map((h) => (h.kind === "worker" ? h.workerId : -1))).toEqual([w1]);

    const sub = callSearch({ keywords: ["录页"], scope: "workers" });
    expect(sub.data.mode === "search" && sub.data.hits.map((h) => (h.kind === "worker" ? h.workerId : -1))).toEqual([w2]);

    // Wildcards %, _, \ must match literally rather than acting as SQL LIKE wildcards.
    postChatTurn(lin, "普通文本 xPATHx 和 fooXbarYbaz");
    const literal = callSearch({ keywords: ["%PATH%", "foo_bar\\baz"], scope: "user" });
    expect(literal.data.mode === "search" && literal.data.hits).toHaveLength(1);
    expect(literal.text).toContain("%PATH%");
  });

  it("excludes rewound user messages, cancelled messages, handover-writing turns, and non-text noise", () => {
    const kept = postChatTurn(lin, "保留信号 SIG-99", "保留回复 SIG-99");
    // Rewound user message
    const rewoundId = db.get<{ id: MessageId }>(
      `INSERT INTO messages (conversation_id, sender, kind, text, status, meta, dedupe_key, created_at, updated_at)
       VALUES (?, 'user', 'text', '已撤回信号 SIG-99', 'stopped', ?, ?, ?, ?) RETURNING id`,
      lin.conversationId,
      JSON.stringify({ rewound: true }),
      `test:rewound:${++msgSeq}`,
      advance(),
      now,
    )!.id;
    // Cancelled user message
    db.run(
      `INSERT INTO messages (conversation_id, sender, kind, text, status, dedupe_key, created_at, updated_at)
       VALUES (?, 'user', 'text', '已取消信号 SIG-99', 'cancelled', ?, ?, ?)`,
      lin.conversationId,
      `test:cancelled:${++msgSeq}`,
      advance(),
      now,
    );
    // Internal handover-writing agent turn (meta.handover = true)
    const handoverTurnId = db.get<{ id: MessageId }>(
      `INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (?, 'agent', 'text', '内部写交接草稿 SIG-99', ?, ?, ?, ?) RETURNING id`,
      lin.conversationId,
      JSON.stringify({ handover: true }),
      `test:handover-turn:${++msgSeq}`,
      advance(),
      now,
    )!.id;
    // Internal handover.requested system prompt
    db.run(
      `INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
       VALUES (?, 'system', 'text', '写交接请求 SIG-99', ?, ?, ?, ?)`,
      lin.conversationId,
      JSON.stringify({ event: "handover.requested", writing: true }),
      `test:handover-req:${++msgSeq}`,
      advance(),
      now,
    );

    const res = callSearch({ keywords: ["SIG-99"] });
    expect(res.data.mode === "search" && res.data.hits.map((h) => (h.kind === "message" ? h.messageId : -1))).toEqual([
      kept.replyId,
      kept.userId,
    ]);
    expect(res.text).not.toContain("已撤回信号");
    expect(res.text).not.toContain("已取消信号");
    expect(res.text).not.toContain("内部写交接草稿");

    expectLedgerError(() => callSearch({ at: rewoundId }), "not_found");
    expectLedgerError(() => callSearch({ at: handoverTurnId }), "not_found");
  });

  it("enforces snippet length, --limit bounds, keyword limits, and HUB_SEARCH_MAX_OUTPUT_BYTES", () => {
    const long = `${"前".repeat(100)}关键${"后".repeat(100)}`;
    startTask("长", long);
    const single = callSearch({ keywords: ["关键"], scope: "workers" });
    expect(single.data.mode === "search" && single.data.hits).toHaveLength(1);
    if (single.data.mode === "search") {
      const body = single.data.hits[0]!.snippet.replace(/…/g, "");
      expect([...body].length).toBe(HUB_SEARCH_SNIPPET_CHARS);
      expect(single.data.hits[0]!.snippet.startsWith("…") && single.data.hits[0]!.snippet.endsWith("…")).toBe(true);
    }
    expect(snippetOf(`关键${"后".repeat(200)}`, ["关键"])).toMatch(/^关键后+…$/);
    expect(snippetOf("短 文\n本", ["文"])).toBe("短 文 本");

    for (let i = 0; i < HUB_SEARCH_DEFAULT_LIMIT + 3; i++) startTask(`W${i}`, "批量 omega");
    const def = callSearch({ keywords: ["omega"], scope: "workers" });
    expect(def.data.mode === "search" && def.data.hits).toHaveLength(HUB_SEARCH_DEFAULT_LIMIT);
    expect(def.text).toContain(`搜到 ${HUB_SEARCH_DEFAULT_LIMIT + 3} 处`);
    expect(def.text).toContain("继续：hub search --cursor");
    expect(utf8Bytes(def.text)).toBeLessThanOrEqual(HUB_SEARCH_MAX_OUTPUT_BYTES);

    // Output byte cap with 100 verbose CJK worker titles + snippets (each line ~400+ bytes -> > 24 KB total)
    const longTitle = "标".repeat(75);
    const longTask = `${"甲".repeat(35)}OMEGA_BIG${"乙".repeat(45)}`;
    for (let i = 0; i < HUB_SEARCH_MAX_LIMIT; i++) startTask(`${longTitle}${i}`, longTask);
    const capped = callSearch({ keywords: ["OMEGA_BIG"], scope: "workers", limit: HUB_SEARCH_MAX_LIMIT });
    expect(utf8Bytes(capped.text)).toBeLessThanOrEqual(HUB_SEARCH_MAX_OUTPUT_BYTES);
    expect(capped.data.mode === "search" && capped.data.truncated).toBe(true);
    expect(capped.data.mode === "search" && capped.data.hits.length).toBeLessThan(HUB_SEARCH_MAX_LIMIT);
    expect(capped.text).toContain("输出已达上限");

    // Worst-case header with HUB_SEARCH_MAX_KEYWORDS max-length CJK keywords still stays within HUB_SEARCH_MAX_OUTPUT_BYTES.
    const maxKws = Array.from({ length: HUB_SEARCH_MAX_KEYWORDS }, (_, i) => `词${i}${"长".repeat(HUB_SEARCH_MAX_KEYWORD_CHARS - 2)}`);
    const longLine = maxKws.join(" ");
    for (let i = 0; i < HUB_SEARCH_MAX_LIMIT; i++) postChatTurn(lin, `${longLine} #${i}`);
    const maxKwRes = callSearch({ keywords: maxKws, scope: "user", limit: HUB_SEARCH_MAX_LIMIT });
    expect(utf8Bytes(maxKwRes.text)).toBeLessThanOrEqual(HUB_SEARCH_MAX_OUTPUT_BYTES);
    expect(maxKwRes.data.mode === "search" && maxKwRes.data.hits.length).toBeGreaterThan(0);

    for (const bad of [0, -1, 1.5, HUB_SEARCH_MAX_LIMIT + 1]) {
      expectLedgerError(() => callSearch({ keywords: ["omega"], limit: bad }), "invalid", /--limit/);
    }
    expectLedgerError(() => callSearch({ keywords: [] }), "invalid", /关键词/);
    expectLedgerError(() => callSearch({ keywords: ["   "] }), "invalid", /关键词/);
    expectLedgerError(
      () => callSearch({ keywords: Array.from({ length: HUB_SEARCH_MAX_KEYWORDS + 1 }, (_, i) => `k${i}`) }),
      "invalid",
      new RegExp(`上限 ${HUB_SEARCH_MAX_KEYWORDS} 个`),
    );
    expectLedgerError(
      () => callSearch({ keywords: ["x".repeat(HUB_SEARCH_MAX_KEYWORD_CHARS + 1)] }),
      "invalid",
      new RegExp(`上限 ${HUB_SEARCH_MAX_KEYWORD_CHARS} 字`),
    );
  });
});

describe("hub search --at <messageId> [--around N]", () => {
  it("fetches target full text and chronological surrounding context while skipping rewound and handover turns", () => {
    const t1 = postChatTurn(lin, "第一条用户消息", "第一条回复");
    // Insert a rewound message in the middle that must be skipped by --around.
    db.run(
      `INSERT INTO messages (conversation_id, sender, kind, text, status, meta, dedupe_key, created_at, updated_at)
       VALUES (?, 'user', 'text', '中间撤回消息', 'stopped', ?, ?, ?, ?)`,
      lin.conversationId,
      JSON.stringify({ rewound: true }),
      `test:rewound-mid:${++msgSeq}`,
      advance(),
      now,
    );
    const longUser = `长原话开头_${"规".repeat(700)}_长原话末尾`;
    const t2 = postChatTurn(lin, longUser, "第二条回复");
    const t3 = postChatTurn(lin, "第三条用户消息", "第三条回复");

    const single = callSearch({ at: t2.userId, around: 0 });
    expect(single.data.mode).toBe("at");
    if (single.data.mode !== "at") throw new Error("unreachable");
    expect(single.data.entries).toHaveLength(1);
    expect(single.data.entries[0]).toMatchObject({ messageId: t2.userId, where: "user", target: true });
    expect(single.text).toContain("_长原话末尾");

    const ctx = callSearch({ at: t2.userId, around: 2 });
    expect(ctx.data.mode).toBe("at");
    if (ctx.data.mode !== "at") throw new Error("unreachable");
    expect(ctx.data.entries.map((e) => e.messageId)).toEqual([t1.userId, t1.replyId, t2.userId, t2.replyId, t3.userId]);
    expect(ctx.text).not.toContain("中间撤回消息");
    expect(ctx.text).toContain(`#${t2.userId}] 用户（目标）：`);

    for (const bad of [-1, 1.5, HUB_SEARCH_MAX_AROUND + 1]) {
      expectLedgerError(() => callSearch({ at: t2.userId, around: bad }), "invalid", /--around/);
    }
    expectLedgerError(() => callSearch({ at: t2.userId, keywords: ["x"] } as unknown as HubArgs<"search">), "invalid");
    expectLedgerError(() => callSearch({ keywords: ["x"], around: 2 } as unknown as HubArgs<"search">), "invalid");
  });

  it("enforces HUB_SEARCH_MAX_OUTPUT_BYTES on --at while preserving the target message", () => {
    const huge = "字".repeat(4_000);
    postChatTurn(lin, `前前_${huge}`, `前答_${huge}`);
    const mid = postChatTurn(lin, "核心目标_MUST_KEEP", `后答_${huge}`);
    postChatTurn(lin, `后后_${huge}`, `尾答_${huge}`);

    const res = callSearch({ at: mid.userId, around: 3 });
    expect(utf8Bytes(res.text)).toBeLessThanOrEqual(HUB_SEARCH_MAX_OUTPUT_BYTES);
    expect(res.text).toContain("核心目标_MUST_KEEP");
    expect(res.data.mode === "at" && res.data.truncated).toBe(true);
  });
});

describe("hub search: permissions and PM scope isolation", () => {
  it("forbids task Workers (normal and readonly) from calling hub search, isolates PMs, and allows owning side_chat", () => {
    const linMsg = postChatTurn(lin, "小林机密 SECRET_LIN", "小林确认");
    const zhouMsg = postChatTurn(zhou, "阿周机密 SECRET_ZHOU", "阿周确认");
    const w = startTask("普通活", "任务说明 SECRET_LIN");
    const roW = ledger.hubCall(lin.sessionId, "worker.start", { title: "只读活", task: "只读任务", readonly: true, noWorktree: true }, {}).data.worker.id;

    // Task Workers (normal & readonly) get forbidden on both keyword search and --at.
    expectLedgerError(() => callSearch({ keywords: ["SECRET_LIN"] }, workerSessionOf(w)), "forbidden");
    expectLedgerError(() => callSearch({ at: linMsg.userId }, workerSessionOf(w)), "forbidden");
    expectLedgerError(() => callSearch({ keywords: ["SECRET_LIN"] }, workerSessionOf(roW)), "forbidden");

    // Cross-PM isolation on both keyword search and --at.
    const zhouSearchLin = callSearch({ keywords: ["SECRET_LIN"] }, zhou.sessionId);
    expect(zhouSearchLin.data.mode === "search" && zhouSearchLin.data.hits).toEqual([]);
    expectLedgerError(() => callSearch({ at: linMsg.userId }, zhou.sessionId), "not_found");

    const linSearchZhou = callSearch({ keywords: ["SECRET_ZHOU"] }, lin.sessionId);
    expect(linSearchZhou.data.mode === "search" && linSearchZhou.data.hits).toEqual([]);
    expectLedgerError(() => callSearch({ at: zhouMsg.userId }, lin.sessionId), "not_found");

    // Side chat reads its owning PM's conversation and Workers, never another PM's.
    const side = ledger.startSideChat({ pmId: lin.pmId, clientId: "sc-1", initialText: "讨论一下" });
    const sideSessionId = workerSessionOf(side.workerId);
    const sideHit = callSearch({ keywords: ["SECRET_LIN"] }, sideSessionId);
    expect(sideHit.data.mode === "search" && sideHit.data.hits.length).toBeGreaterThanOrEqual(2);
    const sideAt = callSearch({ at: linMsg.userId, around: 0 }, sideSessionId);
    expect(sideAt.text).toContain("小林机密 SECRET_LIN");
    expectLedgerError(() => callSearch({ at: zhouMsg.userId }, sideSessionId), "not_found");
  });
});

it.each([-1, 0, 1])("keeps side chat input and card evidence at the fork with clock delta %i", (delta) => {
  const earlier = ledger.hubCall(lin.sessionId, "ask", { text: "另一张卡", options: ["同意", "拒绝"] }).data;
  ledger.resolveRouterItem(earlier.item!.id, { clientId: "earlier", choice: "拒绝" });
  const ask = ledger.hubCall(lin.sessionId, "ask", { text: "分叉前的问题", options: ["接受", "拒绝"] }).data;
  const text = `允许${"甲".repeat(500)}，但必须等验收`;
  const { messageId } = ledger.postUserMessage({ conversationId: lin.conversationId, clientId: "active", text });
  emit(lin.sessionId, { type: "message.delivered", messageIds: [messageId], at: advance() });
  emit(lin.sessionId, { type: "message.processing", messageIds: [messageId], at: advance() });
  const side = ledger.startSideChat({ pmId: lin.pmId, clientId: "at-turn" });
  const id = workerSessionOf(side.workerId);
  advance(delta);
  ledger.resolveRouterItem(ask.item!.id, { clientId: "later", choice: "接受", note: "仅周五" });
  const opening = ledger.sessionPreamble(id)!;
  expect(opening).toContain("分叉前的问题");
  expect(opening).toContain("已选「拒绝」");
  expect(opening).toContain("分叉时状态未知");
  expect(opening).not.toContain("已选「接受」");
  expect(opening).not.toContain("有补充说明");
  expect(opening).not.toContain("仅周五");
  expect(opening).toContain(`输入已省略，消息 #${messageId}`);
  expect(opening).toContain(text);
  expect(opening.split("允许甲")).toHaveLength(2);
  expect(callSearch({ at: ask.messageId, around: 0 }, id).text).toContain(`hub ask show ${ask.item!.id}`);
  expect(ledger.hubCall(id, "ask.show", { itemId: ask.item!.id }).text).toContain("仅周五");
  expectLedgerError(() => callSearch({ at: ask.messageId }, zhou.sessionId), "not_found");
  expectLedgerError(() => ledger.hubCall(zhou.sessionId, "ask.show", { itemId: ask.item!.id }), "not_found");
});

it("ranks a late resolution once and keeps the delivered notice after retention", () => {
  const card = ledger.hubCall(lin.sessionId, "ask", { text: "字号", options: ["推荐值", "实际值"], recommended: "推荐值" }).data;
  const middle = postChatTurn(lin, "对照");
  const at = advance();
  const input = { clientId: "reply", choice: "实际值", note: "对照 补充内容" };
  const notice = ledger.resolveRouterItem(card.item!.id, input).messageId!;
  expect(ledger.resolveRouterItem(card.item!.id, input).messageId).toBe(notice);
  emit(lin.sessionId, { type: "message.delivered", messageIds: [notice], at: advance() });
  const search = () => callSearch({ keywords: ["对照"] }).data;
  const result = search();
  expect(result.mode === "search" && result.hits).toMatchObject([
    { messageId: middle.userId }, { messageId: card.messageId, createdAt: at, answer: true },
  ]);
  expect(callSearch({ keywords: ["推荐值"] }).text).toContain("未选");
  expect(callSearch({ keywords: ["实际值"], scope: "user" }).text).toContain("决定人未确认");
  expect(callSearch({ keywords: ["实际值"], scope: "user" }).data).toMatchObject({ total: 0, counts: [0] });
  expect(callSearch({ keywords: ["推荐值"], scope: "user" }).text).not.toContain("决定人未确认");
  expect(callSearch({ keywords: ["无关问题"], scope: "user" }).text).not.toContain("决定人未确认");
  expect(callSearch({ at: card.messageId, around: 0 }).text).toContain("补充内容");
  db.run("DELETE FROM router_items WHERE id = ?", card.item!.id);
  expect(search()).toEqual(result);
  expect(callSearch({ at: notice, around: 0 }).text).toContain(`原消息 #${card.messageId}`);
  for (const id of [card.messageId, middle.userId, notice]) {
    expect(callSearch({ at: id }).text.match(/补充内容/g)).toHaveLength(1);
  }
  db.run("UPDATE messages SET status = 'cancelled' WHERE id = ?", notice);
  expect(callSearch({ at: card.messageId }).text).toContain("补充说明原文当前不可查");
  expect(callSearch({ keywords: ["补充内容"] }).text).toContain("没有搜到");
  expectLedgerError(() => callSearch({ at: notice }), "not_found");
});

it("checks older cards beyond a full page of newer matches before truncating", () => {
  const card = ledger.hubCall(lin.sessionId, "ask", { text: "Early" }).data;
  for (let i = 0; i <= HUB_SEARCH_MAX_LIMIT; i++) insertRenewedHandover(lin.conversationId, "Évidence".padEnd(120, "."));
  ledger.resolveRouterItem(card.item!.id, { clientId: "late", note: "évidence late" });
  const result = callSearch({ keywords: ["évidence"], scope: "chat", limit: 2 });
  expect(result.data).toMatchObject({ truncated: true, hits: [{ messageId: card.messageId }, { where: "handover" }] });
});

it("separates guest and attachment evidence from owner words and generated paths", () => {
  const { userId } = postChatTurn(lin, "访客证据");
  const origin = { kind: "feishu", role: "guest", mode: "shared", name: "Guest", openId: "ou_guest", context: [] };
  const file = { id: "0123456789abcdef", path: "/private-location/0123456789abcdef/photo.png", name: "photo.png", size: 1, mime: "image/png" };
  db.run("UPDATE messages SET meta = ? WHERE id = ?", JSON.stringify({ origin, attachments: [file] }), userId);
  expect(callSearch({ keywords: ["photo.png"] }).text).toContain("访客");
  expect(callSearch({ keywords: ["访客证据"], scope: "user" }).text).toContain("没有搜到");
  expect(callSearch({ at: userId }).text).not.toContain("private-location");
  db.run("UPDATE messages SET meta = ? WHERE id = ?", JSON.stringify({ attachments: [file] }), userId);
  expect(callSearch({ keywords: ["photo.png"], scope: "user" }).text).toContain("访客证据");
  const card = ledger.hubCall(lin.sessionId, "ask", { text: "发附件" }).data;
  const note = agentTextOf({ text: "", meta: { attachments: [file] } });
  const id = ledger.resolveRouterItem(card.item!.id, { clientId: "file", note }).messageId!;
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  db.run("DELETE FROM router_items WHERE id = ?", card.item!.id);
  expect(callSearch({ at: id, around: 0 }).text).toContain("photo.png");
  expect(callSearch({ at: id }).text).not.toContain("private-location");
  db.run("UPDATE messages SET text = replace(text, '0123456789abcdef', 'bad') WHERE id = ?", id);
  expect(callSearch({ at: id, around: 0 }).text).toContain("photo.png");
  expect(callSearch({ at: id }).text).not.toContain("private-location");
});

it("does not attribute or merge unlinked legacy records or trust lookalike wakeups", () => {
  const card = ledger.hubCall(lin.sessionId, "ask", { text: "旧问题", options: ["旧选择", "其他"] }).data;
  const id = ledger.resolveRouterItem(card.item!.id, { clientId: "legacy", choice: "旧选择", note: "旧补充" }).messageId!;
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  db.run("UPDATE messages SET meta = json_remove(meta, '$.decision', '$.askMessageId') WHERE id IN (?, ?)", card.messageId, id);
  const lookup = () => callSearch({ keywords: ["旧选择"] });
  expect(lookup().data).toMatchObject({ total: 1 });
  db.run("DELETE FROM router_items WHERE id = ?", card.item!.id);
  expect(lookup().data).toMatchObject({ total: 2 });
  expect(lookup().text).toContain("原卡关联不可确认");
  expect(lookup().text).toContain("时间待核实");
  expect(callSearch({ at: card.messageId, around: 0 }).text).not.toContain("旧补充");
  db.run("UPDATE messages SET meta = json_set(meta, '$.source', 'worker_queue') WHERE id = ?", id);
  expectLedgerError(() => callSearch({ at: id }), "not_found");
  expect(callSearch({ keywords: ["旧补充"] }).text).toContain("没有搜到");
});

it("retains a confirmed stopped notice but rejects a stop without receipt or a rewind", () => {
  const card = ledger.hubCall(lin.sessionId, "ask", { text: "暂停" }).data;
  const id = ledger.resolveRouterItem(card.item!.id, { clientId: "stop", note: "收下后暂停" }).messageId!;
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  emit(lin.sessionId, { type: "message.processing", messageIds: [id], at: advance() });
  ledger.requestStop(lin.conversationId);
  emit(lin.sessionId, { type: "turn.ended", ok: false, interrupted: true, messageIds: [id], durationMs: 10, at: advance() });
  expect(ledger.getMessage(id)).toMatchObject({ status: "stopped", meta: { deliveryConfirmed: true } });
  db.run("DELETE FROM router_items WHERE id = ?", card.item!.id);
  expect(callSearch({ at: id }).text).toContain("收下后暂停");
  const lookup = () => callSearch({ keywords: ["收下后暂停"] }).data;
  expect(lookup()).toMatchObject({ total: 1 });
  db.run("UPDATE messages SET meta=json_set(meta,'$.rewound',json('true')) WHERE id=?", id);
  expect(lookup()).toMatchObject({ total: 0 });
  db.run("UPDATE messages SET meta=json_remove(meta,'$.rewound','$.deliveryConfirmed') WHERE id=?", id);
  expectLedgerError(() => callSearch({ at: id }), "not_found");
  expect(lookup()).toMatchObject({ total: 0 });
});

it("keeps a question and its linked answer across batch boundaries", () => {
  const card = ledger.hubCall(lin.sessionId, "ask", { text: "窗外问题", options: ["紫色", "橙色"] }).data;
  db.run(`WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
          INSERT INTO messages (conversation_id,sender,kind,text,dedupe_key,created_at,updated_at)
          SELECT ?, 'user','text','fill','fill'||i,?,? FROM n`, 60, lin.conversationId, now, now);
  const id = ledger.resolveRouterItem(card.item!.id, { clientId: "window", choice: "紫色", note: "窗内答复" }).messageId!;
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  const find = (word: string) => callSearch({ keywords: [word], scope: "chat" });
  expect(find("窗外问题").data).toMatchObject({ total: 1 });
  expect(find("已选").data).toMatchObject({ hits: [{ messageId: card.messageId }] });
  expect(find("未选").data).toMatchObject({ total: 1 });
  insertRenewedHandover(lin.conversationId, "boundary");
  for (const retained of [true, false]) {
    if (!retained) db.run("DELETE FROM router_items WHERE id = ?", card.item!.id);
    expect(callSearch({ at: id, around: 0 }).text).toContain(`原消息 #${card.messageId}`);
    expect(find("窗内答复").text).toContain(`#a${card.messageId}`);
    expect(find("窗内答复").data).toMatchObject({ total: 1 });
    expect(find("窗外问题").data).toMatchObject({ total: 1 });
    expect(find("未选").data).toMatchObject({ total: 1 });
    for (const term of ["已选", "已选「紫色」"]) {
      expect(find(term).data).toMatchObject({ hits: [{ messageId: card.messageId, answer: true, where: "pm" }] });
    }
    if (retained) {
      db.run("UPDATE router_items SET resolution_json=json_set(resolution_json,'$.note','核定备注') WHERE id=?", card.item!.id);
      expect(callSearch({ at: id, around: 0 }).text).toContain("核定备注");
      expect(find("核定备注").data).toMatchObject({ hits: [{ messageId: card.messageId }] });
    }
  }
  expect(callSearch({ keywords: ["已选"], scope: "user" }).data).toMatchObject({ total: 0 });
  db.run("UPDATE messages SET status = 'cancelled' WHERE id = ?", id);
  expect(find("已选").data).toMatchObject({ total: 1 });
});

it.each(["", "真实备注\n补充说明：保留原文"])("does not read the legacy question as a note (%s)", note => {
  const text = "历史问题\n补充说明：提问标志";
  const card = ledger.hubCall(lin.sessionId, "ask", { text, options: ["允许", "其他"] }).data;
  db.run("UPDATE router_items SET question = ? WHERE id = ?", text, card.item!.id);
  const id = ledger.resolveRouterItem(card.item!.id, { clientId: "old", choice: "允许", note }).messageId!;
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  for (const retained of [true, false]) {
    if (!retained) db.run("DELETE FROM router_items WHERE id = ?", card.item!.id);
    for (const at of [card.messageId, id]) {
      const reply = callSearch({ at, around: 0 }).text.split("已选「允许」").at(-1)!;
      expect(reply).not.toContain("提问标志");
      if (note) expect(reply).toContain(note);
    }
    expect(callSearch({ keywords: ["提问标志"] }).text).not.toContain("拍板记录");
  }
});

it("puts verified lookup keys before long answers, and removes dead keys after cleanup", () => {
  const card = ledger.hubCall(lin.sessionId, "ask", { text: "Long" }).data;
  const notice = ledger.resolveRouterItem(card.item!.id, { clientId: "lookup", note: "短备注" }).messageId!;
  emit(lin.sessionId, { type: "message.delivered", messageIds: [notice], at: advance() });
  const note = "长".repeat(HUB_SEARCH_AT_ENTRY_MAX_CHARS) + "尾部";
  db.run("UPDATE router_items SET resolution_json=json_set(resolution_json, '$.note', ?) WHERE id=?", note, card.item!.id);
  const lookup = (at: number) => callSearch({ at, around: 0 }).text;
  const key = `hub ask show ${card.item!.id}`;
  for (const at of [card.messageId, notice]) {
    expect(lookup(at)).toContain(key);
    expect(lookup(at)).toContain("已按输出上限截断");
    expect(lookup(at)).not.toContain("尾部");
  }
  expect(ledger.hubCall(lin.sessionId, "ask.show", { itemId: card.item!.id }).text).toContain("尾部");
  db.run("DELETE FROM router_items WHERE id=?", card.item!.id);
  for (const at of [card.messageId, notice]) expect(lookup(at)).not.toContain(key);
});

it("narrows literal candidates without losing Unicode case mappings", () => {
  postChatTurn(lin, "Key İtem Σ É");
  for (const word of ["key", "İtem", "σ", "é"]) {
    expect(callSearch({ keywords: [word], scope: "user" }).data).toMatchObject({ total: 1 });
  }
});

it("keeps ambiguous delivered text intact without exposing the unverified stored note", () => {
  const card = ledger.hubCall(lin.sessionId, "ask", { text: "旧卡" }).data;
  const note = "可见的第一段\n补充说明：第二段";
  const id = ledger.resolveRouterItem(card.item!.id, { clientId: "legacy-body", note }).messageId!;
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  db.run("DELETE FROM router_items WHERE id = ?", card.item!.id);
  db.run("UPDATE messages SET meta=json_set(meta,'$.answerNote','不可核实的旧字段') WHERE id=?", card.messageId);
  for (const at of [card.messageId, id]) {
    const text = callSearch({ at, around: 0 }).text;
    expect(text).toContain("通知原文（未拆分）");
    expect(text).toContain(note);
    expect(text).not.toContain("不可核实的旧字段");
  }
  expect(callSearch({ keywords: ["第二段"] }).data).toMatchObject({ total: 1 });
  expect(callSearch({ keywords: ["不可核实的旧字段"] }).data).toMatchObject({ total: 0 });
});

function directInput(workerId: WorkerId, text: string) {
  const { workerConversationId: conversationId } = ledger.hubCall(lin.sessionId, "worker.show", { workerId }, {}).data.worker;
  return ledger.postUserMessage({ conversationId, clientId: `direct-${++msgSeq}`, text }).messageId;
}

function workerHits(word: string, caller = lin.sessionId) {
  const { data } = callSearch({ keywords: [word], scope: "workers" }, caller);
  if (data.mode !== "search") throw new Error("expected hit list");
  return data.hits;
}

it("keeps task history separate from side chats and generated launch text", () => {
  const workerId = startTask("任务标题", "真实任务");
  ledger.startSideChat({ pmId: lin.pmId, clientId: "private", initialText: "侧聊暗号" });
  db.run("UPDATE messages SET text='内部开工提示' WHERE dedupe_key=?", `pm:worker:${workerId}:task`);
  expect(workerHits("真实任务")).toMatchObject([{ workerId, where: "task" }]);
  expect(workerHits("内部开工提示")).toEqual([]);
  expect(workerHits("侧聊暗号")).toEqual([]);
});

it("locates a delivered excerpt by report round without exposing surrounding private text", () => {
  const workerId = startTask("调查", "任务");
  reportTurn(workerId, reportBlock("上一轮"));
  const input = ledger.hubCall(lin.sessionId, "worker.send", { workerId, text: "第二次" }, {}).data.messageId;
  directInput(workerId, "直聊证据" + "很长".repeat(900) + "截断机密");
  const id = reportTurn(workerId, reportBlock("第二轮"), input);
  expect(workerHits("直聊证据")).toEqual([]);
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  const show = ledger.hubCall(lin.sessionId, "worker.show", { workerId, report: 2 }, {});
  expect(show.text).toContain("直聊证据");
  expect(show.text).not.toContain("截断机密");
  expect(workerHits("直聊证据")).toMatchObject([{ workerId, report: 2, where: "direct", messageId: id }]);
  expect(workerHits("直聊证据", zhou.sessionId)).toEqual([]);
  expect(workerHits("截断机密")).toEqual([]);
  expect(workerHits("第二轮")[0]?.snippet).not.toContain("直聊证据");
  db.run("UPDATE messages SET status='stopped' WHERE id=?", id);
  expect(workerHits("直聊证据")).toHaveLength(1);
  db.run("UPDATE messages SET meta=json_remove(meta,'$.deliveryConfirmed') WHERE id=?", id);
  expect(workerHits("直聊证据")).toEqual([]);
  db.run("UPDATE messages SET status='replied',meta=json_remove(meta,'$.directChatSummary') WHERE id=?", id);
  expect(workerHits("直聊证据")).toEqual([]);
  expect(workerHits("第二轮")).toMatchObject([{ report: 2 }]);
});

it("matches only the saved excerpt of a replayable PM send receipt", () => {
  const workerId = startTask("派活", "任务");
  reportTurn(workerId, reportBlock("交付"));
  directInput(workerId, `仅转述“${ATTACHMENTS_HEADING}”`);
  directInput(workerId, "追发暗号");
  const args = { workerId, text: "内部追发", requestId: "retry" };
  const sent = ledger.hubCall(lin.sessionId, "worker.send", args, {});
  expect(ledger.hubCall(lin.sessionId, "worker.send", args, {}).text).toContain("追发暗号");
  expect(workerHits("追发暗号")).toMatchObject([{ workerId, where: "direct", messageId: sent.data.messageId }]);
  expect(workerHits("内部追发")).toEqual([]);
  expect(workerHits("追发暗号", zhou.sessionId)).toEqual([]);
  const side = ledger.startSideChat({ pmId: lin.pmId, clientId: "receipt" });
  expect(workerHits("追发暗号", workerSessionOf(side.workerId))).toEqual([]);
  db.run("UPDATE messages SET status='cancelled' WHERE id=?", sent.data.messageId);
  expect(workerHits("追发暗号")).toEqual([]);
  db.run("UPDATE messages SET status='queued' WHERE id=?", sent.data.messageId);
  expect(workerHits("追发暗号")).toHaveLength(1);
  db.run("DELETE FROM task_group_requests WHERE request_id='retry'");
  expect(workerHits("追发暗号")).toEqual([]);
});

it("keeps original round numbers when an earlier report is hidden", () => {
  const workerId = startTask("处理", "任务");
  const id = reportTurn(workerId, reportBlock("旧记录"));
  reportTurn(workerId, "【任务图 #8 等你处理】自然文本\n\n正文");
  db.run(`UPDATE messages SET meta=json_remove(meta,'$.resultTurn','$.turnMessageId','$.answeredPmInput'),
    dedupe_key=substr(dedupe_key,1,instr(dedupe_key,':turn:')-1) WHERE id=?`, id);
  expect(ledger.hubCall(lin.sessionId, "worker.show", { workerId, report: 1 }, {}).text).toContain("旧记录");
  expect(workerHits("旧记录")).toHaveLength(1);
  db.run("UPDATE messages SET status='cancelled' WHERE id=?", id);
  expect(workerHits("旧记录")).toEqual([]);
  expect(workerHits("自然文本")).toMatchObject([{ report: 2, where: "report" }]);
});

it("searches only attachment names inside a dispatched task and suppresses damaged wrappers", () => {
  const file = { id: "0123456789abcdef", path: "/secret-dir/0123456789abcdef/图纸.png", name: "图纸.png", size: 2, mime: "image/png" };
  const task = agentTextOf({ text: "检查 /user/path", meta: { attachments: [file] } });
  const workerId = startTask("派工附件", task);
  expect(workerHits("图纸")).toMatchObject([{ where: "task", snippet: "检查 /user/path 图纸.png" }]);
  expect(workerHits("secret-dir")).toEqual([]);
  db.run("UPDATE workers SET task=? WHERE id=?", task.replace(file.id, "broken"), workerId);
  expect(workerHits("secret-dir")).toEqual([]);
  expect(workerHits("图纸")).toMatchObject([{ snippet: "检查 /user/path 图纸.png" }]);
});

it("drops expired send receipts but retains the independently delivered report after cleanup", () => {
  const workerId = startTask("历史", "派工证据");
  directInput(workerId, "汇报节选");
  const id = reportTurn(workerId, reportBlock("结论"));
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  directInput(workerId, "短期节选");
  ledger.hubCall(lin.sessionId, "worker.send", { workerId, text: "继续", requestId: "persist" }, {});
  expect(workerHits("短期节选")).toHaveLength(1);
  ledger.hubCall(lin.sessionId, "worker.end", { workerId }, {});
  db.run("UPDATE agent_sessions SET status='ended',pid=NULL WHERE worker_id=?", workerId);
  db.run("UPDATE actions SET status='done' WHERE status IN ('pending','running')");
  expect(ledger.purgeExpiredWorkerConversations(advance(WORKER_RETENTION_MS)).purged).toEqual([workerId]);
  expect(workerHits("短期节选")).toEqual([]);
  expect(workerHits("汇报节选")).toMatchObject([{ report: 1, messageId: id }]);
  expect(ledger.hubCall(lin.sessionId, "worker.show", { workerId, report: 1 }).text).toContain("汇报节选");
  expect(workerHits("派工证据")).toHaveLength(1);
});

it.each([
  "sender='agent'", "dedupe_key='imitation'", "status='cancelled'", "meta=json_set(meta,'$.rewound',json('true'))",
  "meta=json_set(meta,'$.resultTurn',999)", "meta=json_set(meta,'$.turnMessageId',999)", "meta=json_remove(meta,'$.resultTurn')",
  "meta=json_set(meta,'$.workerConversationId',0)", "meta=json_set(meta,'$.workerId',0)",
  "session_id=(SELECT max(id) FROM agent_sessions WHERE role='worker')",
  "conversation_id=(SELECT max(id) FROM conversations WHERE kind='pm')",
])("rejects a withdrawn or misattributed report with %s", (change) => {
  const workerId = startTask("核对", "任务");
  directInput(workerId, "节选信号");
  const id = reportTurn(workerId, reportBlock("正文信号"));
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  expect(workerHits("节选信号")).toHaveLength(1);
  expect(workerHits("正文信号")).toHaveLength(1);
  db.run(`UPDATE messages SET ${change} WHERE id=?`, id);
  expect(workerHits("信号")).toEqual([]);
  expectLedgerError(() => ledger.hubCall(lin.sessionId, "worker.show", { workerId, report: 1 }, {}), "invalid", /来源/);
});

it("does not recover an unsaved excerpt from raw messages or the command log", () => {
  const workerId = startTask("派工", "任务");
  reportTurn(workerId, reportBlock("初稿"));
  directInput(workerId, "临时节选");
  const result = ledger.hubCall(lin.sessionId, "worker.send", { workerId, text: "继续" }, {});
  expect(result.text).toContain("临时节选");
  expect(workerHits("临时节选")).toEqual([]);
});

it("keeps later findings and direct messages after a quoted attachment heading", () => {
  const quote = `这次仅转述“${ATTACHMENTS_HEADING}”`;
  const workerId = startTask("复核", "检查");
  directInput(workerId, quote);
  directInput(workerId, "第二条改为绿色");
  const id = reportTurn(workerId, reportBlock("完成", `${quote}\n最终决定改为绿色`));
  expect(workerHits("第二条改为绿色")).toEqual([]);
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  expect(workerHits("第二条改为绿色")).toMatchObject([{ where: "direct", snippet: expect.stringContaining(quote) }]);
  expect(workerHits("最终决定")).toMatchObject([{ where: "report", snippet: expect.stringContaining(`${ATTACHMENTS_HEADING}” 最终决定改为绿色`) }]);
});

it("keeps quotes around real attachment lists in tasks, reports, answers and retained notices", () => {
  const file = { id: "0123456789abcdef", path: "/hidden-dir/0123456789abcdef/附件.png", name: "附件.png", size: 2, mime: "image/png" };
  const text = `只引用“${ATTACHMENTS_HEADING}”\n保留结论`;
  const note = agentTextOf({ text, meta: { attachments: [file] } });
  const workerId = startTask("附件", note);
  reportTurn(workerId, reportBlock("完成", note + "\n\n另一个结论"));
  expect(workerHits("保留结论")).toHaveLength(2);
  expect(workerHits("附件.png")).toHaveLength(2);
  expect(workerHits("另一个结论")).toHaveLength(1);
  db.run("UPDATE messages SET text=replace(text,?,'broken') WHERE worker_id=? AND kind='worker'", file.id, workerId);
  expect(workerHits("附件.png")).toMatchObject([{ where: "task" }, { where: "report" }]);
  expect(workerHits("hidden-dir")).toEqual([]);
  expect(workerHits("另一个结论")).toHaveLength(1);
  const card = ledger.hubCall(lin.sessionId, "ask", { text: "确认" }).data;
  const id = ledger.resolveRouterItem(card.item!.id, { clientId: "with-quote", note }).messageId!;
  emit(lin.sessionId, { type: "message.delivered", messageIds: [id], at: advance() });
  expect(callSearch({ keywords: ["保留结论"], scope: "chat" }).data).toMatchObject({ total: 1 });
  db.run("DELETE FROM router_items WHERE id=?", card.item!.id);
  const retained = callSearch({ at: id, around: 0 }).text;
  expect(retained).toContain(text);
  expect(retained).toContain(file.name);
  expect(retained).not.toContain("hidden-dir");
  expect(callSearch({ keywords: ["hidden-dir"] }).data).toMatchObject({ total: 0 });
});

const uploadList = ATTACHMENTS_HEADING + "\n- `/tmp/不可见/0123456789012345/图.png`";

it.each([
  "/help 查询帮助", "- /settings 打开设置", "- `docs/intro.md` 结论改为绿色",
  "- `/settings` 改为红色", "- `src\\web\\entry.ts` 入口", "/help", "https://example.org/docs",
  "- `/project/src/index.ts`", "- /project/src/第二项.ts", "- `C:\\项目\\src\\文件.ts` 跟随说明",
])("keeps prose after an upload list: %s", line => {
  expect(searchableAttachmentText(`${uploadList}\n${line}\n正文`)).toBe(`图.png\n${line}\n正文`);
});

it("redacts damaged entries without losing later files or list items", () => {
  const lines = [uploadList, "- `/tmp/不可见/bad/坏.png`", "- `docs/intro.md` 结论改为绿色",
    "- C:\\不可见\\0123456789012345\\漏引号.png", "- `C:\\不可见\\bad\\漏结尾.png",
    "- ``C:\\不可见\\0123456789012345\\新`图.png``", "/help 查询帮助"];
  expect(searchableAttachmentText(lines.join("\r\n"))).toBe([
    "图.png", "坏.png", "- `docs/intro.md` 结论改为绿色", "漏引号.png", "漏结尾.png", "新`图.png", "/help 查询帮助",
  ].join("\n"));
});

it("preserves adjacent project files and comments on both valid and damaged uploads", () => {
  const body = [uploadList + " 首张图", "- `/project/src/index.ts` 修改入口",
    "- `/tmp/不可见/unknown/图 2.png` 调整颜色", "- /project/wip/test.ts", "结论"].join("\n");
  reportTurn(startTask("检查", "需求"), reportBlock("完成", body));
  expect(workerHits("/project/src/index.ts")[0]?.snippet).toContain("图.png 首张图 - `/project/src/index.ts` 修改入口");
  expect(workerHits("调整颜色")[0]?.snippet).toContain("图 2.png 调整颜色 - /project/wip/test.ts 结论");
  expect(workerHits("不可见")).toEqual([]);
});

it("keeps the scope of a damaged first upload local to its root", () => {
  const damaged = uploadList.replace("0123456789012345", "invalid");
  const projectFile = "- `/项目/src/index.ts` 查看代码";
  expect(searchableAttachmentText(`${damaged} 说明\n${projectFile}`)).toBe(`图.png 说明\n${projectFile}`);
  const quote = `仅引用“${ATTACHMENTS_HEADING}”\n${projectFile}`;
  expect(searchableAttachmentText(quote)).toBe(quote);
});
