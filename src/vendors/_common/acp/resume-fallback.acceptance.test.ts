import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RequestError, type InitializeResponse } from "@agentclientprotocol/sdk/unstable";
import { readJsonLog, waitForJsonLogEvent } from "../../../../test/append-log.ts";
import { MemorySessionStore } from "../../../daemon/driver/test-helpers.ts";
import { ForkUnsupportedError, type ForkSource } from "../../../daemon/handover/forker.ts";
import {
  AGENT_VENDORS,
  DriverError,
  EMPTY_TOKEN_USAGE,
  buildReadonlyPolicy,
  type AgentSessionRow,
  type Driver,
  type DriverEvent,
  type LaunchFiles,
  type SessionId,
} from "../../../shared/index.ts";
import { buildAgyAcpLaunchArgs, createAgyAcpDriver, isAgySessionNotFoundError } from "../../agy/acp-config.ts";
import { createAgyCopyForker } from "../../agy/handover.ts";
import { createCursorDriver } from "../../cursor/driver.ts";
import { createDeepSeekDriver } from "../../deepseek/driver.ts";
import { createKimiDriver } from "../../kimi/driver.ts";
import { createOpenCodeDriver } from "../../opencode/driver.ts";
import {
  acpErrorDetail,
  createAcpDriver,
  decideAcpContinuationFallback,
  decideAcpPermission,
  defaultIsAcpSessionNotFoundError,
  supportsAcpLoadSession,
  type AcpContinuationDecision,
  type AcpContinuationFailReason,
  type AcpContinuationFallbackInput,
  type AcpContinuationLifecycle,
  type AcpContinuationStage,
  type AcpLaunchContext,
} from "./index.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "./fixtures/fake-acp-agent.ts";

const FAKE_ACP_AGENT = fileURLToPath(new URL("./fixtures/fake-acp-agent.ts", import.meta.url));
const SAVED_UUID = "11111111-2222-4333-8444-555555555555";
const AGY_READ_SESSION_ERR = `Failed to read session ${SAVED_UUID}; retry, or load it with session/load`;

const cleanupDirs: string[] = [];
const activeDrivers: Driver[] = [];
let nextId = 400;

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

function wrapFakeAgent(dir: string): string {
  if (process.platform === "win32") {
    const cmd = join(dir, "fake-acp-agent.cmd");
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${FAKE_ACP_AGENT}" %*\r\n`, "utf8");
    return cmd;
  }
  const sh = join(dir, "fake-acp-agent.sh");
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP_AGENT}" "$@"\n`, "utf8");
  chmodSync(sh, 0o755);
  return sh;
}

function makeRow(overrides: Partial<AgentSessionRow> = {}): AgentSessionRow {
  const now = Date.now();
  nextId += 1;
  return {
    id: nextId as SessionId,
    conversationId: 1,
    pmId: 1,
    workerId: null,
    role: "worker",
    vendor: "agy",
    model: null,
    effort: null,
    cwd: "/Users/alice/project",
    addDirs: [],
    vendorSessionId: SAVED_UUID,
    generation: 1,
    status: "idle",
    pid: null,
    hasCompletedTurn: true,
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

function makeFiles(dir: string, env: Record<string, string>, fingerprint = "fp-1"): LaunchFiles {
  const promptFile = join(dir, "prompt.md");
  if (!existsSync(promptFile)) writeFileSync(promptFile, "Follow project rules.\n", "utf8");
  return { promptFile, env, fingerprint };
}

function makeFakeAcpEnv(
  dir: string,
  script: FakeAcpScript,
  extraEnv: Record<string, string> = {},
): { scriptFile: string; logFile: string; stateDir: string; env: Record<string, string> } {
  const scriptFile = join(dir, "script.json");
  const logFile = join(dir, "acp.jsonl");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(scriptFile, JSON.stringify(script), "utf8");
  return {
    scriptFile,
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
        predicate: (e) => e.type === "turn.ended" && events.filter((ev) => ev.type === "turn.ended").length >= nth,
        resolve: (e) => resolve(e as Extract<DriverEvent, { type: "turn.ended" }>),
      });
    });
  };
  return { events, waitForTurnEnd };
}

function liveLifecycle(overrides: Partial<AcpContinuationLifecycle> = {}): AcpContinuationLifecycle {
  return {
    procClosing: false,
    streamEnded: false,
    childExited: false,
    shuttingDown: false,
    stopRequested: false,
    sessionEnded: false,
    aborted: false,
    ...overrides,
  };
}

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

describe("ACP session resume fallback acceptance tests (new behavior, fail before implementation)", () => {
  it("S1 (unit): supportsAcpLoadSession detects both top-level loadSession and future sessionCapabilities.load", () => {
    const withTopLevel = {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: {} },
    } as InitializeResponse;
    const withNested = {
      protocolVersion: 1,
      agentCapabilities: { loadSession: false, sessionCapabilities: { load: {} } as unknown as Record<string, unknown> },
    } as unknown as InitializeResponse;
    const withoutLoad = {
      protocolVersion: 1,
      agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } },
    } as InitializeResponse;

    expect(supportsAcpLoadSession(withTopLevel)).toBe(true);
    expect(supportsAcpLoadSession(withNested)).toBe(true);
    expect(supportsAcpLoadSession(withoutLoad)).toBe(false);
    expect(supportsAcpLoadSession({ protocolVersion: 1 } as InitializeResponse)).toBe(false);
  });

  it("S1/S2/S3/S4 (unit): decideAcpContinuationFallback enforces lifecycle, cancel, auth, transport, resume->load, and session/new rules", () => {
    const decide = (
      stage: AcpContinuationStage,
      error: unknown,
      overrides: Partial<AcpContinuationFallbackInput> = {},
    ): AcpContinuationDecision =>
      decideAcpContinuationFallback({
        stage,
        error,
        lifecycle: liveLifecycle(),
        supportsLoadSession: true,
        fallbackToNewOnFailure: true,
        isSessionNotFound: isAgySessionNotFoundError,
        ...overrides,
      });

    // Live process + non--32601 resume error + loadSession capability -> load_session
    expect(decide("resume", new RequestError(-32603, AGY_READ_SESSION_ERR)).kind).toBe("load_session");
    expect(decide("resume", new RequestError(-32601, "Method not found")).kind).toBe("load_session");
    expect(decide("resume", new RequestError(-32002, "Resource not found")).kind).toBe("load_session");

    // Stage resume without loadSession capability -> new_session only on -32601 or session-not-found
    expect(
      decide("resume", new RequestError(-32602, "session is not resumable"), {
        supportsLoadSession: false,
        isSessionNotFound: (e) => /not resumable/i.test(String(e)),
      }).kind,
    ).toBe("new_session");
    expect(
      decide("resume", new RequestError(-32603, "database is locked"), {
        supportsLoadSession: false,
      }),
    ).toEqual({ kind: "fail", reason: "not_recoverable" satisfies AcpContinuationFailReason });

    // Stage load secondary failure -> new_session on not-found/-32601, fail on non-recoverable or fallback disabled
    expect(decide("load", new RequestError(-32002, "Resource not found")).kind).toBe("new_session");
    expect(decide("load", new RequestError(-32603, AGY_READ_SESSION_ERR)).kind).toBe("new_session");
    expect(decide("load", new RequestError(-32603, "database is locked"))).toEqual({
      kind: "fail",
      reason: "not_recoverable",
    });
    expect(
      decide("load", new RequestError(-32002, "Resource not found"), { fallbackToNewOnFailure: false }),
    ).toEqual({ kind: "fail", reason: "not_recoverable" });

    // Fail-closed lifecycle flags take precedence over every fallback
    const lifecycleKeys: Array<keyof AcpContinuationLifecycle> = [
      "procClosing",
      "streamEnded",
      "childExited",
      "shuttingDown",
      "stopRequested",
      "sessionEnded",
      "aborted",
    ];
    for (const key of lifecycleKeys) {
      expect(
        decide("resume", new RequestError(-32603, AGY_READ_SESSION_ERR), {
          lifecycle: liveLifecycle({ [key]: true }),
        }),
        `lifecycle.${key}`,
      ).toEqual({ kind: "fail", reason: "lifecycle_ended" });
    }

    // Cancellation (-32800 / AbortError), auth (-32000), and transport non-RequestError fail fast
    expect(decide("resume", new RequestError(-32800, "Request cancelled"))).toEqual({
      kind: "fail",
      reason: "cancelled",
    });
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    expect(decide("resume", abortErr)).toEqual({ kind: "fail", reason: "cancelled" });
    expect(decide("resume", new RequestError(-32000, "Authentication required"))).toEqual({
      kind: "fail",
      reason: "auth_required",
    });
    expect(decide("load", new RequestError(-32000, "Authentication required"))).toEqual({
      kind: "fail",
      reason: "auth_required",
    });
    expect(decide("resume", new Error("ACP process closed"))).toEqual({
      kind: "fail",
      reason: "non_rpc_error",
    });
  });

  it("S5 (unit): acpErrorDetail extracts RequestError.message and nested data safely without duplicating substrings", () => {
    expect(acpErrorDetail(new RequestError(-32602, "Invalid params", { message: 'Session "gone" not found' }))).toBe(
      'Invalid params: Session "gone" not found',
    );
    expect(acpErrorDetail(new RequestError(-32603, "Internal error", { details: AGY_READ_SESSION_ERR }))).toBe(
      `Internal error: ${AGY_READ_SESSION_ERR}`,
    );
    expect(acpErrorDetail(new RequestError(-32603, "Internal error", { error: "session missing" }))).toBe(
      "Internal error: session missing",
    );
    expect(acpErrorDetail(new RequestError(-32603, "Internal error", "extra detail"))).toBe(
      "Internal error: extra detail",
    );
    expect(acpErrorDetail(new RequestError(-32603, "Session gone", { message: "Session gone" }))).toBe("Session gone");
    // Malformed data shapes must never throw
    for (const bad of [null, undefined, 42, true, ["x"], { message: 123 }, { details: {} }]) {
      expect(() => acpErrorDetail(new RequestError(-32603, "Internal error", bad))).not.toThrow();
      expect(acpErrorDetail(new RequestError(-32603, "Internal error", bad))).toBe("Internal error");
    }
    expect(acpErrorDetail({ message: "Invalid params", data: { message: "Session not found" } })).toBe(
      "Invalid params: Session not found",
    );
  });

  it("S1/S5 (unit): defaultIsAcpSessionNotFoundError and isAgySessionNotFoundError inspect nested data, match unreadable agy sessions, and reject auth/cancel codes", () => {
    const nestedNotFound = new RequestError(-32602, "Invalid params", { message: 'Session "x" not found' });
    expect(defaultIsAcpSessionNotFoundError(nestedNotFound)).toBe(true);

    const agyReadErr = new RequestError(-32603, AGY_READ_SESSION_ERR);
    const agyNestedReadErr = new RequestError(-32603, "Internal error", { details: AGY_READ_SESSION_ERR });
    expect(isAgySessionNotFoundError(agyReadErr)).toBe(true);
    expect(isAgySessionNotFoundError(agyNestedReadErr)).toBe(true);

    // Auth (-32000) and cancelled (-32800) must never classify as session-not-found even with misleading text
    expect(defaultIsAcpSessionNotFoundError(new RequestError(-32000, "Session not found: Authentication required"))).toBe(
      false,
    );
    expect(isAgySessionNotFoundError(new RequestError(-32000, "Failed to read session: Authentication required"))).toBe(
      false,
    );
    expect(isAgySessionNotFoundError(new RequestError(-32800, "Request cancelled while reading session"))).toBe(false);
    expect(isAgySessionNotFoundError(new RequestError(-32603, "database is locked"))).toBe(false);
  });

  it("S1 (e2e): agy ACP downgrades non--32601 session/resume failure to session/load, swallows replay, keeps commands, and preserves cacheRead across two turns", async () => {
    const root = tempDir("acp-resume-fb-s1-");
    const cwd = join(root, "repo");
    const extraDir = join(root, "extra");
    const launchDir = join(root, "launch");
    for (const d of [cwd, extraDir, launchDir]) mkdirSync(d, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      loadSessionCapability: true,
      additionalDirectoriesCapability: true,
      knownSessions: [SAVED_UUID],
      resumeError: { code: -32603, message: AGY_READ_SESSION_ERR },
      replayOnLoad: {
        userTexts: ["prior user turn"],
        agentTexts: ["prior assistant turn that must be swallowed"],
        commands: [{ name: "compact", description: "Compact context" }],
      },
      turns: [
        {
          textChunks: ["recovered-turn-1"],
          usage: { inputTokens: 100, cachedReadTokens: 80, outputTokens: 15, totalTokens: 195 },
        },
        {
          textChunks: ["recovered-turn-2"],
          usage: { inputTokens: 40, cachedReadTokens: 220, outputTokens: 12, totalTokens: 272 },
        },
      ],
    });

    const row = makeRow({ cwd, addDirs: [extraDir], vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
    const store = makeStore(row);
    const driver = createAgyAcpDriver({
      executablePath: wrapFakeAgent(root),
      homeDir: root,
      store,
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(row.id, { messageIds: [1], source: "user", text: "turn one" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);

    await driver.send(row.id, { messageIds: [2], source: "user", text: "turn two" });
    expect((await collector.waitForTurnEnd(2)).ok).toBe(true);

    const logs = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(logs.filter((e) => e.event === "session/resume")).toHaveLength(1);
    expect(logs.filter((e) => e.event === "session/load")).toHaveLength(1);
    expect(logs.filter((e) => e.event === "session/new")).toHaveLength(0);

    const loadParams = logs.find((e) => e.event === "session/load")?.params as Record<string, unknown>;
    expect(loadParams.cwd).toBe(cwd);
    expect(loadParams.additionalDirectories).toEqual(expect.arrayContaining([extraDir]));

    const started = collector.events.find((e) => e.type === "session.started");
    expect(started).toMatchObject({ type: "session.started", resumed: true });
    expect(store.get(row.id)!.vendorSessionId).toBe(SAVED_UUID);
    expect(store.get(row.id)!.usage.cacheRead).toBeGreaterThan(0);

    const texts = collector.events
      .filter((e): e is Extract<DriverEvent, { type: "agent.text" }> => e.type === "agent.text")
      .map((e) => e.text);
    expect(texts).toEqual(["recovered-turn-1", "recovered-turn-2"]);
    expect(await driver.queryCommands(row.id)).toEqual([
      { name: "compact", description: "Compact context", builtin: true },
    ]);
  });

  it("S2a (e2e): mid-operation restart falls back cleanly to session/new when both session/resume and session/load report missing or unreadable session", async () => {
    const root = tempDir("acp-resume-fb-s2a-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    for (const d of [cwd, launchDir]) mkdirSync(d, { recursive: true });

    const { scriptFile, logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      loadSessionCapability: true,
      turns: [{ textChunks: ["before-restart"] }],
    });

    const row = makeRow({ cwd, vendorSessionId: "", hasCompletedTurn: false });
    const store = makeStore(row);
    const exe = wrapFakeAgent(root);
    const mkDriver = () =>
      createAgyAcpDriver({
        executablePath: exe,
        homeDir: root,
        store,
        prepareLaunch: async () => makeFiles(launchDir, env),
        log: () => {},
      });

    const d1 = mkDriver();
    const c1 = createEventCollector(d1);
    await d1.send(row.id, { messageIds: [10], source: "user", text: "first" });
    expect((await c1.waitForTurnEnd(1)).ok).toBe(true);
    const originalVendorSessionId = store.get(row.id)!.vendorSessionId;
    await d1.shutdown();

    // After restart, both session/resume and session/load report unreadable session
    writeFileSync(
      scriptFile,
      JSON.stringify({
        resumeCapability: true,
        loadSessionCapability: true,
        resumeError: { code: -32603, message: `Failed to read session ${originalVendorSessionId}; retry, or load it with session/load` },
        loadError: { code: -32603, message: `Failed to read session ${originalVendorSessionId}` },
        turns: [{ textChunks: ["fresh-after-corrupt"] }],
      } satisfies FakeAcpScript),
      "utf8",
    );

    const d2 = mkDriver();
    activeDrivers.push(d2);
    const c2 = createEventCollector(d2);
    await d2.send(row.id, { messageIds: [11], source: "user", text: "second" });
    expect((await c2.waitForTurnEnd(1)).ok).toBe(true);

    const logs = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(logs.some((e) => e.event === "session/resume" && e.sessionId === originalVendorSessionId)).toBe(true);
    expect(logs.some((e) => e.event === "session/load" && e.sessionId === originalVendorSessionId)).toBe(true);
    expect(c2.events.find((e) => e.type === "session.started")).toMatchObject({ resumed: false });
    expect(store.get(row.id)!.vendorSessionId).not.toBe(originalVendorSessionId);
  });

  it("S2b (e2e): after non--32601 session/resume failure, session/load fails closed without session/new on auth (-32000), 403 account_blocked, server error, or fallbackToNewOnFailure: false", async () => {
    const cases: Array<{
      name: string;
      loadError: { code: number; message: string; data?: unknown };
      fallbackToNewOnFailure?: boolean;
      expectedCode: "auth_failed" | "spawn_failed";
      expectedRetryable: boolean;
    }> = [
      {
        name: "auth_required",
        loadError: { code: -32000, message: "Authentication required" },
        expectedCode: "auth_failed",
        expectedRetryable: false,
      },
      {
        name: "account_blocked_403",
        loadError: { code: -32603, message: "Internal error", data: { message: "HTTP 403 PERMISSION_DENIED" } },
        expectedCode: "auth_failed",
        expectedRetryable: false,
      },
      {
        name: "db_locked",
        loadError: { code: -32603, message: "database is locked" },
        expectedCode: "spawn_failed",
        expectedRetryable: true,
      },
      {
        name: "fallback_disabled",
        loadError: { code: -32002, message: "Resource not found" },
        fallbackToNewOnFailure: false,
        expectedCode: "spawn_failed",
        expectedRetryable: true,
      },
    ];

    for (const c of cases) {
      const root = tempDir(`acp-resume-fb-s2b-${c.name}-`);
      const cwd = join(root, "repo");
      const launchDir = join(root, "launch");
      for (const d of [cwd, launchDir]) mkdirSync(d, { recursive: true });

      const { logFile, env } = makeFakeAcpEnv(root, {
        resumeCapability: true,
        loadSessionCapability: true,
        knownSessions: [SAVED_UUID],
        resumeError: { code: -32603, message: AGY_READ_SESSION_ERR },
        loadError: c.loadError,
      });

      const row = makeRow({ cwd, vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
      const store = makeStore(row);
      const driver = createAcpDriver(
        {
          vendor: "agy",
          launchArgs: ["acp"],
          continuation: {
            mode: "auto",
            swallowReplayOnLoad: true,
            fallbackToNewOnFailure: c.fallbackToNewOnFailure ?? true,
          },
          errors: { isSessionNotFoundError: isAgySessionNotFoundError },
        },
        {
          executablePath: wrapFakeAgent(root),
          store,
          prepareLaunch: async () => makeFiles(launchDir, env),
          log: () => {},
        },
      );
      activeDrivers.push(driver);

      await expect(
        driver.send(row.id, { messageIds: [20], source: "user", text: "should fail closed" }),
        c.name,
      ).rejects.toMatchObject({ code: c.expectedCode, retryable: c.expectedRetryable });

      expect(store.get(row.id)!.vendorSessionId, c.name).toBe(SAVED_UUID);
      const logs = readJsonLog<FakeAcpLogEntry>(logFile);
      expect(logs.filter((e) => e.event === "session/resume"), c.name).toHaveLength(1);
      expect(logs.filter((e) => e.event === "session/load"), c.name).toHaveLength(1);
      expect(logs.filter((e) => e.event === "session/new"), c.name).toHaveLength(0);
    }
  });

  it("S5 (e2e): agy ACP relaunch after queued addDirs and fingerprint change downgrades session/resume failure to session/load with updated additionalDirectories", async () => {
    const root = tempDir("acp-resume-fb-s5-");
    const cwd = join(root, "repo");
    const dirA = join(root, "dir-a");
    const dirB = join(root, "dir-b");
    const launchDir = join(root, "launch");
    for (const d of [cwd, dirA, dirB, launchDir]) mkdirSync(d, { recursive: true });

    const { scriptFile, logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      loadSessionCapability: true,
      additionalDirectoriesCapability: true,
      turns: [{ textChunks: ["turn-1-ok"] }],
    });

    const row = makeRow({ cwd, addDirs: [dirA], vendorSessionId: "", hasCompletedTurn: false });
    const store = makeStore(row);
    let currentFp = "fp-1";
    const driver = createAgyAcpDriver({
      executablePath: wrapFakeAgent(root),
      homeDir: root,
      store,
      prepareLaunch: async () => makeFiles(launchDir, env, currentFp),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(row.id, { messageIds: [30], source: "user", text: "turn 1" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const savedId = store.get(row.id)!.vendorSessionId;

    // Update addDirs and fingerprint before turn 2 to trigger process relaunch
    store.set(row.id, { addDirs: [dirA, dirB] });
    currentFp = "fp-2";
    writeFileSync(
      scriptFile,
      JSON.stringify({
        resumeCapability: true,
        loadSessionCapability: true,
        additionalDirectoriesCapability: true,
        knownSessions: [savedId],
        resumeError: { code: -32603, message: `Failed to read session ${savedId}; retry, or load it with session/load` },
        turns: [{ textChunks: ["turn-2-after-relaunch"] }],
      } satisfies FakeAcpScript),
      "utf8",
    );

    await driver.send(row.id, { messageIds: [31], source: "user", text: "turn 2" });
    expect((await collector.waitForTurnEnd(2)).ok).toBe(true);

    const logs = readJsonLog<FakeAcpLogEntry>(logFile);
    const loadLog = logs.find((e) => e.event === "session/load");
    expect(loadLog).toBeDefined();
    expect((loadLog!.params as Record<string, unknown>).additionalDirectories).toEqual(
      expect.arrayContaining([dirA, dirB]),
    );
    expect(store.get(row.id)!.vendorSessionId).toBe(savedId);
  });

  it("S6a (e2e): kimi and opencode downgrade non--32601 session/resume errors to session/load without re-injecting <system_instructions>", async () => {
    for (const vendor of ["kimi", "opencode"] as const) {
      const root = tempDir(`acp-resume-fb-s6-${vendor}-`);
      const cwd = join(root, "repo");
      const launchDir = join(root, "launch");
      for (const d of [cwd, launchDir]) mkdirSync(d, { recursive: true });

      const { logFile, env } = makeFakeAcpEnv(root, {
        resumeCapability: true,
        loadSessionCapability: true,
        knownSessions: [SAVED_UUID],
        resumeError: { code: -32603, message: "transient resume store error" },
        replayOnLoad: { agentTexts: ["old replayed reply"] },
        turns: [{ textChunks: [`${vendor}-loaded-ok`] }],
      });

      const row = makeRow({ vendor, cwd, vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
      const store = makeStore(row);
      const exe = wrapFakeAgent(root);
      const driver =
        vendor === "kimi"
          ? createKimiDriver({
              executablePath: exe,
              store,
              prepareLaunch: async () => makeFiles(launchDir, env),
              log: () => {},
            })
          : createOpenCodeDriver({
              executablePath: exe,
              store,
              prepareLaunch: async () => makeFiles(launchDir, env),
              log: () => {},
            });
      activeDrivers.push(driver);
      const collector = createEventCollector(driver);

      await driver.send(row.id, { messageIds: [40], source: "user", text: "continue please" });
      expect((await collector.waitForTurnEnd(1)).ok).toBe(true);

      const logs = readJsonLog<FakeAcpLogEntry>(logFile);
      expect(logs.some((e) => e.event === "session/resume"), vendor).toBe(true);
      expect(logs.some((e) => e.event === "session/load"), vendor).toBe(true);
      expect(logs.some((e) => e.event === "session/new"), vendor).toBe(false);
      // Prompt-cache invariant: recovered session must not re-inject <system_instructions>
      const promptLog = logs.find((e) => e.event === "session/prompt");
      expect(promptLog?.blocks, vendor).toEqual(["continue please"]);
    }
  });

  it.skipIf(process.platform === "win32")(
    "S6b (e2e): agy copy-fork handover falls back from session/resume to session/load and ignores replayed history",
    async () => {
      const root = tempDir("acp-resume-fb-s6-handover-");
      const agyRoot = join(root, "antigravity-cli");
      const cwd = join(root, "repo");
      const launchDir = join(root, "launch");
      for (const d of [agyRoot, cwd, launchDir]) mkdirSync(d, { recursive: true });

      const promptFile = join(launchDir, "prompt.md");
      writeFileSync(promptFile, "Handover test rules.\n", "utf8");
      makeFakeAgyDb(agyRoot, SAVED_UUID);

      const forker = createAgyCopyForker({ root: agyRoot });
      const signal = new AbortController().signal;
      const wrapper = wrapFakeAgent(root);
      const handle = await forker.fork(
        {
          sessionId: 7 as SessionId,
          vendor: "agy",
          vendorSessionId: SAVED_UUID,
          executablePath: wrapper,
          cwd,
          addDirs: [],
          model: null,
          effort: null,
          launch: { promptFile, env: {}, fingerprint: "fp" },
        },
        signal,
      );

      const { logFile, env } = makeFakeAcpEnv(root, {
        resumeCapability: true,
        loadSessionCapability: true,
        knownSessions: [handle.forkId],
        modes: { currentModeId: "default", availableModes: [{ id: "plan", name: "Plan" }] },
        resumeError: {
          code: -32603,
          message: `Failed to read session ${handle.forkId}; retry, or load it with session/load`,
        },
        replayOnLoad: {
          agentTexts: ["replayed old message must not leak into handover"],
        },
        turns: [{ textChunks: ["clean handover summary"] }],
      });

      const src: ForkSource = {
        sessionId: 7 as SessionId,
        vendor: "agy",
        vendorSessionId: SAVED_UUID,
        executablePath: wrapper,
        cwd,
        addDirs: [],
        model: null,
        effort: null,
        launch: { promptFile, env, fingerprint: "fp" },
      };

      const result = await forker.write(src, handle, "Write handover summary", signal);
      expect(result.text).toBe("clean handover summary");
      const logs = readJsonLog<FakeAcpLogEntry>(logFile);
      expect(logs.some((e) => e.event === "session/resume" && e.sessionId === handle.forkId)).toBe(true);
      expect(logs.some((e) => e.event === "session/load" && e.sessionId === handle.forkId)).toBe(true);
      await forker.remove(handle);
    },
  );

  it("S9 (scale): 300 simulated Worker recovery cycles stay bounded to at most 3 continuation RPCs and reset replay state cleanly", async () => {
    for (let i = 0; i < 300; i++) {
      const stage1 = decideAcpContinuationFallback({
        stage: "resume",
        error: new RequestError(-32603, `Failed to read session sess-${i}; retry, or load it with session/load`),
        lifecycle: liveLifecycle(),
        supportsLoadSession: true,
        fallbackToNewOnFailure: true,
        isSessionNotFound: isAgySessionNotFoundError,
      });
      expect(stage1.kind).toBe("load_session");

      const stage2 = decideAcpContinuationFallback({
        stage: "load",
        error: new RequestError(-32002, `Resource not found: sess-${i}`),
        lifecycle: liveLifecycle(),
        supportsLoadSession: true,
        fallbackToNewOnFailure: true,
        isSessionNotFound: isAgySessionNotFoundError,
      });
      expect(stage2.kind).toBe("new_session");
    }

    const root = tempDir("acp-resume-fb-s9-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    for (const d of [cwd, launchDir]) mkdirSync(d, { recursive: true });
    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      loadSessionCapability: true,
      knownSessions: [SAVED_UUID],
      resumeError: { code: -32603, message: AGY_READ_SESSION_ERR },
      replayOnLoad: { agentTexts: ["replayed-a", "replayed-b"] },
      turns: [{ textChunks: ["live-reply"] }],
    });
    const row = makeRow({ cwd, vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
    const driver = createAgyAcpDriver({
      executablePath: wrapFakeAgent(root),
      homeDir: root,
      store: makeStore(row),
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(row.id, { messageIds: [50], source: "user", text: "bounded check" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const continuationRpcs = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) =>
      ["session/resume", "session/load", "session/new"].includes(e.event),
    );
    expect(continuationRpcs.length).toBeLessThanOrEqual(3);
  });
});

describe("Unchanged continuation, fail-closed, cross-vendor, and permission boundaries (regression tests, pass before implementation)", () => {
  it("R1 (S3): child exit during session/resume makes zero session/load or session/new calls and rejects with spawn_failed", async () => {
    const root = tempDir("acp-resume-fb-r1-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    for (const d of [cwd, launchDir]) mkdirSync(d, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      loadSessionCapability: true,
      knownSessions: [SAVED_UUID],
      crashOnResumeExitCode: 1,
    });

    const row = makeRow({ cwd, vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
    const driver = createAgyAcpDriver({
      executablePath: wrapFakeAgent(root),
      homeDir: root,
      store: makeStore(row),
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
    });
    activeDrivers.push(driver);

    await expect(
      driver.send(row.id, { messageIds: [60], source: "user", text: "crash on resume" }),
    ).rejects.toMatchObject({ code: "spawn_failed" });

    const logs = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(logs.filter((e) => e.event === "session/resume")).toHaveLength(1);
    expect(logs.filter((e) => e.event === "session/load")).toHaveLength(0);
    expect(logs.filter((e) => e.event === "session/new")).toHaveLength(0);
  });

  it("R2 (S4): -32800 cancelled, -32000 auth required, user Stop, and daemon shutdown during session/resume send zero fallback RPCs", async () => {
    for (const err of [
      { code: -32800, message: "Request cancelled" },
      { code: -32000, message: "Authentication required" },
    ]) {
      const root = tempDir(`acp-resume-fb-r2-${Math.abs(err.code)}-`);
      const cwd = join(root, "repo");
      const launchDir = join(root, "launch");
      for (const d of [cwd, launchDir]) mkdirSync(d, { recursive: true });

      const { logFile, env } = makeFakeAcpEnv(root, {
        resumeCapability: true,
        loadSessionCapability: true,
        knownSessions: [SAVED_UUID],
        resumeError: err,
      });
      const row = makeRow({ cwd, vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
      const driver = createAgyAcpDriver({
        executablePath: wrapFakeAgent(root),
        homeDir: root,
        store: makeStore(row),
        prepareLaunch: async () => makeFiles(launchDir, env),
        log: () => {},
      });
      activeDrivers.push(driver);

      await expect(driver.send(row.id, { messageIds: [61], source: "user", text: "fail fast" })).rejects.toBeInstanceOf(
        DriverError,
      );
      const logs = readJsonLog<FakeAcpLogEntry>(logFile);
      expect(logs.filter((e) => e.event === "session/load")).toHaveLength(0);
      expect(logs.filter((e) => e.event === "session/new")).toHaveLength(0);
    }

    // User Stop (interrupt) while session/resume hangs settles cleanly without spawn_failed or fallback
    const stopRoot = tempDir("acp-resume-fb-r2-stop-");
    const stopCwd = join(stopRoot, "repo");
    const stopLaunch = join(stopRoot, "launch");
    for (const d of [stopCwd, stopLaunch]) mkdirSync(d, { recursive: true });
    const stopEnv = makeFakeAcpEnv(stopRoot, {
      resumeCapability: true,
      loadSessionCapability: true,
      knownSessions: [SAVED_UUID],
      hangOnResume: true,
    });
    const stopRow = makeRow({ cwd: stopCwd, vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
    const stopDriver = createAgyAcpDriver({
      executablePath: wrapFakeAgent(stopRoot),
      homeDir: stopRoot,
      store: makeStore(stopRow),
      interruptGraceMs: 50,
      prepareLaunch: async () => makeFiles(stopLaunch, stopEnv.env),
      log: () => {},
    });
    activeDrivers.push(stopDriver);

    const stopSend = stopDriver.send(stopRow.id, { messageIds: [62], source: "user", text: "stop me" });
    await waitForJsonLogEvent<FakeAcpLogEntry>({
      file: stopEnv.logFile,
      match: (e) => e.event === "resume_pending",
      timeoutMs: 10_000,
      label: "resume_pending",
    });
    await stopDriver.interrupt(stopRow.id);
    await expect(stopSend).resolves.toEqual({ kind: "queued" });
    const stopLogs = readJsonLog<FakeAcpLogEntry>(stopEnv.logFile);
    expect(stopLogs.filter((e) => e.event === "session/load")).toHaveLength(0);
    expect(stopLogs.filter((e) => e.event === "session/new")).toHaveLength(0);

    // Daemon shutdown while session/resume hangs closes cleanly with zero fallback RPCs
    const shutRoot = tempDir("acp-resume-fb-r2-shutdown-");
    const shutCwd = join(shutRoot, "repo");
    const shutLaunch = join(shutRoot, "launch");
    for (const d of [shutCwd, shutLaunch]) mkdirSync(d, { recursive: true });
    const shutEnv = makeFakeAcpEnv(shutRoot, {
      resumeCapability: true,
      loadSessionCapability: true,
      knownSessions: [SAVED_UUID],
      hangOnResume: true,
    });
    const shutRow = makeRow({ cwd: shutCwd, vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
    const shutDriver = createAgyAcpDriver({
      executablePath: wrapFakeAgent(shutRoot),
      homeDir: shutRoot,
      store: makeStore(shutRow),
      interruptGraceMs: 50,
      shutdownGraceMs: 200,
      prepareLaunch: async () => makeFiles(shutLaunch, shutEnv.env),
      log: () => {},
    });

    const shutSend = shutDriver
      .send(shutRow.id, { messageIds: [63], source: "user", text: "shutdown me" })
      .catch((e: unknown) => e);
    await waitForJsonLogEvent<FakeAcpLogEntry>({
      file: shutEnv.logFile,
      match: (e) => e.event === "resume_pending",
      timeoutMs: 10_000,
      label: "resume_pending",
    });
    await shutDriver.shutdown();
    expect(await shutSend).toBeInstanceOf(DriverError);
    const shutLogs = readJsonLog<FakeAcpLogEntry>(shutEnv.logFile);
    expect(shutLogs.filter((e) => e.event === "session/load")).toHaveLength(0);
    expect(shutLogs.filter((e) => e.event === "session/new")).toHaveLength(0);
  });

  it("R3 (S6): deepseek (mode: resume, loadSession: false) never calls session/load and falls back to session/new on session is not resumable", async () => {
    const root = tempDir("acp-resume-fb-r3-deepseek-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    const dshHome = join(root, "dsh-home");
    for (const d of [cwd, launchDir, dshHome]) mkdirSync(d, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(
      root,
      {
        resumeCapability: true,
        loadSessionCapability: false,
        resumeError: { code: -32602, message: "session is not resumable" },
        turns: [{ textChunks: ["deepseek-new-ok"] }],
      },
      { DSH_HOME: dshHome },
    );

    const row = makeRow({ vendor: "deepseek", cwd, vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
    const driver = createDeepSeekDriver({
      executablePath: wrapFakeAgent(root),
      store: makeStore(row),
      env: { DSH_HOME: dshHome },
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(row.id, { messageIds: [70], source: "user", text: "deepseek continue" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);

    const logs = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(logs.filter((e) => e.event === "session/resume")).toHaveLength(1);
    expect(logs.filter((e) => e.event === "session/load")).toHaveLength(0);
    expect(logs.filter((e) => e.event === "session/new")).toHaveLength(1);
  });

  it("R4 (S6): cursor (mode: load) skips session/resume, calls session/load directly, and falls back to session/new on nested -32602 data.message", async () => {
    const root = tempDir("acp-resume-fb-r4-cursor-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    for (const d of [cwd, launchDir]) mkdirSync(d, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      loadSessionCapability: true,
      loadError: { code: -32602, message: "Invalid params", data: { message: `Session "${SAVED_UUID}" not found` } },
      turns: [{ textChunks: ["cursor-new-ok"] }],
    });

    const row = makeRow({ vendor: "cursor", cwd, vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
    const driver = createCursorDriver({
      executablePath: wrapFakeAgent(root),
      store: makeStore(row),
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(row.id, { messageIds: [71], source: "user", text: "cursor continue" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);

    const logs = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(logs.filter((e) => e.event === "session/resume")).toHaveLength(0);
    expect(logs.filter((e) => e.event === "session/load")).toHaveLength(1);
    expect(logs.filter((e) => e.event === "session/new")).toHaveLength(1);
  });

  it("R5 (S6/S10): AGENT_VENDORS covers all 8 registered vendors and existing -32601 session/resume fallback still succeeds", async () => {
    expect([...AGENT_VENDORS]).toEqual(["claude", "agy", "codex", "pi", "deepseek", "cursor", "opencode", "kimi"]);

    const root = tempDir("acp-resume-fb-r5-");
    const cwd = join(root, "repo");
    const launchDir = join(root, "launch");
    for (const d of [cwd, launchDir]) mkdirSync(d, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      loadSessionCapability: true,
      knownSessions: [SAVED_UUID],
      resumeUnsupported: true,
      turns: [{ textChunks: ["fallback-32601-ok"] }],
    });
    const row = makeRow({ cwd, vendorSessionId: SAVED_UUID, hasCompletedTurn: true });
    const driver = createAgyAcpDriver({
      executablePath: wrapFakeAgent(root),
      homeDir: root,
      store: makeStore(row),
      prepareLaunch: async () => makeFiles(launchDir, env),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);

    await driver.send(row.id, { messageIds: [72], source: "user", text: "legacy 32601 fallback" });
    expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
    const logs = readJsonLog<FakeAcpLogEntry>(logFile);
    expect(logs.some((e) => e.event === "session/resume")).toBe(true);
    expect(logs.some((e) => e.event === "session/load")).toBe(true);
    expect(logs.some((e) => e.event === "session/new")).toBe(false);
  });

  it("R6 (S7): read-only agy ACP launch arguments and permission boundaries stay intact", async () => {
    const root = tempDir("acp-resume-fb-r6-");
    const readonly = buildReadonlyPolicy({ homeDir: root, stateDir: join(root, "state") });
    const ctx: AcpLaunchContext = {
      row: makeRow({ cwd: root }),
      files: { ...makeFiles(root, {}), readonly, tmpDir: join(root, "tmp") },
      resume: true,
      executablePath: "/usr/local/bin/agy",
    };
    const args = buildAgyAcpLaunchArgs(ctx);
    expect(args).toEqual(["acp", "--sandbox=false"]);
    expect(args).not.toContain("--dangerously-skip-permissions");

    const outcome = await decideAcpPermission({
      request: {
        sessionId: SAVED_UUID,
        toolCall: { toolCallId: "tc-edit", title: "Edit file", name: "edit_file", kind: "edit" },
        options: [
          { optionId: "allow-once", name: "Allow", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      },
      readonlyPolicy: readonly,
      closing: false,
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({ outcome: "selected", optionId: "reject-once" });
  });
});

describe("agy 1.5.20 session database load failures", () => {
  const corruption = ["file is not a database", "database disk image is malformed", "trajectory db is not initialized"];

  function loadFailure(root: string, cause: string) {
    const message = `Failed to load session ${SAVED_UUID}: failed to ensure trajectory loaded: open backend conversations/${SAVED_UUID}.db: ${cause}`;
    return makeFakeAcpEnv(root, {
      resumeCapability: true,
      loadSessionCapability: true,
      knownSessions: [SAVED_UUID],
      resumeError: { code: -32603, message: AGY_READ_SESSION_ERR },
      loadError: { code: -32603, message },
    });
  }

  it.each([
    ...corruption.map((cause) => ({ cause, recover: true })),
    { cause: "database is locked", recover: false },
    { cause: "unable to open database file: permission denied", recover: false },
  ])("handles $cause during recovery", async ({ cause, recover }) => {
    const root = tempDir("agy-recovery-");
    const { logFile, env } = loadFailure(root, cause);
    const row = makeRow({ cwd: root });
    const store = makeStore(row);
    const driver = createAgyAcpDriver({
      executablePath: wrapFakeAgent(root),
      homeDir: root,
      store,
      prepareLaunch: async () => makeFiles(root, env),
      log: () => {},
    });
    activeDrivers.push(driver);
    const collector = createEventCollector(driver);
    const send = driver.send(row.id, { messageIds: [1], source: "user", text: "continue" });
    if (recover) {
      await send;
      expect((await collector.waitForTurnEnd(1)).ok).toBe(true);
      expect(store.get(row.id)!.vendorSessionId).not.toBe(SAVED_UUID);
    } else {
      await expect(send).rejects.toMatchObject({ code: "spawn_failed" });
      expect(store.get(row.id)!.vendorSessionId).toBe(SAVED_UUID);
    }
    const calls = readJsonLog<FakeAcpLogEntry>(logFile).map((entry) => entry.event)
      .filter((event) => ["session/resume", "session/load", "session/new"].includes(event));
    expect(calls).toEqual(recover ? ["session/resume", "session/load", "session/new"] : ["session/resume", "session/load"]);
  });

  it.skipIf(process.platform === "win32").each(corruption)("rejects a copied session with %s as unsupported", async (cause) => {
    const root = tempDir("agy-copy-recovery-");
    const { logFile, env } = loadFailure(root, cause);
    const src: ForkSource = {
      sessionId: 7 as SessionId,
      vendor: "agy",
      vendorSessionId: SAVED_UUID,
      executablePath: wrapFakeAgent(root),
      cwd: root,
      addDirs: [],
      model: null,
      effort: null,
      launch: makeFiles(root, env),
    };
    const forker = createAgyCopyForker({ root });
    await expect(forker.write(src, { forkId: SAVED_UUID }, "summarize", new AbortController().signal))
      .rejects.toBeInstanceOf(ForkUnsupportedError);
    expect(readJsonLog<FakeAcpLogEntry>(logFile).filter((entry) => entry.event === "session/load"))
      .toMatchObject([{ sessionId: SAVED_UUID }]);
  });

  it("blocks fallback on resume auth/403 errors while recovering cleanly to session/new on cross-account corruption", async () => {
    expect(
      decideAcpContinuationFallback({
        stage: "resume",
        error: new RequestError(-32603, "Internal error", { message: "403 PERMISSION_DENIED: account suspended" }),
        lifecycle: liveLifecycle(),
        supportsLoadSession: true,
        fallbackToNewOnFailure: true,
        isSessionNotFound: isAgySessionNotFoundError,
      }),
    ).toEqual({ kind: "fail", reason: "auth_required" });

    expect(
      decideAcpContinuationFallback({
        stage: "resume",
        error: new RequestError(-32603, "401 UNAUTHENTICATED"),
        lifecycle: liveLifecycle(),
        supportsLoadSession: true,
        fallbackToNewOnFailure: true,
        isSessionNotFound: isAgySessionNotFoundError,
      }),
    ).toEqual({ kind: "fail", reason: "auth_required" });

    for (const msg of [
      "Failed to rebuild agent: incompatible account history",
      "INVALID_THINKING_SIGNATURE",
      "Invalid signature in thinking block",
      "unknown model key MODEL_PLACEHOLDER_M18",
    ]) {
      const root = tempDir("acp-cross-account-");
      const { logFile, env } = makeFakeAcpEnv(root, {
        resumeCapability: true,
        loadSessionCapability: true,
        knownSessions: [SAVED_UUID],
        resumeError: { code: -32603, message: msg },
        loadError: { code: -32603, message: msg },
      });
      const row = makeRow({ cwd: root });
      const store = makeStore(row);
      const driver = createAgyAcpDriver({
        executablePath: wrapFakeAgent(root),
        homeDir: root,
        store,
        prepareLaunch: async () => makeFiles(root, env),
        log: () => {},
      });
      activeDrivers.push(driver);
      const collector = createEventCollector(driver);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "continue" });
      expect((await collector.waitForTurnEnd(1)).ok, msg).toBe(true);
      expect(store.get(row.id)!.vendorSessionId, msg).not.toBe(SAVED_UUID);
      const calls = readJsonLog<FakeAcpLogEntry>(logFile)
        .map((e) => e.event)
        .filter((e) => ["session/resume", "session/load", "session/new"].includes(e));
      expect(calls, msg).toEqual(["session/resume", "session/load", "session/new"]);
    }
  });
});
