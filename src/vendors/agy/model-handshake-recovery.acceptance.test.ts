import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { readJsonLog } from "../../../test/append-log.ts";
import { MemorySessionStore } from "../../daemon/driver/test-helpers.ts";
import {
  EMPTY_TOKEN_USAGE,
  vendorSpec,
  type AgentSessionRow,
  type Driver,
  type DriverEvent,
  type LaunchFiles,
  type SessionId,
} from "../../shared/index.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "../_common/acp/fixtures/fake-acp-agent.ts";
import { createAgyAcpDriver } from "./acp-config.ts";
import { parseAgyModels } from "./catalog.ts";
import { createAgyDriver } from "./driver.ts";

const FAKE_ACP_AGENT = fileURLToPath(new URL("../_common/acp/fixtures/fake-acp-agent.ts", import.meta.url));
const cleanupDirs: string[] = [];
const activeDrivers: Driver[] = [];

afterEach(async () => {
  for (const driver of activeDrivers.splice(0)) {
    await driver.shutdown();
  }
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanupDirs.push(dir);
  return dir;
}

function makeRow(overrides: Partial<AgentSessionRow> = {}): AgentSessionRow {
  const now = Date.now();
  return {
    id: 301 as SessionId,
    conversationId: 1,
    pmId: 1,
    workerId: null,
    role: "pm",
    vendor: "agy",
    model: "gemini-4-neon",
    effort: "high",
    cwd: "/Users/alice/project",
    addDirs: [],
    vendorSessionId: "",
    generation: 1,
    status: "idle",
    pid: null,
    hasCompletedTurn: false,
    personaRevision: 0,
    usage: { ...EMPTY_TOKEN_USAGE },
    rateLimit: null,
    createdAt: now,
    updatedAt: now,
    lastEventAt: now,
    ...overrides,
  };
}

function makeFiles(dir: string, env: Record<string, string>): LaunchFiles {
  const promptFile = join(dir, "prompt.md");
  if (!existsSync(promptFile)) writeFileSync(promptFile, "Follow project rules.\n", "utf8");
  return { promptFile, env, fingerprint: "fp-1" };
}

function makeFakeAcpEnv(
  dir: string,
  script: FakeAcpScript,
): { logFile: string; env: Record<string, string> } {
  const scriptFile = join(dir, "script.json");
  const logFile = join(dir, "acp.jsonl");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(scriptFile, JSON.stringify(script), "utf8");
  return {
    logFile,
    env: {
      FAKE_ACP_SCRIPT: scriptFile,
      FAKE_ACP_LOG: logFile,
      FAKE_ACP_STATE: stateDir,
      PATH: process.env.PATH ?? "",
    },
  };
}

function createEventCollector(driver: Driver) {
  const events: DriverEvent[] = [];
  const waiters: Array<{ predicate: (event: DriverEvent) => boolean; resolve: (event: DriverEvent) => void }> = [];
  driver.onEvent((_id, event) => {
    events.push(event);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i]!.predicate(event)) {
        const waiter = waiters.splice(i, 1)[0]!;
        waiter.resolve(event);
      }
    }
  });
  const waitForTurnEnd = (nth: number): Promise<Extract<DriverEvent, { type: "turn.ended" }>> => {
    const existing = events.filter((e): e is Extract<DriverEvent, { type: "turn.ended" }> => e.type === "turn.ended");
    if (existing.length >= nth) return Promise.resolve(existing[nth - 1]!);
    return new Promise((resolve) => {
      waiters.push({
        predicate: (e) => {
          if (e.type !== "turn.ended") return false;
          return events.filter((ev) => ev.type === "turn.ended").length >= nth;
        },
        resolve: (e) => resolve(e as Extract<DriverEvent, { type: "turn.ended" }>),
      });
    });
  };
  return { events, waitForTurnEnd };
}

const AGY_OPTIONS_WITH_NEON: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-argon", name: "Gemini 4 Argon" },
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "XHigh" },
    ],
  },
];

const AGY_MODEL_OPTION_WITHOUT_NEON: Extract<SessionConfigOption, { type: "select" }> = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "gemini-4-argon",
  options: [
    { value: "gemini-4-argon", name: "Gemini 4 Argon" },
    { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
  ],
};

const AGY_OPTIONS_WITHOUT_NEON: SessionConfigOption[] = [
  AGY_MODEL_OPTION_WITHOUT_NEON,
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

const EMPTY_MODEL_SELECT_OPTIONS: SessionConfigOption[] = [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "", options: [] },
];

function setupDriver(params: {
  prefix: string;
  script: FakeAcpScript;
  model: string | null;
  effort: string | null;
  vendorSessionId?: string;
  hasCompletedTurn?: boolean;
  defaultModel?: () => Promise<string | null>;
  emptyModelRetry?: { maxRetries: number; delayMs: number };
  shutdownGraceMs?: number;
  onLog?: (line: string) => void;
}) {
  const root = tempDir(params.prefix);
  const cwd = join(root, "repo");
  const launchDir = join(root, "launch");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(launchDir, { recursive: true });
  const logs: string[] = [];
  const { logFile, env } = makeFakeAcpEnv(root, {
    requireValidModelOnPrompt: true,
    ...params.script,
  });
  const store = new MemorySessionStore();
  store.add(
    makeRow({
      cwd,
      model: params.model,
      effort: params.effort,
      ...(params.vendorSessionId !== undefined ? { vendorSessionId: params.vendorSessionId } : {}),
      ...(params.hasCompletedTurn !== undefined ? { hasCompletedTurn: params.hasCompletedTurn } : {}),
    }),
  );
  const driver = createAgyAcpDriver({
    executablePath: FAKE_ACP_AGENT,
    homeDir: root,
    store,
    prepareLaunch: async () => makeFiles(launchDir, env),
    log: (line) => {
      logs.push(line);
      params.onLog?.(line);
    },
    ...(params.defaultModel ? { defaultModel: params.defaultModel } : {}),
    ...(params.shutdownGraceMs !== undefined ? { shutdownGraceMs: params.shutdownGraceMs } : {}),
    emptyModelRetry: params.emptyModelRetry ?? { maxRetries: 2, delayMs: 10 },
  });
  activeDrivers.push(driver);
  return { driver, store, collector: createEventCollector(driver), logFile, logs };
}

describe("agy ACP handshake model validation and empty-catalog recovery", () => {
  it("repairs empty currentValue when requestedModel is null", async () => {
    const { driver, collector, logFile } = setupDriver({
      prefix: "agy-empty-current-",
      model: null,
      effort: null,
      script: {
        rejectUnlistedConfigValues: true,
        initialConfigOptions: [{ ...AGY_MODEL_OPTION_WITHOUT_NEON, currentValue: "" }, AGY_OPTIONS_WITHOUT_NEON[1]!],
        turns: [{ textChunks: ["ok"] }],
      },
    });

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toContainEqual(expect.objectContaining({ configId: "model", value: "gemini-4-argon" }));
    expect(collector.events.find((e) => e.type === "session.started")).toMatchObject({ model: "gemini-4-argon" });
  });

  it("repairs invalid/unlisted currentValue when requestedModel is null", async () => {
    const { driver, collector, logFile } = setupDriver({
      prefix: "agy-invalid-current-",
      model: null,
      effort: null,
      script: {
        rejectUnlistedConfigValues: true,
        initialConfigOptions: [
          { ...AGY_MODEL_OPTION_WITHOUT_NEON, currentValue: "retired-stale-model" },
          AGY_OPTIONS_WITHOUT_NEON[1]!,
        ],
        turns: [{ textChunks: ["ok"] }],
      },
    });

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toContainEqual(expect.objectContaining({ configId: "model", value: "gemini-4-argon" }));
  });

  it("switches to a listed fallback model when requestedModel is unlisted and currentValue is empty", async () => {
    const { driver, collector, logFile } = setupDriver({
      prefix: "agy-unlisted-empty-cur-",
      model: "gemini-4-neon",
      effort: "high",
      script: {
        rejectUnlistedConfigValues: true,
        initialConfigOptions: [{ ...AGY_MODEL_OPTION_WITHOUT_NEON, currentValue: "" }, AGY_OPTIONS_WITHOUT_NEON[1]!],
        turns: [{ textChunks: ["ok"] }],
      },
    });

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toContainEqual(expect.objectContaining({ configId: "model", value: "gemini-4-argon" }));
    expect(setOpts).toContainEqual(expect.objectContaining({ configId: "thought_level", value: "high" }));
  });

  it("sends requested model and applies effort when session/new returns empty model choices", async () => {
    const { driver, collector, logFile } = setupDriver({
      prefix: "agy-empty-choices-req-",
      model: "gemini-4-neon",
      effort: "high",
      script: {
        initialConfigOptions: EMPTY_MODEL_SELECT_OPTIONS,
        configOptionsByModel: { "gemini-4-neon": AGY_OPTIONS_WITH_NEON },
        turns: [{ textChunks: ["neon-ok"] }],
      },
    });

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-neon" }),
      expect.objectContaining({ configId: "thought_level", value: "high" }),
    ]);
    expect(collector.events.find((e) => e.type === "session.started")).toMatchObject({ model: "gemini-4-neon" });
  });

  it("sends requested model when session/new omits the model configOption entirely", async () => {
    const { driver, collector, logFile } = setupDriver({
      prefix: "agy-missing-model-opt-",
      model: "gemini-4-neon",
      effort: "high",
      script: {
        initialConfigOptions: [],
        configOptionsByModel: { "gemini-4-neon": AGY_OPTIONS_WITH_NEON },
        turns: [{ textChunks: ["missing-opt-ok"] }],
      },
    });

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-neon" }),
      expect.objectContaining({ configId: "thought_level", value: "high" }),
    ]);
  });

  it("retries session/new when transient handshake jitter returns empty choices and rejects setConfigOption", async () => {
    const { driver, collector, logFile } = setupDriver({
      prefix: "agy-jitter-retry-",
      model: "gemini-4-neon",
      effort: "high",
      script: {
        rejectUnlistedConfigValues: true,
        configOptionsOnNew: [EMPTY_MODEL_SELECT_OPTIONS, AGY_OPTIONS_WITH_NEON],
        turns: [{ textChunks: ["recovered-on-retry"] }],
      },
    });

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const entries = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(entries.filter((e) => e.event === "session/new")).toHaveLength(2);
    expect(collector.events.find((e) => e.type === "session.started")).toMatchObject({ model: "gemini-4-neon" });
  });

  it("uses live catalog defaultModel when session/new returns missing model configOption and requestedModel is null", async () => {
    const { driver, collector, logFile } = setupDriver({
      prefix: "agy-default-model-empty-",
      model: null,
      effort: null,
      defaultModel: async () => "gemini-4-argon",
      script: {
        initialConfigOptions: [],
        configOptionsByModel: { "gemini-4-argon": AGY_OPTIONS_WITHOUT_NEON },
        turns: [{ textChunks: ["default-ok"] }],
      },
    });

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toEqual([expect.objectContaining({ configId: "model", value: "gemini-4-argon" })]);
  });

  it("falls back to live catalog defaultModel when requestedModel is rejected on empty configOptions", async () => {
    const { driver, collector, logFile } = setupDriver({
      prefix: "agy-default-after-reject-",
      model: "gemini-4-neon",
      effort: "high",
      defaultModel: async () => "gemini-4-argon",
      script: {
        initialConfigOptions: [],
        rejectConfigOptions: [
          { configId: "model", value: "gemini-4-neon", message: "Unknown model ID: gemini-4-neon" },
          { configId: "model", value: "gemini-4-neon-high", message: "Unknown model ID: gemini-4-neon-high" },
        ],
        configOptionsByModel: { "gemini-4-argon": AGY_OPTIONS_WITHOUT_NEON },
        turns: [{ textChunks: ["fallback-default-ok"] }],
      },
    });

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-4-neon" }),
      expect.objectContaining({ configId: "model", value: "gemini-4-neon-high" }),
      expect.objectContaining({ configId: "model", value: "gemini-4-argon" }),
      expect.objectContaining({ configId: "thought_level", value: "high" }),
    ]);
  });

  it("retries raw tiered model ID when normalized base model is rejected on empty configOptions", async () => {
    const { driver, collector, logFile } = setupDriver({
      prefix: "agy-tiered-raw-retry-",
      model: "gpt-oss-120b-medium",
      effort: null,
      script: {
        initialConfigOptions: [],
        rejectConfigOptions: [{ configId: "model", value: "gpt-oss-120b", message: "Unknown model ID: gpt-oss-120b" }],
        configOptionsByModel: { "gpt-oss-120b-medium": AGY_OPTIONS_WITH_NEON },
        turns: [{ textChunks: ["tiered-ok"] }],
      },
    });

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toContainEqual(expect.objectContaining({ configId: "model", value: "gpt-oss-120b" }));
    expect(setOpts).toContainEqual(expect.objectContaining({ configId: "model", value: "gpt-oss-120b-medium" }));
  });

  it("retries combined model-effort ID when split model and effort are stored and bare model is rejected on missing or empty configOptions", async () => {
    const gptOssPostSwitch = AGY_OPTIONS_WITH_NEON.filter((opt) => opt.id !== "thought_level");
    for (const [label, initialConfigOptions] of [
      ["missing", []],
      ["empty-choices", EMPTY_MODEL_SELECT_OPTIONS],
    ] as const) {
      const { driver, collector, logFile } = setupDriver({
        prefix: `agy-split-tiered-${label}-`,
        model: "gpt-oss-120b",
        effort: "medium",
        script: {
          initialConfigOptions: [...initialConfigOptions],
          rejectConfigOptions: [{ configId: "model", value: "gpt-oss-120b", message: "Unknown model ID: gpt-oss-120b" }],
          configOptionsByModel: { "gpt-oss-120b-medium": gptOssPostSwitch },
          turns: [{ textChunks: [`split-tiered-${label}-ok`] }],
        },
      });

      await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
      expect((await collector.waitForTurnEnd(1)).ok, label).toBe(true);
      const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
      expect(setOpts, label).toEqual([
        expect.objectContaining({ configId: "model", value: "gpt-oss-120b" }),
        expect.objectContaining({ configId: "model", value: "gpt-oss-120b-medium" }),
      ]);
      expect(collector.events.find((e) => e.type === "session.started"), label).toMatchObject({
        model: "gpt-oss-120b-medium",
      });
    }
  });

  it("falls back to another listed model when currentValue is empty and the requested listed model is rejected with -32602", async () => {
    const { driver, collector, logFile } = setupDriver({
      prefix: "agy-listed-reject-empty-cur-",
      model: "gemini-3.8-flash",
      effort: null,
      script: {
        initialConfigOptions: [{ ...AGY_MODEL_OPTION_WITHOUT_NEON, currentValue: "" }, AGY_OPTIONS_WITHOUT_NEON[1]!],
        rejectConfigOptions: [{ configId: "model", value: "gemini-3.8-flash", message: "Unknown model ID: gemini-3.8-flash" }],
        turns: [{ textChunks: ["alt-listed-ok"] }],
      },
    });

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toEqual([
      expect.objectContaining({ configId: "model", value: "gemini-3.8-flash" }),
      expect.objectContaining({ configId: "model", value: "gemini-4-argon" }),
    ]);
  });

  it("wires vendorSpec('agy').capabilities.explicitDefaultModel so daemon defaultModel injection reaches createAgyDriver from parseAgyModels", async () => {
    expect(vendorSpec("agy").capabilities.explicitDefaultModel).toBe(true);
    const catalog = parseAgyModels([
      { id: "gemini-4-argon-medium", label: "Gemini 4 Argon (Medium)", currently_selected: true },
      { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
    ]);
    expect(catalog?.defaultModelId).toBe("gemini-4-argon");

    const root = tempDir("agy-daemon-default-wiring-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(launchDir, { recursive: true });
    const { logFile, env } = makeFakeAcpEnv(root, {
      requireValidModelOnPrompt: true,
      initialConfigOptions: [],
      configOptionsByModel: { "gemini-4-argon": AGY_OPTIONS_WITHOUT_NEON },
      turns: [{ textChunks: ["daemon-wired-ok"] }],
    });
    const store = new MemorySessionStore();
    store.add(makeRow({ cwd, model: null, effort: null }));
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
      emptyModelRetry: { maxRetries: 1, delayMs: 10 },
      ...(vendorSpec("agy").capabilities.explicitDefaultModel
        ? { defaultModel: async () => catalog?.defaultModelId ?? null }
        : {}),
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toEqual([expect.objectContaining({ configId: "model", value: "gemini-4-argon" })]);
  });

  it("fails handshake cleanly instead of poisoning a model-less session when retries still yield no valid model", async () => {
    const { driver, logFile } = setupDriver({
      prefix: "agy-unrecoverable-empty-",
      model: null,
      effort: null,
      script: {
        rejectUnlistedConfigValues: true,
        configOptionsOnNew: [EMPTY_MODEL_SELECT_OPTIONS, EMPTY_MODEL_SELECT_OPTIONS, EMPTY_MODEL_SELECT_OPTIONS],
        turns: [{ textChunks: ["unreachable"] }],
      },
    });

    await expect(
      driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" }),
    ).rejects.toThrow(/model/i);
    const entries = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(entries.filter((e) => e.event === "session/new")).toHaveLength(3);
    expect(entries.filter((e) => e.event === "session/prompt")).toHaveLength(0);
  });

  it("aborts cleanly without emitting session.started or writing vendorSessionId when driver.end triggers during emptyModelRetry backoff", async () => {
    const pendingEnd: Promise<void>[] = [];
    const { driver, store, collector, logFile } = setupDriver({
      prefix: "agy-abort-end-retry-",
      model: null,
      effort: null,
      emptyModelRetry: { maxRetries: 2, delayMs: 80 },
      onLog: (line) => {
        if (pendingEnd.length === 0 && line.includes("重试新建会话（1/2）")) {
          pendingEnd.push(driver.end(301 as SessionId));
        }
      },
      script: {
        rejectUnlistedConfigValues: true,
        configOptionsOnNew: [EMPTY_MODEL_SELECT_OPTIONS, EMPTY_MODEL_SELECT_OPTIONS, EMPTY_MODEL_SELECT_OPTIONS],
        turns: [{ textChunks: ["unreachable"] }],
      },
    });

    await expect(
      driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" }),
    ).rejects.toMatchObject({ code: "session_ended" });
    expect(pendingEnd).toHaveLength(1);
    await Promise.all(pendingEnd);

    expect(collector.events.filter((e) => e.type === "session.started")).toHaveLength(0);
    expect(store.get(301 as SessionId)?.vendorSessionId).toBe("");
    const entries = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(entries.filter((e) => e.event === "session/new")).toHaveLength(1);
    expect(entries.filter((e) => e.event === "session/prompt")).toHaveLength(0);
  });

  it("aborts cleanly without emitting session.started or writing vendorSessionId when driver.shutdown or interrupt triggers during emptyModelRetry backoff", async () => {
    const pendingShutdown: Promise<void>[] = [];
    const shut = setupDriver({
      prefix: "agy-abort-shutdown-retry-",
      model: null,
      effort: null,
      emptyModelRetry: { maxRetries: 2, delayMs: 80 },
      shutdownGraceMs: 200,
      onLog: (line) => {
        if (pendingShutdown.length === 0 && line.includes("重试新建会话（1/2）")) {
          pendingShutdown.push(shut.driver.shutdown());
        }
      },
      script: {
        ignoreSigint: true,
        rejectUnlistedConfigValues: true,
        configOptionsOnNew: [EMPTY_MODEL_SELECT_OPTIONS, EMPTY_MODEL_SELECT_OPTIONS],
        turns: [{ textChunks: ["unreachable"] }],
      },
    });

    await expect(
      shut.driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" }),
    ).rejects.toMatchObject({ code: "spawn_failed" });
    expect(pendingShutdown).toHaveLength(1);
    await Promise.all(pendingShutdown);
    expect(shut.collector.events.filter((e) => e.type === "session.started")).toHaveLength(0);
    expect(shut.store.get(301 as SessionId)?.vendorSessionId).toBe("");

    const pendingInterrupt: Promise<void>[] = [];
    const stop = setupDriver({
      prefix: "agy-abort-interrupt-retry-",
      model: null,
      effort: null,
      emptyModelRetry: { maxRetries: 2, delayMs: 80 },
      onLog: (line) => {
        if (pendingInterrupt.length === 0 && line.includes("重试新建会话（1/2）")) {
          pendingInterrupt.push(stop.driver.interrupt(301 as SessionId));
        }
      },
      script: {
        rejectUnlistedConfigValues: true,
        configOptionsOnNew: [EMPTY_MODEL_SELECT_OPTIONS, EMPTY_MODEL_SELECT_OPTIONS],
        turns: [{ textChunks: ["unreachable"] }],
      },
    });

    await stop.driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "hi" });
    expect(pendingInterrupt).toHaveLength(1);
    await Promise.all(pendingInterrupt);
    expect(stop.collector.events.filter((e) => e.type === "session.started")).toHaveLength(0);
    expect(stop.store.get(301 as SessionId)?.vendorSessionId).toBe("");
    expect(readJsonLog<FakeAcpLogEntry>(stop.logFile).filter((e) => e.event === "session/new")).toHaveLength(1);
  });

  it("logs and fails closed without falling back to session/new when a resumed session returns empty configOptions and no model can be established", async () => {
    const savedId = "11111111-2222-4333-8444-555555555555";
    const { driver, collector, logFile, logs } = setupDriver({
      prefix: "agy-resumed-empty-model-",
      model: null,
      effort: null,
      vendorSessionId: savedId,
      hasCompletedTurn: true,
      script: {
        resumeCapability: true,
        knownSessions: [savedId],
        rejectUnlistedConfigValues: true,
        initialConfigOptions: EMPTY_MODEL_SELECT_OPTIONS,
        turns: [{ textChunks: ["unreachable"] }],
      },
    });

    await expect(
      driver.send(301 as SessionId, { messageIds: [1], source: "user", text: "continue" }),
    ).rejects.toThrow(/model/i);
    expect(collector.events.filter((e) => e.type === "session.started")).toHaveLength(0);
    expect(logs.some((line) => line.includes(savedId) && line.includes("恢复会话"))).toBe(true);
    const entries = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(entries.filter((e) => e.event === "session/resume")).toHaveLength(1);
    expect(entries.filter((e) => e.event === "session/new")).toHaveLength(0);
  });
});
