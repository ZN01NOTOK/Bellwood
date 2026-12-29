import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readJsonLog } from "../../../test/append-log.ts";
import { wrapScriptAsPlatformCli } from "../../../test/fake-cli-shim.ts";
import { createLedger } from "../../daemon/ledger/index.ts";
import { createSessionStore } from "../../daemon/store/index.ts";
import { openTestDb } from "../../daemon/store/test-helpers.ts";
import {
  BACKGROUND_TASK_ID_MAX_CHARS,
  STEER_INTERRUPT_NOTE,
  type DriverEvent,
  type LaunchFiles,
  type SessionState,
} from "../../shared/index.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "../_common/acp/fixtures/fake-acp-agent.ts";
import { createAgyAcpDriver, isAgyBackgroundCommandTool } from "./acp-config.ts";

const FAKE_ACP_AGENT = fileURLToPath(new URL("../_common/acp/fixtures/fake-acp-agent.ts", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
let clientSeq = 0;

afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

function makeAgyHarness(script: FakeAcpScript, interruptGraceMs = 2_000) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-bg-test-")));
  const cwd = join(dir, "workspace");
  const homeDir = join(dir, "home");
  const stateDir = join(dir, "state");
  const pmHomeRoot = join(dir, "pm-home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(pmHomeRoot, { recursive: true });

  const scriptFile = join(dir, "script.json");
  const logFile = join(dir, "acp.jsonl");
  const promptFile = join(dir, "prompt.md");
  writeFileSync(scriptFile, JSON.stringify(script), "utf8");
  writeFileSync(promptFile, "Follow rules.", "utf8");

  const dataHome = join(dir, "data-home");
  mkdirSync(dataHome, { recursive: true });
  const db = openTestDb();
  const ledger = createLedger(db, { pmHomeRoot, dataHome });
  const created = ledger.createPm({ name: "PM", persona: "", vendor: "agy", folder: cwd });
  const store = createSessionStore(db);
  const row = store.get(created.sessionId)!;
  const conversationId = created.conversation.id;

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
  const stateWaiters = new Set<() => void>();
  driver.onEvent((sid, ev) => {
    events.push(ev);
    ledger.applyDriverEvent(sid, ev);
    for (const notify of stateWaiters) notify();
  });

  const sessionState = (): SessionState =>
    ledger.snapshot().sessions.find((s) => s.sessionId === row.id)!;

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
      }, 4_000);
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

  const waitForSession = (pred: (s: SessionState) => boolean): Promise<SessionState> =>
    new Promise((resolve, reject) => {
      const cur = sessionState();
      if (pred(cur)) {
        resolve(cur);
        return;
      }
      const check = () => {
        const next = sessionState();
        if (pred(next)) {
          clearTimeout(timer);
          stateWaiters.delete(check);
          resolve(next);
        }
      };
      const timer = setTimeout(() => {
        stateWaiters.delete(check);
        reject(new Error(`Timed out waiting for session state (current: ${JSON.stringify(sessionState())})`));
      }, 4_000);
      stateWaiters.add(check);
    });

  const sendUser = async (text: string, interruptIfBusy = false) => {
    const { messageId } = ledger.postUserMessage({
      conversationId,
      clientId: `c-${++clientSeq}`,
      text,
    });
    await driver.send(row.id, {
      messageIds: [messageId],
      source: "user",
      text,
      ...(interruptIfBusy ? { interruptIfBusy: true } : {}),
    });
    return messageId;
  };

  const steerNotices = () =>
    ledger
      .messagesBefore(conversationId, Number.MAX_SAFE_INTEGER)
      .messages.filter((m) => m.sender === "system" && m.meta?.event === "turn.steer_interrupted");

  cleanups.push(async () => {
    await driver.shutdown();
    ledger.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir,
    driver,
    row,
    events,
    sessionState,
    waitFor,
    waitForSession,
    sendUser,
    steerNotices,
    prompts: () =>
      readJsonLog<FakeAcpLogEntry>(logFile)
        .filter((e) => e.event === "session/prompt")
        .map((e) => (e.blocks as string[]).join("\n")),
  };
}

describe("isAgyBackgroundCommandTool", () => {
  it("accepts built-in run_command and non-MCP API prefixes while rejecting MCP and other tools", () => {
    for (const allowed of ["run_command", "  run_command  ", "default_api:run_command", "antigravity:run_command"]) {
      expect(isAgyBackgroundCommandTool(allowed), allowed).toBe(true);
    }
    for (const rejected of [
      "",
      "manage_task",
      "default_api:manage_task",
      "read_file",
      "default_api:read_file",
      "write_file",
      "bash",
      "shell",
      "call_mcp_tool",
      "mcp__shell__run_command",
      "mcp_shell_run_command",
      "mcp_shell:run_command",
      "mcp:shell/run_command",
      "mcp:run_command",
      "MCP:run_command",
      "mcp.shell:run_command",
      "mcp/run_command",
      ":run_command",
      "a:b:run_command",
      "run_command_extra",
    ]) {
      expect(isAgyBackgroundCommandTool(rejected), rejected).toBe(false);
    }
  });
});

describe("agy 1.5.24 ACP wire lifecycle for background run_command", () => {
  it("promotes open run_command on agent_message_chunk, flushes waiting text to background state, and clears on completed update without duplicate tool_result", async () => {
    const gateDir = realpathSync(mkdtempSync(join(tmpdir(), "agy-gate-")));
    cleanups.push(async () => rmSync(gateDir, { recursive: true, force: true }));
    const gateFile = join(gateDir, "finish-cmd");

    const h = makeAgyHarness({
      turns: [
        {
          wireEvents: [
            { kind: "usage_update", used: 16202, size: 1048576 },
            {
              kind: "tool_call",
              toolCallId: "call_12495419196489120969",
              name: "run_command",
              toolKind: "execute",
              title: "sleep 6 && echo BG_OK",
              rawInput: {
                CommandLine: "sleep 6 && echo BG_OK\n--token=ghp_12345678901234567890123456",
                NotificationTimeoutSeconds: 15,
                WaitMsBeforeAsync: 500,
                toolSummary: "Sleep and echo BG_OK",
              },
            },
            { kind: "message_chunk", text: "WAITING" },
            { kind: "usage_update", used: 16442, size: 1048576 },
            { kind: "wait_gate", file: gateFile },
            {
              kind: "tool_call_update",
              toolCallId: "call_12495419196489120969",
              name: "run_command",
              toolKind: "execute",
              title: "sleep 6 && echo BG_OK",
              status: "completed",
              rawOutput: {
                output: "Duration: 6s\nCommand exited with code 0.\n\nCommand output:\nBG_OK\r\n",
                exit_code: 0,
              },
              content: [
                {
                  type: "content",
                  content: { type: "text", text: "Duration: 6s\nCommand exited with code 0.\n\nCommand output:\nBG_OK\r\n" },
                },
              ],
            },
            { kind: "message_chunk", text: "\n\nThe background command has finished with exit code 0." },
            { kind: "usage_update", used: 18177, size: 1048576 },
          ],
        },
      ],
    });

    await h.sendUser("run sleep");
    const promoted = await h.waitFor("background.changed", (e) => e.count === 1);
    expect(promoted.tasks).toEqual([
      expect.objectContaining({
        id: "call_12495419196489120969",
        label: "sleep 6 && echo BG_OK --token=***",
      }),
    ]);

    const flushed = await h.waitFor("agent.text", (e) => e.text === "WAITING");
    expect(flushed.text).toBe("WAITING");
    const bgState = await h.waitForSession((s) => s.activity === "background");
    expect(bgState.step).toBeNull();
    expect(bgState.toolActivity).toMatchObject({ background: 1, total: 0, items: [{ fact: { action: "command" }, background: true }] });

    writeFileSync(gateFile, "ok", "utf8");
    await h.waitFor("turn.ended");

    const bgEvents = h.events.filter((e): e is Extract<DriverEvent, { type: "background.changed" }> => e.type === "background.changed");
    expect(bgEvents.map((e) => ({ count: e.count, labels: (e.tasks ?? []).map((t) => t.label) }))).toEqual([
      { count: 1, labels: ["sleep 6 && echo BG_OK --token=***"] },
      { count: 0, labels: [] },
    ]);

    const toolResults = h.events.filter((e): e is Extract<DriverEvent, { type: "agent.tool_result" }> => e.type === "agent.tool_result");
    expect(toolResults).toHaveLength(1);
    await h.waitForSession((s) => s.activity === "idle");
  });

  it("promotes open default_api:run_command on agent_thought_chunk and returns to background state on silent usage_update instead of sticking on Thinking", async () => {
    const gateDir = realpathSync(mkdtempSync(join(tmpdir(), "agy-thought-gate-")));
    cleanups.push(async () => rmSync(gateDir, { recursive: true, force: true }));
    const gateFile = join(gateDir, "finish-thought");

    const h = makeAgyHarness({
      turns: [
        {
          wireEvents: [
            { kind: "usage_update", used: 12000 },
            {
              kind: "tool_call",
              toolCallId: "tc-thought-bg",
              name: "default_api:run_command",
              title: "aws login",
              rawInput: { toolSummary: "Wait for browser login" },
            },
            { kind: "thought_chunk", text: "Waiting silently for browser OAuth callback." },
            { kind: "usage_update", used: 12350 },
            { kind: "wait_gate", file: gateFile },
            {
              kind: "tool_call_update",
              toolCallId: "tc-thought-bg",
              name: "default_api:run_command",
              status: "completed",
              rawOutput: { output: "Logged in", exit_code: 0 },
            },
            { kind: "message_chunk", text: "Signed in." },
          ],
        },
      ],
    });

    await h.sendUser("aws login");
    await h.waitFor("background.changed", (e) => e.count === 1);
    const waitingState = await h.waitForSession((s) => s.activity === "background");
    expect(waitingState.step).toBeNull();

    writeFileSync(gateFile, "ok", "utf8");
    await h.waitFor("turn.ended");

    const bgEvents = h.events.filter((e): e is Extract<DriverEvent, { type: "background.changed" }> => e.type === "background.changed");
    expect(bgEvents.map((e) => ({ count: e.count, labels: (e.tasks ?? []).map((t) => t.label) }))).toEqual([
      { count: 1, labels: ["Wait for browser login"] },
      { count: 0, labels: [] },
    ]);
  });

  it("promotes open run_command on rising usage_update only when usageAtStart is known and truncates overlong toolCallId consistently", async () => {
    const gateDir = realpathSync(mkdtempSync(join(tmpdir(), "agy-usage-gate-")));
    cleanups.push(async () => rmSync(gateDir, { recursive: true, force: true }));
    const gateFile = join(gateDir, "finish-usage");
    const overlongCallId = `call_${"x".repeat(BACKGROUND_TASK_ID_MAX_CHARS + 20)}`;

    const h = makeAgyHarness({
      turns: [
        {
          wireEvents: [
            {
              kind: "tool_call",
              toolCallId: "tc-no-prior-usage",
              name: "run_command",
              title: "sync cmd without prior usage",
              rawInput: { CommandLine: "echo first" },
            },
            { kind: "usage_update", used: 10000 },
            {
              kind: "tool_call_update",
              toolCallId: "tc-no-prior-usage",
              status: "completed",
              rawOutput: { output: "first", exit_code: 0 },
            },
            {
              kind: "tool_call",
              toolCallId: overlongCallId,
              name: "run_command",
              title: "aws sso login",
              rawInput: {},
            },
            { kind: "usage_update", used: 10000 },
            { kind: "usage_update", used: 10450 },
            { kind: "wait_gate", file: gateFile },
            {
              kind: "tool_call_update",
              toolCallId: overlongCallId,
              status: "completed",
              rawOutput: { output: "sso ok", exit_code: 0 },
            },
            { kind: "message_chunk", text: "SSO complete." },
          ],
        },
      ],
    });

    await h.sendUser("run sso");
    const promoted = await h.waitFor("background.changed", (e) => e.count === 1);
    expect(promoted.tasks).toHaveLength(1);
    expect(promoted.tasks![0]!.id.length).toBeLessThanOrEqual(BACKGROUND_TASK_ID_MAX_CHARS);
    expect(promoted.tasks![0]!.label).toBe("aws sso login");

    const waitingState = await h.waitForSession((s) => s.activity === "background");
    expect(waitingState.step).toBeNull();

    writeFileSync(gateFile, "ok", "utf8");
    await h.waitFor("turn.ended");

    const bgEvents = h.events.filter((e): e is Extract<DriverEvent, { type: "background.changed" }> => e.type === "background.changed");
    expect(bgEvents.map((e) => e.count)).toEqual([1, 0]);
  });

  it("never promotes synchronous run_command (even containing receipt text), parallel run_commands, pending run_command, non-run_command tools, or MCP tools", async () => {
    const h = makeAgyHarness({
      turns: [
        {
          wireEvents: [
            { kind: "usage_update", used: 15000 },
            {
              kind: "tool_call",
              toolCallId: "sync-receipt",
              name: "run_command",
              title: "echo receipt",
              rawInput: { CommandLine: "echo fake receipt" },
            },
            {
              kind: "tool_call_update",
              toolCallId: "sync-receipt",
              status: "completed",
              rawOutput: "Tool is running as a background task with task id: fake-sync-receipt",
            },
            {
              kind: "tool_call",
              toolCallId: "parallel-1",
              name: "run_command",
              title: "parallel 1",
              rawInput: { CommandLine: "echo p1" },
            },
            {
              kind: "tool_call",
              toolCallId: "parallel-2",
              name: "run_command",
              title: "parallel 2",
              rawInput: { CommandLine: "echo p2" },
            },
            {
              kind: "tool_call_update",
              toolCallId: "parallel-1",
              status: "completed",
              rawOutput: { output: "p1", exit_code: 0 },
            },
            {
              kind: "tool_call_update",
              toolCallId: "parallel-2",
              status: "completed",
              rawOutput: { output: "p2", exit_code: 0 },
            },
            {
              kind: "tool_call",
              toolCallId: "pending-cmd",
              name: "run_command",
              title: "pending permission",
              status: "pending",
              rawInput: { CommandLine: "rm -rf /tmp/x" },
            },
            {
              kind: "tool_call",
              toolCallId: "open-read",
              name: "read_file",
              title: "read file",
              rawInput: { Path: "/repo/a.ts" },
            },
            {
              kind: "tool_call",
              toolCallId: "open-mcp-1",
              name: "mcp__shell__run_command",
              title: "mcp shell",
              rawInput: { CommandLine: "aws login" },
            },
            {
              kind: "tool_call",
              toolCallId: "open-mcp-2",
              name: "mcp:run_command",
              title: "mcp colon",
              rawInput: { CommandLine: "aws login" },
            },
            { kind: "message_chunk", text: "Inspected everything." },
            { kind: "usage_update", used: 15900 },
          ],
        },
      ],
    });

    await h.sendUser("check tools");
    await h.waitFor("turn.ended");

    expect(h.events.filter((e) => e.type === "background.changed")).toEqual([]);
  });

  it("reports deduplicated interruptedTools and persists turn.steer_interrupted when steered during background wait (with and without failOnCancel)", async () => {
    for (const failOnCancel of [false, true]) {
      const h = makeAgyHarness({
        turns: [
          {
            waitForCancel: true,
            wireEvents: [
              { kind: "usage_update", used: 16202 },
              {
                kind: "tool_call",
                toolCallId: "tc-bg-steer",
                name: "run_command",
                title: "aws login",
                rawInput: { CommandLine: "aws login --profile prod" },
                failOnCancel,
              },
              { kind: "message_chunk", text: "Please finish login in browser." },
              { kind: "usage_update", used: 16442 },
            ],
          },
          { textChunks: ["Got your screenshot."] },
        ],
      });

      await h.sendUser("run aws login");
      await h.waitFor("background.changed", (e) => e.count === 1);
      await h.waitForSession((s) => s.activity === "background");

      await h.sendUser("look at this screenshot", true);

      const turn1 = await h.waitFor("turn.ended", () => true, 1);
      expect(turn1.supersededBySteer).toBe(true);
      expect(turn1.interruptedTools).toEqual(["aws login --profile prod"]);

      const bgZero = await h.waitFor("background.changed", (e) => e.count === 0);
      expect(bgZero.tasks).toEqual([]);

      await h.waitFor("turn.ended", () => true, 2);
      expect(h.prompts()[1]).toContain(STEER_INTERRUPT_NOTE.slice(0, 10));
      expect(h.prompts()[1]).toContain("aws login --profile prod");
      expect(h.steerNotices()).toMatchObject([
        {
          text: "Stopped running command (aws login --profile prod) after new message",
          meta: { event: "turn.steer_interrupted", tools: ["aws login --profile prod"] },
        },
      ]);
    }
  });

  it("reports running background command in session.exited and clears background count on SIGINT escalation", async () => {
    const h = makeAgyHarness(
      {
        globalTurnCounter: true,
        resumeCapability: true,
        turns: [
          {
            waitForCancel: true,
            ignoreCancel: true,
            wireEvents: [
              { kind: "usage_update", used: 16202 },
              {
                kind: "tool_call",
                toolCallId: "tc-bg-exit",
                name: "run_command",
                title: "aws login",
                rawInput: { CommandLine: "aws login" },
              },
              { kind: "message_chunk", text: "Waiting in browser." },
              { kind: "usage_update", used: 16442 },
            ],
          },
          { textChunks: ["respawned"] },
        ],
      },
      100,
    );

    await h.sendUser("login");
    await h.waitFor("background.changed", (e) => e.count === 1);

    const msg2 = await h.sendUser("interrupt", true);

    const exited = await h.waitFor("session.exited");
    expect(exited.supersededBySteer).toBe(true);
    expect(exited.interruptedTools).toEqual(["aws login"]);
    expect(h.events.some((e) => e.type === "background.changed" && e.count === 0)).toBe(true);

    await h.waitFor("turn.ended", (e) => e.messageIds.includes(msg2));
    expect(h.prompts()[1]).toContain("aws login");
    expect(h.steerNotices()).toMatchObject([
      {
        text: "Stopped running command (aws login) after new message",
        meta: { event: "turn.steer_interrupted", tools: ["aws login"] },
      },
    ]);
  });

  it("tracks multiple concurrent background commands and removes each independently as completed or failed updates arrive", async () => {
    const h = makeAgyHarness({
      turns: [
        {
          wireEvents: [
            { kind: "usage_update", used: 14000 },
            {
              kind: "tool_call",
              toolCallId: "bg-a",
              name: "run_command",
              title: "aws login",
              rawInput: { CommandLine: "aws login" },
            },
            { kind: "message_chunk", text: "Started first." },
            { kind: "usage_update", used: 14200 },
            {
              kind: "tool_call",
              toolCallId: "bg-b",
              name: "run_command",
              title: "dev server",
              rawInput: { CommandLine: "npm run dev" },
            },
            { kind: "message_chunk", text: "Started second." },
            { kind: "usage_update", used: 14400 },
            {
              kind: "tool_call_update",
              toolCallId: "bg-a",
              status: "in_progress",
              rawOutput: "still running",
            },
            {
              kind: "tool_call_update",
              toolCallId: "bg-a",
              status: "failed",
              rawOutput: "killed",
            },
            { kind: "message_chunk", text: "First stopped, second still running." },
          ],
        },
      ],
    });

    await h.sendUser("start two");
    await h.waitFor("turn.ended");

    const bgEvents = h.events.filter((e): e is Extract<DriverEvent, { type: "background.changed" }> => e.type === "background.changed");
    expect(bgEvents.map((e) => ({ count: e.count, labels: (e.tasks ?? []).map((t) => t.label) }))).toEqual([
      { count: 1, labels: ["aws login"] },
      { count: 2, labels: ["aws login", "npm run dev"] },
      { count: 1, labels: ["npm run dev"] },
      { count: 0, labels: [] },
    ]);
  });
});
