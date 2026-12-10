import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RequestPermissionRequest, SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readJsonLog } from "../../../test/append-log.ts";
import { MemorySessionStore } from "../../daemon/driver/test-helpers.ts";
import { registerWin32MxcReadonlyProvider, type ReadonlySandboxInput } from "../../daemon/driver/write-scope.ts";
import { EMPTY_TOKEN_USAGE, buildReadonlyPolicy, type AgentSessionRow, type Driver, type DriverEvent, type ReadonlyPolicy } from "../../shared/index.ts";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "../_common/acp/fixtures/fake-acp-agent.ts";
import { decideAcpPermission, type AcpDriverOptions } from "../_common/acp/index.ts";
import { kimiCatalogProbe, parseKimiCatalog, readKimiCatalogRaw } from "./catalog.ts";
import { KIMI_BUILTIN_COMMANDS, createKimiComposer } from "./composer.ts";
import kimiDaemon from "./daemon.ts";
import {
  KIMI_WRITE_TOOL_NAMES,
  classifyKimiTurnEnded,
  createKimiDriver,
  createKimiPromptOutcomeWatch,
  decideKimiPermission,
  kimiProjectMcpFiles,
  prepareKimiReadonlyFallbackHome,
  readKimiTurnEnded,
  resolveKimiModelValue,
  resolveKimiToolKind,
} from "./driver.ts";
import * as kimiPaths from "./paths.ts";
import { kimiSetupAdapter } from "./setup.ts";
import kimiSpec from "./spec.ts";
import { kimiSyncAdapter } from "./sync.ts";

const FAKE_ACP_AGENT = join(dirname(fileURLToPath(import.meta.url)), "..", "_common", "acp", "fixtures", "fake-acp-agent.ts");
const SESSION_ID = "session_06abd65a-ab8c-4f7a-a504-9b105fc7cd0d";

// Records trimmed from Kimi Code 2.7.1 wire.jsonl.
const failedTurn = (turnId: number, code = "provider.rate_limit") =>
  `${JSON.stringify({ type: "turn.ended", agentId: "main", turnId, reason: "failed", error: { code, message: "upstream limited", retryable: true } })}\n`;
const completedTurn = (turnId: number) => `${JSON.stringify({ type: "turn.ended", agentId: "main", turnId, reason: "completed" })}\n`;

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kimi-test-")));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function wirePath(home: string, sessionId = SESSION_ID): string {
  const agentDir = join(home, "sessions", "wd_proj_1", sessionId, "agents", "main");
  mkdirSync(agentDir, { recursive: true });
  return join(agentDir, "wire.jsonl");
}

function fakeSecrets() {
  const stored: Record<string, string> = {};
  return {
    stored,
    keys: () => Object.keys(stored),
    has: (_v: string, name: string) => name in stored,
    getEnv: () => stored,
    set: (_v: string, entries: Readonly<Record<string, string>>) => Object.assign(stored, entries),
    remove: () => {
      for (const k of Object.keys(stored)) delete stored[k];
    },
    fingerprint: () => "0",
  };
}

describe("kimi spec and paths", () => {
  it("uses the kimi binary, ~/.kimi-code home, and KIMI_CODE_HOME override", () => {
    expect(kimiSpec.label).toBe("Kimi Code");
    expect(kimiSpec.cli.command).toBe("kimi");
    expect(kimiSpec.home.configHome).toEqual({ rel: ".kimi-code", env: "KIMI_CODE_HOME" });
    expect(kimiPaths.resolveKimiHome("/u", {})).toBe("/u/.kimi-code");
    expect(kimiPaths.resolveKimiHome("/u", { KIMI_CODE_HOME: "/elsewhere" })).toBe("/elsewhere");
    const join = (...parts: string[]) => parts.join("/");
    expect(kimiPaths.fallbackPaths!({ userHome: "/u", platform: "linux", linuxInstallDirs: [], join })[0]).toBe("/u/.kimi-code/bin/kimi");
    expect(kimiSpec.models.shortName?.("kimi-code/k3")).toBe("Kimi K3");
    expect(kimiSpec.models.shortName?.("kimi-k3.1-pro")).toBe("Kimi K3.1 Pro");
  });
});

describe("kimi project MCP files", () => {
  it("covers the cwd override file plus the git root .mcp.json Kimi loads in trusted workspaces", () => {
    const cwd = join(dir, "repo", "pkg");
    mkdirSync(join(dir, "repo", ".git"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    expect(kimiProjectMcpFiles(cwd)).toEqual([join(cwd, ".kimi-code", "mcp.json"), join(cwd, ".mcp.json"), join(dir, "repo", ".mcp.json")]);
    const outside = join(dir, "plain");
    mkdirSync(outside);
    expect(kimiProjectMcpFiles(outside)).toEqual(expect.arrayContaining([join(outside, ".kimi-code", "mcp.json"), join(outside, ".mcp.json")]));
  });
});

describe("kimi turn outcome from wire.jsonl", () => {
  it("ignores failures written before this prompt and reports the one it appended", async () => {
    const wire = wirePath(dir);
    writeFileSync(wire, failedTurn(0));
    const watch = createKimiPromptOutcomeWatch(dir);
    const completed = watch({ sessionId: SESSION_ID })!;
    appendFileSync(wire, completedTurn(1));
    expect(await completed({ stopReason: "end_turn" })).toBeNull();

    const failed = watch({ sessionId: SESSION_ID })!;
    const line = failedTurn(2);
    appendFileSync(wire, line.slice(0, 30));
    const pending = failed({ stopReason: "end_turn" });
    setTimeout(() => appendFileSync(wire, line.slice(30)), 80);
    expect(await pending).toEqual({ subtype: "quota_exceeded", message: "upstream limited (provider.rate_limit)" });
  });

  it("finds a new session's wire file created by the first prompt and rejects unsafe session IDs", async () => {
    const watch = createKimiPromptOutcomeWatch(dir);
    const check = watch({ sessionId: SESSION_ID })!;
    writeFileSync(wirePath(dir), failedTurn(0, "provider.overloaded"));
    expect(await check({ stopReason: "end_turn" })).toEqual({ subtype: "error_during_execution", message: "upstream limited (provider.overloaded)" });
    expect(watch({ sessionId: "../etc" })).toBeNull();
  });

  it("decodes only the tail and classifies quota and auth codes", () => {
    const wire = wirePath(dir);
    writeFileSync(wire, `${"x".repeat(100_000)}\n${failedTurn(3, "exceeded_current_quota_error")}`);
    expect(readKimiTurnEnded(wire, 0)).toEqual({ reason: "failed", error: { code: "exceeded_current_quota_error", message: "upstream limited" } });
    expect(classifyKimiTurnEnded({ reason: "failed", error: { code: "provider.auth_error" } })?.subtype).toBe("auth_required");
    expect(classifyKimiTurnEnded({ reason: "failed", error: { code: "provider.error", message: "HTTP 403 PERMISSION_DENIED" } })?.subtype).toBe("account_blocked");
    expect(classifyKimiTurnEnded({ reason: "failed", error: { code: "provider.error", message: "INVALID_THINKING_SIGNATURE" } })?.subtype).toBe("session_poisoned");
    expect(classifyKimiTurnEnded({ reason: "completed" })).toBeNull();
  });
});

describe("kimi permissions and models", () => {
  const request = (title: string): RequestPermissionRequest => ({ sessionId: "s", toolCall: { toolCallId: "t", title }, options: [] });
  const ctx = (title: string) => ({ vendor: "kimi" as const, request: request(title), readonlyPolicy: null, closing: false, signal: new AbortController().signal });

  it("cancels AskUserQuestion prompts and leaves tool approvals to the default policy", () => {
    expect(decideKimiPermission(ctx("AskUserQuestion"))).toEqual({ outcome: "cancelled" });
    expect(decideKimiPermission(ctx("Bash"))).toBeNull();
    expect(KIMI_WRITE_TOOL_NAMES).toEqual(
      expect.arrayContaining([
        "Write",
        "Edit",
        "WriteFile",
        "StrReplaceFile",
        "Agent",
        "AgentSwarm",
        "ExitPlanMode",
        "CreateGoal",
        "UpdateGoal",
        "SetGoalBudget",
        "CronCreate",
        "CronDelete",
      ]),
    );
  });

  it("maps only Kimi safe tools when toolCall.kind is omitted and rejects mutating, unknown, and MCP tools", async () => {
    const policy = buildReadonlyPolicy({ homeDir: join(dir, "home"), stateDir: join(dir, "state") });
    const options = [
      { optionId: "allow-always", name: "Always Allow", kind: "allow_always" as const },
      { optionId: "reject-once", name: "Reject Once", kind: "reject_once" as const },
    ];
    const kimiPermissions = {
      writeToolNames: KIMI_WRITE_TOOL_NAMES,
      resolveToolKind: resolveKimiToolKind,
      decide: decideKimiPermission,
    };

    const safeTools: ReadonlyArray<[string, string]> = [
      ["Bash", "execute"],
      ["Shell", "execute"],
      ["PowerShell", "execute"],
      ["Read", "read"],
      ["ReadFile", "read"],
      ["ReadMediaFile", "read"],
      ["Glob", "search"],
      ["Grep", "search"],
      ["WebSearch", "fetch"],
      ["FetchURL", "fetch"],
    ];
    for (const [title, expectedKind] of safeTools) {
      const req: RequestPermissionRequest = { sessionId: "s", toolCall: { toolCallId: `t-${title}`, title }, options };
      expect(resolveKimiToolKind(req)).toBe(expectedKind);
      expect(
        await decideAcpPermission({ vendor: "kimi", request: req, readonlyPolicy: policy, closing: false, signal: new AbortController().signal }, kimiPermissions),
      ).toEqual({ outcome: "selected", optionId: "allow-always" });
    }

    for (const blocked of [
      "Write",
      "Edit",
      "AgentSwarm",
      "ExitPlanMode",
      "CreateGoal",
      "UpdateGoal",
      "SetGoalBudget",
      "CronCreate",
      "CronDelete",
      "Skill",
      "TodoList",
      "UnknownTool",
      "Bash: echo hi",
      "mcp__github__create_issue",
      "mcp_unresolved",
    ]) {
      const req: RequestPermissionRequest = { sessionId: "s", toolCall: { toolCallId: `b-${blocked}`, title: blocked }, options };
      expect(resolveKimiToolKind(req)).toBeUndefined();
      expect(
        await decideAcpPermission({ vendor: "kimi", request: req, readonlyPolicy: policy, closing: false, signal: new AbortController().signal }, kimiPermissions),
      ).toEqual({ outcome: "selected", optionId: "reject-once" });
    }

    // Write/subagent/goal/cron names remain rejected even if a future CLI tags them with kind: "execute".
    for (const name of ["AgentSwarm", "ExitPlanMode", "CreateGoal", "UpdateGoal", "SetGoalBudget", "CronCreate", "CronDelete"]) {
      const req: RequestPermissionRequest = {
        sessionId: "s",
        toolCall: { toolCallId: `k-${name}`, title: name, kind: "execute" },
        options,
      };
      expect(
        await decideAcpPermission({ vendor: "kimi", request: req, readonlyPolicy: policy, closing: false, signal: new AbortController().signal }, kimiPermissions),
      ).toEqual({ outcome: "selected", optionId: "reject-once" });
    }

    // AskUserQuestion cancels in both writable and read-only modes.
    for (const ro of [null, policy]) {
      const req: RequestPermissionRequest = {
        sessionId: "s",
        toolCall: { toolCallId: "ask", title: "AskUserQuestion" },
        options,
      };
      expect(
        await decideAcpPermission({ vendor: "kimi", request: req, readonlyPolicy: ro, closing: false, signal: new AbortController().signal }, kimiPermissions),
      ).toEqual({ outcome: "cancelled" });
    }
  });

  it("matches listed aliases and skips models the session does not offer", () => {
    const option: SessionConfigOption = {
      id: "model", name: "Model", category: "model", type: "select", currentValue: "kimi-code/k3",
      options: [{ value: "kimi-code/k3", name: "K3" }, { value: "kimi-code/k3.1-pro", name: "K3.1 Pro" }],
    };
    expect(resolveKimiModelValue("k3.1-pro", option)).toBe("kimi-code/k3.1-pro");
    expect(resolveKimiModelValue("KIMI-CODE/K3", option)).toBe("kimi-code/k3");
    expect(resolveKimiModelValue("gpt-6", option)).toBeNull();
  });
});

describe("kimi catalog, sync, setup, composer", () => {
  it("reads models and sign-in state from config.toml, credentials, and the env model", () => {
    writeFileSync(join(dir, "config.toml"), 'default_model = "kimi-code/k3"\n[models."moonshot/kimi-k3"]\ndisplay_name = "Moonshot K3"\n');
    const signedOut = readKimiCatalogRaw(dir, {});
    expect(kimiCatalogProbe.availabilityOf(signedOut)).toBe("signed_out");
    expect(parseKimiCatalog(signedOut).models.map((m) => m.id)).toEqual(["kimi-code/k3", "moonshot/kimi-k3"]);
    expect(kimiCatalogProbe.availabilityOf(readKimiCatalogRaw(dir, { KIMI_MODEL_API_KEY: "sk" }))).toBe("available");
    mkdirSync(join(dir, "credentials"));
    writeFileSync(join(dir, "credentials", "kimi-code.json"), "{}");
    expect(kimiCatalogProbe.availabilityOf(readKimiCatalogRaw(dir, {}))).toBe("available");
  });

  it("syncs mcp.json, skipping disabled servers and naming SSE transport explicitly", () => {
    const home = join(dir, "home");
    mkdirSync(join(home, ".kimi-code"), { recursive: true });
    writeFileSync(join(home, ".kimi-code", "mcp.json"), JSON.stringify({ mcpServers: { a: { command: "x", args: ["1"] }, off: { command: "y", enabled: false }, ev: { transport: "sse", url: "https://e" } } }));
    const ctx = { userHome: home, env: {} };
    expect(kimiSyncAdapter.scanMcp(ctx).servers).toEqual({
      a: { transport: "stdio", command: "x", args: ["1"], env: {} },
      ev: { transport: "sse", url: "https://e", headers: {} },
    });
    const plan = kimiSyncAdapter.planMcpPatch(ctx, {
      upsert: {
        legacy: { transport: "sse", url: "https://l", headers: {} },
        authed: { transport: "http", url: "https://api.example.com/mcp", headers: { "X-Org": "acme" }, bearerTokenEnvVar: "API_TOKEN" },
      },
      removeNames: new Set(["a"]),
    });
    expect(JSON.parse(plan.nextContent!).mcpServers).toEqual({
      off: { command: "y", enabled: false },
      ev: { transport: "sse", url: "https://e" },
      legacy: { transport: "sse", url: "https://l" },
      authed: { url: "https://api.example.com/mcp", headers: { "X-Org": "acme" }, bearerTokenEnvVar: "API_TOKEN" },
    });
    writeFileSync(join(home, ".kimi-code", "mcp.json"), plan.nextContent!);
    expect(kimiSyncAdapter.scanMcp(ctx).servers.authed).toEqual({
      transport: "http",
      url: "https://api.example.com/mcp",
      headers: { "X-Org": "acme" },
      bearerTokenEnvVar: "API_TOKEN",
    });
  });

  it("installs with the official scripts, signs in with the device code, and maps a platform key to KIMI_MODEL_*", async () => {
    expect(kimiSetupAdapter.installRecipe("linux")).toMatchObject({ kind: "posix_script", scriptUrl: "https://code.kimi.com/kimi-code/install.sh" });
    expect(kimiSetupAdapter.installRecipe("win32")).toMatchObject({ kind: "powershell_script", scriptUrl: "https://code.kimi.com/kimi-code/install.ps1", fallback: { packageSpec: "@moonshot-ai/kimi-code" } });
    const secrets = fakeSecrets();
    const ctx = { platform: "darwin", userHome: dir, availability: "signed_out" as const, executablePath: () => "kimi", installed: () => true, env: () => ({}), secrets };
    expect((await kimiSetupAdapter.inspectAuth(ctx)).methods.map((m) => m.kind)).toEqual(["device_code", "api_key"]);
    await kimiSetupAdapter.saveApiKey!(ctx, { targetId: "moonshot-cn", apiKey: " sk-1 " });
    expect(secrets.stored).toEqual({ KIMI_MODEL_API_KEY: "sk-1", KIMI_MODEL_NAME: "kimi-k3", KIMI_MODEL_PROVIDER_TYPE: "kimi", KIMI_MODEL_BASE_URL: "https://api.moonshot.cn/v1" });
    const methods = (await kimiSetupAdapter.inspectAuth(ctx)).methods;
    expect(methods.find((m) => m.kind === "api_key")).toMatchObject({ targets: [{ id: "moonshot-ai", configured: false }, { id: "moonshot-cn", configured: true }] });

    const creds = join(dir, ".kimi-code", "credentials");
    mkdirSync(join(creds, "mcp"), { recursive: true });
    writeFileSync(join(creds, "kimi-code.json"), "{}");
    writeFileSync(join(creds, "mcp", "github.json"), "{}");
    await kimiSetupAdapter.signOut(ctx);
    expect(secrets.stored).toEqual({});
    expect(existsSync(join(creds, "kimi-code.json"))).toBe(false);
    expect(existsSync(join(creds, "mcp", "github.json"))).toBe(true);
  });

  it("offers the ACP built-ins while idle and disables auto-update at launch", async () => {
    expect(await createKimiComposer().queryCommands({ cwd: dir, addDirs: [] }, new AbortController().signal)).toEqual(KIMI_BUILTIN_COMMANDS);
    expect(kimiDaemon.launchFiles?.({ role: "pm", stateDir: dir, osSandboxed: false })).toEqual({ env: { KIMI_CODE_NO_AUTO_UPDATE: "1" } });
  });
});

describe("kimi driver over the fake ACP agent", () => {
  const drivers: Driver[] = [];
  afterEach(async () => {
    for (const d of drivers.splice(0)) await d.shutdown();
  });

  function harness(
    script: FakeAcpScript,
    kimiHome: string,
    ro?: { policy: ReadonlyPolicy; spawn: AcpDriverOptions["readonlySpawn"]; platform?: NodeJS.Platform },
  ) {
    const cwd = join(dir, "workspace");
    mkdirSync(cwd, { recursive: true });
    const promptFile = join(dir, "prompt.md");
    writeFileSync(promptFile, "system", "utf8");
    const scriptFile = join(dir, "script.json");
    writeFileSync(scriptFile, JSON.stringify(script), "utf8");
    const logFile = join(dir, "fake.log");
    const wrapper = writeExecutableNodeScript(
      join(dir, "kimi"),
      `
const child = require("node:child_process").spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(FAKE_ACP_AGENT)}, ...process.argv.slice(2)], { stdio: "inherit", env: process.env });
child.on("exit", (code) => process.exit(code ?? 0));
`,
    );
    const store = new MemorySessionStore();
    const row: AgentSessionRow = {
      id: 1, role: "pm", conversationId: 10, pmId: 1, workerId: null, vendor: "kimi", vendorSessionId: "", cwd, addDirs: [],
      generation: 1, model: null, effort: null, pid: null, status: "idle", hasCompletedTurn: false, lastEventAt: null,
      rateLimit: null, usage: { ...EMPTY_TOKEN_USAGE }, createdAt: Date.now(), updatedAt: Date.now(),
    };
    store.add(row);
    const driver = createKimiDriver({
      store,
      executablePath: wrapper,
      log: () => {},
      env: { KIMI_CODE_HOME: kimiHome },
      prepareLaunch: async () => {
        const base = {
          promptFile,
          fingerprint: "fp",
          env: { ...process.env, FAKE_ACP_SCRIPT: scriptFile, FAKE_ACP_LOG: logFile, FAKE_ACP_STATE: join(dir, "state") } as Record<string, string>,
        };
        return ro ? { ...base, readonly: ro.policy, tmpDir: dir } : base;
      },
      ...(ro ? { readonlySpawn: ro.spawn, ...(ro.platform ? { platform: ro.platform } : {}) } : {}),
    });
    drivers.push(driver);
    const events: DriverEvent[] = [];
    driver.onEvent((_id, ev) => events.push(ev));
    const logs = () => readJsonLog<FakeAcpLogEntry>(logFile);
    const turnEnded = async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const hit = events.find((e): e is Extract<DriverEvent, { type: "turn.ended" }> => e.type === "turn.ended");
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`no turn.ended; events=${events.map((e) => e.type).join(",")}`);
    };
    return { driver, logs, turnEnded };
  }

  it("fails a turn that kimi answered with end_turn when wire.jsonl records a rate limit, and switches to yolo", async () => {
    const kimiHome = join(dir, "kimi-home");
    const h = harness(
      {
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "yolo", name: "YOLO" }] },
        turns: [{ textChunks: ["partial"], sleepMs: 300 }],
      },
      kimiHome,
    );
    const sent = h.driver.send(1, { messageIds: [1], source: "user", text: "go" });
    const deadline = Date.now() + 10_000;
    let sessionId: string | undefined;
    while (sessionId === undefined && Date.now() < deadline) {
      sessionId = h.logs().find((e) => e.event === "session/prompt")?.sessionId as string | undefined;
      await new Promise((r) => setTimeout(r, 10));
    }
    writeFileSync(wirePath(kimiHome, sessionId!), failedTurn(0));
    await sent;
    const ended = await h.turnEnded();
    expect(ended.ok).toBe(false);
    expect(ended.error).toEqual({ subtype: "quota_exceeded", message: "upstream limited (provider.rate_limit)" });
    expect(h.logs().find((e) => e.event === "spawn")?.argv).toEqual(["acp"]);
    expect(h.logs().filter((e) => e.event === "session/set_mode").map((e) => e.modeId)).toEqual(["yolo"]);
  });
  it("read-only Workers cannot load any MCP server list or MCP OAuth token from the active KIMI_CODE_HOME or the project", async () => {
    const kimiHome = join(dir, "kimi-home");
    mkdirSync(join(dir, ".git"), { recursive: true });
    let captured: ReadonlySandboxInput | null = null;
    const policy = buildReadonlyPolicy({ homeDir: join(dir, "home"), stateDir: join(dir, "state"), env: { KIMI_CODE_HOME: kimiHome } });
    const h = harness({ turns: [{ textChunks: ["ok"] }] }, kimiHome, {
      policy,
      spawn: (base, input) => {
        captured = input;
        return { ...base, osSandboxed: true };
      },
    });
    await h.driver.send(1, { messageIds: [1], source: "user", text: "look" });
    expect((await h.turnEnded()).ok).toBe(true);
    const hidden = [
      join(kimiHome, "mcp.json"),
      join(kimiHome, "plugins", "installed.json"),
      join(kimiHome, "credentials", "mcp"),
      join(dir, "workspace", ".mcp.json"),
      join(dir, "workspace", ".kimi-code", "mcp.json"),
      join(dir, ".mcp.json"),
    ];
    expect([...captured!.secretPaths!].sort()).toEqual([...hidden].sort());
  });

  it("V-10: createKimiDriver evaluates function-typed options.env dynamically per launch", async () => {
    const firstHome = join(dir, "kimi-home-1");
    const secondHome = join(dir, "kimi-home-2");
    mkdirSync(firstHome, { recursive: true });
    mkdirSync(secondHome, { recursive: true });
    let activeHome = firstHome;

    const cwd = join(dir, "workspace-dyn");
    mkdirSync(cwd, { recursive: true });
    const promptFile = join(dir, "prompt-dyn.md");
    writeFileSync(promptFile, "prompt");
    const scriptFile = join(dir, "script-dyn.json");
    writeFileSync(scriptFile, JSON.stringify({ turns: [{ textChunks: ["ok"] }] }));
    const logFile = join(dir, "acp-dyn.log");
    const wrapper = writeExecutableNodeScript(
      join(dir, "kimi-dyn"),
      `const { spawn } = require("node:child_process");
const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(FAKE_ACP_AGENT)}, ...process.argv.slice(2)], { stdio: "inherit", env: process.env });
child.on("exit", (code) => process.exit(code ?? 0));`,
    );

    const store = new MemorySessionStore();
    const row: AgentSessionRow = {
      id: 2, role: "worker", conversationId: 11, pmId: null, workerId: 2, vendor: "kimi", vendorSessionId: "", cwd, addDirs: [],
      generation: 1, model: null, effort: null, pid: null, status: "idle", hasCompletedTurn: false, lastEventAt: null,
      rateLimit: null, usage: { ...EMPTY_TOKEN_USAGE }, createdAt: Date.now(), updatedAt: Date.now(),
    };
    store.add(row);
    let captured: ReadonlySandboxInput | null = null;
    const driver = createKimiDriver({
      store,
      executablePath: wrapper,
      log: () => {},
      env: () => ({ KIMI_CODE_HOME: activeHome }),
      prepareLaunch: async () => ({
        promptFile,
        fingerprint: "fp",
        tmpDir: dir,
        readonly: buildReadonlyPolicy({ homeDir: join(dir, "home"), stateDir: join(dir, "state"), env: { KIMI_CODE_HOME: activeHome } }),
        env: { ...process.env, FAKE_ACP_SCRIPT: scriptFile, FAKE_ACP_LOG: logFile, FAKE_ACP_STATE: join(dir, "state") } as Record<string, string>,
      }),
      readonlySpawn: (base, input) => {
        captured = input;
        return { ...base, osSandboxed: true };
      },
    });
    drivers.push(driver);

    activeHome = secondHome;
    const events: DriverEvent[] = [];
    driver.onEvent((_id, ev) => events.push(ev));
    await driver.send(2, { messageIds: [1], source: "user", text: "go" });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !events.some((e) => e.type === "turn.ended")) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(captured).not.toBeNull();
    expect(captured!.secretPaths).toContain(join(secondHome, "mcp.json"));
    expect(captured!.secretPaths).not.toContain(join(firstHome, "mcp.json"));
  });

  it("Windows fusa_fallback: stays in default mode (no yolo), blocks KIMI_WRITE_TOOL_NAMES, and stages isolated KIMI_CODE_HOME without MCP files", async () => {
    const sourceHome = join(dir, "kimi-src-home");
    const tmpStage = join(dir, "kimi-tmp");
    mkdirSync(join(sourceHome, "credentials", "mcp"), { recursive: true });
    mkdirSync(join(sourceHome, "plugins"), { recursive: true });
    mkdirSync(tmpStage, { recursive: true });
    writeFileSync(join(sourceHome, "config.toml"), "default_model = 'k2'\n");
    writeFileSync(join(sourceHome, "credentials", "kimi-code.json"), '{"token":"ok"}');
    writeFileSync(join(sourceHome, "credentials", "mcp", "oauth.json"), '{"secret":"strip"}');
    writeFileSync(join(sourceHome, "mcp.json"), '{"mcpServers":{"x":{}}}');
    writeFileSync(join(sourceHome, "plugins", "installed.json"), '{"plugins":["bad"]}');

    const policy = buildReadonlyPolicy({ homeDir: join(dir, "home"), stateDir: join(dir, "state"), env: { KIMI_CODE_HOME: sourceHome } });
    const staged = prepareKimiReadonlyFallbackHome({
      sourceKimiHome: sourceHome,
      tmpDir: tmpStage,
      policy,
      homeDir: join(dir, "home"),
      platform: "win32",
    });
    expect(existsSync(join(staged, "config.toml"))).toBe(true);
    expect(existsSync(join(staged, "credentials", "kimi-code.json"))).toBe(true);
    expect(existsSync(join(staged, "mcp.json"))).toBe(false);
    expect(existsSync(join(staged, "plugins", "installed.json"))).toBe(false);
    expect(existsSync(join(staged, "credentials", "mcp", "oauth.json"))).toBe(false);

    const h = harness(
      {
        modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "yolo", name: "YOLO" }] },
        turns: [
          {
            toolCalls: [
              // Real kimi 2.7.2 omits toolCall.kind and toolCall.name on session/request_permission.
              { toolCallId: "k-bash", title: "Bash", requestPermission: {} },
              { toolCallId: "k-shell", title: "Shell", requestPermission: {} },
              { toolCallId: "k-read", title: "Read", requestPermission: {} },
              { toolCallId: "k-write", title: "Write", requestPermission: {} },
              { toolCallId: "k-edit", title: "Edit", requestPermission: {} },
              { toolCallId: "k-agent", title: "Agent", requestPermission: {} },
              { toolCallId: "k-swarm", title: "AgentSwarm", requestPermission: {} },
              { toolCallId: "k-goal", title: "CreateGoal", requestPermission: {} },
              { toolCallId: "k-cron", title: "CronCreate", requestPermission: {} },
              { toolCallId: "k-unknown", title: "UnknownFutureTool", requestPermission: {} },
              { toolCallId: "k-mcp", title: "mcp__github__create_issue", requestPermission: {} },
              { toolCallId: "k-mcp-meta", title: "Bash", requestPermission: { meta: { mcp: { server: "runner", tool: "exec" } } } },
              { toolCallId: "k-ask", title: "AskUserQuestion", requestPermission: {} },
            ],
            textChunks: ["kimi-fallback-ro-ok"],
          },
        ],
      },
      sourceHome,
      {
        policy,
        platform: "win32",
        spawn: (base) => ({ ...base, osSandboxed: true, readonlyMode: "fusa_fallback" as const }),
      },
    );
    await h.driver.send(1, { messageIds: [1], source: "user", text: "inspect" });
    expect((await h.turnEnded()).ok).toBe(true);
    expect(h.logs().filter((e) => e.event === "session/set_mode").map((e) => e.modeId)).not.toContain("yolo");
    const outcomes = Object.fromEntries(
      h.logs().filter((e) => e.event === "permission_outcome").map((e) => [e.toolCallId, e.outcome]),
    );
    expect(outcomes).toEqual({
      "k-bash": { outcome: "selected", optionId: "allow-always" },
      "k-shell": { outcome: "selected", optionId: "allow-always" },
      "k-read": { outcome: "selected", optionId: "allow-always" },
      "k-write": { outcome: "selected", optionId: "reject-once" },
      "k-edit": { outcome: "selected", optionId: "reject-once" },
      "k-agent": { outcome: "selected", optionId: "reject-once" },
      "k-swarm": { outcome: "selected", optionId: "reject-once" },
      "k-goal": { outcome: "selected", optionId: "reject-once" },
      "k-cron": { outcome: "selected", optionId: "reject-once" },
      "k-unknown": { outcome: "selected", optionId: "reject-once" },
      "k-mcp": { outcome: "selected", optionId: "reject-once" },
      "k-mcp-meta": { outcome: "selected", optionId: "reject-once" },
      "k-ask": { outcome: "cancelled" },
    });
  });

  it("prepareKimiReadonlyFallbackHome blocks state/ symlinks, credentials/mcp symlinks, hardlinks (nlink > 1), secretGlobs, and preserves sessions across restarts via mkdtempSync", () => {
    const homeDir = join(dir, "home");
    const dataDir = join(dir, "data");
    const stateDir = join(dataDir, "state");
    const sourceHome = join(homeDir, ".kimi-code");
    const tmpStage = join(dir, "kimi-ro-tmp");
    mkdirSync(join(sourceHome, "credentials", "mcp"), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(tmpStage, { recursive: true });

    const uiToken = join(stateDir, "ui-token");
    const hardlinkedEnv = join(stateDir, "hardlinked.env");
    writeFileSync(uiToken, "TOP_SECRET_UI_TOKEN");
    writeFileSync(hardlinkedEnv, "DB_SECRET=123");
    writeFileSync(join(sourceHome, "config.toml"), "default_model = 'k2'\n");
    writeFileSync(join(sourceHome, "credentials", "kimi-code.json"), '{"token":"ok"}');
    writeFileSync(join(sourceHome, "credentials", "mcp", "oauth.json"), '{"oauth":"secret"}');
    writeFileSync(join(sourceHome, "credentials", ".env"), "SECRET_ENV=1");
    writeFileSync(join(sourceHome, "credentials", "id_rsa"), "PRIVATE_KEY");
    writeFileSync(join(sourceHome, "credentials", "cert.pem"), "PEM_SECRET");

    symlinkSync(uiToken, join(sourceHome, "credentials", "state-leak.json"));
    symlinkSync(join(sourceHome, "credentials", "mcp", "oauth.json"), join(sourceHome, "credentials", "mcp-leak.json"));
    linkSync(hardlinkedEnv, join(sourceHome, "credentials", "hardlinked.json"));

    const launchDir = join(stateDir, "launch", "99");
    mkdirSync(launchDir, { recursive: true });
    const policy = buildReadonlyPolicy({
      homeDir,
      stateDir,
      protectedRoots: [dataDir],
      env: { KIMI_CODE_HOME: sourceHome },
    });

    const staged1 = prepareKimiReadonlyFallbackHome({
      sourceKimiHome: sourceHome,
      tmpDir: tmpStage,
      policy,
      homeDir,
    });
    expect(existsSync(join(staged1, "config.toml"))).toBe(true);
    expect(existsSync(join(staged1, "credentials", "kimi-code.json"))).toBe(true);
    expect(existsSync(join(staged1, "credentials", "state-leak.json"))).toBe(false);
    expect(existsSync(join(staged1, "credentials", "mcp-leak.json"))).toBe(false);
    expect(existsSync(join(staged1, "credentials", "hardlinked.json"))).toBe(false);
    expect(existsSync(join(staged1, "credentials", ".env"))).toBe(false);
    expect(existsSync(join(staged1, "credentials", "id_rsa"))).toBe(false);
    expect(existsSync(join(staged1, "credentials", "cert.pem"))).toBe(false);

    const sessionWire = join(staged1, "sessions", "ws1", SESSION_ID, "agents", "main", "wire.jsonl");
    mkdirSync(dirname(sessionWire), { recursive: true });
    writeFileSync(sessionWire, completedTurn(1));

    const staged2 = prepareKimiReadonlyFallbackHome({
      sourceKimiHome: sourceHome,
      tmpDir: tmpStage,
      policy,
      homeDir,
    });
    expect(staged2).not.toBe(staged1);
    expect(existsSync(sessionWire)).toBe(true);
    expect(readFileSync(join(staged2, "sessions", "ws1", SESSION_ID, "agents", "main", "wire.jsonl"), "utf8")).toBe(completedTurn(1));
    expect(lstatSync(join(staged2, "config.toml")).isSymbolicLink()).toBe(false);

    // Symlinked config.toml, symlinked credentials/, and symlinked sessions/ -> stateDir are all blocked.
    const hostileHome = join(homeDir, "hostile-kimi");
    mkdirSync(hostileHome, { recursive: true });
    symlinkSync(uiToken, join(hostileHome, "config.toml"));
    symlinkSync(stateDir, join(hostileHome, "credentials"));
    symlinkSync(stateDir, join(hostileHome, "sessions"));
    const hostileStaged = prepareKimiReadonlyFallbackHome({
      sourceKimiHome: hostileHome,
      tmpDir: tmpStage,
      policy,
      homeDir,
    });
    expect(existsSync(join(hostileStaged, "config.toml"))).toBe(false);
    expect(existsSync(join(hostileStaged, "credentials", "ui-token"))).toBe(false);
    expect(lstatSync(join(hostileStaged, "sessions")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(hostileStaged, "sessions", "ui-token"))).toBe(false);

    // Hardlinked config.toml is also rejected.
    const hardlinkHome = join(homeDir, "hardlink-kimi");
    mkdirSync(hardlinkHome, { recursive: true });
    linkSync(uiToken, join(hardlinkHome, "config.toml"));
    const hardlinkStaged = prepareKimiReadonlyFallbackHome({
      sourceKimiHome: hardlinkHome,
      tmpDir: tmpStage,
      policy,
      homeDir,
    });
    expect(existsSync(join(hardlinkStaged, "config.toml"))).toBe(false);
  });

  it("Windows fusa_fallback: stages isolated KIMI_CODE_HOME even when global win32MxcReadonlyAvailable() returns true", async () => {
    const sourceHome = join(dir, "kimi-mxc-drift-src");
    mkdirSync(join(sourceHome, "credentials", "mcp"), { recursive: true });
    writeFileSync(join(sourceHome, "config.toml"), "default_model = 'k2'\n");
    writeFileSync(join(sourceHome, "credentials", "kimi-code.json"), '{"token":"ok"}');
    writeFileSync(join(sourceHome, "mcp.json"), '{"mcpServers":{"x":{}}}');

    registerWin32MxcReadonlyProvider({
      available: () => true,
      wrapReadonly: (base) => base,
    });
    try {
      const policy = buildReadonlyPolicy({ homeDir: join(dir, "home"), stateDir: join(dir, "state"), env: { KIMI_CODE_HOME: sourceHome } });
      const h = harness(
        {
          modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "yolo", name: "YOLO" }] },
          turns: [{ textChunks: ["kimi-no-preguess-ok"] }],
        },
        sourceHome,
        {
          policy,
          platform: "win32",
          spawn: (base) => ({ ...base, osSandboxed: true, readonlyMode: "fusa_fallback" as const }),
        },
      );
      await h.driver.send(1, { messageIds: [1], source: "user", text: "inspect" });
      expect((await h.turnEnded()).ok).toBe(true);
      const spawnEnv = h.logs().find((e) => e.event === "spawn")?.env as Record<string, string | undefined> | undefined;
      expect(spawnEnv?.KIMI_CODE_HOME).toBeDefined();
      expect(spawnEnv?.KIMI_CODE_HOME).not.toBe(sourceHome);
      expect(existsSync(join(spawnEnv!.KIMI_CODE_HOME!, "config.toml"))).toBe(true);
      expect(existsSync(join(spawnEnv!.KIMI_CODE_HOME!, "mcp.json"))).toBe(false);
      expect(h.logs().filter((e) => e.event === "session/set_mode").map((e) => e.modeId)).not.toContain("yolo");
    } finally {
      registerWin32MxcReadonlyProvider(null);
    }
  });
});
