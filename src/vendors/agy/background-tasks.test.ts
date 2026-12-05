import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolCallUpdate } from "@agentclientprotocol/sdk/unstable";
import { readJsonLog } from "../../../test/append-log.ts";
import { wrapScriptAsPlatformCli } from "../../../test/fake-cli-shim.ts";
import { MemorySessionStore } from "../../daemon/driver/test-helpers.ts";
import {
  BACKGROUND_TASK_ID_MAX_CHARS,
  EMPTY_TOKEN_USAGE,
  STEER_INTERRUPT_NOTE,
  type AgentSessionRow,
  type DriverEvent,
  type LaunchFiles,
  type SessionId,
} from "../../shared/index.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "../_common/acp/fixtures/fake-acp-agent.ts";
import { createAgyAcpDriver, extractAgyBackgroundTaskAction } from "./acp-config.ts";

const FAKE_ACP_AGENT = fileURLToPath(new URL("../_common/acp/fixtures/fake-acp-agent.ts", import.meta.url));
let nextSessionId = 950;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function makeAgyHarness(script: FakeAcpScript, interruptGraceMs = 2_000) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-bg-test-")));
  const cwd = join(dir, "workspace");
  const homeDir = join(dir, "home");
  const stateDir = join(dir, "state");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const scriptFile = join(dir, "script.json");
  const logFile = join(dir, "acp.jsonl");
  const promptFile = join(dir, "prompt.md");
  writeFileSync(scriptFile, JSON.stringify(script), "utf8");
  writeFileSync(promptFile, "Follow rules.", "utf8");

  const store = new MemorySessionStore();
  const row: AgentSessionRow = {
    id: ++nextSessionId as SessionId,
    role: "pm",
    conversationId: 1,
    pmId: 1,
    workerId: null,
    vendor: "agy",
    vendorSessionId: "",
    cwd,
    addDirs: [],
    generation: 1,
    model: null,
    effort: null,
    pid: null,
    status: "idle",
    hasCompletedTurn: false,
    lastEventAt: null,
    rateLimit: null,
    usage: { ...EMPTY_TOKEN_USAGE },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  store.add(row);

  const driver = createAgyAcpDriver({
    executablePath: wrapScriptAsPlatformCli(FAKE_ACP_AGENT, dir, "fake-agy"),
    homeDir,
    store,
    idleCloseMs: 60_000,
    interruptGraceMs,
    startTimeoutMs: 10_000,
    shutdownGraceMs: 3_000,
    log: () => {},
    prepareLaunch: async (session): Promise<LaunchFiles> => {
      const tmpDir = join(dir, "tmp", String(session.id));
      mkdirSync(tmpDir, { recursive: true });
      return {
        promptFile,
        tmpDir,
        fingerprint: "fp-agy",
        env: {
          FAKE_ACP_SCRIPT: scriptFile,
          FAKE_ACP_LOG: logFile,
          FAKE_ACP_STATE: stateDir,
        },
      };
    },
  });

  const events: DriverEvent[] = [];
  driver.onEvent((_id, ev) => events.push(ev));

  const waitFor = <T extends DriverEvent["type"]>(
    type: T,
    pred: (e: Extract<DriverEvent, { type: T }>) => boolean = () => true,
    count = 1,
  ): Promise<Extract<DriverEvent, { type: T }>> =>
    new Promise((resolve, reject) => {
      const find = () =>
        events.filter((e): e is Extract<DriverEvent, { type: typeof type }> => e.type === type && pred(e as never));
      const existing = find();
      if (existing.length >= count) {
        resolve(existing[count - 1]!);
        return;
      }
      const timer = setTimeout(() => {
        unsub();
        reject(new Error(`Timed out waiting for ${type} #${count}`));
      }, 10_000);
      const unsub = driver.onEvent((_id, ev) => {
        if (ev.type !== type) return;
        const matched = find();
        if (matched.length >= count) {
          clearTimeout(timer);
          unsub();
          resolve(matched[count - 1]!);
        }
      });
    });

  cleanups.push(async () => {
    await driver.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    driver,
    row,
    events,
    waitFor,
    prompts: () =>
      readJsonLog<FakeAcpLogEntry>(logFile)
        .filter((e) => e.event === "session/prompt")
        .map((e) => (e.blocks as string[]).join("\n")),
  };
}

describe("extractAgyBackgroundTaskAction", () => {
  it("detects run_command background receipts from content blocks and rawOutput, preferring redacted CommandLine over toolSummary", () => {
    const fromContent = extractAgyBackgroundTaskAction({
      toolName: "run_command",
      input: { CommandLine: "aws login\n--token=ghp_12345678901234567890123456", toolSummary: "AWS login" },
      toolCall: {
        toolCallId: "tc-1",
        status: "completed",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Tool is running as a background task with task id: conv-1/task-25\nTask logs are available.",
            },
          },
        ],
      } as ToolCallUpdate,
    });
    expect(fromContent).toEqual({
      kind: "add",
      id: "conv-1/task-25",
      label: "aws login --token=***",
    });

    const fromRawOutputObj = extractAgyBackgroundTaskAction({
      toolName: "run_command",
      input: { toolSummary: "Wait for browser login" },
      toolCall: {
        toolCallId: "tc-2",
        status: "completed",
        rawOutput: { output: "Tool is running as a background task with task id: bg-456." },
      } as ToolCallUpdate,
    });
    expect(fromRawOutputObj).toEqual({
      kind: "add",
      id: "bg-456",
      label: "Wait for browser login",
    });

    const fromRawOutputString = extractAgyBackgroundTaskAction({
      toolName: "run_command",
      input: {},
      toolCall: {
        toolCallId: "tc-3",
        title: "aws sso login",
        status: "completed",
        rawOutput: "Tool is running as a background task with task id: bg-789",
      } as ToolCallUpdate,
    });
    expect(fromRawOutputString).toEqual({
      kind: "add",
      id: "bg-789",
      label: "aws sso login",
    });
  });

  it("removes a background task only when manage_task kill completes", () => {
    expect(
      extractAgyBackgroundTaskAction({
        toolName: "manage_task",
        input: { Action: "kill", TaskId: "conv-1/task-25" },
        toolCall: { toolCallId: "tc-k1", status: "completed" } as ToolCallUpdate,
      }),
    ).toEqual({ kind: "remove", id: "conv-1/task-25" });

    expect(
      extractAgyBackgroundTaskAction({
        toolName: "manage_task",
        input: { Action: "kill", TaskId: "conv-1/task-25" },
        toolCall: { toolCallId: "tc-k2", status: "failed" } as ToolCallUpdate,
      }),
    ).toBeNull();

    expect(
      extractAgyBackgroundTaskAction({
        toolName: "default_api:manage_task",
        input: { Action: "kill", TaskId: "conv-1/task-25" },
        toolCall: { toolCallId: "tc-k3", status: "completed" } as ToolCallUpdate,
      }),
    ).toEqual({ kind: "remove", id: "conv-1/task-25" });

    expect(
      extractAgyBackgroundTaskAction({
        toolName: "manage_task",
        input: { Action: "status", TaskId: "conv-1/task-25" },
        toolCall: {
          toolCallId: "tc-s1",
          status: "completed",
          rawOutput: "Tool is running as a background task with task id: conv-1/task-25",
        } as ToolCallUpdate,
      }),
    ).toBeNull();

    expect(
      extractAgyBackgroundTaskAction({
        toolName: "default_api:manage_task",
        input: { Action: "status", TaskId: "conv-1/task-25" },
        toolCall: {
          toolCallId: "tc-s2",
          status: "completed",
          rawOutput: "Tool is running as a background task with task id: conv-1/task-25",
        } as ToolCallUpdate,
      }),
    ).toBeNull();
  });

  it("allows optional built-in prefix on run_command while rejecting all non-run_command and MCP tools even with receipt text", () => {
    for (const toolName of [
      "read_file",
      "default_api:read_file",
      "view_file",
      "grep_search",
      "write_file",
      "bash",
      "shell",
      "call_mcp_tool",
      "mcp__shell__run_command",
      "mcp_shell_run_command",
      "mcp:shell/run_command",
      "mcp:run_command",
      "MCP:run_command",
    ]) {
      expect(
        extractAgyBackgroundTaskAction({
          toolName,
          input: { CommandLine: "aws login", Path: "/repo/acp-config.ts" },
          toolCall: {
            toolCallId: `tc-reject-${toolName}`,
            status: "completed",
            rawOutput: "Tool is running as a background task with task id: fake-from-non-run-command",
          } as ToolCallUpdate,
        }),
        `expected ${toolName} to return null`,
      ).toBeNull();
    }

    expect(
      extractAgyBackgroundTaskAction({
        toolName: "mcp__shell__manage_task",
        input: { Action: "kill", TaskId: "conv-1/task-25" },
        toolCall: { toolCallId: "tc-mcp-kill", status: "completed" } as ToolCallUpdate,
      }),
    ).toBeNull();

    expect(
      extractAgyBackgroundTaskAction({
        toolName: "default_api:run_command",
        input: {},
        toolCall: {
          toolCallId: "tc-prefixed-ok",
          status: "completed",
          rawOutput: "Tool is running as a background task with task id: bg-prefixed-1",
        } as ToolCallUpdate,
      }),
    ).toEqual({
      kind: "add",
      id: "bg-prefixed-1",
      label: "run_command",
    });
  });

  it("rejects synchronously exited run_command with numeric exit_code or exitCode while keeping null exit_code", () => {
    for (const rawOutput of [
      { output: "Tool is running as a background task with task id: fake-exit-0", exit_code: 0 },
      { output: "Tool is running as a background task with task id: fake-exit-1", exit_code: 1 },
      { stdout: "Tool is running as a background task with task id: fake-camel", exitCode: 0 },
      { result: { output: "Tool is running as a background task with task id: fake-nested", exitCode: 127 } },
    ]) {
      expect(
        extractAgyBackgroundTaskAction({
          toolName: "run_command",
          input: { CommandLine: "echo receipt" },
          toolCall: {
            toolCallId: "tc-sync-num",
            status: "completed",
            rawOutput,
          } as ToolCallUpdate,
        }),
      ).toBeNull();
    }

    expect(
      extractAgyBackgroundTaskAction({
        toolName: "run_command",
        input: { CommandLine: "aws login" },
        toolCall: {
          toolCallId: "tc-async-null-code",
          status: "completed",
          rawOutput: { output: "Tool is running as a background task with task id: bg-null-code", exit_code: null },
        } as ToolCallUpdate,
      }),
    ).toEqual({
      kind: "add",
      id: "bg-null-code",
      label: "aws login",
    });
  });

  it("rejects synchronously exited run_command whose output starts with Command exited with code", () => {
    for (const text of [
      "Command exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: fake-cmd-0",
      "  Command exited with code 1.\n\nCommand output:\nTool is running as a background task with task id: fake-cmd-1",
      "Created At: 2026-12-05T12:00:00+08:00\nCommand exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: fake-created",
      "Created At: 2026-12-05T12:00:00+08:00\nCompleted At: 2026-12-05T12:00:01+08:00\nCommand exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: fake-completed",
    ]) {
      expect(
        extractAgyBackgroundTaskAction({
          toolName: "run_command",
          input: { CommandLine: "git grep background" },
          toolCall: {
            toolCallId: "tc-sync-text",
            status: "completed",
            rawOutput: text,
          } as ToolCallUpdate,
        }),
      ).toBeNull();
    }

    expect(
      extractAgyBackgroundTaskAction({
        toolName: "run_command",
        input: { CommandLine: "printf receipt" },
        toolCall: {
          toolCallId: "tc-sync-split",
          status: "completed",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text: "Created At: 2026-12-05T12:00:00+08:00\nCommand exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: fake-split",
              },
            },
          ],
          rawOutput: { stdout: "Tool is running as a background task with task id: fake-split" },
        } as ToolCallUpdate,
      }),
    ).toBeNull();
  });

  it("anchors receipt matching to output head with optional single-line Created At header and rejects mid-body matches", () => {
    expect(
      extractAgyBackgroundTaskAction({
        toolName: "run_command",
        input: { CommandLine: "aws login" },
        toolCall: {
          toolCallId: "tc-head-created",
          status: "completed",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text: "  Created At: 2026-12-05T12:00:00+08:00\r\nTool is running as a background task with task id: conv-9/task-8\r\nTask logs are available.",
              },
            },
          ],
        } as ToolCallUpdate,
      }),
    ).toEqual({
      kind: "add",
      id: "conv-9/task-8",
      label: "aws login",
    });

    for (const text of [
      "Log: Tool is running as a background task with task id: fake-inline",
      "Starting server...\nTool is running as a background task with task id: fake-line2",
      "Created At: 2026-12-05T12:00:00+08:00\nStarting server...\nTool is running as a background task with task id: fake-line3",
      "Created At: 2026-12-05T12:00:00Z\nCreated At: 2026-12-05T12:00:01Z\nTool is running as a background task with task id: fake-dup-created",
      "Created At: 2026-12-05T12:00:00Z\nCompleted At: 2026-12-05T12:00:01Z\nTool is running as a background task with task id: fake-completed-meta",
      "Tool is running as a background task with task id: not really a task id",
    ]) {
      expect(
        extractAgyBackgroundTaskAction({
          toolName: "run_command",
          input: { CommandLine: "cat log.txt" },
          toolCall: {
            toolCallId: "tc-mid-body",
            status: "completed",
            rawOutput: text,
          } as ToolCallUpdate,
        }),
      ).toBeNull();
    }

    const overlongId = "x".repeat(BACKGROUND_TASK_ID_MAX_CHARS + 1);
    expect(
      extractAgyBackgroundTaskAction({
        toolName: "run_command",
        input: { CommandLine: "aws login" },
        toolCall: {
          toolCallId: "tc-overlong",
          status: "completed",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text: `Tool is running as a background task with task id: ${overlongId}`,
              },
            },
          ],
          rawOutput: "Tool is running as a background task with task id: bg-fallback-should-not-win",
        } as ToolCallUpdate,
      }),
    ).toBeNull();
  });
});

describe("agy ACP driver background task integration", () => {
  it("emits background.changed on async run_command, removes on manage_task kill, and clears remaining tasks on turn end", async () => {
    const h = makeAgyHarness({
      turns: [
        {
          toolCalls: [
            {
              toolCallId: "tc-bg-1",
              name: "run_command",
              title: "aws login",
              rawInput: { CommandLine: "aws login", toolSummary: "AWS login" },
              resultContent: [
                { type: "content", content: { type: "text", text: "Tool is running as a background task with task id: task-1" } },
              ],
            },
            {
              toolCallId: "tc-bg-2",
              name: "run_command",
              title: "dev server",
              rawInput: { CommandLine: "npm run dev" },
              rawOutput: { output: "Tool is running as a background task with task id: task-2" },
            },
            {
              toolCallId: "tc-kill-1",
              name: "manage_task",
              title: "manage_task",
              rawInput: { Action: "kill", TaskId: "task-1" },
              rawOutput: "killed",
            },
          ],
          textChunks: ["done"],
        },
      ],
    });

    await h.driver.send(h.row.id, { messageIds: [201 as never], source: "user", text: "start tasks" });
    await h.waitFor("turn.ended");

    const bgEvents = h.events.filter((e): e is Extract<DriverEvent, { type: "background.changed" }> => e.type === "background.changed");
    expect(bgEvents.map((e) => ({ count: e.count, labels: (e.tasks ?? []).map((t) => t.label) }))).toEqual([
      { count: 1, labels: ["aws login"] },
      { count: 2, labels: ["aws login", "npm run dev"] },
      { count: 1, labels: ["npm run dev"] },
      { count: 0, labels: [] },
    ]);
  });

  it("reports running agy background tasks in interruptedTools and clears them on steer cancel", async () => {
    const h = makeAgyHarness({
      turns: [
        {
          waitForCancel: true,
          toolCalls: [
            {
              toolCallId: "tc-bg-steer",
              name: "run_command",
              title: "aws login",
              rawInput: { CommandLine: "aws login --profile prod" },
              resultContent: [
                { type: "content", content: { type: "text", text: "Tool is running as a background task with task id: bg-steer-1" } },
              ],
            },
          ],
          textChunks: ["Please finish login in browser."],
        },
        { textChunks: ["Got your screenshot."] },
      ],
    });

    await h.driver.send(h.row.id, { messageIds: [211 as never], source: "user", text: "run aws login" });
    await h.waitFor("background.changed", (e) => e.count === 1);
    const flushed = await h.waitFor("agent.text", (e) => e.text.includes("Please finish login in browser."));
    expect(flushed.text).toBe("Please finish login in browser.");

    await h.driver.send(h.row.id, { messageIds: [212 as never], source: "user", text: "look at this screenshot", interruptIfBusy: true });

    const turn1 = await h.waitFor("turn.ended", () => true, 1);
    expect(turn1.supersededBySteer).toBe(true);
    expect(turn1.interruptedTools).toEqual(["aws login --profile prod"]);

    const bgZero = await h.waitFor("background.changed", (e) => e.count === 0);
    expect(bgZero.tasks).toEqual([]);

    await h.waitFor("turn.ended", () => true, 2);
    expect(h.prompts()[1]).toContain("aws login --profile prod");
  });

  it("reports running agy background tasks in session.exited and emits count 0 on SIGINT escalation", async () => {
    const h = makeAgyHarness(
      {
        globalTurnCounter: true,
        resumeCapability: true,
        turns: [
          {
            waitForCancel: true,
            ignoreCancel: true,
            toolCalls: [
              {
                toolCallId: "tc-bg-exit",
                name: "run_command",
                title: "aws login",
                rawInput: { CommandLine: "aws login" },
                rawOutput: "Tool is running as a background task with task id: bg-exit-1",
              },
            ],
          },
          { textChunks: ["respawned"] },
        ],
      },
      100,
    );

    await h.driver.send(h.row.id, { messageIds: [221 as never], source: "user", text: "login" });
    await h.waitFor("background.changed", (e) => e.count === 1);

    await h.driver.send(h.row.id, { messageIds: [222 as never], source: "user", text: "interrupt", interruptIfBusy: true });

    const exited = await h.waitFor("session.exited");
    expect(exited.supersededBySteer).toBe(true);
    expect(exited.interruptedTools).toEqual(["aws login"]);
    expect(h.events.some((e) => e.type === "background.changed" && e.count === 0)).toBe(true);

    await h.waitFor("turn.ended", (e) => e.messageIds.includes(222 as never));
    expect(h.prompts()[1]).toContain("aws login");
  });

  it("ignores receipt text inside read_file, synchronously exited run_command, and non-kill manage_task on steer cancel", async () => {
    const h = makeAgyHarness({
      turns: [
        {
          waitForCancel: true,
          toolCalls: [
            {
              toolCallId: "tc-fp-read",
              name: "read_file",
              title: "read acp-config.ts",
              rawInput: { Path: "/repo/src/vendors/agy/acp-config.ts" },
              rawOutput: "Tool is running as a background task with task id: fake-read-1",
            },
            {
              toolCallId: "tc-fp-sync",
              name: "run_command",
              title: "git grep receipt",
              rawInput: { CommandLine: "git grep 'Tool is running' src/" },
              rawOutput: {
                output: "Command exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: fake-grep-1",
                exit_code: 0,
              },
              resultContent: [
                {
                  type: "content",
                  content: {
                    type: "text",
                    text: "Created At: 2026-12-05T12:00:00+08:00\nCommand exited with code 0.\n\nCommand output:\nTool is running as a background task with task id: fake-grep-1",
                  },
                },
              ],
            },
            {
              toolCallId: "tc-fp-status",
              name: "default_api:manage_task",
              title: "manage_task status",
              rawInput: { Action: "status", TaskId: "task-99" },
              rawOutput: "Tool is running as a background task with task id: task-99",
            },
          ],
          textChunks: ["Finished inspecting files."],
        },
        { textChunks: ["Continuing cleanly."] },
      ],
    });

    await h.driver.send(h.row.id, { messageIds: [231 as never], source: "user", text: "inspect code" });
    await h.waitFor("agent.text_delta", (e) => e.delta.includes("Finished inspecting files."));

    expect(h.events.filter((e) => e.type === "background.changed")).toEqual([]);

    await h.driver.send(h.row.id, { messageIds: [232 as never], source: "user", text: "new instructions", interruptIfBusy: true });

    const turn1 = await h.waitFor("turn.ended", () => true, 1);
    expect(turn1.supersededBySteer).toBe(true);
    expect(turn1).not.toHaveProperty("interruptedTools");

    await h.waitFor("turn.ended", () => true, 2);
    const secondPrompt = h.prompts()[1]!;
    expect(secondPrompt).toContain(STEER_INTERRUPT_NOTE);
    expect(secondPrompt).not.toContain("read_file");
    expect(secondPrompt).not.toContain("git grep");
    expect(secondPrompt).not.toContain("manage_task");
  });
});
