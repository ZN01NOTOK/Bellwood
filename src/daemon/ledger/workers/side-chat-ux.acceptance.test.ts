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
import { buildLaunchPrompt, buildSideChatSystemPrompt } from "../../prompt.ts";
import type { Db } from "../../store/index.ts";
import { openTestDb } from "../../store/test-helpers.ts";
import { createUiCtx } from "../../ui-server/context.ts";
import { registerSideChatRoutes } from "../../ui-server/routes-side-chats.ts";
import { createLedger, type SqliteLedger } from "../index.ts";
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
    mode: "manage_only",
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
    const pmPrompt = buildLaunchPrompt(pmCtx, join(root, "repo"));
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
      pm: { id: fx.pmId, name: "Lin", mode: "manage_only", persona: "Prefer concise plans." },
      project: { id: fx.projectId, name: "proj-Lin", description: null, mainFolder: join(root, "repo"), otherFolders: [] },
      worker: sideWorker,
      vendor: "claude",
    };
    const sidePrompt = buildSideChatSystemPrompt(sideCtx, join(root, "repo"));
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
    expect(hubCommandAllowed("worker", "persona.edit", "side_chat")).toBe(false);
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
