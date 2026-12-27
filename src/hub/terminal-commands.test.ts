import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createConnection, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  API_PATHS,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  FEISHU_GUEST_BLOCKED_HUB_COMMANDS,
  FEISHU_GUEST_TIERS,
  HUB_EXIT,
  type FeishuMessageOrigin,
  type FeishuOpenId,
  type HubCommand,
  type PmId,
  type SessionId,
  type SessionTokens,
  type WsServerMessage,
} from "../shared/index.ts";
import { resolveHubPaths } from "../shared/paths.ts";
import { startAgentApi, type RunningAgentApi } from "../daemon/agent-api/server.ts";
import { createSessionTokens } from "../daemon/agent-api/tokens.ts";
import { createLedger, type SqliteLedger } from "../daemon/ledger/index.ts";
import type { PtyDriver, PtyExitEvent, PtyProcess, PtySpawnOptions } from "../daemon/platform/pty.ts";
import { createRouterSandboxGuard, type RouterSandboxGuard } from "../daemon/router/sandbox.ts";
import type { Db } from "../daemon/store/index.ts";
import { openTestDb } from "../daemon/store/test-helpers.ts";
import { createTerminalManager, TerminalManagerError, type TerminalManager } from "../daemon/terminal/manager.ts";
import { startUiServer } from "../daemon/ui-server/server.ts";
import { loginCookie } from "../daemon/ui-server/test-login.ts";
import { runHub, type HubIo } from "./cli.ts";

class FakePtyProcess implements PtyProcess {
  readonly pid: number;
  readonly spawnOptions: PtySpawnOptions;
  readonly writes: string[] = [];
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

  resize(): void {}
  pause(): void {}
  resume(): void {}

  kill(signal?: NodeJS.Signals): void {
    if (!this.exited) this.emitExit(0, signal ?? "SIGHUP");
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
    for (const fn of this.dataListeners) fn(chunk);
  }

  emitExit(exitCode: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    for (const fn of this.exitListeners) fn({ exitCode, signal });
  }
}

class FakePtyDriver implements PtyDriver {
  private nextPid = 51000;
  readonly spawned: FakePtyProcess[] = [];
  onSpawn?: (proc: FakePtyProcess) => void;

  spawn(options: PtySpawnOptions): PtyProcess {
    const proc = new FakePtyProcess(this.nextPid++, options);
    this.spawned.push(proc);
    this.onSpawn?.(proc);
    return proc;
  }
}

const TERMINAL_COMMANDS: readonly HubCommand[] = [
  "terminal.run",
  "terminal.read",
  "terminal.send",
  "terminal.end",
];

describe("hub terminal commands, boundaries, async lifecycle, and WebSocket invalidation", () => {
  let root: string;
  let projADir: string;
  let extraADir: string;
  let projBDir: string;
  let homeDir: string;
  let db: Db;
  let ledger: SqliteLedger;
  let tokens: SessionTokens;
  let sandboxGuard: RouterSandboxGuard;
  let ptyDriver: FakePtyDriver;
  let terminalsRef: TerminalManager | undefined;
  let api: RunningAgentApi;
  let pmAId: PmId;
  let pmASessionId: SessionId;
  let pmAConversationId: number;
  let pmBId: PmId;
  let folderlessPmId: PmId;
  let folderlessSessionId: SessionId;

  let reapError: Error | null;

  function buildManager(): TerminalManager {
    return createTerminalManager({
      designBinary: () => join(root, "controlled.exe"),
      db,
      ptyDriver,
      tagNonce: "test-nonce",
      reapTagged: async () => {
        if (reapError) throw reapError;
      },
      targets: {
        resolve(pmId, requested, opts) {
          const pm = db.get<{ id: number; archived: number | null }>(
            "SELECT p.id, a.archived_at AS archived FROM pms p LEFT JOIN pm_archives a ON a.pm_id = p.id WHERE p.id = ?",
            pmId,
          );
          if (!pm) return null;
          const archived = pm.archived !== null;
          if (requested?.kind === "folder") {
            const row = db.get<{ folderId: number; cwd: string; removed: number | null }>(
              `SELECT f.id AS folderId, f.path AS cwd, f.removed_at AS removed
               FROM project_folders f JOIN projects p ON p.id = f.project_id
               WHERE p.pm_id = ? AND f.id = ? LIMIT 1`,
              pmId,
              requested.folderId,
            );
            if (!row) return null;
            if (row.removed !== null) throw new TerminalManagerError("conflict", 409, "Project folder was detached");
            return { pmId, target: { kind: "folder", folderId: row.folderId }, folderName: "folder", cwd: row.cwd, archived };
          }
          const activeMain = db.get<{ folderId: number; cwd: string }>(
            `SELECT f.id AS folderId, f.path AS cwd
             FROM project_folders f JOIN projects p ON p.id = f.project_id
             WHERE p.pm_id = ? AND p.status = 'active' AND f.removed_at IS NULL
             ORDER BY f.is_main DESC, f.id LIMIT 1`,
            pmId,
          );
          if (requested?.kind === "home") {
            if (activeMain && !opts?.allowExistingHome) throw new TerminalManagerError("conflict", 409, "Project folder is attached");
            return { pmId, target: { kind: "home" }, folderName: "~", cwd: homeDir, archived };
          }
          if (activeMain) {
            return { pmId, target: { kind: "folder", folderId: activeMain.folderId }, folderName: "main", cwd: activeMain.cwd, archived };
          }
          return { pmId, target: { kind: "home" }, folderName: "~", cwd: homeDir, archived };
        },
      },
    });
  }

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(existsSync("/tmp") ? "/tmp" : tmpdir(), "bw-hub-terminal-")));
    homeDir = join(root, "home");
    projADir = join(root, "proj-a");
    extraADir = join(root, "extra-a");
    projBDir = join(root, "proj-b");
    const dataHome = join(root, "data");
    for (const dir of [homeDir, projADir, extraADir, projBDir, dataHome]) mkdirSync(dir, { recursive: true });

    db = openTestDb();
    ledger = createLedger(db, {
      dataHome,
      pmHomeRoot: join(dataHome, "pms"),
      personasDir: join(dataHome, "personas"),
      launchDir: join(dataHome, "state", "launch"),
      userHome: homeDir,
      osSandboxed: () => true,
      readonlyKernelSandboxed: () => true,
    });
    tokens = createSessionTokens();
    sandboxGuard = createRouterSandboxGuard();
    ptyDriver = new FakePtyDriver();
    reapError = null;
    terminalsRef = buildManager();

    const sock = process.platform === "win32" ? resolveHubPaths({}, dataHome).hubSock : join(dataHome, "run", "hub.sock");
    api = await startAgentApi({
      ledger,
      tokens,
      sandboxGuard,
      terminals: () => terminalsRef,
      runDir: join(dataHome, "run"),
      hubSock: sock,
      probeWorkspace: async () => ({ kind: "ok", isRepoWithCommit: false, hasUncommittedChanges: false }),
    });

    const a = ledger.createPm({ name: "PM-A", persona: "", folder: projADir, vendor: "claude" });
    const b = ledger.createPm({ name: "PM-B", persona: "", folder: projBDir, vendor: "claude" });
    const c = ledger.createPm({ name: "PM-Home", persona: "", vendor: "claude" });
    pmAId = a.pm.id;
    pmAConversationId = a.conversation.id;
    pmBId = b.pm.id;
    folderlessPmId = c.pm.id;
    pmASessionId = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE pm_id = ? ORDER BY id DESC LIMIT 1", pmAId)!.id;
    folderlessSessionId = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE pm_id = ? ORDER BY id DESC LIMIT 1", folderlessPmId)!.id;

    await callHub(pmASessionId, ["project", "attach", extraADir]);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await terminalsRef?.shutdown();
    await api?.close();
    ledger?.close();
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function callHub(sessionId: SessionId, argv: string[], stdinText?: string) {
    let stdout = "";
    let stderr = "";
    const io: HubIo = {
      argv,
      env: {
        [ENV_HUB_TOKEN]: tokens.issue(sessionId),
        [ENV_HUB_SOCK]: api.socketPath,
        HOME: homeDir,
      },
      cwd: projADir,
      stdin: () => Readable.from(stdinText === undefined ? [] : [Buffer.from(stdinText, "utf8")]),
      stdout: { write: (chunk: string) => void (stdout += chunk) },
      stderr: { write: (chunk: string) => void (stderr += chunk) },
    };
    const code = await runHub(io);
    return { code, stdout, stderr };
  }

  it("keeps a user’s Design terminal out of PM commands", async () => {
    const folderId = db.get<{ id: number }>("SELECT id FROM project_folders WHERE path = ?", projADir)!.id;
    const { terminal } = await terminalsRef!.open(pmAId, { design: true, folderId, clientId: "draft" });
    ptyDriver.spawned[0]!.emitData("private draft");
    for (const args of [["run", "--text", "pwd"], ["send", "--text", "hello"], ["read"], ["end"]]) {
      const result = await callHub(pmASessionId, ["terminal", ...args]);
      expect(result.code, result.stderr).toBe(HUB_EXIT.rejected);
      expect(result.stderr).toContain("画板终端");
      expect(result.stdout).not.toContain("private draft");
    }
    expect(ptyDriver.spawned[0]!.writes).toEqual([]);
    expect(terminalsRef!.get(terminal.id)?.status).toBe("running");
  });

  it("runs, reuses with explicit header, sends text and keys, reads ANSI-cleaned output, supports --folder and folderless ~, and ends idempotently", async () => {
    ptyDriver.onSpawn = (proc) => {
      proc.write = (data: string) => {
        proc.writes.push(data);
        if (data.includes("aws login")) {
          proc.emitData("progress 10%\r\x1b[32mOpen https://sso.example/authorize?code=ABCD\x1b[0m\r\nEnter code: ");
        } else if (data === "123456\r") {
          proc.emitData("\x1b[1mLogin succeeded\x1b[0m\r\n$ ");
        } else if (data === "\x03") {
          proc.emitData("^C\r\n$ ");
        }
      };
    };

    const first = await callHub(pmASessionId, ["terminal", "run", "--wait", "0s", "--stdin"], "aws login\n");
    expect(first.code, first.stderr).toBe(HUB_EXIT.ok);
    expect(ptyDriver.spawned).toHaveLength(1);
    expect(ptyDriver.spawned[0]!.spawnOptions.cwd).toBe(projADir);
    expect(ptyDriver.spawned[0]!.writes).toEqual(["aws login\r"]);
    expect(first.stdout).toContain("Open https://sso.example/authorize?code=ABCD");
    expect(first.stdout).not.toContain("\x1b[");
    expect(first.stdout).not.toContain("progress 10%");
    expect(first.stdout).not.toContain("已复用运行中终端");

    const second = await callHub(pmASessionId, ["terminal", "run", "--wait", "0s", "--text", "echo again"]);
    expect(second.code, second.stderr).toBe(HUB_EXIT.ok);
    expect(ptyDriver.spawned).toHaveLength(1);
    expect(second.stdout).toContain("已复用运行中终端，如需干净重开先 hub terminal end");

    const switchWhileRunning = await callHub(pmASessionId, ["terminal", "run", "--folder", extraADir, "--wait", "0s", "--text", "pwd"]);
    expect(switchWhileRunning.code).toBe(HUB_EXIT.rejected);
    expect(switchWhileRunning.stderr).toContain("hub terminal end");

    const sent = await callHub(pmASessionId, ["terminal", "send", "--wait", "0s", "--stdin"], "123456\n");
    expect(sent.code, sent.stderr).toBe(HUB_EXIT.ok);
    expect(sent.stdout).toContain("Login succeeded");

    const ctrlC = await callHub(pmASessionId, ["terminal", "send", "--wait", "0s", "--key", "ctrl-c"]);
    expect(ctrlC.code, ctrlC.stderr).toBe(HUB_EXIT.ok);
    expect(ctrlC.stdout).toContain("^C");

    const readRes = await callHub(pmASessionId, ["terminal", "read", "--lines", "2"]);
    expect(readRes.code, readRes.stderr).toBe(HUB_EXIT.ok);
    expect(readRes.stdout).toContain("^C");

    const end1 = await callHub(pmASessionId, ["terminal", "end"]);
    expect(end1.code, end1.stderr).toBe(HUB_EXIT.ok);
    expect(end1.stdout).toContain("已关闭独立终端并回收子进程");
    const end2 = await callHub(pmASessionId, ["terminal", "end"]);
    expect(end2.code, end2.stderr).toBe(HUB_EXIT.ok);
    expect(end2.stdout).toContain("当前没有运行中的独立终端");

    await callHub(pmASessionId, ["terminal", "run", "--wait", "0s", "--text", "sleep 10"]);
    reapError = new Error("Terminal cleanup left processes: 99999");
    const endIncomplete = await callHub(pmASessionId, ["terminal", "end"]);
    expect(endIncomplete.code).toBe(HUB_EXIT.rejected);
    expect(endIncomplete.stderr).toContain("子进程清理尚未确认完成");
    reapError = null;
    const endRetry = await callHub(pmASessionId, ["terminal", "end"]);
    expect(endRetry.code, endRetry.stderr).toBe(HUB_EXIT.ok);
    expect(endRetry.stdout).toContain("已清理已退出的独立终端及残留子进程");
    expect(endRetry.stdout).not.toContain("当前没有运行中的独立终端");
    const endAfterRetry = await callHub(pmASessionId, ["terminal", "end"]);
    expect(endAfterRetry.code, endAfterRetry.stderr).toBe(HUB_EXIT.ok);
    expect(endAfterRetry.stdout).toContain("当前没有运行中的独立终端");

    const inExtra = await callHub(pmASessionId, ["terminal", "run", "--folder", extraADir, "--wait", "0s", "--text", "pwd"]);
    expect(inExtra.code, inExtra.stderr).toBe(HUB_EXIT.ok);
    expect(ptyDriver.spawned.at(-1)!.spawnOptions.cwd).toBe(extraADir);
    await callHub(pmASessionId, ["terminal", "end"]);

    const spawnedBeforeBadFolder = ptyDriver.spawned.length;
    const badFolder = await callHub(pmASessionId, ["terminal", "run", "--folder", projBDir, "--wait", "0s", "--text", "pwd"]);
    expect(badFolder.code).toBe(HUB_EXIT.rejected);
    expect(ptyDriver.spawned).toHaveLength(spawnedBeforeBadFolder);

    const inHome = await callHub(folderlessSessionId, ["terminal", "run", "--wait", "0s", "--text", "whoami"]);
    expect(inHome.code, inHome.stderr).toBe(HUB_EXIT.ok);
    expect(ptyDriver.spawned.at(-1)!.spawnOptions.cwd).toBe(homeDir);

    const recorded = db.all<{ command: string; ok: number }>(
      "SELECT command, ok FROM hub_calls WHERE session_id = ? AND command LIKE 'terminal.%' ORDER BY id",
      pmASessionId,
    );
    expect(recorded.filter((r) => r.ok === 1).length).toBeGreaterThanOrEqual(6);
    expect(recorded.some((r) => r.command === "terminal.run" && r.ok === 0)).toBe(true);
  });

  it("blocks Worker, read-only Worker, side chat, Router assistant, archived PM, and all Feishu guest tiers across all 4 commands", async () => {
    const w1 = ledger.hubCall(pmASessionId, "worker.start", { title: "w-task", task: "do x", noWorktree: true });
    const workerSessionId = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ? LIMIT 1", w1.data.worker.id)!.id;
    const wRo = ledger.hubCall(pmASessionId, "worker.start", { title: "w-ro", task: "read x", readonly: true, noWorktree: true });
    const roSessionId = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ? LIMIT 1", wRo.data.worker.id)!.id;

    const side = ledger.startSideChat({ pmId: pmAId, clientId: "sc-1", initialText: "question" });
    const sideSessionId = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE worker_id = ? LIMIT 1", side.workerId)!.id;

    const assistant = ledger.createRouterAssistantSession({ vendor: "claude", model: null, effort: null, cwd: homeDir });

    const cases: Array<[string, SessionId]> = [
      ["worker", workerSessionId],
      ["worker_readonly", roSessionId],
      ["side_chat", sideSessionId],
      ["assistant", assistant.id],
    ];

    for (const [label, sid] of cases) {
      for (const argv of [
        ["terminal", "run", "--wait", "0s", "--text", "id"],
        ["terminal", "read"],
        ["terminal", "send", "--wait", "0s", "--text", "y"],
        ["terminal", "end"],
      ]) {
        const res = await callHub(sid, argv);
        expect(res.code, `${label} ${argv.join(" ")}`).toBe(HUB_EXIT.rejected);
      }
    }
    expect(ptyDriver.spawned).toHaveLength(0);

    for (const tier of FEISHU_GUEST_TIERS) {
      for (const cmd of TERMINAL_COMMANDS) {
        expect(FEISHU_GUEST_BLOCKED_HUB_COMMANDS[tier], `${tier} must block ${cmd}`).toContain(cmd);
      }
      const origin: FeishuMessageOrigin = {
        kind: "feishu",
        openId: "ou_guest1" as FeishuOpenId,
        name: "GuestX",
        role: "guest",
        mode: "shared",
        guestTier: tier,
        context: [],
      };
      const posted = ledger.postUserMessage({
        conversationId: pmAConversationId,
        clientId: `fg-${tier}`,
        text: "run terminal",
      });
      db.run(
        "UPDATE messages SET status = 'processing', session_id = ?, meta = ? WHERE id = ?",
        pmASessionId,
        JSON.stringify({ origin }),
        posted.messageId,
      );
      for (const argv of [
        ["terminal", "run", "--wait", "0s", "--text", "id"],
        ["terminal", "read"],
        ["terminal", "send", "--wait", "0s", "--text", "y"],
        ["terminal", "end"],
      ]) {
        const res = await callHub(pmASessionId, argv);
        expect(res.code, `guest ${tier} ${argv.join(" ")}`).toBe(HUB_EXIT.rejected);
        expect(res.stderr).toContain("访客");
      }
      db.run("UPDATE messages SET status = 'replied' WHERE id = ?", posted.messageId);
    }
    expect(ptyDriver.spawned).toHaveLength(0);

    const pmBSessionId = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE pm_id = ? ORDER BY id DESC LIMIT 1", pmBId)!.id;
    ledger.archivePm(pmBId);
    const archivedRes = await callHub(pmBSessionId, ["terminal", "run", "--wait", "0s", "--text", "id"]);
    expect(archivedRes.code).toBe(HUB_EXIT.rejected);
    expect(ptyDriver.spawned).toHaveLength(0);
  });

  it("handles lazy terminals availability, token revocation, and API shutdown during async wait", async () => {
    const saved = terminalsRef;
    terminalsRef = undefined;
    const beforeReady = await callHub(pmASessionId, ["terminal", "run", "--wait", "0s", "--text", "id"]);
    expect(beforeReady.code).toBe(HUB_EXIT.rejected);
    terminalsRef = saved;

    const pmBSessionId = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE pm_id = ? ORDER BY id DESC LIMIT 1", pmBId)!.id;
    ptyDriver.onSpawn = (proc) => {
      proc.write = (data: string) => {
        proc.writes.push(data);
        queueMicrotask(() => {
          tokens.revoke(pmBSessionId);
          proc.emitExit(0, null);
        });
      };
    };
    const revoked = await callHub(pmBSessionId, ["terminal", "run", "--wait", "5s", "--text", "sleep 1"]);
    expect(revoked.code).toBe(HUB_EXIT.rejected);
    expect(revoked.stderr).toContain("令牌");
    await callHub(pmASessionId, ["terminal", "end"]);
    ptyDriver.onSpawn = (proc) => {
      proc.write = (data: string) => {
        proc.writes.push(data);
        queueMicrotask(() => void api.close());
      };
    };
    const closingRes = await callHub(pmASessionId, ["terminal", "run", "--wait", "5s", "--text", "sleep 5"]);
    expect(closingRes.code).not.toBe(HUB_EXIT.ok);
    expect(terminalsRef?.list(pmAId).some((t) => t.status === "running")).toBe(true);
  });

  it("rejects invalid CLI flag combinations and out-of-range --wait or --lines values with usage exit code", async () => {
    for (const argv of [
      ["terminal", "run", "--wait", "99s", "--text", "id"],
      ["terminal", "read", "--lines", "0"],
      ["terminal", "read", "--lines", "999"],
      ["terminal", "send", "--key", "enter", "--text", "hi"],
      ["terminal", "send", "--key", "ctrl-z"],
      ["terminal", "send"],
    ]) {
      const res = await callHub(pmASessionId, argv);
      expect(res.code, argv.join(" ")).toBe(HUB_EXIT.usage);
    }
  });

  it("broadcasts terminal.changed over local and peer WebSockets and invalidates DeviceHub project terminal cache", async () => {
    const uiToken = "terminal-ws-ui-token-0123456789";
    const peerId = "11111111-2222-4333-8444-555555555555";
    const runningUi = await startUiServer({
      ledger,
      terminals: terminalsRef,
      token: uiToken,
      port: 0,
      staticDir: ".missing",
      uploadsDir: ".missing",
      sentFilesDir: ".missing",
      peers: { close: () => {}, resolve: () => { throw new Error("unused"); }, list: () => [] } as never,
      mesh: {
        trust: {
          get: (id: string) =>
            id === peerId
              ? { id: peerId, name: "PeerBox", platform: "linux", certPem: "", fingerprint: "a".repeat(64) as never, approvedBy: peerId, since: 1 }
              : undefined,
          list: () => [],
          onChange: () => () => {},
        },
        onChange: () => () => {},
        isOnline: () => true,
        request: async () => new Response(),
      } as never,
    });
    const uiApp = runningUi.app;

    const bridge = createNetServer((serverSide) => {
      runningUi.acceptMeshConnection({ socket: serverSide, peer: { id: peerId, name: "PeerBox", platform: "linux" } } as never);
    });
    await new Promise<void>((r) => bridge.listen(0, "127.0.0.1", r));
    const bridgePort = (bridge.address() as { port: number }).port;

    try {
      const cookie = await loginCookie(uiApp, { token: uiToken, port: runningUi.port });

      const wsLocal = await uiApp.injectWS(API_PATHS.ws, {
        headers: { host: `127.0.0.1:${runningUi.port}`, origin: `http://127.0.0.1:${runningUi.port}`, cookie },
      });
      const gotLocal = new Promise<WsServerMessage>((resolve) => {
        wsLocal.on("message", (buf: Buffer) => {
          const parsed = JSON.parse(buf.toString("utf8")) as WsServerMessage;
          if (parsed?.type === "terminal.changed") resolve(parsed);
        });
      });

      const wsPeer = new WebSocket(`ws://127.0.0.1:${bridgePort}${API_PATHS.ws}`, {
        createConnection: () => createConnection({ host: "127.0.0.1", port: bridgePort }),
        headers: { host: "mesh.internal" },
      });
      await new Promise<void>((resolve, reject) => {
        wsPeer.once("open", resolve);
        wsPeer.once("error", reject);
      });
      const gotPeer = new Promise<WsServerMessage>((resolve) => {
        wsPeer.on("message", (buf: Buffer) => {
          const parsed = JSON.parse(buf.toString("utf8")) as WsServerMessage;
          if (parsed?.type === "terminal.changed") resolve(parsed);
        });
      });

      const runRes = await callHub(pmASessionId, ["terminal", "run", "--wait", "0s", "--text", "echo hi"]);
      expect(runRes.code, runRes.stderr).toBe(HUB_EXIT.ok);

      expect(await gotLocal).toEqual({ type: "terminal.changed", pmId: pmAId });
      expect(await gotPeer).toEqual({ type: "terminal.changed", pmId: pmAId });
      wsLocal.terminate();
      wsPeer.terminate();
    } finally {
      await new Promise<void>((r) => bridge.close(() => r()));
      await runningUi.close();
    }
  });
});
