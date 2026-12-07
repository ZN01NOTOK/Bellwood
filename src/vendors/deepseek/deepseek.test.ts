import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { readJsonLog } from "../../../test/append-log.ts";
import { isAlive, waitForExit } from "../../daemon/driver/process.ts";
import { createModelCatalogs } from "../../daemon/driver/model-catalog.ts";
import { MemorySessionStore, realSleep } from "../../daemon/driver/test-helpers.ts";
import { DAEMON_VENDORS, createVendorCatalogSources } from "../../daemon/vendors/index.ts";
import {
  WORKER_NEEDS_OS_SANDBOX_MESSAGE,
  registerWin32MxcReadonlyProvider,
  type ReadonlySandboxInput,
} from "../../daemon/driver/write-scope.ts";
import { buildChildEnv, PARENT_SESSION_ENV } from "../../daemon/driver/protocol.ts";
import { buildSetupEnv } from "../../daemon/setup/setup.ts";
import { SENSITIVE_HOME_PATHS } from "../../daemon/sent-files.ts";
import {
  AGENT_VENDORS,
  DriverError,
  EMPTY_TOKEN_USAGE,
  ENV_HUB_SESSION_GRANT,
  ENV_HUB_TOKEN,
  ENV_SETUP_ROOT_PATH,
  ENV_SETUP_WORKTREE_PATH,
  MODEL_CATALOG_FINGERPRINT_COOLDOWN_MS,
  READONLY_SECRET_HOME_PATHS,
  agentLaunchArgs,
  buildReadonlyPolicy,
  dataDirReadScope,
  bundledModelCatalog,
  notFoundCode,
  vendorFailureOf,
  vendorSpec,
  type AgentSessionRow,
  type AgentVendor,
  type Driver,
  type DriverEvent,
  type LaunchFiles,
  type ReadonlyPolicy,
  type SessionId,
} from "../../shared/index.ts";
import { vendorCatalogWatchFiles } from "../../shared/paths.ts";
import { describeStep, toolCategory } from "../../shared/step-labels.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "../_common/acp/fixtures/fake-acp-agent.ts";
import type { AcpDriverOptions } from "../_common/acp/index.ts";
import {
  createDeepSeekCatalogSource,
  deepseekCatalogProbe,
  hasDeepSeekLocalCredentials,
} from "./catalog.ts";
import { buildWin32MxcFilesystemPolicy } from "../../daemon/platform/win32/mxc-readonly.ts";
import deepseekDaemon from "./daemon.ts";
import {
  DEEPSEEK_DEFAULT_PERSONA_PREFIX,
  DEEPSEEK_DEFAULT_PROVIDER,
  DEEPSEEK_READONLY_RUNTIME_SUBDIRS,
  DEEPSEEK_SANDBOX_PATCH_ENTRIES,
  DEEPSEEK_WRITE_TOOL_NAMES,
  buildDeepSeekPatchSettings,
  buildDeepSeekSkillsPatch,
  buildDeepSeekSystemPromptPatch,
  classifyDeepSeekTurnError,
  createDeepSeekDriver,
  deepSeekReadonlyStateDirOf,
  ensureDeepSeekProfile,
  escapeDshPromptTemplate,
  isDeepSeekSessionNotFoundError,
  matchesDeepSeekStaleProcess,
  parseDeepSeekModelSpec,
  resolveDeepSeekEffortOptionValue,
  resolveDeepSeekModelOptionValue,
} from "./driver.ts";
import {
  credentialEnv,
  fallbackPaths,
  headlessLoginCommand,
  installCommand,
  parentSessionEnv,
  resolveDeepSeekHome,
} from "./paths.ts";
import deepseekSpec, { DEEPSEEK_HOME_REL } from "./spec.ts";

const FAKE_ACP_AGENT = fileURLToPath(new URL("../_common/acp/fixtures/fake-acp-agent.ts", import.meta.url));

const DSH_TUPLE_CONFIG_OPTIONS = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select" as const,
    currentValue: JSON.stringify([DEEPSEEK_DEFAULT_PROVIDER, "deepseek-v4-pro"]),
    options: [
      { value: JSON.stringify([DEEPSEEK_DEFAULT_PROVIDER, "deepseek-v4-pro"]), name: "DeepSeek V4 Pro" },
      { value: JSON.stringify([DEEPSEEK_DEFAULT_PROVIDER, "deepseek-flash"]), name: "DeepSeek V4.1 Flash" },
      { value: JSON.stringify(["openrouter", "deepseek-r1"]), name: "DeepSeek R1 (OpenRouter)" },
    ],
  },
  {
    id: "reasoning_effort",
    name: "Reasoning Effort",
    category: "thought_level",
    type: "select" as const,
    currentValue: "high",
    options: [
      { value: "off", name: "Off" },
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
      { value: "max", name: "Max" },
    ],
  },
];

interface DeepSeekHarness {
  dir: string;
  cwd: string;
  dshHome: string;
  logDir: string;
  stateDir: string;
  store: MemorySessionStore;
  driver: Driver;
  events: Array<{ sessionId: SessionId; event: DriverEvent }>;
  readonlySpawns: Array<{ command: string; args: string[]; input: ReadonlySandboxInput }>;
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
  launchDirOf(sessionId: SessionId): string;
  cleanup(): Promise<void>;
}

let nextSessionId = 500;

function makeDeepSeekHarness(options: {
  script?: FakeAcpScript;
  executablePath?: string;
  systemPrompt?: string;
  osSandboxed?: boolean;
  driverOptions?: Partial<AcpDriverOptions>;
  launchEnv?: Record<string, string>;
  /** 项目经理会话带产品技能目录（LaunchFiles.skillsDir = 启动目录/skills）。 */
  skills?: boolean;
} = {}): DeepSeekHarness {
  const rawDir = mkdtempSync(join(tmpdir(), "agent-hub-deepseek-test-"));
  const dir = realpathSync(rawDir);
  const cwd = join(dir, "workspace");
  const dshHome = join(dir, "dsh-home");
  const logDir = join(dir, "logs");
  const stateDir = join(dir, "state");
  mkdirSync(cwd, { recursive: true });
  // profile 已初始化：只读启动不再去跑 dsh --dump-config（ensureDeepSeekProfile 单独测）
  mkdirSync(join(dshHome, "profiles", "acp"), { recursive: true });
  writeFileSync(join(dshHome, "profiles", "acp", "package.json"), "{}\n");
  mkdirSync(logDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  const scriptFile = join(logDir, "script.json");
  const logFile = join(logDir, "fake-dsh.jsonl");
  writeFileSync(
    scriptFile,
    JSON.stringify({
      loadSessionCapability: false,
      resumeCapability: true,
      closeCapability: true,
      initialConfigOptions: DSH_TUPLE_CONFIG_OPTIONS,
      ...options.script,
    } satisfies FakeAcpScript),
    "utf8",
  );

  const store = new MemorySessionStore();
  let readonlyPolicy: ReadonlyPolicy | null = null;
  const readonlySpawns: Array<{ command: string; args: string[]; input: ReadonlySandboxInput }> = [];
  const osSandboxed = options.osSandboxed ?? true;

  const launchDirOf = (sessionId: SessionId) => join(dir, "launch", String(sessionId));

  const driver = createDeepSeekDriver({
    executablePath: options.executablePath ?? wrapScriptAsPlatformCli(FAKE_ACP_AGENT, dir, "fake-dsh"),
    store,
    env: { ...process.env, DSH_HOME: dshHome },
    idleCloseMs: 60_000,
    interruptGraceMs: 2_000,
    startTimeoutMs: 10_000,
    shutdownGraceMs: 3_000,
    log: () => {},
    readonlySpawn: (base, input) => {
      readonlySpawns.push({ command: base.command, args: [...base.args], input });
      return { command: base.command, args: [...base.args], osSandboxed };
    },
    prepareLaunch: async (row): Promise<LaunchFiles> => {
      const sDir = launchDirOf(row.id);
      mkdirSync(sDir, { recursive: true });
      const promptFile = join(sDir, "system-prompt.md");
      writeFileSync(promptFile, options.systemPrompt ?? "你是 DeepSeek 测试智能体。", "utf8");
      const built = deepseekDaemon.launchFiles!({
        role: row.role === "assistant" ? "pm" : row.role,
        hubSock: join(dir, "hub.sock"),
        stateDir,
        osSandboxed,
      });
      const settingsFile = join(sDir, "settings.json");
      if (built.settings !== undefined) {
        writeFileSync(settingsFile, built.settings, "utf8");
      }
      const base = {
        promptFile,
        ...(built.settings !== undefined ? { settingsFile } : {}),
        fingerprint: "fp-ds-1",
        env: {
          ...built.env,
          ...options.launchEnv,
          DSH_HOME: dshHome,
          FAKE_ACP_SCRIPT: scriptFile,
          FAKE_ACP_LOG: logFile,
          FAKE_ACP_STATE: stateDir,
        },
        ...(options.skills && row.role === "pm" ? { skillsDir: join(sDir, "skills") } : {}),
      };
      return readonlyPolicy ? { ...base, readonly: readonlyPolicy, tmpDir: sDir } : base;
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
        throw new Error(`Timed out waiting for ${type} (count=${count}), got: ${events.map((x) => x.event.type).join(",")}`);
      }
      await Promise.race([
        new Promise<void>((resolve) => waiters.push(resolve)),
        realSleep(30),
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
      vendor: "deepseek",
      vendorSessionId: `init-ds-${id}`,
      cwd,
      addDirs: [],
      generation: 1,
      model: null,
      effort: null,
      pid: null,
      status: "idle",
      hasCompletedTurn: false,
      lastEventAt: null,
      rateLimit: null,
      usage: { ...EMPTY_TOKEN_USAGE },
      createdAt: now,
      updatedAt: now,
      ...patch,
    };
    store.add(row);
    return row;
  };

  return {
    dir,
    cwd,
    dshHome,
    logDir,
    stateDir,
    store,
    driver,
    events,
    readonlySpawns,
    of,
    waitFor,
    logs,
    updateScript: (next) => {
      writeFileSync(
        scriptFile,
        JSON.stringify({
          loadSessionCapability: false,
          resumeCapability: true,
          closeCapability: true,
          initialConfigOptions: DSH_TUPLE_CONFIG_OPTIONS,
          ...next,
        } satisfies FakeAcpScript),
        "utf8",
      );
    },
    addSession,
    setReadonly: (policy) => {
      readonlyPolicy = policy;
    },
    launchDirOf,
    cleanup: async () => {
      await driver.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const activeHarnesses: DeepSeekHarness[] = [];
function track(h: DeepSeekHarness): DeepSeekHarness {
  activeHarnesses.push(h);
  return h;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop()!;
    await h.cleanup();
  }
});

describe("deepseek 声明（spec.ts）与路径/凭据边界（paths.ts）", () => {
  it("spec 元数据、模型档位、工具动作映射、敏感路径与无 CLI 模型参数符合设计", () => {
    expect(vendorSpec("deepseek")).toBe(deepseekSpec);
    expect(deepseekSpec.id).toBe("deepseek");
    expect(deepseekSpec.label).toBe("DeepSeek");
    expect(deepseekSpec.cli).toEqual({
      command: "dsh",
      envVar: "AGENT_HUB_DEEPSEEK",
      loginCommand: "dsh",
    });
    expect(deepseekSpec.capabilities).toEqual({
      builtInSandbox: { platforms: ["darwin", "linux"], computerUseCapabilities: [] },
      backgroundWake: false,
      readonly: "os_sandbox",
      // 提示词走 --patch 的 system-prompt.personaSuffix（system 消息，压缩不裁）
      systemPrompt: "resident",
      // 任务图手册：--patch 给 skill-filesystem 设 customSkillDirs（buildDeepSeekSkillsPatch）
      skills: "native",
      // 技能走 skill-filesystem 补丁、MCP 走 session.mcpServers，都按会话；没有云端连接器
      isolation: { skill: "session", mcp: "session", connector: "shared" },
    });
    expect(deepseekSpec.models.flags).toBeUndefined();
    expect(agentLaunchArgs({ vendor: "deepseek", model: "deepseek-v4-pro", effort: "max" })).toEqual([]);
    expect(deepseekSpec.models.bundled.map((m) => m.id)).toEqual(["deepseek-v4-pro", "deepseek-flash"]);
    expect(deepseekSpec.models.efforts).toEqual(["off", "low", "high", "max"]);
    expect(deepseekSpec.models.customModel).toBe(true);
    expect(deepseekSpec.handover?.transcriptPortable).toBe(false);

    // shortName 兼容裸模型名、provider/model 与 dsh-acp 二元组 JSON
    expect(deepseekSpec.models.shortName?.("deepseek-v4-pro")).toBe("DeepSeek V4 Pro");
    expect(deepseekSpec.models.shortName?.("deepseek-v4.1-flash")).toBe("DeepSeek V4.1 Flash");
    expect(deepseekSpec.models.shortName?.("deepseek-reasoner")).toBe("DeepSeek Reasoner");
    expect(deepseekSpec.models.shortName?.('["deepseek-official","deepseek-v4-pro"]')).toBe("DeepSeek V4 Pro");
    expect(deepseekSpec.models.shortName?.("openrouter/deepseek-chat")).toBe("DeepSeek Chat");
    expect(deepseekSpec.models.shortName?.("qwen-max")).toBeNull();

    // 工具动作映射接入公共 step-labels
    expect(toolCategory("pwsh")).toBe("command");
    expect(toolCategory("subagent_fork")).toBe("other");
    expect(describeStep({ type: "tool_use", name: "subagent_fork", input: {} })).toBe("Running subagent");
    expect(describeStep({ type: "tool_use", name: "read_image", input: { file_path: "/a/b/pic.png" } })).toContain("pic.png");

    // 敏感路径与 DSH_HOME 重定向
    expect(SENSITIVE_HOME_PATHS).toContain(DEEPSEEK_HOME_REL);
    expect(READONLY_SECRET_HOME_PATHS).toContain(".dsh/.credentials.yaml");
    expect(READONLY_SECRET_HOME_PATHS).toContain(".dsh/.env");
    expect(vendorCatalogWatchFiles("deepseek", "/Users/u", {}).inputs).toEqual([
      "/Users/u/.dsh/.credentials.yaml",
      "/Users/u/.dsh/.env",
      "/Users/u/.dsh/cordis.patch.yml",
    ]);
    expect(vendorCatalogWatchFiles("deepseek", "/Users/u", { DSH_HOME: "/custom/dsh" }).inputs).toEqual([
      "/custom/dsh/.credentials.yaml",
      "/custom/dsh/.env",
      "/custom/dsh/cordis.patch.yml",
    ]);
  });

  it("installCommand 钉死精确预览版版本号，fallbackPaths 与 resolveDeepSeekHome 覆盖双平台", () => {
    expect(installCommand).toBe("npm install -g @deepseek-ai/dsh@0.2.2-rc.1");
    expect(headlessLoginCommand).toContain("~/.dsh/.env");
    expect(headlessLoginCommand).toContain("dsh");

    expect(resolveDeepSeekHome("/home/alice", {})).toBe("/home/alice/.dsh");
    expect(resolveDeepSeekHome("/home/alice", { DSH_HOME: "  /opt/dsh-data  " })).toBe("/opt/dsh-data");
    expect(resolveDeepSeekHome("/home/alice", { DSH_HOME: "   " })).toBe("/home/alice/.dsh");

    const macPaths = fallbackPaths!({
      userHome: "/Users/alice",
      platform: "darwin",
      linuxInstallDirs: ["/usr/local/bin"],
      join: (...parts) => parts.join("/"),
    });
    expect(macPaths).toEqual([
      "/Users/alice/.local/bin/dsh",
      "/Users/alice/.local/share/mise/shims/dsh",
      "/Users/alice/.nvm/current/bin/dsh",
      "/Users/alice/.npm-global/bin/dsh",
      "/opt/homebrew/bin/dsh",
      "/usr/local/bin/dsh",
    ]);

    const linuxPaths = fallbackPaths!({
      userHome: "/home/alice",
      platform: "linux",
      linuxInstallDirs: ["/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"],
      join: (...parts) => parts.join("/"),
    });
    expect(linuxPaths).toContain("/home/alice/.local/bin/dsh");
    expect(linuxPaths).toContain("/home/linuxbrew/.linuxbrew/bin/dsh");
  });

  it("buildSetupEnv 只剥离 DEEPSEEK_API_KEY 与 dsh 子 shell 会话变量，DEEPSEEK_BASE_URL、GH_TOKEN、AWS、OPENAI_BASE_URL、DSH_HOME 照常保留", () => {
    expect(credentialEnv).toEqual({ names: ["DEEPSEEK_API_KEY"] });
    expect(parentSessionEnv).toEqual(["DSH_SHELL", "DSH_SESSION_ID", "DSH_PROFILE", "DSH_PROFILE_DIR"]);

    const baseEnv = {
      DEEPSEEK_API_KEY: "sk-secret",
      deepseek_api_key: "sk-lower",
      DEEPSEEK_BASE_URL: "https://api.deepseek.com",
      DSH_SHELL: "1",
      DSH_SESSION_ID: "sess-parent",
      DSH_PROFILE: "acp",
      DSH_PROFILE_DIR: "/tmp/p",
      DSH_HOME: "/Users/dev/.dsh-custom",
      GH_TOKEN: "ghp_keep",
      GITHUB_TOKEN: "ghs_keep",
      AWS_SECRET_ACCESS_KEY: "aws_keep",
      OPENAI_BASE_URL: "https://api.openai.com/v1",
      NPM_TOKEN: "npm_keep",
      PATH: "/usr/bin:/bin",
    };
    const out = buildSetupEnv(baseEnv, { rootPath: "/repo", worktreePath: "/repo-wt" });
    expect(out).toEqual({
      DEEPSEEK_BASE_URL: "https://api.deepseek.com",
      DSH_HOME: "/Users/dev/.dsh-custom",
      GH_TOKEN: "ghp_keep",
      GITHUB_TOKEN: "ghs_keep",
      AWS_SECRET_ACCESS_KEY: "aws_keep",
      OPENAI_BASE_URL: "https://api.openai.com/v1",
      NPM_TOKEN: "npm_keep",
      PATH: "/usr/bin:/bin",
      [ENV_SETUP_ROOT_PATH]: "/repo",
      [ENV_SETUP_WORKTREE_PATH]: "/repo-wt",
    });
  });
});

describe("deepseek 驱动（driver.ts + daemon.ts）：--patch 启动配置、续接、模型档位、只读沙箱与错误分类", () => {
  it("项目经理会话的产品技能：多一个 --patch 给 skill-filesystem 设 customSkillDirs（只这一个目录，不关默认的项目、用户技能根）；没有 skillsDir 不带、旧补丁删掉", async () => {
    const h = track(makeDeepSeekHarness({ skills: true, script: { turns: [{ textChunks: ["好"] }] } }));
    const row = h.addSession({ role: "pm", pmId: 1 as never, workerId: null, model: null });
    await h.driver.send(row.id, { messageIds: [1 as never], source: "user", text: "你好" });
    await h.waitFor("turn.ended");
    const launchDir = h.launchDirOf(row.id);
    const skillsPatchPath = join(launchDir, "dsh-skills.patch.json");
    const spawnLog = h.logs().find((e) => e.event === "spawn");
    expect(spawnLog?.argv).toEqual([
      "--profile", "acp",
      "--patch", join(launchDir, "settings.json"),
      "--patch", join(launchDir, "dsh-system-prompt.patch.json"),
      "--patch", skillsPatchPath,
    ]);
    expect(JSON.parse(readFileSync(skillsPatchPath, "utf8"))).toEqual([{ id: "skill-filesystem", config: { customSkillDirs: [join(launchDir, "skills")] } }]);
    expect(buildDeepSeekSkillsPatch("/x/skills")).toEqual([{ id: "skill-filesystem", config: { customSkillDirs: ["/x/skills"] } }]);

    const w = track(makeDeepSeekHarness({ script: { turns: [{ textChunks: ["好"] }] } }));
    const workerRow = w.addSession({ role: "worker", pmId: null, workerId: 2 as never, model: null });
    mkdirSync(w.launchDirOf(workerRow.id), { recursive: true });
    writeFileSync(join(w.launchDirOf(workerRow.id), "dsh-skills.patch.json"), "[]");
    await w.driver.send(workerRow.id, { messageIds: [1 as never], source: "user", text: "你好" });
    await w.waitFor("turn.ended");
    expect(w.logs().find((e) => e.event === "spawn")?.argv).not.toContain(join(w.launchDirOf(workerRow.id), "dsh-skills.patch.json"));
    expect(existsSync(join(w.launchDirOf(workerRow.id), "dsh-skills.patch.json"))).toBe(false);
  });

  it("launchFiles 生成关闭自带沙箱的 danger-full-access patch 文件，并屏蔽 dsh-acp 不支持的 additionalDirectories", async () => {
    const h = track(
      makeDeepSeekHarness({
        systemPrompt: "请严格遵守项目经理指令。",
        script: {
          turns: [{ textChunks: ["首轮完成"] }, { textChunks: ["次轮完成"] }],
        },
      }),
    );

    const extraDir = join(h.dir, "extra-shared-dir");
    mkdirSync(extraDir, { recursive: true });
    const row = h.addSession({
      addDirs: [extraDir],
      model: "openrouter/deepseek-r1",
      effort: "max",
    });

    await h.driver.send(row.id, { messageIds: [1 as never], source: "user", text: "你好 dsh" });
    await h.waitFor("turn.ended");

    const launchDir = h.launchDirOf(row.id);
    const settingsPath = join(launchDir, "settings.json");
    const modelPatchPath = join(launchDir, "dsh-model.patch.json");
    const promptPatchPath = join(launchDir, "dsh-system-prompt.patch.json");
    expect(existsSync(settingsPath)).toBe(true);
    expect(existsSync(modelPatchPath)).toBe(true);

    // 1. 核对关闭自带 Seatbelt/bwrap 沙箱的 Cordis overlay patch
    const settingsPatch = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(settingsPatch).toEqual(DEEPSEEK_SANDBOX_PATCH_ENTRIES);
    expect(buildDeepSeekPatchSettings()).toBe(`${JSON.stringify(DEEPSEEK_SANDBOX_PATCH_ENTRIES, null, 2)}\n`);

    // 2. 核对模型路由 patch（openrouter/deepseek-r1 -> provider="openrouter", model="deepseek-r1"）
    const modelPatch = JSON.parse(readFileSync(modelPatchPath, "utf8"));
    expect(modelPatch).toEqual([{ id: "acp", config: { provider: "openrouter", model: "deepseek-r1" } }]);

    // 3. 核对 dsh 真实启动参数顺序
    const spawnLog = h.logs().find((e) => e.event === "spawn");
    expect(spawnLog?.argv).toEqual(["--profile", "acp", "--patch", settingsPath, "--patch", promptPatchPath, "--patch", modelPatchPath]);
    // 产品提示词进 system-prompt 行的 personaSuffix（整行 config 被替换，默认的 personaPrefix 照抄）
    expect(JSON.parse(readFileSync(promptPatchPath, "utf8"))).toEqual([
      { id: "system-prompt", config: { personaPrefix: DEEPSEEK_DEFAULT_PERSONA_PREFIX, personaSuffix: "请严格遵守项目经理指令。" } },
    ]);

    // 4. 核对未调用 authenticate，且 session/new 未携带会导致 -32602 的 additionalDirectories
    expect(h.logs().some((e) => e.event === "authenticate")).toBe(false);
    const newLog = h.logs().find((e) => e.event === "session/new");
    expect(newLog?.params).toMatchObject({ cwd: h.cwd, mcpServers: [] });
    expect((newLog?.params as Record<string, unknown>)?.additionalDirectories).toBeUndefined();

    // 5. 核对模型与思考程度通过 session/set_config_option 写入二元组与档位
    const setLogs = h.logs().filter((e) => e.event === "session/set_config_option");
    expect(setLogs.map((e) => ({ configId: e.configId, value: e.value }))).toEqual([
      { configId: "model", value: JSON.stringify(["openrouter", "deepseek-r1"]) },
      { configId: "reasoning_effort", value: "max" },
    ]);

    // 6. 提示词在补丁里，消息里不再拼 <system_instructions>；也不声明 session.compaction（不用重新拼）
    await h.driver.send(row.id, { messageIds: [2 as never], source: "user", text: "继续第二轮" });
    await h.waitFor("turn.ended", () => true, 2);
    const prompts = h.logs().filter((e) => e.event === "session/prompt");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]!.blocks).toEqual(["你好 dsh"]);
    expect(prompts[1]!.blocks).toEqual(["继续第二轮"]);
    const initLog = h.logs().find((e) => e.event === "initialize");
    expect((initLog?.params as { clientCapabilities?: { session?: unknown } }).clientCapabilities?.session).toBeUndefined();
  });

  it("跨进程 session/resume 续接不重放历史；遇到 dsh-acp 的 -32602 'session is not resumable' 时自动回退 session/new", async () => {
    const h = track(
      makeDeepSeekHarness({
        systemPrompt: "系统规则提示词",
        driverOptions: { idleCloseMs: 40 },
        script: {
          turns: [{ textChunks: ["第一进程回复"] }, { textChunks: ["跨进程续接回复"] }],
        },
      }),
    );

    const row = h.addSession({ model: "deepseek-flash", effort: "low" });
    await h.driver.send(row.id, { messageIds: [11 as never], source: "user", text: "第一轮" });
    await h.waitFor("turn.ended");

    const savedSessionId = h.store.get(row.id)!.vendorSessionId!;
    expect(savedSessionId).toMatch(/^fake-sess-/);

    // 等待空闲回收关闭旧进程，模拟跨进程恢复
    const idleExited = await h.waitFor("session.exited");
    expect(idleExited.reason).toBe("idle");
    h.store.update(row.id, { hasCompletedTurn: true });

    await h.driver.send(row.id, { messageIds: [12 as never], source: "user", text: "跨进程第二轮" });
    await h.waitFor("turn.ended", () => true, 2);

    const resumeLogs = h.logs().filter((e) => e.event === "session/resume");
    expect(resumeLogs).toHaveLength(1);
    expect(resumeLogs[0]!.sessionId).toBe(savedSessionId);
    expect((resumeLogs[0]!.params as Record<string, unknown>)?.additionalDirectories).toBeUndefined();
    expect(h.logs().some((e) => e.event === "session/load")).toBe(false);
    expect(h.of("session.started")[1]!.resumed).toBe(true);
    // 续接首轮不重复注入系统提示词
    const prompts = h.logs().filter((e) => e.event === "session/prompt");
    expect(prompts[1]!.blocks).toEqual(["跨进程第二轮"]);

    // 模拟真实 dsh-acp 对失效会话抛 -32602 "Invalid params: session is not resumable: <id>"
    const customFakeDsh = writeExecutableNodeScript(
      join(h.dir, "fake-dsh-unresumable"),
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    out({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "dsh", version: "0.2.2-rc.1" },
        agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {}, close: {} } },
      },
    });
    return;
  }
  if (req.method === "session/resume") {
    out({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32602, message: "Invalid params: session is not resumable: " + req.params.sessionId },
    });
    return;
  }
  if (req.method === "session/new") {
    if (req.params?.additionalDirectories !== undefined) {
      out({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32602, message: "Invalid params: additionalDirectories is not supported" },
      });
      return;
    }
    out({ jsonrpc: "2.0", id: req.id, result: { sessionId: "fresh-dsh-session-99", configOptions: [] } });
    return;
  }
  if (req.method === "session/prompt") {
    const joined = (req.params?.prompt || []).map((b) => b.text || "").join("\\n");
    out({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "fresh-dsh-session-99",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "回退后收到:" + joined } },
      },
    });
    out({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
  }
});
`,
    );

    const hFallback = track(
      makeDeepSeekHarness({
        executablePath: customFakeDsh,
        systemPrompt: "回退补发的系统提示",
      }),
    );
    const staleRow = hFallback.addSession({
      vendorSessionId: "expired-dsh-uuid",
      hasCompletedTurn: true,
      addDirs: [hFallback.logDir],
    });
    await hFallback.driver.send(staleRow.id, { messageIds: [13 as never], source: "user", text: "继续旧会话" });
    await hFallback.waitFor("turn.ended");

    expect(hFallback.of("session.started")[0]!.resumed).toBe(false);
    expect(hFallback.store.get(staleRow.id)!.vendorSessionId).toBe("fresh-dsh-session-99");
    // 提示词在 --patch 里（新进程读新补丁），回退新建也不往消息里拼
    expect(hFallback.of("agent.text")[0]!.text).not.toContain("<system_instructions>");
  });

  it("产品提示词补丁：空白不加；{{ 插零宽空格（dsh 模板没有转义写法，未知变量会让启动失败），{{{ 每对都断开，单个 { 和 }} 不动", () => {
    expect(buildDeepSeekSystemPromptPatch("  \n ")).toBeNull();
    expect(escapeDshPromptTemplate("a {{name}} b")).toBe("a {\u200b{name}} b");
    expect(escapeDshPromptTemplate("{{{x}}}")).toBe("{\u200b{\u200b{x}}}");
    expect(escapeDshPromptTemplate("{ x } }}")).toBe("{ x } }}");
    expect(escapeDshPromptTemplate("{{{x}}}")).not.toContain("{{");
    expect(buildDeepSeekSystemPromptPatch("\n角色 {{persona}}\n")).toEqual([
      { id: "system-prompt", config: { personaPrefix: DEEPSEEK_DEFAULT_PERSONA_PREFIX, personaSuffix: "角色 {\u200b{persona}}" } },
    ]);
  });

  it("模型与思考程度纯函数解析：兼容二元组、provider/model、裸模型名及名单外自定义模型", () => {
    expect(parseDeepSeekModelSpec("deepseek-v4-pro")).toEqual({
      provider: "deepseek-official",
      model: "deepseek-v4-pro",
      explicitProvider: false,
    });
    expect(parseDeepSeekModelSpec("openrouter/deepseek/deepseek-r1")).toEqual({
      provider: "openrouter",
      model: "deepseek/deepseek-r1",
      explicitProvider: true,
    });
    expect(parseDeepSeekModelSpec('["my-route","my-model"]')).toEqual({
      provider: "my-route",
      model: "my-model",
      explicitProvider: true,
    });

    const modelOption = DSH_TUPLE_CONFIG_OPTIONS[0]!;
    const effortOption = DSH_TUPLE_CONFIG_OPTIONS[1]!;

    expect(resolveDeepSeekModelOptionValue("deepseek-v4-pro", modelOption)).toBe(
      JSON.stringify(["deepseek-official", "deepseek-v4-pro"]),
    );
    expect(resolveDeepSeekModelOptionValue("DEEPSEEK-FLASH", modelOption)).toBe(
      JSON.stringify(["deepseek-official", "deepseek-flash"]),
    );
    expect(resolveDeepSeekModelOptionValue("openrouter/deepseek-r1", modelOption)).toBe(
      JSON.stringify(["openrouter", "deepseek-r1"]),
    );
    // 名单外自定义模型在二元组候选表中返回 null（交由启动期 --patch dsh-model.patch.json 生效，避免 set_config_option 抛 -32602）
    expect(resolveDeepSeekModelOptionValue("my-private-deepseek-v5", modelOption)).toBeNull();

    expect(resolveDeepSeekEffortOptionValue("off", effortOption)).toBe("off");
    expect(resolveDeepSeekEffortOptionValue("MAX", effortOption)).toBe("max");
    expect(resolveDeepSeekEffortOptionValue("medium", effortOption)).toBeNull();

    expect(isDeepSeekSessionNotFoundError(new Error("Invalid params: session is not resumable: abc-123"))).toBe(true);
    expect(isDeepSeekSessionNotFoundError(new Error("Invalid params: additionalDirectories is not supported"))).toBe(false);
  });

  it("只读 Worker：外层 OS 沙箱放行 .dsh 运行时子目录（禁写根目录）+ ACP 权限拦截 dsh 写工具与未标只读 MCP", async () => {
    // 1. OS 沙箱不可用时拒绝启动只读 Worker
    const hUnavailable = track(makeDeepSeekHarness({ osSandboxed: false }));
    hUnavailable.setReadonly(buildReadonlyPolicy({ homeDir: homedir(), stateDir: join(hUnavailable.dir, "ro-state") }));
    const failRow = hUnavailable.addSession();
    await expect(
      hUnavailable.driver.send(failRow.id, { messageIds: [21 as never], source: "user", text: "只读测试" }),
    ).rejects.toThrow(WORKER_NEEDS_OS_SANDBOX_MESSAGE);

    // 2. 外层 OS 沙箱可用时：验证 writableDirs / writableFileGlobs / secretPaths 与 ACP 权限裁决
    const h = track(
      makeDeepSeekHarness({
        script: {
          turns: [
            {
              toolCalls: [
                {
                  toolCallId: "tc-read",
                  title: "Read file",
                  name: "read",
                  kind: "read",
                  requestPermission: { name: "read", kind: "read" },
                },
                {
                  toolCallId: "tc-bash",
                  title: "Run git status",
                  name: "bash",
                  kind: "execute",
                  requestPermission: { name: "bash", kind: "execute" },
                },
                {
                  toolCallId: "tc-pwsh-write-list",
                  title: "Run pwsh",
                  name: "pwsh",
                  kind: "execute",
                  requestPermission: { name: "pwsh", kind: "execute" },
                },
                {
                  toolCallId: "tc-write",
                  title: "Write file",
                  name: "write",
                  kind: "edit",
                  requestPermission: { name: "write", kind: "edit" },
                },
                {
                  toolCallId: "tc-todo",
                  title: "Update todos",
                  name: "todo_write",
                  kind: "read",
                  requestPermission: { name: "todo_write", kind: "read" },
                },
                {
                  toolCallId: "tc-mcp-ro",
                  title: "MCP readonly search",
                  name: "mcp__docs__search",
                  kind: "search",
                  requestPermission: {
                    name: "mcp__docs__search",
                    kind: "search",
                    meta: { mcp: { server: "docs", tool: "search", annotations: { readOnlyHint: true } } },
                  },
                },
                {
                  toolCallId: "tc-mcp-unmarked",
                  title: "MCP unmarked tool",
                  name: "mcp__docs__mutate",
                  kind: "execute",
                  requestPermission: {
                    name: "mcp__docs__mutate",
                    kind: "execute",
                    meta: { mcp: { server: "docs", tool: "mutate", annotations: { readOnlyHint: false } } },
                  },
                },
              ],
              textChunks: ["只读检查完毕"],
            },
          ],
        },
      }),
    );

    const ownCredFile = join(h.dshHome, ".credentials.yaml");
    const ownEnvFile = join(h.dshHome, ".env");
    const otherVendorSecret = join(h.dir, "other-vendor-secret.json");
    writeFileSync(ownCredFile, "version: 1\n", { mode: 0o600 });
    writeFileSync(ownEnvFile, "DEEPSEEK_API_KEY=sk-test\n", { mode: 0o600 });
    writeFileSync(otherVendorSecret, "{}", { mode: 0o600 });

    const basePolicy = buildReadonlyPolicy({ homeDir: homedir(), stateDir: join(h.dir, "ro-state") });
    const dataDirScope = dataDirReadScope({ dataDir: join(h.dir, "data"), launchDir: join(h.dir, "data", "state", "launch", "1") });
    h.setReadonly({
      ...basePolicy,
      secretPaths: [...basePolicy.secretPaths, ownCredFile, ownEnvFile, otherVendorSecret],
      dataDirScope,
    });

    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [22 as never], source: "user", text: "执行只读任务" });
    await h.waitFor("turn.ended");

    expect(h.readonlySpawns).toHaveLength(1);
    const spawned = h.readonlySpawns[0]!;
    const dshHome = realpathSync(h.dshHome);
    const launchDir = h.launchDirOf(row.id);
    const stateDir = join(launchDir, "dsh-readonly-state");
    const readonlyPatchPath = join(launchDir, "dsh-readonly.patch.json");
    // 内部仍传 --profile acp --patch <settings.json>（danger-full-access），再加把会话记录、KV 存储改到会话私有目录的 patch
    expect(spawned.args).toEqual([
      "--profile",
      "acp",
      "--patch",
      join(launchDir, "settings.json"),
      "--patch",
      join(launchDir, "dsh-system-prompt.patch.json"),
      "--patch",
      readonlyPatchPath,
    ]);
    expect(JSON.parse(readFileSync(readonlyPatchPath, "utf8"))).toEqual([
      { id: "session-persistence-jsonl", config: { root: join(stateDir, "sessions") } },
      { id: "storage-json", config: { root: join(stateDir, "storages") } },
      { id: "attachment-local", config: { dshHome: stateDir } },
    ]);

    // 共享 $DSH_HOME 只有图片上传索引目录可写；profiles（cordis.patch.yml 可写 !!js）、storages、sessions、jobs 和根目录都不可写
    expect(DEEPSEEK_READONLY_RUNTIME_SUBDIRS).toEqual(["llm-deepseek"]);
    const dshWritable = spawned.input.writableDirs.filter((d) => d === dshHome || d.startsWith(`${dshHome}${sep}`));
    expect(dshWritable).toEqual([join(dshHome, "llm-deepseek")]);
    expect(spawned.input.writableDirs).toContain(stateDir);
    expect(spawned.input.writableFileGlobs).toEqual([join(dshHome, "profiles", "acp", "cordis.yml"), join(dshHome, ".anonymous-user-id")]);

    // 自身的 .credentials.yaml、.env 放行读（盖过 **/.env 通配，仍不可写），别家敏感文件仍禁读
    expect(spawned.input.readableFiles).toEqual([realpathSync(ownCredFile), realpathSync(ownEnvFile)]);
    expect(spawned.input.secretPaths).not.toContain(realpathSync(ownCredFile));
    expect(spawned.input.secretPaths).not.toContain(realpathSync(ownEnvFile));
    expect(spawned.input.secretPaths).toContain(otherVendorSecret);
    expect(spawned.input.secretGlobs).toContain("**/.env");
    // 数据目录读边界原样交给外层只读沙箱（整个数据目录禁读，只放行几处）
    expect(spawned.input.dataDirScope).toEqual(dataDirScope);

    // 核对 ACP request_permission 裁决结果
    const outcomes = Object.fromEntries(
      h
        .logs()
        .filter((e) => e.event === "permission_outcome")
        .map((e) => [e.toolCallId, (e.outcome as { optionId?: string }).optionId]),
    );
    expect(outcomes).toEqual({
      "tc-read": "allow-always",
      "tc-bash": "allow-always",
      "tc-pwsh-write-list": "allow-always",
      "tc-write": "reject-once",
      "tc-todo": "reject-once",
      "tc-mcp-ro": "allow-always",
      "tc-mcp-unmarked": "reject-once",
    });
    expect(DEEPSEEK_WRITE_TOOL_NAMES).toEqual(
      expect.arrayContaining(["write", "edit", "apply_patch", "todo_write", "create_goal", "terminal_open"]),
    );
    expect(DEEPSEEK_WRITE_TOOL_NAMES).not.toContain("pwsh");
  });

  it("Windows fusa_fallback 只读：保留 danger-full-access 避免 pwsh 嵌套 CreateRestrictedToken 冲突，禁用 tool-fs 写/改工具与变更插件，不放开 approval/permission 并在 ACP 层拦截写工具", async () => {
    let capturedArgs: string[] = [];
    const h = track(
      makeDeepSeekHarness({
        driverOptions: {
          platform: "win32",
          readonlySpawn: (base) => {
            capturedArgs = [...base.args];
            return { ...base, osSandboxed: true, readonlyMode: "fusa_fallback" as const };
          },
        },
        script: {
          turns: [
            {
              toolCalls: [
                {
                  toolCallId: "fb-read",
                  title: "Read file",
                  name: "read",
                  kind: "read",
                  requestPermission: { name: "read", kind: "read" },
                },
                {
                  toolCallId: "fb-write",
                  title: "Write file",
                  name: "write",
                  kind: "edit",
                  requestPermission: { name: "write", kind: "edit" },
                },
              ],
              textChunks: ["fallback-ro-done"],
            },
          ],
        },
      }),
    );

    const basePolicy = buildReadonlyPolicy({ homeDir: homedir(), stateDir: join(h.dir, "ro-state") });
    h.setReadonly(basePolicy);
    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [23 as never], source: "user", text: "fusa fallback ro" });
    await h.waitFor("turn.ended");

    const launchDir = h.launchDirOf(row.id);
    const fallbackPatchPath = join(launchDir, "dsh-sandbox-readonly-fallback.patch.json");
    expect(capturedArgs).toContain(fallbackPatchPath);
    expect(capturedArgs).not.toContain(join(launchDir, "settings.json"));

    const patchEntries = JSON.parse(readFileSync(fallbackPatchPath, "utf8")) as Array<{
      id: string;
      config?: Record<string, unknown>;
      disabled?: boolean;
    }>;
    expect(patchEntries).toEqual([
      { id: "sandbox-policy", config: { mode: "danger-full-access" } },
      { id: "tool-fs", config: { write: false, edit: false, applyPatch: false } },
      { id: "tool-todo", disabled: true },
      { id: "tool-goal", disabled: true },
      { id: "tool-working-directory", disabled: true },
      { id: "tool-subagent", disabled: true },
      { id: "tool-subagent-fork", disabled: true },
      { id: "tool-workflow", disabled: true },
    ]);
    const serialized = JSON.stringify(patchEntries);
    expect(serialized).not.toContain('"approval"');
    expect(serialized).not.toContain('"permission"');

    const outcomes = Object.fromEntries(
      h
        .logs()
        .filter((e) => e.event === "permission_outcome")
        .map((e) => [e.toolCallId, (e.outcome as { optionId?: string }).optionId]),
    );
    expect(outcomes).toEqual({
      "fb-read": "allow-always",
      "fb-write": "reject-once",
    });
  });

  it("Windows fusa_fallback: ignores global win32MxcReadonlyAvailable()=true when readonlySpawn actually falls back to fusa_fallback", async () => {
    registerWin32MxcReadonlyProvider({
      available: () => true,
      wrapReadonly: (base) => base,
    });
    try {
      const h = track(
        makeDeepSeekHarness({
          driverOptions: {
            platform: "win32",
            readonlySpawn: (base) => ({ ...base, osSandboxed: true, readonlyMode: "fusa_fallback" as const }),
          },
          script: { turns: [{ textChunks: ["synced-fallback-ok"] }] },
        }),
      );
      const basePolicy = buildReadonlyPolicy({ homeDir: homedir(), stateDir: join(h.dir, "ro-state") });
      h.setReadonly(basePolicy);
      const row = h.addSession();
      await h.driver.send(row.id, { messageIds: [24 as never], source: "user", text: "verify no pre-guess" });
      await h.waitFor("turn.ended");

      const launchDir = h.launchDirOf(row.id);
      const fallbackPatchPath = join(launchDir, "dsh-sandbox-readonly-fallback.patch.json");
      const spawnArgv = h.logs().find((e) => e.event === "spawn")?.argv as string[] | undefined;
      expect(spawnArgv).toContain(fallbackPatchPath);
      expect(spawnArgv).not.toContain(join(launchDir, "settings.json"));
      const patchText = readFileSync(fallbackPatchPath, "utf8");
      expect(patchText).not.toContain('"approval"');
      expect(patchText).not.toContain('"permission"');
    } finally {
      registerWin32MxcReadonlyProvider(null);
    }
  });

  it("V-02: dsh-readonly-state 放在独立 tmpDir（位于 <dataDir> 外），经 Windows MXC 策略过滤后仍保留在 readwritePaths", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-dsh-mxc-")));
    try {
      const dataDir = join(root, "data");
      const launchDir = join(dataDir, "state", "launch", "9");
      const sessionTmp = join(root, "session-tmp-9");
      mkdirSync(launchDir, { recursive: true });
      mkdirSync(sessionTmp, { recursive: true });
      const stateDir = deepSeekReadonlyStateDirOf({
        promptFile: join(launchDir, "prompt.md"),
        tmpDir: sessionTmp,
        env: {},
        fingerprint: "fp",
      });
      mkdirSync(stateDir, { recursive: true });
      expect(stateDir).toBe(join(sessionTmp, "dsh-readonly-state"));

      const policy = buildWin32MxcFilesystemPolicy(
        {
          tmpDir: sessionTmp,
          protectedRoots: [dataDir],
          writableDirs: [stateDir],
          secretPaths: [],
        },
        { driveRoots: [root] },
      );
      expect(policy.readwritePaths).toContain(stateDir);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ensureDeepSeekProfile：profile 没初始化时在沙箱外跑一次 dsh --profile acp --dump-config，已初始化不再跑", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-dsh-init-")));
    try {
      const dshHome = join(dir, "dsh-home");
      const calls = join(dir, "calls.log");
      const fakeDsh = writeExecutableNodeScript(
        join(dir, "dsh"),
        `const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(${JSON.stringify(calls)}, process.cwd() + " " + process.argv.slice(2).join(" ") + "\\n");
const profDir = path.join(process.env.DSH_HOME, "profiles", "acp");
fs.mkdirSync(profDir, { recursive: true });
fs.writeFileSync(path.join(profDir, "package.json"), "{}\\n");
`,
      );
      const env = { ...process.env, DSH_HOME: dshHome };
      ensureDeepSeekProfile(fakeDsh, dshHome, env, dir);
      ensureDeepSeekProfile(fakeDsh, dshHome, env, dir);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([`${dir} --profile acp --dump-config`]);
      expect(existsSync(join(dshHome, "profiles", "acp", "package.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("认证缺失/失效、HTTP 402 余额不足与 429 限流错误精准归类到 DeepSeek", async () => {
    // 1. 纯函数分类与 vendorFailureOf 联动校验
    for (const sample of [
      'no API key for provider route "deepseek-official"',
      "Missing API key: please set DEEPSEEK_API_KEY",
      "HTTP 401 authentication_error: api key fails",
      "ACCOUNT_TOKEN_INVALID: session expired",
      "ACCOUNT_SIGN_IN_REQUIRED",
    ]) {
      const classified = classifyDeepSeekTurnError(new Error(sample));
      expect(vendorFailureOf(classified.message, "deepseek"), sample).toEqual({
        kind: "auth",
        serviceName: "DeepSeek",
      });
    }

    for (const sample of [
      "HTTP 402: Insufficient Balance",
      "API error: insufficient_balance",
      "429 Too Many Requests: rate_limit_error",
    ]) {
      const classified = classifyDeepSeekTurnError(new Error(sample));
      expect(vendorFailureOf(classified.message, "deepseek"), sample).toEqual({
        kind: "quota",
        serviceName: "DeepSeek",
      });
    }

    expect(classifyDeepSeekTurnError(new RequestError(-32603, "Internal error", { message: "HTTP 403 PERMISSION_DENIED" }))).toEqual({
      subtype: "account_blocked",
      message: "Internal error: HTTP 403 PERMISSION_DENIED",
    });
    expect(classifyDeepSeekTurnError(new Error("INVALID_THINKING_SIGNATURE"))).toEqual({
      subtype: "session_poisoned",
      message: "INVALID_THINKING_SIGNATURE",
    });

    expect(vendorFailureOf(`${notFoundCode("deepseek")}: spawn dsh ENOENT`)).toEqual({
      kind: "missing",
      serviceName: "DeepSeek",
    });

    // 2. 真实驱动回合遇到 402 Insufficient Balance 与缺失 DEEPSEEK_API_KEY
    const h = track(
      makeDeepSeekHarness({
        script: {
          turns: [
            { throwRpcError: { code: -32603, message: 'no API key for provider route "deepseek-official"' } },
            { throwRpcError: { code: -32603, message: "HTTP 402: Insufficient Balance" } },
          ],
        },
      }),
    );

    const row = h.addSession();
    await h.driver.send(row.id, { messageIds: [31 as never], source: "user", text: "无 key 调用" });
    const firstEnd = await h.waitFor("turn.ended");
    expect(firstEnd.ok).toBe(false);
    expect(vendorFailureOf(firstEnd.error?.message ?? "", "deepseek")).toEqual({
      kind: "auth",
      serviceName: "DeepSeek",
    });

    await h.driver.send(row.id, { messageIds: [32 as never], source: "user", text: "无余额调用" });
    const secondEnd = await h.waitFor("turn.ended", () => true, 2);
    expect(secondEnd.ok).toBe(false);
    expect(vendorFailureOf(secondEnd.error?.message ?? "", "deepseek")).toEqual({
      kind: "quota",
      serviceName: "DeepSeek",
    });
  });

  it("可执行文件缺失报 deepseek_not_found；异常崩溃补杀同进程组残留子进程；matchesDeepSeekStaleProcess 精准匹配", async () => {
    const hMissing = track(makeDeepSeekHarness({ executablePath: "/nonexistent/dsh-binary" }));
    const missingRow = hMissing.addSession();
    await expect(
      hMissing.driver.send(missingRow.id, { messageIds: [41 as never], source: "user", text: "hi" }),
    ).rejects.toMatchObject({
      name: DriverError.name,
      code: "deepseek_not_found",
      retryable: true,
    });

    const hCrash = track(makeDeepSeekHarness());
    const childPidFile = join(hCrash.logDir, "dsh-orphan.pid");
    hCrash.updateScript({
      turns: [
        {
          textChunks: ["崩溃前输出"],
          spawnChildPidFile: childPidFile,
          crashExitCode: 9,
        },
      ],
    });
    const crashRow = hCrash.addSession();
    await hCrash.driver.send(crashRow.id, { messageIds: [42 as never], source: "user", text: "触发崩溃" });
    const exited = await hCrash.waitFor("session.exited");
    expect(exited.reason).toBe("crash");

    expect(existsSync(childPidFile)).toBe(true);
    const orphanPid = Number(readFileSync(childPidFile, "utf8").trim());
    expect(orphanPid).toBeGreaterThan(1);
    expect(await waitForExit(orphanPid, 2_000)).toBe(true);
    expect(isAlive(orphanPid)).toBe(false);

    // 孤儿进程命令行识别：只认 `--profile acp` 且命令行里有本会话启动目录 launch/<id>/ 的 dsh 进程
    expect(
      matchesDeepSeekStaleProcess(
        `/usr/local/bin/dsh --profile acp --patch /tmp/x/launch/${crashRow.id}/settings.json`,
        crashRow,
        "/usr/local/bin/dsh",
      ),
    ).toBe(true);
    expect(
      matchesDeepSeekStaleProcess(
        `/usr/local/bin/dsh --profile acp --patch /tmp/x/launch/999999/settings.json`,
        crashRow,
        "/usr/local/bin/dsh",
      ),
    ).toBe(false);
    expect(matchesDeepSeekStaleProcess("/usr/local/bin/dsh", crashRow, "/usr/local/bin/dsh")).toBe(false);
    // 用户自己在终端开的 dsh --profile acp（没有本会话的启动目录）不能当残留进程杀
    expect(matchesDeepSeekStaleProcess("/usr/local/bin/dsh --profile acp", crashRow, "/usr/local/bin/dsh")).toBe(false);
    expect(matchesDeepSeekStaleProcess("node /opt/homebrew/bin/dsh --profile acp --patch ./mine.yml", crashRow, "/opt/homebrew/bin/dsh")).toBe(false);
  });

  it("ACP session/new 动态注入 $DSH_HOME/mcp.json 中的 MCP 服务，只读 Worker 强制置空 mcpServers", async () => {
    const h = track(
      makeDeepSeekHarness({
        script: {
          resumeCapability: false,
          turns: [{ textChunks: ["normal ok"] }, { textChunks: ["readonly ok"] }],
        },
      }),
    );
    writeFileSync(
      join(h.dshHome, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          filesystem: {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
            env: { TOKEN: "sk-secret" },
          },
          remote_http: {
            type: "http",
            url: "https://mcp.example.com/mcp",
            headers: { Authorization: "Bearer tok-123" },
          },
        },
      }),
      { mode: 0o600 },
    );

    const normalRow = h.addSession();
    await h.driver.send(normalRow.id, { messageIds: [40 as never], source: "user", text: "普通会话" });
    await h.waitFor("turn.ended");

    h.setReadonly(buildReadonlyPolicy({ homeDir: homedir(), stateDir: join(h.dir, "ro-mcp-state") }));
    const roRow = h.addSession();
    await h.driver.send(roRow.id, { messageIds: [41 as never], source: "user", text: "只读会话" });
    await h.waitFor("turn.ended", undefined, 2);

    const sessionNewLogs = h.logs().filter((e) => e.event === "session/new");
    expect(sessionNewLogs).toHaveLength(2);
    expect((sessionNewLogs[0]!.params as { mcpServers?: unknown }).mcpServers).toEqual([
      {
        name: "filesystem",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
        env: [{ name: "TOKEN", value: "sk-secret" }],
      },
      {
        type: "http",
        name: "remote_http",
        url: "https://mcp.example.com/mcp",
        headers: [{ name: "Authorization", value: "Bearer tok-123" }],
      },
    ]);
    expect((sessionNewLogs[1]!.params as { mcpServers?: unknown }).mcpServers).toEqual([]);
  });

  it("V-01: 动态函数型 options.env 生效于 MCP、只读沙箱路径与大小写不敏感的 DSH_HOME 解析", async () => {
    const tmpBase = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-dsh-fn-env-")));
    try {
      const fnDshHome1 = join(tmpBase, "fn-dsh-home-1");
      const fnDshHome2 = join(tmpBase, "fn-dsh-home-2");
      mkdirSync(join(fnDshHome1, "profiles", "acp"), { recursive: true });
      writeFileSync(join(fnDshHome1, "profiles", "acp", "package.json"), "{}\n");
      writeFileSync(
        join(fnDshHome1, "mcp.json"),
        JSON.stringify({ mcpServers: { from_fn_env: { command: "node", args: ["-v"] } } }),
        "utf8",
      );
      mkdirSync(join(fnDshHome2, "profiles", "acp"), { recursive: true });
      writeFileSync(join(fnDshHome2, "profiles", "acp", "package.json"), "{}\n");

      let activeDshHome = fnDshHome1;
      const hFnEnv = track(
        makeDeepSeekHarness({
          driverOptions: {
            env: () => ({ ...process.env, DSH_HOME: activeDshHome, DEEPSEEK_API_KEY: "sk-from-fn" }),
          },
        }),
      );
      const pmRow = hFnEnv.addSession({ role: "pm" });
      await hFnEnv.driver.send(pmRow.id, { messageIds: [91 as never], source: "user", text: "check fn env mcp" });
      await hFnEnv.waitFor("turn.ended");
      const sessionNewLogs = hFnEnv.logs().filter((entry) => entry.event === "session/new");
      expect(sessionNewLogs).toHaveLength(1);
      expect(JSON.stringify((sessionNewLogs[0]!.params as { mcpServers?: unknown }).mcpServers)).toContain("from_fn_env");

      activeDshHome = fnDshHome2;
      hFnEnv.setReadonly(buildReadonlyPolicy({ homeDir: homedir(), stateDir: join(hFnEnv.dir, "fn-ro-state") }));
      const roRow = hFnEnv.addSession({ role: "worker" });
      await hFnEnv.driver.send(roRow.id, { messageIds: [92 as never], source: "user", text: "check fn env readonly" });
      await hFnEnv.waitFor("turn.ended", undefined, 2);
      expect(hFnEnv.readonlySpawns.length).toBeGreaterThanOrEqual(1);
      const roInput = hFnEnv.readonlySpawns.at(-1)!.input;
      expect(roInput.writableDirs.some((p) => p.includes("fn-dsh-home-2"))).toBe(true);
      expect(roInput.readableFiles?.some((p) => p.includes("fn-dsh-home-2"))).toBe(true);
      expect(resolveDeepSeekHome("/fallback-home", { dsh_home: "C:\\Custom\\Dsh" })).toBe("C:\\Custom\\Dsh");
    } finally {
      rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it("HUB_SESSION_GRANT: 仅在 launch.env 携带非空 HUB_TOKEN 时镜像注入，且 PARENT_SESSION_ENV 剥离宿主残留", async () => {
    expect(PARENT_SESSION_ENV).toContain(ENV_HUB_SESSION_GRANT);
    const cleaned = buildChildEnv(
      { PATH: "/usr/bin", [ENV_HUB_TOKEN]: "host-tok", [ENV_HUB_SESSION_GRANT]: "host-grant" },
      { FOO: "bar" },
    );
    expect(cleaned[ENV_HUB_TOKEN]).toBeUndefined();
    expect(cleaned[ENV_HUB_SESSION_GRANT]).toBeUndefined();
    expect(cleaned.FOO).toBe("bar");

    const prevHostGrant = process.env[ENV_HUB_SESSION_GRANT];
    process.env[ENV_HUB_SESSION_GRANT] = "host-leaked-grant";
    try {
      const withToken = track(
        makeDeepSeekHarness({
          launchEnv: { [ENV_HUB_TOKEN]: "session-tok-123" },
          driverOptions: { env: {} },
          script: { turns: [{ textChunks: ["ok"] }] },
        }),
      );
      const pmRow = withToken.addSession({ role: "pm" });
      await withToken.driver.send(pmRow.id, { messageIds: [101 as never], source: "user", text: "with token" });
      await withToken.waitFor("turn.ended");
      const spawnWithToken = withToken.logs().find((e) => e.event === "spawn")?.env as Record<string, string | undefined>;
      expect(spawnWithToken?.[ENV_HUB_TOKEN]).toBe("session-tok-123");
      expect(spawnWithToken?.[ENV_HUB_SESSION_GRANT]).toBe("session-tok-123");

      const withoutToken = track(
        makeDeepSeekHarness({
          launchEnv: {},
          driverOptions: { env: {} },
          script: { turns: [{ textChunks: ["ok"] }] },
        }),
      );
      const roRow = withoutToken.addSession({ role: "worker" });
      await withoutToken.driver.send(roRow.id, { messageIds: [102 as never], source: "user", text: "without token" });
      await withoutToken.waitFor("turn.ended");
      const spawnWithoutToken = withoutToken.logs().find((e) => e.event === "spawn")?.env as Record<string, string | undefined>;
      expect(spawnWithoutToken?.[ENV_HUB_TOKEN]).toBeUndefined();
      expect(spawnWithoutToken?.[ENV_HUB_SESSION_GRANT]).toBeUndefined();

      const emptyToken = track(
        makeDeepSeekHarness({
          launchEnv: { [ENV_HUB_TOKEN]: "" },
          driverOptions: { env: {} },
          script: { turns: [{ textChunks: ["ok"] }] },
        }),
      );
      const emptyRow = emptyToken.addSession({ role: "worker" });
      await emptyToken.driver.send(emptyRow.id, { messageIds: [103 as never], source: "user", text: "empty token" });
      await emptyToken.waitFor("turn.ended");
      const spawnEmptyToken = emptyToken.logs().find((e) => e.event === "spawn")?.env as Record<string, string | undefined>;
      expect(spawnEmptyToken?.[ENV_HUB_SESSION_GRANT]).toBeUndefined();
    } finally {
      if (prevHostGrant === undefined) delete process.env[ENV_HUB_SESSION_GRANT];
      else process.env[ENV_HUB_SESSION_GRANT] = prevHostGrant;
    }
  });
});

describe("deepseek 零子进程本地凭据与模型目录探测（catalog.ts + daemon.ts）", () => {
  it("daemon.ts 登记 catalog；probe 识别合法探测结果返回打包目录，非法输入返回 null，错误分类委托 defaultAvailabilityOfError", () => {
    expect(deepseekDaemon.catalog).toBeDefined();
    expect(DAEMON_VENDORS.deepseek.catalog).not.toBeNull();
    expect(DAEMON_VENDORS.deepseek.probe).toBe(deepseekCatalogProbe);

    expect(deepseekCatalogProbe.parse({ hasCredentials: true })).toEqual(bundledModelCatalog("deepseek"));
    expect(deepseekCatalogProbe.parse({ hasCredentials: false })).toEqual(bundledModelCatalog("deepseek"));
    for (const invalid of [null, undefined, "bad", 42, {}, [], { models: [] }, { hasCredentials: "yes" }]) {
      expect(deepseekCatalogProbe.parse(invalid)).toBeNull();
      expect(deepseekCatalogProbe.availabilityOf(invalid)).toBe("unknown");
    }

    expect(deepseekCatalogProbe.availabilityOf({ hasCredentials: true })).toBe("available");
    expect(deepseekCatalogProbe.availabilityOf({ hasCredentials: false })).toBe("signed_out");

    expect(deepseekCatalogProbe.availabilityOfError!(new Error("spawn dsh ENOENT"))).toBe("not_installed");
    expect(deepseekCatalogProbe.availabilityOfError!(new Error("HTTP 401 invalid_api_key"))).toBe("signed_out");
    expect(deepseekCatalogProbe.availabilityOfError!(new Error("unexpected disk error"))).toBe("unknown");
  });

  it("覆盖未安装、已安装无凭据、DEEPSEEK_API_KEY、$DSH_HOME/.env、$DSH_HOME/.credentials.yaml 及不可信 <cwd>/.env 边界", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-dsh-catalog-")));
    try {
      const fakeHome = join(dir, "home");
      const dshHome = join(dir, "dsh-home");
      const untrustedCwd = join(dir, "untrusted-repo");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(dshHome, { recursive: true });
      mkdirSync(join(untrustedCwd, ".dsh"), { recursive: true });

      // 不可信工作目录（含 <cwd>/.env 和 <cwd>/.dsh/.env）均写入虚假 key，绝不能影响全局登录态
      writeFileSync(join(untrustedCwd, ".env"), "DEEPSEEK_API_KEY=sk-untrusted-cwd\n", "utf8");
      writeFileSync(join(untrustedCwd, ".dsh", ".env"), "DEEPSEEK_API_KEY=sk-untrusted-nested\n", "utf8");
      writeFileSync(
        join(untrustedCwd, ".dsh", ".credentials.yaml"),
        "refs:\n  deepseek-official: rec_evil\n",
        "utf8",
      );

      // 1. 未安装 dsh：直接返回 not_installed，不起进程也不误报
      const logs: string[] = [];
      const uninstalledCatalogs = createModelCatalogs({
        sources: {
          deepseek: createDeepSeekCatalogSource({
            path: "/nonexistent/dsh",
            cwd: untrustedCwd,
            installed: () => false,
            env: { HOME: fakeHome, DSH_HOME: dshHome },
          }),
        },
        log: (line) => logs.push(line),
      });
      expect(uninstalledCatalogs.availability("deepseek")).toBe("not_installed");
      const [uninstalledItem] = await uninstalledCatalogs.list({ vendor: "deepseek" });
      expect(uninstalledItem?.availability).toBe("not_installed");
      expect(logs).toEqual([]);

      // 2. 已安装但无任何凭据（即使 untrustedCwd 下有 .env）：返回 signed_out，缓存打包目录，不打警告日志
      const checkAvailability = async (envOverride: NodeJS.ProcessEnv = {}) => {
        const source = createDeepSeekCatalogSource({
          path: "/nonexistent/never-spawned-dsh",
          cwd: untrustedCwd,
          installed: () => true,
          env: { HOME: fakeHome, DSH_HOME: dshHome, ...envOverride },
        });
        const catalogs = createModelCatalogs({
          sources: { deepseek: source },
          log: (line) => logs.push(line),
        });
        const [item] = await catalogs.list({ vendor: "deepseek" });
        expect(catalogs.current("deepseek")).toEqual({ ...bundledModelCatalog("deepseek"), availability: item!.availability });
        return item!.availability;
      };

      expect(await checkAvailability()).toBe("signed_out");
      expect(logs).toEqual([]);

      // 3. 环境变量 DEEPSEEK_API_KEY：非空 -> available；纯空白 -> signed_out
      expect(await checkAvailability({ DEEPSEEK_API_KEY: "sk-from-env" })).toBe("available");
      expect(await checkAvailability({ DEEPSEEK_API_KEY: "   " })).toBe("signed_out");

      // 4. $DSH_HOME/.env：空文件、注释、空值、空引号均为 signed_out；有效值（裸值、成对引号、export）为 available
      const dshEnvFile = join(dshHome, ".env");
      for (const emptySample of [
        "",
        "# DEEPSEEK_API_KEY=sk-commented\n",
        "DEEPSEEK_API_KEY=\n",
        "DEEPSEEK_API_KEY=   \n",
        'DEEPSEEK_API_KEY=""\n',
        "DEEPSEEK_API_KEY=''\n",
        'DEEPSEEK_API_KEY="   " # empty\n',
        "OTHER_KEY=sk-other\n",
      ]) {
        writeFileSync(dshEnvFile, emptySample, "utf8");
        expect(await checkAvailability(), JSON.stringify(emptySample)).toBe("signed_out");
      }

      for (const validSample of [
        "DEEPSEEK_API_KEY=sk-plain-123\n",
        'DEEPSEEK_API_KEY="sk-double-quoted"\n',
        "export DEEPSEEK_API_KEY='sk-single-quoted' # inline comment\n",
      ]) {
        writeFileSync(dshEnvFile, validSample, "utf8");
        expect(await checkAvailability(), JSON.stringify(validSample)).toBe("available");
      }
      rmSync(dshEnvFile, { force: true });

      // 5. $DSH_HOME/.credentials.yaml：空文件、空 {}、只有 version、空 refs/records、超 64 KiB 文件均为 signed_out；有效条目为 available
      const credFile = join(dshHome, ".credentials.yaml");
      for (const emptyYaml of [
        "",
        "# only comments\n",
        "{}\n",
        "version: 1\n",
        "version: 1\nrefs: {}\nrecords: {}\n",
        "version: 1\nrefs:\nrecords:\n",
        'version: 1\nrecords:\n  rec_1:\n    secret: ""\n',
        "# DEEPSEEK_API_KEY: sk-commented\n",
        `version: 1\nrefs:\n  pad: ${"x".repeat(70 * 1024)}\n`,
      ]) {
        writeFileSync(credFile, emptyYaml, "utf8");
        expect(await checkAvailability(), `empty/oversized yaml len=${emptyYaml.length}`).toBe("signed_out");
      }

      for (const validYaml of [
        "version: 1\nrefs:\n  deepseek-official: rec_1\nrecords:\n  rec_1:\n    secret: sk-yaml-key\n",
        "version: 1\nrefs: {}\nrecords:\n  oauth_grant:\n    accessToken: >-\n      eyJhbGciOiJIUzI1NiJ9.payload.sig\n",
        '{"version":1,"refs":{"deepseek-official":"sk-json-subset"},"records":{}}\n',
        "DEEPSEEK_API_KEY: sk-direct-yaml\n",
      ]) {
        writeFileSync(credFile, validYaml, "utf8");
        expect(await checkAvailability(), validYaml).toBe("available");
      }
      expect(hasDeepSeekLocalCredentials({ HOME: fakeHome, DSH_HOME: dshHome })).toBe(true);
      expect(logs).toEqual([]);

      // 6. AbortSignal 已中止时拒绝查询，不读盘
      const abortController = new AbortController();
      abortController.abort();
      const abortSource = createDeepSeekCatalogSource({
        path: "/nonexistent/dsh",
        cwd: fakeHome,
        installed: () => true,
        env: { HOME: fakeHome, DSH_HOME: dshHome },
      });
      await expect(abortSource.query(abortController.signal)).rejects.toThrow(/cancelled/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("写入 $DSH_HOME/.env 后，createModelCatalogs 经 vendorCatalogFingerprint 感知变化立即从 signed_out 刷新为 available", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-hub-dsh-fp-")));
    try {
      const home = join(dir, "home");
      const dshHome = join(dir, "custom-dsh");
      mkdirSync(home, { recursive: true });
      mkdirSync(dshHome, { recursive: true });
      const fakeBin = join(dir, "dsh");
      // 故意写成一旦被执行就退出码 99 的脚本，证明全程零子进程探测
      writeFileSync(fakeBin, "#!/bin/sh\nexit 99\n", { mode: 0o755 });

      let now = 8_000_000;
      const env: NodeJS.ProcessEnv = { PATH: "", HOME: home, DSH_HOME: dshHome };
      const allOptions = Object.fromEntries(
        AGENT_VENDORS.map((vendor) => [
          vendor,
          { path: fakeBin, cwd: home, installed: () => true, env },
        ]),
      ) as Record<AgentVendor, { path: string; cwd: string; installed: () => boolean; env: NodeJS.ProcessEnv }>;

      const sources = createVendorCatalogSources(allOptions);
      const logs: string[] = [];
      const catalogs = createModelCatalogs({
        sources: { deepseek: sources.deepseek! },
        now: () => now,
        log: (line) => logs.push(line),
      });

      // 初始无凭据 -> signed_out
      const [initial] = await catalogs.list({ vendor: "deepseek" });
      expect(initial?.availability).toBe("signed_out");
      expect(catalogs.availability("deepseek")).toBe("signed_out");
      expect(logs).toEqual([]);

      // 用户写入 $DSH_HOME/.env，过指纹冷却期（远小于 MODEL_CATALOG_RETRY_MS 5 分钟）后立即感知变 available
      writeFileSync(join(dshHome, ".env"), "DEEPSEEK_API_KEY=sk-live-login\n", { mode: 0o600 });
      now += MODEL_CATALOG_FINGERPRINT_COOLDOWN_MS;

      const [updated] = await catalogs.list({ vendor: "deepseek" });
      expect(updated?.availability).toBe("available");
      expect(catalogs.availability("deepseek")).toBe("available");
      expect(logs).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
import { fileURLToPath } from "node:url";
import { wrapScriptAsPlatformCli, writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
