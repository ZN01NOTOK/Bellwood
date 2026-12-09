// 日志里不留界面令牌：stdout 被重定向时不打印令牌，日志仅本人可读，旧日志里留着当前令牌就在启动时换新。
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_HOME, ENV_PORT, VENDOR_LIST } from "../shared/index.ts";
import { resolveHubPaths, type HubPaths } from "../shared/paths.ts";
import { PARENT_SESSION_ENV } from "./driver/protocol.ts";
import { startDaemon } from "./daemon.ts";
import { reportFatalError, startupLoginLine } from "./entry.ts";
import { logsContainSecret, restrictLogsToOwner } from "./log-files.ts";
import { loadOrCreateUiToken } from "./ui-server/index.ts";

const posixOnly = it.skipIf(process.platform === "win32");
const modeOf = (path: string) => statSync(path).mode & 0o777;

describe("日志文件不泄露界面令牌", () => {
  let dir: string;
  let paths: HubPaths;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ah-log-files-"));
    paths = resolveHubPaths({ [ENV_HOME]: join(dir, "home") }, join(dir, "user"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("启动那行：交互式终端给完整登录链接，重定向时只给端口和令牌文件位置", () => {
    const daemon = { port: 4321, url: "http://127.0.0.1:4321/auth?token=secret-token-value-123", paths };
    expect(startupLoginLine(daemon, true)).toBe("在浏览器里打开：http://127.0.0.1:4321/auth?token=secret-token-value-123");
    const piped = startupLoginLine(daemon, false);
    expect(piped).toBe(`在浏览器里打开：http://127.0.0.1:4321/auth?token=<令牌>，令牌在 ${paths.uiTokenFile}`);
    expect(piped).not.toContain("secret-token-value-123");
  });

  posixOnly("旧版本留下的 0644 日志、轮转文件、子目录和 0755 目录都收紧成仅本人可读写", () => {
    const setupLog = join(paths.setupLogsDir, "worker-1.log");
    mkdirSync(paths.setupLogsDir, { recursive: true, mode: 0o755 });
    chmodSync(paths.logsDir, 0o755);
    chmodSync(paths.setupLogsDir, 0o755);
    const files = ["desktop-daemon.log", "desktop-daemon.log.1", "daemon.log"].map((name) => join(paths.logsDir, name));
    for (const file of [...files, setupLog]) {
      writeFileSync(file, "x");
      chmodSync(file, 0o644);
    }

    expect(restrictLogsToOwner(paths.logsDir)).toEqual([]);

    expect(modeOf(paths.logsDir)).toBe(0o700);
    expect(modeOf(paths.setupLogsDir)).toBe(0o700);
    for (const file of [...files, setupLog]) expect(modeOf(file)).toBe(0o600);
  });

  posixOnly("守护进程自己写的 daemon.log：目录 0700、文件 0600", () => {
    reportFatalError(new Error("boom"), "uncaughtException", paths, () => {});
    expect(modeOf(paths.logsDir)).toBe(0o700);
    expect(modeOf(join(paths.logsDir, "daemon.log"))).toBe(0o600);
  });

  posixOnly("日志目录还不存在：建成 0700", () => {
    expect(restrictLogsToOwner(paths.logsDir)).toEqual([]);
    expect(modeOf(paths.logsDir)).toBe(0o700);
  });

  it("Windows 不改 POSIX 权限（靠 state 目录的受保护 ACL），也不建目录", () => {
    expect(restrictLogsToOwner(paths.logsDir, "win32")).toEqual([]);
    expect(() => statSync(paths.logsDir)).toThrow();
  });

  it("在顶层日志和轮转文件里找令牌，跨读块边界也找得到；setup 子目录不扫", () => {
    const token = "Tok_abcdefghijklmnop0123456789";
    mkdirSync(paths.setupLogsDir, { recursive: true });
    writeFileSync(join(paths.setupLogsDir, "worker-1.log"), token);
    writeFileSync(join(paths.logsDir, "desktop-daemon.log"), "nothing here\n");
    expect(logsContainSecret(paths.logsDir, token)).toBe(false);

    const chunk = 64 * 1024;
    writeFileSync(join(paths.logsDir, "desktop-daemon.log.1"), `${"x".repeat(chunk - 5)}${token}\n`);
    expect(logsContainSecret(paths.logsDir, token)).toBe(true);
    expect(logsContainSecret(paths.logsDir, "")).toBe(false);
    expect(logsContainSecret(join(dir, "missing"), token)).toBe(false);
  });

  describe("守护进程启动", () => {
    const envFor = (home: string): Record<string, string | undefined> => {
      const env: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(process.env)) if (!PARENT_SESSION_ENV.includes(key)) env[key] = value;
      env[ENV_HOME] = home;
      env[ENV_PORT] = "0";
      for (const { id, cli } of VENDOR_LIST) env[cli.envVar] = join(dir, `missing-${id}`);
      return env;
    };

    const boot = async () => {
      const lines: string[] = [];
      const daemon = await startDaemon({ userHome: join(dir, "user"), env: envFor(paths.home), log: (line) => lines.push(line) });
      await daemon.stop();
      return { daemon, lines };
    };

    it("旧日志里留着当前令牌：换新令牌、登录链接用新令牌、旧令牌不再写进任何输出；日志权限一并收紧", async () => {
      const leaked = loadOrCreateUiToken(paths.uiTokenFile);
      mkdirSync(paths.logsDir, { recursive: true });
      const legacy = join(paths.logsDir, "desktop-daemon.log.1");
      writeFileSync(legacy, `Bellwood 已启动\n在浏览器里打开：http://127.0.0.1:4317/auth?token=${leaked}\n`);
      if (process.platform !== "win32") chmodSync(legacy, 0o644);

      const { daemon, lines } = await boot();

      const fresh = readFileSync(paths.uiTokenFile, "utf8").trim();
      expect(fresh).not.toBe(leaked);
      expect(daemon.url).toContain(`token=${fresh}`);
      expect(lines.some((line) => line.includes("日志里留有界面令牌，已换新令牌"))).toBe(true);
      expect(lines.join("\n")).not.toContain(leaked);
      expect(lines.join("\n")).not.toContain(fresh);
      if (process.platform !== "win32") expect(modeOf(legacy)).toBe(0o600);
    }, 30_000);

    it("日志里没有当前令牌：令牌不变", async () => {
      const token = loadOrCreateUiToken(paths.uiTokenFile);
      mkdirSync(paths.logsDir, { recursive: true });
      writeFileSync(join(paths.logsDir, "desktop-daemon.log"), "在浏览器里打开：http://127.0.0.1:4317/auth?token=<令牌>\n");

      const { lines } = await boot();

      expect(readFileSync(paths.uiTokenFile, "utf8").trim()).toBe(token);
      expect(lines.some((line) => line.includes("已换新令牌"))).toBe(false);
    }, 30_000);
  });
});
