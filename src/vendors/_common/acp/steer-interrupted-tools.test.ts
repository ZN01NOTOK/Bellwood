import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readJsonLog } from "../../../../test/append-log.ts";
import { wrapScriptAsPlatformCli } from "../../../../test/fake-cli-shim.ts";
import { MemorySessionStore } from "../../../daemon/driver/test-helpers.ts";
import {
  AGENT_VENDORS,
  EMPTY_TOKEN_USAGE,
  STEER_INTERRUPTED_TOOLS_MAX,
  STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS,
  STEER_INTERRUPT_NOTE,
  steerInterruptNote,
  type AgentSessionRow,
  type DriverEvent,
  type LaunchFiles,
  type SessionId,
} from "../../../shared/index.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "./fixtures/fake-acp-agent.ts";
import { createAcpDriver, type AcpDriverOptions, type AcpSessionDriver } from "./index.ts";

const FAKE_ACP_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.ts", import.meta.url));
const TEST_VENDOR = AGENT_VENDORS[0]!;
let nextSessionId = 900;

interface Harness {
  driver: AcpSessionDriver;
  row: AgentSessionRow;
  events: DriverEvent[];
  waitFor<T extends DriverEvent["type"]>(
    type: T,
    pred?: (e: Extract<DriverEvent, { type: T }>) => boolean,
    count?: number,
  ): Promise<Extract<DriverEvent, { type: T }>>;
  prompts(): string[];
  cleanup(): Promise<void>;
}

const activeHarnesses: Harness[] = [];

afterEach(async () => {
  for (const h of activeHarnesses.splice(0)) await h.cleanup();
});

function makeHarness(script: FakeAcpScript, driverOptions: Partial<AcpDriverOptions> = {}): Harness {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "acp-steer-tools-")));
  const cwd = join(dir, "workspace");
  const stateDir = join(dir, "state");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const scriptFile = join(dir, "script.json");
  const logFile = join(dir, "fake-acp.jsonl");
  const promptFile = join(dir, "prompt.md");
  writeFileSync(scriptFile, JSON.stringify(script), "utf8");
  writeFileSync(promptFile, "Follow hub rules.", "utf8");

  const store = new MemorySessionStore();
  const row: AgentSessionRow = {
    id: ++nextSessionId as SessionId,
    role: "pm",
    conversationId: 1,
    pmId: 1,
    workerId: null,
    vendor: TEST_VENDOR,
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

  const driver = createAcpDriver(
    {
      vendor: TEST_VENDOR,
      launchArgs: ["--acp-test-mode"],
      continuation: { mode: "auto" },
      session: { systemPromptInjection: "first_turn_new_session" },
    },
    {
      executablePath: wrapScriptAsPlatformCli(FAKE_ACP_AGENT, dir, "fake-acp-agent"),
      store,
      idleCloseMs: 60_000,
      interruptGraceMs: 2_000,
      startTimeoutMs: 10_000,
      shutdownGraceMs: 3_000,
      log: () => {},
      prepareLaunch: async (session): Promise<LaunchFiles> => {
        const tmpDir = join(dir, "tmp", String(session.id));
        mkdirSync(tmpDir, { recursive: true });
        return {
          promptFile,
          tmpDir,
          fingerprint: "fp-1",
          env: {
            FAKE_ACP_SCRIPT: scriptFile,
            FAKE_ACP_LOG: logFile,
            FAKE_ACP_STATE: stateDir,
          },
        };
      },
      ...driverOptions,
    },
  );

  const events: DriverEvent[] = [];
  driver.onEvent((_id, ev) => events.push(ev));

  const waitFor: Harness["waitFor"] = (type, pred = () => true, count = 1) =>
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

  const harness: Harness = {
    driver,
    row,
    events,
    waitFor,
    prompts: () =>
      readJsonLog<FakeAcpLogEntry>(logFile)
        .filter((e) => e.event === "session/prompt")
        .map((e) => (e.blocks as string[]).join("\n")),
    cleanup: async () => {
      await driver.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

describe("ACP steer interrupted tools capture", () => {
  it("captures open tool commands on normal cancel, redacts secrets, folds lines, deduplicates, and caps count/length", async () => {
    const longCmd = `echo ${"x".repeat(STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS + 30)}`;
    const h = makeHarness({
      turns: [
        {
          waitForCancel: true,
          toolCalls: [
            { toolCallId: "done-1", title: "finished", name: "run_command", rawInput: { CommandLine: "echo finished" } },
            { toolCallId: "open-1", title: "aws", name: "run_command", rawInput: { CommandLine: "aws login\n--token=ghp_12345678901234567890123456" }, leaveOpen: true },
            { toolCallId: "open-dup", title: "aws dup", name: "run_command", rawInput: { CommandLine: "aws login   --token=ghp_12345678901234567890123456" }, leaveOpen: true },
            { toolCallId: "open-2", title: "cmd2", name: "bash", rawInput: { command: "npm run dev" }, leaveOpen: true },
            { toolCallId: "open-3", title: "cmd3", name: "shell", rawInput: { cmd: "tail -f app.log" }, leaveOpen: true },
            { toolCallId: "open-4", title: "read", name: "read_file", rawInput: { Path: "/tmp/a.ts" }, leaveOpen: true },
            { toolCallId: "open-5", title: "long", name: "run_command", rawInput: { CommandLine: longCmd }, leaveOpen: true },
            { toolCallId: "open-6", title: "overflow", name: "run_command", rawInput: { CommandLine: "sleep 999" }, leaveOpen: true },
          ],
        },
        { textChunks: ["continued"] },
      ],
    });

    await h.driver.send(h.row.id, { messageIds: [101 as never], source: "user", text: "start tools" });
    await h.waitFor("agent.tool", () => true, 8);

    await h.driver.send(h.row.id, { messageIds: [102 as never], source: "user", text: "steer now", interruptIfBusy: true });

    const turn1 = await h.waitFor("turn.ended", () => true, 1);
    expect(turn1.supersededBySteer).toBe(true);
    expect(turn1.interruptedTools).toBeDefined();
    expect(turn1.interruptedTools).toHaveLength(STEER_INTERRUPTED_TOOLS_MAX);
    expect(turn1.interruptedTools![0]).toBe("aws login --token=***");
    expect(turn1.interruptedTools![1]).toBe("npm run dev");
    expect(turn1.interruptedTools![2]).toBe("tail -f app.log");
    expect(turn1.interruptedTools![3]).toBe("read_file");
    expect(turn1.interruptedTools![4]).toBe(`${longCmd.slice(0, STEER_INTERRUPTED_TOOL_DESC_MAX_CHARS - 1)}…`);
    expect(turn1.interruptedTools).not.toContain("echo finished");
    expect(turn1.interruptedTools).not.toContain("sleep 999");

    await h.waitFor("turn.ended", () => true, 2);
    const secondPrompt = h.prompts()[1]!;
    expect(secondPrompt).toContain(steerInterruptNote(turn1.interruptedTools));
    expect(secondPrompt).toContain("steer now");
  });

  it("captures tools that transition to failed during steer cancel before session/prompt resolves", async () => {
    const h = makeHarness({
      turns: [
        {
          waitForCancel: true,
          toolCalls: [
            { toolCallId: "open-fail", title: "aws", name: "run_command", rawInput: { CommandLine: "aws login" }, leaveOpen: true, failOnCancel: true },
          ],
        },
        { textChunks: ["ok"] },
      ],
    });

    await h.driver.send(h.row.id, { messageIds: [111 as never], source: "user", text: "login" });
    await h.waitFor("agent.tool");
    await h.driver.send(h.row.id, { messageIds: [112 as never], source: "user", text: "wait", interruptIfBusy: true });

    const turn1 = await h.waitFor("turn.ended", () => true, 1);
    expect(turn1.supersededBySteer).toBe(true);
    expect(turn1.interruptedTools).toEqual(["aws login"]);
    await h.waitFor("turn.ended", () => true, 2);
    expect(h.prompts()[1]).toContain("aws login");
  });

  it("captures open tools on RPC -32800 cancel catch path", async () => {
    const h = makeHarness({
      turns: [
        {
          waitForCancel: true,
          cancelThrowRpcError: { code: -32800, message: "Cancelled" },
          toolCalls: [
            { toolCallId: "catch-1", title: "dev", name: "bash", rawInput: { command: "npm run dev" }, leaveOpen: true },
          ],
        },
        { textChunks: ["recovered"] },
      ],
    });

    await h.driver.send(h.row.id, { messageIds: [121 as never], source: "user", text: "start dev" });
    await h.waitFor("agent.tool");
    await h.driver.send(h.row.id, { messageIds: [122 as never], source: "user", text: "change plan", interruptIfBusy: true });

    const turn1 = await h.waitFor("turn.ended", () => true, 1);
    expect(turn1.supersededBySteer).toBe(true);
    expect(turn1.interruptedTools).toEqual(["npm run dev"]);
    await h.waitFor("turn.ended", () => true, 2);
    expect(h.prompts()[1]).toContain("npm run dev");
  });

  it("captures open tools on SIGINT escalation process exit path and respawns with the interrupted command list", async () => {
    const h = makeHarness(
      {
        globalTurnCounter: true,
        resumeCapability: true,
        turns: [
          {
            waitForCancel: true,
            ignoreCancel: true,
            toolCalls: [
              { toolCallId: "exit-1", title: "login", name: "run_command", rawInput: { CommandLine: "aws sso login" }, leaveOpen: true },
            ],
          },
          { textChunks: ["respawned"] },
        ],
      },
      { interruptGraceMs: 100 },
    );

    await h.driver.send(h.row.id, { messageIds: [131 as never], source: "user", text: "sso" });
    await h.waitFor("agent.tool");
    await h.driver.send(h.row.id, { messageIds: [132 as never], source: "user", text: "switch", interruptIfBusy: true });

    const exited = await h.waitFor("session.exited");
    expect(exited.supersededBySteer).toBe(true);
    expect(exited.interruptedTools).toEqual(["aws sso login"]);

    await h.waitFor("turn.ended", (e) => e.messageIds.includes(132 as never));
    expect(h.prompts()[1]).toContain("aws sso login");
  });

  it("omits interruptedTools when no tools are running and does not leak stale tools across consecutive steers", async () => {
    const h = makeHarness({
      turns: [
        {
          waitForCancel: true,
          toolCalls: [
            { toolCallId: "t-1", title: "login", name: "run_command", rawInput: { CommandLine: "aws login" }, leaveOpen: true },
          ],
        },
        {
          waitForCancel: true,
          textChunks: ["thinking only"],
        },
        { textChunks: ["done"] },
      ],
    });

    await h.driver.send(h.row.id, { messageIds: [141 as never], source: "user", text: "first" });
    await h.waitFor("agent.tool");
    await h.driver.send(h.row.id, { messageIds: [142 as never], source: "user", text: "second", interruptIfBusy: true });

    const turn1 = await h.waitFor("turn.ended", () => true, 1);
    expect(turn1.interruptedTools).toEqual(["aws login"]);
    await h.waitFor("agent.text_delta");

    await h.driver.send(h.row.id, { messageIds: [143 as never], source: "user", text: "third", interruptIfBusy: true });
    const turn2 = await h.waitFor("turn.ended", () => true, 2);
    expect(turn2.supersededBySteer).toBe(true);
    expect(turn2).not.toHaveProperty("interruptedTools");

    await h.waitFor("turn.ended", () => true, 3);
    const thirdPrompt = h.prompts()[2]!;
    expect(thirdPrompt).toContain(STEER_INTERRUPT_NOTE);
    expect(thirdPrompt).not.toContain("aws login");
  });
});
