import { existsSync, readFileSync, realpathSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  MAX_OPEN_SIDE_CHATS_PER_PM,
  SIDE_CHAT_DEFAULT_TITLE,
  SIDE_CHAT_PREAMBLE_MAX_BYTES,
  SNAPSHOT_MONTH_MAX_BYTES,
  WORKER_PURGE_BATCH_ROWS,
  WORKER_RETENTION_MS,
  runningWorkerCount,
  type AgentSessionRow,
  type ConversationId,
  type LaunchContext,
  type PmId,
  type ProjectId,
  type SessionId,
  type WorkerRecord,
} from "../../../shared/index.ts";
import { systemPromptOf } from "../../test-helpers.ts";
import { openTestDb } from "../../store/test-helpers.ts";
import type { Db } from "../../store/index.ts";
import { completedWorkPage, recordWorkerEnded } from "../completed-work.ts";
import { createLedger, type SqliteLedger } from "../index.ts";
import { buildSideChatPreamble, collectPmContextSnapshot, runningTurnSummaryOf } from "../pm-context-snapshot.ts";
import { isSideChatWorkerRow, sideChatKindOfSession } from "./kind.ts";
import { registerSideChatRoutes } from "../../ui-server/routes-side-chats.ts";
import { createUiCtx } from "../../ui-server/context.ts";

let root: string;
let db: Db;
let ledger: SqliteLedger;
let clock = 100_000;

beforeEach(() => {
  clock = 100_000;
  root = mkdtempSync(join(tmpdir(), "agent-hub-side-chat-"));
  db = openTestDb();
  ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), dataHome: root, osSandboxed: () => true, readonlyKernelSandboxed: () => true, now: () => clock });
});

afterEach(() => {
  ledger.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

interface PmFixture {
  pmId: PmId;
  projectId: ProjectId;
  pmConvId: ConversationId;
  pmSessionId: SessionId;
}

function createPmWithProject(name = "Lin"): PmFixture {
  const { pm, conversation, sessionId } = ledger.createPm({
    name,
    persona: "Prefer concise plans and explicit trade-offs.",
  });
  const projectId = Number(
    db.run(
      "INSERT INTO projects (name, pm_id, conversation_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      `proj-${name}`,
      pm.id,
      conversation.id,
      clock,
      clock,
    ).lastInsertRowid,
  );
  db.run(
    "INSERT INTO project_folders (project_id, path, is_main, added_at) VALUES (?, ?, 1, ?)",
    projectId,
    join(root, "repo"),
    clock,
  );
  return { pmId: pm.id, projectId, pmConvId: conversation.id, pmSessionId: sessionId };
}

describe("side chat daemon unchanged regression rules", () => {
  it("applies migration 0063 idempotently and enforces unique clientId constraints", () => {
    const sql = readFileSync(resolve(import.meta.dirname, "../../../../migrations/0063_worker_side_chats.sql"), "utf8");
    expect(() => db.exec(sql)).not.toThrow();

    const tables = db
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('worker_side_chats', 'worker_side_chat_returns') ORDER BY name",
      )
      .map((r) => r.name);
    expect(tables).toEqual(["worker_side_chat_returns", "worker_side_chats"]);
  });

  it("keeps main PM system prompt unchanged (0-byte cache preservation baseline) and preserves task Worker completed outcome", () => {
    const fx = createPmWithProject();
    const pmCtx = ledger.getLaunchContext(fx.pmSessionId);
    const pmPrompt = systemPromptOf(pmCtx, join(root, "repo"));
    expect(pmPrompt).not.toContain("side_chat");

    const workerConvId = Number(
      db.run(
        "INSERT INTO conversations (kind, pm_id, project_id, title, created_at) VALUES ('worker', ?, ?, 'Task W', ?)",
        fx.pmId,
        fx.projectId,
        clock,
      ).lastInsertRowid,
    );
    const workerId = Number(
      db.run(
        `INSERT INTO workers (project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, readonly, workspace, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'Task W', 'Do work', 0, 'main', 'ended', ?, ?)`,
        fx.projectId,
        fx.pmId,
        fx.pmConvId,
        workerConvId,
        clock,
        clock,
      ).lastInsertRowid,
    );
    expect(isSideChatWorkerRow(db, workerId)).toBe(false);
    const legacy = ledger.snapshot().conversations.find(row => row.conversation.id === workerConvId)!;
    expect(legacy.workerKind ?? "task").toBe("task");
    recordWorkerEnded(db, { id: workerId, pmId: fx.pmId }, clock + 10);
    const page = completedWorkPage(db, fx.pmId, null, 20);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ kind: "worker", workerId, outcome: "cancelled" });
  });

  it("continues counting running task Workers in runningWorkerCount", () => {
    const count = runningWorkerCount(
      {
        conversations: {
          10: {
            conversation: { id: 10, kind: "worker", pmId: 1, projectId: 1, title: "Task", createdAt: 1 },
            messages: [],
          },
        },
        sessions: [
          {
            sessionId: 10,
            conversationId: 10,
            pmId: 1,
            generation: 1,
            status: "running",
            activity: "working",
            currentTool: null,
            rateLimit: null,
            lastEventAt: 1,
          },
        ],
      },
      1,
    );
    expect(count).toBe(1);
  });
});

describe("side chat daemon acceptance scenarios (pre-implementation failing)", () => {
  it("S1/S11: creates a read-only main-workspace side chat while main PM is busy, deduplicates by clientId, and caps open count", () => {
    const fx = createPmWithProject();
    const running = db.run("INSERT INTO turns(session_id,conversation_id,cause,status,started_at,updated_at) VALUES (?,?,'input','running',?,?)",
      fx.pmSessionId, fx.pmConvId, clock, clock).lastInsertRowid;
    const first = ledger.startSideChat({
      pmId: fx.pmId,
      clientId: "start-1",
      initialText: "先聊聊缓存方案",
    });
    const duplicate = ledger.startSideChat({
      pmId: fx.pmId,
      clientId: "start-1",
      initialText: "先聊聊缓存方案",
    });
    expect(duplicate).toEqual(first);
    expect(isSideChatWorkerRow(db, first.workerId)).toBe(true);
    expect(db.get("SELECT status FROM turns WHERE id = ?", running)).toEqual({ status: "running" });
    expect(db.get("SELECT readonly, workspace FROM workers WHERE id = ?", first.workerId)).toEqual({ readonly: 1, workspace: "main" });
    for (let i = 1; i < MAX_OPEN_SIDE_CHATS_PER_PM; i++) ledger.startSideChat({ pmId: fx.pmId, clientId: `other-${i}` });
    expect(() => ledger.startSideChat({ pmId: fx.pmId, clientId: "excess" })).toThrow();
    expect(MAX_OPEN_SIDE_CHATS_PER_PM).toBe(5);
  });

  it.each(["darwin", "linux", "win32"] as const)("S11: requires host sandbox support and enforces the vendor kernel requirement on %s", platform => {
    ledger.close();
    let osSandboxed = false;
    let kernel = false;
    ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), dataHome: root, workerPlatform: platform,
      osSandboxed: () => osSandboxed, readonlyKernelSandboxed: () => kernel });
    for (const vendor of AGENT_VENDORS) {
      const fx = createPmWithProject(vendor);
      db.run("UPDATE agent_sessions SET vendor = ? WHERE id = ?", vendor, fx.pmSessionId);
      const start = () => ledger.startSideChat({ pmId: fx.pmId, clientId: "sandbox" });
      osSandboxed = false;
      kernel = true;
      expect(start).toThrow();
      osSandboxed = true;
      kernel = false;
      if (platform === "win32" || vendor === "codex" || vendor === "claude") expect(start).not.toThrow();
      else expect(start).toThrow();
    }
  });

  it("S2/S10: collects shared budgeted PM context with running-turn summary across all 8 vendors and builds a report-free side-chat system prompt", () => {
    const fx = createPmWithProject();
    const summary = runningTurnSummaryOf(db, fx.pmSessionId);
    expect(summary).toBeNull();

    const snapshot = collectPmContextSnapshot(db, {
      pmId: fx.pmId,
      pmConversationId: fx.pmConvId,
      targetSessionId: fx.pmSessionId + 1,
      sourceSessionId: fx.pmSessionId,
      maxHistoryBytes: SIDE_CHAT_PREAMBLE_MAX_BYTES,
      findTranscript: () => null,
      at: clock,
    });
    expect(snapshot.pendingAsksText).toBeTruthy();

    for (const vendor of AGENT_VENDORS) {
      const session: AgentSessionRow = {
        id: 99,
        role: "worker",
        conversationId: 500,
        pmId: null,
        workerId: 50,
        vendor,
        vendorSessionId: `vs-${vendor}`,
        cwd: join(root, "repo"),
        addDirs: [],
        generation: 1,
        model: null,
        effort: null,
        pid: null,
        status: "idle",
        hasCompletedTurn: false,
        lastEventAt: null,
        rateLimit: null,
        usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, context: 0 },
        createdAt: clock,
        updatedAt: clock,
      };
      const preamble = buildSideChatPreamble(db, {
        session,
        pmId: fx.pmId,
        pmConversationId: fx.pmConvId,
        sourceSessionId: fx.pmSessionId,
        forkCutMessageId: 0,
        findTranscript: () => null,
        at: clock,
      });
      expect(preamble).not.toBeNull();
    }

    const sideWorker: WorkerRecord = {
      id: 50,
      projectId: fx.projectId,
      pmId: fx.pmId,
      pmConversationId: fx.pmConvId,
      workerConversationId: 500,
      kind: "side_chat",
      title: SIDE_CHAT_DEFAULT_TITLE,
      task: "",
      model: null,
      effort: null,
      readonly: true,
      workspace: "main",
      branch: null,
      worktreePath: null,
      baseCommit: null,
      status: "open",
      createdAt: clock,
      updatedAt: clock,
    };
    const sideCtx: LaunchContext = {
      sessionId: 99,
      role: "worker",
      conversationId: 500,
      pm: { id: fx.pmId, name: "Lin", persona: "Prefer concise plans." },
      project: { id: fx.projectId, name: "proj-Lin", description: null, mainFolder: join(root, "repo"), otherFolders: [] },
      worker: sideWorker,
      vendor: "claude",
    };
    const prompt = systemPromptOf(sideCtx, join(root, "repo"));
    expect(prompt).toContain("Prefer concise plans.");
    expect(prompt).not.toContain("=== 汇报 ===");
  });

  it("S3/S4/S5/S6/S9: drafts summary, returns idempotently to main PM without interrupting, supports rename/auto-title, and registers HTTP routes", async () => {
    const fx = createPmWithProject();
    const { conversationId, workerId } = ledger.startSideChat({ pmId: fx.pmId, clientId: "new" });
    const title = () => db.get<{ title: string }>("SELECT title FROM workers WHERE id = ?", workerId)?.title;
    expect(title()).toBe(SIDE_CHAT_DEFAULT_TITLE);
    ledger.postUserMessage({ conversationId, clientId: "first", text: "帮我看下路由分层" });
    expect(title()).toBe("帮我看下路由分层");
    const renamed = ledger.renameSideChat(conversationId, "架构方案讨论");
    expect(renamed.title).toBe("架构方案讨论");
    const draft = ledger.draftSideChatSummary(conversationId);
    expect(draft.summary).toBeTypeOf("string");
    expect(draft.throughMessageId).toBeGreaterThan(0);
    ledger.postUserMessage({ conversationId, clientId: "later", text: "Discuss the remaining rollout" });
    const staged = { conversationId, clientId: "staged", summary: draft.summary, throughMessageId: draft.throughMessageId, endAfterSend: false };
    const receipt = ledger.returnSideChatToPm(staged);
    expect(receipt.ended).toBe(false);
    expect(ledger.returnSideChatToPm(staged)).toEqual(receipt);
    expect(ledger.draftSideChatSummary(conversationId).summary).toBe("Discuss the remaining rollout");
    const input = { conversationId, clientId: "ret-1", summary: "已确认方案：扩展 WorkerKind 并复用 WorkPanel。", endAfterSend: true };
    const returned = ledger.returnSideChatToPm(input);
    expect(returned.ended).toBe(true);
    expect(returned.pmMessageId).toBeGreaterThan(0);
    expect(ledger.getMessage(returned.pmMessageId)?.status).toBe("queued");
    expect(ledger.getMessage(returned.pmMessageId)?.text).not.toContain("这轮做完了");
    expect(ledger.isSystemMessageCurrent?.(returned.pmMessageId)).toBe(true);
    expect(ledger.returnSideChatToPm(input)).toEqual(returned);
    expect(() => ledger.returnSideChatToPm({ ...input, conversationId: 500 })).toThrow();
    expect(() => ledger.returnSideChatToPm({ ...input, clientId: "again" })).toThrow();
    expect(() => ledger.renameSideChat(conversationId, "Closed")).toThrow();
    const session = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ?", workerId)!;
    expect(sideChatKindOfSession(db, session.id)).toBe("side_chat");
    expect(sideChatKindOfSession(db, fx.pmSessionId)).toBe("task");
    expect(ledger.hubCall(session.id, "status", {}).data.role).toBe("worker");
    const c = createUiCtx({ db, ledger, token: "test-side-chat-routes", uploadsDir: root, sentFilesDir: root, staticDir: root });
    try {
      registerSideChatRoutes(c.app, c);
      const response = await c.app.inject({ method: "POST", url: `/api/pms/${fx.pmId}/side-chats`, payload: { clientId: "via-http" } });
      expect(response.statusCode).toBe(200);
      expect(isSideChatWorkerRow(db, response.json().workerId)).toBe(true);
    } finally {
      await c.app.close();
    }
  });
});

function startDiscussion() {
  const fx = createPmWithProject();
  const chat = ledger.startSideChat({ pmId: fx.pmId, clientId: "open", initialText: "Private discussion" });
  const sid = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ?", chat.workerId)!.id;
  const send = (clientId: string, endAfterSend = false) => ledger.returnSideChatToPm({
    conversationId: chat.conversationId, summary: "Conclusion", clientId, endAfterSend,
  });
  return { ...fx, ...chat, sid, send };
}

it("stores return content only on its PM message", () => {
  const columns = (table: string) => db.all<{ name: string }>(`PRAGMA table_info(${table})`).map(row => row.name);
  expect(columns("worker_side_chats")).not.toContain("returned_at");
  expect(columns("worker_side_chats")).not.toContain("return_message_id");
  expect(columns("worker_side_chat_returns")).not.toContain("summary");
  expect(columns("worker_side_chat_returns")).not.toContain("created_at");
});

it("rejects PM task writes into side chats", () => {
  const { pmSessionId, workerId } = startDiscussion();
  expect(() => ledger.hubCall(pmSessionId, "worker.send", { workerId, text: "Work" })).toThrow(/侧聊/);
  expect(() => ledger.hubCall(pmSessionId, "worker.max-time", { workerId, maxTimeMs: 60_000 })).toThrow(/侧聊/);
  expect(ledger.hubCall(pmSessionId, "worker.show", { workerId }).data.worker.id).toBe(workerId);
});

it("keeps private side chats out of Router discovery and addressing", () => {
  const { projectId, workerId } = startDiscussion();
  expect(ledger.getRouterDigest().pms[0]).toMatchObject({ activeWorkerTotal: 0, activeWorkers: [] });
  expect(ledger.listRouterLocalWorkers(projectId)).toEqual([]);
  expect(ledger.listRouterLocalWorkers()).toEqual([]);
  expect(() => ledger.resolveRouterLocalWorker(workerId)).toThrow(expect.objectContaining({ code: "not_found" }));
});

it("S11 enforces the side chat hub permission boundary in the ledger", () => {
  const { sid } = startDiscussion();
  for (const command of ["graph.list", "worker.list", "ask.list", "memory.show", "caps"] as const) {
    expect(ledger.hubCall(sid, command, {}).data).toBeDefined();
  }
  for (const command of ["worker.start", "memory.set", "ask", "graph.create"] as const) {
    expect(() => ledger.hubCall(sid, command, { task: "Test", text: "Test", specJson: "{}" }))
      .toThrow(expect.objectContaining({ code: "forbidden", message: expect.stringContaining("只读") }));
  }
});

it("S9 retries a receipt even when its message metadata is damaged", () => {
  const { send } = startDiscussion();
  const received = send("return");
  db.run("UPDATE messages SET meta = ? WHERE id = ?", "{", received.pmMessageId);
  expect(send("return")).toEqual(received);
  const messages = ledger.snapshot().conversations.flatMap(row => row.messages);
  expect(messages.find(row => row.id === received.pmMessageId)).toMatchObject({ meta: null });
});

it("S6 keeps all side chats ended and readable after restoring the PM", () => {
  const chat = startDiscussion();
  ledger.startSideChat({ pmId: chat.pmId, clientId: "second" });
  const statuses = () => db.all("SELECT status FROM workers WHERE pm_id = ?", chat.pmId);
  ledger.archivePm(chat.pmId);
  expect(statuses()).toEqual([{ status: "ended" }, { status: "ended" }]);
  ledger.unarchivePm(chat.pmId);
  expect(statuses()).toEqual([{ status: "ended" }, { status: "ended" }]);
  expect(ledger.getMessage(chat.initialMessageId!)?.text).toBe("Private discussion");
});

it("S6 queues a side chat conclusion for the new PM generation after a vendor switch", () => {
  const chat = startDiscussion();
  const queued = chat.send("before-switch");
  ledger.editPersona(chat.pmId, { vendor: "codex" }, { kind: "user" });
  const next = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ? AND generation = 2", chat.pmConvId);
  expect(next).toBeDefined();
  expect(ledger.getMessage(queued.pmMessageId)).toMatchObject({ status: "queued", sessionId: next!.id });
  const { pmMessageId } = chat.send("after-switch");
  expect(ledger.getMessage(pmMessageId)).toMatchObject({ status: "queued", sessionId: next!.id });
});

it("S9 records an abnormal exit in the side chat without notifying the PM", () => {
  const chat = startDiscussion();
  const messageIds = [chat.initialMessageId!];
  ledger.applyDriverEvent(chat.sid, { type: "message.delivered", messageIds, at: ++clock });
  ledger.applyDriverEvent(chat.sid, { type: "driver.error", code: "invalid_input", message: "Bad input", messageIds, at: ++clock });
  expect(ledger.getMessage(messageIds[0]!)?.status).toBe("failed");
  expect(db.all("SELECT id FROM messages WHERE conversation_id = ? AND worker_id = ?", chat.pmConvId, chat.workerId)).toEqual([]);
});

it("S5 recovers a queued conclusion once and leaves the interrupted private input stopped", () => {
  const chat = startDiscussion();
  const messageIds = [chat.initialMessageId!];
  ledger.applyDriverEvent(chat.sid, { type: "message.delivered", messageIds, at: ++clock });
  ledger.applyDriverEvent(chat.sid, { type: "message.processing", messageIds, at: ++clock });
  const { pmMessageId } = chat.send("queued");
  ledger.applyDriverEvent(chat.sid, { type: "turn.ended", messageIds, at: ++clock, ok: false, interrupted: true, shutdown: true, durationMs: 1 });
  expect(ledger.recoverAfterRestart().resentMessageIds).not.toContain(messageIds[0]);
  ledger.recoverAfterRestart();
  expect(ledger.getMessage(messageIds[0]!)?.status).toBe("stopped");
  expect(db.all("SELECT id FROM messages WHERE conversation_id = ? AND worker_id = ?", chat.pmConvId, chat.workerId)).toEqual([{ id: pmMessageId }]);
  expect(db.all("SELECT id FROM actions WHERE type = 'session.send' AND status = 'pending' AND json_extract(params, '$.messageId') = ?", pmMessageId)).toHaveLength(1);
  ledger.applyDriverEvent(chat.pmSessionId, { type: "message.delivered", messageIds: [pmMessageId], at: ++clock });
  ledger.applyDriverEvent(chat.pmSessionId, { type: "message.processing", messageIds: [pmMessageId], at: ++clock });
  ledger.applyDriverEvent(chat.pmSessionId, { type: "turn.ended", messageIds: [pmMessageId], at: ++clock, ok: true, interrupted: false, durationMs: 1 });
  expect(ledger.getMessage(pmMessageId)?.status).toBe("replied");
});

it("S8 purges expired return receipts in bounded batches and preserves every PM card", () => {
  const chat = startDiscussion();
  const cards = [chat.send("initial", true).pmMessageId];
  for (let i = 1; i < 300; i++) {
    const { conversationId } = ledger.startSideChat({ pmId: chat.pmId, clientId: String(i) });
    cards.push(ledger.returnSideChatToPm({ conversationId, clientId: "return", summary: "Conclusion", endAfterSend: true }).pmMessageId);
  }
  db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 100)
    INSERT INTO messages(conversation_id,worker_id,sender,kind,text,dedupe_key,created_at,updated_at)
    SELECT worker_conversation_id,id,'agent','text','Discuss','history:' || id || ':' || i,?,? FROM workers CROSS JOIN n`, clock, clock);
  db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 167)
    INSERT INTO session_steps(session_id,kind,at) SELECT id,'text',? FROM agent_sessions CROSS JOIN n WHERE role='worker'`, clock);
  expect(completedWorkPage(db, chat.pmId, null, 20).total).toBe(300);
  expect(Buffer.byteLength(JSON.stringify(ledger.snapshot()))).toBeLessThan(SNAPSHOT_MONTH_MAX_BYTES);
  db.run("UPDATE actions SET status = 'done'");
  let removed = 0;
  let more = true;
  while (more) {
    const batch = ledger.purgeExpiredWorkerConversations(clock + WORKER_RETENTION_MS, WORKER_PURGE_BATCH_ROWS);
    expect(batch.rows).toBeLessThanOrEqual(WORKER_PURGE_BATCH_ROWS);
    if (batch.more) expect(batch.rows + batch.purged.length).toBeGreaterThan(0);
    removed += batch.rows;
    more = batch.more;
  }
  expect(removed).toBeGreaterThanOrEqual(80_400);
  expect(db.all("SELECT id FROM worker_side_chat_returns")).toEqual([]);
  for (const id of cards) expect(ledger.getMessage(id)?.meta?.event).toBe("side_chat_returned");
});

describe("project-less PM side chats and project-binding freeze", () => {
  it("allows project-less PM side chats in side-chat-home while still rejecting project-less task Workers", () => {
    const { pm, conversation: pmConv, sessionId: pmSessionId } = ledger.createPm({
      name: "Colab",
      persona: "Analyze experiments carefully.",
    });

    expect(() => ledger.hubCall(pmSessionId, "worker.start", { title: "Task", task: "Do work" })).toThrow();

    const started = ledger.startSideChat({
      pmId: pm.id,
      clientId: "projectless-1",
      initialText: "先帮我核对实验配置",
    });
    const workerRow = db.get<{ project_id: number | null; kind: string; readonly: number; workspace: string }>(
      "SELECT project_id, kind, readonly, workspace FROM workers WHERE id = ?",
      started.workerId,
    );
    expect(workerRow).toEqual({ project_id: null, kind: "side_chat", readonly: 1, workspace: "main" });

    const sideSession = db.get<{ id: number; cwd: string; add_dirs: string }>(
      "SELECT id, cwd, add_dirs FROM agent_sessions WHERE worker_id = ?",
      started.workerId,
    )!;
    const expectedHome = join(root, "side-chat-home");
    expect(sideSession.cwd).toBe(expectedHome);
    expect(JSON.parse(sideSession.add_dirs)).toEqual([]);
    expect(existsSync(expectedHome)).toBe(true);

    const ctx = ledger.getLaunchContext(sideSession.id);
    expect(ctx.project).toBeNull();
    expect(ctx.worker?.projectId).toBeNull();
    expect(ctx.worker?.kind).toBe("side_chat");
    const prompt = systemPromptOf(ctx, sideSession.cwd);
    expect(prompt).toContain("Analyze experiments carefully.");
    expect(prompt).not.toContain("=== 汇报 ===");
    expect(prompt).not.toContain("主文件夹");

    const hubStatus = ledger.hubCall(sideSession.id, "status", {});
    expect(hubStatus.data.role).toBe("worker");
    if (hubStatus.data.role === "worker") {
      expect(hubStatus.data.project).toBeNull();
      expect(hubStatus.data.worker.kind).toBe("side_chat");
    }

    const listed = ledger.hubCall(pmSessionId, "worker.list", {});
    expect(listed.text).toContain("未绑定项目（只读侧聊）");
    expect(listed.text).not.toContain("主文件夹");

    const shown = ledger.hubCall(pmSessionId, "worker.show", { workerId: started.workerId });
    expect(shown.text).toContain("未绑定项目文件夹（只读侧聊隔离目录）");
    expect(shown.text).not.toContain("主文件夹");

    const returned = ledger.returnSideChatToPm({
      conversationId: started.conversationId,
      clientId: "ret-pl-1",
      summary: "结论：先跑对照组。",
      endAfterSend: true,
    });
    expect(returned.ended).toBe(true);
    expect(ledger.getMessage(returned.pmMessageId)?.conversationId).toBe(pmConv.id);
    expect(completedWorkPage(db, pm.id, null, 20).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "worker", workerId: started.workerId, workerKind: "side_chat" })]),
    );
  });

  it("freezes existing project-less side chats when hub project create binds a project, while new side chats bind the new project", () => {
    const { pm, conversation: pmConv, sessionId: pmSessionId } = ledger.createPm({
      name: "ColabBind",
      persona: "Keep context clean.",
    });
    const endedSc = ledger.startSideChat({ pmId: pm.id, clientId: "before-ended", initialText: "旧问题" });
    ledger.returnSideChatToPm({ conversationId: endedSc.conversationId, clientId: "ret-ended", summary: "旧结论", endAfterSend: true });
    const openSc = ledger.startSideChat({ pmId: pm.id, clientId: "before-open", initialText: "进行中问题" });

    const repoDir = mkdtempSync(join(tmpdir(), "agent-hub-bound-repo-"));
    try {
      const created = ledger.hubCall(pmSessionId, "project.create", { name: "bound-repo", folder: repoDir });
      const projectId = created.data.project.id;
      const expectedHome = join(root, "side-chat-home");

      for (const id of [endedSc.workerId, openSc.workerId]) {
        expect(db.get<{ project_id: number | null }>("SELECT project_id FROM workers WHERE id = ?", id)?.project_id).toBeNull();
        expect(db.get<{ cwd: string }>("SELECT cwd FROM agent_sessions WHERE worker_id = ?", id)?.cwd).toBe(expectedHome);
      }

      const retOpen = ledger.returnSideChatToPm({
        conversationId: openSc.conversationId,
        clientId: "ret-after-bind",
        summary: "绑定后回流照常送达主 PM",
        endAfterSend: true,
      });
      expect(ledger.getMessage(retOpen.pmMessageId)?.conversationId).toBe(pmConv.id);

      const afterBind = ledger.startSideChat({ pmId: pm.id, clientId: "after-bind", initialText: "看下代码" });
      expect(db.get<{ project_id: number | null }>("SELECT project_id FROM workers WHERE id = ?", afterBind.workerId)?.project_id).toBe(projectId);
      const afterSession = db.get<{ cwd: string }>("SELECT cwd FROM agent_sessions WHERE worker_id = ?", afterBind.workerId)!;
      expect(afterSession.cwd).toBe(realpathSync.native(repoDir));
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
