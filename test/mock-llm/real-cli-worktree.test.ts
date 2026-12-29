import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { win32MxcReadonlyAvailable } from "../../src/daemon/driver/write-scope.ts";
import { createTriggerLauncher } from "../../src/daemon/triggers/launch.ts";
import { API_PATHS, WIN32_MXC_UNAVAILABLE_PREFIX, workerEventOf, type AgentVendor } from "../../src/shared/index.ts";
import { messageById, messagesOf, waitUntil } from "../e2e/harness.ts";
import { sandboxAllowsNestedSandbox } from "../sandbox-probes.ts";
import { expectWorkerReport, initGitWorkRepo, shellToolTurn } from "./e2e-helpers.ts";
import { startRealCliDaemon } from "./harness.ts";
import { MOCK_LLM_CLI_TURN_TIMEOUT_MS } from "./limits.ts";
import { TOOL_VENDORS, dbPathOf, readDbSingle, registerRealCliCleanup, requireOrSkipVendor } from "./real-cli-fixture.ts";
import { expectHubToolSucceeded, extractObservedToolNames, findLatestToolResult } from "./server.ts";

const handles = registerRealCliCleanup();
const WIN_READONLY_FALLBACK_VENDORS: readonly AgentVendor[] = ["codex", "pi", "claude", "deepseek"];

describe("real vendor CLI + local mock LLM through real Bellwood daemon", () => {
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
      const workerReport = "sandbox-worker-ok";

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
          const reportEvent = events.find((e) => e.event === "report" && e.summary === workerReport);
          if (!reportEvent) return undefined;
          const workerConversation = state.conversations.find((c) => c.conversation.kind === "worker");
          if (!workerConversation) return undefined;
          const workerSession = state.sessions.find((s) => s.conversationId === workerConversation.conversation.id);
          if (!workerSession) return undefined;
          return { state, reportEvent, workerConversation, workerSession };
        },
        MOCK_LLM_CLI_TURN_TIMEOUT_MS * 2,
      );

      const dbPath = dbPathOf(handle);
      const workerRow = readDbSingle<{
        id: number;
        title: string;
        worker_conversation_id: number;
        workspace: string;
        worktree_path: string | null;
      }>(dbPath, "SELECT id, title, worker_conversation_id, workspace, worktree_path FROM workers WHERE title = 'e2e-wt' ORDER BY id DESC LIMIT 1");
      expect(workerRow).toBeDefined();
      expectWorkerReport(dbPath, reported.reportEvent, workerRow!, workerReport, false);
      expect(reported.workerConversation.conversation.id).toBe(workerRow!.worker_conversation_id);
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
      const roReport = `win-fb-ro-ok-${vendor}`;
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
          const reportEvent = events.find((e) => e.event === "report" && e.summary === roReport);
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

      expectWorkerReport(dbPath, roReported.reportEvent, roReported.roWorkerRow, roReport, true);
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

      // 3) Trigger commands remain strictly MXC-only and return the precise Chinese MXC diagnosis.
      const launchTrigger = createTriggerLauncher({
        dataDir: handle.isolated.dataDir,
        stateDir: join(handle.isolated.dataDir, "state"),
        tagNonce: `e2e-win-fb-${vendor}`,
      });
      await expect(launchTrigger({
        id: 1,
        command: "echo should-not-run",
        cwd: handle.isolated.workDir,
        signal: new AbortController().signal,
        onLine: () => {},
      })).rejects.toThrow(WIN32_MXC_UNAVAILABLE_PREFIX);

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
});
