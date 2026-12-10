import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import {
  DriverError,
  type DriverEvent,
  type DriverSendResult,
  type LaunchFiles,
  type SessionId,
} from "../../shared/index.ts";
import { createAcpDriver } from "../../vendors/_common/acp/index.ts";
import { claudeComposerBase } from "../../vendors/claude/composer.ts";
import { createClaudeDriver } from "../../vendors/claude/driver.ts";
import { createCodexDriver } from "../../vendors/codex/driver.ts";
import { createPiDriver } from "../../vendors/pi/driver.ts";
import {
  BaseSessionDriver,
  NO_NOTES,
  createBaseSessionState,
  type BaseBatch,
  type BaseDriverOptions,
  type BaseProc,
  type BaseSessionState,
} from "./base-driver.ts";
import {
  applyProcTransition,
  clearKillTimer,
  closingExitReason,
  decideHandshakeCompletion,
  isSoftClose,
  planProcTransition,
  procPhase,
  runsTurnWhileClosing,
  type ProcLifecycleFields,
  type ProcPhase,
} from "./proc-lifecycle.ts";
import { makeSessionRow } from "./fake-stop-vendors-fixture.ts";
import { MemorySessionStore } from "./test-helpers.ts";

interface TestBatch extends BaseBatch {
  text: string;
}
type TestProc = BaseProc;
type TestState = BaseSessionState<TestProc, TestBatch>;

let pidSeq = 9100;

function makeFakeChild(): {
  child: ChildProcessWithoutNullStreams;
  killCalls: Array<NodeJS.Signals | undefined>;
} {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const killCalls: Array<NodeJS.Signals | undefined> = [];
  let exited = false;
  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    if (exited) return;
    exited = true;
    (emitter as unknown as { exitCode: number | null }).exitCode = code;
    (emitter as unknown as { signalCode: NodeJS.Signals | null }).signalCode = signal;
    stdout.end();
    stderr.end();
    emitter.emit("exit", code, signal);
  };
  const child = Object.assign(emitter, {
    pid: pidSeq++,
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn((sig?: NodeJS.Signals) => {
      killCalls.push(sig);
      if (sig === "SIGINT" || sig === "SIGKILL") finish(null, sig);
      return true;
    }),
  }) as unknown as ChildProcessWithoutNullStreams;
  return { child, killCalls };
}

class PreInitStopDriver extends BaseSessionDriver<TestProc, TestBatch, TestState> {
  lastChild: ReturnType<typeof makeFakeChild> | null = null;

  constructor(options: Omit<BaseDriverOptions, "composer">) {
    super("claude", { ...options, composer: claudeComposerBase });
  }

  protected createSessionState(id: SessionId): TestState {
    return createBaseSessionState(id);
  }
  protected takeBatch(): TestBatch | null {
    return null;
  }
  protected async startup(): Promise<void> {}
  protected async writeBatch(): Promise<void> {}
  protected async spawnIdleProcess(st: TestState, resume: boolean): Promise<TestProc> {
    const { row, files } = await this.resolveLaunchFiles(st, null);
    this.lastChild = makeFakeChild();
    const { baseProc, resolveExited } = this.createBaseProc(this.lastChild.child, resume, row, files);
    this.attachChildProcess(st, baseProc, resolveExited);
    return baseProc;
  }
  protected resumeFor(): boolean {
    return false;
  }
  protected async identifyStaleProcess(): Promise<number | null> {
    return null;
  }
  protected onParsedLine(): void {}
  protected onProcessClose(
    st: TestState,
    proc: TestProc,
    code: number | null,
    signal: NodeJS.Signals | null,
    resolveExited: () => void,
  ): void {
    const at = this.beginProcessClose(st, proc);
    st.inFlight = [];
    this.emit(st.id, {
      type: "session.exited",
      reason: closingExitReason(proc.closing),
      exitCode: code,
      signal,
      hadResult: true,
      messageIds: [],
      at,
    });
    this.resolveInterrupt(st);
    resolveExited();
    this.settled(st);
  }
  async send(): Promise<DriverSendResult> {
    return { kind: "queued" };
  }

  async spawnUninitAndConsumeStop(sessionId: SessionId): Promise<{ proc: TestProc; consumed: boolean }> {
    const st = this.state(sessionId);
    const proc = await this.spawnIdleProcess(st, false);
    const batch: TestBatch = {
      messageIds: [1],
      text: "hello",
      notes: NO_NOTES,
      delivered: false,
      processing: false,
      source: "user",
    };
    st.inFlight = [batch];
    st.stopRequested = true;
    const consumed = this.consumeStoppedBatch(st, batch, proc);
    return { proc, consumed };
  }
}

function makeLifecycleProc(overrides: Partial<ProcLifecycleFields> = {}): ProcLifecycleFields {
  return { initSeen: false, closing: null, killTimer: null, ...overrides };
}

describe("proc-lifecycle transition table and execution", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("derives mutually exclusive ProcPhase values and closing predicates", () => {
    expect(procPhase(makeLifecycleProc())).toEqual({ kind: "starting" });
    expect(procPhase(makeLifecycleProc({ initSeen: true }))).toEqual({ kind: "ready" });
    expect(procPhase(makeLifecycleProc({ closing: "idle" }))).toEqual({ kind: "soft-closing", reason: "idle" });
    expect(procPhase(makeLifecycleProc({ closing: "auth_refresh" }))).toEqual({ kind: "soft-closing", reason: "auth_refresh" });
    expect(procPhase(makeLifecycleProc({ closing: "interrupt" }))).toEqual({ kind: "hard-closing", reason: "interrupt" });
    expect(procPhase(makeLifecycleProc({ closing: "shutdown" }))).toEqual({ kind: "hard-closing", reason: "shutdown" });

    const exited = makeLifecycleProc({ initSeen: true, closing: "interrupt" });
    expect(applyProcTransition(exited, { type: "exit" })).toBe(true);
    expect(procPhase(exited)).toEqual({ kind: "exited" });
    expect(exited.initSeen).toBe(true);
    expect(exited.closing).toBe("interrupt");

    expect(isSoftClose("idle")).toBe(true);
    expect(isSoftClose("auth_refresh")).toBe(true);
    expect(isSoftClose("interrupt")).toBe(false);
    expect(isSoftClose("shutdown")).toBe(false);
    expect(isSoftClose(null)).toBe(false);
    expect(runsTurnWhileClosing("idle", true)).toBe(true);
    expect(runsTurnWhileClosing("interrupt", true)).toBe(false);
    expect(closingExitReason("auth_refresh")).toBe("idle");
    expect(closingExitReason(null)).toBe("crash");
  });

  it("enforces the pure planProcTransition table across all phases and events", () => {
    const phases: readonly ProcPhase[] = [
      { kind: "starting" },
      { kind: "ready" },
      { kind: "soft-closing", reason: "idle" },
      { kind: "hard-closing", reason: "interrupt" },
      { kind: "exited" },
    ];

    for (const phase of phases) {
      expect(planProcTransition(phase, { type: "handshake_ok" })).toEqual(
        phase.kind === "starting"
          ? { accepted: true, setInitSeen: true, clearKillTimer: false, effect: "none" }
          : { accepted: false, clearKillTimer: false, effect: "none" },
      );

      expect(planProcTransition(phase, { type: "soft_close", reason: "auth_refresh" })).toEqual(
        phase.kind === "starting" || phase.kind === "ready"
          ? { accepted: true, setClosing: "auth_refresh", clearKillTimer: true, effect: "soft_close" }
          : { accepted: false, clearKillTimer: false, effect: "none" },
      );

      expect(planProcTransition(phase, { type: "exit" })).toEqual(
        phase.kind === "exited"
          ? { accepted: false, clearKillTimer: false, effect: "none" }
          : { accepted: true, clearKillTimer: true, markExited: true, effect: "none" },
      );
    }

    // Idle ready process on shutdown keeps the sole exception: end stdin only, no SIGINT, no per-proc timer.
    expect(
      planProcTransition({ kind: "ready" }, { type: "hard_close", reason: "shutdown", busy: false, shutdownPath: true }),
    ).toEqual({ accepted: true, setClosing: "shutdown", clearKillTimer: true, effect: "shutdown_end_stdin" });

    // Busy ready, starting, and soft-closing processes on shutdown send SIGINT with no per-proc timer.
    for (const [phase, busy] of [
      [{ kind: "ready" } as const, true],
      [{ kind: "starting" } as const, false],
      [{ kind: "soft-closing", reason: "idle" } as const, false],
    ] as const) {
      expect(planProcTransition(phase, { type: "hard_close", reason: "shutdown", busy, shutdownPath: true })).toEqual({
        accepted: true,
        setClosing: "shutdown",
        clearKillTimer: true,
        effect: "sigint",
      });
    }

    // Interrupt on shutdown path never arms a per-process killTimer.
    expect(
      planProcTransition({ kind: "ready" }, { type: "hard_close", reason: "interrupt", busy: true, shutdownPath: true }),
    ).toEqual({ accepted: true, setClosing: "interrupt", clearKillTimer: true, effect: "sigint" });

    // Regular interrupt arms per-process killTimer.
    expect(planProcTransition({ kind: "starting" }, { type: "hard_close", reason: "interrupt", busy: false })).toEqual({
      accepted: true,
      setClosing: "interrupt",
      clearKillTimer: true,
      effect: "sigint_with_kill_timer",
    });

    // Already hard-closing never downgrades or re-signals; shutdown still clears any existing killTimer.
    expect(
      planProcTransition({ kind: "hard-closing", reason: "interrupt" }, { type: "hard_close", reason: "shutdown", busy: false, shutdownPath: true }),
    ).toEqual({ accepted: false, clearKillTimer: true, effect: "none" });
    expect(
      planProcTransition({ kind: "hard-closing", reason: "interrupt" }, { type: "hard_close", reason: "interrupt", busy: false }),
    ).toEqual({ accepted: false, clearKillTimer: false, effect: "none" });
  });

  it("evaluates decideHandshakeCompletion guard priority consistently", () => {
    expect(decideHandshakeCompletion({ kind: "starting" }, { attached: false, stopRequested: false, shuttingDown: false, ended: false })).toEqual({ kind: "ignore" });
    expect(decideHandshakeCompletion({ kind: "ready" }, { attached: true, stopRequested: false, shuttingDown: false, ended: false })).toEqual({ kind: "ignore" });
    expect(decideHandshakeCompletion({ kind: "exited" }, { attached: true, stopRequested: false, shuttingDown: false, ended: false })).toEqual({ kind: "ignore" });
    expect(decideHandshakeCompletion({ kind: "hard-closing", reason: "shutdown" }, { attached: true, stopRequested: true, shuttingDown: true, ended: true })).toEqual({
      kind: "abort",
      reason: "shutdown",
      action: "none",
    });
    expect(decideHandshakeCompletion({ kind: "starting" }, { attached: true, stopRequested: true, shuttingDown: true, ended: true })).toEqual({
      kind: "abort",
      reason: "interrupt",
      action: "interrupt",
    });
    expect(decideHandshakeCompletion({ kind: "starting" }, { attached: true, stopRequested: false, shuttingDown: true, ended: true })).toEqual({
      kind: "abort",
      reason: "shutdown",
      action: "shutdown",
    });
    expect(decideHandshakeCompletion({ kind: "starting" }, { attached: true, stopRequested: false, shuttingDown: false, ended: true })).toEqual({
      kind: "abort",
      reason: "idle",
      action: "soft_idle",
    });
    expect(decideHandshakeCompletion({ kind: "starting" }, { attached: true, stopRequested: false, shuttingDown: false, ended: false })).toEqual({
      kind: "proceed",
    });
  });

  it("locks soft-close deferUntil once at entry and does not extend across re-arms", () => {
    vi.useFakeTimers();
    let now = 1_000;
    const proc = makeLifecycleProc({ initSeen: true });
    const endStdin = vi.fn();
    const sendSigint = vi.fn();
    const forceKill = vi.fn();
    const onCap = vi.fn();

    expect(
      applyProcTransition(proc, { type: "soft_close", reason: "idle" }, {
        endStdin,
        sendSigint,
        forceKill,
        shouldDeferSoftClose: () => true,
        onSoftCloseCapExceeded: onCap,
        interruptGraceMs: 100,
        softCloseTurnMaxMs: 250,
        now: () => now,
      }),
    ).toBe(true);
    expect(endStdin).toHaveBeenCalledWith("idle");
    expect(proc.closing).toBe("idle");

    // Repeated soft_close does not overwrite reason or reset deadline.
    expect(applyProcTransition(proc, { type: "soft_close", reason: "auth_refresh" }, { endStdin })).toBe(false);
    expect(proc.closing).toBe("idle");

    now = 1_100;
    vi.advanceTimersByTime(100);
    expect(onCap).not.toHaveBeenCalled();

    now = 1_200;
    vi.advanceTimersByTime(100);
    expect(onCap).not.toHaveBeenCalled();

    // Past initial locked deadline (1_000 + 250 = 1_250): cap triggers on next wake without extending.
    now = 1_300;
    vi.advanceTimersByTime(100);
    expect(onCap).toHaveBeenCalledTimes(1);
    expect(sendSigint).not.toHaveBeenCalled();
    clearKillTimer(proc);
  });

  it("escalates non-deferred soft-close to SIGINT then forceKill while preserving soft closing reason", () => {
    vi.useFakeTimers();
    const proc = makeLifecycleProc({ initSeen: true });
    const sendSigint = vi.fn();
    const forceKill = vi.fn();

    applyProcTransition(proc, { type: "soft_close", reason: "idle" }, {
      endStdin: vi.fn(),
      sendSigint,
      forceKill,
      shouldDeferSoftClose: () => false,
      interruptGraceMs: 100,
      softCloseTurnMaxMs: 500,
    });

    vi.advanceTimersByTime(100);
    expect(sendSigint).toHaveBeenCalledTimes(1);
    expect(proc.closing).toBe("idle");
    expect(forceKill).not.toHaveBeenCalled();

    vi.advanceTimersByTime(100);
    expect(forceKill).toHaveBeenCalledTimes(1);
    expect(proc.killTimer).toBeNull();
  });

  it("clears existing interrupt killTimer on shutdown without overwriting reason or re-signalling", () => {
    vi.useFakeTimers();
    const proc = makeLifecycleProc({ initSeen: true });
    const sendSigint = vi.fn();
    const forceKill = vi.fn();

    expect(
      applyProcTransition(proc, { type: "hard_close", reason: "interrupt", busy: true }, {
        sendSigint,
        forceKill,
        interruptGraceMs: 100,
      }),
    ).toBe(true);
    expect(sendSigint).toHaveBeenCalledTimes(1);
    expect(proc.killTimer).not.toBeNull();

    expect(
      applyProcTransition(proc, { type: "hard_close", reason: "shutdown", busy: true, shutdownPath: true }, {
        sendSigint,
      }),
    ).toBe(false);
    expect(proc.closing).toBe("interrupt");
    expect(proc.killTimer).toBeNull();
    expect(sendSigint).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(500);
    expect(forceKill).not.toHaveBeenCalled();
  });
});

describe("regression: consumeStoppedBatch on uninitialized proc hard-closes immediately", () => {
  it("signals SIGINT immediately so a following shutdown does not wipe killTimer and miss SIGINT", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bw-consume-stop-")));
    const promptFile = join(dir, "prompt.md");
    writeFileSync(promptFile, "rules", "utf8");
    const store = new MemorySessionStore();
    const row = makeSessionRow(101 as SessionId, "claude", dir);
    store.add(row);
    const driver = new PreInitStopDriver({
      store,
      prepareLaunch: async (): Promise<LaunchFiles> => ({ promptFile, env: {}, fingerprint: "fp" }),
      interruptGraceMs: 5_000,
      shutdownGraceMs: 5_000,
    });
    try {
      const { consumed } = await driver.spawnUninitAndConsumeStop(row.id);
      expect(consumed).toBe(true);
      expect(driver.lastChild?.killCalls).toEqual(["SIGINT"]);
      await driver.shutdown();
      expect(driver.lastChild?.killCalls).toEqual(["SIGINT"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("regression: 4-vendor handshake abort guards reject transition to ready", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
  });

  function setupDir(prefix: string) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    const cwd = join(dir, "workspace");
    mkdirSync(cwd, { recursive: true });
    const promptFile = join(dir, "prompt.md");
    writeFileSync(promptFile, "rules", "utf8");
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    return { dir, cwd, promptFile };
  }

  it("Claude: interrupt during handshake parses capabilities before aborting, never emits session.started, and exits as interrupt", async () => {
    const { dir, cwd, promptFile } = setupDir("bw-claude-hs-");
    const seenFile = join(dir, "seen-claude");
    const cli = writeExecutableNodeScript(
      join(dir, "fake-claude-hs"),
      String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const seenFile = ${JSON.stringify(seenFile)};
const rl = readline.createInterface({ input: process.stdin });
process.on("SIGINT", () => process.exit(0));
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    fs.writeFileSync(seenFile, "1");
    return;
  }
  if (msg.type === "control_request" && msg.request && msg.request.subtype === "interrupt") {
    process.stdout.write(JSON.stringify({
      type: "system",
      subtype: "init",
      capabilities: ["msg_lifecycle_v1", "interrupt_cancel_queued_v1"],
      model: "claude-test",
      tools: [],
    }) + "\n");
  }
});
rl.on("close", () => process.exit(0));
`,
    );
    const store = new MemorySessionStore();
    const row = makeSessionRow(201 as SessionId, "claude", cwd);
    store.add(row);
    const driver = createClaudeDriver({
      executablePath: cli,
      store,
      prepareLaunch: async () => ({ promptFile, env: {}, fingerprint: "fp" }),
      interruptGraceMs: 2_000,
      shutdownGraceMs: 500,
    });
    cleanups.push(() => driver.shutdown());
    const events: DriverEvent[] = [];
    driver.onEvent((_id, ev) => events.push(ev));

    const sendPromise = driver.send(row.id, { messageIds: [1], source: "user", text: "hi" });
    await vi.waitFor(() => {
      expect(existsSync(seenFile)).toBe(true);
    }, { timeout: 5_000, interval: 5 });
    await driver.interrupt(row.id);
    await sendPromise;

    expect(events.filter((e) => e.type === "session.started")).toEqual([]);
    expect(events.find((e) => e.type === "session.exited")).toMatchObject({ reason: "interrupt" });
  });

  it("Claude: capabilities are parsed before handshake abort so unstarted mid-turn batch is released as untaken", async () => {
    const { dir, cwd, promptFile } = setupDir("bw-claude-cap-");
    const seenFile = join(dir, "seen-claude-cap");
    const cli = writeExecutableNodeScript(
      join(dir, "fake-claude-cap"),
      String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const seenFile = ${JSON.stringify(seenFile)};
const rl = readline.createInterface({ input: process.stdin });
process.on("SIGINT", () => process.exit(0));
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    fs.writeFileSync(seenFile, "1");
    return;
  }
  if (msg.type === "control_request" && msg.request && msg.request.subtype === "interrupt") {
    process.stdout.write(JSON.stringify({
      type: "system",
      subtype: "init",
      capabilities: ["msg_lifecycle_v1", "interrupt_cancel_queued_v1"],
      model: "claude-test",
      tools: [],
    }) + "\n");
  }
});
rl.on("close", () => process.exit(0));
`,
    );
    const store = new MemorySessionStore();
    const row = makeSessionRow(205 as SessionId, "claude", cwd);
    store.add(row);
    const driver = createClaudeDriver({
      executablePath: cli,
      store,
      prepareLaunch: async () => ({ promptFile, env: {}, fingerprint: "fp" }),
      interruptGraceMs: 2_000,
      shutdownGraceMs: 500,
    });
    cleanups.push(() => driver.shutdown());
    const events: DriverEvent[] = [];
    driver.onEvent((_id, ev) => events.push(ev));

    const sendPromise = driver.send(row.id, { messageIds: [1], source: "user", text: "first" });
    await vi.waitFor(() => {
      expect(existsSync(seenFile)).toBe(true);
    }, { timeout: 5_000, interval: 5 });
    // Simulate a queued mid-turn batch in flight before init arrives alongside interrupt.
    const internalSessions = (driver as unknown as { sessions: Map<SessionId, { inFlight: Array<Record<string, unknown>> }> }).sessions;
    internalSessions.get(row.id)!.inFlight.push({
      messageIds: [2],
      uuid: "mid-2",
      line: "mid",
      notes: NO_NOTES,
      delivered: true,
      processing: false,
      midTurn: true,
      started: false,
      stopped: false,
      source: "user",
    });

    await driver.interrupt(row.id);
    await sendPromise;

    expect(events.filter((e) => e.type === "session.started")).toEqual([]);
    const exited = events.find((e) => e.type === "session.exited");
    expect(exited).toMatchObject({ reason: "interrupt", messageIds: [1] });
    expect(events.find((e) => e.type === "message.cancelled")).toMatchObject({ messageIds: [2] });
  });

  it("Codex: end during handshake rejects transition to ready and never emits session.started", async () => {
    const { dir, cwd, promptFile } = setupDir("bw-codex-hs-");
    const gateFile = join(dir, "release-codex");
    const seenFile = join(dir, "seen-codex");
    const cli = writeExecutableNodeScript(
      join(dir, "fake-codex-hs"),
      String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const gateFile = ${JSON.stringify(gateFile)};
const seenFile = ${JSON.stringify(seenFile)};
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex/0.169.0", codexHome: process.cwd() } });
    return;
  }
  if (msg.method === "thread/start") {
    fs.writeFileSync(seenFile, "1");
    const timer = setInterval(() => {
      if (!fs.existsSync(gateFile)) return;
      clearInterval(timer);
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thr_late", model: "gpt-5" } } });
    }, 5);
  }
});
rl.on("close", () => process.exit(0));
`,
    );
    const store = new MemorySessionStore();
    const row = makeSessionRow(202 as SessionId, "codex", cwd);
    store.add(row);
    const driver = createCodexDriver({
      executablePath: cli,
      store,
      prepareLaunch: async () => ({ promptFile, env: {}, fingerprint: "fp" }),
      interruptGraceMs: 500,
      shutdownGraceMs: 500,
    });
    cleanups.push(() => driver.shutdown());
    const events: DriverEvent[] = [];
    driver.onEvent((_id, ev) => events.push(ev));

    const sendPromise = driver.send(row.id, { messageIds: [1], source: "user", text: "hi" });
    await vi.waitFor(() => {
      expect(existsSync(seenFile)).toBe(true);
    }, { timeout: 5_000, interval: 5 });

    const endPromise = driver.end(row.id);
    writeFileSync(gateFile, "go", "utf8");
    await expect(sendPromise).rejects.toSatisfy((e: unknown) => e instanceof DriverError && e.code === "session_ended");
    await endPromise;

    expect(events.filter((e) => e.type === "session.started")).toEqual([]);
  });

  it("Pi: interrupt during handshake rejects transition to ready and never emits session.started", async () => {
    const { dir, cwd, promptFile } = setupDir("bw-pi-hs-");
    const seenFile = join(dir, "seen-pi");
    const cli = writeExecutableNodeScript(
      join(dir, "fake-pi-hs"),
      String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const seenFile = ${JSON.stringify(seenFile)};
const rl = readline.createInterface({ input: process.stdin });
process.on("SIGINT", () => process.exit(0));
let heldGetStateId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "get_state") {
    heldGetStateId = msg.id;
    fs.writeFileSync(seenFile, "1");
    return;
  }
  if (msg.type === "abort" && heldGetStateId !== null) {
    process.stdout.write(JSON.stringify({
      type: "response",
      id: heldGetStateId,
      command: "get_state",
      success: true,
      data: { sessionId: "pi-late" },
    }) + "\n");
    heldGetStateId = null;
  }
});
rl.on("close", () => process.exit(0));
`,
    );
    const store = new MemorySessionStore();
    const row = makeSessionRow(203 as SessionId, "pi", cwd);
    store.add(row);
    const driver = createPiDriver({
      executablePath: cli,
      store,
      prepareLaunch: async () => ({ promptFile, env: {}, fingerprint: "fp" }),
      interruptGraceMs: 2_000,
      shutdownGraceMs: 500,
    });
    cleanups.push(() => driver.shutdown());
    const events: DriverEvent[] = [];
    driver.onEvent((_id, ev) => events.push(ev));

    const sendPromise = driver.send(row.id, { messageIds: [1], source: "user", text: "hi" });
    await vi.waitFor(() => {
      expect(existsSync(seenFile)).toBe(true);
    }, { timeout: 5_000, interval: 5 });
    await driver.interrupt(row.id);
    await sendPromise;

    expect(events.filter((e) => e.type === "session.started")).toEqual([]);
    expect(events.find((e) => e.type === "session.exited")).toMatchObject({ reason: "interrupt" });
  });

  it("ACP: end during handshake rejects transition to ready and never emits session.started", async () => {
    const { dir, cwd, promptFile } = setupDir("bw-acp-hs-");
    const gateFile = join(dir, "release-acp");
    const seenFile = join(dir, "seen-acp");
    const cli = writeExecutableNodeScript(
      join(dir, "fake-acp-hs"),
      String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const gateFile = ${JSON.stringify(gateFile)};
const seenFile = ${JSON.stringify(seenFile)};
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    fs.writeFileSync(seenFile, "1");
    const timer = setInterval(() => {
      if (!fs.existsSync(gateFile)) return;
      clearInterval(timer);
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-late" } });
    }, 5);
  }
});
rl.on("close", () => process.exit(0));
`,
    );
    const store = new MemorySessionStore();
    const row = makeSessionRow(204 as SessionId, "agy", cwd);
    store.add(row);
    const driver = createAcpDriver(
      { vendor: "agy", launchArgs: [], authenticate: { enabled: false } },
      {
        executablePath: cli,
        store,
        prepareLaunch: async () => ({ promptFile, env: {}, fingerprint: "fp" }),
        interruptGraceMs: 500,
        shutdownGraceMs: 500,
      },
    );
    cleanups.push(() => driver.shutdown());
    const events: DriverEvent[] = [];
    driver.onEvent((_id, ev) => events.push(ev));

    const sendPromise = driver.send(row.id, { messageIds: [1], source: "user", text: "hi" });
    await vi.waitFor(() => {
      expect(existsSync(seenFile)).toBe(true);
    }, { timeout: 5_000, interval: 5 });

    const endPromise = driver.end(row.id);
    writeFileSync(gateFile, "go", "utf8");
    await expect(sendPromise).rejects.toSatisfy((e: unknown) => e instanceof DriverError && e.code === "session_ended");
    await endPromise;

    expect(events.filter((e) => e.type === "session.started")).toEqual([]);
  });
});
