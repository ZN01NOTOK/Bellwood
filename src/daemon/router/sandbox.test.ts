import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGENT_VENDORS,
  EMPTY_TOKEN_USAGE,
  ENV_HUB_SOCK,
  ENV_HUB_TOKEN,
  vendorSpec,
  type AgentSessionRow,
} from "../../shared/index.ts";
import {
  assertRouterSessionSandbox,
  cleanupRouterLaunchDir,
  createRouterSandboxGuard,
  ensureRouterHomeDir,
  prepareRouterSandboxLaunch,
} from "./sandbox.ts";

let root: string;
let dataDir: string;
let stateDir: string;
let launchDir: string;
let homeDir: string;
let hubBinDir: string;
let hubSock: string;
let sessionTmpDir: string;

function makeAssistantSession(overrides: Partial<AgentSessionRow> = {}): AgentSessionRow {
  const routerHome = ensureRouterHomeDir(stateDir);
  return {
    id: 901,
    role: "assistant",
    conversationId: null,
    pmId: null,
    workerId: null,
    vendor: "claude",
    vendorSessionId: "00000000-0000-4000-8000-000000000901",
    cwd: routerHome,
    addDirs: [],
    generation: 1,
    model: "claude-haiku-4-5",
    effort: "low",
    pid: null,
    status: "idle",
    hasCompletedTurn: false,
    lastEventAt: null,
    rateLimit: null,
    usage: { ...EMPTY_TOKEN_USAGE },
    personaRevision: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-router-sandbox-")));
  dataDir = join(root, ".agent-hub");
  stateDir = join(dataDir, "state");
  launchDir = join(stateDir, "launch");
  homeDir = join(root, "home");
  hubBinDir = join(dataDir, "bin");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(launchDir, { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(hubBinDir, { recursive: true, mode: 0o700 });
  hubSock = join(dataDir, "run", "hub.sock");
  sessionTmpDir = join(root, "session-tmp");
  mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("Router 无沙箱启动（对齐 PM）与调度令牌守卫", () => {
  it("ensureRouterHomeDir 建立 0700 目录，全部厂商均以无沙箱 PM 权限启动且保留 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1", () => {
    const routerHome = ensureRouterHomeDir(stateDir);
    expect(existsSync(routerHome)).toBe(true);
    if (process.platform !== "win32") expect(statSync(routerHome).mode & 0o777).toBe(0o700);

    for (const [idx, vendor] of AGENT_VENDORS.entries()) {
      const session = makeAssistantSession({ id: 1000 + idx, vendor, model: null, effort: "low" });
      const files = prepareRouterSandboxLaunch(session, {
        tmpDir: sessionTmpDir,
        launchDir,
        stateDir,
        tokens: { issue: (id) => `tok-${id}` },
        hubSock,
        hubBinDir,
        basePath: "/usr/bin:/bin",
      });

      expect(existsSync(files.promptFile)).toBe(true);
      const promptText = readFileSync(files.promptFile, "utf8");
      expect(promptText).toContain("四条硬规矩");
      expect(promptText).toContain("dispatch pm");
      expect(files.env[ENV_HUB_TOKEN]).toBe(`tok-${session.id}`);
      expect(files.env[ENV_HUB_SOCK]).toBe(hubSock);
      expect(files.env.PATH).toBe(`${hubBinDir}${delimiter}/usr/bin:/bin`);
      expect(files.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
      expect(files.env.CLAUDE_CODE_ARTIFACT, vendor).toBeUndefined();
      expect(files.readonly, vendor).toBeUndefined();
      expect(files.writeScope, vendor).toBeUndefined();

      if (vendorSpec(vendor).capabilities.readonly === "settings") {
        expect(files.settingsFile).toBeDefined();
        const settingsJson = readFileSync(files.settingsFile!, "utf8");
        const parsedSettings = JSON.parse(settingsJson) as {
          permissions?: { defaultMode?: string; allow?: string[]; deny?: string[] };
          sandbox?: { enabled?: boolean; network?: { allowUnixSockets?: string[] } };
          env?: Record<string, string>;
        };
        expect(parsedSettings.permissions?.defaultMode).toBe("auto");
        expect(parsedSettings.permissions?.allow).toContain("Bash(hub:*)");
        expect(parsedSettings.permissions?.deny).toBeUndefined();
        expect(parsedSettings.env).toBeUndefined();
        expect(files.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
        if (process.platform === "win32") {
          expect(parsedSettings.sandbox?.network?.allowUnixSockets).toEqual([]);
        } else {
          expect(parsedSettings.sandbox?.network?.allowUnixSockets).toContain(hubSock);
        }
      }

      cleanupRouterLaunchDir(launchDir, session.id);
      expect(existsSync(join(launchDir, String(session.id)))).toBe(false);
    }
  });

  it("后台写档（purpose = catalog）：无沙箱、不发 hub 令牌与 socket、保留 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1", () => {
    for (const [idx, vendor] of AGENT_VENDORS.entries()) {
      const session = makeAssistantSession({ id: 1100 + idx, vendor, model: null, effort: "low" });
      const files = prepareRouterSandboxLaunch(session, {
        tmpDir: sessionTmpDir,
        launchDir,
        stateDir,
        tokens: {
          issue: () => {
            throw new Error("写档会话不该领 hub 令牌");
          },
        },
        hubSock,
        hubBinDir,
        basePath: "/usr/bin:/bin",
        purpose: "catalog",
      });

      expect(files.readonly, vendor).toBeUndefined();
      expect(files.writeScope, vendor).toBeUndefined();
      expect(files.env[ENV_HUB_TOKEN], vendor).toBeUndefined();
      expect(files.env[ENV_HUB_SOCK], vendor).toBeUndefined();
      expect(files.env.PATH, vendor).toBe("/usr/bin:/bin");
      expect(files.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, vendor).toBe("1");
      if (files.settingsFile !== undefined) {
        const settings = readFileSync(files.settingsFile, "utf8");
        expect(settings, vendor).not.toContain(hubSock);
        expect(settings, vendor).not.toContain("Bash(hub:");
        expect(settings, vendor).not.toContain("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
      }
      cleanupRouterLaunchDir(launchDir, session.id);
    }
  });

  it("严拒非 router-home cwd、挂载了业务目录（addDirs）或绑定了对话的会话进入 Router 启动", () => {
    expect(() =>
      prepareRouterSandboxLaunch(makeAssistantSession({ cwd: homeDir }), {
        tmpDir: sessionTmpDir,
        launchDir,
        stateDir,
        tokens: { issue: () => "tok" },
        hubSock,
        hubBinDir,
      }),
    ).toThrow(/router-home/);

    expect(() =>
      prepareRouterSandboxLaunch(makeAssistantSession({ addDirs: ["/Users/someone/repo"] }), {
        tmpDir: sessionTmpDir,
        launchDir,
        stateDir,
        tokens: { issue: () => "tok" },
        hubSock,
        hubBinDir,
      }),
    ).toThrow(/addDirs/);

    expect(() =>
      prepareRouterSandboxLaunch(makeAssistantSession({ role: "pm" }), {
        tmpDir: sessionTmpDir,
        launchDir,
        stateDir,
        tokens: { issue: () => "tok" },
        hubSock,
        hubBinDir,
      }),
    ).toThrow(/assistant/);
  });

  it("RouterSandboxGuard 双向拦截：assistant 严禁调普通命令（报错不含过时“只读”字样），pm/worker 与过期会话严禁调 hub dispatch", () => {
    const guard = createRouterSandboxGuard();
    guard.bind(901, 77);

    expect(guard.assertCanDispatch(901, "assistant")).toBe(77);

    let regularErr: Error | null = null;
    try {
      guard.assertRegularHubAllowed("assistant");
    } catch (err) {
      regularErr = err as Error;
    }
    expect(regularErr?.message).toMatch(/严禁调用普通/);
    expect(regularErr?.message).not.toContain("只读");
    expect(() => guard.assertRegularHubAllowed("pm")).not.toThrow();
    expect(() => guard.assertRegularHubAllowed("worker")).not.toThrow();

    expect(() => guard.assertCanDispatch(10, "pm")).toThrow(/只有总助/);
    expect(() => guard.assertCanDispatch(11, "worker")).toThrow(/只有总助/);

    guard.unbind(901);
    expect(guard.commandOf(901)).toBeNull();
    expect(() => guard.assertCanDispatch(901, "assistant")).toThrow(/已过期|未绑定/);
  });

  it("Windows 路径大小写不敏感校验，且 win32 启动不挂 readonly/writeScope、不写 unix socket 规则", () => {
    const winRouterHome = "C:\\Users\\Alice\\.agent-hub\\state\\router-home";
    const winSession = makeAssistantSession({ cwd: "c:/users/alice/.agent-hub/state/router-home" });
    expect(() => assertRouterSessionSandbox(winSession, winRouterHome)).not.toThrow();

    const session = makeAssistantSession({ vendor: "claude" });
    const files = prepareRouterSandboxLaunch(session, {
      launchDir,
      stateDir,
      platform: "win32",
      tokens: { issue: () => "tok-router-win" },
      hubSock: "\\\\.\\pipe\\fusa-router-hub",
      hubBinDir,
      tmpDir: sessionTmpDir,
    });
    expect(files.readonly).toBeUndefined();
    expect(files.writeScope).toBeUndefined();
    expect(files.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(files.settingsFile).toBeDefined();
    const parsedSettings = JSON.parse(readFileSync(files.settingsFile!, "utf8")) as {
      permissions?: { defaultMode?: string };
      sandbox?: { enabled?: boolean; network?: { allowUnixSockets?: string[] } };
    };
    expect(parsedSettings.permissions?.defaultMode).toBe("auto");
    expect(parsedSettings.sandbox?.network?.allowUnixSockets).toEqual([]);
  });
});
