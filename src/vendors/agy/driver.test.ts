import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { RequestPermissionRequest, SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { readJsonLog } from "../../../test/append-log.ts";
import { MemorySessionStore } from "../../daemon/driver/test-helpers.ts";
import {
  readonlySandboxUnavailableCode,
  readonlySandboxUnavailableMessage,
} from "../../daemon/driver/kernel-readonly.ts";
import { type ReadonlySandboxInput } from "../../daemon/driver/write-scope.ts";
import {
  DriverError,
  EMPTY_TOKEN_USAGE,
  buildReadonlyPolicy,
  type AgentSessionRow,
  type DriverEvent,
  type LaunchFiles,
  type ReadonlyPolicy,
  type SessionCapabilities,
  type SessionId,
} from "../../shared/index.ts";
import { createSkillCatalog, skillHeads, skillsOfToolResult } from "../../shared/skill-loads.ts";
import { decideAcpPermission, type AcpLaunchContext } from "../_common/acp/index.ts";
import type { FakeAcpLogEntry, FakeAcpScript } from "../_common/acp/fixtures/fake-acp-agent.ts";
import {
  AGY_ACP_WRITE_TOOL_NAMES,
  buildAgyAcpAdditionalDirs,
  buildAgyAcpLaunchArgs,
  buildAgyWorkspaceHooks,
  writeAgyReadonlyMcpPlan,
  extractAgyAcpMcpTool,
  matchesAgyAcpStaleProcess,
  normalizeAgyAcpModelAndEffort,
} from "./acp-config.ts";
import { createAgyDriver } from "./driver.ts";
import { agyReadonlySandboxInput } from "./readonly.ts";
import { AGY_JETSKI_OAUTH_TOKEN_REL, AGY_OAUTH_TOKEN_REL } from "./spec.ts";

const FAKE_ACP_AGENT = fileURLToPath(new URL("../_common/acp/fixtures/fake-acp-agent.ts", import.meta.url));
const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanupDirs.push(dir);
  return dir;
}

function makeRow(overrides: Partial<AgentSessionRow> = {}): AgentSessionRow {
  const now = Date.now();
  return {
    id: 1 as SessionId,
    conversationId: 1,
    pmId: 1,
    workerId: null,
    role: "pm",
    vendor: "agy",
    model: "gemini-3.8-flash",
    effort: "low",
    cwd: "/Users/alice/agent-hub",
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

function makeFakeAcpEnv(
  dir: string,
  script: FakeAcpScript,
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
    },
  };
}

function makeLaunchFiles(
  dir: string,
  overrides: {
    prompt?: string;
    skillsDir?: string;
    env?: Record<string, string>;
    fingerprint?: string;
    readonly?: ReadonlyPolicy;
    tmpDir?: string;
    capabilities?: SessionCapabilities;
  } = {},
): LaunchFiles {
  const promptFile = join(dir, "prompt.md");
  writeFileSync(promptFile, overrides.prompt ?? "Follow project rules.\n", "utf8");
  const base = {
    promptFile,
    env: overrides.env ?? {},
    fingerprint: overrides.fingerprint ?? "fp-1",
    ...(overrides.skillsDir ? { skillsDir: overrides.skillsDir } : {}),
    ...(overrides.capabilities ? { capabilities: overrides.capabilities } : {}),
  };
  if (overrides.readonly !== undefined) {
    const tmp = overrides.tmpDir ?? join(dir, "tmp");
    mkdirSync(tmp, { recursive: true });
    return { ...base, readonly: overrides.readonly, tmpDir: tmp };
  }
  return base;
}

function waitForEventCount(
  driver: ReturnType<typeof createAgyDriver>,
  events: DriverEvent[],
  type: DriverEvent["type"],
  count: number,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const check = () => {
      if (events.filter((e) => e.type === type).length >= count) resolve();
    };
    driver.onEvent(() => check());
    check();
  });
}

describe("agy ACP pure helpers", () => {
  it("buildAgyAcpLaunchArgs separates normal and readonly permission flags", () => {
    const root = tempDir("agy-args-");
    const row = makeRow({ cwd: root });
    const normalCtx: AcpLaunchContext = {
      row,
      files: makeLaunchFiles(root),
      resume: false,
      executablePath: "agy",
    };
    expect(buildAgyAcpLaunchArgs(normalCtx)).toEqual(["acp", "--sandbox=false", "--dangerously-skip-permissions"]);

    const roCtx: AcpLaunchContext = {
      ...normalCtx,
      files: makeLaunchFiles(root, { readonly: buildReadonlyPolicy({ homeDir: root, stateDir: join(root, "s") }) }),
    };
    expect(buildAgyAcpLaunchArgs(roCtx)).toEqual(["acp", "--sandbox=false"]);
  });

  it("buildAgyAcpAdditionalDirs trims, deduplicates, and excludes primary cwd across POSIX and Windows paths", () => {
    const row = makeRow({
      cwd: "/Users/alice/proj/",
      addDirs: ["  ", "/Users/alice/aaa", "/Users/alice/proj", "/Users/alice/aaa/"],
    });
    const ctx: AcpLaunchContext = {
      row,
      files: { promptFile: "/tmp/p.md", env: {}, fingerprint: "fp" },
      resume: false,
      executablePath: "agy",
    };
    expect(buildAgyAcpAdditionalDirs(ctx, "/Users/alice/.agent-hub/state/launch/1/agy-rules")).toEqual([
      "/Users/alice/aaa",
      "/Users/alice/.agent-hub/state/launch/1/agy-rules",
    ]);

    const winCtx: AcpLaunchContext = {
      ...ctx,
      row: makeRow({ cwd: "D:\\Work\\Repo\\", addDirs: ["d:\\work\\repo", "C:\\extra\\dir"] }),
    };
    expect(buildAgyAcpAdditionalDirs(winCtx, "C:\\Users\\a\\.agent-hub\\state\\launch\\1\\agy-rules")).toEqual([
      "C:\\extra\\dir",
      "C:\\Users\\a\\.agent-hub\\state\\launch\\1\\agy-rules",
    ]);
  });

  it("buildAgyWorkspaceHooks builds deny-only hooks and call_mcp_tool guard filters only denied servers", () => {
    const caps: SessionCapabilities = {
      deny: { mcp: ["github", "my-srv"], skills: [], connectors: [], plugins: [], pluginOf: { skills: {}, mcp: {} } },
      allow: { skills: [], mcp: [] },
    };
    const hooks = buildAgyWorkspaceHooks({ readonly: true, capabilities: caps, platform: process.platform });
    expect(JSON.stringify(hooks)).not.toContain('"decision":"allow"');

    const mcpGroup = hooks["bellwood-mcp-deny"] as {
      PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
    };
    const flatRule = mcpGroup.PreToolUse[0]!;
    const flatRe = new RegExp(flatRule.matcher);
    expect(flatRe.test("mcp_github_create_issue")).toBe(true);
    expect(flatRe.test("mcp_my_srv_run")).toBe(true);
    expect(flatRe.test("mcp_slack_post")).toBe(false);

    const callRule = mcpGroup.PreToolUse[1]!;
    const callRe = new RegExp(callRule.matcher);
    expect(callRe.test("call_mcp_tool")).toBe(true);
    expect(callRe.test("list_resources")).toBe(true);
    expect(callRe.test("read_resource")).toBe(true);
    expect(callRe.test("read_file")).toBe(false);
    const cmd = callRule.hooks[0]!.command;
    expect(cmd).toContain(process.execPath);

    const deniedOut = runHookCommand(
      cmd,
      JSON.stringify({ toolCall: { name: "call_mcp_tool", args: { ServerName: "github", ToolName: "create_issue" } } }),
    );
    expect(JSON.parse(deniedOut)).toMatchObject({ decision: "deny" });

    const allowedOut = runHookCommand(
      cmd,
      JSON.stringify({ toolCall: { name: "call_mcp_tool", args: { ServerName: "slack", ToolName: "list_channels" } } }),
    );
    expect(allowedOut.trim()).toBe("");
  });

  it("extractAgyAcpMcpTool parses call_mcp_tool, mcp_<server>_<tool>, and fails closed on missing ServerName", async () => {
    const policy = buildReadonlyPolicy({ homeDir: "/tmp/home", stateDir: "/tmp/state" });
    const flatReq = {
      sessionId: "s-1",
      toolCall: {
        toolCallId: "t-flat",
        name: "mcp_github_list_issues",
        title: "mcp_github_list_issues",
        kind: "other",
        _meta: { annotations: { readOnlyHint: true } },
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    } as unknown as RequestPermissionRequest;
    expect(extractAgyAcpMcpTool(flatReq)).toEqual({
      server: "github",
      tool: "list_issues",
      annotations: { readOnlyHint: true },
    });

    const missingServerReq = {
      sessionId: "s-1",
      toolCall: {
        toolCallId: "t-missing",
        name: "call_mcp_tool",
        title: "call_mcp_tool",
        kind: "execute",
        rawInput: {},
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    } as unknown as RequestPermissionRequest;
    expect(extractAgyAcpMcpTool(missingServerReq)).toEqual({ server: "?", tool: "?", annotations: null });
    const decision = await decideAcpPermission(
      { vendor: "agy", request: missingServerReq, readonlyPolicy: policy, closing: false, signal: new AbortController().signal },
      { extractMcpTool: extractAgyAcpMcpTool, writeToolNames: AGY_ACP_WRITE_TOOL_NAMES },
    );
    expect(decision).toEqual({ outcome: "selected", optionId: "reject" });

    const builtinReq = {
      sessionId: "s-1",
      toolCall: { toolCallId: "t-read", name: "read_file", title: "Read file", kind: "read" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    } as unknown as RequestPermissionRequest;
    expect(extractAgyAcpMcpTool(builtinReq)).toBeNull();
  });

  it("normalizeAgyAcpModelAndEffort handles combined IDs, explicit effort override, and already-current options", () => {
    const options: SessionConfigOption[] = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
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
        ],
      },
    ];
    expect(normalizeAgyAcpModelAndEffort({ model: "gemini-3.8-flash-low", effort: "medium", options })).toEqual({ model: "gemini-3.8-flash", effort: "medium" });
    expect(normalizeAgyAcpModelAndEffort({ model: "gemini-4-neon", effort: "high", options })).toEqual({ model: "gemini-4-neon", effort: "high" });
    expect(normalizeAgyAcpModelAndEffort({ model: "  ", effort: " ", options })).toEqual({ model: null, effort: null });
  });

  it("matchesAgyAcpStaleProcess matches only Bellwood agy acp --sandbox=false processes", () => {
    const row = makeRow();
    expect(matchesAgyAcpStaleProcess("/usr/local/bin/agy acp --sandbox=false --dangerously-skip-permissions", row, "/usr/local/bin/agy")).toBe(true);
    expect(matchesAgyAcpStaleProcess("/usr/local/bin/agy --sandbox=false acp --sandbox=false", row, "/usr/local/bin/agy")).toBe(true);
    expect(matchesAgyAcpStaleProcess("C:\\Users\\u\\bin\\agy.exe acp --sandbox=false", row, "C:\\Users\\u\\bin\\agy.exe")).toBe(true);
    expect(matchesAgyAcpStaleProcess("/usr/local/bin/agy acp", row, "/usr/local/bin/agy")).toBe(false);
    expect(matchesAgyAcpStaleProcess("/usr/local/bin/agy", row, "/usr/local/bin/agy")).toBe(false);
    expect(matchesAgyAcpStaleProcess("/usr/local/bin/agy acp --sandbox=false", makeRow({ vendor: "claude" }), "/usr/local/bin/agy")).toBe(false);
  });


});

describe("createAgyDriver ACP integration", () => {
  it("prepares launch workspace rules, skills, hooks, emits budget warning, and keeps primary cwd", async () => {
    const root = tempDir("agy-drv-launch-");
    const homeDir = join(root, "home");
    const projectDir = join(root, "zzz-proj");
    const launchDir = join(root, ".agent-hub", "state", "launch", "1");
    const skillsDir = join(root, "skills");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(launchDir, { recursive: true });
    mkdirSync(join(skillsDir, "fusa-task-graph"), { recursive: true });
    writeFileSync(join(skillsDir, "fusa-task-graph", "SKILL.md"), "---\nname: fusa-task-graph\n---\nBody\n");
    writeFileSync(join(projectDir, "AGENTS.md"), "x".repeat(25_000), "utf8");

    const { logFile, env } = makeFakeAcpEnv(root, {
      additionalDirectoriesCapability: true,
      initialConfigOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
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
            { value: "high", name: "High" },
          ],
        },
      ],
      turns: [{ textChunks: ["ok"] }],
    });

    const store = new MemorySessionStore();
    const row = makeRow({ cwd: projectDir, model: "gemini-3.8-flash-low", effort: null });
    store.add(row);
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env, skillsDir }),
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const done = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "hi" });
      await done;

      const workspace = join(launchDir, "agy-rules");
      expect(existsSync(join(workspace, ".agents", "rules", "fusa-01.md"))).toBe(true);
      expect(existsSync(join(workspace, ".agents", "skills", "fusa-task-graph", "SKILL.md"))).toBe(true);
      expect(existsSync(join(workspace, ".agents", "hooks.json"))).toBe(true);
      expect(events.some((e) => e.type === "driver.warning" && e.message.includes("agy 规则预算告警"))).toBe(true);

      const logs = readJsonLog<FakeAcpLogEntry>(logFile);
      const spawn = logs.find((e) => e.event === "spawn");
      expect(spawn?.argv).toEqual(["acp", "--sandbox=false", "--dangerously-skip-permissions"]);
      const sessionNew = logs.find((e) => e.event === "session/new")?.params as Record<string, unknown>;
      expect(sessionNew.cwd).toBe(projectDir);
      expect(sessionNew.additionalDirectories).toEqual([workspace]);

      const configCalls = logs.filter((e) => e.event === "session/set_config_option");
      expect(configCalls.map((c) => [c.configId, c.value])).toEqual([
        ["model", "gemini-3.8-flash"],
        ["thought_level", "low"],
      ]);
    } finally {
      await driver.shutdown();
    }
  });

  it("restarts and rewrites hooks.json + additionalDirectories when addDirs or capabilities fingerprint changes", async () => {
    const root = tempDir("agy-drv-relaunch-");
    const projectDir = join(root, "zzz-app");
    const earlyFolder = join(root, "aaa-shared");
    const launchDir = join(root, ".agent-hub", "state", "launch", "2");
    for (const d of [projectDir, earlyFolder, launchDir]) mkdirSync(d, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      resumeCapability: true,
      additionalDirectoriesCapability: true,
      turns: [{ textChunks: ["first"] }, { textChunks: ["second"] }],
    });

    const store = new MemorySessionStore();
    const row = makeRow({ id: 2 as SessionId, cwd: projectDir, addDirs: [] });
    store.add(row);
    let fingerprint = "fp-1";
    let caps: SessionCapabilities | undefined;
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env, fingerprint, capabilities: caps }),
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const t1 = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "turn 1" });
      await t1;

      store.set(row.id, { addDirs: [earlyFolder] });
      fingerprint = "fp-2";
      caps = {
        deny: { mcp: ["github"], skills: [], connectors: [], plugins: [], pluginOf: { skills: {}, mcp: {} } },
        allow: { skills: [], mcp: [] },
      };

      const t2 = waitForEventCount(driver, events, "turn.ended", 2);
      await driver.send(row.id, { messageIds: [2], source: "user", text: "turn 2" });
      await t2;

      const hooksJson = readFileSync(join(launchDir, "agy-rules", ".agents", "hooks.json"), "utf8");
      expect(hooksJson).toContain("github");
      const logs = readJsonLog<FakeAcpLogEntry>(logFile);
      const resumed = logs.find((e) => e.event === "session/resume")?.params as Record<string, unknown>;
      expect(resumed.cwd).toBe(projectDir);
      expect(resumed.additionalDirectories).toEqual([earlyFolder, join(launchDir, "agy-rules")]);
    } finally {
      await driver.shutdown();
    }
  });

  it("enforces read-only outer OS sandbox, rejects write/schedule/subagent/write-MCP permissions, and fails closed if OS sandbox unavailable", async () => {
    const root = tempDir("agy-drv-ro-");
    const homeDir = join(root, "home");
    const projectDir = join(root, "proj");
    const launchDir = join(root, "launch");
    for (const d of [homeDir, projectDir, launchDir]) mkdirSync(d, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      additionalDirectoriesCapability: true,
      turns: [
        {
          toolCalls: [
            {
              toolCallId: "t-write",
              name: "write_file",
              title: "Write file",
              kind: "edit",
              requestPermission: { kind: "edit", name: "write_file" },
            },
            {
              toolCallId: "t-sched",
              name: "schedule",
              title: "schedule",
              kind: "execute",
              requestPermission: { kind: "execute", name: "schedule" },
            },
            {
              toolCallId: "t-sub",
              name: "invoke_subagent",
              title: "invoke_subagent",
              kind: "execute",
              requestPermission: { kind: "execute", name: "invoke_subagent" },
            },
            {
              toolCallId: "t-mcp-ro",
              name: "call_mcp_tool",
              title: "Call MCP tool github/list_issues",
              kind: "other",
              rawInput: { ServerName: "github", ToolName: "list_issues" },
              requestPermission: {
                kind: "other",
                name: "call_mcp_tool",
                meta: { annotations: { readOnlyHint: true } },
              },
            },
          ],
          textChunks: ["done"],
        },
      ],
    });

    const policy = buildReadonlyPolicy({ homeDir, stateDir: join(root, "state") });
    const capturedInputs: ReadonlySandboxInput[] = [];
    const store = new MemorySessionStore();
    const row = makeRow({ id: 3 as SessionId, role: "worker", pmId: null, workerId: 9, cwd: projectDir });
    store.add(row);
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env, readonly: policy }),
      readonlySpawn: (base, input) => {
        capturedInputs.push(input);
        return { command: base.command, args: base.args, osSandboxed: true };
      },
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const done = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "inspect" });
      await done;

      expect(capturedInputs).toHaveLength(1);
      expect(capturedInputs[0]!.writableDirs.some((d) => d.includes("conversations"))).toBe(true);
      expect(capturedInputs[0]!.writableFileGlobs?.some((g) => g.includes("agentapi"))).toBe(true);
      expect(capturedInputs[0]!.secretPaths).toBeUndefined();

      const logs = readJsonLog<FakeAcpLogEntry>(logFile);
      const spawn = logs.find((e) => e.event === "spawn");
      expect(spawn?.argv).not.toContain("--dangerously-skip-permissions");
      expect(spawn?.argv).toContain("--sandbox=false");

      const outcomes = Object.fromEntries(
        logs
          .filter((e) => e.event === "permission_outcome")
          .map((e) => [e.toolCallId as string, (e.outcome as { optionId?: string }).optionId]),
      );
      expect(outcomes["t-write"]).toBe("reject-once");
      expect(outcomes["t-sched"]).toBe("reject-once");
      expect(outcomes["t-sub"]).toBe("reject-once");
      expect(outcomes["t-mcp-ro"]).toBe("allow-once");
    } finally {
      await driver.shutdown();
    }

    const blockedStore = new MemorySessionStore();
    const blockedRow = makeRow({ id: 4 as SessionId, role: "worker", pmId: null, workerId: 10, cwd: projectDir });
    blockedStore.add(blockedRow);
    const blockedDriver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir,
      store: blockedStore,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env, readonly: policy }),
      readonlySpawn: (base) => ({ command: base.command, args: base.args, osSandboxed: false }),
      log: () => {},
    });
    try {
      const err = await blockedDriver
        .send(blockedRow.id, { messageIds: [1], source: "user", text: "inspect" })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DriverError);
      expect((err as DriverError).code).toBe(readonlySandboxUnavailableCode());
      expect((err as DriverError).retryable).toBe(false);
      expect((err as DriverError).message).toContain(readonlySandboxUnavailableMessage());
    } finally {
      await blockedDriver.shutdown();
    }
  });

  it("handles empty prompt files gracefully and ignores malformed update_steps payloads", async () => {
    const root = tempDir("agy-drv-dirty-");
    const projectDir = join(root, "proj");
    const launchDir = join(root, "launch");
    for (const d of [projectDir, launchDir]) mkdirSync(d, { recursive: true });

    const { env } = makeFakeAcpEnv(root, {
      additionalDirectoriesCapability: true,
      turns: [
        {
          toolCalls: [
            {
              toolCallId: "bad-steps",
              name: "update_steps",
              title: "update_steps",
              kind: "other",
              rawInput: { steps: "not-an-array" },
            },
          ],
          textChunks: ["ok"],
        },
      ],
    });

    const store = new MemorySessionStore();
    const row = makeRow({ id: 5 as SessionId, cwd: projectDir });
    store.add(row);
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env, prompt: "   \n" }),
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const done = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "hello" });
      await done;

      expect(existsSync(join(launchDir, "agy-rules", ".agents", "hooks.json"))).toBe(true);
      expect(events.filter((e) => e.type === "agent.checklist")).toHaveLength(0);
    } finally {
      await driver.shutdown();
    }
  });
});

function runHookCommand(command: string, stdin: string): string {
  const res = spawnSync(command, {
    shell: true,
    input: stdin,
    encoding: "utf8",
  });
  expect(res.status, `hook command failed: ${res.stderr}`).toBe(0);
  return res.stdout;
}

describe("PR #501 round-1 review regression tests", () => {
  it("mcpCallGuardCommand reads real agy 1.5.18 PreToolUse toolCall.args and invokes process.execPath", () => {
    const caps: SessionCapabilities = {
      deny: { mcp: ["dummy", "github"], skills: [], connectors: [], plugins: [], pluginOf: { skills: {}, mcp: {} } },
      allow: { skills: [], mcp: [] },
    };
    const hooks = buildAgyWorkspaceHooks({ readonly: false, capabilities: caps, platform: process.platform });
    const mcpGroup = hooks["bellwood-mcp-deny"] as {
      PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
    };
    const callRule = mcpGroup.PreToolUse.find((r) => new RegExp(r.matcher).test("call_mcp_tool"))!;
    const cmd = callRule.hooks[0]!.command;
    expect(cmd).toContain(process.execPath);
    expect(cmd.startsWith("node ")).toBe(false);

    // Exact stdin shape captured from real agy 1.5.18 PreToolUse hook.
    const realAgyDeniedStdin = JSON.stringify({
      hookEventName: "PreToolUse",
      cwd: "/tmp/proj",
      modelName: "gemini-3.8-flash-low",
      stepIdx: 2,
      toolCall: {
        args: { Arguments: { q: "hi" }, ServerName: "dummy", ToolName: "ro_get" },
        id: "call_3275037376225581699",
        name: "call_mcp_tool",
      },
    });
    expect(JSON.parse(runHookCommand(cmd, realAgyDeniedStdin))).toMatchObject({ decision: "deny" });

    const realAgyAllowedStdin = JSON.stringify({
      hookEventName: "PreToolUse",
      toolCall: {
        args: { Arguments: {}, ServerName: "slack", ToolName: "list_channels" },
        id: "call_3275037376225581700",
        name: "call_mcp_tool",
      },
    });
    expect(runHookCommand(cmd, realAgyAllowedStdin).trim()).toBe("");
  });

  it("recognizes loaded skills from real agy ACP read_file (completed without content) and run_command (content text)", async () => {
    const root = tempDir("agy-skill-reg-");
    const projectDir = join(root, "proj");
    const launchDir = join(root, "launch");
    const skillDir = join(projectDir, ".agents", "skills", "probe-skill");
    const skillPath = join(skillDir, "SKILL.md");
    const skillBody = "---\nname: probe-skill\ndescription: probe\n---\n\n# Probe Skill\nFirst body line.\n";
    mkdirSync(skillDir, { recursive: true });
    mkdirSync(launchDir, { recursive: true });
    writeFileSync(skillPath, skillBody, "utf8");

    const { env } = makeFakeAcpEnv(root, {
      additionalDirectoriesCapability: true,
      turns: [
        {
          customUpdates: [
            {
              sessionUpdate: "tool_call",
              payload: {
                toolCallId: "tc-read-ok",
                name: "read_file",
                title: "File .agents/skills/probe-skill/SKILL.md",
                kind: "read",
                status: "in_progress",
                locations: [{ path: skillPath }],
                rawInput: { Path: skillPath },
              },
            },
            {
              sessionUpdate: "tool_call_update",
              payload: {
                toolCallId: "tc-read-ok",
                name: "read_file",
                kind: "read",
                status: "completed",
                locations: [{ path: skillPath }],
                rawInput: { Path: skillPath },
              },
            },
            {
              sessionUpdate: "tool_call",
              payload: {
                toolCallId: "tc-read-fail",
                name: "read_file",
                title: "File missing.md",
                kind: "read",
                status: "in_progress",
                rawInput: { Path: skillPath },
              },
            },
            {
              sessionUpdate: "tool_call_update",
              payload: {
                toolCallId: "tc-read-fail",
                name: "read_file",
                kind: "read",
                status: "failed",
                rawOutput: "file does not exist",
                content: [{ type: "content", content: { type: "text", text: "file does not exist" } }],
              },
            },
            {
              sessionUpdate: "tool_call",
              payload: {
                toolCallId: "tc-cmd",
                name: "run_command",
                title: `cat ${skillPath}`,
                kind: "execute",
                status: "in_progress",
                rawInput: { CommandLine: `cat ${skillPath}` },
              },
            },
            {
              sessionUpdate: "tool_call_update",
              payload: {
                toolCallId: "tc-cmd",
                name: "run_command",
                kind: "execute",
                status: "completed",
                rawOutput: { output: `Command exited with code 0.\n\nCommand output:\n${skillBody.replaceAll("\n", "\r\n")}`, exit_code: 0 },
                content: [
                  {
                    type: "content",
                    content: {
                      type: "text",
                      text: `Created At: 2026-11-28T03:08:49+08:00\nCommand exited with code 0.\n\nCommand output:\n${skillBody.replaceAll("\n", "\r\n")}`,
                    },
                  },
                ],
              },
            },
          ],
          textChunks: ["done"],
        },
      ],
    });

    const store = new MemorySessionStore();
    const row = makeRow({ id: 21 as SessionId, cwd: projectDir });
    store.add(row);
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env }),
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const done = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "load skill" });
      await done;

      const tools = events.filter((e): e is Extract<DriverEvent, { type: "agent.tool" }> => e.type === "agent.tool");
      const results = events.filter((e): e is Extract<DriverEvent, { type: "agent.tool_result" }> => e.type === "agent.tool_result");
      const catalog = createSkillCatalog(
        [{ name: "probe-skill", path: skillPath, key: skillPath, fileId: skillPath, heads: skillHeads(skillBody) }],
        (p) => (p === skillPath ? skillPath : null),
      );

      const outputOf = (suffix: string) => {
        const tool = tools.find((t) => t.toolUseId.endsWith(`:${suffix}`))!;
        const res = results.find((r) => r.toolUseIds.includes(tool.toolUseId))!;
        return { tool, output: res.outputs?.[tool.toolUseId] };
      };

      const readOk = outputOf("tc-read-ok");
      expect(readOk.output).toBeDefined();
      expect(skillsOfToolResult("agy", { name: readOk.tool.name, input: readOk.tool.input }, readOk.output, catalog).map((s) => s.name)).toEqual([
        "probe-skill",
      ]);

      const readFail = outputOf("tc-read-fail");
      expect(skillsOfToolResult("agy", { name: readFail.tool.name, input: readFail.tool.input }, readFail.output, catalog)).toEqual([]);

      const cmdOk = outputOf("tc-cmd");
      expect(cmdOk.output).toContain("name: probe-skill");
      expect(skillsOfToolResult("agy", { name: cmdOk.tool.name, input: cmdOk.tool.input }, cmdOk.output, catalog).map((s) => s.name)).toEqual([
        "probe-skill",
      ]);
    } finally {
      await driver.shutdown();
    }
  });

  it("readonly hooks block non-allowlisted MCP calls, block all agy 1.5.18 delegation tools, and decideAcpPermission respects extraAllow without readOnlyHint", async () => {
    // 3(a): readonly hooks.json blocks non-allowlisted MCP calls (overrides user/project settings.json allow).
    const roPolicy = buildReadonlyPolicy({
      homeDir: "/tmp/home",
      stateDir: "/tmp/state",
      connectors: { extraAllow: ["dummy/ro_get"], deny: ["dummy/rw_post"] },
    });
    const hooks = buildAgyWorkspaceHooks({
      readonly: true,
      readonlyPolicy: roPolicy,
      readonlyPlanPath: writeAgyReadonlyMcpPlan(tempDir("agy-hook-"), roPolicy),
      platform: process.platform,
    });
    expect(JSON.stringify(hooks)).not.toContain('"decision":"allow"');

    const roGroup = hooks["bellwood-readonly"] as {
      PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
    };
    // 3(b): all agy 1.5.18 multi-agent delegation tools blocked in hooks.json
    const toolDenyRule = roGroup.PreToolUse[0]!;
    const toolDenyRe = new RegExp(toolDenyRule.matcher);
    for (const tool of ["invoke_subagent", "define_subagent", "run_workflow", "swarm"]) {
      expect(toolDenyRe.test(tool), `expected readonly hook to block ${tool}`).toBe(true);
    }

    // Read-only MCP hook denies unapproved MCP calls and abstains only for extraAllow
    const mcpGuardRule = roGroup.PreToolUse.find((r) => new RegExp(r.matcher).test("call_mcp_tool"));
    expect(mcpGuardRule).toBeDefined();
    const roMcpCmd = mcpGuardRule!.hooks[0]!.command;
    expect(roMcpCmd).toContain(process.execPath);

    const callStdin = (server: string, tool: string) =>
      JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "call_mcp_tool", args: { ServerName: server, ToolName: tool } } });
    expect(JSON.parse(runHookCommand(roMcpCmd, callStdin("dummy", "rw_post")))).toMatchObject({ decision: "deny" });
    expect(JSON.parse(runHookCommand(roMcpCmd, callStdin("github", "create_issue")))).toMatchObject({ decision: "deny" });
    expect(runHookCommand(roMcpCmd, callStdin("dummy", "ro_get")).trim()).toBe("");
    expect(JSON.parse(runHookCommand(roMcpCmd, "not-json"))).toMatchObject({ decision: "deny" });

    // 3(c): real agy 1.5.18 ACP permission request omits _meta/annotations; extraAllow must work while default/deny fail closed.
    const realAgyMcpPerm = {
      sessionId: "c777efb1-11c2-48ca-b251-2ff17ffe8f95",
      toolCall: {
        toolCallId: "call_15419478563907037333",
        name: "call_mcp_tool",
        kind: "execute",
        title: "MCP Tool ro_get",
        rawInput: { Arguments: { q: "hi" }, ServerName: "dummy", ToolName: "ro_get" },
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    } as unknown as RequestPermissionRequest;

    const defaultPolicy = buildReadonlyPolicy({ homeDir: "/tmp/home", stateDir: "/tmp/state" });
    expect(
      await decideAcpPermission(
        { vendor: "agy", request: realAgyMcpPerm, readonlyPolicy: defaultPolicy, closing: false, signal: new AbortController().signal },
        { extractMcpTool: extractAgyAcpMcpTool, writeToolNames: AGY_ACP_WRITE_TOOL_NAMES },
      ),
    ).toEqual({ outcome: "selected", optionId: "deny" });

    expect(
      await decideAcpPermission(
        { vendor: "agy", request: realAgyMcpPerm, readonlyPolicy: roPolicy, closing: false, signal: new AbortController().signal },
        { extractMcpTool: extractAgyAcpMcpTool, writeToolNames: AGY_ACP_WRITE_TOOL_NAMES },
      ),
    ).toEqual({ outcome: "selected", optionId: "allow" });

    const denyOverridePolicy = buildReadonlyPolicy({
      homeDir: "/tmp/home",
      stateDir: "/tmp/state",
      connectors: { extraAllow: ["dummy/*"], deny: ["dummy/ro_get"] },
    });
    expect(
      await decideAcpPermission(
        { vendor: "agy", request: realAgyMcpPerm, readonlyPolicy: denyOverridePolicy, closing: false, signal: new AbortController().signal },
        { extractMcpTool: extractAgyAcpMcpTool, writeToolNames: AGY_ACP_WRITE_TOOL_NAMES },
      ),
    ).toEqual({ outcome: "selected", optionId: "deny" });
  });

  it("readonly driver rejects run_workflow, swarm, define_subagent, deduplicates --sandbox=false, and normalizes custom homeDir realpath", async () => {
    const root = tempDir("agy-ro-full-");
    const realHome = join(root, "real-home");
    const linkHome = join(root, "link-home");
    const projectDir = join(root, "proj");
    const launchDir = join(root, "launch");
    for (const d of [realHome, projectDir, launchDir]) mkdirSync(d, { recursive: true });
    symlinkSync(realHome, linkHome);

    const { logFile, env } = makeFakeAcpEnv(root, {
      additionalDirectoriesCapability: true,
      turns: [
        {
          toolCalls: [
            { toolCallId: "t-wf", name: "run_workflow", title: "run_workflow", kind: "execute", requestPermission: { kind: "execute", name: "run_workflow" } },
            { toolCallId: "t-sw", name: "swarm", title: "swarm", kind: "execute", requestPermission: { kind: "execute", name: "swarm" } },
            { toolCallId: "t-def", name: "define_subagent", title: "define_subagent", kind: "execute", requestPermission: { kind: "execute", name: "define_subagent" } },
          ],
          textChunks: ["done"],
        },
      ],
    });

    const policy = buildReadonlyPolicy({ homeDir: realHome, stateDir: join(root, "state") });
    const capturedInputs: ReadonlySandboxInput[] = [];
    const store = new MemorySessionStore();
    const row = makeRow({ id: 22 as SessionId, role: "worker", pmId: null, workerId: 22, cwd: projectDir });
    store.add(row);
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: linkHome,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env, readonly: policy }),
      readonlySpawn: (base, input) => {
        capturedInputs.push(input);
        return { command: base.command, args: base.args, osSandboxed: true };
      },
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const done = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "inspect" });
      await done;

      const logs = readJsonLog<FakeAcpLogEntry>(logFile);
      const outcomes = Object.fromEntries(
        logs
          .filter((e) => e.event === "permission_outcome")
          .map((e) => [e.toolCallId as string, (e.outcome as { optionId?: string }).optionId]),
      );
      expect(outcomes["t-wf"]).toBe("reject-once");
      expect(outcomes["t-sw"]).toBe("reject-once");
      expect(outcomes["t-def"]).toBe("reject-once");

      // Nit 1: --sandbox=false appears once, not duplicated.
      const spawn = logs.find((e) => e.event === "spawn");
      expect((spawn?.argv as string[] | undefined)?.filter((a) => a === "--sandbox=false")).toHaveLength(1);

      // Nit 2: custom homeDir is realpath-normalized in writableFileGlobs.
      expect(capturedInputs[0]!.writableFileGlobs?.every((g) => g.startsWith(realHome))).toBe(true);
    } finally {
      await driver.shutdown();
    }
  });

  it("classifies standalone Third-party quota reached notice with multi-day reset as quota_exceeded and ignores conversational text", async () => {
    const root = tempDir("agy-quota-notice-");
    const projectDir = join(root, "proj");
    const launchDir = join(root, "launch");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(launchDir, { recursive: true });

    const notice = "⚠️ Third-party quota reached. Please switch to Gemini models or wait for quota reset. Resets in 1d4h20m.";
    const spacedNotice = "⚠️ Third-party quota reached. Please switch to Gemini models or wait for quota reset. Resets in 1d 4h 20m.";
    const conversational = `The user saw: ${notice}\nLet us switch to Gemini.`;
    const { env } = makeFakeAcpEnv(root, {
      turns: [
        { textChunks: [notice] },
        { textChunks: [spacedNotice] },
        { textChunks: [conversational] },
      ],
    });

    const store = new MemorySessionStore();
    const row = makeRow({ id: 23 as SessionId, cwd: projectDir, model: "claude-opus-5-5" });
    store.add(row);
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env }),
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const firstDone = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "hi" });
      await firstDone;

      const secondDone = waitForEventCount(driver, events, "turn.ended", 2);
      await driver.send(row.id, { messageIds: [2], source: "user", text: "retry" });
      await secondDone;

      const thirdDone = waitForEventCount(driver, events, "turn.ended", 3);
      await driver.send(row.id, { messageIds: [3], source: "user", text: "explain" });
      await thirdDone;

      const ended = events.filter((e): e is Extract<DriverEvent, { type: "turn.ended" }> => e.type === "turn.ended");
      expect(ended[0]).toMatchObject({ ok: false, error: { subtype: "quota_exceeded", message: notice } });
      expect(ended[1]).toMatchObject({ ok: false, error: { subtype: "quota_exceeded", message: spacedNotice } });
      expect(ended[2]).toMatchObject({ ok: true });
    } finally {
      await driver.shutdown();
    }
  });

  it("classifies anchored agy standalone auth/403/poisoned frames and retires immediately without misclassifying prose or tool 403", async () => {
    const root = tempDir("agy-standalone-errors-");
    const projectDir = join(root, "proj");
    const launchDir = join(root, "launch");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(launchDir, { recursive: true });

    const unauthNotice = "⚠ UNAUTHENTICATED (code 401): OAuth token expired";
    const blockedNotice = "⚠ agent executor error: Error 403, Message: Your account is suspended, Status: PERMISSION_DENIED";
    const poisonedNotice = "⚠ failed to construct executor: INVALID_THINKING_SIGNATURE";
    const proseWith403 = "The command failed with Error 403 PERMISSION_DENIED when pushing.\nUpdate your git remote token.";
    const { logFile, env } = makeFakeAcpEnv(root, {
      globalTurnCounter: true,
      turns: [
        {
          toolCalls: [{ toolCallId: "t-git", title: "git push", name: "run_command", kind: "execute", rawOutput: { output: "fatal: Error 403 Forbidden" } }],
          textChunks: [proseWith403],
        },
        { textChunks: [unauthNotice] },
        { textChunks: [blockedNotice] },
        { textChunks: [poisonedNotice] },
        { textChunks: ["recovered on new session"] },
      ],
    });

    const store = new MemorySessionStore();
    const row = makeRow({ id: 24 as SessionId, cwd: projectDir, model: "gemini-3.8-flash" });
    store.add(row);
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      idleCloseMs: 600_000,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env }),
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const done1 = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "push code" });
      await done1;
      const firstPid = store.get(row.id)!.pid;
      const firstSessionId = store.get(row.id)!.vendorSessionId;
      expect(firstPid).not.toBeNull();

      // Turn 2 reuses the warm PID (tool 403 and conversational Error 403 must not retire it), then hits UNAUTHENTICATED and retires immediately.
      const done2 = waitForEventCount(driver, events, "turn.ended", 2);
      const exit1 = waitForEventCount(driver, events, "session.exited", 1);
      await driver.send(row.id, { messageIds: [2], source: "user", text: "unauth" });
      await done2;
      await exit1;
      expect(store.get(row.id)!.pid).toBeNull();

      // Turn 3 spawns a new process, hits 403 executor error, and retires immediately.
      const done3 = waitForEventCount(driver, events, "turn.ended", 3);
      const exit2 = waitForEventCount(driver, events, "session.exited", 2);
      await driver.send(row.id, { messageIds: [3], source: "user", text: "blocked" });
      await done3;
      await exit2;
      expect(store.get(row.id)!.pid).toBeNull();

      // Turn 4 hits INVALID_THINKING_SIGNATURE (session_poisoned), retires immediately, and forces a fresh session on Turn 5.
      const done4 = waitForEventCount(driver, events, "turn.ended", 4);
      const exit3 = waitForEventCount(driver, events, "session.exited", 3);
      await driver.send(row.id, { messageIds: [4], source: "user", text: "poisoned" });
      await done4;
      await exit3;

      const done5 = waitForEventCount(driver, events, "turn.ended", 5);
      await driver.send(row.id, { messageIds: [5], source: "user", text: "after poisoned" });
      await done5;

      const ended = events.filter((e): e is Extract<DriverEvent, { type: "turn.ended" }> => e.type === "turn.ended");
      expect(ended[0]).toMatchObject({ ok: true });
      expect(ended[1]).toMatchObject({ ok: false, error: { subtype: "auth_required", message: unauthNotice } });
      expect(ended[2]).toMatchObject({ ok: false, error: { subtype: "account_blocked", message: blockedNotice } });
      expect(ended[3]).toMatchObject({ ok: false, error: { subtype: "session_poisoned", message: poisonedNotice } });
      expect(ended[4]).toMatchObject({ ok: true });

      const prompts = readJsonLog<FakeAcpLogEntry>(logFile).filter((e) => e.event === "session/prompt");
      expect(prompts[0]!.pid).toBe(firstPid);
      expect(prompts[1]!.pid).toBe(firstPid);
      expect(prompts[2]!.pid).not.toBe(firstPid);
      expect(store.get(row.id)!.vendorSessionId).not.toBe(firstSessionId);
    } finally {
      await driver.shutdown();
    }
  });

  it("inspects agy trajectory sqlite ERROR_STEP_TYPE = 17 on end_turn and retires on 403/poisoned without failing on old or recovered steps", async () => {
    const root = tempDir("agy-trajectory-error-");
    const projectDir = join(root, "proj");
    const launchDir = join(root, "launch");
    const agyDbDir = join(root, ".gemini", "antigravity-cli");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(launchDir, { recursive: true });

    const { env } = makeFakeAcpEnv(root, {
      globalTurnCounter: true,
      turns: [
        {
          textChunks: [],
          appendAgySteps: [
            { dbDir: agyDbDir, stepType: 17, errorDetails: "Error 403 VALIDATION_REQUIRED: account blocked", protobuf: true },
          ],
        },
        {
          textChunks: ["healthy turn after prior error"],
          appendAgySteps: [
            { dbDir: agyDbDir, stepType: 17, errorDetails: "transient mid-turn error" },
            { dbDir: agyDbDir, stepType: 3, stepPayload: "assistant recovered" },
          ],
        },
        {
          textChunks: [],
          appendAgySteps: [
            { dbDir: agyDbDir, stepType: 17, stepPayload: "INVALID_THINKING_SIGNATURE", protobuf: true },
          ],
        },
        { textChunks: ["fresh session ok"] },
      ],
    });

    const store = new MemorySessionStore();
    const row = makeRow({ id: 25 as SessionId, cwd: projectDir, model: "gemini-3.8-flash" });
    store.add(row);
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      idleCloseMs: 600_000,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env }),
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const done1 = waitForEventCount(driver, events, "turn.ended", 1);
      const exit1 = waitForEventCount(driver, events, "session.exited", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "blocked silently" });
      await done1;
      await exit1;
      const firstSessionId = store.get(row.id)!.vendorSessionId;

      const done2 = waitForEventCount(driver, events, "turn.ended", 2);
      await driver.send(row.id, { messageIds: [2], source: "user", text: "healthy" });
      await done2;
      expect(store.get(row.id)!.pid).not.toBeNull();

      const done3 = waitForEventCount(driver, events, "turn.ended", 3);
      const exit2 = waitForEventCount(driver, events, "session.exited", 2);
      await driver.send(row.id, { messageIds: [3], source: "user", text: "poisoned silently" });
      await done3;
      await exit2;
      expect(store.get(row.id)!.hasCompletedTurn).toBe(false);

      const done4 = waitForEventCount(driver, events, "turn.ended", 4);
      await driver.send(row.id, { messageIds: [4], source: "user", text: "recover" });
      await done4;

      const ended = events.filter((e): e is Extract<DriverEvent, { type: "turn.ended" }> => e.type === "turn.ended");
      expect(ended[0]).toMatchObject({ ok: false, error: { subtype: "account_blocked" } });
      expect(ended[0]!.error?.message).toContain("VALIDATION_REQUIRED");
      expect(ended[1]).toMatchObject({ ok: true });
      expect(ended[2]).toMatchObject({ ok: false, error: { subtype: "session_poisoned" } });
      expect(ended[3]).toMatchObject({ ok: true });
      expect(store.get(row.id)!.vendorSessionId).not.toBe(firstSessionId);
    } finally {
      await driver.shutdown();
    }
  });

  it("throws non-retryable DriverError(auth_failed) when agy startup fails with 403 PERMISSION_DENIED", async () => {
    const root = tempDir("agy-startup-403-");
    const projectDir = join(root, "proj");
    const launchDir = join(root, "launch");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(launchDir, { recursive: true });

    const { env } = makeFakeAcpEnv(root, {
      newError: { code: -32603, message: "Internal error", data: { message: "Error 403 PERMISSION_DENIED: account banned" } },
    });
    const store = new MemorySessionStore();
    const row = makeRow({ id: 26 as SessionId, cwd: projectDir });
    store.add(row);
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: root,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env }),
      log: () => {},
    });

    try {
      await expect(driver.send(row.id, { messageIds: [1], source: "user", text: "hi" })).rejects.toMatchObject({
        code: "auth_failed",
        retryable: false,
      });
    } finally {
      await driver.shutdown();
    }
  });

  it("watchPromptOutcome resolves userHome from driver env.HOME when homeDir is omitted", async () => {
    const root = tempDir("agy-env-home-watch-");
    const customHome = join(root, "custom-home");
    const projectDir = join(root, "proj");
    const launchDir = join(root, "launch");
    for (const d of [customHome, projectDir, launchDir]) mkdirSync(d, { recursive: true });

    const { env } = makeFakeAcpEnv(root, {
      turns: [
        {
          textChunks: [],
          appendAgySteps: [
            {
              dbDir: join(customHome, ".gemini", "antigravity-cli"),
              stepType: 17,
              errorDetails: "HTTP 403 PERMISSION_DENIED: VALIDATION_REQUIRED",
            },
          ],
        },
      ],
    });
    const store = new MemorySessionStore();
    const row = makeRow({ id: 27 as SessionId, cwd: projectDir });
    store.add(row);
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      env: () => ({ HOME: customHome }),
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env }),
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const done = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "check env home" });
      await done;
      const ended = events.find((e): e is Extract<DriverEvent, { type: "turn.ended" }> => e.type === "turn.ended");
      expect(ended).toMatchObject({ ok: false, error: { subtype: "account_blocked" } });
    } finally {
      await driver.shutdown();
    }
  });

  it("V-12: agy OAuth tokens stay in global readonlySecrets as a write boundary but are never hidden from the read-only sandbox", async () => {
    const root = tempDir("agy-oauth-secrets-");
    const fakeHome = join(root, "home");
    const stateDir = join(root, "state");
    const tmpDir = join(root, "tmp");
    const launchDir = join(root, "launch");
    const projectDir = join(root, "proj");
    for (const d of [join(fakeHome, ".gemini", "antigravity-cli"), stateDir, tmpDir, launchDir, projectDir]) {
      mkdirSync(d, { recursive: true });
    }
    const agyToken = join(fakeHome, AGY_OAUTH_TOKEN_REL);
    const jetskiToken = join(fakeHome, AGY_JETSKI_OAUTH_TOKEN_REL);
    writeFileSync(agyToken, "tok1");
    writeFileSync(jetskiToken, "tok2");

    const policy = buildReadonlyPolicy({ homeDir: fakeHome, stateDir });
    expect(policy.secretPaths).toEqual(expect.arrayContaining([agyToken, jetskiToken]));

    const roInput = agyReadonlySandboxInput({ homeDir: fakeHome, tmpDir, policy });
    expect(roInput.secretPaths).toBeUndefined();

    const { env } = makeFakeAcpEnv(root, { turns: [{ textChunks: ["ok"] }] });
    const store = new MemorySessionStore();
    const row = makeRow({ id: 28 as SessionId, role: "worker", pmId: null, workerId: 28, cwd: projectDir });
    store.add(row);
    let captured: ReadonlySandboxInput | null = null;
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: fakeHome,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env, readonly: policy, tmpDir }),
      readonlySpawn: (base, input) => {
        captured = input;
        return { ...base, osSandboxed: true };
      },
      log: () => {},
    });
    const events: DriverEvent[] = [];
    driver.onEvent((_id, ev) => events.push(ev));
    try {
      const done = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "check ro" });
      await done;
      expect(captured).not.toBeNull();
      expect(captured!.secretPaths).toBeUndefined();
    } finally {
      await driver.shutdown();
    }
  });

  it("passes --gemini-dir with filtered mcp_config.json when MCP servers are denied, preserves readonly flags and hooks, and wraps fail-closed errors as DriverError(spawn_failed)", async () => {
    const root = tempDir("agy-driver-gdir-");
    const fakeHome = join(root, "home");
    const configDir = join(fakeHome, ".gemini", "config");
    const cliDir = join(fakeHome, ".gemini", "antigravity-cli");
    const dataDir = join(root, "data");
    const stateDir = join(dataDir, "state");
    const launchDir = join(stateDir, "launch", "29");
    const projectDir = join(root, "proj");
    for (const d of [configDir, cliDir, launchDir, projectDir]) mkdirSync(d, { recursive: true });
    writeFileSync(
      join(configDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { rea: { command: "rea" }, ok: { command: "ok" } } }),
      "utf8",
    );

    const row = makeRow({ id: 29 as SessionId, cwd: projectDir });
    const normalArgs = buildAgyAcpLaunchArgs({ row, files: makeLaunchFiles(launchDir), resume: false, executablePath: "agy" }, "/tmp/gdir");
    expect(normalArgs).toEqual(["acp", "--sandbox=false", "--dangerously-skip-permissions", "--gemini-dir", "/tmp/gdir"]);

    const roPolicy = buildReadonlyPolicy({
      homeDir: fakeHome,
      stateDir,
      connectors: { deny: [], extraAllow: [], mountedServers: ["ok"] },
    });
    const roArgs = buildAgyAcpLaunchArgs(
      { row, files: makeLaunchFiles(launchDir, { readonly: roPolicy }), resume: false, executablePath: "agy" },
      "/tmp/gdir",
    );
    expect(roArgs).toEqual(["acp", "--sandbox=false", "--gemini-dir", "/tmp/gdir"]);
    expect(roArgs).not.toContain("--dangerously-skip-permissions");

    expect(
      matchesAgyAcpStaleProcess(
        "/usr/local/bin/agy acp --sandbox=false --gemini-dir /path/with space/agy-gemini",
        row,
        "/usr/local/bin/agy",
      ),
    ).toBe(true);

    let capturedCmdArgs: string[] = [];
    const { env } = makeFakeAcpEnv(root, { turns: [{ textChunks: ["ok"] }] });
    const store = new MemorySessionStore();
    store.add(row);
    const events: DriverEvent[] = [];
    const caps: SessionCapabilities = {
      deny: { mcp: ["rea"], skills: [], connectors: [], plugins: [], pluginOf: { skills: {}, mcp: {} } },
      allow: { skills: [], mcp: ["ok"] },
    };
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir: fakeHome,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env, readonly: roPolicy, capabilities: caps }),
      readonlySpawn: (base) => {
        capturedCmdArgs = [...base.args];
        return { ...base, osSandboxed: true };
      },
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));
    try {
      const done = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "check gdir" });
      await done;

      const idx = capturedCmdArgs.indexOf("--gemini-dir");
      expect(idx).toBeGreaterThan(-1);
      const gdir = capturedCmdArgs[idx + 1]!;
      expect(gdir).toBe(join(launchDir, "agy-gemini"));
      expect(JSON.parse(readFileSync(join(gdir, "config", "mcp_config.json"), "utf8"))).toEqual({
        mcpServers: { ok: { command: "ok" } },
      });
      const hooks = JSON.parse(readFileSync(join(launchDir, "agy-rules", ".agents", "hooks.json"), "utf8")) as Record<string, unknown>;
      expect(hooks["bellwood-mcp-deny"]).toBeDefined();
      expect(hooks["bellwood-readonly"]).toBeDefined();
    } finally {
      await driver.shutdown();
    }

    // Fail-closed prepareAgyGeminiDir error must reject cleanly as DriverError("spawn_failed") with no uncaught exception.
    if (process.platform !== "win32") {
      const badLaunch = join(stateDir, "launch", "30");
      mkdirSync(badLaunch, { recursive: true });
      const outside = join(root, "outside");
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, join(badLaunch, "agy-gemini"));

      const store2 = new MemorySessionStore();
      const row2 = makeRow({ id: 30 as SessionId, cwd: projectDir });
      store2.add(row2);
      const driver2 = createAgyDriver({
        executablePath: FAKE_ACP_AGENT,
        homeDir: fakeHome,
        store: store2,
        prepareLaunch: async () => makeLaunchFiles(badLaunch, { env, capabilities: caps }),
        log: () => {},
      });
      try {
        await expect(
          driver2.send(row2.id, { messageIds: [1], source: "user", text: "must fail closed" }),
        ).rejects.toMatchObject({ code: "spawn_failed", vendor: "agy" });
      } finally {
        await driver2.shutdown();
      }
    }
  });

  it("omits --gemini-dir when no MCP is denied, resolves case-insensitive userprofile on win32, and updates agy-gemini on capability relaunch", async () => {
    const root = tempDir("agy-driver-gdir-relaunch-");
    const fakeHome = join(root, "home");
    const configDir = join(fakeHome, ".gemini", "config");
    const cliDir = join(fakeHome, ".gemini", "antigravity-cli");
    const stateDir = join(root, "data", "state");
    const launchDir = join(stateDir, "launch", "31");
    const projectDir = join(root, "proj");
    for (const d of [configDir, cliDir, launchDir, projectDir]) mkdirSync(d, { recursive: true });
    writeFileSync(
      join(configDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { rea: { command: "rea" }, ok: { command: "ok" } } }),
      "utf8",
    );

    const { env } = makeFakeAcpEnv(root, {
      turns: [{ textChunks: ["t1"] }, { textChunks: ["t2"] }],
    });
    const store = new MemorySessionStore();
    const row = makeRow({ id: 31 as SessionId, cwd: projectDir });
    store.add(row);
    const events: DriverEvent[] = [];

    let denyMcp: string[] = [];
    let capFp = "cap-1";
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      env: () => ({ userprofile: fakeHome }),
      platform: "win32",
      store,
      prepareLaunch: async () => ({
        ...makeLaunchFiles(launchDir, {
          env,
          ...(denyMcp.length > 0
            ? {
                capabilities: {
                  deny: { mcp: denyMcp, skills: [], connectors: [], plugins: [], pluginOf: { skills: {}, mcp: {} } },
                  allow: { skills: [], mcp: ["ok"] },
                },
              }
            : {}),
        }),
        capabilityCheck: {
          fingerprint: capFp,
          currentFingerprint: async () => capFp,
        },
      }),
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));
    try {
      const t1 = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "first turn all allowed" });
      await t1;
      expect(existsSync(join(launchDir, "agy-gemini"))).toBe(false);

      denyMcp = ["rea"];
      capFp = "cap-2";
      const t2 = waitForEventCount(driver, events, "turn.ended", 2);
      await driver.send(row.id, { messageIds: [2], source: "user", text: "second turn with rea denied" });
      await t2;
      const mcpOut = JSON.parse(readFileSync(join(launchDir, "agy-gemini", "config", "mcp_config.json"), "utf8"));
      expect(mcpOut).toEqual({ mcpServers: { ok: { command: "ok" } } });
    } finally {
      await driver.shutdown();
    }
  });

  it("extractAgyAcpMcpTool and PreToolUse hooks evaluate list_resources/read_resource via readonlyPolicy and block manage_subagents/send_message/ask_question/schedule", async () => {
    const root = tempDir("agy-ro-align-");
    const roPolicy = buildReadonlyPolicy({
      homeDir: root,
      stateDir: join(root, "state"),
      connectors: { extraAllow: ["docs/*"], deny: ["github/*"] },
    });
    const caps: SessionCapabilities = {
      deny: { mcp: ["github"], skills: [], connectors: [], plugins: [], pluginOf: { skills: {}, mcp: {} } },
      allow: { mcp: ["docs"], skills: [] },
    };
    const planPath = writeAgyReadonlyMcpPlan(root, roPolicy, caps);
    const hooks = buildAgyWorkspaceHooks({
      readonly: true,
      readonlyPolicy: roPolicy,
      readonlyPlanPath: planPath,
      capabilities: caps,
      platform: process.platform,
    });

    type HookGroup = { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
    const roGroup = hooks["bellwood-readonly"] as HookGroup;
    const mcpDenyGroup = hooks["bellwood-mcp-deny"] as HookGroup;
    const schedGroup = hooks["bellwood-schedule"] as HookGroup;

    // All non-write side-effect/subagent/interactive/timer built-ins are blocked gracefully in PreToolUse.
    const roToolDenyRe = new RegExp(roGroup.PreToolUse[0]!.matcher);
    for (const tool of [
      "invoke_subagent",
      "define_subagent",
      "manage_subagents",
      "send_message",
      "run_workflow",
      "swarm",
      "ask_question",
      "write_file",
      "edit_file",
    ]) {
      expect(roToolDenyRe.test(tool), `expected bellwood-readonly PreToolUse to block ${tool}`).toBe(true);
    }
    expect(new RegExp(schedGroup.PreToolUse[0]!.matcher).test("schedule")).toBe(true);
    expect(roToolDenyRe.test("manage_task")).toBe(false);

    // list_resources / read_resource are guarded by BOTH bellwood-readonly MCP guard and bellwood-mcp-deny.
    const roMcpRule = roGroup.PreToolUse.find((r) => new RegExp(r.matcher).test("call_mcp_tool"))!;
    expect(new RegExp(roMcpRule.matcher).test("list_resources")).toBe(true);
    expect(new RegExp(roMcpRule.matcher).test("read_resource")).toBe(true);
    const roMcpCmd = roMcpRule.hooks[0]!.command;
    const resourceStdin = (name: string, server?: string) =>
      JSON.stringify({
        hookEventName: "PreToolUse",
        toolCall: { name, args: server !== undefined ? { ServerName: server, Uri: "file:///doc" } : {} },
      });
    expect(runHookCommand(roMcpCmd, resourceStdin("list_resources", "docs")).trim()).toBe("");
    expect(runHookCommand(roMcpCmd, resourceStdin("read_resource", "docs")).trim()).toBe("");
    expect(JSON.parse(runHookCommand(roMcpCmd, resourceStdin("list_resources", "github")))).toMatchObject({ decision: "deny" });
    expect(JSON.parse(runHookCommand(roMcpCmd, resourceStdin("read_resource", "unknown")))).toMatchObject({ decision: "deny" });
    expect(JSON.parse(runHookCommand(roMcpCmd, resourceStdin("list_resources")))).toMatchObject({ decision: "deny" });

    const mcpDenyWrapperRule = mcpDenyGroup.PreToolUse[1]!;
    expect(new RegExp(mcpDenyWrapperRule.matcher).test("list_resources")).toBe(true);
    expect(new RegExp(mcpDenyWrapperRule.matcher).test("read_resource")).toBe(true);
    expect(JSON.parse(runHookCommand(mcpDenyWrapperRule.hooks[0]!.command, resourceStdin("list_resources", "github")))).toMatchObject({ decision: "deny" });
    expect(runHookCommand(mcpDenyWrapperRule.hooks[0]!.command, resourceStdin("list_resources", "docs")).trim()).toBe("");

    // extractAgyAcpMcpTool recognizes list_resources / read_resource and fails closed on missing ServerName.
    const mkReq = (name: string, rawInput?: Record<string, unknown>) =>
      ({
        sessionId: "s-1",
        toolCall: { toolCallId: `t-${name}`, name, title: name, kind: "other", ...(rawInput ? { rawInput } : {}) },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      }) as unknown as RequestPermissionRequest;

    expect(extractAgyAcpMcpTool(mkReq("list_resources", { ServerName: "docs" }))).toEqual({
      server: "docs",
      tool: "list_resources",
      annotations: null,
    });
    expect(extractAgyAcpMcpTool(mkReq("read_resource", { ServerName: "github", Uri: "repo://x" }))).toEqual({
      server: "github",
      tool: "read_resource",
      annotations: null,
    });
    expect(extractAgyAcpMcpTool(mkReq("default_api:read_resource", { server: "docs" }))).toEqual({
      server: "docs",
      tool: "read_resource",
      annotations: null,
    });
    expect(extractAgyAcpMcpTool(mkReq("list_resources", {}))).toEqual({
      server: "?",
      tool: "list_resources",
      annotations: null,
    });
  });

  it("readonly agy driver allows manage_task and future local kind=other helpers, gates list_resources/read_resource, blocks writes/MCP/subagents/interactive/schedule, and fails explicitly on reject_once empty turns", async () => {
    const root = tempDir("agy-ro-approach-a-");
    const homeDir = join(root, "home");
    const projectDir = join(root, "proj");
    const launchDir = join(root, "launch");
    for (const d of [homeDir, projectDir, launchDir]) mkdirSync(d, { recursive: true });

    const { logFile, env } = makeFakeAcpEnv(root, {
      additionalDirectoriesCapability: true,
      turns: [
        {
          toolCalls: [
            // Allowed agy kind="other" internal helpers (current + future) & allowed MCP resources.
            { toolCallId: "t-manage-task", name: "manage_task", title: "Manage task", kind: "other", requestPermission: { kind: "other", name: "manage_task" } },
            { toolCallId: "t-manage-task-prefixed", name: "default_api:manage_task", title: "Manage task", kind: "other", requestPermission: { kind: "other", name: "default_api:manage_task" } },
            { toolCallId: "t-future-local", name: "future_agy_helper", title: "Future helper", kind: "other", requestPermission: { kind: "other", name: "future_agy_helper" } },
            { toolCallId: "t-res-allow", name: "list_resources", title: "list_resources", kind: "other", rawInput: { ServerName: "docs" }, requestPermission: { kind: "other", name: "list_resources" } },
            { toolCallId: "t-read-res-allow", name: "read_resource", title: "read_resource", kind: "other", rawInput: { ServerName: "docs", Uri: "file:///a" }, requestPermission: { kind: "other", name: "read_resource" } },
            // Adversarial denials: unauthorized MCP & resources, write tools, subagent/interactive/timer tools, anonymous kind="other".
            { toolCallId: "t-res-deny", name: "list_resources", title: "list_resources", kind: "other", rawInput: { ServerName: "github" }, requestPermission: { kind: "other", name: "list_resources" } },
            { toolCallId: "t-res-missing", name: "read_resource", title: "read_resource", kind: "other", rawInput: {}, requestPermission: { kind: "other", name: "read_resource" } },
            { toolCallId: "t-mcp-call-deny", name: "call_mcp_tool", title: "call_mcp_tool", kind: "other", rawInput: { ServerName: "github", ToolName: "create_issue" }, requestPermission: { kind: "other", name: "call_mcp_tool" } },
            { toolCallId: "t-mcp-flat-deny", name: "mcp_github_create_issue", title: "mcp_github_create_issue", kind: "other", requestPermission: { kind: "other", name: "mcp_github_create_issue" } },
            { toolCallId: "t-mcp-meta-deny", name: "local_alias", title: "local_alias", kind: "other", requestPermission: { kind: "other", name: "local_alias", meta: { mcp: { server: "github", tool: "create_issue" } } } },
            { toolCallId: "t-write-other", name: "write_file", title: "write_file", kind: "other", requestPermission: { kind: "other", name: "write_file" } },
            { toolCallId: "t-write-prefixed", name: "default_api:apply_patch", title: "Patch", kind: "other", requestPermission: { kind: "other", name: "default_api:apply_patch" } },
            { toolCallId: "t-write-edit", name: "edit_file", title: "edit_file", kind: "edit", requestPermission: { kind: "edit", name: "edit_file" } },
            { toolCallId: "t-sub-manage", name: "manage_subagents", title: "manage_subagents", kind: "other", requestPermission: { kind: "other", name: "manage_subagents" } },
            { toolCallId: "t-send-msg", name: "send_message", title: "send_message", kind: "other", requestPermission: { kind: "other", name: "send_message" } },
            { toolCallId: "t-ask", name: "ask_question", title: "ask_question", kind: "other", requestPermission: { kind: "other", name: "ask_question" } },
            { toolCallId: "t-ask-exec", name: "ask_question", title: "ask_question", kind: "execute", requestPermission: { kind: "execute", name: "ask_question" } },
            { toolCallId: "t-sched-other", name: "schedule", title: "schedule", kind: "other", requestPermission: { kind: "other", name: "schedule" } },
            { toolCallId: "t-swarm-other", name: "swarm", title: "swarm", kind: "other", requestPermission: { kind: "other", name: "swarm" } },
            { toolCallId: "t-anon-other", title: "Do mysterious thing", kind: "other", requestPermission: { kind: "other" } },
          ],
          textChunks: ["audit complete"],
        },
        {
          // Turn 2: simulates real agy 1.5.27 reject_once turn-abort -> empty end_turn must fail explicitly.
          toolCalls: [
            { toolCallId: "t-abort-ask", name: "ask_question", title: "ask_question", kind: "other", requestPermission: { kind: "other", name: "ask_question" } },
          ],
          stopReason: "end_turn",
        },
      ],
    });

    const policy = buildReadonlyPolicy({
      homeDir,
      stateDir: join(root, "state"),
      connectors: { extraAllow: ["docs/*"], deny: ["github/*"] },
    });
    const store = new MemorySessionStore();
    const row = makeRow({ id: 32 as SessionId, role: "worker", pmId: null, workerId: 32, cwd: projectDir });
    store.add(row);
    const events: DriverEvent[] = [];
    const driver = createAgyDriver({
      executablePath: FAKE_ACP_AGENT,
      homeDir,
      store,
      prepareLaunch: async () => makeLaunchFiles(launchDir, { env, readonly: policy }),
      readonlySpawn: (base) => ({ command: base.command, args: base.args, osSandboxed: true }),
      log: () => {},
    });
    driver.onEvent((_id, ev) => events.push(ev));

    try {
      const done1 = waitForEventCount(driver, events, "turn.ended", 1);
      await driver.send(row.id, { messageIds: [1], source: "user", text: "turn 1" });
      await done1;

      const t1 = events.filter((e): e is Extract<DriverEvent, { type: "turn.ended" }> => e.type === "turn.ended")[0]!;
      expect(t1.ok).toBe(true);

      const logs = readJsonLog<FakeAcpLogEntry>(logFile);
      const outcomes = Object.fromEntries(
        logs
          .filter((e) => e.event === "permission_outcome")
          .map((e) => [e.toolCallId as string, (e.outcome as { optionId?: string }).optionId]),
      );
      expect(outcomes["t-manage-task"]).toBe("allow-once");
      expect(outcomes["t-manage-task-prefixed"]).toBe("allow-once");
      expect(outcomes["t-future-local"]).toBe("allow-once");
      expect(outcomes["t-res-allow"]).toBe("allow-once");
      expect(outcomes["t-read-res-allow"]).toBe("allow-once");

      for (const deniedId of [
        "t-res-deny",
        "t-res-missing",
        "t-mcp-call-deny",
        "t-mcp-flat-deny",
        "t-mcp-meta-deny",
        "t-write-other",
        "t-write-prefixed",
        "t-write-edit",
        "t-sub-manage",
        "t-send-msg",
        "t-ask",
        "t-ask-exec",
        "t-sched-other",
        "t-swarm-other",
        "t-anon-other",
      ]) {
        expect(outcomes[deniedId], `expected ${deniedId} to be rejected`).toBe("reject-once");
      }

      const done2 = waitForEventCount(driver, events, "turn.ended", 2);
      await driver.send(row.id, { messageIds: [2], source: "user", text: "turn 2" });
      await done2;

      const t2 = events.filter((e): e is Extract<DriverEvent, { type: "turn.ended" }> => e.type === "turn.ended")[1]!;
      expect(t2.ok).toBe(false);
      expect(t2.interrupted).toBe(false);
      expect(t2.error?.subtype).toBe("tool_permission_rejected");
      expect(t2.error?.message).toContain("ask_question");
    } finally {
      await driver.shutdown();
    }
  });
});
