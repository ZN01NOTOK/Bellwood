import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  SIDE_CHAT_DEFAULT_TITLE,
  buildSideChatIntroMessage,
  hasSideChatInitialInput,
  hubCommandAllowed,
  type AgentSessionRow,
  type ConversationId,
  type LaunchContext,
  type PmId,
  type ProjectId,
  type SessionId,
  type StartSideChatResponse,
  type WorkerRecord,
} from "../../../shared/index.ts";
import { systemPromptOf } from "../../test-helpers.ts";
import type { Db } from "../../store/index.ts";
import { openTestDb } from "../../store/test-helpers.ts";
import { createUiCtx } from "../../ui-server/context.ts";
import { registerSideChatRoutes } from "../../ui-server/routes-side-chats.ts";
import { createLedger, type SqliteLedger } from "../index.ts";
import { completedWorkPage } from "../completed-work.ts";
import { buildSideChatPreamble } from "../pm-context-snapshot.ts";

let root: string;
let db: Db;
let ledger: SqliteLedger;
let clock = 200_000;

beforeEach(() => {
  clock = 200_000;
  root = mkdtempSync(join(tmpdir(), "agent-hub-side-chat-ux-"));
  db = openTestDb();
  ledger = createLedger(db, {
    pmHomeRoot: join(root, "pm-home"),
    dataHome: root,
    osSandboxed: () => true,
    readonlyKernelSandboxed: () => true,
    now: () => clock,
  });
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

function countSideChatRows(): { workers: number; sideChats: number; workerConvs: number; workerSessions: number } {
  return {
    workers: db.get<{ n: number }>("SELECT count(*) AS n FROM workers")!.n,
    sideChats: db.get<{ n: number }>("SELECT count(*) AS n FROM worker_side_chats")!.n,
    workerConvs: db.get<{ n: number }>("SELECT count(*) AS n FROM conversations WHERE kind = 'worker'")!.n,
    workerSessions: db.get<{ n: number }>("SELECT count(*) AS n FROM agent_sessions WHERE role = 'worker'")!.n,
  };
}

describe("side chat UX redesign daemon unchanged regression rules", () => {
  it("U3/U9: keeps prompt-cache prefixes unchanged across all 8 vendors and preserves read-only hub and OS sandbox boundaries", () => {
    const fx = createPmWithProject("Lin");
    const pmCtx = ledger.getLaunchContext(fx.pmSessionId);
    const pmPrompt = systemPromptOf(pmCtx, join(root, "repo"));
    expect(pmPrompt).not.toContain("side_chat");
    expect(pmPrompt).not.toContain("只读分身");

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
    const sidePrompt = systemPromptOf(sideCtx, join(root, "repo"));
    expect(sidePrompt).toContain("侧聊分身");
    expect(sidePrompt).not.toContain("=== 汇报 ===");
    expect(sidePrompt).not.toContain("发第一条消息后才会创建");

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
        options: { reservedBytes: 0 },
      });
      expect(preamble).not.toBeNull();
      expect(preamble).not.toContain("发第一条消息后才会创建");
    }

    expect(hubCommandAllowed("worker", "worker.list", "side_chat")).toBe(true);
    expect(hubCommandAllowed("worker", "graph.list", "side_chat")).toBe(true);
    expect(hubCommandAllowed("worker", "worker.start", "side_chat")).toBe(false);
    expect(hubCommandAllowed("worker", "graph.create", "side_chat")).toBe(false);
    expect(hubCommandAllowed("worker", "memory.set", "side_chat")).toBe(false);
  });

  it("U7/U8: supports direct one-click closing of an open side chat without sending any message to the main PM", () => {
    const fx = createPmWithProject("Lin");
    const created = ledger.startSideChat({ pmId: fx.pmId, clientId: "quick-close-1", initialText: "先聊聊重构" });
    ledger.endWorkerConversation(created.conversationId);
    expect(db.get("SELECT status FROM workers WHERE id = ?", created.workerId)).toEqual({ status: "ended" });
    expect(
      db.all("SELECT id FROM messages WHERE conversation_id = ? AND json_extract(meta, '$.event') = 'side_chat_returned'", fx.pmConvId),
    ).toEqual([]);
  });

  it("emits worker.ended in the same transaction as workers.status='ended' across side-chat close, return-and-close, archivePm, and task worker end without clearing session pid or adding PM ended lines for side chats", () => {
    const fx = createPmWithProject("Lin");
    const created = ledger.startSideChat({ pmId: fx.pmId, clientId: "instant-close-1", initialText: "先聊聊延迟" });
    const sessionRow = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ?", created.conversationId)!;
    db.run("UPDATE agent_sessions SET status = 'running', pid = 42424 WHERE id = ?", sessionRow.id);

    const changes: Array<{ type: string; data: unknown }> = [];
    const actions: Array<{ type: string; params: unknown }> = [];
    const offChanges = ledger.onChange((change) => changes.push({ type: change.type, data: change.data }));
    const offActions = ledger.onActionEnqueued((action) => actions.push({ type: action.type, params: action.params }));
    try {
      clock += 500;
      ledger.endWorkerConversation(created.conversationId);

      // 1. Real-time worker.ended is published immediately before session.end runs.
      expect(changes).toContainEqual({
        type: "worker.ended",
        data: { conversationId: created.conversationId, workerId: created.workerId, pmId: fx.pmId, endedAt: clock, completion: expect.objectContaining({ owner: "side_chat", endedAt: clock }) },
      });
      // 2. No extra ended system message row in PM main conversation.
      expect(
        db.all("SELECT id FROM messages WHERE conversation_id = ? AND kind = 'worker' AND json_extract(meta, '$.event') = 'ended'", fx.pmConvId),
      ).toEqual([]);
      // 3. agent_sessions.pid and status stay intact for session.end / cleanupStale / orphan reaping.
      expect(db.get("SELECT status, pid FROM agent_sessions WHERE id = ?", sessionRow.id)).toEqual({
        status: "running",
        pid: 42424,
      });
      // 4. session.end action is enqueued, snapshot reflects workerEnded, and completed work already includes it.
      expect(actions).toContainEqual(expect.objectContaining({ type: "session.end", params: expect.objectContaining({ sessionId: sessionRow.id }) }));
      const snapConv = ledger.snapshot().conversations.find((c) => c.conversation.id === created.conversationId);
      expect(snapConv?.workerEnded).toBe(true);
      expect(completedWorkPage(db, fx.pmId, null, 20).items.some((item) => item.kind === "worker" && item.workerId === created.workerId)).toBe(true);

      // 5. Repeat endWorkerConversation is idempotent and does not emit duplicate worker.ended.
      changes.length = 0;
      ledger.endWorkerConversation(created.conversationId);
      expect(changes).toEqual([]);

      // 6. returnSideChatToPm (endAfterSend: true) emits message.created (side_chat_returned) before worker.ended.
      const retChat = ledger.startSideChat({ pmId: fx.pmId, clientId: "instant-close-return", initialText: "调研一下" });
      const retSession = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ?", retChat.conversationId)!;
      db.run("UPDATE agent_sessions SET status = 'running', pid = 42425 WHERE id = ?", retSession.id);
      changes.length = 0;
      clock += 500;
      ledger.returnSideChatToPm({ conversationId: retChat.conversationId, clientId: "ret-1", summary: "结论明确", endAfterSend: true });
      const retTypes = changes.map((c) => c.type);
      expect(retTypes.indexOf("message.created")).toBeGreaterThanOrEqual(0);
      expect(retTypes.indexOf("worker.ended")).toBeGreaterThan(retTypes.indexOf("message.created"));
      expect(db.get("SELECT pid FROM agent_sessions WHERE id = ?", retSession.id)).toEqual({ pid: 42425 });

      // 7. Task worker endIn (hub worker end) emits worker.ended in the same transaction without clearing pid.
      const taskStart = ledger.hubCall(fx.pmSessionId, "worker.start", { title: "任务工", task: "跑一下", noWorktree: true });
      const taskWorker = taskStart.data.worker;
      const taskSession = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ?", taskWorker.id)!;
      db.run("UPDATE agent_sessions SET status = 'running', pid = 42426 WHERE id = ?", taskSession.id);
      changes.length = 0;
      clock += 500;
      ledger.hubCall(fx.pmSessionId, "worker.end", { workerId: taskWorker.id });
      expect(changes).toContainEqual({
        type: "worker.ended",
        data: { conversationId: taskWorker.workerConversationId, workerId: taskWorker.id, pmId: fx.pmId, endedAt: clock, completion: expect.objectContaining({ owner: "worker", endedAt: clock }) },
      });
      expect(db.get("SELECT pid FROM agent_sessions WHERE id = ?", taskSession.id)).toEqual({ pid: 42426 });

      // 8. archivePm (endOpenWorkersIn) emits worker.ended for open side chats without PM ended line or clearing pid.
      const archChat = ledger.startSideChat({ pmId: fx.pmId, clientId: "instant-close-archive", initialText: "归档前开着" });
      const archSession = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ?", archChat.conversationId)!;
      db.run("UPDATE agent_sessions SET status = 'running', pid = 42427 WHERE id = ?", archSession.id);
      changes.length = 0;
      clock += 500;
      ledger.archivePm(fx.pmId);
      expect(changes).toContainEqual({
        type: "worker.ended",
        data: { conversationId: archChat.conversationId, workerId: archChat.workerId, pmId: fx.pmId, endedAt: clock, completion: expect.objectContaining({ owner: "side_chat", endedAt: clock }) },
      });
      expect(db.get("SELECT pid FROM agent_sessions WHERE id = ?", archSession.id)).toEqual({ pid: 42427 });
      expect(
        db.all("SELECT id FROM messages WHERE worker_id = ? AND kind = 'worker' AND json_extract(meta, '$.event') = 'ended'", archChat.workerId),
      ).toEqual([]);
    } finally {
      offChanges();
      offActions();
    }
  });
});

describe("side chat UX redesign daemon acceptance scenarios (pre-implementation failing)", () => {
  it("U2/U3/U4: formats client-only Chinese PM intro copy, gates non-empty initial input, and creates one read-only side chat over real Fastify + SQLite without persisting any intro row", async () => {
    const fx = createPmWithProject("Lin");
    const intro = buildSideChatIntroMessage("Lin");
    expect(intro).toContain("Lin");
    expect(intro).toContain("只读");
    expect(intro).toMatch(/不打断|不会打断/);
    expect(intro).not.toContain("\u00b7");
    expect(buildSideChatIntroMessage("   ")).toContain("项目经理");

    expect(hasSideChatInitialInput("", 0)).toBe(false);
    expect(hasSideChatInitialInput("   \n\t ", 0)).toBe(false);
    expect(hasSideChatInitialInput("先聊聊方案", 0)).toBe(true);
    expect(hasSideChatInitialInput("", 1)).toBe(true);
    expect(countSideChatRows()).toEqual({ workers: 0, sideChats: 0, workerConvs: 0, workerSessions: 0 });

    const uiCtx = createUiCtx({ db, ledger, token: "side-chat-ux-test-token", uploadsDir: root, sentFilesDir: root, staticDir: root });
    registerSideChatRoutes(uiCtx.app, uiCtx);
    try {
      const res = await uiCtx.app.inject({
        method: "POST",
        url: `/api/pms/${fx.pmId}/side-chats`,
        payload: { clientId: "lazy-first-1", initialText: "帮我拆解侧聊状态机" },
      });
      expect(res.statusCode).toBe(200);
      const created = res.json() as StartSideChatResponse;
      expect(countSideChatRows()).toEqual({ workers: 1, sideChats: 1, workerConvs: 1, workerSessions: 1 });
      expect(db.get("SELECT readonly, workspace, title FROM workers WHERE id = ?", created.workerId)).toEqual({
        readonly: 1,
        workspace: "main",
        title: "帮我拆解侧聊状态机",
      });
      const storedMessages = db.all<{ sender: string; text: string }>(
        "SELECT sender, text FROM messages WHERE conversation_id = ?",
        created.conversationId,
      );
      expect(storedMessages).toEqual([{ sender: "user", text: "帮我拆解侧聊状态机" }]);
    } finally {
      await uiCtx.app.close();
    }
  });
});
