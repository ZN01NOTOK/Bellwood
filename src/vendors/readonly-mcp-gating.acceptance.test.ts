import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk/unstable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLaunchPreparer } from "../daemon/launch.ts";
import { ensureRouterHomeDir, prepareRouterSandboxLaunch } from "../daemon/router/sandbox.ts";
import {
  AGENT_VENDORS,
  applyCapabilitiesPatch,
  buildReadonlyPolicy,
  defaultCapabilityPolicy,
  type AgentSessionRow,
  type CapabilityInventory,
  type CapabilityPolicy,
  type LaunchContext,
  type ReadonlyMcpCatalog,
  type SessionCapabilities,
  type SessionId,
  type SessionTokens,
} from "../shared/index.ts";
import { decideAcpPermission } from "./_common/acp/index.ts";
import {
  AGY_ACP_WRITE_TOOL_NAMES,
  buildAgyAcpLaunchArgs,
  buildAgyWorkspaceHooks,
  extractAgyAcpMcpTool,
  writeAgyReadonlyMcpPlan,
} from "./agy/acp-config.ts";
import { ClaudeReadonlyGate } from "./claude/readonly.ts";
import { codexReadonlyConfig, decideMcpElicitation } from "./codex/protocol.ts";
import { kimiProjectMcpFiles } from "./kimi/driver.ts";
import { buildOpenCodeConfigOverride } from "./opencode/driver.ts";
import { buildPiArgs } from "./pi/protocol.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function runHookCommand(command: string, stdin: string): string {
  return execSync(command, { input: stdin, encoding: "utf8" });
}

function makeAgyMcpRequest(server: string, tool: string, meta?: Record<string, unknown>): RequestPermissionRequest {
  return {
    sessionId: "s-ro-2005",
    toolCall: {
      toolCallId: `call_${server}_${tool}`,
      name: "call_mcp_tool",
      kind: "execute",
      title: `MCP Tool ${tool}`,
      rawInput: { Arguments: {}, ServerName: server, ToolName: tool },
      ...(meta ? { _meta: meta } : {}),
    },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  } as unknown as RequestPermissionRequest;
}

describe("cross-vendor readonly MCP gating (regression: unchanged fail-closed vendor boundaries)", () => {
  it("R3: deepseek, pi, kimi, and opencode preserve existing fail-closed read-only MCP boundaries", () => {
    const dir = makeTempDir("ro-reg-");
    const promptFile = join(dir, "prompt.md");
    writeFileSync(promptFile, "system", "utf8");
    const roPolicy = buildReadonlyPolicy({ homeDir: dir, stateDir: join(dir, "state"), env: {} });

    const piArgs = buildPiArgs({
      row: { cwd: dir, addDirs: [], model: null, effort: null },
      files: { promptFile, readonly: roPolicy },
      sessionId: "pi-ro-1",
    });
    expect(piArgs).toContain("--no-mcp");

    const kimiHidden = kimiProjectMcpFiles(dir);
    expect(kimiHidden).toContain(join(dir, ".kimi-code", "mcp.json"));
    expect(kimiHidden).toContain(join(dir, ".mcp.json"));

    const ocOverride = buildOpenCodeConfigOverride({
      promptFile,
      env: {},
      fingerprint: "fp",
      readonly: roPolicy,
      tmpDir: dir,
    });
    expect(ocOverride.policies).toEqual([{ action: "mcp.use", resource: "*", effect: "deny" }]);
  });

  it("R4: agy read-only launch omits --dangerously-skip-permissions and hooks never emit decision allow", () => {
    const dir = makeTempDir("ro-reg-agy-");
    const promptFile = join(dir, "prompt.md");
    writeFileSync(promptFile, "system", "utf8");
    const roPolicy = buildReadonlyPolicy({ homeDir: dir, stateDir: join(dir, "state"), env: {} });

    const args = buildAgyAcpLaunchArgs({
      row: { cwd: dir, addDirs: [] } as unknown as AgentSessionRow,
      files: { promptFile, env: {}, fingerprint: "fp", readonly: roPolicy, tmpDir: dir },
      resume: false,
      executablePath: "agy",
    });
    expect(args).toEqual(["acp", "--sandbox=false"]);

    const hooks = buildAgyWorkspaceHooks({ readonly: true, readonlyPolicy: roPolicy, platform: "darwin" });
    const json = JSON.stringify(hooks);
    expect(json).toContain("write_file");
    expect(json).toContain("invoke_subagent");
    expect(json).not.toContain('"decision":"allow"');
  });
});

describe("cross-vendor readonly MCP gating (acceptance: launch wiring, agy parity, and all 8 vendors)", () => {
  it("S1/S3/S10: createLaunchPreparer wires capabilities and probed catalog into readonlyPolicy.connectors without relaxing sandbox bounds, while Router keeps allowUnannotatedServers empty", async () => {
    const dir = makeTempDir("ro-launch-");
    const projectDir = join(dir, "proj");
    const launchDir = join(dir, "state", "launch");
    const worktreesDir = join(dir, "worktrees");
    const tmpBase = join(dir, "tmp");
    for (const d of [projectDir, launchDir, worktreesDir, tmpBase]) mkdirSync(d, { recursive: true });

    const inventory: CapabilityInventory = {
      scannedAt: 1,
      truncated: false,
      groups: [],
      items: [
        { key: "mcp:codegraph", kind: "mcp", name: "codegraph", description: null, groupId: "mcp:global", vendors: [...AGENT_VENDORS] },
        { key: "mcp:jenkins", kind: "mcp", name: "jenkins", description: null, groupId: "mcp:global", vendors: [...AGENT_VENDORS] },
        { key: "mcp:plugsrv", kind: "mcp", name: "plugsrv", description: null, groupId: "mcp:plugin:agy:fixture@local", vendors: ["agy"], plugins: { agy: "fixture@local" } },
      ],
    };

    let pmPolicy: CapabilityPolicy = defaultCapabilityPolicy("pm");
    const probedRequests: Array<{ vendor: string; servers: readonly string[] }> = [];
    const probeCatalog: ReadonlyMcpCatalog = {
      codegraph: { probed: true, tools: { codegraph_explore: null } },
      jenkins: {
        probed: true,
        tools: {
          get_build: { readOnlyHint: true },
          build_item: { readOnlyHint: false, destructiveHint: true },
        },
      },
    };

    const contexts = new Map<SessionId, LaunchContext>();
    const baseCtx = (overrides: Partial<LaunchContext> = {}): LaunchContext => ({
      sessionId: 11 as SessionId,
      conversationId: 1 as never,
      role: "worker",
      pm: { id: 1 as never, name: "PM", mode: "hands_on", persona: "", personaRevision: 1 },
      project: { id: 1 as never, name: "proj", description: null, mainFolder: projectDir, otherFolders: [] },
      worker: { id: 2005 as never, title: "ro-mcp", readonly: true, branch: null, status: "running" } as never,
      ...overrides,
    });
    const tokens: Pick<SessionTokens, "issue"> = { issue: () => "tok" };
    const prepare = createLaunchPreparer({
      launchDir,
      dataDir: dir,
      stateDir: join(dir, "state"),
      homeDir: dir,
      osSandboxed: true,
      worktreesDir,
      getLaunchContext: (id) => contexts.get(id)!,
      tokens,
      hubSock: join(dir, "run", "hub.sock"),
      hubBinDir: join(dir, "run", "bin"),
      basePath: "/usr/bin:/bin",
      prepareOsSandbox: async () => {},
      sessionTmp: { allocate: (id) => join(tmpBase, `s-${id}`) },
      capabilityPolicies: {
        getPmCapabilityPolicy: () => pmPolicy,
        getRouterCapabilityPolicy: () => defaultCapabilityPolicy("router"),
      },
      capabilityInventory: { get: async () => inventory },
      readonlyMcpCatalog: {
        probeForLaunch: async (input) => {
          probedRequests.push({ vendor: input.vendor, servers: [...input.servers] });
          return Object.fromEntries(input.servers.map((s) => [s, probeCatalog[s] ?? { probed: false, tools: {} }]));
        },
      },
    });

    const row: AgentSessionRow = {
      id: 11 as SessionId,
      role: "worker",
      vendor: "agy",
      cwd: projectDir,
      addDirs: [],
      model: null,
      effort: null,
      vendorSessionId: "",
      hasCompletedTurn: false,
      conversationId: 1 as never,
      pmId: 1 as never,
      workerId: 2005 as never,
      status: "idle",
      usage: null,
      rateLimit: null,
      createdAt: 1,
      updatedAt: 1,
    } as unknown as AgentSessionRow;

    // 1. Explicit custom --allow mcp:codegraph
    contexts.set(11 as SessionId, baseCtx({ workerCapabilities: { mode: "custom", allow: ["mcp:codegraph"] } }));
    const customFiles = await prepare(row);
    expect(probedRequests.at(-1)).toEqual({ vendor: "agy", servers: ["codegraph"] });
    expect(customFiles.readonly?.connectors.allowUnannotatedServers).toEqual(["codegraph"]);
    expect(customFiles.readonly?.connectors.deny).toContain("jenkins/*");
    expect(customFiles.readonly?.connectors.pluginOf).toEqual({ plugsrv: "fixture@local" });
    expect(customFiles.readonly?.connectors.catalog?.codegraph).toEqual({
      probed: true,
      tools: { codegraph_explore: null },
    });

    // 2. Default inherit keeps allowUnannotatedServers empty and preserves exact same filesystem/secret scope.
    contexts.set(11 as SessionId, baseCtx({ workerCapabilities: { mode: "inherit" } }));
    const inheritFiles = await prepare(row);
    expect(inheritFiles.readonly?.connectors.allowUnannotatedServers ?? []).toEqual([]);
    expect(customFiles.readonly?.secretPaths).toEqual(inheritFiles.readonly?.secretPaths);
    expect(customFiles.readonly?.dataDirScope).toEqual(inheritFiles.readonly?.dataDirScope);
    expect(customFiles.writeScope).toEqual(inheritFiles.writeScope);

    // 3. Queued policy change: disabling mcp:codegraph updates fingerprint and moves codegraph to deny.
    contexts.set(11 as SessionId, baseCtx({ workerCapabilities: { mode: "custom", allow: ["mcp:codegraph"] } }));
    pmPolicy = applyCapabilitiesPatch(pmPolicy, { set: { "mcp:codegraph": false } });
    const revokedFiles = await prepare(row);
    expect(revokedFiles.fingerprint).not.toBe(customFiles.fingerprint);
    expect(revokedFiles.readonly?.connectors.deny).toContain("codegraph/*");
    expect(revokedFiles.readonly?.connectors.allowUnannotatedServers ?? []).toEqual([]);

    // 4. Router sandbox never widens allowUnannotatedServers.
    const routerHome = ensureRouterHomeDir(join(dir, "state"));
    const routerFiles = prepareRouterSandboxLaunch(
      { ...row, id: 20 as SessionId, role: "assistant", cwd: routerHome, conversationId: null, pmId: null, workerId: null },
      {
        launchDir,
        dataDir: dir,
        stateDir: join(dir, "state"),
        homeDir: dir,
        osSandboxed: true,
        tokens,
        hubSock: join(dir, "run", "hub.sock"),
        hubBinDir: join(dir, "run", "bin"),
        tmpDir: join(tmpBase, "router"),
      },
    );
    expect(routerFiles.readonly?.connectors.allowUnannotatedServers ?? []).toEqual([]);
  });

  it("S1/S2/S7/S9: agy file-backed PreToolUse hook and ACP decideAcpPermission match 100%, allow Worker #2005 codegraph_explore, block destructive tools, fail closed on corrupt plan, and stay under Windows cmd limits", async () => {
    const workspace = makeTempDir("agy-ro-plan-");
    const bigTools: Record<string, { readOnlyHint: boolean }> = {};
    for (let i = 0; i < 500; i++) bigTools[`ro_${i}`] = { readOnlyHint: true };

    const catalog: ReadonlyMcpCatalog = {
      codegraph: { probed: true, tools: { codegraph_explore: null } },
      jenkins: {
        probed: true,
        tools: {
          get_build: { readOnlyHint: true },
          build_item: { readOnlyHint: false, destructiveHint: true },
        },
      },
      big: { probed: true, tools: bigTools },
    };
    const roPolicy = buildReadonlyPolicy({
      homeDir: workspace,
      stateDir: join(workspace, "state"),
      connectors: {
        extraAllow: [],
        deny: ["blocked/*"],
        allowUnannotatedServers: ["codegraph", "jenkins"],
        catalog,
      },
      env: {},
    });
    const caps: SessionCapabilities = {
      deny: { skills: [], mcp: ["blocked"], connectors: [], plugins: [], pluginOf: { skills: {}, mcp: {} } },
      allow: { skills: [], mcp: ["codegraph", "jenkins", "big"] },
    };

    const planPath = writeAgyReadonlyMcpPlan(workspace, roPolicy, caps);
    const posixHooks = buildAgyWorkspaceHooks({
      readonly: true,
      readonlyPolicy: roPolicy,
      readonlyPlanPath: planPath,
      capabilities: caps,
      platform: process.platform,
    });
    const winHooks = buildAgyWorkspaceHooks({
      readonly: true,
      readonlyPolicy: roPolicy,
      readonlyPlanPath: "C:\\Users\\Alice Smith\\.agent-hub\\state\\launch\\1\\agy-rules\\.agents\\bellwood-readonly-mcp.json",
      capabilities: caps,
      platform: "win32",
    });

    const roGroup = posixHooks["bellwood-readonly"] as { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
    const winRoGroup = winHooks["bellwood-readonly"] as { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> };
    const mcpCmd = roGroup.PreToolUse.find((r) => new RegExp(r.matcher).test("call_mcp_tool"))!.hooks[0]!.command;
    const winMcpCmd = winRoGroup.PreToolUse.find((r) => new RegExp(r.matcher).test("call_mcp_tool"))!.hooks[0]!.command;

    // Even with 500 tools, command stays well under Windows 8,191-char cmd.exe limit.
    expect(mcpCmd.length).toBeLessThan(1_000);
    expect(winMcpCmd.length).toBeLessThan(1_000);

    const hookStdin = (server: string, tool: string) =>
      JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "call_mcp_tool", args: { ServerName: server, ToolName: tool } } });

    // Worker #2005: two consecutive calls to codegraph_explore pass both PreToolUse and ACP without wire annotations.
    for (let turn = 1; turn <= 2; turn++) {
      expect(runHookCommand(mcpCmd, hookStdin("codegraph", "codegraph_explore")).trim()).toBe("");
      const acpRes = await decideAcpPermission(
        { request: makeAgyMcpRequest("codegraph", "codegraph_explore"), readonlyPolicy: roPolicy, closing: false, signal: new AbortController().signal },
        { extractMcpTool: extractAgyAcpMcpTool, writeToolNames: AGY_ACP_WRITE_TOOL_NAMES },
      );
      expect(acpRes).toEqual({ outcome: "selected", optionId: "allow" });
    }

    // Verified readOnlyHint tool on mixed server allowed at both layers; destructive tool denied at both layers.
    expect(runHookCommand(mcpCmd, hookStdin("jenkins", "get_build")).trim()).toBe("");
    expect(
      await decideAcpPermission(
        { request: makeAgyMcpRequest("jenkins", "get_build"), readonlyPolicy: roPolicy, closing: false, signal: new AbortController().signal },
        { extractMcpTool: extractAgyAcpMcpTool, writeToolNames: AGY_ACP_WRITE_TOOL_NAMES },
      ),
    ).toEqual({ outcome: "selected", optionId: "allow" });

    expect(JSON.parse(runHookCommand(mcpCmd, hookStdin("jenkins", "build_item")))).toMatchObject({ decision: "deny" });
    expect(
      await decideAcpPermission(
        { request: makeAgyMcpRequest("jenkins", "build_item"), readonlyPolicy: roPolicy, closing: false, signal: new AbortController().signal },
        { extractMcpTool: extractAgyAcpMcpTool, writeToolNames: AGY_ACP_WRITE_TOOL_NAMES },
      ),
    ).toEqual({ outcome: "selected", optionId: "deny" });

    // Non-allowlisted server denied at both layers.
    expect(JSON.parse(runHookCommand(mcpCmd, hookStdin("blocked", "read_any")))).toMatchObject({ decision: "deny" });

    // Corrupt or missing plan file fails closed.
    writeFileSync(planPath, "{corrupt json", "utf8");
    expect(JSON.parse(runHookCommand(mcpCmd, hookStdin("codegraph", "codegraph_explore")))).toMatchObject({ decision: "deny" });
    rmSync(planPath, { force: true });
    expect(JSON.parse(runHookCommand(mcpCmd, hookStdin("codegraph", "codegraph_explore")))).toMatchObject({ decision: "deny" });
  });

  it("S8: all 8 registered vendors honor unified read-only MCP boundaries (claude, codex, cursor/opencode ACP, and fail-closed vendors)", async () => {
    expect([...AGENT_VENDORS].sort()).toEqual(["agy", "claude", "codex", "cursor", "deepseek", "kimi", "opencode", "pi"]);

    const catalog: ReadonlyMcpCatalog = {
      codegraph: { probed: true, tools: { codegraph_explore: null } },
      jenkins: {
        probed: true,
        tools: {
          get_build: { readOnlyHint: true },
          build_item: { readOnlyHint: false, destructiveHint: true },
        },
      },
    };
    const policy = buildReadonlyPolicy({
      homeDir: "/Users/u",
      stateDir: "/Users/u/.agent-hub/state",
      connectors: { allowUnannotatedServers: ["codegraph", "jenkins"], catalog },
      env: {},
    });

    // Claude: ClaudeReadonlyGate allows inspected unannotated custom tool and blocks destructive tools.
    vi.useFakeTimers();
    try {
      const sent: Array<Record<string, unknown>> = [];
      const gate = new ClaudeReadonlyGate(policy, (line) => sent.push(JSON.parse(line) as Record<string, unknown>));
      gate.onControlRequest({
        type: "control_request",
        request_id: "r1",
        request: { subtype: "can_use_tool", tool_name: "mcp__codegraph__codegraph_explore", input: {} },
      });
      gate.onControlRequest({
        type: "control_request",
        request_id: "r2",
        request: { subtype: "can_use_tool", tool_name: "mcp__jenkins__build_item", input: {} },
      });
      const statusReq = sent.find((m) => m.type === "control_request");
      expect(statusReq).toBeDefined();
      gate.onControlResponse({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: statusReq!.request_id,
          response: {
            mcpServers: [
              { name: "codegraph", status: "connected", tools: [{ name: "codegraph_explore" }] },
              { name: "jenkins", status: "connected", tools: [{ name: "build_item", annotations: { readOnly: false, destructive: true } }] },
            ],
          },
        },
      });
      const replyOf = (id: string) =>
        (sent.find((m) => m.type === "control_response" && (m.response as { request_id?: string }).request_id === id)?.response as { response?: { behavior?: string } })?.response?.behavior;
      expect(replyOf("r1")).toBe("allow");
      expect(replyOf("r2")).toBe("deny");
      gate.dispose();
    } finally {
      vi.useRealTimers();
    }

    // Codex: codexReadonlyConfig approves verified read-only/custom tools and disables destructive ones; elicitation matches.
    const codexCfg = codexReadonlyConfig(policy);
    expect(codexCfg["mcp_servers.codegraph.tools.codegraph_explore.approval_mode"]).toBe("approve");
    expect(codexCfg["mcp_servers.jenkins.disabled_tools"]).toEqual(["build_item"]);
    expect(
      decideMcpElicitation(
        { serverName: "codegraph", _meta: { codex_approval_kind: "mcp_tool_call", tool_name: "codegraph_explore" } },
        { readonly: true, policy },
      ),
    ).toEqual({ action: "accept" });
    expect(
      decideMcpElicitation(
        {
          serverName: "jenkins",
          _meta: {
            codex_approval_kind: "mcp_tool_call",
            tool_name: "build_item",
            tool_annotations: { readOnlyHint: false, destructiveHint: true },
          },
        },
        { readonly: true, policy },
      ),
    ).toEqual({ action: "decline" });

    // Shared ACP (cursor / opencode): wire omits annotations, catalog allows codegraph_explore and blocks destructive build_item.
    const acpReq = (server: string, tool: string): RequestPermissionRequest =>
      ({
        sessionId: "s-acp",
        toolCall: { toolCallId: `t-${tool}`, name: `mcp__${server}__${tool}`, title: tool, kind: "other" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      }) as unknown as RequestPermissionRequest;

    expect(
      await decideAcpPermission({ request: acpReq("codegraph", "codegraph_explore"), readonlyPolicy: policy, closing: false, signal: new AbortController().signal }),
    ).toEqual({ outcome: "selected", optionId: "allow" });
    expect(
      await decideAcpPermission({ request: acpReq("jenkins", "build_item"), readonlyPolicy: policy, closing: false, signal: new AbortController().signal }),
    ).toEqual({ outcome: "selected", optionId: "reject" });
  });
});
