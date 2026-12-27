import { openTestDb } from "../store/test-helpers.ts";
import { terminalOwners } from "./ownership.ts";
import { getEventListeners } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clampTerminalDimensions,
  ENV_SESSION_OWNER_TAG,
  parseTerminalClientFrame,
  serializeTerminalServerFrame,
  TERMINAL_COLS_MAX,
  TERMINAL_COLS_MIN,
  TERMINAL_IDLE_TTL_MS,
  TERMINAL_MAX_CONCURRENT,
  TERMINAL_MAX_EXITED_RETAINED,
  TERMINAL_ROWS_MAX,
  TERMINAL_ROWS_MIN,
  TERMINAL_SCROLLBACK_MAX_BYTES,
  TERMINAL_WS_INPUT_MAX_BYTES,
  trimUtf8ReplayHead,
  type TerminalServerFrame,
} from "../../shared/index.ts";
import {
  buildTerminalEnv,
  createDefaultPtyDriver,
  makeTerminalOwnerTag,
  resolveInteractiveShell,
  type InteractiveShellSpec,
  type PtyDriver,
  type PtyExitEvent,
  type PtyProcess,
  type PtySpawnOptions,
} from "../platform/index.ts";
import { createProcessLedger } from "../process-ledger.ts";
import {
  createTerminalManager,
  TerminalManagerError,
  type ResolvedTerminalTarget,
  type TerminalReapScope,
  type TerminalSocket,
  type TerminalTargetResolver,
} from "./manager.ts";

class FakePtyProcess implements PtyProcess {
  readonly pid: number;
  readonly spawnOptions: PtySpawnOptions;
  readonly writes: string[] = [];
  readonly resizes: Array<{ cols: number; rows: number }> = [];
  readonly kills: Array<NodeJS.Signals | undefined> = [];
  paused = false;
  exited = false;
  private readonly dataListeners = new Set<(chunk: string) => void>();
  private readonly exitListeners = new Set<(event: PtyExitEvent) => void>();

  constructor(pid: number, options: PtySpawnOptions) {
    this.pid = pid;
    this.spawnOptions = options;
  }

  write(data: string): void {
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  kill(signal?: NodeJS.Signals): void {
    this.kills.push(signal);
    if (!this.exited) this.emitExit(null, signal ?? "SIGTERM");
  }

  onData(listener: (chunk: string) => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  onExit(listener: (event: PtyExitEvent) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  emitData(chunk: string): void {
    for (const listener of this.dataListeners) listener(chunk);
  }

  emitExit(exitCode: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of this.exitListeners) listener({ exitCode, signal });
  }
}

class FakePtyDriver implements PtyDriver {
  private nextPid = 41000;
  readonly spawned: FakePtyProcess[] = [];

  spawn(options: PtySpawnOptions): PtyProcess {
    const proc = new FakePtyProcess(this.nextPid++, options);
    this.spawned.push(proc);
    return proc;
  }
}

class FakeTerminalSocket implements TerminalSocket {
  bufferedAmount = 0;
  readyState = 1;
  readonly sent: string[] = [];
  readonly closedWith: Array<{ code?: number; reason?: string }> = [];
  private readonly messageListeners = new Set<(raw: string) => void>();
  private readonly closeListeners = new Set<() => void>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith.push({ ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) });
    for (const listener of this.closeListeners) listener();
  }

  onMessage(listener: (raw: string) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  receive(raw: string): void {
    for (const listener of this.messageListeners) listener(raw);
  }

  parsedFrames(): TerminalServerFrame[] {
    return this.sent.map((raw) => JSON.parse(raw) as TerminalServerFrame);
  }
}

describe("shared terminal wire protocol and UTF-8 replay (T8)", () => {
  it("clamps terminal dimensions into safe bounds and defaults invalid numbers to 80x24", () => {
    expect(clampTerminalDimensions(undefined, undefined)).toEqual({ cols: 80, rows: 24 });
    expect(clampTerminalDimensions(Number.NaN, -5)).toEqual({ cols: 80, rows: TERMINAL_ROWS_MIN });
    expect(clampTerminalDimensions(5, 9999)).toEqual({ cols: TERMINAL_COLS_MIN, rows: TERMINAL_ROWS_MAX });
    expect(clampTerminalDimensions(999, 1)).toEqual({ cols: TERMINAL_COLS_MAX, rows: TERMINAL_ROWS_MIN });
  });

  it("parses valid client frames and rejects malformed JSON, unknown types, and oversized input", () => {
    expect(parseTerminalClientFrame(JSON.stringify({ type: "input", data: "pwd\r" }))).toEqual({ type: "input", data: "pwd\r" });
    expect(parseTerminalClientFrame(JSON.stringify({ type: "resize", cols: 120, rows: 32 }))).toEqual({ type: "resize", cols: 120, rows: 32 });
    expect(parseTerminalClientFrame(JSON.stringify({ type: "ping" }))).toEqual({ type: "ping" });
    expect(parseTerminalClientFrame("{broken")).toBeNull();
    expect(parseTerminalClientFrame(JSON.stringify({ type: "exec", cmd: "rm -rf /" }))).toBeNull();
    expect(parseTerminalClientFrame(JSON.stringify({ type: "input", data: "a".repeat(TERMINAL_WS_INPUT_MAX_BYTES + 1) }))).toBeNull();
  });

  it("serializes server frames and trims split multibyte UTF-8 continuation bytes after ring-buffer wrap", () => {
    const encoded = serializeTerminalServerFrame({ type: "pong" });
    expect(JSON.parse(encoded)).toEqual({ type: "pong" });

    const utf8 = Buffer.from("你好世界", "utf8");
    const slicedMidChar = utf8.subarray(1);
    expect(trimUtf8ReplayHead(slicedMidChar, true)).toBe("好世界");
    expect(trimUtf8ReplayHead(utf8, false)).toBe("你好世界");
  });
});

describe("cross-platform interactive shell, environment hygiene, and owner tags (T11)", () => {
  it("resolves interactive shells consistently across macOS, Linux, and Windows", () => {
    const mac: InteractiveShellSpec = resolveInteractiveShell({ SHELL: "/bin/zsh" }, "darwin");
    expect(mac.program).toBe("/bin/zsh");
    expect(mac.args).not.toContain("-c");

    const linux: InteractiveShellSpec = resolveInteractiveShell({ SHELL: "/bin/bash" }, "linux");
    expect(linux.program).toBe("/bin/bash");
    expect(linux.args).not.toContain("-c");

    const win: InteractiveShellSpec = resolveInteractiveShell(
      { ProgramFiles: "C:\\Program Files", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      "win32",
      (p) => p.endsWith("pwsh.exe"),
    );
    expect(win.program.toLowerCase()).toContain("pwsh.exe");
    expect(win.args).not.toContain("-NonInteractive");

    expect(typeof createDefaultPtyDriver().spawn).toBe("function");
  });

  it("strips daemon-internal HUB_* and AGENT_HUB_* variables while setting TERM and owner tag", () => {
    const tag = makeTerminalOwnerTag(7, "nonce123");
    expect(tag).toBe("term7:nonce123");
    const env = buildTerminalEnv(
      {
        PATH: "/usr/bin",
        HOME: "/Users/test",
        HUB_TOKEN: "secret-agent-token",
        AGENT_HUB_HOME: "/Users/test/.agent-hub",
        GIT_AUTHOR_NAME: "Alex",
      },
      { ownerTag: tag },
    );
    expect(env.HUB_TOKEN).toBeUndefined();
    expect(env.AGENT_HUB_HOME).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin");
    expect(env.GIT_AUTHOR_NAME).toBe("Alex");
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");
    expect(env[ENV_SESSION_OWNER_TAG]).toBe("term7:nonce123");
  });
});

describe("TerminalManager lifecycle, bounds, backpressure, and zero-orphan cleanup (T2, T4, T5, T6, T7, T8)", () => {
  let db: ReturnType<typeof openTestDb>;
  let tmpDir: string;
  let projectDirA: string;
  let projectDirB: string;
  let ptyDriver: FakePtyDriver;
  let reapedTags: Array<{ tag: string; scope: TerminalReapScope }>;
  let targetMap: Map<number, ResolvedTerminalTarget>;
  let resolver: TerminalTargetResolver;

  beforeEach(() => {
    db = openTestDb();
    tmpDir = mkdtempSync(join(tmpdir(), "bellwood-terminal-test-"));
    projectDirA = mkdtempSync(join(tmpDir, "proj-a-"));
    projectDirB = mkdtempSync(join(tmpDir, "proj-b-"));
    ptyDriver = new FakePtyDriver();
    reapedTags = [];
    targetMap = new Map<number, ResolvedTerminalTarget>([
      [1, { pmId: 1, target: { kind: "folder", folderId: 101 }, folderName: "harborpay", cwd: projectDirA, archived: false }],
      [2, { pmId: 2, target: { kind: "folder", folderId: 102 }, folderName: "blog", cwd: projectDirB, archived: false }],
      [3, { pmId: 3, target: { kind: "folder", folderId: 103 }, folderName: "paper", cwd: projectDirA, archived: false }],
      [4, { pmId: 4, target: { kind: "folder", folderId: 104 }, folderName: "media", cwd: projectDirA, archived: false }],
      [5, { pmId: 5, target: { kind: "folder", folderId: 105 }, folderName: "extra", cwd: projectDirA, archived: false }],
      [6, { pmId: 6, target: { kind: "folder", folderId: 106 }, folderName: "archived-proj", cwd: projectDirA, archived: true }],
      [7, { pmId: 7, target: { kind: "home" }, folderName: "~", cwd: tmpDir, archived: false }],
    ]);
    resolver = {
      resolve: (pmId, requested) => {
        const entry = targetMap.get(pmId) ?? null;
        if (entry === null) return null;
        if (requested !== undefined) {
          if (requested.kind !== entry.target.kind) return null;
          if (requested.kind === "folder" && entry.target.kind === "folder" && requested.folderId !== entry.target.folderId) return null;
        }
        return entry;
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("opens a fresh interactive Design draft only in the selected active folder", async () => {
    db.run("INSERT INTO pms (id, name, created_at) VALUES (1, 'test', 1)");
    let binary: string | null = null;
    const manager = createTerminalManager({
      db, targets: resolver, ptyDriver, tagNonce: "boot99", designBinary: () => binary,
    });
    const draft = { design: true, folderId: 101, clientId: "draft" } as const;
    await expect(manager.open(6, { ...draft, folderId: 106 })).rejects.toMatchObject({ statusCode: 409 });
    await expect(manager.open(7, { design: true })).rejects.toThrow();
    const shell = await manager.open(1);
    expect(manager.write(shell.terminal.id, "user input")).toBe(true);
    await expect(manager.open(1, draft)).rejects.toThrow();
    expect(ptyDriver.spawned[0]!.writes).toEqual(["user input"]);
    await manager.end(shell.terminal.id);
    expect(manager.designAvailable()).toBe(false);
    await expect(manager.open(1, draft)).rejects.toMatchObject({ code: "unavailable" });
    binary = "./claude.exe";
    expect(manager.designAvailable()).toBe(false);
    await expect(manager.open(1, draft)).rejects.toMatchObject({ code: "unavailable" });
    binary = join(tmpDir, "claude.exe");
    writeFileSync(binary, "fixture", { mode: 0o755 });
    expect(manager.designAvailable()).toBe(true);
    if (process.platform !== "win32") {
      chmodSync(binary, 0o644);
      expect(manager.designAvailable()).toBe(false);
      await expect(manager.open(1, draft)).rejects.toMatchObject({ code: "unavailable" });
      chmodSync(binary, 0o755);
    }
    const { terminal } = await manager.open(1, draft);
    expect(terminal.design).toBe(true);
    expect((await manager.open(1, draft)).terminal.id).toBe(terminal.id);
    await expect(manager.open(1, { ...draft, clientId: "second" })).rejects.toThrow();
    await expect(manager.open(1)).rejects.toThrow();
    expect(manager.write(terminal.id, "unexpected\r")).toBe(false);
    expect(manager.read(terminal.id)).toBeNull();
    expect(ptyDriver.spawned).toHaveLength(2);
    expect(ptyDriver.spawned[1]!.spawnOptions).toMatchObject({
      program: join(tmpDir, "claude.exe"), args: ["--prefill=/design "], cwd: projectDirA,
      env: { CLAUDE_CODE_ARTIFACT_AUTO_OPEN: "0" },
    });
    expect(ptyDriver.spawned[1]!.writes).toEqual([]);
    await manager.shutdown();
  });

  it("evicts failed replay under pressure without dropping the project guard", async () => {
    const owners = terminalOwners("boot99");
    const reapTagged = vi.fn(async (tag: string) => owners.release(tag)).mockRejectedValue(new Error("failed scan"));
    const manager = createTerminalManager({ db, targets: resolver, ptyDriver, tagNonce: "boot99", owners, maxConcurrent: 1, reapTagged });
    for (let i = 0; i <= TERMINAL_MAX_EXITED_RETAINED; i++) {
      const pmId = i + 20;
      targetMap.set(pmId, { ...targetMap.get(1)!, pmId });
      const { terminal } = await manager.open(pmId);
      await expect(manager.end(terminal.id)).rejects.toThrow("failed scan");
    }
    expect((await manager.open(1)).terminal.status).toBe("running");
    expect(manager.recovering(20)).toBe(true);
    await expect(manager.open(20)).rejects.toMatchObject({ statusCode: 409 });
    reapTagged.mockImplementation(async (tag) => owners.release(tag));
    await manager.shutdown();
  });

  it("retains output on a background retry only until the original exit deadline", async () => {
    vi.useFakeTimers();
    const reapTagged = vi.fn(async () => {}).mockRejectedValueOnce(new Error("scan failed"));
    const manager = createTerminalManager({ db, targets: resolver, ptyDriver, tagNonce: "boot99", reapTagged, exitRetainMs: 100 });
    const { terminal } = await manager.open(1);
    ptyDriver.spawned[0]!.emitData("last output");
    ptyDriver.spawned[0]!.emitExit(0, null);
    await vi.advanceTimersByTimeAsync(30);
    expect(manager.get(terminal.id)?.cleanupFailed).toBe(true);
    await manager.retryCleanup(terminal.id);
    expect(manager.read(terminal.id)).toBe("last output");
    await vi.advanceTimersByTimeAsync(69);
    expect(manager.read(terminal.id)).toBe("last output");
    await vi.advanceTimersByTimeAsync(1);
    expect(manager.get(terminal.id)).toBeNull();
    await manager.shutdown();
  });

  it("reports exit before reaping finishes and retries a failed cleanup on the same terminal", async () => {
    vi.useFakeTimers();
    db.run("INSERT INTO pms (id, name, created_at) VALUES (1, 'test', 1)");
    let fail!: (error: Error) => void;
    const cleanup = new Promise<void>((_, reject) => { fail = reject; });
    const reapTagged = vi.fn(async () => {}).mockReturnValueOnce(cleanup);
    const manager = createTerminalManager({
      db, targets: resolver, ptyDriver, tagNonce: "boot99", reapTagged,
      designBinary: () => process.execPath, exitRetainMs: 10, maxConcurrent: 1,
    });
    const { terminal } = await manager.open(1);
    const socket = new FakeTerminalSocket();
    manager.attach(terminal.id, socket);
    const ending = manager.end(terminal.id);
    expect(socket.parsedFrames().at(-1)).toMatchObject({ type: "exited", terminalId: terminal.id });
    await expect(manager.open(1)).rejects.toMatchObject({ statusCode: 409 });
    fail(new Error("reap failed"));
    await expect(ending).rejects.toThrow("reap failed");
    await vi.advanceTimersByTimeAsync(20);
    const draft = { design: true, folderId: 101, clientId: "after-end" } as const;
    await expect(manager.open(1, draft)).rejects.toMatchObject({ statusCode: 409 });
    await expect(manager.open(1)).rejects.toMatchObject({ statusCode: 409 });
    expect(manager.list(1)).toMatchObject([{ id: terminal.id, status: "exited", cleanupPending: true }]);
    const other = await manager.open(2);
    expect(other.terminal.status).toBe("running");
    expect(await manager.end(terminal.id)).toBe(true);
    expect(reapTagged).toHaveBeenCalledTimes(2);
    expect(manager.get(terminal.id)).toBeNull();
    await manager.end(other.terminal.id);
    expect((await manager.open(1, draft)).terminal.design).toBe(true);
    await manager.shutdown();
  });

  it("reuses one live terminal per PM across hide/reattach and replays bounded UTF-8 scrollback (T2, T6)", async () => {
    const ledger = createProcessLedger({
      file: join(tmpDir, "children.json"),
      startTimeOf: async () => "Mon Nov 30 15:00:00 2026",
      kill: async () => {},
    });
    const manager = createTerminalManager({
      db,
      targets: resolver,
      ptyDriver,
      tagNonce: "boot99",
      processLedger: ledger,
      reapTagged: async (tag, scope) => {
        reapedTags.push({ tag, scope });
      },
    });

    const first = await manager.open(1, { cols: 100, rows: 30 });
    expect(first.reused).toBe(false);
    expect(first.terminal.status).toBe("running");
    expect(ptyDriver.spawned).toHaveLength(1);

    const sock1 = new FakeTerminalSocket();
    expect(manager.attach(first.terminal.id, sock1)).toBe(true);
    sock1.receive(JSON.stringify({ type: "input", data: "cd subdir\r" }));
    expect(ptyDriver.spawned[0]!.writes).toContain("cd subdir\r");
    ptyDriver.spawned[0]!.emitData("subdir-ready\r\n");

    // Hide disconnects socket without killing the PTY.
    sock1.close(1000, "hidden");
    expect(ptyDriver.spawned[0]!.exited).toBe(false);

    // Reopen reuses the same session and replays buffered output.
    const second = await manager.open(1);
    expect(second.reused).toBe(true);
    expect(second.terminal.id).toBe(first.terminal.id);

    const sock2 = new FakeTerminalSocket();
    expect(manager.attach(second.terminal.id, sock2)).toBe(true);
    const ready = sock2.parsedFrames()[0];
    expect(ready).toMatchObject({ type: "ready", replay: expect.stringContaining("subdir-ready") });

    await manager.shutdown();
  });

  it("enforces daemon-wide concurrency cap, scrollback ring cap, and backpressure pause/resume (T7)", async () => {
    const manager = createTerminalManager({
      db,
      targets: resolver,
      ptyDriver,
      tagNonce: "boot99",
      maxConcurrent: TERMINAL_MAX_CONCURRENT,
      scrollbackMaxBytes: 1024,
      backpressureMaxBytes: 512,
    });

    for (let pmId = 1; pmId <= TERMINAL_MAX_CONCURRENT; pmId++) {
      await manager.open(pmId);
    }
    await expect(manager.open(5)).rejects.toMatchObject({
      name: "TerminalManagerError",
      code: "busy",
      statusCode: 429,
    } satisfies Partial<TerminalManagerError>);

    const firstId = manager.list(1)[0]!.id;
    const sock = new FakeTerminalSocket();
    manager.attach(firstId, sock);
    sock.bufferedAmount = 1024;
    ptyDriver.spawned[0]!.emitData("x".repeat(2048));
    expect(ptyDriver.spawned[0]!.paused).toBe(true);

    // Replay stays capped to scrollbackMaxBytes (never unbounded).
    const replaySock = new FakeTerminalSocket();
    manager.attach(firstId, replaySock);
    const ready = replaySock.parsedFrames()[0];
    expect(ready?.type).toBe("ready");
    if (ready?.type === "ready") {
      expect(Buffer.byteLength(ready.replay, "utf8")).toBeLessThanOrEqual(TERMINAL_SCROLLBACK_MAX_BYTES);
      expect(Buffer.byteLength(ready.replay, "utf8")).toBeLessThanOrEqual(1024);
    }

    await manager.shutdown();
  });

  it("terminates terminals on PM archive, folder detach, idle TTL, and daemon shutdown (T4, T5)", async () => {
    vi.useFakeTimers();
    const manager = createTerminalManager({
      db,
      targets: resolver,
      ptyDriver,
      tagNonce: "boot99",
      idleTtlMs: TERMINAL_IDLE_TTL_MS,
      reapTagged: async (tag, scope) => {
        reapedTags.push({ tag, scope });
      },
    });

    await expect(manager.open(6)).rejects.toMatchObject({ code: "conflict", statusCode: 409 });

    const openedA = await manager.open(1);
    const sockA = new FakeTerminalSocket();
    manager.attach(openedA.terminal.id, sockA);
    await manager.onPmArchived(1);
    expect(ptyDriver.spawned[0]!.kills.length).toBeGreaterThan(0);
    expect(sockA.parsedFrames().some((f) => f.type === "exited" && f.reason === "pm_archived")).toBe(true);

    const openedB = await manager.open(2);
    await manager.onFolderDetached(2, 102);
    expect(ptyDriver.spawned[1]!.kills.length).toBeGreaterThan(0);
    expect(manager.get(openedB.terminal.id)?.closeReason).toBe("folder_detached");

    const openedC = await manager.open(3);
    await vi.advanceTimersByTimeAsync(TERMINAL_IDLE_TTL_MS + 10);
    expect(ptyDriver.spawned[2]!.kills.length).toBeGreaterThan(0);
    expect(manager.get(openedC.terminal.id)?.closeReason).toBe("idle_timeout");

    const openedD = await manager.open(4);
    await manager.shutdown();
    expect(ptyDriver.spawned[3]!.kills.length).toBeGreaterThan(0);
    expect(reapedTags.length).toBeGreaterThan(0);
    expect(manager.activeTagIds().size).toBe(0);
    expect(openedD.terminal.id).toBeTruthy();
    await expect(manager.open(4)).rejects.toMatchObject({ code: "shutting_down", statusCode: 503 });
  });

  it("tags home-scoped terminals with :home: and reaps them via exclusive_tag", async () => {
    const manager = createTerminalManager({
      db,
      targets: resolver,
      ptyDriver,
      tagNonce: "boot99",
      reapTagged: async (tag, scope) => {
        reapedTags.push({ tag, scope });
      },
    });
    const opened = await manager.open(7);
    expect(opened.terminal.folderId).toBeNull();
    expect(opened.terminal.folderName).toBe("~");
    expect(opened.terminal.cwd).toBe(tmpDir);
    expect(ptyDriver.spawned[0]!.spawnOptions.env[ENV_SESSION_OWNER_TAG]).toMatch(/^term[1-9]\d*:home:boot99$/);
    await manager.end(opened.terminal.id);
    expect(reapedTags).toEqual([{ tag: expect.stringMatching(/^term[1-9]\d*:home:boot99$/), scope: { kind: "exclusive_tag" } }]);
    await manager.shutdown();
  });

  it("ignores stopping sessions when computing liveTarget in open", async () => {
    let holdExit = true;
    const heldDriver: PtyDriver = {
      spawn(options: PtySpawnOptions): PtyProcess {
        const proc = new FakePtyProcess(42000 + ptyDriver.spawned.length, options);
        const origKill = proc.kill.bind(proc);
        proc.kill = (signal?: NodeJS.Signals) => {
          proc.kills.push(signal);
          if (!holdExit) origKill(signal);
        };
        ptyDriver.spawned.push(proc);
        return proc;
      },
    };
    let folderAttached = false;
    const resolveCalls: Array<{ requested: unknown; allowExistingHome: boolean | undefined }> = [];
    const dynamicResolver: TerminalTargetResolver = {
      resolve(pmId, requested, opts) {
        resolveCalls.push({ requested, allowExistingHome: opts?.allowExistingHome });
        if (pmId !== 7) return null;
        if (requested?.kind === "home") {
          if (folderAttached && !opts?.allowExistingHome) {
            throw new TerminalManagerError("conflict", 409, "Project folder is attached");
          }
          return { pmId: 7, target: { kind: "home" }, folderName: "~", cwd: tmpDir, archived: false };
        }
        if (folderAttached) {
          return { pmId: 7, target: { kind: "folder", folderId: 201 }, folderName: "proj-a", cwd: projectDirA, archived: false };
        }
        return { pmId: 7, target: { kind: "home" }, folderName: "~", cwd: tmpDir, archived: false };
      },
    };
    const manager = createTerminalManager({
      db,
      targets: dynamicResolver,
      ptyDriver: heldDriver,
      tagNonce: "boot99",
      killGraceMs: 60_000,
    });

    const opened = await manager.open(7);
    folderAttached = true;
    const ending = manager.end(opened.terminal.id);
    resolveCalls.length = 0;

    await expect(manager.open(7, { folderId: null })).rejects.toMatchObject({
      code: "conflict",
      statusCode: 409,
      message: "Project folder is attached",
    });
    expect(resolveCalls.at(-1)).toEqual({ requested: { kind: "home" }, allowExistingHome: false });

    await expect(manager.open(7)).rejects.toMatchObject({
      code: "conflict",
      statusCode: 409,
      message: "End the current terminal first",
    });
    expect(resolveCalls.at(-1)).toEqual({ requested: undefined, allowExistingHome: false });

    holdExit = false;
    ptyDriver.spawned[0]!.emitExit(null, "SIGHUP");
    await ending;
    await manager.shutdown();
  });

  it("supports read, write, waitForActivity, onChange, and refreshes idle TTL on unattached write/reuse without extending on output", async () => {
    vi.useFakeTimers();
    const changedPmIds: number[] = [];
    const manager = createTerminalManager({
      db,
      targets: resolver,
      ptyDriver,
      tagNonce: "boot-hub",
      idleTtlMs: 1_000,
    });
    const offChange = manager.onChange((pmId) => changedPmIds.push(pmId));

    const opened = await manager.open(1);
    expect(opened.reused).toBe(false);
    expect(changedPmIds).toEqual([1]);

    const proc = ptyDriver.spawned[0]!;
    proc.emitData("prompt$ ");
    expect(manager.read(opened.terminal.id)).toBe("prompt$ ");
    expect(changedPmIds).toEqual([1]);

    vi.advanceTimersByTime(600);
    proc.emitData("tick\r\n");
    expect(manager.get(opened.terminal.id)?.status, "output alone must not extend idle TTL").toBe("running");

    expect(manager.write(opened.terminal.id, "aws login\r")).toBe(true);
    expect(proc.writes).toEqual(["aws login\r"]);
    vi.advanceTimersByTime(700);
    expect(manager.get(opened.terminal.id)?.status, "unattached write refreshes idle TTL").toBe("running");

    const reused = await manager.open(1);
    expect(reused.reused).toBe(true);
    expect(changedPmIds).toEqual([1]);
    vi.advanceTimersByTime(700);
    proc.emitData("noisy output\r\n");
    expect(manager.get(opened.terminal.id)?.status, "unattached open reuse refreshes idle TTL").toBe("running");

    const waitingData = manager.waitForActivity(opened.terminal.id, 500, { wakeOnData: true, settleMs: 50 });
    proc.emitData("Visit https://auth.example/code");
    vi.advanceTimersByTime(50);
    await waitingData;
    expect(manager.read(opened.terminal.id)).toContain("Visit https://auth.example/code");

    const abort = new AbortController();
    const waitingAbort = manager.waitForActivity(opened.terminal.id, 5_000, { signal: abort.signal });
    abort.abort();
    await waitingAbort;
    expect(manager.get(opened.terminal.id)?.status, "abort leaves terminal running").toBe("running");

    vi.advanceTimersByTime(1_000);
    await Promise.resolve();
    expect(manager.get(opened.terminal.id)?.status).toBe("exited");
    expect(changedPmIds).toEqual([1, 1]);

    offChange();
    await manager.shutdown();
  });

  it("unsubscribes waitForActivity listeners on timeout, data, and abort without retaining closures on a long-lived session", async () => {
    v8.setFlagsFromString("--expose_gc");
    const gc = vm.runInNewContext("gc") as () => void;

    const manager = createTerminalManager({
      db,
      targets: resolver,
      ptyDriver,
      tagNonce: "boot-leak-check",
    });
    const opened = await manager.open(1);
    const id = opened.terminal.id;
    const proc = ptyDriver.spawned[0]!;
    const sharedAbort = new AbortController();

    const runCompletedWaits = async (): Promise<Array<WeakRef<AbortSignal>>> => {
      const refs: Array<WeakRef<AbortSignal>> = [];
      for (let i = 0; i < 10; i++) {
        const cTimeout = new AbortController();
        refs.push(new WeakRef(cTimeout.signal));
        await manager.waitForActivity(id, 5, { signal: cTimeout.signal });

        const cImmediate = new AbortController();
        refs.push(new WeakRef(cImmediate.signal));
        const pImmediate = manager.waitForActivity(id, 5_000, { signal: cImmediate.signal, wakeOnData: true, settleMs: 0 });
        proc.emitData("a");
        await pImmediate;

        const cSettled = new AbortController();
        refs.push(new WeakRef(cSettled.signal));
        const pSettled = manager.waitForActivity(id, 5_000, { signal: cSettled.signal, wakeOnData: true, settleMs: 3 });
        proc.emitData("b");
        await pSettled;

        const cAbort = new AbortController();
        refs.push(new WeakRef(cAbort.signal));
        const pAbort = manager.waitForActivity(id, 5_000, { signal: cAbort.signal, wakeOnData: true, settleMs: 1_000 });
        cAbort.abort();
        await pAbort;

        await manager.waitForActivity(id, 2, { signal: sharedAbort.signal, wakeOnData: true, settleMs: 500 });
      }
      return refs;
    };

    const refs = await runCompletedWaits();
    expect(getEventListeners(sharedAbort.signal, "abort")).toHaveLength(0);

    await new Promise<void>((resolve) => setImmediate(resolve));
    gc();
    gc();
    expect(refs.filter((ref) => ref.deref() !== undefined)).toHaveLength(0);

    const waitingExit = manager.waitForActivity(id, 60_000, { signal: sharedAbort.signal });
    proc.emitExit(0, null);
    await waitingExit;
    expect(getEventListeners(sharedAbort.signal, "abort")).toHaveLength(0);

    await manager.shutdown();
  });
});
