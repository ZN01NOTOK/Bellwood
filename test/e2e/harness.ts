// 端到端测试的零件：在临时数据目录里起真的守护进程（node src/daemon/main.ts），claude 换成假 claude；
// 用 HTTP + cookie 登录、发消息、拉状态，用 WebSocket 收推送。
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonLog } from "../append-log.ts";
import type { FakeLogEntry, FakeScript } from "../fake-claude/fake-claude.ts";
import { FAKE_ACP_AGENT_PATH, wrapScriptAsPlatformCli } from "../fake-cli-shim.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "../../src/vendors/_common/acp/fixtures/fake-acp-agent.ts";
import { AGY_FORCE_FILE_TOKEN_STORAGE_ENV } from "../../src/vendors/agy/paths.ts";
import { WORKER_ENV } from "../../src/vendors/claude/settings.ts";
import { PARENT_SESSION_ENV } from "../../src/daemon/driver/protocol.ts";
import {
  API_PATHS,
  uiCookieName,
  DEFAULT_AGENT_VENDOR,
  ENV_DB_SHARED_ACCESS,
  ENV_HOME,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  ENV_PORT,
  HUB_COMMAND,
  TEST_CHILD_EXIT_WAIT_MS,
  TEST_DAEMON_STOP_WAIT_MS,
  VENDOR_LIST,
  WS_HEARTBEAT_TEXT,
  type AgentVendor,
  type Change,
  type CreatePmRequest,
  type CreatePmResponse,
  type Message,
  type MessagesPage,
  type StateSnapshot,
  type WsServerMessage,
} from "../../src/shared/index.ts";
import { changeCursorFromSnapshot, encodeChangeStreamQuery, type ChangeCursor } from "../../src/shared/change-stream.ts";
import { resolveHubPaths } from "../../src/shared/paths.ts";

const MAIN = fileURLToPath(new URL("../../src/daemon/main.ts", import.meta.url));
/** 认本机回环网址当设备网址的测试入口（联机端到端，同机两个守护进程互相配对）。 */
export const MESH_MAIN = fileURLToPath(new URL("./mesh-daemon.ts", import.meta.url));
const FAKE_CLAUDE = fileURLToPath(new URL("../fake-claude/fake-claude.ts", import.meta.url));

const LOGIN_URL = /http:\/\/127\.0\.0\.1:(\d+)\/auth\?token=/;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 每 50 毫秒查一次，直到 fn 返回非 undefined；超时抛错，带上最后一次的值方便看。 */
export async function waitUntil<T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
    await sleep(50);
  }
}

/**
 * Linux bwrap 内层假 claude 用 1_000_001+ 的合成 pid 并持有 <fakeDir>/fake-proc-<pid> 的打开 fd：在宿主机 /proc/<pid>/fd 里定位其真实宿主机 pid。
 * 只认这个测试环境的 fakeDir：并行跑的别的测试文件也有自己的 fake-proc-1000001，认错了会杀掉别人的进程。
 */
function hostPidOfFake(fakeDir: string, fakePid: number, direct = false): number | null {
  if (process.platform !== "linux") return null;
  const target = join(realpathSync(fakeDir), `fake-proc-${fakePid}`);
  let procs: string[];
  try {
    procs = direct ? [String(fakePid)] : readdirSync("/proc");
  } catch {
    return null;
  }
  for (const entry of procs) {
    if (!/^\d+$/.test(entry)) continue;
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${entry}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        if (readlinkSync(`/proc/${entry}/fd/${fd}`) === target) return Number(entry);
      } catch {
        // fd 已关闭或无权限
      }
    }
  }
  return null;
}

export async function reapMarkedFixtures(fakeDir: string) {
  const owners = () => readdirSync(fakeDir).flatMap(name => {
    const match = /^fake-proc-(\d+)$/.exec(name);
    if (!match || Number(match[1]) < 2) return [];
    const pid = hostPidOfFake(fakeDir, Number(match[1]), true);
    return pid === null ? [] : [pid];
  });
  await waitUntil("marked fixture shutdown", () => {
    const alive = owners();
    if (!alive.length) return true;
    for (const pid of alive) {
      if (hostPidOfFake(fakeDir, pid, true) === pid) process.kill(pid, "SIGKILL");
    }
    return undefined;
  }, TEST_CHILD_EXIT_WAIT_MS);
}

/** 真实进程号还在不在。假 claude 的进程号（可能是 bwrap 里的合成 pid）用 E2eEnv.isAlive。 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface RunningDaemon {
  child: ChildProcess;
  port: number;
  token: string;
  stdout(): string;
  stderr(): string;
  /** 优雅关机（POSIX 发 SIGTERM，Windows 经 admin 命名管道发 /admin/shutdown）。 */
  terminate(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** 等它退出，返回退出码（被信号结束时是 null）和信号。 */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export {
  startWorkbench,
  type BuildWebMode,
  type CapturedDesktopShot,
  type DesktopShotSpec,
  type OpenWorkbenchPageOptions,
  type StartWorkbenchOptions,
  type WorkbenchEngine,
  type WorkbenchHandle,
} from "./workbench-browser.ts";

export type FakeVendorBinding = "fake-claude" | "fake-acp" | string;
export type StartVendors = Partial<Record<AgentVendor, FakeVendorBinding>>;

export interface MakeEnvOptions {
  root?: string;
  prefix?: string;
  detached?: boolean;
  isolateUserHome?: boolean;
  inheritedEnv?: NodeJS.ProcessEnv;
  requireFakeMarker?: boolean;
}

export interface StartDaemonOptions {
  vendorPath?: string;
  vendors?: StartVendors;
  env?: Record<string, string>;
  main?: string;
}

export interface E2eEnv {
  dir: string;
  home: string;
  /** Isolated HOME/USERPROFILE directory created when isolateUserHome is true. */
  userHome?: string;
  /** 假 claude 的记录和状态目录（跨守护进程重启保留，--resume 才认得会话）。 */
  fakeDir: string;
  /** 换剧本：下一次假 claude 起进程时生效。 */
  setScript(script: FakeScript): void;
  /** Replace the fake-acp-agent script used by vendors bound to "fake-acp". */
  setAcpScript(script: FakeAcpScript): void;
  /** vendorPath：默认厂商（名单第一家）的可执行文件，默认假 claude；vendors 可按厂商注入 "fake-claude" / "fake-acp" / 自定义路径；其余一律指到不存在的路径。main：换守护进程入口（默认 MAIN）。 */
  start(options?: StartDaemonOptions): Promise<RunningDaemon>;
  /** 起一个预期马上退出的守护进程（比如第二个），返回退出码和输出。 */
  runToExit(): Promise<{ code: number | null; stdout: string; stderr: string }>;
  log(): FakeLogEntry[];
  acpLog(): FakeAcpLogEntry[];
  /** 假 claude 收到的用户消息的文字：几个 text 块之间空一行连起来（我们加的字各占一块，原文放最后一块）。 */
  stdinTexts(): string[];
  /** 同上，每条消息的 text 块分开。 */
  stdinBlocks(): string[][];
  argvs(): Array<{ pid: number; argv: string[]; cwd: string }>;
  /**
   * 某个会话起过的假 claude（按启动先后）：提示词文件在 launch/<会话编号>/ 下。
   * 要某个会话的进程用它，别按 argvs()、envs() 的下标取：守护进程自己还会起探模型、后台写项目档案的进程。
   */
  procsOf(sessionId: number): Array<{ pid: number; argv: string[]; cwd: string }>;
  /** 这个环境里某个假 claude 进程（日志里记的 pid）还在不在。 */
  isAlive(pid: number): boolean;
  /** 假 claude 启动时记下的环境变量（HUB_TOKEN、HUB_SOCK、PATH……），按进程。 */
  envs(): Array<{ pid: number; env: Record<string, string> }>;
  /** 假 claude 的 bash 步骤跑过的命令和结果。 */
  bashRuns(): Array<{ pid: number; command: string; exitCode: number; output: string }>;
  /** 某个假 claude 进程收到的用户消息的文字。 */
  stdinTextsOf(pid: number): string[];
  /** 用某个假 claude 进程拿到的 HUB_TOKEN、HUB_SOCK 跑一次 run/bin/hub（就像 agent 自己敲的）。 */
  runHub(pid: number, args: string[], options?: { stdin?: string; signal?: AbortSignal }): Promise<{ code: number | null; stdout: string; stderr: string }>;
  /** 结束还在的子进程、删掉临时目录；keepDir 时只结束进程、目录留着（编排验证没通过的试跑留现场查）。 */
  cleanup(options?: { keepDir?: boolean }): Promise<void>;
}

const ISOLATED_USER_HOME_STRIP_ENV = new Set([
  ...VENDOR_LIST.flatMap((spec) => ("configHome" in spec.home && spec.home.configHome ? [spec.home.configHome.env.toUpperCase()] : [])),
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "DSH_HOME",
  "DSH_PROFILE_DIR",
  "GEMINI_CLI_HOME",
  "KIMI_CODE_HOME",
  "OPENCODE_CONFIG_CONTENT",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
]);

function buildDaemonEnv(params: {
  inherited: Record<string, string | undefined>;
  home: string;
  userHome?: string;
  fakeDir: string;
  defaultFakeClaude: string;
  acpBinFor: (vendor: AgentVendor) => string;
  logFile: string;
  scriptFile: string;
  acpLogFile: string;
  acpScriptFile: string;
  acpStateDir: string;
  vendorPath: string;
  vendors?: StartVendors;
  extra?: Record<string, string>;
}): Record<string, string | undefined> {
  const vendorEntries = VENDOR_LIST.map(({ id, cli }) => {
    const binding = params.vendors?.[id];
    const resolved =
      binding === "fake-claude"
        ? params.defaultFakeClaude
        : binding === "fake-acp"
          ? params.acpBinFor(id)
          : binding !== undefined
            ? binding
            : id === DEFAULT_AGENT_VENDOR
              ? params.vendorPath
              : join(params.fakeDir, `no-${id}`);
    return [cli.envVar, resolved] as const;
  });
  return {
    ...params.inherited,
    ...(process.platform === "win32"
      ? { PATH: `${dirname(process.execPath)};${process.env.PATH ?? process.env.Path ?? ""}` }
      : {}),
    ...(params.userHome !== undefined
      ? {
          HOME: params.userHome,
          USERPROFILE: params.userHome,
          ...(process.platform === "darwin" ? { [AGY_FORCE_FILE_TOKEN_STORAGE_ENV]: "1" } : {}),
        }
      : {}),
    [ENV_HOME]: params.home,
    // Tests read the ledger and inject triggers into it while the daemon runs.
    [ENV_DB_SHARED_ACCESS]: "1",
    ...Object.fromEntries(vendorEntries),
    [ENV_PORT]: "0",
    FAKE_CLAUDE_LOG: params.logFile,
    FAKE_CLAUDE_SCRIPT: params.scriptFile,
    FAKE_CLAUDE_STATE: params.fakeDir,
    FAKE_ACP_LOG: params.acpLogFile,
    FAKE_ACP_SCRIPT: params.acpScriptFile,
    FAKE_ACP_STATE: params.acpStateDir,
    ...params.extra,
  };
}

/** root：临时目录建在哪（默认 shortTmp()）；prefix：目录名前缀（默认 ah-e2e-，要 ah-<字母数字>- 的形状，removeOwnClaudeProjects 才认）。 */
export function makeEnv(options: MakeEnvOptions = {}): E2eEnv {
  const dir = mkdtempSync(join(options.root ?? shortTmp(), options.prefix ?? "ah-e2e-"));
  const home = join(dir, "home");
  const userHome = options.isolateUserHome ? join(dir, "user-home") : undefined;
  if (userHome !== undefined) mkdirSync(userHome, { recursive: true });
  const fakeDir = join(dir, "fake");
  const acpStateDir = join(fakeDir, "acp-state");
  mkdirSync(acpStateDir, { recursive: true });
  const logFile = join(fakeDir, "fake-claude.log");
  const scriptFile = join(fakeDir, "script.json");
  const acpLogFile = join(fakeDir, "fake-acp.log");
  const acpScriptFile = join(fakeDir, "acp-script.json");
  writeFileSync(scriptFile, "{}");
  writeFileSync(acpScriptFile, "{}");
  const defaultFakeClaude = wrapScriptAsPlatformCli(FAKE_CLAUDE, fakeDir, "fake-claude");
  const acpBins = new Map<AgentVendor, string>();
  const acpBinFor = (vendor: AgentVendor): string => {
    let bin = acpBins.get(vendor);
    if (bin === undefined) {
      bin = wrapScriptAsPlatformCli(FAKE_ACP_AGENT_PATH, fakeDir, `fake-acp-${vendor}`);
      acpBins.set(vendor, bin);
    }
    return bin;
  };
  type Exit = { code: number | null; signal: NodeJS.Signals | null };
  /** 还没退出的守护进程，和怎么让它正常关机（start 起的走 terminate，runToExit 起的没有，收尾直接 SIGKILL）。 */
  const running = new Map<ChildProcess, { exited: Promise<Exit>; stop?: () => Promise<Exit> }>();

  // 在 agent 的会话里（比如 Worker）跑测试时，那家的父会话变量（含 Worker 才有的）会传下去，假 claude 就把项目经理也当成 Worker：去掉
  const hubPath = (options.inheritedEnv ?? process.env).PATH ?? process.env.Path ?? "";
  const inherited = Object.fromEntries(
    Object.entries(options.inheritedEnv ?? process.env).filter(
      ([key]) =>
        !PARENT_SESSION_ENV.includes(key) &&
        !(key in WORKER_ENV) &&
        !(userHome !== undefined && ISOLATED_USER_HOME_STRIP_ENV.has(key.toUpperCase())),
    ),
  );

  function spawnFixture(command: string, args: string[], config: SpawnOptions) {
    if (!options.requireFakeMarker) return spawn(command, args, config);
    // A surviving parent can verify this exact descriptor even after the trial process dies.
    const pending = join(fakeDir, crypto.randomUUID());
    const fd = openSync(pending, "wx");
    try {
      const child = spawn(command, args, { ...config, stdio: ["pipe", "pipe", "pipe", fd] });
      if (child.pid) renameSync(pending, join(fakeDir, `fake-proc-${child.pid}`));
      return child;
    } finally {
      closeSync(fd);
    }
  }

  const spawnDaemon = (vendorPath: string, vendors?: StartVendors, extra?: Record<string, string>, main = MAIN) => {
    const env = buildDaemonEnv({
      inherited,
      home,
      userHome,
      fakeDir,
      defaultFakeClaude,
      acpBinFor,
      logFile,
      scriptFile,
      acpLogFile,
      acpScriptFile,
      acpStateDir,
      vendorPath,
      vendors,
      extra,
    });
    const child = spawnFixture(process.execPath, [main], { detached: options.detached ?? false, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout!.setEncoding("utf8").on("data", (c: string) => (out += c));
    child.stderr!.setEncoding("utf8").on("data", (c: string) => (err += c));
    const exited = new Promise<Exit>((resolve) => {
      child.once("exit", (code, signal) => {
        running.delete(child);
        resolve({ code, signal });
      });
    });
    running.set(child, { exited });
    return { child, exited, out: () => out, err: () => err };
  };

  const log = () => readJsonLog<FakeLogEntry>(logFile);
  const acpLog = () => readJsonLog<FakeAcpLogEntry>(acpLogFile);

  return {
    dir,
    home,
    ...(userHome !== undefined ? { userHome } : {}),
    fakeDir,
    setScript: (script) => writeFileSync(scriptFile, JSON.stringify(script)),
    setAcpScript: (script) => writeFileSync(acpScriptFile, JSON.stringify(script)),
    async start(startOptions = {}) {
      const d = spawnDaemon(startOptions.vendorPath ?? defaultFakeClaude, startOptions.vendors, startOptions.env, startOptions.main);
      const match = await Promise.race([
        waitUntil("login url", () => LOGIN_URL.exec(d.out()) ?? undefined, 15_000),
        d.exited.then(({ code }) => {
          throw new Error(`daemon exited early (code ${code}): ${d.err()}`);
        }),
      ]);
      const uiToken = readFileSync(resolveHubPaths({ [ENV_HOME]: home, ...startOptions.env }, dir).uiTokenFile, "utf8").trim();
      const terminate = async () => {
        if (process.platform === "win32") {
          const adminPipe = resolveHubPaths({ [ENV_HOME]: home, ...startOptions.env }, dir, { platform: "win32" }).adminSock;
          await new Promise<void>((resolve) => {
            const req = request(
              {
                socketPath: adminPipe,
                method: "POST",
                path: "/admin/shutdown",
                headers: {
                  authorization: `Bearer ${uiToken}`,
                  "content-type": "application/json",
                  "content-length": 2,
                },
              },
              (res) => {
                res.resume();
                res.on("end", () => resolve());
              },
            );
            req.on("error", () => {
              d.child.kill();
              resolve();
            });
            req.end("{}");
          });
          return d.exited;
        }
        d.child.kill("SIGTERM");
        return d.exited;
      };
      if (running.has(d.child)) running.set(d.child, { exited: d.exited, stop: terminate });
      return { child: d.child, port: Number(match[1]), token: uiToken, stdout: d.out, stderr: d.err, terminate, exited: d.exited };
    },
    async runToExit() {
      const d = spawnDaemon(defaultFakeClaude);
      const { code } = await d.exited;
      return { code, stdout: d.out(), stderr: d.err() };
    },
    log,
    acpLog,
    stdinTexts: () => userBlocks(log()).map((b) => b.join("\n\n")),
    stdinBlocks: () => userBlocks(log()),
    stdinTextsOf: (pid) => userBlocks(log().filter((e) => e.pid === pid)).map((b) => b.join("\n\n")),
    argvs: () => log().flatMap((e) => (e.kind === "argv" ? [{ pid: e.pid, argv: e.argv, cwd: e.cwd }] : [])),
    envs: () => log().flatMap((e) => (e.kind === "env" ? [{ pid: e.pid, env: e.env }] : [])),
    isAlive(pid) {
      return pid >= 1_000_000 ? hostPidOfFake(fakeDir, pid) !== null : isAlive(pid);
    },
    procsOf(sessionId) {
      return this.argvs().filter((a) => {
        const i = a.argv.indexOf("--append-system-prompt-file");
        return i >= 0 && basename(dirname(a.argv[i + 1] ?? "")) === String(sessionId);
      });
    },
    bashRuns: () => log().flatMap((e) => (e.kind === "bash" ? [{ pid: e.pid, command: e.command, exitCode: e.exitCode, output: e.output }] : [])),
    runHub(pid, args, options = {}) {
      options.signal?.throwIfAborted();
      const entry = log().find((e) => e.kind === "env" && e.pid === pid);
      if (entry?.kind !== "env") throw new Error(`no env logged for fake claude ${pid}`);
      const hubBin = join(home, "run", "bin", process.platform === "win32" ? `${HUB_COMMAND}.exe` : HUB_COMMAND);
      const child = spawnFixture(hubBin, args, {
        env: {
          PATH: hubPath,
          [ENV_HUB_TOKEN]: entry.env[ENV_HUB_TOKEN],
          [ENV_HUB_SOCK]: entry.env[ENV_HUB_SOCK],
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout!.setEncoding("utf8").on("data", (c: string) => (stdout += c));
      child.stderr!.setEncoding("utf8").on("data", (c: string) => (stderr += c));
      child.stdin!.end(options.stdin ?? "");
      return new Promise((resolve, reject) => {
        const cancel = () => child.kill("SIGKILL");
        options.signal?.addEventListener("abort", cancel, { once: true });
        child.once("error", reject);
        child.once("close", code => {
          options.signal?.removeEventListener("abort", cancel);
          if (options.signal?.aborted) reject(options.signal.reason);
          else resolve({ code, stdout, stderr });
        });
      });
    },
    async cleanup(cleanupOptions = {}) {
      // 守护进程正常关机会停掉 Worker 进程树、等账本落库、关库、放目录锁；到点没关完才 SIGKILL，并等它真的退出
      await Promise.all(
        [...running].map(async ([child, { exited, stop }]) => {
          if (stop === undefined) child.kill("SIGKILL");
          else void stop();
          const timer = new Promise<"timeout">((resolve) => setTimeout(resolve, TEST_DAEMON_STOP_WAIT_MS, "timeout").unref());
          if ((await Promise.race([exited, timer])) === "timeout") {
            child.kill("SIGKILL");
            await exited;
          }
        }),
      );
      // 万一有假 claude 或假 ACP 进程留下（测试失败、守护进程被 SIGKILL 时），也结束掉，等它们真的没了再删目录
      if (options.requireFakeMarker) await reapMarkedFixtures(fakeDir);
      const seenPids = new Set<number>(options.requireFakeMarker ? [] : [...this.argvs().map((a) => a.pid), ...acpLog().map((e) => e.pid)]);
      const leftovers = [...seenPids].flatMap((pid) => {
        const realPid = pid >= 1_000_000 ? hostPidOfFake(fakeDir, pid) : isAlive(pid) ? pid : null;
        if (realPid === null) return [];
        try {
          process.kill(realPid, "SIGKILL");
        } catch {
          // 已经退出
        }
        return [realPid];
      });
      if (leftovers.length > 0) {
        await waitUntil("残留的假 claude 退出", () => (leftovers.every((pid) => !isAlive(pid)) ? true : undefined), TEST_CHILD_EXIT_WAIT_MS);
      }
      if (!cleanupOptions.keepDir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

function userBlocks(entries: FakeLogEntry[]): string[][] {
  return entries.flatMap((e) => {
    if (e.kind !== "stdin") return [];
    const obj = JSON.parse(e.line) as { type: string; message?: { content: Array<{ text: string }> } };
    return obj.type === "user" ? [obj.message!.content.map((c) => c.text)] : [];
  });
}

/** 登录后的界面客户端：带 cookie 和同源的 Origin，跟浏览器一样。 */
export class Client {
  readonly base: string;
  readonly cookie: string;
  constructor(port: number, cookie: string) {
    this.base = `http://127.0.0.1:${port}`;
    this.cookie = cookie;
  }

  static async login(daemon: RunningDaemon): Promise<Client> {
    const res = await fetch(`http://127.0.0.1:${daemon.port}${API_PATHS.auth}?token=${daemon.token}`, { redirect: "manual" });
    if (res.status !== 302) throw new Error(`login failed: ${res.status}`);
    const setCookie = res.headers.get("set-cookie") ?? "";
    return new Client(daemon.port, setCookie.split(";", 1)[0]!);
  }

  /** 同一个会话换一个端口（守护进程重启后）：会话在库里，重启后还认；cookie 名带端口，所以名字跟着换。 */
  withPort(port: number): Client {
    return new Client(port, `${uiCookieName(`127.0.0.1:${port}`)}=${this.cookie.slice(this.cookie.indexOf("=") + 1)}`);
  }

  headers(extra: Record<string, string> = {}): Record<string, string> {
    return { cookie: this.cookie, origin: this.base, ...extra };
  }

  async get(path: string): Promise<Response> {
    return fetch(this.base + path, { headers: this.headers() });
  }

  /** GET /api/state 原样（初始快照只带每个对话最近一段，见 shared/snapshot.ts）。 */
  async snapshot(): Promise<StateSnapshot> {
    const res = await this.get(API_PATHS.state);
    if (res.status !== 200) throw new Error(`GET /api/state: ${res.status}`);
    return (await res.json()) as StateSnapshot;
  }

  /** 初始快照 + 每个对话更早的消息（像网页往上翻页一样按 before 拉齐）：测试要看对话里的全部消息。 */
  async state(): Promise<StateSnapshot> {
    const snapshot = await this.snapshot();
    const conversations = await Promise.all(
      snapshot.conversations.map(async (c) => {
        let messages = c.messages;
        let hasMore = c.hasMore;
        while (hasMore) {
          const res = await this.get(`${API_PATHS.messages(c.conversation.id)}?before=${messages[0]?.id ?? Number.MAX_SAFE_INTEGER}`);
          if (res.status !== 200) throw new Error(`GET messages: ${res.status}`);
          const page = (await res.json()) as MessagesPage;
          messages = [...page.messages, ...messages];
          hasMore = page.hasMore;
        }
        return { ...c, messages, hasMore: false };
      }),
    );
    return { ...snapshot, conversations };
  }

  async post(conversationId: number, text: string, clientId = crypto.randomUUID()): Promise<number> {
    const res = await fetch(this.base + API_PATHS.messages(conversationId), {
      method: "POST",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify({ clientId, text }),
    });
    if (res.status !== 200) throw new Error(`POST message: ${res.status} ${await res.text()}`);
    return ((await res.json()) as { messageId: number }).messageId;
  }

  async postJson(path: string, body: unknown): Promise<Response> {
    return fetch(this.base + path, {
      method: "POST",
      headers: this.headers(body === undefined ? {} : { "content-type": "application/json" }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async putJson(path: string, body: unknown): Promise<Response> {
    return fetch(this.base + path, { method: "PUT", headers: this.headers({ "content-type": "application/json" }), body: JSON.stringify(body) });
  }

  async createPm(input: CreatePmRequest): Promise<CreatePmResponse> {
    const res = await this.postJson(API_PATHS.pms, input);
    if (res.status !== 201) throw new Error(`POST /api/pms: ${res.status} ${await res.text()}`);
    return (await res.json()) as CreatePmResponse;
  }

  async retry(messageId: number): Promise<number> {
    return (await this.postJson(API_PATHS.retryMessage(messageId), undefined)).status;
  }

  async stop(conversationId: number): Promise<number> {
    const res = await fetch(this.base + API_PATHS.stop(conversationId), { method: "POST", headers: this.headers() });
    return res.status;
  }

  /** 连 WebSocket，收到的推送都放进 messages。 */
  async ws(cursor?: ChangeCursor): Promise<{ messages: WsServerMessage[]; close(): void }> {
    const url = `ws://127.0.0.1:${new URL(this.base).port}${API_PATHS.ws}${cursor === undefined ? "" : encodeChangeStreamQuery(cursor)}`;
    const socket = new WebSocket(url, { headers: this.headers() });
    const messages: WsServerMessage[] = [];
    // 心跳（每 WS_HEARTBEAT_MS 一条）只证明连接还通，不算推送
    socket.addEventListener("message", (e) => {
      if (String(e.data) !== WS_HEARTBEAT_TEXT) messages.push(JSON.parse(String(e.data)) as WsServerMessage);
    });
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve());
      socket.addEventListener("error", () => reject(new Error("websocket error")));
    });
    return { messages, close: () => socket.close() };
  }
}

export function cursorOf(snapshot: StateSnapshot): ChangeCursor {
  const cursor = changeCursorFromSnapshot(snapshot);
  if (cursor === null) throw new Error("Expected a valid snapshot cursor");
  return cursor;
}

export function messagesOf(state: StateSnapshot, conversationId: number): Message[] {
  return state.conversations.find((c) => c.conversation.id === conversationId)?.messages ?? [];
}

/** 某个对话当前会话第一次起的假 claude 进程（比如项目经理的，拿来 runHub）。 */
export async function firstPidOfConversation(env: E2eEnv, client: Client, conversationId: number): Promise<number> {
  const sessionId = (await client.state()).sessions.find((s) => s.conversationId === conversationId)!.sessionId;
  return env.procsOf(sessionId)[0]!.pid;
}

export function messageById(state: StateSnapshot, id: number): Message | undefined {
  return state.conversations.flatMap((c) => c.messages).find((m) => m.id === id);
}

/** 等某条消息到某个状态。 */
export function waitForStatus(client: Client, id: number, status: string, timeoutMs = 10_000): Promise<Message> {
  return waitUntil(
    `message ${id} → ${status}`,
    async () => {
      const m = messageById(await client.state(), id);
      return m?.status === status ? m : undefined;
    },
    timeoutMs,
  );
}

export function agentTexts(state: StateSnapshot, conversationId: number): string[] {
  return messagesOf(state, conversationId)
    .filter((m) => m.sender === "agent" && m.kind === "text")
    .map((m) => m.text);
}

/** unix socket 路径有长度上限（macOS 103 字节）：系统临时目录太长时（macOS 的 $TMPDIR 经常很长）改用 /tmp。 */
export function shortTmp(): string {
  const base = tmpdir();
  return base.length <= 40 || !existsSync("/tmp") ? base : "/tmp";
}
