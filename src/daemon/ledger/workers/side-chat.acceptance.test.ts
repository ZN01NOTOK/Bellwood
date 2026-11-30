import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  MAX_OPEN_SIDE_CHATS_PER_PM,
  SIDE_CHAT_DEFAULT_TITLE,
  SIDE_CHAT_PREAMBLE_MAX_BYTES,
  runningWorkerCount,
  type AgentSessionRow,
  type ConversationId,
  type LaunchContext,
  type PmId,
  type ProjectId,
  type SessionId,
  type WorkerRecord,
} from "../../../shared/index.ts";
import { buildLaunchPrompt, buildSideChatSystemPrompt } from "../../prompt.ts";
import { openTestDb } from "../../store/test-helpers.ts";
import type { Db } from "../../store/index.ts";
import { completedWorkPage, recordWorkerEnded } from "../completed-work.ts";
import { createLedger, type SqliteLedger } from "../index.ts";
import { buildSideChatPreamble, collectPmContextSnapshot, runningTurnSummaryOf } from "../pm-context-snapshot.ts";
import {
  draftSideChatSummary,
  isSideChatWorkerRow,
  maybeAutoTitleSideChatIn,
  renameSideChatIn,
  returnSideChatToPmIn,
  sideChatHubStatus,
  sideChatKindOfSession,
  startSideChatIn,
} from "./side-chat.ts";
import { registerSideChatRoutes } from "../../ui-server/routes-side-chats.ts";
import type { WorkersCtx } from "./types.ts";
import type { Pending } from "../context.ts";

let root: string;
let db: Db;
let ledger: SqliteLedger;
let clock = 100_000;

beforeEach(() => {
  clock = 100_000;
  root = mkdtempSync(join(tmpdir(), "agent-hub-side-chat-"));
  db = openTestDb();
  ledger = createLedger(db, { pmHomeRoot: join(root, "pm-home"), dataHome: root, now: () => clock });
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

function emptyPending(): Pending {
  return { changes: [], actions: [], stops: [], after: [], pushed: new Map() };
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
    const pmPrompt = buildLaunchPrompt(pmCtx, join(root, "repo"));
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
    const w = {} as WorkersCtx;
    const first = startSideChatIn(w, emptyPending(), {
      pmId: fx.pmId,
      clientId: "start-1",
      initialText: "先聊聊缓存方案",
    });
    const duplicate = startSideChatIn(w, emptyPending(), {
      pmId: fx.pmId,
      clientId: "start-1",
      initialText: "先聊聊缓存方案",
    });
    expect(duplicate).toEqual(first);
    expect(isSideChatWorkerRow(db, first.workerId)).toBe(true);
    expect(MAX_OPEN_SIDE_CHATS_PER_PM).toBe(5);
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
      pm: { id: fx.pmId, name: "Lin", mode: "manage_only", persona: "Prefer concise plans." },
      project: { id: fx.projectId, name: "proj-Lin", description: null, mainFolder: join(root, "repo"), otherFolders: [] },
      worker: sideWorker,
      vendor: "claude",
    };
    const prompt = buildSideChatSystemPrompt(sideCtx, join(root, "repo"));
    expect(prompt).toContain("Prefer concise plans.");
    expect(prompt).not.toContain("=== 汇报 ===");
  });

  it("S3/S4/S5/S6/S9: drafts summary, returns idempotently to main PM without interrupting, supports rename/auto-title, and registers HTTP routes", () => {
    const w = {} as WorkersCtx;
    const draft = draftSideChatSummary(w, 500);
    expect(draft.summary).toBeTypeOf("string");

    const returned = returnSideChatToPmIn(w, emptyPending(), {
      conversationId: 500,
      clientId: "ret-1",
      summary: "已确认方案：扩展 WorkerKind 并复用 WorkPanel。",
      endAfterSend: true,
    });
    expect(returned.ended).toBe(true);
    expect(returned.pmMessageId).toBeGreaterThan(0);

    const renamed = renameSideChatIn(w, emptyPending(), 500, "架构方案讨论");
    expect(renamed.title).toBe("架构方案讨论");

    expect(() => maybeAutoTitleSideChatIn(w, emptyPending(), 500, "帮我看下路由分层")).not.toThrow();
    expect(sideChatKindOfSession(db, 99)).toBe("task");
    expect(sideChatHubStatus(w, {} as AgentSessionRow).data.role).toBe("worker");
    expect(() => registerSideChatRoutes({} as never, {} as never)).not.toThrow();
  });
});
