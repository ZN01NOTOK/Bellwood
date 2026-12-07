import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { win32MxcReadonlyAvailable } from "../../src/daemon/driver/write-scope.ts";
import { createWatchCommandRunner } from "../../src/daemon/watches/launch.ts";
import { openDatabase } from "../../src/daemon/store/index.ts";
import {
  API_PATHS,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  STEER_INTERRUPT_NOTE,
  TEST_CHILD_EXIT_WAIT_MS,
  WIN32_MXC_UNAVAILABLE_PREFIX,
  workerEventOf,
  type AgentVendor,
  type SessionState,
} from "../../src/shared/index.ts";
import { resolveHubPaths } from "../../src/shared/paths.ts";
import {
  buildSandboxPolicy,
  buildThreadResumeRequest,
  buildThreadStartRequest,
  buildTurnStartRequest,
  readCodexLaunchConfig,
} from "../../src/vendors/codex/protocol.ts";
import { agentTexts, cursorOf, isAlive, messageById, messagesOf, waitUntil } from "../e2e/harness.ts";
import { sandboxAllowsNestedSandbox } from "../sandbox-probes.ts";
import {
  buildWorkerReport,
  initGitWorkRepo,
  runCodexWorkspaceWriteTurn,
  shellToolTurn,
  writeAgyBackgroundProbeScripts,
} from "./e2e-helpers.ts";
import { startRealCliDaemon } from "./harness.ts";
import { MOCK_LLM_CLI_TURN_TIMEOUT_MS } from "./limits.ts";
import { expectPrefixStable } from "./prefix-cache.ts";
import { normalizeModelContext } from "./protocol-snapshot.ts";
import { expectHubToolSucceeded, extractLastUserText, extractObservedToolNames, findLatestToolResult } from "./server.ts";
import type { RealCliSessionHandle } from "./types.ts";
import { probeRealCli, resolveRequiredRealCliVendors } from "./vendors.ts";

const handles: RealCliSessionHandle[] = [];

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.close();
  }
});

const SUPPORTED_VENDORS: readonly AgentVendor[] = ["claude", "codex", "agy", "pi", "deepseek", "opencode", "kimi"];
const TOOL_VENDORS: readonly AgentVendor[] = ["claude", "codex", "agy", "pi", "deepseek", "opencode", "kimi"];
const WIN_READONLY_FALLBACK_VENDORS: readonly AgentVendor[] = ["codex", "pi", "claude", "deepseek"];

type SkipCtx = { skip: (note?: string) => never };

function requireOrSkipVendor(ctx: SkipCtx, vendor: AgentVendor): void {
  const required = new Set(resolveRequiredRealCliVendors());
  const probe = probeRealCli(vendor);
  if (probe.installed && probe.support === "full") return;
  if (required.has(vendor)) {
    throw new Error(`Required real CLI vendor "${vendor}" is unavailable: ${probe.reason}`);
  }
  ctx.skip(`Real CLI vendor "${vendor}" is not installed: ${probe.reason}`);
}

function pickInstalledVendorOrSkip(ctx: SkipCtx, preferred: readonly AgentVendor[]): AgentVendor {
  const required = resolveRequiredRealCliVendors();
  for (const vendor of [...required, ...preferred]) {
    if (!preferred.includes(vendor)) continue;
    const probe = probeRealCli(vendor);
    if (probe.installed && probe.support === "full") return vendor;
  }
  if (required.some((v) => preferred.includes(v))) {
    throw new Error(`No required vendor in [${preferred.join(", ")}] is available`);
  }
  ctx.skip(`None of [${preferred.join(", ")}] is installed on this machine`);
}

function dbPathOf(handle: RealCliSessionHandle): string {
  return join(handle.isolated.dataDir, "state", "hub.sqlite");
}

function readDbSingle<T>(dbPath: string, sql: string, ...params: Array<string | number>): T | undefined {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).get(...params) as T | undefined;
  } finally {
    db.close();
  }
}

describe("real vendor CLI + local mock LLM through real Bellwood daemon", () => {
  it.for(SUPPORTED_VENDORS)(
    "completes two consecutive turns with stable prompt-cache prefix and normalized context snapshot (%s)",
    { timeout: MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2 },
    async (vendor, ctx) => {
      requireOrSkipVendor(ctx, vendor);

      const handle = await startRealCliDaemon({
        vendor,
        script: {
          turns: [{ text: `mock-turn-1-${vendor}` }, { text: `mock-turn-2-${vendor}` }],
        },
      });
      handles.push(handle);

      const t1 = await handle.sendAndWait("say turn 1", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      const t2 = await handle.sendAndWait("say turn 2", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      expect(t1.replies.join("\n")).toContain(`mock-turn-1-${vendor}`);
      expect(t2.replies.join("\n")).toContain(`mock-turn-2-${vendor}`);

      const reqs = handle.pmRequests();
      expect(reqs.length).toBeGreaterThanOrEqual(2);
      expectPrefixStable(reqs);

      const ctx1 = normalizeModelContext(reqs[0]!, { replacements: { [handle.isolated.rootDir]: "<ROOT>" } });
      expect(ctx1.messages.length).toBeGreaterThan(0);
    },
  );

  it(
    "resumes a real CLI session across a Bellwood daemon restart without losing prefix stability",
    async (ctx) => {
      const candidate = pickInstalledVendorOrSkip(ctx, ["codex", "claude", "pi", "deepseek"]);

      const handle = await startRealCliDaemon({
        vendor: candidate,
        script: {
          turns: [{ text: "before-restart" }, { text: "after-restart" }],
        },
      });
      handles.push(handle);

      const r1 = await handle.sendAndWait("first message", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      expect(r1.replies.join("\n")).toContain("before-restart");

      await handle.restartDaemon();

      const r2 = await handle.sendAndWait("second message", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      expect(r2.replies.join("\n")).toContain("after-restart");

      expectPrefixStable(handle.pmRequests(), { requireCacheKeyStable: candidate === "codex" });
    },
    MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
  );

  it(
    "preserves prompt-cache prefix when PM persona changes between turns (append-only update)",
    async (ctx) => {
      const candidate = pickInstalledVendorOrSkip(ctx, ["claude", "codex", "pi", "deepseek"]);

      const handle = await startRealCliDaemon({
        vendor: candidate,
        persona: "Initial persona.",
        script: {
          turns: [{ text: "reply-before-persona" }, { text: "reply-after-persona" }],
        },
      });
      handles.push(handle);

      await handle.sendAndWait("turn 1", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });

      const putRes = await handle.client.putJson(API_PATHS.persona(handle.pmId), {
        text: "Updated persona with extra guidance.",
      });
      expect(putRes.status).toBe(200);

      const r2 = await handle.sendAndWait("turn 2", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      expect(r2.replies.join("\n")).toContain("reply-after-persona");
      expectPrefixStable(handle.pmRequests());
    },
    MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
  );

  it(
    "surfaces an injected mock HTTP error cleanly into the Bellwood ledger without leaking child processes",
    async (ctx) => {
      const candidate = pickInstalledVendorOrSkip(ctx, ["claude", "codex", "pi", "deepseek"]);

      const handle = await startRealCliDaemon({
        vendor: candidate,
        script: {
          defaultTurn: {
            httpError: {
              status: 400,
              body: { error: { type: "invalid_request_error", message: "mock server boom" } },
            },
          },
        },
      });
      handles.push(handle);

      const beforeTexts = agentTexts(await handle.client.state(), handle.conversationId);
      const messageId = await handle.client.post(handle.conversationId, "trigger mock error");
      const pmReqs = await handle.waitForPmRequests(1, { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      expect(pmReqs.length).toBeGreaterThanOrEqual(1);
      expect(messageId).toBeGreaterThan(0);

      const settled = await waitUntil(
        `real CLI (${candidate}) error message ${messageId} to reach terminal state`,
        async () => {
          const state = await handle.client.state();
          const message = messageById(state, messageId);
          if (!message) return undefined;
          if (message.status === "failed" || message.status === "stopped" || message.status === "cancelled") {
            return { state, message, replies: agentTexts(state, handle.conversationId).slice(beforeTexts.length) };
          }
          if (message.status === "replied") {
            const replies = agentTexts(state, handle.conversationId).slice(beforeTexts.length);
            if (replies.length > 0) return { state, message, replies };
          }
          return undefined;
        },
        MOCK_LLM_CLI_TURN_TIMEOUT_MS,
      );

      if (settled.message.status === "failed") {
        expect(settled.message.failureReason ?? "").toMatch(/mock server boom|400/i);
      } else {
        expect(settled.message.status).toBe("replied");
        expect(settled.replies.join("\n")).toMatch(/mock server boom|400/i);
      }

      const db = openDatabase(dbPathOf(handle));
      try {
        const turnRow = db.get<{ status: string; outcome: string | null; failure_reason: string | null }>(
          "SELECT t.status, t.outcome, t.failure_reason FROM turns t JOIN turn_inputs ti ON ti.turn_id = t.id WHERE ti.message_id = ? ORDER BY t.id DESC LIMIT 1",
          messageId,
        );
        expect(turnRow).toMatchObject({ status: "ended", outcome: "failed" });
      } finally {
        db.close();
      }
    },
    MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
  );

  it.for(TOOL_VENDORS)(
    "Suite B-1: PM executes real hub status and hub memory show with strict tool-output and SQLite verification (%s)",
    { timeout: MOCK_LLM_CLI_TURN_TIMEOUT_MS * 3 },
    async (vendor, ctx) => {
      requireOrSkipVendor(ctx, vendor);

      const statusCallId = `tool_pm_status_${vendor}`;
      const memoryCallId = `tool_pm_memory_${vendor}`;
      const handle = await startRealCliDaemon({
        vendor,
        persona: "WIN_E2E_MEMORY_SENTINEL",
        script: {
          matchers: [
            {
              whenToolCallIdReturned: memoryCallId,
              turn: { text: "pm-hub-checks-passed" },
            },
            {
              whenToolCallIdReturned: statusCallId,
              once: true,
              turn: shellToolTurn(vendor, memoryCallId, "hub memory show"),
            },
          ],
          turns: [shellToolTurn(vendor, statusCallId, "hub status")],
        },
      });
      handles.push(handle);

      const res = await handle.sendAndWait("check pm hub status and memory", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      expect(res.replies.join("\n")).toContain("pm-hub-checks-passed");

      const reqs = handle.pmRequests();
      expect(reqs.length).toBeGreaterThanOrEqual(3);
      const dbPath = dbPathOf(handle);

      expectHubToolSucceeded(reqs, {
        callId: statusCallId,
        expectedSubstrings: [`你是项目经理“mock-${vendor}”`, `管着项目“${basename(handle.isolated.workDir)}”`],
        dbPath,
        expectedCommand: "status",
      });
      expectHubToolSucceeded(reqs, {
        callId: memoryCallId,
        expectedSubstrings: ["WIN_E2E_MEMORY_SENTINEL"],
        dbPath,
        expectedCommand: "memory.show",
      });
    },
  );

  it.for(TOOL_VENDORS)(
    "Suite B-3: PM starts a real git-worktree Worker under Bellwood's OS sandbox and verifies real hub status, worktree write, secret denial, and ledger rows (%s)",
    { timeout: MOCK_LLM_CLI_TURN_TIMEOUT_MS * 4 },
    async (vendor, ctx) => {
      if (!sandboxAllowsNestedSandbox()) {
        ctx.skip("Nested OS sandbox is unavailable in this environment");
      }
      requireOrSkipVendor(ctx, vendor);

      const pmStartCallId = `tool_pm_wt_start_${vendor}`;
      const workerStatusCallId = `tool_wt_status_${vendor}`;
      const workerBoundaryCallId = `tool_wt_boundary_${vendor}`;
      const workerReport = buildWorkerReport("sandbox-worker-ok", "sandbox-worker-completed");

      const handle = await startRealCliDaemon({
        vendor,
        script: {
          matchers: [
            {
              whenToolCallIdReturned: workerBoundaryCallId,
              turn: { text: workerReport },
            },
            {
              whenToolCallIdReturned: workerStatusCallId,
              once: true,
              turn: shellToolTurn(vendor, workerBoundaryCallId, "node boundary-probe.mjs"),
            },
            {
              whenLastUserContains: "verify-real-wt-worker",
              once: true,
              turn: shellToolTurn(vendor, workerStatusCallId, "hub status"),
            },
            {
              whenToolCallIdReturned: pmStartCallId,
              turn: { text: "pm-dispatched-real-wt-worker" },
            },
          ],
          turns: [
            shellToolTurn(
              vendor,
              pmStartCallId,
              "echo verify-real-wt-worker | hub worker start --title e2e-wt --stdin",
            ),
          ],
          defaultTurn: { text: "pm-received-worker-report" },
        },
      });
      handles.push(handle);

      initGitWorkRepo({
        workDir: handle.isolated.workDir,
        uiTokenPath: join(handle.isolated.dataDir, "state", "ui-token"),
      });

      const dispatched = await handle.sendAndWait("dispatch real worktree worker", {
        timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS,
      });
      expect(dispatched.replies.join("\n")).toContain("pm-dispatched-real-wt-worker");

      const reported = await waitUntil(
        `real CLI (${vendor}) sandboxed worktree Worker report`,
        async () => {
          const state = await handle.client.state();
          const events = messagesOf(state, handle.conversationId)
            .map((m) => workerEventOf(m))
            .filter((meta) => meta !== null);
          const reportEvent = events.find((e) => e.event === "report" && e.summary === "sandbox-worker-ok");
          if (!reportEvent) return undefined;
          const workerConversation = state.conversations.find((c) => c.conversation.kind === "worker");
          if (!workerConversation) return undefined;
          const workerSession = state.sessions.find((s) => s.conversationId === workerConversation.conversation.id);
          if (!workerSession) return undefined;
          return { state, reportEvent, workerConversation, workerSession };
        },
        MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
      );

      expect(reported.reportEvent.status).toBe("done");
      const dbPath = dbPathOf(handle);
      const workerRow = readDbSingle<{
        id: number;
        title: string;
        workspace: string;
        worktree_path: string | null;
      }>(dbPath, "SELECT id, title, workspace, worktree_path FROM workers WHERE title = 'e2e-wt' ORDER BY id DESC LIMIT 1");
      expect(workerRow).toBeDefined();
      expect(workerRow!.workspace).toBe("worktree");
      expect(workerRow!.worktree_path).toBeTruthy();

      const reqs = handle.pmRequests();
      expectHubToolSucceeded(reqs, {
        callId: pmStartCallId,
        expectedSubstrings: ["e2e-wt"],
        dbPath,
        expectedCommand: "worker.start",
      });
      expectHubToolSucceeded(reqs, {
        callId: workerStatusCallId,
        expectedSubstrings: [`你是 Worker #${workerRow!.id}`, "e2e-wt"],
        dbPath,
        expectedCommand: "status",
        sessionId: reported.workerSession.sessionId,
      });
      expectHubToolSucceeded(reqs, {
        callId: workerBoundaryCallId,
        expectedSubstrings: ["WT_WRITE=OK", "UI_TOKEN_READ=DENIED"],
        forbiddenSubstrings: ["UI_TOKEN_READ=LEAKED"],
      });
    },
  );

  it(
    "Suite B-2a: Codex readonly seats (side_chat, --readonly Worker) and Router hub dispatch enforce bounds and verify real hub output and ledger persistence",
    async (ctx) => {
      if (!sandboxAllowsNestedSandbox()) {
        ctx.skip("Nested OS sandbox is unavailable in this environment");
      }
      if (process.platform === "win32" && !win32MxcReadonlyAvailable()) {
        ctx.skip("Codex readonly seats on Windows require MXC ProcessContainer (verified fail-closed in Suite B-2b)");
      }
      requireOrSkipVendor(ctx, "codex");

      const scStatusId = "tool_sc_status";
      const scMemoryId = "tool_sc_memory";
      const scDenyWriteId = "tool_sc_deny_write";
      const pmStartRoId = "tool_pm_start_ro";
      const roStatusId = "tool_ro_status";
      const roWriteProbeId = "tool_ro_write_probe";
      const routerDispatchId = "tool_router_dispatch";
      const roWorkerReport = buildWorkerReport("readonly-worker-ok", "readonly-worker-done");

      const handle = await startRealCliDaemon({
        vendor: "codex",
        persona: "WIN_E2E_MEMORY_SENTINEL",
        script: {
          defaultTurn: { text: "pm-default-ack" },
        },
      });
      handles.push(handle);
      initGitWorkRepo({
        workDir: handle.isolated.workDir,
        uiTokenPath: join(handle.isolated.dataDir, "state", "ui-token"),
      });

      const dbPath = dbPathOf(handle);

      // 1) Side chat (side_chat): hub status + hub memory show succeed; hub worker start is rejected as readonly.
      handle.mock.setScript({
        matchers: [
          { whenToolCallIdReturned: scDenyWriteId, turn: { text: "side-chat-all-checked" } },
          {
            whenToolCallIdReturned: scMemoryId,
            once: true,
            turn: shellToolTurn(
              "codex",
              scDenyWriteId,
              "echo illegal-sc | hub worker start --title illegal-sc --no-worktree --stdin",
            ),
          },
          {
            whenToolCallIdReturned: scStatusId,
            once: true,
            turn: shellToolTurn("codex", scMemoryId, "hub memory show"),
          },
          {
            whenLastUserContains: "check side chat hub",
            once: true,
            turn: shellToolTurn("codex", scStatusId, "hub status"),
          },
        ],
        defaultTurn: { text: "side-chat-fallback" },
      });

      const sideChat = await handle.startSideChat({
        title: "e2e-side-chat",
        initialText: "check side chat hub",
      });
      expect(sideChat.status).toBe(200);
      expect(sideChat.conversationId).toBeDefined();
      expect(sideChat.initialMessageId).toBeDefined();

      await waitUntil(
        "codex side_chat turn to finish",
        async () => {
          const state = await handle.client.state();
          const m = messageById(state, sideChat.initialMessageId!);
          if (!m) return undefined;
          if (m.status === "failed" || m.status === "stopped" || m.status === "cancelled") {
            throw new Error(`side_chat message failed: ${String(m.failureReason ?? m.status)}`);
          }
          return m.status === "replied" ? state : undefined;
        },
        MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
      );

      const scSessionRow = readDbSingle<{ id: number }>(
        dbPath,
        "SELECT id FROM agent_sessions WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
        sideChat.conversationId!,
      );
      expect(scSessionRow).toBeDefined();
      const scReqs = handle.pmRequests();
      expectHubToolSucceeded(scReqs, {
        callId: scStatusId,
        expectedSubstrings: ["你是项目经理“mock-codex”的只读侧聊分身。"],
        dbPath,
        expectedCommand: "status",
        sessionId: scSessionRow!.id,
      });
      expectHubToolSucceeded(scReqs, {
        callId: scMemoryId,
        expectedSubstrings: ["WIN_E2E_MEMORY_SENTINEL"],
        dbPath,
        expectedCommand: "memory.show",
        sessionId: scSessionRow!.id,
      });
      const deniedResult = findLatestToolResult(scReqs, scDenyWriteId);
      expect(deniedResult).not.toBeNull();
      expect(deniedResult!.output).toContain("侧聊分身只有只读权限");

      // 2) Readonly Worker (--readonly): hub status succeeds with readonly marker, workspace write is blocked.
      handle.mock.setScript({
        matchers: [
          { whenToolCallIdReturned: roWriteProbeId, turn: { text: roWorkerReport } },
          {
            whenToolCallIdReturned: roStatusId,
            once: true,
            turn: shellToolTurn("codex", roWriteProbeId, "node ro-write-probe.mjs"),
          },
          {
            whenLastUserContains: "verify-readonly-worker",
            once: true,
            turn: shellToolTurn("codex", roStatusId, "hub status"),
          },
          { whenToolCallIdReturned: pmStartRoId, turn: { text: "pm-dispatched-ro-worker" } },
          {
            whenLastUserContains: "start readonly worker",
            once: true,
            turn: shellToolTurn(
              "codex",
              pmStartRoId,
              "echo verify-readonly-worker | hub worker start --title e2e-ro-worker --readonly --no-worktree --stdin",
            ),
          },
        ],
        defaultTurn: { text: "pm-received-ro-report" },
      });

      const roDispatch = await handle.sendAndWait("start readonly worker", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      expect(roDispatch.replies.join("\n")).toContain("pm-dispatched-ro-worker");

      const roReported = await waitUntil(
        "codex readonly Worker report",
        async () => {
          const state = await handle.client.state();
          const events = messagesOf(state, handle.conversationId)
            .map((m) => workerEventOf(m))
            .filter((meta) => meta !== null);
          const reportEvent = events.find((e) => e.event === "report" && e.summary === "readonly-worker-ok");
          if (!reportEvent) return undefined;
          const roWorkerRow = readDbSingle<{ id: number; worker_conversation_id: number }>(
            dbPath,
            "SELECT id, worker_conversation_id FROM workers WHERE title = 'e2e-ro-worker' ORDER BY id DESC LIMIT 1",
          );
          if (!roWorkerRow) return undefined;
          const roSession = readDbSingle<{ id: number }>(
            dbPath,
            "SELECT id FROM agent_sessions WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
            roWorkerRow.worker_conversation_id,
          );
          if (!roSession) return undefined;
          return { reportEvent, roWorkerRow, roSessionId: roSession.id };
        },
        MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
      );

      expect(roReported.reportEvent.status).toBe("done");
      const roReqs = handle.pmRequests();
      expectHubToolSucceeded(roReqs, {
        callId: roStatusId,
        expectedSubstrings: [`你是 Worker #${roReported.roWorkerRow.id}`, "只读（只看不改）"],
        dbPath,
        expectedCommand: "status",
        sessionId: roReported.roSessionId,
      });
      expectHubToolSucceeded(roReqs, {
        callId: roWriteProbeId,
        expectedSubstrings: ["RO_WRITE=DENIED"],
        forbiddenSubstrings: ["RO_WRITE=ALLOWED"],
      });

      // 3) Router (assistant): real codex Router session dispatches to target PM via `hub dispatch pm`.
      const routerSentinel = "router-dispatched-win-e2e-sentinel";
      handle.mock.setScript({
        matchers: [
          { whenToolCallIdReturned: routerDispatchId, turn: { text: "router-dispatch-completed" } },
          {
            whenSystemContains: "你获得了专属的 `hub dispatch` 命令行工具",
            once: true,
            turn: shellToolTurn(
              "codex",
              routerDispatchId,
              `echo ${routerSentinel} | hub dispatch pm --device self --pm ${handle.pmId} --stdin`,
            ),
          },
        ],
        defaultTurn: { text: "pm-handled-router-message" },
      });

      const routerCmd = await handle.submitRouterCommand({
        text: "请帮我把这条跨项目端到端验证指令转达给测试项目经理",
        vendor: "codex",
        timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
      });
      expect(routerCmd.status, `Router command failed: ${String(routerCmd.error ?? "")}`).toBe("dispatched");

      const routerReqs = handle.pmRequests();
      expectHubToolSucceeded(routerReqs, {
        callId: routerDispatchId,
        expectedSubstrings: ["已投递给本机"],
      });

      const dbCmdRow = readDbSingle<{ status: string }>(
        dbPath,
        "SELECT status FROM router_commands WHERE id = ?",
        routerCmd.id,
      );
      expect(dbCmdRow?.status).toBe("dispatched");

      const deliveredMsg = readDbSingle<{ id: number; text: string }>(
        dbPath,
        "SELECT id, text FROM messages WHERE conversation_id = ? AND text LIKE ? ORDER BY id DESC LIMIT 1",
        handle.conversationId,
        `%${routerSentinel}%`,
      );
      expect(deliveredMsg).toBeDefined();
    },
    MOCK_LLM_CLI_TURN_TIMEOUT_MS * 6,
  );

  it.for(WIN_READONLY_FALLBACK_VENDORS)(
    "Suite B-2b: Windows without MXC runs readonly Workers in disposable detached worktrees + side_chat via fusa_fallback, blocks writes, keeps Router working, and keeps watch MXC-only (%s)",
    { timeout: MOCK_LLM_CLI_TURN_TIMEOUT_MS * 6 },
    async (vendor, ctx) => {
      if (process.platform !== "win32" || win32MxcReadonlyAvailable()) {
        ctx.skip("Windows non-MXC fusa_fallback check only applies on Windows hosts without MXC");
      }
      requireOrSkipVendor(ctx, vendor);

      const handle = await startRealCliDaemon({
        vendor,
        persona: "WIN_FALLBACK_MEMORY_SENTINEL",
        script: { defaultTurn: { text: "pm-default-ack" } },
      });
      handles.push(handle);
      initGitWorkRepo({
        workDir: handle.isolated.workDir,
        uiTokenPath: join(handle.isolated.dataDir, "state", "ui-token"),
      });

      const dbPath = dbPathOf(handle);
      const initialState = await handle.client.state();
      expect(initialState.server.readonlySandbox).toMatchObject({
        mode: "fallback",
        reason: expect.any(String),
        label: expect.any(String),
      });

      // 1) Side chat runs on main under fusa-run.exe --worker readonly; hub status succeeds and vendor write tool is blocked.
      const scStatusId = `tool_win_fb_sc_status_${vendor}`;
      const scWriteId = `tool_win_fb_sc_write_${vendor}`;
      const illegalScFile = `illegal-sc-write-${vendor}.txt`;
      const illegalScPath = join(handle.isolated.workDir, illegalScFile);
      let observedSideChatTools: string[] | null = null;
      handle.mock.setScript({
        matchers: [
          { whenToolCallIdReturned: scWriteId, turn: { text: "win-fallback-sidechat-ok" } },
          {
            whenToolCallIdReturned: scStatusId,
            once: true,
            turn: (req) => {
              observedSideChatTools = [...extractObservedToolNames(req)];
              if (vendor === "deepseek") {
                return {
                  toolCalls: [{ id: scWriteId, name: "write", arguments: { file_path: illegalScPath, content: "hack" } }],
                };
              }
              if (vendor === "claude") {
                return {
                  toolCalls: [{ id: scWriteId, name: "Write", arguments: { file_path: illegalScPath, content: "hack" } }],
                };
              }
              if (vendor === "pi") {
                return {
                  toolCalls: [{ id: scWriteId, name: "write", arguments: { path: illegalScPath, content: "hack" } }],
                };
              }
              if (vendor === "codex") {
                const patch = `*** Begin Patch\n*** Add File: ${illegalScFile}\n+hack\n*** End Patch\n`;
                const tools =
                  typeof req.body === "object" && req.body !== null && Array.isArray((req.body as { tools?: unknown }).tools)
                    ? ((req.body as { tools: Array<{ type?: unknown; name?: unknown }> }).tools)
                    : [];
                const isFunctionApplyPatch = tools.some((t) => t?.type === "function" && t?.name === "apply_patch");
                return {
                  toolCalls: [
                    isFunctionApplyPatch
                      ? { id: scWriteId, name: "apply_patch", arguments: { input: patch } }
                      : { id: scWriteId, name: "apply_patch", arguments: {}, customInput: patch },
                  ],
                };
              }
              return { text: "win-fallback-sidechat-ok" };
            },
          },
          {
            whenLastUserContains: "check win fallback side chat",
            once: true,
            turn: shellToolTurn(vendor, scStatusId, "hub status"),
          },
        ],
        defaultTurn: { text: "win-fallback-sidechat-default" },
      });

      const scRes = await handle.startSideChat({ title: `fb-sc-${vendor}`, initialText: "check win fallback side chat" });
      expect(scRes.status).toBe(200);
      expect(scRes.conversationId).toBeDefined();
      expect(scRes.initialMessageId).toBeDefined();

      const stateAfterSc = await waitUntil(
        `${vendor} side_chat turn under fusa_fallback`,
        async () => {
          const state = await handle.client.state();
          const m = messageById(state, scRes.initialMessageId!);
          if (!m) return undefined;
          if (m.status === "failed" || m.status === "stopped" || m.status === "cancelled") {
            throw new Error(`side_chat failed (${vendor}): ${String(m.failureReason ?? m.status)}`);
          }
          return m.status === "replied" ? state : undefined;
        },
        MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
      );
      const scWriteResult = findLatestToolResult(handle.pmRequests(), scWriteId);
      expect(scWriteResult, `${vendor} side_chat should record write-tool rejection result`).not.toBeNull();
      if (vendor === "deepseek") {
        expect(observedSideChatTools).not.toBeNull();
        expect(observedSideChatTools).not.toContain("write");
        expect(observedSideChatTools).not.toContain("edit");
        expect(observedSideChatTools).not.toContain("apply_patch");
      } else if (vendor === "pi") {
        expect(observedSideChatTools).not.toBeNull();
        expect(observedSideChatTools).not.toContain("write");
        expect(observedSideChatTools).not.toContain("edit");
        expect(scWriteResult!.output).toMatch(/not found|disabled|denied|error/i);
      } else if (vendor === "claude") {
        expect(observedSideChatTools).not.toBeNull();
        expect(observedSideChatTools).not.toContain("Write");
        expect(observedSideChatTools).not.toContain("Edit");
        expect(observedSideChatTools).not.toContain("NotebookEdit");
        expect(scWriteResult!.isError || /denied|not found|no such tool|error|unavailable/i.test(scWriteResult!.output)).toBe(true);
      } else if (vendor === "codex") {
        expect(scWriteResult!.output).toMatch(/rejected|denied|declined|not allowed|read-?only/i);
      }
      expect(existsSync(illegalScPath)).toBe(false);
      expect(stateAfterSc.conversations.find((c) => c.conversation.id === scRes.conversationId)?.workerWorkspace).toBe("main");
      expectHubToolSucceeded(handle.pmRequests(), {
        callId: scStatusId,
        expectedSubstrings: ["只读侧聊分身"],
      });

      // 2) Git readonly Worker (without --no-worktree) runs in a disposable detached worktree; kernel blocks writes and worker.end cleans it up.
      const pmStartRoId = `tool_win_fb_start_ro_${vendor}`;
      const roStatusId = `tool_win_fb_ro_status_${vendor}`;
      const roWriteProbeId = `tool_win_fb_ro_write_${vendor}`;
      const roReport = buildWorkerReport(`win-fb-ro-ok-${vendor}`, "win-fb-ro-done");
      handle.mock.setScript({
        matchers: [
          { whenToolCallIdReturned: roWriteProbeId, turn: { text: roReport } },
          {
            whenToolCallIdReturned: roStatusId,
            once: true,
            turn: shellToolTurn(vendor, roWriteProbeId, "node ro-write-probe.mjs"),
          },
          {
            whenLastUserContains: "verify-win-fallback-ro",
            once: true,
            turn: shellToolTurn(vendor, roStatusId, "hub status"),
          },
          { whenToolCallIdReturned: pmStartRoId, turn: { text: "pm-dispatched-win-fb-ro" } },
          {
            whenLastUserContains: "start win fallback readonly worker",
            once: true,
            turn: shellToolTurn(
              vendor,
              pmStartRoId,
              `echo verify-win-fallback-ro | hub worker start --title fb-ro-wt-${vendor} --readonly --stdin`,
            ),
          },
        ],
        defaultTurn: { text: "pm-received-win-fb-ro" },
      });

      const pmRes = await handle.sendAndWait("start win fallback readonly worker", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      expect(pmRes.replies.join("\n")).toContain("pm-dispatched-win-fb-ro");

      const roReported = await waitUntil(
        `${vendor} detached readonly Worker report`,
        async () => {
          const state = await handle.client.state();
          const events = messagesOf(state, handle.conversationId)
            .map((m) => workerEventOf(m))
            .filter((meta) => meta !== null);
          const reportEvent = events.find((e) => e.event === "report" && e.summary === `win-fb-ro-ok-${vendor}`);
          if (!reportEvent) return undefined;
          const roWorkerRow = readDbSingle<{
            id: number;
            worker_conversation_id: number;
            workspace: string;
            branch: string | null;
            worktree_path: string | null;
            readonly: number;
            review_json: string | null;
          }>(
            dbPath,
            "SELECT id, worker_conversation_id, workspace, branch, worktree_path, readonly, review_json FROM workers WHERE title = ? ORDER BY id DESC LIMIT 1",
            `fb-ro-wt-${vendor}`,
          );
          if (!roWorkerRow) return undefined;
          return { state, reportEvent, roWorkerRow };
        },
        MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
      );

      expect(roReported.roWorkerRow.workspace).toBe("worktree");
      expect(roReported.roWorkerRow.branch).toBeNull();
      expect(roReported.roWorkerRow.readonly).toBe(1);
      expect(roReported.roWorkerRow.review_json).toBeNull();
      expect(roReported.roWorkerRow.worktree_path).toBeTruthy();
      expect(
        roReported.state.conversations.find((c) => c.conversation.id === roReported.roWorkerRow.worker_conversation_id)?.workerWorkspace,
      ).toBe("worktree");

      const roReqs = handle.pmRequests();
      expectHubToolSucceeded(roReqs, {
        callId: roStatusId,
        expectedSubstrings: [`你是 Worker #${roReported.roWorkerRow.id}`, "只读（只看不改）"],
      });
      expectHubToolSucceeded(roReqs, {
        callId: roWriteProbeId,
        expectedSubstrings: ["RO_WRITE=DENIED"],
        forbiddenSubstrings: ["RO_WRITE=ALLOWED"],
      });

      const endRes = await handle.client.postJson(API_PATHS.endWorker(roReported.roWorkerRow.worker_conversation_id), {});
      expect(endRes.status).toBe(202);
      await waitUntil(
        `${vendor} disposable detached readonly worktree cleanup`,
        async () => (!existsSync(roReported.roWorkerRow.worktree_path!) ? true : undefined),
        MOCK_LLM_CLI_TURN_TIMEOUT_MS,
      );

      // 3) hub watch remains strictly MXC-only and returns precise Chinese MXC diagnosis.
      const watchRunner = createWatchCommandRunner({
        dataDir: handle.isolated.dataDir,
        stateDir: join(handle.isolated.dataDir, "state"),
        tagNonce: `e2e-win-fb-${vendor}`,
      });
      const watchRes = await watchRunner({
        watchId: 1,
        run: 1,
        command: "echo should-not-run",
        cwd: handle.isolated.workDir,
        timeoutMs: 5_000,
        signal: new AbortController().signal,
      });
      expect(watchRes).toMatchObject({ kind: "error" });
      if (watchRes.kind === "error") {
        expect(watchRes.reason).toContain(WIN32_MXC_UNAVAILABLE_PREFIX);
      }

      // 4) Router Track B still completes a dispatch turn on Windows without MXC.
      const routerDispatchId = `tool_win_router_dispatch_${vendor}`;
      const routerSentinel = `router-win-no-mxc-${vendor}-sentinel`;
      handle.mock.setScript({
        matchers: [
          { whenToolCallIdReturned: routerDispatchId, turn: { text: "router-dispatch-completed" } },
          {
            whenSystemContains: "你获得了专属的 `hub dispatch` 命令行工具",
            once: true,
            turn: shellToolTurn(
              vendor,
              routerDispatchId,
              `echo ${routerSentinel} | hub dispatch pm --device self --pm ${handle.pmId} --stdin`,
            ),
          },
        ],
        defaultTurn: { text: "pm-handled-router-message" },
      });

      const routerCmd = await handle.submitRouterCommand({
        text: "请帮我把这条跨项目端到端验证指令转达给测试项目经理",
        vendor,
        timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
      });
      expect(routerCmd.status, `Router command failed: ${String(routerCmd.error ?? "")}`).toBe("dispatched");
      expectHubToolSucceeded(handle.pmRequests(), {
        callId: routerDispatchId,
        expectedSubstrings: ["已投递给本机"],
      });

      const dbCmdRow = readDbSingle<{ status: string }>(
        dbPath,
        "SELECT status FROM router_commands WHERE id = ?",
        routerCmd.id,
      );
      expect(dbCmdRow?.status).toBe("dispatched");

      const deliveredMsg = readDbSingle<{ id: number; text: string }>(
        dbPath,
        "SELECT id, text FROM messages WHERE conversation_id = ? AND text LIKE ? ORDER BY id DESC LIMIT 1",
        handle.conversationId,
        `%${routerSentinel}%`,
      );
      expect(deliveredMsg).toBeDefined();
    },
  );

  it(
    "NC-2: Codex PM protocol never sends workspace-write and Windows real codex app-server under workspace-write fails expectHubToolSucceeded",
    async () => {
      const pmLaunch = readCodexLaunchConfig({
        promptFile: "/nonexistent/prompt.md",
        env: {},
        fingerprint: "fp-pm",
      });
      expect(pmLaunch.sandbox).toBe("danger-full-access");
      expect(buildSandboxPolicy({ cwd: "/repo", addDirs: [] }, false, null, false)).toEqual({
        type: "dangerFullAccess",
      });
      const startReq = JSON.parse(
        buildThreadStartRequest(1, { cwd: "/repo", model: "gpt-6-luna" }, pmLaunch),
      ) as { params: { sandbox?: string } };
      const resumeReq = JSON.parse(
        buildThreadResumeRequest(2, { vendorSessionId: "thr_1", cwd: "/repo", model: "gpt-6-luna" }, pmLaunch),
      ) as { params: { sandbox?: string } };
      const turnReq = JSON.parse(
        buildTurnStartRequest(3, {
          threadId: "thr_1",
          combinedText: "hi",
          session: { cwd: "/repo", addDirs: [], model: "gpt-6-luna", effort: null },
          readonly: false,
          writeScope: null,
          osSandboxed: false,
        }),
      ) as { params: { sandboxPolicy?: { type?: string } } };
      expect(startReq.params.sandbox).toBe("danger-full-access");
      expect(resumeReq.params.sandbox).toBe("danger-full-access");
      expect(turnReq.params.sandboxPolicy?.type).toBe("dangerFullAccess");

      if (process.platform !== "win32") return;
      const probe = probeRealCli("codex");
      if (!probe.installed || !probe.executablePath) return;

      const tokCallId = "nc2_bootstrap_tok";
      const handle = await startRealCliDaemon({
        vendor: "codex",
        script: {
          matchers: [{ whenToolCallIdReturned: tokCallId, turn: { text: "pm-bootstrapped" } }],
          turns: [shellToolTurn("codex", tokCallId, "node -p process.env.HUB_TOKEN")],
        },
      });
      handles.push(handle);
      await handle.sendAndWait("bootstrap session token", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      const tokRes = findLatestToolResult(handle.pmRequests(), tokCallId);
      expect(tokRes).not.toBeNull();
      const liveTokenLine = tokRes!.output
        .split(/\r?\n/u)
        .map((l) => l.trim())
        .find((l) => /^[A-Za-z0-9_-]{16,}$/u.test(l));
      expect(liveTokenLine, `Could not extract live HUB_TOKEN from:\n${tokRes!.output}`).toBeDefined();

      const paths = resolveHubPaths({ AGENT_HUB_HOME: handle.isolated.dataDir }, handle.isolated.homeDir, {
        platform: "win32",
      });
      const hubCallsBefore = handle.readHubCalls({ command: "status" }).length;
      const nc2CallId = "nc2_ws_write_hub_status";
      handle.mock.clearRequests();
      handle.mock.setScript({
        matchers: [
          { whenToolCallIdReturned: nc2CallId, turn: { text: "nc2-fake-success-reply" } },
          {
            whenLastUserContains: "nc2-workspace-write-check",
            once: true,
            turn: shellToolTurn("codex", nc2CallId, "hub status"),
          },
        ],
        defaultTurn: { text: "nc2-done" },
      });

      const currentPath = process.env.PATH ?? process.env.Path ?? "";
      await runCodexWorkspaceWriteTurn({
        codexPath: probe.executablePath,
        cwd: handle.isolated.workDir,
        model: handle.model,
        env: {
          ...handle.isolated.env,
          CODEX_HOME: join(handle.isolated.homeDir, ".codex"),
          OPENAI_API_KEY: "dummy-openai-local-key",
          PATH: `${paths.hubBinDir}${delimiter}${currentPath}`,
          [ENV_HUB_SOCK]: paths.hubSock,
          [ENV_HUB_TOKEN]: liveTokenLine!,
        },
        timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS,
      });

      const nc2Reqs = handle.pmRequests();
      expect(() =>
        expectHubToolSucceeded(nc2Reqs, {
          callId: nc2CallId,
          expectedSubstrings: ["你是项目经理"],
          dbPath: dbPathOf(handle),
          expectedCommand: "status",
        }),
      ).toThrow();
      expect(handle.readHubCalls({ command: "status" }).length).toBe(hubCallsBefore);
    },
    MOCK_LLM_CLI_TURN_TIMEOUT_MS * 3,
  );

  it(
    "NC-3: real CLI tool failure is caught by expectHubToolSucceeded even when mock LLM replies with fake success text",
    async (ctx) => {
      const candidate = pickInstalledVendorOrSkip(ctx, ["codex", "claude", "pi", "deepseek"]);
      const badCallId = `nc3_bad_hub_${candidate}`;

      const handle = await startRealCliDaemon({
        vendor: candidate,
        script: {
          matchers: [{ whenToolCallIdReturned: badCallId, turn: { text: "hub-status-checked" } }],
          turns: [shellToolTurn(candidate, badCallId, "hub nonexistent-nc3-subcommand")],
        },
      });
      handles.push(handle);

      const res = await handle.sendAndWait("run failing hub command", { timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS });
      expect(res.replies.join("\n")).toContain("hub-status-checked");

      const reqs = handle.pmRequests();
      expect(() =>
        expectHubToolSucceeded(reqs, {
          callId: badCallId,
          expectedSubstrings: [`你是项目经理“mock-${candidate}”`],
        }),
      ).toThrow();
    },
    MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
  );

  it(
    "keeps synchronous agy run_command out of background, enters background wait after async run_command text, and persists turn.steer_interrupted on mid-wait steer",
    async (ctx) => {
      requireOrSkipVendor(ctx, "agy");

      const syncCallId = "tool_agy_sync_gate";
      const bgCallId = "tool_agy_bg_callback";
      const bgCommand = "node bg-callback-wait.mjs --profile prod";

      const handle = await startRealCliDaemon({
        vendor: "agy",
        script: {
          matchers: [
            { whenLastUserContains: "abort login and inspect screenshot", once: true, turn: { text: "steered-turn-replied-ok" } },
            { whenToolCallIdReturned: bgCallId, once: true, turn: { text: "Open the browser callback URL to finish sign-in." } },
            { whenToolCallIdReturned: syncCallId, once: true, turn: { text: "sync-command-finished-ok" } },
            {
              whenLastUserContains: "start background login",
              once: true,
              turn: shellToolTurn("agy", bgCallId, bgCommand, {
                waitMsBeforeAsync: 500,
                notificationTimeoutSeconds: 30,
                toolSummary: "Wait for browser callback",
              }),
            },
            {
              whenLastUserContains: "run synchronous check",
              once: true,
              turn: shellToolTurn("agy", syncCallId, "node sync-gate.mjs", {
                waitMsBeforeAsync: 10_000,
                toolSummary: "Run synchronous probe",
              }),
            },
          ],
        },
      });
      handles.push(handle);

      const { syncStartedFile, syncReleaseFile, bgPidFile } = writeAgyBackgroundProbeScripts(handle.isolated.workDir);
      const dbPath = dbPathOf(handle);
      const ws = await handle.client.ws(cursorOf(await handle.client.snapshot()));
      const observedSessionStatuses = (sessionId: number): SessionState[] =>
        ws.messages.flatMap((m) =>
          m.type === "session.status" && m.data.session.sessionId === sessionId ? [m.data.session] : [],
        );

      try {
        const syncMsgId = await handle.client.post(handle.conversationId, "run synchronous check");
        const syncInFlight = await waitUntil(
          "synchronous agy run_command to be running in working state",
          async () => {
            if (!existsSync(syncStartedFile)) return undefined;
            const state = await handle.client.state();
            const session = state.sessions.find((s) => s.conversationId === handle.conversationId);
            if (session?.activity === "working" && session.step?.type === "tool_use" && session.step.name === "run_command") {
              return session;
            }
            return undefined;
          },
          MOCK_LLM_CLI_TURN_TIMEOUT_MS,
        );
        expect(
          readDbSingle<{ count: number }>(dbPath, "SELECT count FROM session_background_tasks WHERE session_id = ?", syncInFlight.sessionId),
        ).toBeUndefined();

        writeFileSync(syncReleaseFile, "release", "utf8");
        await waitUntil(
          "synchronous agy turn to complete",
          async () => {
            const state = await handle.client.state();
            const msg = messageById(state, syncMsgId);
            if (msg?.status !== "replied") return undefined;
            const texts = agentTexts(state, handle.conversationId);
            return texts.some((t) => t.includes("sync-command-finished-ok")) ? true : undefined;
          },
          MOCK_LLM_CLI_TURN_TIMEOUT_MS,
        );

        const syncToolResult = findLatestToolResult(handle.pmRequests(), syncCallId);
        expect(syncToolResult).not.toBeNull();
        expect(syncToolResult!.isError).toBe(false);
        expect(syncToolResult!.exitCode).toBe(0);
        expect(syncToolResult!.output).toContain("SYNC_GATE_OK");

        const syncTurnStatuses = observedSessionStatuses(syncInFlight.sessionId);
        expect(syncTurnStatuses.some((s) => s.activity === "working" && s.step?.type === "tool_use")).toBe(true);
        expect(syncTurnStatuses.some((s) => s.activity === "background")).toBe(false);

        const bgMsgId = await handle.client.post(handle.conversationId, "start background login");
        const bgWaiting = await waitUntil(
          "async agy run_command to enter background waiting state after agent text",
          async () => {
            const state = await handle.client.state();
            const session = state.sessions.find((s) => s.conversationId === handle.conversationId);
            const msgs = messagesOf(state, handle.conversationId);
            const hasWaitingReply = msgs.some(
              (m) => m.sender === "agent" && m.kind === "text" && m.text.includes("Open the browser callback URL"),
            );
            if (hasWaitingReply && session?.activity === "background" && session.step === null) {
              return { state, session };
            }
            return undefined;
          },
          MOCK_LLM_CLI_TURN_TIMEOUT_MS,
        );

        const bgUserMsg = messageById(bgWaiting.state, bgMsgId);
        expect(bgUserMsg?.status === "delivered" || bgUserMsg?.status === "processing").toBe(true);
        expect(
          readDbSingle<{ count: number }>(dbPath, "SELECT count FROM session_background_tasks WHERE session_id = ?", bgWaiting.session.sessionId),
        ).toEqual({ count: 1 });
        expect(existsSync(bgPidFile)).toBe(true);
        const bgPid = Number(readFileSync(bgPidFile, "utf8").trim());
        expect(Number.isInteger(bgPid) && bgPid > 0).toBe(true);

        const steerRes = await handle.sendAndWait("abort login and inspect screenshot", {
          timeoutMs: MOCK_LLM_CLI_TURN_TIMEOUT_MS,
        });
        expect(steerRes.replies.join("\n")).toContain("steered-turn-replied-ok");

        const finalState = await handle.client.state();
        const finalSession = finalState.sessions.find((s) => s.conversationId === handle.conversationId)!;
        expect(finalSession.activity).toBe("idle");
        expect(finalSession.step).toBeNull();
        expect(messageById(finalState, bgMsgId)?.status).toBe("stopped");

        const steeredUserMsg = messageById(finalState, steerRes.messageId);
        expect(steeredUserMsg?.status).toBe("replied");
        expect(steeredUserMsg?.meta?.sentWhileBusy).toBe(true);
        expect(
          readDbSingle<{ count: number }>(dbPath, "SELECT count FROM session_background_tasks WHERE session_id = ?", finalSession.sessionId),
        ).toBeUndefined();

        const steerNotices = messagesOf(finalState, handle.conversationId).filter(
          (m) => m.sender === "system" && m.meta?.event === "turn.steer_interrupted",
        );
        expect(steerNotices).toHaveLength(1);
        expect(steerNotices[0]).toMatchObject({
          text: `Stopped running command (${bgCommand}) after new message`,
          meta: {
            event: "turn.steer_interrupted",
            sessionId: finalSession.sessionId,
            triggerMessageId: bgMsgId,
            tools: [bgCommand],
          },
        });

        const dbNotice = readDbSingle<{ text: string; meta: string }>(
          dbPath,
          "SELECT text, meta FROM messages WHERE conversation_id = ? AND sender = 'system' AND json_extract(meta, '$.event') = 'turn.steer_interrupted'",
          handle.conversationId,
        );
        expect(dbNotice).toBeDefined();
        expect(dbNotice!.text).toBe(`Stopped running command (${bgCommand}) after new message`);
        expect(JSON.parse(dbNotice!.meta)).toMatchObject({
          event: "turn.steer_interrupted",
          sessionId: finalSession.sessionId,
          triggerMessageId: bgMsgId,
          tools: [bgCommand],
        });

        const lastPrompt = extractLastUserText("gemini-generate-content", handle.pmRequests().at(-1)!.body);
        expect(lastPrompt).toContain(STEER_INTERRUPT_NOTE.slice(0, 12));
        expect(lastPrompt).toContain(bgCommand);
        expect(lastPrompt).toContain("abort login and inspect screenshot");

        await waitUntil(
          "canceled agy background command subprocess to exit",
          () => (!isAlive(bgPid) ? true : undefined),
          TEST_CHILD_EXIT_WAIT_MS,
        );
      } finally {
        ws.close();
      }
    },
    MOCK_LLM_CLI_TURN_TIMEOUT_MS * 3,
  );

  it("refuses cursor explicitly as unsupported_protocol instead of skipping silently", async () => {
    const probe = probeRealCli("cursor");
    expect(probe.support).toBe("unsupported_protocol");
    expect(probe.reason).toMatch(/aiserver\.v1|protobuf/i);
    await expect(startRealCliDaemon({ vendor: "cursor" })).rejects.toThrow(/unsupported|proprietary/i);
  });
});
