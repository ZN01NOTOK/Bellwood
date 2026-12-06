import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { readJsonLog } from "../../../../test/append-log.ts";
import { MemorySessionStore } from "../../../daemon/driver/test-helpers.ts";
import type { ForkSource } from "../../../daemon/handover/forker.ts";
import {
  AGENT_VENDORS,
  EMPTY_TOKEN_USAGE,
  agentLaunchArgs,
  buildReadonlyPolicy,
  vendorSpec,
  type AgentSessionRow,
  type AgentVendor,
  type Driver,
  type DriverEvent,
  type LaunchFiles,
  type SessionId,
} from "../../../shared/index.ts";
import {
  agyAcpConfigOptions,
  buildAgyAcpLaunchArgs,
  createAgyAcpDriver,
  normalizeAgyAcpModelAndEffort,
  resolveAgyAcpModelValue,
} from "../../agy/acp-config.ts";
import {
  buildAgyForkAcpArgs,
  createAgyCopyForker,
  resolveAgyForkAdditionalDirs,
} from "../../agy/handover.ts";
import { writeAgyPromptRules } from "../../agy/rules.ts";
import { buildThreadStartRequest, buildTurnStartRequest, readCodexLaunchConfig } from "../../codex/protocol.ts";
import { createCursorDriver, fallbackCursorModelValue, resolveCursorModelValue } from "../../cursor/driver.ts";
import { resolveDeepSeekModelOptionValue } from "../../deepseek/driver.ts";
import { createKimiDriver, resolveKimiModelValue } from "../../kimi/driver.ts";
import { resolveOpenCodeModelValue } from "../../opencode/driver.ts";
import {
  createAcpDriver,
  resolveModelConfigDecision,
  type AcpLaunchContext,
  type AcpModelConfigResolution,
} from "./index.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "./fixtures/fake-acp-agent.ts";

const FAKE_ACP_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.ts", import.meta.url));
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
    id: 201 as SessionId,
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

function makeStore(row: AgentSessionRow): MemorySessionStore {
  const store = new MemorySessionStore();
  store.add(row);
  return store;
}

function makeFiles(dir: string, env: Record<string, string>): LaunchFiles {
  const promptFile = join(dir, "prompt.md");
  if (!existsSync(promptFile)) writeFileSync(promptFile, "Follow project rules.\n", "utf8");
  return { promptFile, env, fingerprint: "fp-1" };
}

function makeFakeAcpEnv(
  dir: string,
  script: FakeAcpScript,
  extraEnv: Record<string, string> = {},
): { logFile: string; stateDir: string; env: Record<string, string> } {
  const scriptFile = join(dir, "script.json");
  const logFile = join(dir, "acp.jsonl");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(scriptFile, JSON.stringify(script), "utf8");
  return {
    logFile,
    stateDir,
    env: {
      FAKE_ACP_SCRIPT: scriptFile,
      FAKE_ACP_LOG: logFile,
      FAKE_ACP_STATE: stateDir,
      PATH: process.env.PATH ?? "",
      ...extraEnv,
    },
  };
}

function makeFakeAcpWrapper(dir: string): string {
  const wrapper = join(dir, "fake-agy.sh");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP_AGENT}" "$@"\n`,
    "utf8",
  );
  chmodSync(wrapper, 0o755);
  return wrapper;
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
          const count = events.filter((ev) => ev.type === "turn.ended").length;
          return count >= nth;
        },
        resolve: (e) => resolve(e as Extract<DriverEvent, { type: "turn.ended" }>),
      });
    });
  };
  return { events, waitForTurnEnd };
}

// Calibrated directly against real agy 1.5.20 ACP session/new output (2026-11-30).
const AGY_REAL_OPTIONS_WITHOUT_NEON: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-argon",
    options: [
      { value: "gemini-4-argon", name: "Gemini 4 Argon" },
      { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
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
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ],
  },
];

const AGY_REAL_OPTIONS_WITH_NEON: SessionConfigOption[] = [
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
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "plan", name: "Plan" },
    ],
  },
];

const AGY_POST_SWITCH_BY_MODEL: Record<string, SessionConfigOption[]> = {
  "gemini-3.8-flash": AGY_REAL_OPTIONS_WITHOUT_NEON,
  "gpt-oss-120b-medium": AGY_REAL_OPTIONS_WITHOUT_NEON.filter((opt) => opt.id !== "thought_level"),
};

const CURSOR_MODEL_OPTION: SessionConfigOption = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "claude-opus-5-5[effort=high]",
  options: [
    { value: "default[]", name: "Auto" },
    { value: "claude-opus-5-5[effort=high]", name: "Claude Opus 5.5" },
    { value: "composer-2.5[fast=true]", name: "Composer 2.5 Fast" },
  ],
};

function makeFakeAgyDb(root: string, id: string): string {
  const convDir = join(root, "conversations");
  mkdirSync(convDir, { recursive: true });
  const file = join(convDir, `${id}.db`);
  const db = new DatabaseSync(file);
  db.exec("create table trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER)");
  db.prepare("insert into trajectory_meta values (?, ?, 0, 0)").run("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", id);
  db.close();
  return file;
}

describe("ACP model fallback and agy handover acceptance tests (new behavior, fail before implementation)", () => {
  it("S1: resolveModelConfigDecision enforces listed-only choices, detects active values, and applies listed vendor fallback", () => {
    const noneDecision: AcpModelConfigResolution = resolveModelConfigDecision(null, AGY_REAL_OPTIONS_WITHOUT_NEON);
    expect(noneDecision).toEqual({ kind: "none" });
    expect(resolveModelConfigDecision("   ", AGY_REAL_OPTIONS_WITHOUT_NEON)).toEqual({ kind: "none" });
    expect(resolveModelConfigDecision("gemini-4-argon", AGY_REAL_OPTIONS_WITHOUT_NEON)).toEqual({
      kind: "already_active",
      value: "gemini-4-argon",
    });
    expect(resolveModelConfigDecision("GEMINI-3.8-FLASH", AGY_REAL_OPTIONS_WITHOUT_NEON)).toEqual({
      kind: "update",
      configId: "model",
      value: "gemini-3.8-flash",
    });
    expect(resolveModelConfigDecision("gemini-4-neon", AGY_REAL_OPTIONS_WITHOUT_NEON)).toEqual({
      kind: "fallback",
      requested: "gemini-4-neon",
      fallbackValue: "gemini-4-argon",
      update: null,
    });
    expect(resolveModelConfigDecision("gemini-4-neon", [])).toEqual({
      kind: "fallback",
      requested: "gemini-4-neon",
      fallbackValue: null,
      update: null,
    });
    // Even if a vendor resolver returns an unlisted string, resolveModelConfigDecision must never emit it.
    expect(
      resolveModelConfigDecision("retired-x", AGY_REAL_OPTIONS_WITHOUT_NEON, {
        resolveModelValue: () => "still-unlisted",
      }),
    ).toEqual({
      kind: "fallback",
      requested: "retired-x",
      fallbackValue: "gemini-4-argon",
      update: null,
    });
    // Vendor fallback that returns a listed value different from currentValue produces an update.
    expect(
      resolveModelConfigDecision("retired-cursor", [CURSOR_MODEL_OPTION], {
        resolveModelValue: () => null,
        fallbackModelValue: () => "default[]",
      }),
    ).toEqual({
      kind: "fallback",
      requested: "retired-cursor",
      fallbackValue: "default[]",
      update: { configId: "model", value: "default[]" },
    });

    // Empty or invalid currentValue with listed candidates must emit a valid model update even when requestedModel is null or unlisted.
    const listedModelOption = AGY_REAL_OPTIONS_WITHOUT_NEON[0] as Extract<SessionConfigOption, { type: "select" }>;
    const emptyCurrentOptions: SessionConfigOption[] = [
      { ...listedModelOption, currentValue: "" },
    ];
    const invalidCurrentOptions: SessionConfigOption[] = [
      { ...listedModelOption, currentValue: "retired-stale-model" },
    ];
    expect(resolveModelConfigDecision(null, emptyCurrentOptions)).toEqual({
      kind: "update",
      configId: "model",
      value: "gemini-4-argon",
    });
    expect(resolveModelConfigDecision("   ", invalidCurrentOptions)).toEqual({
      kind: "update",
      configId: "model",
      value: "gemini-4-argon",
    });
    expect(resolveModelConfigDecision("gemini-4-neon", emptyCurrentOptions)).toEqual({
      kind: "fallback",
      requested: "gemini-4-neon",
      fallbackValue: "gemini-4-argon",
      update: { configId: "model", value: "gemini-4-argon" },
    });
    expect(resolveModelConfigDecision("gemini-4-neon", invalidCurrentOptions)).toEqual({
      kind: "fallback",
      requested: "gemini-4-neon",
      fallbackValue: "gemini-4-argon",
      update: { configId: "model", value: "gemini-4-argon" },
    });
    // With agy config (allowModelUpdateWhenUnlisted), missing or empty model choices still send the requested model.
    const agyCfg = agyAcpConfigOptions();
    expect(resolveModelConfigDecision("gemini-4-neon", [], agyCfg, "high")).toEqual({
      kind: "update",
      configId: "model",
      value: "gemini-4-neon",
    });
    expect(
      resolveModelConfigDecision(
        "gemini-4-neon",
        [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "", options: [] }],
        agyCfg,
        "high",
      ),
    ).toEqual({
      kind: "update",
      configId: "model",
      value: "gemini-4-neon",
    });
  });

  it("S2a: agy ACP handshake skips unlisted model gemini-4-neon, logs fallback, and completes two consecutive turns", async () => {
    const root = tempDir("acp-fallback-s2a-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(launchDir, { recursive: true });

    const logs: string[] = [];
    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      rejectUnlistedConfigValues: true,
      initialConfigOptions: AGY_REAL_OPTIONS_WITHOUT_NEON,
      turns: [
        { textChunks: ["turn-1-ok"], usage: { inputTokens: 100, cachedReadTokens: 0, outputTokens: 10, totalTokens: 110 } },
        { textChunks: ["turn-2-ok"], usage: { inputTokens: 20, cachedReadTokens: 90, outputTokens: 10, totalTokens: 120 } },
      ],
    });
    const store = makeStore(makeRow({ cwd, model: "gemini-4-neon", effort: "high" }));
    const driver = createAgyAcpDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: (line) => logs.push(line),
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(201 as SessionId, { messageIds: [1], source: "user", text: "first turn" });
    const turn1 = await collector.waitForTurnEnd(1);
    expect(turn1.ok).toBe(true);

    await driver.send(201 as SessionId, { messageIds: [2], source: "user", text: "second turn" });
    const turn2 = await collector.waitForTurnEnd(2);
    expect(turn2.ok).toBe(true);

    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts.some((e) => e.configId === "model" && e.value === "gemini-4-neon")).toBe(false);
    expect(setOpts).toContainEqual(expect.objectContaining({ configId: "thought_level", value: "high" }));
    const started = collector.events.find((e) => e.type === "session.started");
    expect(started).toMatchObject({ type: "session.started", model: "gemini-4-argon" });
    expect(logs.some((line) => line.includes("gemini-4-neon"))).toBe(true);
  });

  it("S2b: agy ACP maps bare gpt-oss-120b to listed gpt-oss-120b-medium and skips thought_level after switch removes it", async () => {
    const root = tempDir("acp-fallback-s2b-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(launchDir, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      rejectUnlistedConfigValues: true,
      initialConfigOptions: AGY_REAL_OPTIONS_WITH_NEON,
      configOptionsByModel: AGY_POST_SWITCH_BY_MODEL,
      turns: [{ textChunks: ["gpt-oss-ok"] }],
    });
    const store = makeStore(makeRow({ cwd, model: "gpt-oss-120b", effort: "medium" }));
    const driver = createAgyAcpDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(201 as SessionId, { messageIds: [1], source: "user", text: "hello" });
    const turn1 = await collector.waitForTurnEnd(1);
    expect(turn1.ok).toBe(true);

    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toEqual([expect.objectContaining({ configId: "model", value: "gpt-oss-120b-medium" })]);
  });

  it("S2c: agy ACP re-evaluates thought_level against post-switch options so gemini-3.8-flash skips unlisted xhigh across two turns", async () => {
    const root = tempDir("acp-fallback-s2c-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(launchDir, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      rejectUnlistedConfigValues: true,
      initialConfigOptions: AGY_REAL_OPTIONS_WITH_NEON,
      configOptionsByModel: AGY_POST_SWITCH_BY_MODEL,
      turns: [{ textChunks: ["flash-1"] }, { textChunks: ["flash-2"] }],
    });
    const store = makeStore(makeRow({ cwd, model: "gemini-3.8-flash", effort: "xhigh" }));
    const driver = createAgyAcpDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(201 as SessionId, { messageIds: [1], source: "user", text: "turn 1" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    await driver.send(201 as SessionId, { messageIds: [2], source: "user", text: "turn 2" });
    expect((await collector.waitForTurnEnd(2)).ok).toBe(true);

    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toEqual([expect.objectContaining({ configId: "model", value: "gemini-3.8-flash" })]);
  });

  it("S2d: normalizeAgyAcpModelAndEffort, resolveAgyAcpModelValue, and agyAcpConfigOptions satisfy agy model-effort contracts", () => {
    const modelOption = AGY_REAL_OPTIONS_WITHOUT_NEON[0]!;
    expect(
      normalizeAgyAcpModelAndEffort({ model: "gemini-3.8-flash-low", effort: null, options: AGY_REAL_OPTIONS_WITHOUT_NEON }),
    ).toEqual({ model: "gemini-3.8-flash", effort: "low" });
    expect(
      normalizeAgyAcpModelAndEffort({ model: "gemini-3.8-flash-low", effort: "medium", options: AGY_REAL_OPTIONS_WITHOUT_NEON }),
    ).toEqual({ model: "gemini-3.8-flash", effort: "medium" });
    expect(
      normalizeAgyAcpModelAndEffort({ model: "gpt-oss-120b-medium", effort: null, options: AGY_REAL_OPTIONS_WITHOUT_NEON }),
    ).toEqual({ model: "gpt-oss-120b-medium", effort: null });
    expect(resolveAgyAcpModelValue("gpt-oss-120b", modelOption, AGY_REAL_OPTIONS_WITHOUT_NEON, null)).toBe("gpt-oss-120b-medium");
    expect(resolveAgyAcpModelValue("gpt-oss-120b", modelOption, AGY_REAL_OPTIONS_WITHOUT_NEON, "medium")).toBe("gpt-oss-120b-medium");
    expect(resolveAgyAcpModelValue("gemini-4-neon", modelOption, AGY_REAL_OPTIONS_WITHOUT_NEON, "high")).toBeNull();
    const cfg = agyAcpConfigOptions();
    expect(cfg.modelOptionIds).toEqual(["model"]);
    expect(cfg.combineModelAndEffort).toBeUndefined();
    expect(typeof cfg.normalizeModelAndEffort).toBe("function");
    expect(typeof cfg.resolveModelValue).toBe("function");
  });

  it("S3: restart mid-operation resumes saved agy session with unlisted model fallback intact", async () => {
    const root = tempDir("acp-fallback-s3-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(launchDir, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      rejectUnlistedConfigValues: true,
      initialConfigOptions: AGY_REAL_OPTIONS_WITHOUT_NEON,
      turns: [{ textChunks: ["before-restart"] }, { textChunks: ["after-restart"] }],
    });
    const store = makeStore(makeRow({ cwd, model: "gemini-4-neon", effort: "low" }));
    const mkDriver = () =>
      createAgyAcpDriver({
        executablePath: FAKE_ACP_AGENT,
        homeDir: root,
        store,
        prepareLaunch: async () => makeFiles(launchDir, env),
        log: () => {},
      });

    const d1 = mkDriver();
    const c1 = createEventCollector(d1);
    await d1.send(201 as SessionId, { messageIds: [1], source: "user", text: "turn 1" });
    expect((await c1.waitForTurnEnd(1)).ok).toBe(true);
    await d1.shutdown();

    const d2 = mkDriver();
    activeDrivers.push(d2);
    const c2 = createEventCollector(d2);
    await d2.send(201 as SessionId, { messageIds: [2], source: "user", text: "turn 2" });
    expect((await c2.waitForTurnEnd(1)).ok).toBe(true);

    const events = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(events.some((e) => e.event === "session/resume")).toBe(true);
    expect(events.some((e) => e.event === "session/set_config_option" && e.value === "gemini-4-neon")).toBe(false);
  });

  it("S4: model change to an unlisted ID while queued falls back cleanly on relaunch", async () => {
    const root = tempDir("acp-fallback-s4-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(launchDir, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      rejectUnlistedConfigValues: true,
      initialConfigOptions: AGY_REAL_OPTIONS_WITHOUT_NEON,
      turns: [{ textChunks: ["listed-turn"] }, { textChunks: ["fallback-turn"] }],
    });
    const store = makeStore(makeRow({ cwd, model: "gemini-3.8-flash", effort: "low" }));
    const mkDriver = () =>
      createAgyAcpDriver({
        executablePath: FAKE_ACP_AGENT,
        homeDir: root,
        store,
        prepareLaunch: async () => makeFiles(launchDir, env),
        log: () => {},
      });

    const d1 = mkDriver();
    const c1 = createEventCollector(d1);
    await d1.send(201 as SessionId, { messageIds: [1], source: "user", text: "turn 1" });
    expect((await c1.waitForTurnEnd(1)).ok).toBe(true);
    await d1.shutdown();

    store.set(201 as SessionId, { model: "gemini-4-neon", effort: "high" });
    const d2 = mkDriver();
    activeDrivers.push(d2);
    const c2 = createEventCollector(d2);
    await d2.send(201 as SessionId, { messageIds: [2], source: "user", text: "queued after model edit" });
    expect((await c2.waitForTurnEnd(1)).ok).toBe(true);

    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts.some((e) => e.value === "gemini-4-neon")).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "S5: agy copy-fork handover runs over agy acp with plan mode, listed/unlisted model fallback, effort === null, and prompt-rules additionalDirectories",
    async () => {
      expect(buildAgyForkAcpArgs()).toEqual(["acp", "--sandbox=false"]);
      expect(buildAgyForkAcpArgs()).not.toContain("--dangerously-skip-permissions");
      expect(buildAgyForkAcpArgs()).not.toContain("--model");

      const root = tempDir("acp-fallback-s5-");
      const agyRoot = join(root, "antigravity-cli");
      const cwd = join(root, "zzz-repo");
      const extraDir = join(root, "aaa-extra");
      const launchDir = join(root, "launch");
      for (const dir of [agyRoot, cwd, extraDir, launchDir]) mkdirSync(dir, { recursive: true });

      const promptFile = join(launchDir, "prompt.md");
      writeFileSync(promptFile, "Original PM rules.\n", "utf8");
      const rulesDir = writeAgyPromptRules(promptFile)!;
      writeFileSync(promptFile, "Edited later; must not overwrite rulesDir.\n", "utf8");

      const srcId = "11111111-2222-4333-8444-555555555555";
      makeFakeAgyDb(agyRoot, srcId);
      const wrapper = makeFakeAcpWrapper(root);

      const forker = createAgyCopyForker({ root: agyRoot });
      const signal = new AbortController().signal;

      for (const scenario of [
        { model: "gemini-4-neon", effort: "high", expectModelRpc: null },
        { model: "gpt-oss-120b", effort: null, expectModelRpc: "gpt-oss-120b-medium" },
        { model: "gemini-3.8-flash", effort: null, expectModelRpc: "gemini-3.8-flash" },
      ] as const) {
        const runDir = tempDir("acp-fallback-s5-run-");
        const handle = await forker.fork(
          {
            sessionId: 7 as SessionId,
            vendor: "agy",
            vendorSessionId: srcId,
            executablePath: wrapper,
            cwd,
            addDirs: [extraDir],
            model: scenario.model,
            effort: scenario.effort,
            launch: { promptFile, env: {}, fingerprint: "fp" },
          },
          signal,
        );
        const { logFile, env } = makeFakeAcpEnv(runDir, {
          resumeCapability: true,
          additionalDirectoriesCapability: true,
          omitModes: true,
          knownSessions: [handle.forkId],
          rejectUnlistedConfigValues: true,
          initialConfigOptions: AGY_REAL_OPTIONS_WITHOUT_NEON,
          configOptionsByModel: AGY_POST_SWITCH_BY_MODEL,
          turns: [
            {
              toolCalls: [
                {
                  toolCallId: "tc-edit",
                  title: "Write file",
                  name: "write_file",
                  kind: "edit",
                  requestPermission: { kind: "edit", name: "write_file", title: "Write file" },
                },
              ],
              textChunks: [`handover:${scenario.model}`],
              usage: { inputTokens: 400, cachedReadTokens: 1200, outputTokens: 50, totalTokens: 1650 },
            },
          ],
        });

        const src: ForkSource = {
          sessionId: 7 as SessionId,
          vendor: "agy",
          vendorSessionId: srcId,
          executablePath: wrapper,
          cwd,
          addDirs: [extraDir],
          model: scenario.model,
          effort: scenario.effort,
          launch: { promptFile, env, fingerprint: "fp" },
        };
        const result = await forker.write(src, handle, "Summarize handover", signal);
        expect(result.text).toBe(`handover:${scenario.model}`);
        expect(result.usage.cacheRead).toBe(1200);
        expect(readFileSync(join(rulesDir, ".agents", "rules", "fusa-01.md"), "utf8")).toContain("Original PM rules.");

        const entries = readJsonLog<FakeAcpLogEntry>(logFile);
        const resumeEntry = entries.find((e) => e.event === "session/resume");
        expect(resumeEntry?.params).toMatchObject({
          sessionId: handle.forkId,
          cwd,
          additionalDirectories: [extraDir, rulesDir],
        });
        const setOpts = entries.filter((e) => e.event === "session/set_config_option");
        expect(setOpts).toContainEqual(expect.objectContaining({ configId: "mode", value: "plan" }));
        if (scenario.expectModelRpc === null) {
          expect(setOpts.some((e) => e.configId === "model")).toBe(false);
        } else {
          expect(setOpts).toContainEqual(expect.objectContaining({ configId: "model", value: scenario.expectModelRpc }));
        }
        await forker.remove(handle);
      }
    },
  );

  it("S6: cursor, deepseek, and opencode ACP resolvers never emit unlisted models and cursor resets to default[]", async () => {
    expect(resolveCursorModelValue("brand-new-retired-model", CURSOR_MODEL_OPTION)).toBeNull();
    expect(fallbackCursorModelValue(CURSOR_MODEL_OPTION)).toBe("default[]");
    expect(
      fallbackCursorModelValue({
        ...CURSOR_MODEL_OPTION,
        options: [{ value: "claude-opus-5-5[effort=high]", name: "Claude Opus 5.5" }],
      }),
    ).toBeNull();
    expect(fallbackCursorModelValue(null)).toBeNull();

    const nonTupleDeepSeekOption: SessionConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "deepseek-v4-pro",
      options: [{ value: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }],
    };
    expect(resolveDeepSeekModelOptionValue("retired-deepseek-v9", nonTupleDeepSeekOption)).toBeNull();
    expect(resolveOpenCodeModelValue("custom/retired-model", null)).toBeNull();

    const root = tempDir("acp-fallback-s6-cursor-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(launchDir, { recursive: true });
    const { logFile, env } = makeFakeAcpEnv(root, {
      rejectUnlistedConfigValues: true,
      initialConfigOptions: [CURSOR_MODEL_OPTION],
      turns: [{ textChunks: ["cursor-ok"] }],
    });
    const store = makeStore(makeRow({ vendor: "cursor", cwd, model: "retired-cursor-2026", effort: null }));
    const driver = createCursorDriver({
      executablePath: FAKE_ACP_AGENT,
      store,
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(201 as SessionId, { messageIds: [1], source: "user", text: "hi cursor" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);

    const setOpts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option");
    expect(setOpts).toEqual([expect.objectContaining({ configId: "model", value: "default[]" })]);
  });

  it("S9: malformed configOptions, runtime -32602 rejection, and 300-model scale never fail handshake", async () => {
    const emptyOptions: SessionConfigOption[] = [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "", options: [] },
    ];
    expect(resolveModelConfigDecision("any-model", emptyOptions)).toEqual({
      kind: "fallback",
      requested: "any-model",
      fallbackValue: null,
      update: null,
    });

    const threeHundredModels: SessionConfigOption[] = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "model-0",
        options: [
          {
            group: "bulk",
            name: "Bulk",
            options: Array.from({ length: 300 }, (_, i) => ({ value: `model-${i}`, name: `Model ${i}` })),
          },
        ],
      },
    ];
    for (let i = 0; i < 300; i++) {
      expect(resolveModelConfigDecision("retired-bulk-model", threeHundredModels).kind).toBe("fallback");
    }

    const root = tempDir("acp-fallback-s9-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(launchDir, { recursive: true });
    const { env } = makeFakeAcpEnv(root, {
      initialConfigOptions: AGY_REAL_OPTIONS_WITHOUT_NEON,
      rejectConfigOptions: [{ configId: "model", value: "gemini-3.8-flash", message: "Unknown model ID: gemini-3.8-flash" }],
      turns: [{ textChunks: ["survived-rpc-32602"] }],
    });
    const store = makeStore(makeRow({ cwd, model: "gemini-3.8-flash", effort: "low" }));
    const driver = createAcpDriver(
      {
        vendor: "agy",
        launchArgs: ["acp"],
        configOptions: { modelOptionIds: ["model"], effortOptionIds: ["thought_level"] },
      },
      {
        executablePath: FAKE_ACP_AGENT,
        store,
        prepareLaunch: async () => makeFiles(launchDir, env),
        log: () => {},
      },
    );
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(201 as SessionId, { messageIds: [1], source: "user", text: "survive dynamic rejection" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
  });

  it("S10: cross-platform resolveAgyForkAdditionalDirs deduplicates POSIX and Windows paths and omits cwd", () => {
    const winSrc: ForkSource = {
      sessionId: 1 as SessionId,
      vendor: "agy",
      vendorSessionId: "11111111-2222-4333-8444-555555555555",
      executablePath: "C:\\bin\\agy.exe",
      cwd: "D:\\work\\repo\\",
      addDirs: ["d:/work/repo", "C:\\Users\\alice\\extra\\", "c:\\users\\alice\\extra"],
      model: null,
      effort: null,
      launch: { promptFile: "", env: {}, fingerprint: "fp" },
    };
    expect(resolveAgyForkAdditionalDirs(winSrc)).toEqual(["C:\\Users\\alice\\extra\\"]);
  });
});

describe("Unchanged cross-vendor and permission boundaries (regression tests, pass before implementation)", () => {
  it("S6-regression: kimi ACP skips unlisted models and completes turns cleanly with rejectUnlistedConfigValues", async () => {
    const kimiOption: SessionConfigOption = {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "kimi-code/k3",
      options: [{ value: "kimi-code/k3", name: "Kimi K3" }],
    };
    expect(resolveKimiModelValue("retired-k9", kimiOption)).toBeNull();
    expect(resolveKimiModelValue("kimi-code/k3", null)).toBeNull();

    const root = tempDir("acp-fallback-kimi-reg-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(launchDir, { recursive: true });
    const { logFile, env } = makeFakeAcpEnv(root, {
      rejectUnlistedConfigValues: true,
      initialConfigOptions: [kimiOption],
      turns: [{ textChunks: ["kimi-ok"] }],
    });
    const store = makeStore(makeRow({ vendor: "kimi", cwd, model: "retired-k9", effort: null }));
    const driver = createKimiDriver({
      executablePath: FAKE_ACP_AGENT,
      store,
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(201 as SessionId, { messageIds: [1], source: "user", text: "hi kimi" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    expect(readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/set_config_option")).toEqual([]);
  });

  it("S6-regression: non-ACP vendors (claude, codex, pi) preserve CLI and JSON-RPC model contracts across all 8 registered vendors", () => {
    expect([...AGENT_VENDORS]).toEqual(["claude", "agy", "codex", "pi", "deepseek", "cursor", "opencode", "kimi"]);
    for (const vendor of AGENT_VENDORS as readonly AgentVendor[]) {
      expect(vendorSpec(vendor).models.bundled.length).toBeGreaterThan(0);
    }
    expect(agentLaunchArgs({ vendor: "claude", model: "sonnet", effort: "high" })).toEqual(["--model", "sonnet", "--effort", "high"]);
    expect(agentLaunchArgs({ vendor: "claude", model: "sonnet", effort: null })).toEqual(["--model", "sonnet"]);
    expect(agentLaunchArgs({ vendor: "pi", model: "deepseek/deepseek-v4-pro", effort: "high" })).toEqual([
      "--model",
      "deepseek/deepseek-v4-pro",
      "--thinking",
      "high",
    ]);
    expect(vendorSpec("codex").capabilities.explicitDefaultModel).toBe(true);
    const root = tempDir("acp-fallback-codex-reg-");
    const files = makeFiles(root, {});
    const launch = readCodexLaunchConfig(files);
    const startReq = JSON.parse(buildThreadStartRequest(1, { cwd: root, model: "gpt-6.1-sol" }, launch)) as {
      params: { model: string };
    };
    const turnReq = JSON.parse(
      buildTurnStartRequest(2, {
        threadId: "t-1",
        combinedText: "hi",
        session: { cwd: root, addDirs: [], model: "gpt-6.1-sol", effort: "high" },
        readonly: false,
      }),
    ) as { params: { model: string; effort: string } };
    expect(startReq.params.model).toBe("gpt-6.1-sol");
    expect(turnReq.params).toMatchObject({ model: "gpt-6.1-sol", effort: "high" });
  });

  it("S7-regression: read-only agy ACP launch arguments never include --dangerously-skip-permissions", () => {
    const root = tempDir("acp-fallback-ro-reg-");
    const readonly = buildReadonlyPolicy({ homeDir: root, stateDir: join(root, "state") });
    const ctx: AcpLaunchContext = {
      row: makeRow({ cwd: root }),
      files: { ...makeFiles(root, {}), readonly, tmpDir: join(root, "tmp") },
      resume: false,
      executablePath: "/usr/local/bin/agy",
    };
    const args = buildAgyAcpLaunchArgs(ctx);
    expect(args).toEqual(["acp", "--sandbox=false"]);
    expect(args).not.toContain("--dangerously-skip-permissions");
  });
});
