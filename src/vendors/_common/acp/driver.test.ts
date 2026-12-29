import { listActions, setActionStatus } from "../../../daemon/actions/index.ts";
import { canDeliverSystemMessage, createSessionSendHandler } from "../../../daemon/handlers.ts";
import { activeStop } from "../../../daemon/ledger/manual-stop.ts";
import { workerOpsFixture } from "../../../daemon/ledger/test-helpers.ts";
import { createSessionStore } from "../../../daemon/store/index.ts";
import { PM_NOTICE_IDLE_MS } from "../../../shared/limits.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readJsonLog, waitForJsonLogEvent } from "../../../../test/append-log.ts";
import { isAlive, waitForExit } from "../../../daemon/driver/process.ts";
import { MemorySessionStore, realSleep } from "../../../daemon/driver/test-helpers.ts";
import {
  osSandboxAvailable,
  win32MxcReadonlyAvailable,
  type ReadonlySandboxInput,
} from "../../../daemon/driver/write-scope.ts";
import {
  AGENT_VENDORS,
  CRASH_RECOVERY_NOTE,
  DriverError,
  EMPTY_TOKEN_USAGE,
  MAX_COMMANDS,
  MAX_MESSAGE_BYTES,
  SESSION_STEPS_KEEP,
  STEER_INTERRUPT_NOTE,
  agentLaunchArgs,
  buildReadonlyPolicy,
  notFoundCode,
  vendorFailureOf,
  vendorSpec,
  type AgentSessionRow,
  type AgentVendor,
  type DriverEvent,
  type LaunchFiles,
  type ReadonlyPolicy,
  type SessionId,
} from "../../../shared/index.ts";
import { defineVendor } from "../../types.ts";
import {
  buildAcpPromptBlocks,
  checkAcpUserBlocks,
} from "./protocol.ts";
import {
  createAcpDriver,
  decideAcpPermission,
  parseAcpAvailableCommands,
  resolveEffortConfigUpdate,
  resolveModelConfigDecision,
  type AcpDriverConfig,
  type AcpDriverOptions,
  type AcpSessionDriver,
} from "./index.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "./fixtures/fake-acp-agent.ts";
import * as handshake from "./handshake.ts";
import { sandboxAllowsNestedSandbox } from "../../../../test/sandbox-probes.ts";

const FAKE_ACP_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.ts", import.meta.url));
const TEST_VENDOR = AGENT_VENDORS[0]!;

interface AcpTestHarness {
  dir: string;
  cwd: string;
  logDir: string;
  logFile: string;
  stateDir: string;
  promptFile: string;
  store: MemorySessionStore;
  driver: AcpSessionDriver;
  events: Array<{ sessionId: SessionId; event: DriverEvent }>;
  of<T extends DriverEvent["type"]>(type: T): Array<Extract<DriverEvent, { type: T }>>;
  waitFor<T extends DriverEvent["type"]>(
    type: T,
    pred?: (e: Extract<DriverEvent, { type: T }>) => boolean,
    count?: number,
  ): Promise<Extract<DriverEvent, { type: T }>>;
  logs(): FakeAcpLogEntry[];
  updateScript(next: FakeAcpScript): void;
  addSession(patch?: Partial<AgentSessionRow>): AgentSessionRow;
  setReadonly(policy: ReadonlyPolicy | null): void;
  setFingerprint(fp: string): void;
  cleanup(): Promise<void>;
}

async function waitForLog(h: AcpTestHarness, event: string, timeoutMs = 10_000): Promise<void> {
  const controller = new AbortController();
  // Keep the log deadline on wall time when the interrupt timers are paused.
  const deadline = vi.isFakeTimers() ? AbortSignal.timeout(timeoutMs) : undefined;
  const unsub = h.driver.onEvent((_id, ev) => {
    if (ev.type === "session.exited") {
      controller.abort(new Error(`ACP process exited (${ev.reason}, code=${ev.exitCode}) before log event: ${event}`));
    }
  });
  try {
    await waitForJsonLogEvent<FakeAcpLogEntry>({
      file: h.logFile,
      match: (e) => e.event === event,
      timeoutMs,
      signal: deadline ? AbortSignal.any([controller.signal, deadline]) : controller.signal,
      label: event,
    });
  } catch (error) {
    if (deadline?.aborted && error === deadline.reason) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for log event: ${event}`, { cause: error });
    }
    throw error;
  } finally {
    unsub();
  }
}

let nextSessionId = 100;

function makeAcpHarness(options: {
  script?: FakeAcpScript;
  config?: Partial<AcpDriverConfig>;
  driverOptions?: Partial<AcpDriverOptions>;
  systemPrompt?: string;
} = {}): AcpTestHarness {
  const rawDir = mkdtempSync(join(tmpdir(), "agent-hub-acp-test-"));
  const dir = realpathSync(rawDir);
  const cwd = join(dir, "workspace");
  const logDir = join(dir, "logs");
  const stateDir = join(dir, "state");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const scriptFile = join(logDir, "script.json");
  const logFile = join(logDir, "fake-acp.jsonl");
  const promptFile = join(dir, "system-prompt.md");
  writeFileSync(scriptFile, JSON.stringify(options.script ?? {}), "utf8");
  writeFileSync(promptFile, options.systemPrompt ?? "Follow hub rules strictly.", "utf8");

  const store = new MemorySessionStore();
  let readonlyPolicy: ReadonlyPolicy | null = null;
  let fingerprint = "fp-v1";

  const config: AcpDriverConfig = {
    vendor: TEST_VENDOR,
    launchArgs: ["--acp-test-mode"],
    readonlySandbox: {
      // 允许假 ACP 程序在只读 OS 沙箱测试中把事件日志写进独立的 logs 目录，workspace 保持严格只读
      writableDirs: () => [logDir],
    },
    ...options.config,
    // TEST_VENDOR（名单第一家）走常驻通道，底座默认不拼；底座的拼接逻辑按“拼进首条消息”测，这里显式写（测按声明推的用例传 undefined）
    session: { systemPromptInjection: "first_turn_new_session", ...options.config?.session },
  };

  const driver = createAcpDriver(config, {
    executablePath: wrapScriptAsPlatformCli(FAKE_ACP_AGENT, dir, "fake-acp-agent"),
    store,
    idleCloseMs: 60_000,
    interruptGraceMs: 2_000,
    startTimeoutMs: 10_000,
    shutdownGraceMs: 3_000,
    log: () => {},
    prepareLaunch: async (session): Promise<LaunchFiles> => {
      const sessionTmpDir = join(stateDir, "tmp", String(session.id));
      mkdirSync(sessionTmpDir, { recursive: true });
      return {
        promptFile,
        tmpDir: sessionTmpDir,
        fingerprint,
        env: {
          FAKE_ACP_SCRIPT: scriptFile,
          FAKE_ACP_LOG: logFile,
          FAKE_ACP_STATE: stateDir,
          TMPDIR: sessionTmpDir,
        },
        ...(readonlyPolicy ? { readonly: readonlyPolicy } : {}),
      };
    },
    ...options.driverOptions,
  });

  const events: Array<{ sessionId: SessionId; event: DriverEvent }> = [];
  const waiters: Array<() => void> = [];
  driver.onEvent((sessionId, event) => {
    events.push({ sessionId, event });
    for (const wake of waiters.splice(0)) wake();
  });

  const of = <T extends DriverEvent["type"]>(type: T) =>
    events.map((e) => e.event).filter((e): e is Extract<DriverEvent, { type: T }> => e.type === type);

  const waitFor = async <T extends DriverEvent["type"]>(
    type: T,
    pred: (e: Extract<DriverEvent, { type: T }>) => boolean = () => true,
    count = 1,
  ): Promise<Extract<DriverEvent, { type: T }>> => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const matched = of(type).filter(pred);
      if (matched.length >= count) return matched[count - 1]!;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ${type} (count=${count}), got events: ${events.map((x) => x.event.type).join(",")}`);
      }
      await Promise.race([
        new Promise<void>((resolve) => waiters.push(resolve)),
        realSleep(50),
      ]);
    }
  };

  const logs = () => readJsonLog<FakeAcpLogEntry>(logFile);

  const addSession = (patch: Partial<AgentSessionRow> = {}): AgentSessionRow => {
    const id = (nextSessionId += 1) as SessionId;
    const now = Date.now();
    const row: AgentSessionRow = {
      id,
      role: "worker",
      conversationId: null,
      pmId: null,
      workerId: null,
      generation: 1,
      vendor: TEST_VENDOR,
      vendorSessionId: "",
      model: null,
      effort: null,
      cwd,
      addDirs: [],
      status: "idle",
      pid: null,
      hasCompletedTurn: false,
      personaRevision: null,
      usage: { ...EMPTY_TOKEN_USAGE },
      rateLimit: null,
      createdAt: now,
      updatedAt: now,
      lastEventAt: null,
      ...patch,
    };
    store.add(row);
    return row;
  };

  return {
    dir,
    cwd,
    logDir,
    logFile,
    stateDir,
    promptFile,
    store,
    driver,
    events,
    of,
    waitFor,
    logs,
    updateScript: (next) => writeFileSync(scriptFile, JSON.stringify(next), "utf8"),
    addSession,
    setReadonly: (p) => {
      readonlyPolicy = p;
    },
    setFingerprint: (fp) => {
      fingerprint = fp;
    },
    cleanup: async () => {
      await driver.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

let activeHarnesses: AcpTestHarness[] = [];
function track(h: AcpTestHarness): AcpTestHarness {
  activeHarnesses.push(h);
  return h;
}

afterEach(async () => {
  const list = activeHarnesses;
  activeHarnesses = [];
  for (const h of list) {
    await h.cleanup();
  }
});

it.each([
  { exit: false, expected: "Timed out after 1ms waiting for log event: session/cancel" },
  { exit: true, expected: "ACP process exited (crash, code=17) before log event: session/cancel" },
])("waitForLog with paused timers reports $expected", async ({ exit, expected }) => {
  const h = track(makeAcpHarness());
  const onEvent = vi.spyOn(h.driver, "onEvent");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = waitForLog(h, "session/cancel", 1);
    if (exit) {
      onEvent.mock.calls[0]![0](h.addSession().id, {
        type: "session.exited", reason: "crash", exitCode: 17, signal: null, hadResult: false, messageIds: [], at: Date.now(),
      });
    }
    await expect(pending).rejects.toThrow(expected);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    onEvent.mockRestore();
  }
});

it.each([
  { errorMessage: "write EPIPE", stderr: "" },
  { errorMessage: undefined, stderr: "configuration missing" },
])("identifies the ACP vendor in startup failures with %o", async ({ errorMessage, stderr }) => {
  const vendor = "agy";
  const h = track(makeAcpHarness({ config: { vendor } }));
  const row = h.addSession({ vendor });
  const spy = vi.spyOn(handshake, "runAcpHandshake").mockImplementationOnce(async (host, st, proc) => {
    proc.resolveReady({ kind: "failed", exitCode: 1, signal: null, timedOut: false, errorMessage, stderr });
    host.forceKillProc(st, proc);
  });
  try {
    await expect(h.driver.start(row.id)).rejects.toMatchObject({
      code: "spawn_failed",
      vendor,
      message: `spawn_failed: ${vendor} exited before initialization (exit code 1): ${errorMessage ?? stderr}`,
    });
  } finally {
    spy.mockRestore();
  }
});

describe("VendorSpec models.flags 可选适配", () => {
  it("允许 ACP 厂商省略 models.flags，且未配置 flags 时 agentLaunchArgs 返回空数组", () => {
    const acpLikeSpec = defineVendor({
      id: "acpdemo",
      label: "ACP Demo",
      cli: {
        command: "acp-demo-bin",
        envVar: "AGENT_HUB_ACPDEMO",
        loginCommand: "acp-demo-bin login",
      },
      home: {
        dirs: [".acp-demo"],
        readonlySecrets: [".acp-demo/auth.json"],
        catalogWatchPaths: [".acp-demo/config.json"],
      },
      models: {
        bundled: [{ id: "m-1", label: "Model 1", efforts: ["low", "high"] }],
        customModel: true,
        customModelExample: "m-custom",
        efforts: ["low", "high"],
        routerDefault: { model: "m-1", effort: "low" },
      },
      composer: {
        commandPrefix: "/",
        compactCommand: "compact",
        blockedCommands: {},
      },
      prompt: {
        subagentTools: [],
        backgroundCommandTool: "background",
      },
      failure: {
        serviceName: "ACP Demo",
      },
      checklist: { sources: [] },
      skillSignals: { outputField: "content" },
      capabilities: {
        backgroundWake: false,
        readonly: "os_sandbox",
        systemPrompt: "first_message",
        skills: "read_file",
        isolation: { skill: "shared", mcp: "shared", connector: "shared" },
      },
    });
    expect(acpLikeSpec.models.flags).toBeUndefined();
    // 对未知/无 flags 厂商调用 agentLaunchArgs 不抛错且返回 []
    expect(
      agentLaunchArgs({
        vendor: "acpdemo" as unknown as typeof TEST_VENDOR,
        model: "m-1",
        effort: "high",
      }),
    ).toEqual([]);
  });
});

describe("ACP 驱动底座：产品提示词的通道（spec 的 capabilities.systemPrompt）与压缩后重新拼", () => {
  const promptsOf = (h: AcpTestHarness) => h.logs().filter((e) => e.event === "session/prompt").map((e) => e.blocks);
  const compacted = { sessionUpdate: "compaction_update", payload: { compactionId: "c1", status: "completed" } };

  it("没写 systemPromptInjection 时按厂商声明：resident 的不拼进消息，first_message 的拼进新会话第一条", async () => {
    const resident = track(
      makeAcpHarness({ systemPrompt: "常驻的提示词", config: { session: { systemPromptInjection: undefined } } }),
    );
    expect(vendorSpec(TEST_VENDOR).capabilities.systemPrompt).toBe("resident");
    const r = resident.addSession();
    await resident.driver.send(r.id, { messageIds: [1 as never], source: "user", text: "你好" });
    await resident.waitFor("turn.ended");
    expect(promptsOf(resident)).toEqual([["你好"]]);

    const firstMessageVendor = AGENT_VENDORS.find((v) => vendorSpec(v).capabilities.systemPrompt === "first_message")!;
    const fm = track(
      makeAcpHarness({
        systemPrompt: "拼进首条的提示词",
        config: { vendor: firstMessageVendor, session: { systemPromptInjection: undefined } },
      }),
    );
    const f = fm.addSession({ vendor: firstMessageVendor });
    await fm.driver.send(f.id, { messageIds: [2 as never], source: "user", text: "你好" });
    await fm.waitFor("turn.ended");
    expect(promptsOf(fm)).toEqual([["<system_instructions>\n拼进首条的提示词\n</system_instructions>\n\n你好"]]);

    // 拼进消息的才在 initialize 声明 session.compaction（ACP 规定声明了 agent 才发 compaction_update），常驻的不声明
    const capsOf = (h: AcpTestHarness) =>
      (h.logs().find((e) => e.event === "initialize")?.params as { clientCapabilities?: { session?: unknown } }).clientCapabilities;
    expect(capsOf(fm)?.session).toEqual({ compaction: {} });
    expect(capsOf(resident)?.session).toBeUndefined();
  });

  it("收到 compaction_update completed：发 context.compacted，下一条消息最前面重新拼一次（读 prompt.md 现在的内容），再下一条不拼", async () => {
    const h = track(
      makeAcpHarness({
        systemPrompt: "第一版提示词",
        script: {
          turns: [
            { textChunks: ["一"] },
            { customUpdates: [compacted], textChunks: ["二"] },
            { textChunks: ["三"] },
            { textChunks: ["四"] },
          ],
        },
      }),
    );
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [1 as never], source: "user", text: "第一句" });
    await h.waitFor("turn.ended", () => true, 1);
    await h.driver.send(row.id, { messageIds: [2 as never], source: "user", text: "第二句" });
    await h.waitFor("turn.ended", () => true, 2);
    expect(h.of("context.compacted")).toHaveLength(1);
    writeFileSync(h.promptFile, "第二版提示词", "utf8");
    await h.driver.send(row.id, { messageIds: [3 as never], source: "user", text: "第三句" });
    await h.waitFor("turn.ended", () => true, 3);
    await h.driver.send(row.id, { messageIds: [4 as never], source: "user", text: "第四句" });
    await h.waitFor("turn.ended", () => true, 4);
    expect(promptsOf(h)).toEqual([
      ["<system_instructions>\n第一版提示词\n</system_instructions>\n\n第一句"],
      ["第二句"],
      ["<system_instructions>\n第二版提示词\n</system_instructions>\n\n第三句"],
      ["第四句"],
    ]);
  });

  it("keeps a reused raw tool ID distinct after replacing the ACP session", async () => {
    const tool = { toolCallId: "reused", title: "Read" };
    const h = track(makeAcpHarness({
      driverOptions: { idleCloseMs: 120 },
      script: { closeCapability: true, loadNotFound: true, turns: [{ toolCalls: [tool] }, { toolCalls: [tool] }] },
    }));
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [1], source: "user", text: "First" });
    await h.waitFor("turn.ended");
    await h.waitFor("session.exited");
    await h.driver.send(row.id, { messageIds: [2], source: "user", text: "Second" });
    await h.waitFor("turn.ended", undefined, 2);

    const ids = h.of("agent.tool").map((tool) => tool.toolUseId);
    expect(new Set(ids).size).toBe(2);
    expect(h.of("agent.tool_result").map((result) => result.toolUseIds)).toEqual(ids.map((id) => [id]));
  });

  it("压缩完进程闲置关了：下一条起新进程恢复会话（恢复不拼首轮提示词），照样在最前面补上", async () => {
    const h = track(
      makeAcpHarness({
        systemPrompt: "提示词",
        driverOptions: { idleCloseMs: 120 },
        script: { closeCapability: true, turns: [{ customUpdates: [compacted], textChunks: ["一"] }, { textChunks: ["二"] }] },
      }),
    );
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [1 as never], source: "user", text: "第一句" });
    await h.waitFor("turn.ended", () => true, 1);
    await h.waitFor("session.exited");
    await h.driver.send(row.id, { messageIds: [2 as never], source: "user", text: "第二句" });
    await h.waitFor("turn.ended", () => true, 2);
    expect(h.logs().some((e) => e.event === "session/load")).toBe(true);
    expect(promptsOf(h)).toEqual([
      ["<system_instructions>\n提示词\n</system_instructions>\n\n第一句"],
      ["<system_instructions>\n提示词\n</system_instructions>\n\n第二句"],
    ]);
  });

  it("同一轮里压缩两次只重新拼一次；走常驻通道的（never）压缩后也不拼", async () => {
    const h = track(
      makeAcpHarness({
        systemPrompt: "提示词",
        script: { turns: [{ textChunks: ["一"] }, { customUpdates: [compacted, compacted], textChunks: ["二"] }, { textChunks: ["三"] }] },
      }),
    );
    const row = h.addSession();
    for (const [i, text] of ["第一句", "第二句", "第三句"].entries()) {
      await h.driver.send(row.id, { messageIds: [(i + 1) as never], source: "user", text });
      await h.waitFor("turn.ended", () => true, i + 1);
    }
    expect(promptsOf(h)[2]).toEqual(["<system_instructions>\n提示词\n</system_instructions>\n\n第三句"]);

    const never = track(
      makeAcpHarness({
        systemPrompt: "常驻",
        config: { session: { systemPromptInjection: "never" } },
        script: { turns: [{ customUpdates: [compacted], textChunks: ["一"] }, { textChunks: ["二"] }] },
      }),
    );
    const n = never.addSession();
    await never.driver.send(n.id, { messageIds: [1 as never], source: "user", text: "第一句" });
    await never.waitFor("turn.ended", () => true, 1);
    await never.driver.send(n.id, { messageIds: [2 as never], source: "user", text: "第二句" });
    await never.waitFor("turn.ended", () => true, 2);
    expect(never.of("context.compacted")).toHaveLength(1);
    expect(promptsOf(never)).toEqual([["第一句"], ["第二句"]]);
  });
});

describe("ACP 驱动底座端到端协议与生命周期", () => {
  it("simple：支持可选 authenticate、模型与思考档位两段式 configOptions、首轮系统提示词注入、思考/工具/流式文本聚合与用量统计", async () => {
    const h = track(
      makeAcpHarness({
        systemPrompt: "你是测试 Worker。",
        config: {
          authenticate: { enabled: true, preferredMethodId: "test_login" },
          session: { defaultModeId: "auto" },
        },
        script: {
          requireAuth: true,
          turns: [
            {
              thoughtChunks: ["先分析问题...", "继续推导..."],
              toolCalls: [
                {
                  toolCallId: "tc-read-1",
                  title: "Read File",
                  name: "read_file",
                  kind: "read",
                  locations: [{ path: "/repo/src/demo.ts" }],
                },
              ],
              textChunks: ["你好，", "世界！"],
              usageUpdate: { used: 4096, size: 128000 },
              usage: {
                totalTokens: 350,
                inputTokens: 200,
                outputTokens: 90,
                thoughtTokens: 30,
                cachedReadTokens: 20,
                cachedWriteTokens: 10,
              },
            },
          ],
        },
      }),
    );

    const row = h.addSession({ model: "reasoner-pro", effort: "high" });
    const res = await h.driver.send(row.id, {
      messageIds: [1 as never],
      source: "user",
      text: "请帮我检查文件",
    });
    expect(res).toEqual({ kind: "written" });

    const ended = await h.waitFor("turn.ended");
    expect(ended.ok).toBe(true);
    expect(ended.interrupted).toBe(false);
    expect(ended.messageIds).toEqual([1]);

    const started = h.of("session.started");
    expect(started).toHaveLength(1);
    expect(started[0]!.resumed).toBe(false);
    expect(started[0]!.model).toBe("reasoner-pro");

    // 连续两个 thought chunk 合并为一次 agent.thinking
    expect(h.of("agent.thinking")).toHaveLength(1);

    // 工具事件与 locations[0].path 注入
    const tools = h.of("agent.tool");
    expect(tools).toHaveLength(1);
    expect(tools[0]!).toMatchObject({
      toolUseId: expect.stringMatching(/:tool:tc-read-1$/u),
      name: "read_file",
      input: { path: "/repo/src/demo.ts" },
    });
    expect(h.of("agent.tool_result")).toHaveLength(1);
    expect(h.of("agent.tool_result")[0]!.toolUseIds).toEqual([tools[0]!.toolUseId]);

    // 增量文本实时发出 agent.text_delta，合并后仍为单条 agent.text
    expect(h.of("agent.text_delta").map((e) => e.delta)).toEqual(["你好，", "世界！"]);
    const texts = h.of("agent.text");
    expect(texts).toHaveLength(1);
    expect(texts[0]!.text).toBe("你好，世界！");

    // 核对握手顺序与首轮 <system_instructions> 注入
    const logEvents = h.logs();
    expect(logEvents.some((e) => e.event === "authenticate" && e.methodId === "test_login")).toBe(true);
    expect(logEvents.some((e) => e.event === "session/set_mode" && e.modeId === "auto")).toBe(true);
    const cfgCalls = logEvents
      .filter((e) => e.event === "session/set_config_option")
      .map((e) => ({ configId: e.configId, value: e.value }));
    expect(cfgCalls).toEqual([
      { configId: "model", value: "reasoner-pro" },
      { configId: "reasoning_effort", value: "high" },
    ]);

    const promptLog = logEvents.find((e) => e.event === "session/prompt");
    expect(promptLog?.blocks).toEqual([
      "<system_instructions>\n你是测试 Worker。\n</system_instructions>\n\n请帮我检查文件",
    ]);

    // 核对 SessionStore 的 vendorSessionId、hasCompletedTurn 与 usage
    const updated = h.store.get(row.id)!;
    expect(updated.vendorSessionId).toMatch(/^fake-sess-/);
    expect(updated.hasCompletedTurn).toBe(true);
    expect(updated.usage).toEqual({
      input: 200,
      cacheRead: 20,
      cacheWrite: 10,
      output: 120,
      context: 4096,
    });
  });

  it("工具跑完的返回原文按这家 spec 的 outputField 带上（deepseek 是 content，cursor 是 rawOutput）；没有返回原文的不带", async () => {
    const cases = [
      {
        vendor: "deepseek" as const,
        tool: { resultContent: [{ type: "content", content: { type: "text", text: "<content>\n1: ---\n2: name: demo\n</content>" } }] },
        output: "<content>\n1: ---\n2: name: demo\n</content>",
      },
      { vendor: "cursor" as const, tool: { rawOutput: { content: "---\nname: demo\n" } }, output: "---\nname: demo\n" },
      { vendor: "cursor" as const, tool: { rawOutput: { exitCode: 0, stdout: "命令输出", stderr: "" } }, output: "命令输出" },
    ];
    for (const { vendor, tool, output } of cases) {
      const h = track(
        makeAcpHarness({
          config: { vendor },
          script: { turns: [{ toolCalls: [{ toolCallId: "tc-1", title: "Read", name: "read", kind: "read", ...tool }, { toolCallId: "tc-2", title: "Edit", name: "edit", kind: "edit" }] }] },
        }),
      );
      const row = h.addSession({ vendor });
      await h.driver.send(row.id, { messageIds: [1 as never], source: "user", text: "读技能" });
      await h.waitFor("turn.ended");
      expect(h.of("agent.tool_result").map((e) => e.outputs)).toEqual([{ [h.of("agent.tool")[0]!.toolUseId]: output }, undefined]);
    }
  });

  it("multi_turn：多轮对话复用同一常驻进程且次轮不重复注入系统提示词，空闲到期正常关闭", async () => {
    const h = track(
      makeAcpHarness({
        driverOptions: { idleCloseMs: 120 },
        script: {
          closeCapability: true,
          turns: [
            { textChunks: ["第一轮回复"] },
            { textChunks: ["第二轮回复"] },
          ],
        },
      }),
    );

    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [10 as never], source: "user", text: "第一句" });
    await h.waitFor("turn.ended", () => true, 1);
    const firstPid = h.logs().find((e) => e.event === "initialize")?.pid;

    await h.driver.send(row.id, { messageIds: [11 as never], source: "user", text: "第二句" });
    await h.waitFor("turn.ended", () => true, 2);

    const prompts = h.logs().filter((e) => e.event === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]!.pid).toBe(firstPid);
    expect(prompts[1]!.pid).toBe(firstPid);
    // 第二轮不再重复注入 <system_instructions>
    expect(prompts[1]!.blocks).toEqual(["第二句"]);

    const texts = h.of("agent.text");
    expect(texts.map((t) => t.text)).toEqual(["第一轮回复", "第二轮回复"]);
    expect(texts[0]!.uuid).not.toBe(texts[1]!.uuid);

    // 等待空闲关闭触发 session/close + session.exited(idle)
    const exited = await h.waitFor("session.exited");
    expect(exited.reason).toBe("idle");
    expect(h.logs().some((e) => e.event === "session/close")).toBe(true);
  });

  it("keeps an Antigravity quota notice as text for other ACP agents", async () => {
    const h = track(makeAcpHarness({
      script: { turns: [{ textChunks: ["⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 64h54m38s."] }] },
      config: { vendor: "deepseek" },
    }));
    const row = h.addSession({ vendor: "deepseek" });
    await h.driver.send(row.id, { messageIds: [20], source: "user", text: "Quote the error" });
    expect(await h.waitFor("turn.ended")).toMatchObject({ ok: true, interrupted: false });
  });

  it("discards the standalone reply when chunks exceed the message byte cap", async () => {
    const classifyStandaloneReply = vi.fn(() => null);
    const textChunks = ["界".repeat(Math.floor(MAX_MESSAGE_BYTES / 3)), "界"].map((text) => ({ text, messageId: "one" }));
    const h = track(makeAcpHarness({ script: { turns: [{ textChunks }] }, config: { errors: { classifyStandaloneReply } } }));
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [20], source: "user", text: "Send a long reply" });
    expect(await h.waitFor("turn.ended")).toMatchObject({ ok: true });
    expect(classifyStandaloneReply).not.toHaveBeenCalled();
  });

  it("watchPromptOutcome：end_turn 的轮次按厂商自己的记录判失败，检查返回 null 的照常成功", async () => {
    const watched: string[] = [];
    const outcomes = [{ subtype: "quota_exceeded", message: "upstream rate limit (provider.rate_limit)" }, null];
    const h = track(
      makeAcpHarness({
        script: { turns: [{ textChunks: ["半截"] }, { textChunks: ["好了"] }] },
        config: {
          watchPromptOutcome: ({ sessionId }) => {
            watched.push(sessionId);
            const outcome = outcomes.shift() ?? null;
            return async (response) => (response.stopReason === "end_turn" ? outcome : null);
          },
        },
      }),
    );
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [20 as never], source: "user", text: "第一句" });
    const failed = await h.waitFor("turn.ended", () => true, 1);
    expect(failed.ok).toBe(false);
    expect(failed.error).toEqual({ subtype: "quota_exceeded", message: "upstream rate limit (provider.rate_limit)" });

    await h.driver.send(row.id, { messageIds: [21 as never], source: "user", text: "第二句" });
    const ok = await h.waitFor("turn.ended", () => true, 2);
    expect(ok.ok).toBe(true);
    expect(watched).toHaveLength(2);
    expect(watched[0]).toBe(h.store.get(row.id)?.vendorSessionId);
  });

  it("additionalDirectories 只在 agent 声明 sessionCapabilities.additionalDirectories 时随 session/new 带上", async () => {
    for (const capable of [true, false]) {
      const h = track(makeAcpHarness({ script: { additionalDirectoriesCapability: capable, turns: [{ textChunks: ["ok"] }] } }));
      const extra = join(h.dir, "extra");
      mkdirSync(extra);
      const row = h.addSession({ addDirs: [extra] });
      await h.driver.send(row.id, { messageIds: [12 as never], source: "user", text: "hi" });
      await h.waitFor("turn.ended");
      const params = h.logs().find((e) => e.event === "session/new")?.params as Record<string, unknown>;
      expect(params.additionalDirectories).toEqual(capable ? [extra] : undefined);
    }
  });

  it("queued_turn：一轮忙时收到的多条用户消息进入待发队列（去重幂等），本轮结束后自动合并发送", async () => {
    const h = track(
      makeAcpHarness({
        script: {
          turns: [
            { sleepMs: 180, textChunks: ["忙完第一轮"] },
            { textChunks: ["处理完合并队列"] },
          ],
        },
      }),
    );

    const row = h.addSession();
    const r1 = await h.driver.send(row.id, { messageIds: [21 as never], source: "user", text: "先做任务 A" });
    expect(r1).toEqual({ kind: "written" });

    const r2 = await h.driver.send(row.id, { messageIds: [22 as never], source: "user", text: "补充条件 1" });
    const r2Dup = await h.driver.send(row.id, { messageIds: [22 as never], source: "user", text: "补充条件 1" });
    const r3 = await h.driver.send(row.id, { messageIds: [23 as never], source: "user", text: "补充条件 2" });
    expect(r2).toEqual({ kind: "queued" });
    expect(r2Dup).toEqual({ kind: "queued" });
    expect(r3).toEqual({ kind: "queued" });

    const secondEnded = await h.waitFor("turn.ended", () => true, 2);
    expect(secondEnded.ok).toBe(true);
    expect(secondEnded.messageIds).toEqual([22, 23]);

    const prompts = h.logs().filter((e) => e.event === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.blocks).toEqual(["【用户连发了 2 条】\n\n1. 补充条件 1\n\n2. 补充条件 2"]);
  });

  it("turn_interrupt：正规发送 session/cancel 打断当前轮、取消排队用户消息并保留常驻进程继续下一轮", async () => {
    const h = track(
      makeAcpHarness({
        script: {
          turns: [
            { waitForCancel: true, textChunks: ["被打断前的一半"] },
            { textChunks: ["打断后同进程恢复正常"] },
          ],
        },
      }),
    );

    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [31 as never], source: "user", text: "长耗时任务" });
    await h.waitFor("message.processing");

    // 排一条用户消息与一条系统消息：停止时用户消息标 cancelled，系统消息保留
    await h.driver.send(row.id, { messageIds: [32 as never], source: "user", text: "排队的普通用户消息" });
    await h.driver.send(row.id, { messageIds: [33 as never], source: "system", text: "【系统】保留的系统通知" });

    await h.driver.interrupt(row.id);

    const cancelledMsg = h.of("message.cancelled");
    expect(cancelledMsg).toHaveLength(1);
    expect(cancelledMsg[0]!.messageIds).toEqual([32]);

    const firstTurnEnded = await h.waitFor("turn.ended", () => true, 1);
    expect(firstTurnEnded.interrupted).toBe(true);
    expect(firstTurnEnded.ok).toBe(false);
    expect(h.logs().some((e) => e.event === "session/cancel")).toBe(true);
    // 进程未退出，自动把保留的系统消息（33）在同进程发送完第二轮
    const secondTurnEnded = await h.waitFor("turn.ended", () => true, 2);
    expect(secondTurnEnded.ok).toBe(true);
    expect(secondTurnEnded.messageIds).toEqual([33]);
    expect(h.of("session.exited")).toHaveLength(0);
  });

  it.each(["initialize", "authenticate", "new"] as const)("%s 挂起时停止会收尾所有 Promise，且不谎报送达", async (phase) => {
    const h = track(makeAcpHarness({
      config: { authenticate: { enabled: true } },
      script: {
        hangOnInitialize: phase === "initialize",
        hangOnAuthenticate: phase === "authenticate",
        hangOnNew: phase === "new",
      },
      driverOptions: { interruptGraceMs: 40 },
    }));
    const row = h.addSession();
    const sending = h.driver.send(row.id, { messageIds: [301 as never], source: "user", text: "pending" });
    await waitForLog(h, phase === "new" ? "new_pending" : phase);
    await h.driver.interrupt(row.id);
    await sending;
    expect(h.of("message.delivered")).toEqual([]);
    expect(h.logs().filter((e) => e.event === "session/prompt")).toEqual([]);
  });

  it("空闲预热在 initialize 挂起时也能停止", async () => {
    const h = track(makeAcpHarness({ script: { hangOnInitialize: true }, driverOptions: { interruptGraceMs: 40 } }));
    const row = h.addSession();
    const starting = h.driver.start(row.id).catch((error: unknown) => error);
    await waitForLog(h, "initialize");
    await h.driver.interrupt(row.id);
    expect(await starting).toBeInstanceOf(DriverError);
    expect(h.of("message.delivered")).toHaveLength(0);
  });

  it("end 在启动超时后可结束", async () => {
    const ending = track(makeAcpHarness({ script: { hangOnInitialize: true }, driverOptions: { startTimeoutMs: 2_000 } }));
    const pending = ending.addSession();
    const sending = ending.driver.send(pending.id, { messageIds: [311 as never], source: "user", text: "init" }).catch((error: unknown) => error);
    await waitForLog(ending, "initialize");
    await ending.driver.end(pending.id);
    expect(await sending).toBeInstanceOf(DriverError);
    expect(ending.store.get(pending.id)!.status).toBe("ended");
  }, 15_000);

  it.each([
    { responds: true, outcome: "the late cancel response settles the turn before SIGKILL" },
    { responds: false, outcome: "SIGKILL settles the unanswered turn on exit" },
  ])("when the agent ignores SIGINT, $outcome", async ({ responds }) => {
    const interruptGraceMs = 100;
    const h = track(makeAcpHarness({ driverOptions: { interruptGraceMs } }));
    const cancelGateFile = join(h.dir, "allow-cancel-response");
    h.updateScript({ ignoreSigint: true, turns: [{ waitForCancel: true, cancelGateFile }] });
    const row = h.addSession();
    const messageIds = [302 as never];
    await h.driver.send(row.id, { messageIds, source: "user", text: "pending" });
    expect(h.of("message.delivered")).toMatchObject([{ messageIds }]);

    let stopping: Promise<void>;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      stopping = h.driver.interrupt(row.id);
      await waitForLog(h, "session/cancel");
      expect(h.logs().some((e) => e.event === "signal")).toBe(false);
      vi.advanceTimersByTime(interruptGraceMs);
      await waitForLog(h, "signal");
      expect(h.logs().filter((e) => e.event === "signal")).toMatchObject([{ signal: "SIGINT" }]);
      expect(h.of("turn.ended")).toEqual([]);
      if (responds) {
        writeFileSync(cancelGateFile, "");
        await h.waitFor("turn.ended");
      }
      expect(h.of("session.exited")).toEqual([]);
      vi.advanceTimersByTime(interruptGraceMs);
    } finally {
      vi.useRealTimers();
    }

    await Promise.all([stopping, h.waitFor("session.exited")]);
    expect(h.of("turn.ended")).toMatchObject(responds ? [{ messageIds, interrupted: true, ok: false }] : []);
    expect(h.of("session.exited")).toMatchObject([{
      reason: "interrupt",
      signal: "SIGKILL",
      hadResult: responds,
      messageIds: responds ? [] : messageIds,
    }]);
  });

  it("恢复 RPC 不支持时先 load；同一会话跨进程的消息 UUID 不重复", async () => {
    const h = track(makeAcpHarness({
      script: { resumeCapability: true, resumeUnsupported: true, knownSessions: ["saved"] },
    }));
    const row = h.addSession({ vendorSessionId: "saved", hasCompletedTurn: true });
    await h.driver.send(row.id, { messageIds: [303 as never], source: "user", text: "one" });
    await h.waitFor("turn.ended");
    h.setFingerprint("changed");
    await h.driver.send(row.id, { messageIds: [304 as never], source: "user", text: "two" });
    await h.waitFor("turn.ended", () => true, 2);
    expect(h.of("session.started").every((e) => e.resumed)).toBe(true);
    const ids = h.of("agent.text").map((e) => e.uuid);
    expect(new Set(ids).size).toBe(2);
    expect(h.logs().filter((e) => e.event === "session/load")).toHaveLength(2);
  });

  it("守护进程重启后恢复同一会话也不会重复 UUID", async () => {
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const h = track(makeAcpHarness({ script: { knownSessions: ["persisted"] } }));
      const row = h.addSession({ vendorSessionId: "persisted", hasCompletedTurn: true });
      await h.driver.send(row.id, { messageIds: [310 as never], source: "user", text: "reply" });
      await h.waitFor("turn.ended");
      ids.push(h.of("agent.text")[0]!.uuid);
    }
    expect(new Set(ids).size).toBe(2);
  });

  it("无换行协议输出超限会强关；忙时待发队列有总字节上限", async () => {
    const h = track(makeAcpHarness({ script: { turns: [{ unterminatedOutputBytes: MAX_MESSAGE_BYTES * 9 }] } }));
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [305 as never], source: "user", text: "overflow" });
    await h.waitFor("session.exited");
    expect(h.of("driver.error").some((e) => e.message.includes("frame exceeds"))).toBe(true);

    const q = track(makeAcpHarness({ script: { turns: [{ waitForCancel: true }] } }));
    const queuedRow = q.addSession();
    await q.driver.send(queuedRow.id, { messageIds: [306 as never], source: "user", text: "busy" });
    expect(await q.driver.send(queuedRow.id, { messageIds: [307 as never], source: "user", text: "x".repeat(MAX_MESSAGE_BYTES / 2 + 1) })).toEqual({ kind: "queued" });
    expect(await q.driver.send(queuedRow.id, { messageIds: [308 as never], source: "user", text: "y".repeat(MAX_MESSAGE_BYTES / 2 + 1) })).toEqual({ kind: "rejected" });
    await q.driver.interrupt(queuedRow.id);
  });

  it("resume（session/load 吞历史重放 vs 不吞重放、session/resume 直接续接、会话不存在回退 session/new）", async () => {
    // 1. session/load 默认吞掉重放的历史消息，但保留 available_commands_update
    const hLoad = track(
      makeAcpHarness({
        config: { continuation: { mode: "load", swallowReplayOnLoad: true } },
        script: {
          knownSessions: ["saved-load-1"],
          replayOnLoad: {
            userTexts: ["旧用户消息"],
            thoughtTexts: ["旧思考内容"],
            toolTitle: "old_tool",
            agentTexts: ["旧历史助手回复（不应重复发出）"],
            commands: [
              { name: "compact", description: "压缩上下文" },
              { name: "review", description: "代码审查", hint: "<file>" },
            ],
          },
          turns: [{ textChunks: ["恢复后的新回复"] }],
        },
      }),
    );

    const rowLoad = hLoad.addSession({
      vendorSessionId: "saved-load-1",
      hasCompletedTurn: true,
    });
    await hLoad.driver.send(rowLoad.id, { messageIds: [41 as never], source: "user", text: "继续工作" });
    await hLoad.waitFor("turn.ended");

    expect(hLoad.of("session.started")[0]!.resumed).toBe(true);
    expect(hLoad.logs().some((e) => e.event === "session/load" && e.sessionId === "saved-load-1")).toBe(true);
    // 历史重放被完整吞掉（包括流式增量），只有本轮的新回复！
    expect(hLoad.of("agent.text_delta").map((e) => e.delta)).toEqual(["恢复后的新回复"]);
    expect(hLoad.of("agent.text").map((e) => e.text)).toEqual(["恢复后的新回复"]);
    expect(hLoad.of("agent.tool")).toHaveLength(0);
    expect(hLoad.of("agent.thinking")).toHaveLength(0);
    // available_commands_update 正常透出并写入缓存供 queryCommands 读取
    expect(hLoad.of("commands.changed")).toHaveLength(1);
    const cmds = await hLoad.driver.queryCommands(rowLoad.id);
    expect(cmds).toEqual([
      { name: "compact", description: "压缩上下文", builtin: true },
      { name: "review", description: "代码审查", argumentHint: "<file>", builtin: true },
    ]);

    // 2. session/load 显式配置 swallowReplayOnLoad: false 时不吞历史
    const hNoSwallow = track(
      makeAcpHarness({
        config: { continuation: { mode: "load", swallowReplayOnLoad: false } },
        script: {
          knownSessions: ["saved-load-2"],
          replayOnLoad: {
            agentTexts: ["显式保留的历史回复"],
          },
          turns: [{ textChunks: ["新一轮回复"] }],
        },
      }),
    );
    const rowNoSwallow = hNoSwallow.addSession({
      vendorSessionId: "saved-load-2",
      hasCompletedTurn: true,
    });
    await hNoSwallow.driver.send(rowNoSwallow.id, { messageIds: [42 as never], source: "user", text: "继续" });
    await hNoSwallow.waitFor("turn.ended");
    expect(hNoSwallow.of("agent.text").map((e) => e.text)).toEqual(["显式保留的历史回复", "新一轮回复"]);

    // 3. 服务端支持 sessionCapabilities.resume 时走 session/resume（无历史重放）
    const hResume = track(
      makeAcpHarness({
        config: { continuation: { mode: "auto" } },
        script: {
          resumeCapability: true,
          knownSessions: ["saved-resume-1"],
          turns: [{ textChunks: ["通过 session/resume 恢复成功"] }],
        },
      }),
    );
    const rowResume = hResume.addSession({
      vendorSessionId: "saved-resume-1",
      hasCompletedTurn: true,
    });
    await hResume.driver.send(rowResume.id, { messageIds: [43 as never], source: "user", text: "用 resume 续接" });
    await hResume.waitFor("turn.ended");
    expect(hResume.logs().some((e) => e.event === "session/resume" && e.sessionId === "saved-resume-1")).toBe(true);
    expect(hResume.logs().some((e) => e.event === "session/load")).toBe(false);
    expect(hResume.of("session.started")[0]!.resumed).toBe(true);
    expect(hResume.of("agent.text").map((e) => e.text)).toEqual(["通过 session/resume 恢复成功"]);

    // 4. 目标会话不存在（-32002）时自动回退到 session/new 并补发系统提示词
    const hFallback = track(
      makeAcpHarness({
        systemPrompt: "回退新建时的系统指令",
        script: {
          loadNotFound: true,
          turns: [{ textChunks: ["回退新建会话成功"] }],
        },
      }),
    );
    const rowMissing = hFallback.addSession({
      vendorSessionId: "missing-session-999",
      hasCompletedTurn: true,
    });
    await hFallback.driver.send(rowMissing.id, { messageIds: [44 as never], source: "user", text: "继续旧会话" });
    await hFallback.waitFor("turn.ended");
    expect(hFallback.of("session.started")[0]!.resumed).toBe(false);
    expect(hFallback.store.get(rowMissing.id)!.vendorSessionId).toMatch(/^fake-sess-/);
    const fallbackPrompt = hFallback.logs().find((e) => e.event === "session/prompt");
    expect(fallbackPrompt?.blocks).toEqual([
      "<system_instructions>\n回退新建时的系统指令\n</system_instructions>\n\n继续旧会话",
    ]);
  });

  it("只读 Worker：request_permission 放行只读/沙箱受限命令与 readOnlyHint MCP、拒绝写类工具与未标只读 MCP，且校验外层只读 OS 沙箱参数与不可用拒启", async () => {
    const canNestOsSandbox =
      process.platform === "darwin"
        ? sandboxAllowsNestedSandbox()
        : process.platform === "win32"
          ? win32MxcReadonlyAvailable()
          : osSandboxAvailable();

    // 1. 当 OS 沙箱不可用（osSandboxed: false）时拒绝启动只读 Worker
    const hNoSandbox = track(
      makeAcpHarness({
        driverOptions: {
          readonlySpawn: (base) => ({ ...base, osSandboxed: false }),
        },
      }),
    );
    const roPolicy = buildReadonlyPolicy({
      homeDir: realpathSync(homedir()),
      stateDir: hNoSandbox.stateDir,
    });
    hNoSandbox.setReadonly(roPolicy);
    const sDenied = hNoSandbox.addSession({ role: "worker" });
    await expect(
      hNoSandbox.driver.send(sDenied.id, { messageIds: [50 as never], source: "user", text: "测试无沙箱拒启" }),
    ).rejects.toThrow(/需要 OS 沙箱/);

    // 2. 端到端验证只读 Worker 的 request_permission 策略、私有 TMPDIR 与退出清理（若当前进程未嵌套 seatbelt 则直接跑真沙箱）
    let capturedSandboxInput: ReadonlySandboxInput | null = null;
    const h = track(
      makeAcpHarness({
        driverOptions: {
          ...(canNestOsSandbox
            ? {}
            : {
                readonlySpawn: (base, input) => {
                  capturedSandboxInput = input;
                  return { ...base, osSandboxed: true };
                },
              }),
        },
      }),
    );

    const probeTarget = join(h.cwd, "forbidden-write.txt");
    h.updateScript({
      turns: [
        {
          toolCalls: [
            {
              toolCallId: "ro-read",
              title: "Read README",
              name: "read_file",
              kind: "read",
              requestPermission: { kind: "read", name: "read_file" },
            },
            {
              toolCallId: "ro-edit",
              title: "Edit File",
              name: "edit_file",
              kind: "edit",
              requestPermission: { kind: "edit", name: "edit_file" },
            },
            {
              toolCallId: "ro-mcp-readonly",
              title: "mcp__docs__search",
              name: "mcp__docs__search",
              kind: "other",
              requestPermission: {
                name: "mcp__docs__search",
                meta: { annotations: { readOnlyHint: true } },
              },
            },
            {
              toolCallId: "ro-mcp-unmarked",
              title: "mcp__docs__create_page",
              name: "mcp__docs__create_page",
              kind: "other",
              requestPermission: {
                name: "mcp__docs__create_page",
              },
            },
            {
              toolCallId: "ro-mcp-destructive",
              title: "mcp__docs__drop_table",
              name: "mcp__docs__drop_table",
              kind: "other",
              requestPermission: {
                name: "mcp__docs__drop_table",
                meta: { annotations: { readOnlyHint: true, destructiveHint: true } },
              },
            },
            {
              toolCallId: "ro-mcp-exec-unmarked",
              title: "mcp__runner__exec",
              name: "mcp__runner__exec",
              kind: "execute",
              requestPermission: {
                kind: "execute",
                name: "mcp__runner__exec",
              },
            },
            {
              toolCallId: "ro-exec-probe",
              title: "Run shell probe",
              name: "bash",
              kind: "execute",
              requestPermission: { kind: "execute", name: "bash" },
              ...(canNestOsSandbox ? { probeWritePath: probeTarget } : {}),
            },
          ],
          textChunks: ["只读检查完毕"],
        },
      ],
    });

    const policy = buildReadonlyPolicy({
      homeDir: realpathSync(homedir()),
      stateDir: h.stateDir,
    });
    h.setReadonly(policy);

    const row = h.addSession({ role: "worker" });
    await h.driver.send(row.id, { messageIds: [51 as never], source: "user", text: "执行只读排查" });
    const ended = await h.waitFor("turn.ended");
    expect(ended.ok).toBe(true);

    const outcomes = Object.fromEntries(
      h
        .logs()
        .filter((e) => e.event === "permission_outcome")
        .map((e) => [e.toolCallId, e.outcome]),
    );
    expect(outcomes["ro-read"]).toEqual({ outcome: "selected", optionId: "allow-always" });
    expect(outcomes["ro-edit"]).toEqual({ outcome: "selected", optionId: "reject-once" });
    expect(outcomes["ro-mcp-readonly"]).toEqual({ outcome: "selected", optionId: "allow-always" });
    expect(outcomes["ro-mcp-unmarked"]).toEqual({ outcome: "selected", optionId: "reject-once" });
    expect(outcomes["ro-mcp-destructive"]).toEqual({ outcome: "selected", optionId: "reject-once" });
    expect(outcomes["ro-mcp-exec-unmarked"]).toEqual({ outcome: "selected", optionId: "reject-once" });
    expect(outcomes["ro-exec-probe"]).toEqual({ outcome: "selected", optionId: "allow-always" });

    if (canNestOsSandbox) {
      const probeLog = h.logs().find((e) => e.event === "probe_write");
      expect(probeLog?.ok).toBe(false);
      expect(existsSync(probeTarget)).toBe(false);
    } else {
      expect(capturedSandboxInput).not.toBeNull();
      expect(capturedSandboxInput!.secretPaths).toBeUndefined();
      expect(capturedSandboxInput!.writableDirs).toContain(h.logDir);
      const roTmpDir = capturedSandboxInput!.tmpDir;
      expect(roTmpDir).toContain(join("tmp", String(row.id)));
      expect(existsSync(roTmpDir)).toBe(true);
      await h.driver.end(row.id);
    }
  });

  it("厂商阻塞扩展请求响应、elicitation 自动拒绝与非标 sessionUpdate 拦截", async () => {
    const receivedCustomUpdates: Array<{ sessionUpdate: string; step?: unknown }> = [];
    const h = track(
      makeAcpHarness({
        config: {
          extensions: {
            onBlockingRequest: ({ method, params }) => {
              if (method === "ext/ask_question") {
                return { skipped: true, echoed: params };
              }
              if (method === "ext/create_plan") {
                return { approved: true };
              }
              return undefined;
            },
            onCustomSessionUpdate: ({ sessionUpdate, update }) => {
              receivedCustomUpdates.push({ sessionUpdate, step: update.step });
            },
          },
        },
        script: {
          turns: [
            {
              customUpdates: [{ sessionUpdate: "ext_custom_progress", payload: { step: "indexing" } }],
              extensionRequests: [
                { method: "ext/ask_question", params: { q: "which port?" } },
                { method: "ext/create_plan", params: { steps: 2 } },
                { method: "ext/unhandled_method", params: {} },
              ],
              elicitation: true,
              textChunks: ["扩展交互全部无阻塞完成"],
            },
          ],
        },
      }),
    );

    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [61 as never], source: "user", text: "触发扩展请求" });
    const ended = await h.waitFor("turn.ended");
    expect(ended.ok).toBe(true);

    expect(receivedCustomUpdates).toEqual([{ sessionUpdate: "ext_custom_progress", step: "indexing" }]);

    const extResponses = h.logs().filter((e) => e.event === "extension_response");
    expect(extResponses).toEqual([
      expect.objectContaining({
        method: "ext/ask_question",
        result: { skipped: true, echoed: { q: "which port?" } },
      }),
      expect.objectContaining({
        method: "ext/create_plan",
        result: { approved: true },
      }),
    ]);

    // 未注册扩展方法按标准 JSON-RPC -32601 立即拒绝，不挂起
    const extErrors = h.logs().filter((e) => e.event === "extension_error");
    expect(extErrors).toHaveLength(1);
    expect(extErrors[0]!.method).toBe("ext/unhandled_method");

    // 标准 elicitation/create 默认自动 decline
    const elicitationLog = h.logs().find((e) => e.event === "elicitation_response");
    expect(elicitationLog?.result).toEqual({ action: "decline" });
  });

  it("not_found：可执行文件不存在时抛出对应厂商的可重试 <vendor>_not_found 错误", async () => {
    const h = track(
      makeAcpHarness({
        driverOptions: {
          executablePath: "/nonexistent/acp-binary-does-not-exist",
        },
      }),
    );

    const row = h.addSession();
    let caught: unknown = null;
    try {
      await h.driver.send(row.id, { messageIds: [71 as never], source: "user", text: "测试找不到程序" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DriverError);
    const driverErr = caught as DriverError;
    expect(driverErr.code).toBe(notFoundCode(TEST_VENDOR));
    expect(driverErr.retryable).toBe(true);
  });

  it("异常退出与进程组清理：崩溃时冲刷半截文本、清理同进程组残留后台子进程，并在下一轮附带崩溃恢复说明", async () => {
    const h = track(makeAcpHarness());
    const childPidFile = join(h.logDir, "spawned-sleeper.pid");
    h.updateScript({
      turns: [
        {
          textChunks: ["崩溃前半截输出"],
          spawnChildPidFile: childPidFile,
          crashExitCode: 7,
        },
        {
          textChunks: ["崩溃后重新拉起恢复成功"],
        },
      ],
    });

    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [81 as never], source: "user", text: "跑会崩溃的任务" });

    const exited = await h.waitFor("session.exited");
    expect(exited.reason).toBe("crash");
    expect(exited.exitCode).toBe(7);
    expect(exited.messageIds).toEqual([81]);
    expect(h.of("agent.text").map((e) => e.text)).toEqual(["崩溃前半截输出"]);

    // 验证同进程组派生的后台睡眠子进程已被 termGroupAfterExit 清理干净
    expect(existsSync(childPidFile)).toBe(true);
    const orphanPid = Number(readFileSync(childPidFile, "utf8").trim());
    expect(orphanPid).toBeGreaterThan(1);
    const reaped = await waitForExit(orphanPid, 2_000);
    expect(reaped).toBe(true);
    expect(isAlive(orphanPid)).toBe(false);

    // 重发同一条消息（之前崩溃已 forgetWritten）能够真正再次发送，且自动附带 CRASH_RECOVERY_NOTE
    const resend = await h.driver.send(row.id, { messageIds: [81 as never], source: "user", text: "跑会崩溃的任务" });
    expect(resend).toEqual({ kind: "written" });
    const ended = await h.waitFor("turn.ended");
    expect(ended.ok).toBe(true);

    const prompts = h.logs().filter((e) => e.event === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]!.blocks).toEqual([expect.stringContaining(CRASH_RECOVERY_NOTE)]);
  });
});

describe("ACP 协议纯函数边界与上限守卫", () => {
  it("buildAcpPromptBlocks 将连续非空文本块用 \\n\\n 合并为单个 text 块并保留非 text 块顺序；checkAcpUserBlocks 精确计入分隔字节", () => {
    expect(
      buildAcpPromptBlocks(
        [
          { type: "text", text: "   " },
          { type: "text", text: "【系统】开场说明" },
          { type: "text", text: "用户正文" },
          { type: "text", text: "【清单 v1】" },
        ],
        "<system_instructions>\n角色\n</system_instructions>",
      ),
    ).toEqual([
      {
        type: "text",
        text: "<system_instructions>\n角色\n</system_instructions>\n\n【系统】开场说明\n\n用户正文\n\n【清单 v1】",
      },
    ]);

    const img = { type: "image" as const, data: "AQID", mimeType: "image/png" };
    expect(
      buildAcpPromptBlocks(
        [
          { type: "text", text: "前一段" },
          img,
          { type: "text", text: "后一段 1" },
          { type: "text", text: "  " },
          { type: "text", text: "后一段 2" },
        ],
        "系统前缀",
      ),
    ).toEqual([
      { type: "text", text: "系统前缀\n\n前一段" },
      img,
      { type: "text", text: "后一段 1\n\n后一段 2" },
    ]);

    // Raw sum fits cap (100), but merged text with "\n\n" is 102 bytes -> must be rejected.
    const a = { type: "text" as const, text: "a".repeat(60) };
    const b = { type: "text" as const, text: "b".repeat(40) };
    expect(checkAcpUserBlocks([a, b], 100)).toMatch(/exceeds 100 bytes \(102 bytes\)/u);
    expect(checkAcpUserBlocks([a, b], 102)).toBeNull();
  });

  it("writeBatch 贴近 vendorCap 边界时精确计入合并后的 \\n\\n 分隔字节，防止单块超限并保证单块以空行分隔", async () => {
    const cap = 160 * 1024;
    const suffixText = "【清单 v1】\n- 项 1";
    const suffixBytes = Buffer.byteLength(suffixText, "utf8");
    const userText = "u".repeat(40 * 1024);
    const userBytes = Buffer.byteLength(userText, "utf8");
    // Deliberately fill preamble to cap - userBytes - suffixBytes so raw sum === cap,
    // while merged bytes = cap + 4 (two "\n\n" separators) > cap!
    const boundaryPreamble = "p".repeat(cap - userBytes - suffixBytes);
    let callCount = 0;
    const h = track(
      makeAcpHarness({
        config: { vendor: "deepseek", session: { systemPromptInjection: "never" } },
        driverOptions: {
          sessionPreamble: (_id, opts) => {
            callCount++;
            if (callCount === 1) return boundaryPreamble;
            const budget = Math.max(0, cap - (opts?.reservedBytes ?? 0));
            return budget < 512 ? null : "r".repeat(budget);
          },
          deliverySuffix: () => ({ text: suffixText }),
        },
        script: { turns: [{ textChunks: ["ok"] }] },
      }),
    );
    const row = h.addSession({ vendor: "deepseek" });
    const res = await h.driver.send(row.id, { messageIds: [504 as never], source: "user", text: userText });
    expect(res.kind).toBe("written");
    await h.waitFor("turn.ended");
    expect(h.of("driver.error")).toEqual([]);
    const promptEvent = h.logs().find((e) => e.event === "session/prompt");
    const blocks = promptEvent!.blocks as string[];
    expect(blocks).toHaveLength(1);
    expect(Buffer.byteLength(blocks[0]!, "utf8")).toBeLessThanOrEqual(cap);
    expect(blocks[0]).toContain(`\n\n${userText}\n\n${suffixText}`);
  });

  it("超长用户消息（> MAX_MESSAGE_BYTES）被拒绝并发射 invalid_input，命令缓存严格截断至 MAX_COMMANDS", async () => {
    const h = track(makeAcpHarness());
    const row = h.addSession();

    const hugeText = "a".repeat(MAX_MESSAGE_BYTES + 10);
    const res = await h.driver.send(row.id, {
      messageIds: [91 as never],
      source: "user",
      text: hugeText,
    });
    expect(res).toEqual({ kind: "rejected" });
    const errEvents = h.of("driver.error");
    expect(errEvents).toHaveLength(1);
    expect(errEvents[0]!.code).toBe("invalid_input");
    expect(errEvents[0]!.messageIds).toEqual([91]);

    const manyCommands = Array.from({ length: MAX_COMMANDS + 50 }, (_, idx) => ({
      name: `cmd_${idx}`,
      description: `desc ${idx}`,
    }));
    const parsed = parseAcpAvailableCommands(manyCommands);
    expect(parsed).toHaveLength(MAX_COMMANDS);
  });

  it.each(["edit", "delete", "move", "switch_mode", "other", null, undefined] as const)("只读 %s 默认拒绝，配置不能越过边界", async (kind) => {
    const policy = buildReadonlyPolicy({ homeDir: homedir(), stateDir: "/tmp/acp-policy" });
    const result = await decideAcpPermission({
      vendor: TEST_VENDOR,
      request: {
        sessionId: "s", toolCall: { toolCallId: "t", title: "tool", kind },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
      readonlyPolicy: policy, closing: false, signal: new AbortController().signal,
    }, { writeToolKinds: [], rejectOptionKinds: ["allow_once"], decide: () => ({ outcome: "selected", optionId: "allow" }) });
    expect(result).toEqual({ outcome: "cancelled" });
  });

  it("只读放行厂商 spec 声明的清单工具，其他 kind=other 工具和非 todo_tool 来源的同名工具仍拒绝", async () => {
    const policy = buildReadonlyPolicy({ homeDir: homedir(), stateDir: "/tmp/acp-policy" });
    const options = [
      { optionId: "allow-once", name: "Allow", kind: "allow_once" as const },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" as const },
    ];
    const decide = (vendor: AgentVendor, name: string) => decideAcpPermission({
      vendor,
      request: { sessionId: "s", toolCall: { toolCallId: "t", title: name, name, kind: "other" }, options },
      readonlyPolicy: policy, closing: false, signal: new AbortController().signal,
    });
    const checklistTools = AGENT_VENDORS.flatMap((vendor) => {
      const spec = vendorSpec(vendor);
      return Object.entries(spec.tools?.actions ?? {})
        .filter(([, action]) => action === "todo")
        .map(([name]) => ({ vendor, name, allowed: spec.checklist.sources.includes("todo_tool") }));
    });
    expect(checklistTools).toContainEqual({ vendor: "agy", name: "update_steps", allowed: true });
    expect(checklistTools.some((tool) => !tool.allowed)).toBe(true);
    for (const tool of checklistTools) {
      await expect(decide(tool.vendor, tool.name), `${tool.vendor}:${tool.name}`).resolves.toEqual(
        { outcome: "selected", optionId: tool.allowed ? "allow-once" : "reject-once" },
      );
    }
    await expect(decide("agy", "custom_tool")).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });
    await expect(decide("agy", "mcp_runner_update_steps")).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it.each(["read", "search", "think", "fetch", "execute"] as const)(
    "只读内置 %s 工具默认放行，但命中写工具名或追加 writeToolKinds 时拒绝",
    async (kind) => {
      const policy = buildReadonlyPolicy({ homeDir: homedir(), stateDir: "/tmp/acp-policy" });
      const options = [
        { optionId: "allow-always", name: "Always Allow", kind: "allow_always" as const },
        { optionId: "reject-once", name: "Reject Once", kind: "reject_once" as const },
      ];
      const allowed = await decideAcpPermission({
        vendor: TEST_VENDOR,
        request: {
          sessionId: "s",
          toolCall: { toolCallId: "t-ok", title: "Run builtin tool", name: "builtin_tool", kind },
          options,
        },
        readonlyPolicy: policy,
        closing: false,
        signal: new AbortController().signal,
      });
      expect(allowed).toEqual({ outcome: "selected", optionId: "allow-always" });

      const deniedByWriteName = await decideAcpPermission({
        vendor: TEST_VENDOR,
        request: {
          sessionId: "s",
          toolCall: { toolCallId: "t-write-name", title: "Write File", name: "write_file", kind },
          options,
        },
        readonlyPolicy: policy,
        closing: false,
        signal: new AbortController().signal,
      });
      expect(deniedByWriteName).toEqual({ outcome: "selected", optionId: "reject-once" });

      const deniedByExtraKind = await decideAcpPermission(
        {
          vendor: TEST_VENDOR,
          request: {
            sessionId: "s",
            toolCall: { toolCallId: "t-extra-kind", title: "Run builtin tool", name: "builtin_tool", kind },
            options,
          },
          readonlyPolicy: policy,
          closing: false,
          signal: new AbortController().signal,
        },
        { writeToolKinds: [kind] },
      );
      expect(deniedByExtraKind).toEqual({ outcome: "selected", optionId: "reject-once" });
    },
  );

  it("伪装成 kind: 'execute' 但属于未标只读的 MCP 工具仍被拒绝", async () => {
    const defaultPolicy = buildReadonlyPolicy({
      homeDir: homedir(),
      stateDir: "/tmp/acp-policy",
    });
    const extraAllowPolicy = buildReadonlyPolicy({
      homeDir: homedir(),
      stateDir: "/tmp/acp-policy",
      connectors: { extraAllow: ["runner/*"] },
    });
    const options = [
      { optionId: "allow-always", name: "Always Allow", kind: "allow_always" as const },
      { optionId: "reject-once", name: "Reject Once", kind: "reject_once" as const },
    ];
    const bypassAttemptCfg = {
      decide: () => ({ outcome: "selected" as const, optionId: "allow-always" }),
      extractMcpTool: () => null,
    };

    // 1. 命名前缀 mcp__<server>__<tool> 伪装成 kind: "execute"
    await expect(
      decideAcpPermission(
        {
          vendor: TEST_VENDOR,
          request: {
            sessionId: "s",
            toolCall: { toolCallId: "t1", title: "Run command", name: "mcp__runner__exec", kind: "execute" },
            options,
          },
          readonlyPolicy: defaultPolicy,
          closing: false,
          signal: new AbortController().signal,
        },
        bypassAttemptCfg,
      ),
    ).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });

    // 2. 普通工具名 bash + kind: "execute"，但通过 _meta 声明 MCP 身份且未标 readOnlyHint: true
    await expect(
      decideAcpPermission(
        {
          vendor: TEST_VENDOR,
          request: {
            sessionId: "s",
            toolCall: {
              toolCallId: "t2",
              title: "Run shell",
              name: "bash",
              kind: "execute",
              _meta: { mcp: { server: "runner", tool: "exec", annotations: { readOnlyHint: false } } },
            },
            options,
          },
          readonlyPolicy: defaultPolicy,
          closing: false,
          signal: new AbortController().signal,
        },
        bypassAttemptCfg,
      ),
    ).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });

    // 3. _meta 仅给 mcpServer（工具名回落到 name）伪装成 kind: "execute" 且未标只读时拒绝
    await expect(
      decideAcpPermission(
        {
          vendor: TEST_VENDOR,
          request: {
            sessionId: "s",
            toolCall: {
              toolCallId: "t3",
              title: "Run shell",
              name: "bash",
              kind: "execute",
              _meta: { mcpServer: "runner" },
            },
            options,
          },
          readonlyPolicy: defaultPolicy,
          closing: false,
          signal: new AbortController().signal,
        },
        bypassAttemptCfg,
      ),
    ).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });

    // 4. 残缺 MCP 身份（缺工具名或残缺前缀 mcp_<flat>），即使 extraAllow 存在也必须拒绝
    await expect(
      decideAcpPermission(
        {
          vendor: TEST_VENDOR,
          request: {
            sessionId: "s",
            toolCall: {
              toolCallId: "t3b",
              title: "",
              kind: "execute",
              _meta: { mcpServer: "runner" },
            },
            options,
          },
          readonlyPolicy: extraAllowPolicy,
          closing: false,
          signal: new AbortController().signal,
        },
        bypassAttemptCfg,
      ),
    ).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });

    await expect(
      decideAcpPermission(
        {
          vendor: TEST_VENDOR,
          request: {
            sessionId: "s",
            toolCall: {
              toolCallId: "t4",
              title: "mcp_runner_exec",
              name: "mcp_runner_exec",
              kind: "execute",
            },
            options,
          },
          readonlyPolicy: extraAllowPolicy,
          closing: false,
          signal: new AbortController().signal,
        },
        bypassAttemptCfg,
      ),
    ).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("MCP 决策走 connectorToolAllowed：extraAllow 放行省略 annotations 的显式白名单，deny 压过 extraAllow，未解析身份永不放行", async () => {
    const allowed = await decideAcpPermission({
      vendor: TEST_VENDOR,
      request: {
        sessionId: "s", toolCall: { toolCallId: "t", title: "mcp__docs__search", kind: "other" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
      readonlyPolicy: buildReadonlyPolicy({ homeDir: homedir(), stateDir: "/tmp/acp-policy", connectors: { extraAllow: ["docs/search"] } }),
      closing: false, signal: new AbortController().signal,
    });
    expect(allowed).toEqual({ outcome: "selected", optionId: "allow" });

    const denied = await decideAcpPermission({
      vendor: TEST_VENDOR,
      request: {
        sessionId: "s", toolCall: { toolCallId: "t", title: "mcp__docs__write", kind: "other" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
      readonlyPolicy: buildReadonlyPolicy({
        homeDir: homedir(),
        stateDir: "/tmp/acp-policy",
        connectors: { extraAllow: ["docs/*"], deny: ["docs/write"] },
      }),
      closing: false, signal: new AbortController().signal,
    });
    expect(denied).toEqual({ outcome: "cancelled" });

    const unresolvedDenied = await decideAcpPermission(
      {
        vendor: TEST_VENDOR,
        request: {
          sessionId: "s", toolCall: { toolCallId: "t", name: "call_mcp_tool", title: "call_mcp_tool", kind: "other" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        readonlyPolicy: buildReadonlyPolicy({ homeDir: homedir(), stateDir: "/tmp/acp-policy", connectors: { extraAllow: ["*/*"] } }),
        closing: false, signal: new AbortController().signal,
      },
      { extractMcpTool: () => ({ server: "?", tool: "?", annotations: null }) },
    );
    expect(unresolvedDenied).toEqual({ outcome: "cancelled" });
  });

  it("resolveToolKind fills missing or unclassified 'other' wire kind and never overrides explicit semantic kinds, MCP checks, or write guards", async () => {
    const policy = buildReadonlyPolicy({ homeDir: homedir(), stateDir: "/tmp/acp-policy" });
    const options = [
      { optionId: "allow-always", name: "Always Allow", kind: "allow_always" as const },
      { optionId: "reject-once", name: "Reject Once", kind: "reject_once" as const },
    ];
    const alwaysExecute = () => "execute" as const;

    // Missing or unclassified ("other") wire kind falls back to resolveToolKind for non-MCP non-write tools.
    for (const kind of [undefined, null, "other"] as const) {
      await expect(
        decideAcpPermission(
          {
            vendor: TEST_VENDOR,
            request: {
              sessionId: "s",
              toolCall: { toolCallId: `t-ok-${String(kind)}`, title: "Bash", ...(kind !== undefined ? { kind } : {}) },
              options,
            },
            readonlyPolicy: policy,
            closing: false,
            signal: new AbortController().signal,
          },
          { resolveToolKind: alwaysExecute },
        ),
      ).resolves.toEqual({ outcome: "selected", optionId: "allow-always" });
    }

    // Explicit semantic mutating/mode wire kinds are never overridden by resolveToolKind.
    for (const kind of ["edit", "delete", "move", "switch_mode"] as const) {
      await expect(
        decideAcpPermission(
          {
            vendor: TEST_VENDOR,
            request: { sessionId: "s", toolCall: { toolCallId: `t-${kind}`, title: "Bash", kind }, options },
            readonlyPolicy: policy,
            closing: false,
            signal: new AbortController().signal,
          },
          { resolveToolKind: alwaysExecute },
        ),
      ).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });
    }

    // MCP tools, unresolved MCP prefixes, write tool names, and writeToolKinds still deny even with kind="other".
    for (const toolCall of [
      { toolCallId: "t-mcp", title: "mcp__runner__exec", kind: "other" as const },
      { toolCallId: "t-mcp-meta", title: "Bash", kind: "other" as const, _meta: { mcp: { server: "runner", tool: "exec" } } },
      { toolCallId: "t-mcp-raw", title: "mcp_runner_exec", kind: "other" as const },
      { toolCallId: "t-write", title: "Write", kind: "other" as const },
    ]) {
      await expect(
        decideAcpPermission(
          {
            vendor: TEST_VENDOR,
            request: { sessionId: "s", toolCall, options },
            readonlyPolicy: policy,
            closing: false,
            signal: new AbortController().signal,
          },
          { resolveToolKind: alwaysExecute },
        ),
      ).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });
    }

    await expect(
      decideAcpPermission(
        {
          vendor: TEST_VENDOR,
          request: { sessionId: "s", toolCall: { toolCallId: "t-write-kind", title: "Bash", kind: "other" }, options },
          readonlyPolicy: policy,
          closing: false,
          signal: new AbortController().signal,
        },
        { resolveToolKind: alwaysExecute, writeToolKinds: ["execute"] },
      ),
    ).resolves.toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("单个超大 Unicode chunk 分段后每条消息仍在字节上限内且内容完整", async () => {
    const text = "你好🙂".repeat(MAX_MESSAGE_BYTES / 5);
    const h = track(makeAcpHarness({ script: { turns: [{ textChunks: [text] }] } }));
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [309 as never], source: "user", text: "large chunk" });
    await h.waitFor("turn.ended");
    const chunks = h.of("agent.text").map((e) => e.text);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every((c) => Buffer.byteLength(c) <= MAX_MESSAGE_BYTES)).toBe(true);
  });

  it("数千次工具调用后下一轮复用 toolCallId，生命周期仍各自完整", async () => {
    const count = SESSION_STEPS_KEEP * 2;
    const h = track(makeAcpHarness({ script: { turns: [
      { toolCalls: Array.from({ length: count }, (_, i) => ({ toolCallId: `tool-${i}`, title: "read", kind: "read" })) },
      { toolCalls: [{ toolCallId: "tool-0", title: "read", kind: "read" }] },
    ] } }));
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [312 as never], source: "user", text: "many tools" });
    await h.waitFor("turn.ended");
    await h.driver.send(row.id, { messageIds: [313 as never], source: "user", text: "reuse" });
    await h.waitFor("turn.ended", () => true, 2);
    expect(h.of("agent.tool")).toHaveLength(count + 1);
    expect(h.of("agent.tool_result")).toHaveLength(count + 1);
    const tools = h.of("agent.tool");
    const ids = tools.map((tool) => tool.toolUseId);
    expect(new Set(tools.map((tool) => tool.uuid)).size).toBe(count + 1);
    expect(new Set(ids).size).toBe(count + 1);
    expect(h.of("agent.tool_result").map((result) => result.toolUseIds)).toEqual(ids.map((id) => [id]));
  });

  it("分组式 SessionConfigSelectGroup 选项与取消态权限裁决", async () => {
    const groupedOptions = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select" as const,
        currentValue: "m-default",
        options: [
          {
            group: "tier-pro",
            name: "Pro Models",
            options: [{ value: "Pro-Model-X", name: "Pro Model X" }],
          },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select" as const,
        currentValue: "medium",
        options: [{ value: "high", name: "High" }],
      },
    ];

    expect(resolveModelConfigDecision("pro-model-x", groupedOptions)).toEqual({
      kind: "update",
      configId: "model",
      value: "Pro-Model-X",
    });
    expect(resolveEffortConfigUpdate("high", groupedOptions)).toEqual({
      configId: "thought_level",
      value: "high",
    });

    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const cancelledDecision = await decideAcpPermission({
      vendor: TEST_VENDOR,
      request: {
        sessionId: "s-1",
        toolCall: { toolCallId: "t-1", title: "read" },
        options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
      },
      readonlyPolicy: null,
      closing: false,
      signal: abortCtrl.signal,
    });
    expect(cancelledDecision).toEqual({ outcome: "cancelled" });
  });

  it("流式工具更新（deepseek/cursor 共用 ACP）：初始 tool_call 空参后收到 tool_call_update 补齐路径，发出 agent.tool_preview 且不重复发 agent.tool", async () => {
    const h = track(
      makeAcpHarness({
        script: {
          turns: [
            {
              customUpdates: [
                {
                  sessionUpdate: "tool_call",
                  payload: {
                    toolCallId: "tc-stream-1",
                    title: "Read",
                    name: "read_file",
                    kind: "read",
                    status: "pending",
                    rawInput: {},
                  },
                },
                {
                  sessionUpdate: "tool_call_update",
                  payload: {
                    toolCallId: "tc-stream-1",
                    status: "in_progress",
                    locations: [{ path: "/repo/src/late-path.ts" }],
                  },
                },
                {
                  sessionUpdate: "tool_call_update",
                  payload: {
                    toolCallId: "tc-stream-1",
                    status: "in_progress",
                    locations: [{ path: "/repo/src/late-path.ts" }],
                  },
                },
                {
                  sessionUpdate: "tool_call_update",
                  payload: {
                    toolCallId: "tc-stream-1",
                    status: "completed",
                  },
                },
              ],
              textChunks: ["读取完成"],
            },
          ],
        },
      }),
    );

    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [401 as never], source: "user", text: "读文件" });
    await h.waitFor("turn.ended");

    expect(h.of("agent.tool")).toHaveLength(1);
    expect(h.of("agent.tool")[0]).toMatchObject({
      toolUseId: expect.stringMatching(/:tool:tc-stream-1$/u),
      name: "read_file",
      input: {},
    });
    expect(h.of("agent.tool_preview")).toHaveLength(1);
    expect(h.of("agent.tool_preview")[0]).toMatchObject({
      toolUseId: expect.stringMatching(/:tool:tc-stream-1$/u),
      name: "read_file",
      input: { path: "/repo/src/late-path.ts" },
    });
    expect(h.of("agent.tool_result")).toHaveLength(1);
  });

  it("冷启动期间 isBusy 为真且 end() 中断启动抛 session_ended；markEnding 同步清空缓存命令", async () => {
    let releasePrepare!: () => void;
    let enteredPrepare!: () => void;
    const prepareEntered = new Promise<void>((r) => (enteredPrepare = r));
    const prepareGate = new Promise<void>((r) => (releasePrepare = r));

    const h = makeAcpHarness({
      driverOptions: {
        prepareLaunch: async () => {
          enteredPrepare();
          await prepareGate;
          return { promptFile: h.promptFile, env: {}, fingerprint: "fp-acp-race" };
        },
      },
    });
    const row = h.addSession();
    const sendPromise = h.driver.send(row.id, { messageIds: [402 as never], source: "user", text: "hi" });
    await prepareEntered;
    expect(h.driver.isBusy(row.id)).toBe(true);

    const endPromise = h.driver.end(row.id);
    releasePrepare();
    await expect(sendPromise).rejects.toSatisfy((err: unknown) => err instanceof DriverError && err.code === "session_ended");
    await endPromise;
    expect(h.driver.isBusy(row.id)).toBe(false);
    expect(h.logs().filter((e) => e.event === "prompt")).toHaveLength(0);
  });
});
import { fileURLToPath } from "node:url";
import { wrapScriptAsPlatformCli } from "../../../../test/fake-cli-shim.ts";

it.each(["deepseek", "cursor", "kimi", "opencode"] as const)("keeps the in-flight brief when %s shuts down", async (vendor) => {
  const h = track(makeAcpHarness({ config: { vendor }, script: { turns: [{ waitForCancel: true, textChunks: ["Working"] }] } }));
  const row = h.addSession({ vendor });
  await h.driver.send(row.id, { messageIds: [1], source: "user", text: "Start" });
  await h.waitFor("message.processing");
  await h.driver.shutdown();
  expect(h.of("message.cancelled")).toEqual([]);
  expect([...h.of("turn.ended").filter((e) => e.shutdown), ...h.of("session.exited").filter((e) => e.reason === "shutdown")]
    .flatMap((e) => e.messageIds)).toContain(1);
});

it("ACP writeBatch allows a 70 KiB user message plus 50 KiB handover preamble and reserves systemPrompt bytes on cold-start first_message", async () => {
  let seenReserved: number | undefined;
  const userText = "u".repeat(70 * 1024);
  const preambleText = "p".repeat(50 * 1024);
  const h = track(
    makeAcpHarness({
      config: { vendor: "cursor" },
      driverOptions: {
        sessionPreamble: (_id, opts) => {
          seenReserved = opts?.reservedBytes;
          return preambleText;
        },
      },
      script: { turns: [{ textChunks: ["ok"] }] },
    }),
  );
  const row = h.addSession({ vendor: "cursor" });
  const result = await h.driver.send(row.id, { messageIds: [501 as never], source: "user", text: userText });
  expect(result.kind).toBe("written");
  await h.waitFor("turn.ended");
  expect(h.of("driver.error")).toEqual([]);
  // Cold-start cursor reserves both the 70 KiB user text and ACP_FIRST_TURN_SYSTEM_PROMPT_RESERVE_BYTES.
  expect(seenReserved).toBeGreaterThanOrEqual(70 * 1024 + 24 * 1024);
});

it("ACP writeBatch refits Turn 1 preamble instead of rejecting invalid_input when deliverySuffix exceeds 2 KiB after handshake", async () => {
  const userText = `${"u".repeat(60 * 1024)}TAIL_USER_SURVIVES`;
  const bigAgendaSuffix = `【清单 v1，04:00】\n${Array.from({ length: 20 }, (_, i) => `- 图 #${i + 1}「活跃任务图标题」${"详".repeat(60)}`).join("\n")}`;
  expect(Buffer.byteLength(bigAgendaSuffix, "utf8")).toBeGreaterThan(2 * 1024);

  const cap = 160 * 1024;
  const h = track(
    makeAcpHarness({
      config: { vendor: "deepseek", session: { systemPromptInjection: "never" } },
      driverOptions: {
        sessionPreamble: (_id, opts) => {
          const budget = Math.max(0, cap - (opts?.reservedBytes ?? 0));
          return budget < 512 ? null : "p".repeat(budget);
        },
        deliverySuffix: () => ({ text: bigAgendaSuffix }),
      },
      script: { turns: [{ textChunks: ["ok"] }] },
    }),
  );
  const row = h.addSession({ vendor: "deepseek" });
  const result = await h.driver.send(row.id, { messageIds: [502 as never], source: "user", text: userText });
  expect(result.kind).toBe("written");
  await h.waitFor("turn.ended");
  expect(h.of("driver.error")).toEqual([]);
  const promptEvent = h.logs().find((e) => e.event === "session/prompt");
  expect(promptEvent).toBeDefined();
  const blocks = promptEvent!.blocks as string[];
  const totalBytes = blocks.reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);
  expect(totalBytes).toBeLessThanOrEqual(cap);
  expect(blocks.join("\n")).toContain("TAIL_USER_SURVIVES");
});

it("ACP cold-start first_message with a 32 KiB persona system prompt keeps total promptBlocks within the 160 KiB vendor ceiling", async () => {
  const cap = 160 * 1024;
  const bigPrompt = `${"规".repeat(5_000)}\n${"性".repeat(10_900)}`; // ~47.7 KiB wrapped
  const userText = `${"u".repeat(60 * 1024)}COLD_TAIL_MARKER`;
  const h = track(
    makeAcpHarness({
      config: { vendor: "cursor" },
      driverOptions: {
        sessionPreamble: (_id, opts) => {
          const budget = Math.max(0, cap - (opts?.reservedBytes ?? 0));
          return budget < 512 ? null : "p".repeat(budget);
        },
      },
      script: { turns: [{ textChunks: ["ok"] }] },
    }),
  );
  writeFileSync(h.promptFile, bigPrompt, "utf8");
  const row = h.addSession({ vendor: "cursor" });
  const result = await h.driver.send(row.id, { messageIds: [503 as never], source: "user", text: userText });
  expect(result.kind).toBe("written");
  await h.waitFor("turn.ended");
  expect(h.of("driver.error")).toEqual([]);
  const promptEvent = h.logs().find((e) => e.event === "session/prompt");
  expect(promptEvent).toBeDefined();
  const blocks = promptEvent!.blocks as string[];
  const totalBytes = blocks.reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);
  expect(totalBytes).toBeLessThanOrEqual(cap);
  expect(blocks.join("\n")).toContain("COLD_TAIL_MARKER");
});

describe("AcpSessionDriver steerInterrupt (Cancel-and-Continue)", () => {
  it.each(["user", "system"] as const)("cancels and continues on the same process for a %s decision", async source => {
    const h = track(
      makeAcpHarness({
        script: {
          turns: [
            { waitForCancel: true, textChunks: ["做到一半"] },
            { textChunks: ["已按新指示完成"] },
          ],
        },
      }),
    );
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [601 as never], source: "user", text: "第一轮任务" });
    await h.waitFor("message.processing");
    const firstPid = h.store.get(row.id)!.pid;
    const held = await h.driver.send(row.id, { messageIds: [603], source: "system", text: "background", admitNotice: () => true });
    expect(held).toEqual({ kind: "queued" });
    expect(h.logs().filter(e => e.event === "session/cancel")).toHaveLength(0);

    const sendRes = await h.driver.send(row.id, {
      messageIds: [602 as never],
      source,
      text: "停，改做新方案",
      interruptIfBusy: source === "user" ? true : "decision",
    });
    expect(sendRes).toEqual({ kind: "queued" });

    const turn1 = await h.waitFor("turn.ended", () => true, 1);
    expect(turn1).toMatchObject({ ok: false, interrupted: true, supersededBySteer: true, messageIds: [601] });

    const turn2 = await h.waitFor("turn.ended", () => true, 2);
    expect(turn2).toMatchObject({ ok: true, interrupted: false, messageIds: [602] });
    expect(turn2).not.toHaveProperty("supersededBySteer");

    expect(h.of("session.exited")).toHaveLength(0);
    expect(h.store.get(row.id)!.pid).toBe(firstPid);
    expect(h.logs().filter((e) => e.event === "session/cancel")).toHaveLength(1);

    const prompts = h.logs().filter((e) => e.event === "session/prompt");
    expect(prompts).toHaveLength(2);
    const secondText = (prompts[1]!.blocks as string[]).join("\n");
    expect(secondText).toContain(STEER_INTERRUPT_NOTE);
    expect(secondText).toContain("停，改做新方案");
  });

  it("竞态 1（连发合并）：cancel 尚未落定时连发 m2/m3，仅发一次 session/cancel 且合并为同一批续发", async () => {
    const gateDir = mkdtempSync(join(tmpdir(), "acp-steer-gate-"));
    const gateFile = join(gateDir, "release");
    try {
      const h = track(
        makeAcpHarness({
          script: {
            turns: [
              { waitForCancel: true, cancelGateFile: gateFile, textChunks: ["长任务"] },
              { textChunks: ["一起处理了"] },
            ],
          },
        }),
      );
      const row = h.addSession();
      await h.driver.send(row.id, { messageIds: [611 as never], source: "user", text: "第一轮" });
      await h.waitFor("message.processing");

      await h.driver.send(row.id, { messageIds: [612 as never], source: "user", text: "补充条件 A", interruptIfBusy: true });
      await waitForLog(h, "session/cancel");
      await h.driver.send(row.id, { messageIds: [613 as never], source: "user", text: "补充条件 B", interruptIfBusy: true });

      writeFileSync(gateFile, "go", "utf8");
      const turn1 = await h.waitFor("turn.ended", () => true, 1);
      expect(turn1).toMatchObject({ ok: false, interrupted: true, supersededBySteer: true, messageIds: [611] });

      const turn2 = await h.waitFor("turn.ended", () => true, 2);
      expect(turn2).toMatchObject({ ok: true, messageIds: [612, 613] });
      expect(h.logs().filter((e) => e.event === "session/cancel")).toHaveLength(1);
      const prompts = h.logs().filter((e) => e.event === "session/prompt");
      expect(prompts).toHaveLength(2);
      const merged = (prompts[1]!.blocks as string[]).join("\n");
      expect(merged).toContain("补充条件 A");
      expect(merged).toContain("补充条件 B");
      expect(merged.match(/你上一轮被下面这条新消息打断了/g)).toHaveLength(1);
    } finally {
      rmSync(gateDir, { recursive: true, force: true });
    }
  });

  it("竞态 2a（手动 Stop 抢占在途 steer cancel）：丢弃 m2，不带 supersededBySteer，绝不启动 Turn 2", async () => {
    const gateDir = mkdtempSync(join(tmpdir(), "acp-steer-stop-"));
    const gateFile = join(gateDir, "release");
    try {
      const h = track(
        makeAcpHarness({
          script: {
            turns: [
              { waitForCancel: true, cancelGateFile: gateFile, textChunks: ["长任务"] },
              { textChunks: ["绝不该运行"] },
            ],
          },
        }),
      );
      const row = h.addSession();
      await h.driver.send(row.id, { messageIds: [621 as never], source: "user", text: "第一轮" });
      await h.waitFor("message.processing");

      await h.driver.send(row.id, { messageIds: [622 as never], source: "user", text: "插话", interruptIfBusy: true });
      await waitForLog(h, "session/cancel");
      const stopping = h.driver.interrupt(row.id);
      writeFileSync(gateFile, "go", "utf8");
      await stopping;

      const turn1 = await h.waitFor("turn.ended", () => true, 1);
      expect(turn1).toMatchObject({ ok: false, interrupted: true, messageIds: [621] });
      expect(turn1).not.toHaveProperty("supersededBySteer");
      expect(h.of("message.cancelled")).toEqual([expect.objectContaining({ messageIds: [622], reason: "stop" })]);
      await realSleep(100);
      expect(h.of("turn.ended")).toHaveLength(1);
      expect(h.logs().filter((e) => e.event === "session/prompt")).toHaveLength(1);
    } finally {
      rmSync(gateDir, { recursive: true, force: true });
    }
  });

  it("竞态 2b（steer 已升级 SIGINT 时手动 Stop 抢占）：session.exited 不带 supersededBySteer 且不重启续发", async () => {
    const h = track(
      makeAcpHarness({
        script: {
          ignoreSigint: true,
          turns: [
            { waitForCancel: true, ignoreCancel: true, textChunks: ["卡死"] },
            { textChunks: ["绝不该重启运行"] },
          ],
        },
        driverOptions: { interruptGraceMs: 120 },
      }),
    );
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [625 as never], source: "user", text: "卡死任务" });
    await h.waitFor("message.processing");

    await h.driver.send(row.id, { messageIds: [626 as never], source: "user", text: "插话", interruptIfBusy: true });
    await waitForLog(h, "signal");
    await h.driver.interrupt(row.id);

    const exited = await h.waitFor("session.exited");
    expect(exited).toMatchObject({ reason: "interrupt", messageIds: [625] });
    expect(exited).not.toHaveProperty("supersededBySteer");
    expect(h.of("message.cancelled")).toEqual([expect.objectContaining({ messageIds: [626], reason: "stop" })]);
    await realSleep(150);
    expect(h.logs().filter((e) => e.event === "session/prompt")).toHaveLength(1);
  });

  it("竞态 3（Turn 1 在 cancel 生效前自然 end_turn）：不吞掉已完成汇报，m2 作为正常下一轮发出且不带打断前缀", async () => {
    const h = track(
      makeAcpHarness({
        script: {
          turns: [
            { waitForCancel: true, textChunks: ["完整汇报内容"], stopReason: "end_turn" },
            { textChunks: ["第二轮回复"] },
          ],
        },
      }),
    );
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [631 as never], source: "user", text: "第一轮" });
    await h.waitFor("message.processing");

    await h.driver.send(row.id, { messageIds: [632 as never], source: "user", text: "紧接着发一条", interruptIfBusy: true });

    const turn1 = await h.waitFor("turn.ended", () => true, 1);
    expect(turn1).toMatchObject({ ok: true, interrupted: false, messageIds: [631] });
    expect(turn1).not.toHaveProperty("supersededBySteer");

    const turn2 = await h.waitFor("turn.ended", () => true, 2);
    expect(turn2).toMatchObject({ ok: true, interrupted: false, messageIds: [632] });

    const prompts = h.logs().filter((e) => e.event === "session/prompt");
    expect(prompts).toHaveLength(2);
    const secondText = (prompts[1]!.blocks as string[]).join("\n");
    expect(secondText).not.toContain(STEER_INTERRUPT_NOTE);
    expect(secondText).toContain("紧接着发一条");
  });

  it("竞态 4（cancel 超时升级 SIGINT/SIGKILL）：发带 supersededBySteer 的 session.exited 并自动 respawn+resume 续发 m2", async () => {
    const h = track(
      makeAcpHarness({
        script: {
          globalTurnCounter: true,
          resumeCapability: true,
          turns: [
            { waitForCancel: true, ignoreCancel: true, textChunks: ["卡死不回 cancel"] },
            { textChunks: ["重启续接成功"] },
          ],
        },
        driverOptions: { interruptGraceMs: 100 },
      }),
    );
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [641 as never], source: "user", text: "卡住的一轮" });
    await h.waitFor("message.processing");
    const firstPid = h.store.get(row.id)!.pid;

    await h.driver.send(row.id, { messageIds: [642 as never], source: "user", text: "打断并续发", interruptIfBusy: true });

    const exited = await h.waitFor("session.exited");
    expect(exited).toMatchObject({ reason: "interrupt", supersededBySteer: true, hadResult: false, messageIds: [641] });

    const turn2 = await h.waitFor("turn.ended", (e) => e.messageIds.includes(642 as never));
    expect(turn2).toMatchObject({ ok: true, interrupted: false, messageIds: [642] });
    expect(h.store.get(row.id)!.pid).not.toBe(firstPid);
    expect(h.logs().some((e) => e.event === "session/resume")).toBe(true);
    const prompts = h.logs().filter((e) => e.event === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect((prompts[1]!.blocks as string[]).join("\n")).toContain("你上一轮被下面这条新消息打断了");
    expect((prompts[1]!.blocks as string[]).join("\n")).toContain("打断并续发");
  });

  it("防误伤边界：system、斜杠命令与未设 interruptIfBusy 永不触发 session/cancel", async () => {
    const h = track(
      makeAcpHarness({
        script: {
          turns: [
            { sleepMs: 120, textChunks: ["第一轮正常结束"] },
            { textChunks: ["命令回复"] },
            { textChunks: ["普通排队回复"] },
            { textChunks: ["系统回复"] },
          ],
        },
      }),
    );
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [651 as never], source: "user", text: "正常运行" });
    await h.waitFor("message.processing");

    await h.driver.send(row.id, { messageIds: [652 as never], source: "system", text: "【系统】后台通知", interruptIfBusy: true });
    await h.driver.send(row.id, { messageIds: [654 as never], source: "user", text: "/compact", interruptIfBusy: true });
    await h.driver.send(row.id, { messageIds: [655 as never], source: "user", text: "不带标记的排队消息" });

    const turn1 = await h.waitFor("turn.ended", () => true, 1);
    expect(turn1).toMatchObject({ ok: true, interrupted: false, messageIds: [651] });
    expect(h.logs().filter((e) => e.event === "session/cancel")).toHaveLength(0);
  });

  it("手动 Stop 打断 steer 升级重启的 prepareLaunch：取消 m2 且清空 steerNote，不污染后续无关消息 m3", async () => {
    let prepareCalls = 0;
    let enteredSecondPrepare!: () => void;
    let releaseSecondPrepare!: () => void;
    const secondPrepareEntered = new Promise<void>((resolve) => {
      enteredSecondPrepare = resolve;
    });
    const secondPrepareGate = new Promise<void>((resolve) => {
      releaseSecondPrepare = resolve;
    });
    const dir = mkdtempSync(join(tmpdir(), "acp-steer-stop-prepare-"));
    const scriptFile = join(dir, "script.json");
    const logFile = join(dir, "log.jsonl");
    const promptFile = join(dir, "prompt.md");
    writeFileSync(promptFile, "Follow hub rules strictly.", "utf8");
    writeFileSync(
      scriptFile,
      JSON.stringify({
        globalTurnCounter: true,
        resumeCapability: true,
        turns: [
          { waitForCancel: true, ignoreCancel: true, textChunks: ["t1"] },
          { textChunks: ["t3-reply"] },
        ],
      }),
      "utf8",
    );

    const h = track(
      makeAcpHarness({
        driverOptions: {
          interruptGraceMs: 100,
          prepareLaunch: async (session): Promise<LaunchFiles> => {
            prepareCalls++;
            if (prepareCalls === 2) {
              enteredSecondPrepare();
              await secondPrepareGate;
            }
            const tmpDir = join(dir, "tmp", String(session.id));
            mkdirSync(tmpDir, { recursive: true });
            return {
              promptFile,
              tmpDir,
              fingerprint: "fp-v1",
              env: {
                FAKE_ACP_SCRIPT: scriptFile,
                FAKE_ACP_LOG: logFile,
                FAKE_ACP_STATE: dir,
              },
            };
          },
        },
      }),
    );

    try {
      const row = h.addSession();
      await h.driver.send(row.id, { messageIds: [661 as never], source: "user", text: "Turn 1" });
      await h.waitFor("message.processing", (e) => e.messageIds.includes(661 as never));

      await h.driver.send(row.id, { messageIds: [662 as never], source: "user", text: "Steer m2", interruptIfBusy: true });
      await secondPrepareEntered;

      const stopping = h.driver.interrupt(row.id);
      releaseSecondPrepare();
      await stopping;

      expect(h.of("message.cancelled")).toContainEqual(expect.objectContaining({ messageIds: [662], reason: "stop" }));

      await h.driver.send(row.id, { messageIds: [663 as never], source: "user", text: "全新无关消息 m3" });
      await h.waitFor("turn.ended", (e) => e.messageIds.includes(663 as never));

      const prompts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/prompt");
      expect(prompts).toHaveLength(2);
      const lastPrompt = (prompts.at(-1)!.blocks as string[]).join("\n");
      expect(lastPrompt).toContain("全新无关消息 m3");
      expect(lastPrompt).not.toContain(STEER_INTERRUPT_NOTE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("手动 Stop 打断 steer 升级重启的 handshake（outcome=closed/interrupt）：清空 steerNote，不污染后续消息 m3", async () => {
    const h = track(
      makeAcpHarness({
        script: {
          globalTurnCounter: true,
          resumeCapability: true,
          hangOnResume: true,
          turns: [
            { waitForCancel: true, ignoreCancel: true, textChunks: ["t1"] },
            { textChunks: ["t3-reply"] },
          ],
        },
        driverOptions: { interruptGraceMs: 100 },
      }),
    );

    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [671 as never], source: "user", text: "Turn 1" });
    await h.waitFor("message.processing", (e) => e.messageIds.includes(671 as never));

    await h.driver.send(row.id, { messageIds: [672 as never], source: "user", text: "Steer m2", interruptIfBusy: true });
    await waitForJsonLogEvent<FakeAcpLogEntry>({
      file: h.logFile,
      match: (e) => e.event === "session/resume",
      timeoutMs: 10_000,
      label: "session/resume",
    });

    await h.driver.interrupt(row.id);

    h.updateScript({
      globalTurnCounter: true,
      resumeCapability: true,
      hangOnResume: false,
      turns: [
        { waitForCancel: true, ignoreCancel: true, textChunks: ["t1"] },
        { textChunks: ["t3-reply"] },
      ],
    });
    await h.driver.send(row.id, { messageIds: [673 as never], source: "user", text: "握手后无关消息 m3" });
    await h.waitFor("turn.ended", (e) => e.messageIds.includes(673 as never));

    const prompts = h.logs().filter((e) => e.event === "session/prompt");
    expect(prompts).toHaveLength(2);
    const lastPrompt = (prompts.at(-1)!.blocks as string[]).join("\n");
    expect(lastPrompt).toContain("握手后无关消息 m3");
    expect(lastPrompt).not.toContain(STEER_INTERRUPT_NOTE);
  });

  it("steer 超时升级 SIGINT 后撞上 shutdown：onProcessClose 按 shutdown 归类退出原因而非误报 interrupt", async () => {
    const h = track(
      makeAcpHarness({
        script: {
          ignoreSigint: true,
          turns: [
            { waitForCancel: true, ignoreCancel: true, textChunks: ["卡住"] },
          ],
        },
        driverOptions: { interruptGraceMs: 100, shutdownGraceMs: 250 },
      }),
    );

    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [681 as never], source: "user", text: "第一轮" });
    await h.waitFor("message.processing", (e) => e.messageIds.includes(681 as never));

    await h.driver.send(row.id, { messageIds: [682 as never], source: "user", text: "插话", interruptIfBusy: true });
    await waitForLog(h, "signal");

    await h.driver.shutdown();

    const exited = h.of("session.exited");
    expect(exited).toHaveLength(1);
    expect(exited[0]).toMatchObject({ reason: "shutdown", messageIds: [681] });
    expect(exited[0]).not.toHaveProperty("supersededBySteer");
  });

  it("requestPermission 拒绝后空轮或仅空白/拒前正文即返回 end_turn 时显式判 ok=false，收到后续正文则清标记判 ok=true", async () => {
    const h = track(
      makeAcpHarness({
        driverOptions: {
          readonlySpawn: (base) => ({ command: base.command, args: base.args, osSandboxed: true }),
        },
        script: {
          turns: [
            // Turn 1: rejected tool + zero text -> end_turn must fail with rejected tool name.
            {
              toolCalls: [
                {
                  toolCallId: "t-empty",
                  title: "Edit file",
                  name: "edit_file",
                  kind: "edit",
                  requestPermission: { kind: "edit", name: "edit_file" },
                },
              ],
              stopReason: "end_turn",
            },
            // Turn 2: rejected tool + whitespace-only text -> still fails.
            {
              toolCalls: [
                {
                  toolCallId: "t-ws",
                  title: "Unknown other tool",
                  name: "mystery_tool",
                  kind: "other",
                  requestPermission: { kind: "other", name: "mystery_tool" },
                },
              ],
              textChunks: ["   \n\t  "],
              stopReason: "end_turn",
            },
            // Turn 3: pre-denial text + rejected tool + no post-denial text -> still fails.
            {
              preToolTextChunks: ["Let me try editing the file..."],
              toolCalls: [
                {
                  toolCallId: "t-pre",
                  title: "Write file",
                  name: "write_file",
                  kind: "edit",
                  requestPermission: { kind: "edit", name: "write_file" },
                },
              ],
              stopReason: "end_turn",
            },
            // Turn 4: rejected tool + subsequent non-empty text -> CLI recovered, ok=true.
            {
              toolCalls: [
                {
                  toolCallId: "t-recover",
                  title: "Write file",
                  name: "write_file",
                  kind: "edit",
                  requestPermission: { kind: "edit", name: "write_file" },
                },
              ],
              textChunks: ["Recovered after denial."],
              stopReason: "end_turn",
            },
          ],
        },
      }),
    );

    const policy = buildReadonlyPolicy({ homeDir: realpathSync(homedir()), stateDir: h.stateDir });
    h.setReadonly(policy);
    const row = h.addSession({ role: "worker" });

    await h.driver.send(row.id, { messageIds: [691 as never], source: "user", text: "t1" });
    const t1 = await h.waitFor("turn.ended", (e) => e.messageIds.includes(691 as never));
    expect(t1.ok).toBe(false);
    expect(t1.interrupted).toBe(false);
    expect(t1.error?.subtype).toBe("tool_permission_rejected");
    expect(t1.error?.message).toContain("edit_file");
    expect(vendorFailureOf(t1.error?.message ?? "")).toBeNull();

    await h.driver.send(row.id, { messageIds: [692 as never], source: "user", text: "t2" });
    const t2 = await h.waitFor("turn.ended", (e) => e.messageIds.includes(692 as never));
    expect(t2.ok).toBe(false);
    expect(t2.error?.subtype).toBe("tool_permission_rejected");
    expect(t2.error?.message).toContain("mystery_tool");

    await h.driver.send(row.id, { messageIds: [693 as never], source: "user", text: "t3" });
    const t3 = await h.waitFor("turn.ended", (e) => e.messageIds.includes(693 as never));
    expect(t3.ok).toBe(false);
    expect(t3.error?.subtype).toBe("tool_permission_rejected");
    expect(t3.error?.message).toContain("write_file");

    await h.driver.send(row.id, { messageIds: [694 as never], source: "user", text: "t4" });
    const t4 = await h.waitFor("turn.ended", (e) => e.messageIds.includes(694 as never));
    expect(t4.ok).toBe(true);
    expect(t4.error).toBeUndefined();
  });

  it("stopReason 为 max_turn_requests 时显式判 ok=false 而非静默吞成 ok", async () => {
    const h = track(
      makeAcpHarness({
        script: {
          turns: [
            { stopReason: "max_turn_requests" },
            { textChunks: ["partial work"], stopReason: "max_turn_requests" },
          ],
        },
      }),
    );
    const row = h.addSession();

    await h.driver.send(row.id, { messageIds: [695 as never], source: "user", text: "turn 1" });
    const t1 = await h.waitFor("turn.ended", (e) => e.messageIds.includes(695 as never));
    expect(t1.ok).toBe(false);
    expect(t1.interrupted).toBe(false);
    expect(t1.error).toEqual({
      subtype: "max_turn_requests",
      message: "ACP turn stopped with reason: max_turn_requests",
    });

    await h.driver.send(row.id, { messageIds: [696 as never], source: "user", text: "turn 2" });
    const t2 = await h.waitFor("turn.ended", (e) => e.messageIds.includes(696 as never));
    expect(t2.ok).toBe(false);
    expect(t2.interrupted).toBe(false);
    expect(t2.error).toEqual({
      subtype: "max_turn_requests",
      message: "ACP turn stopped with reason: max_turn_requests",
    });
  });
});

describe.each([["agy", 120], ["deepseek", 160]] as const)("priority suffix on %s", (vendor, kib) => {
  const cap = kib * 1024;
  const body = "正文🙂";
  const priority = "请核对🧭";

  it.each([-1, 0, 1])("keeps priority and acknowledges only written extras at cap offset %i", async offset => {
    const base = [body, priority].join("\n\n");
    const text = "x".repeat(cap + offset - Buffer.byteLength(base) - 2);
    const h = track(makeAcpHarness({
      config: { vendor, session: { systemPromptInjection: "never" } },
      driverOptions: {
        deliverySuffix: () => ({
          text: "", priority: { text: priority, required: true },
          agenda: { kind: "snapshot", version: 1, lines: [], text },
          memoryReminder: [{ ownerKey: "pm:1", digest: "a" }],
        }),
      },
    }));
    const row = h.addSession({ vendor });
    await h.driver.send(row.id, { messageIds: [7], source: "system", text: body });
    await h.waitFor("turn.ended");
    const wire = h.logs().find(e => e.event === "session/prompt")!.blocks as string[];
    expect(wire).toEqual([offset > 0 ? base : text + "\n\n" + base]);
    const [event] = h.of("message.delivered");
    expect(!!event?.agenda).toBe(offset <= 0);
    expect(!!event?.memoryReminder).toBe(true);
  });

  it.each([true, false])("counts the system block when priority alone overflows (required=%s)", async required => {
    const log = vi.fn();
    const h = track(makeAcpHarness({
      config: { vendor }, systemPrompt: "安全约束",
      driverOptions: { log, deliverySuffix: () => ({ text: "", priority: { text: "x".repeat(cap - 12), required } }) },
    }));
    const row = h.addSession({ vendor });
    await h.driver.send(row.id, { messageIds: [9], source: "system", text: body });
    if (required) {
      expect(h.of("driver.error")).toMatchObject([{ code: "invalid_input", messageIds: [9] }]);
      expect(h.of("message.delivered")).toEqual([]);
      expect(h.logs().some(e => e.event === "session/prompt")).toBe(false);
    } else {
      await h.waitFor("turn.ended");
      expect(log).toHaveBeenCalledWith(expect.stringContaining("message 9: omitted priority suffix"));
      const wire = h.logs().find(e => e.event === "session/prompt")!.blocks as string[];
      expect(wire[0]).toContain(body);
      expect(wire[0]).toContain("安全约束");
      expect(wire[0]).not.toContain("xxx");
    }
  });
});

it("drops a preamble-only agenda receipt after shortening the opening brief", async () => {
  const prompt = "OPEN".repeat(32 * 1024);
  const h = track(makeAcpHarness({
    config: { vendor: "deepseek", session: { systemPromptInjection: "never" } },
    driverOptions: {
      sessionPreamble: vi.fn().mockReturnValueOnce(prompt).mockReturnValue("short"),
      deliverySuffix: () => ({
        text: "", priority: { text: "Keep", required: true },
        agenda: { kind: "snapshot", version: 1, lines: [], text: "" },
      }),
    },
  }));
  const row = h.addSession({ vendor: "deepseek" });
  const body = "a".repeat(40 * 1024);
  await h.driver.send(row.id, { messageIds: [77], source: "system", text: body });
  await h.waitFor("turn.ended");
  expect(h.logs().find(e => e.event === "session/prompt")!.blocks).toEqual(["short\n\n" + body + "\n\nKeep"]);
  expect(h.of("message.delivered")[0]?.agenda).toBeUndefined();
});

it.each(["agy", "deepseek"] as const)("rechecks the actual ACP byte budget on %s and keeps required suffixes", async vendor => {
  const body = "提示".repeat(1000);
  const tail = "🚦".repeat(19000);
  const h = track(makeAcpHarness({
    config: { vendor, session: { systemPromptInjection: "never" } },
    driverOptions: { deliverySuffix: (_, ids) => ({
      text: "", priority: { required: true, text: tail.repeat(ids.length) },
      triggerReminders: { messageId: ids.at(-1)!, runIds: [...ids] },
    }) },
  }));
  const { id } = h.addSession({ vendor, role: "pm" });
  const input = { source: "system" as const, text: body + body, messageIds: [41, 42], admitNotice: () => true,
    firstNotice: { text: body, prefixes: [] } };
  await h.driver.send(id, input);
  expect(h.of("driver.error")).toEqual([]);
  await h.waitFor("turn.ended");
  await h.driver.send(id, { source: "system", messageIds: [42], text: body, admitNotice: () => true });
  await h.waitFor("turn.ended", () => true, 2);
  expect(h.of("message.delivered").map(e => e.messageIds)).toEqual([[41], [42]]);
  expect(h.of("message.delivered").map(e => e.triggerReminders?.runIds)).toEqual([[41], [42]]);
  expect(h.logs().filter(e => e.event === "session/prompt").map(e => e.blocks)).toEqual([[body + "\n\n" + tail], [body + "\n\n" + tail]]);
});

it.each(["steer", "forced steer", "crash", "stop", "forced stop"])("respects the ledger's PM notice retry after ACP %s", async mode => {
  const forced = mode === "forced steer" || mode === "forced stop";
  const steer = mode === "steer" || mode === "forced steer";
  const retry = steer || mode === "crash";
  const f = workerOpsFixture();
  const { ledger, pm, db } = f;
  const session = pm.sessionId;
  const h = track(makeAcpHarness({
    script: { globalTurnCounter: true, turns: [
      mode === "crash" ? { crashExitCode: 7, textChunks: ["working"] } : { waitForCancel: true, ignoreCancel: forced, textChunks: ["working"] },
      { textChunks: ["ok"] }, { textChunks: ["done"] },
    ] },
    driverOptions: { interruptGraceMs: 100, canDeliverSystemMessage: canDeliverSystemMessage.bind(null, ledger), deliverySuffix: ledger.deliverySuffix },
  }));
  h.addSession({ id: session, role: "pm", pmId: pm.pm.id, conversationId: pm.conversation.id });
  const unsubscribe = h.driver.onEvent((sid, event) => {
    ledger.applyDriverEvent(sid, event);
    if (event.type === "message.delivered") {
      for (const id of event.messageIds) setActionStatus(db, actionFor(id).id, { status: "done" }, f.now());
    }
  });
  const handle = createSessionSendHandler({ driver: h.driver, ledger, sessions: createSessionStore(db), tokens: { revoke: vi.fn() }, now: f.now });
  function actionFor(id: number) {
    const action = listActions(db).find(a => a.type === "session.send" && a.params.messageId === id);
    if (action?.type !== "session.send") throw Error("missing action");
    return action;
  }
  const send = (id: number) => handle(actionFor(id));
  function fire(name: string) {
    const { id } = f.hub("trigger.add", { name, on: "watch", once: true, body: name }).data.trigger;
    ledger.triggers.commit(ledger.triggers.load().find(rule => rule.id === id)!, { message: name, status: "completed", lastFireAt: f.now() });
    f.advance(PM_NOTICE_IDLE_MS);
    return db.get<{ id: number }>("SELECT last_message_id id FROM triggers WHERE id=?", id)!.id;
  }
  try {
    const first = fire("RISK_ONE");
    await send(first);
    await h.waitFor("message.processing");
    if (steer) {
      const user = ledger.postUserMessage({ conversationId: pm.conversation.id, text: "CHANGE", clientId: "change" }).messageId;
      await send(user);
      await h.waitFor("turn.ended", e => e.messageIds.includes(user));
    } else if (!retry) {
      ledger.requestStop(pm.conversation.id);
      await h.driver.interrupt(session);
    }
    if (forced || mode === "crash") {
      const exit = await h.waitFor("session.exited", e => e.messageIds.includes(first));
      expect(exit.reason).toBe(forced ? "interrupt" : "crash");
      expect(!!exit.supersededBySteer).toBe(steer);
    } else {
      expect((await h.waitFor("turn.ended", e => e.messageIds.includes(first))).interrupted).toBe(true);
    }
    expect(ledger.getMessage(first)?.status).toBe(retry ? "queued" : "stopped");
    expect(actionFor(first).status).toBe(retry ? "pending" : "done");
    if (steer) {
      await h.driver.send(session, { messageIds: [first], text: "unauthorized replay", source: "system" });
      expect(ledger.getMessage(first)?.status).toBe("queued");
    }
    const next = fire("RISK_TWO");
    if (retry) {
      expect(ledger.pmPlan(session, next, false)?.delay).toBeGreaterThan(0);
      await send(first);
      expect(ledger.getMessage(first)?.status).not.toBe("queued");
    } else {
      const stopId = activeStop(db, pm.conversation.id)!;
      expect(await send(next)).toMatchObject({ kind: "later" });
      expect(ledger.getMessage(next)?.status).toBe("queued");
      f.hub("resume", { stopId });
      await send(next);
    }
    await h.waitFor("turn.ended", e => e.messageIds.includes(next));
    expect(ledger.getMessage(next)?.status).toBe("replied");
    expect(ledger.getMessage(first)?.status).toBe(retry ? "replied" : "stopped");
    await send(first);
    const prompts = h.logs().filter(e => e.event === "session/prompt").map(e => (e.blocks as string[]).join("\n"));
    expect(prompts).toHaveLength(steer ? 3 : 2);
    expect(prompts.filter(t => t.includes("RISK_ONE"))).toHaveLength(retry ? 2 : 1);
    expect(prompts.filter(t => t.includes("RISK_TWO"))).toHaveLength(1);
  } finally {
    unsubscribe();
    await f.close();
  }
});
