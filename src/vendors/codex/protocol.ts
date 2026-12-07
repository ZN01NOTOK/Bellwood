import { codexItemStartedAt } from "./checklist.ts";
import { existsSync, readFileSync } from "node:fs";
import {
  ENV_HUB_SOCK,
  connectorToolAllowed,
  compileReadonlyMcpHookPlan,
  commandMayWriteOutsideScope,
  exhaustRateLimitInfo,
  scopeAllowsWrite,
  VENDOR_FAILURE_SIGNS,
  type AgentSessionRow,
  type AgentToolEvent,
  type ConnectorToolAnnotations,
  type LaunchFiles,
  type RateLimitInfo,
  type ReadonlyPolicy,
  type RateLimitWindow,
  type SessionCapabilities,
  type WriteBounds,
  type QuotaWindowKey,
  windowKeyByMinutes,
} from "../../shared/index.ts";
import { isWindowsNamedPipe } from "../../shared/paths.ts";
import { runPs } from "../../daemon/driver/process.ts";
import type { ReadonlyEnforcementMode } from "../../daemon/driver/write-scope.ts";
import { codexCapabilityArgs } from "./capabilities.ts";


export async function codexOfSession(pid: number): Promise<number | null> {
  const stdout = await runPs(["-o", "pgid=,command=", "-p", String(pid)]);
  if (stdout === null) return null;
  const match = /^\s*(\d+)\s+(.*)$/s.exec(stdout.trim());
  if (!match) return null;
  const command = match[2]!;
  return /codex/i.test(command) && /app-server/i.test(command) ? Number(match[1]) : null;
}

const CODEX_APP_SERVER_ARGS = ["app-server", "--listen", "stdio://"] as const;

export const CODEX_CLIENT_INFO = {
  name: "agent-hub",
  title: "Agent Hub",
  version: "0.1.0",
} as const;

const CODEX_TOOL_ITEM_TYPES = [
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "webSearch",
  "collabAgentToolCall",
  "collabToolCall",
] as const;

export type CodexToolItemType = (typeof CODEX_TOOL_ITEM_TYPES)[number];

/** Plugin-provided MCP servers named by this launch's thread config; `disabled` holds the ones the process arguments already turn off. */
export interface CodexPluginMcp {
  owner: Readonly<Record<string, string>>;
  disabled: ReadonlySet<string>;
}

export type CodexThreadSandbox = "read-only" | "workspace-write" | "danger-full-access";
export type CodexApprovalPolicy = "on-request" | "untrusted";

export interface CodexLaunchConfig {
  pluginMcp: CodexPluginMcp | null;
  /** Top-level `mcp_servers` names from `config/read` on the same process and cwd; null until read. */
  configuredMcp: ReadonlySet<string> | null;
  developerInstructions: string;
  readonly: boolean;
  readonlyPolicy: ReadonlyPolicy | null;
  sandbox: CodexThreadSandbox | null;
  approvalPolicy: CodexApprovalPolicy;
  config: Record<string, unknown>;
  skillRoots: string[];
}

const CODEX_READONLY_PROFILE = "hub_readonly";

export type CodexSandboxPolicy =
  | { type: "dangerFullAccess" }
  | { type: "workspaceWrite"; networkAccess: true; writableRoots: string[] }
  | { type: "externalSandbox"; networkAccess: "enabled" };

export type CodexApprovalDecision = "accept" | "decline";

export function buildCodexArgs(capabilities?: SessionCapabilities): string[] {
  return capabilities ? [...CODEX_APP_SERVER_ARGS, ...codexCapabilityArgs(capabilities)] : [...CODEX_APP_SERVER_ARGS];
}

export function serializeJsonRpcLine(payload: Record<string, unknown>): string {
  return JSON.stringify(payload).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

export function buildInitializeRequest(id: number | string): string {
  return serializeJsonRpcLine({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      clientInfo: { ...CODEX_CLIENT_INFO },
      capabilities: { experimentalApi: true },
    },
  });
}

// skills/extraRoots/set is undocumented and experimental in app-server (verified on codex-cli 0.167.1).
export function buildSkillsExtraRootsRequest(id: number, extraRoots: readonly string[]): string {
  return serializeJsonRpcLine({ jsonrpc: "2.0", id, method: "skills/extraRoots/set", params: { extraRoots: [...extraRoots] } });
}

export function buildInitializedNotification(): string {
  return serializeJsonRpcLine({
    jsonrpc: "2.0",
    method: "initialized",
  });
}

export interface CodexReadonlyConfigOptions {
  outerReadonlySandbox?: boolean;
  readonlyMode?: ReadonlyEnforcementMode;
  platform?: NodeJS.Platform;
}

export function readCodexLaunchConfig(
  files: LaunchFiles,
  options?: CodexReadonlyConfigOptions,
): CodexLaunchConfig {
  const developerInstructions = existsSync(files.promptFile) ? readFileSync(files.promptFile, "utf8") : "";
  const readonly = files.readonly !== undefined;
  const outerReadonlySandbox = readonly && (options?.outerReadonlySandbox ?? false);
  const fusaFallbackReadonly = outerReadonlySandbox && options?.readonlyMode === "fusa_fallback";
  const mxcBridged = outerReadonlySandbox && !fusaFallbackReadonly;
  const config: Record<string, unknown> = {
    "shell_environment_policy.inherit": "all",
  };
  if (files.env && Object.keys(files.env).length > 0) {
    // Inside Windows MXC, mxc-runner rewrites named-pipe HUB_SOCK to a loopback TCP bridge; avoid clobbering it.
    const shellEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(files.env)) {
      if (mxcBridged && k.toLowerCase() === ENV_HUB_SOCK.toLowerCase() && isWindowsNamedPipe(v)) continue;
      shellEnv[k] = v;
    }
    if (Object.keys(shellEnv).length > 0) {
      config["shell_environment_policy.set"] = shellEnv;
    }
  }
  if (files.readonly !== undefined) {
    Object.assign(
      config,
      codexReadonlyConfig(files.readonly, {
        outerReadonlySandbox,
        ...(options?.readonlyMode === undefined ? {} : { readonlyMode: options.readonlyMode }),
        ...(options?.platform === undefined ? {} : { platform: options.platform }),
      }),
    );
  }
  return {
    pluginMcp: files.readonly === undefined ? null : referencedPluginMcp(config, files.readonly, files.capabilities),
    configuredMcp: null,
    developerInstructions,
    readonly,
    readonlyPolicy: files.readonly ?? null,
    sandbox: readonly
      ? (fusaFallbackReadonly ? "read-only" : outerReadonlySandbox ? "danger-full-access" : null)
      : files.writeScope === undefined
        ? "danger-full-access"
        : "workspace-write",
    approvalPolicy: fusaFallbackReadonly ? "untrusted" : "on-request",
    config,
    skillRoots: files.skillsDir ? [files.skillsDir] : [],
  };
}

const MCP_SERVERS_PREFIX = "mcp_servers.";
// Thread config keys split on every dot and keep quotes literally (codex-cli 0.172.0), so only plain segments can be re-addressed.
const PLAIN_SERVER_SEGMENT = /^[A-Za-z0-9_-]+$/;
const PLAIN_PLUGIN_SEGMENT = /^[A-Za-z0-9_@-]+$/;

function mcpServerKey(key: string): { server: string; rest: string } | null {
  if (!key.startsWith(MCP_SERVERS_PREFIX)) return null;
  const tail = key.slice(MCP_SERVERS_PREFIX.length);
  const dot = tail.indexOf(".");
  const server = tail.slice(0, dot);
  return dot > 0 && PLAIN_SERVER_SEGMENT.test(server) ? { server, rest: tail.slice(dot + 1) } : null;
}

function referencedPluginMcp(
  config: Record<string, unknown>,
  policy: ReadonlyPolicy,
  capabilities: SessionCapabilities | undefined,
): CodexPluginMcp | null {
  const disabledOwner = capabilities?.deny.pluginOf.mcp ?? {};
  const known: Record<string, string> = { ...policy.connectors.pluginOf, ...disabledOwner };
  const owner: Record<string, string> = {};
  for (const key of Object.keys(config)) {
    const server = mcpServerKey(key)?.server;
    if (server !== undefined && Object.hasOwn(known, server) && PLAIN_PLUGIN_SEGMENT.test(known[server]!)) owner[server] = known[server]!;
  }
  if (Object.keys(owner).length === 0) return null;
  return { owner, disabled: new Set(Object.keys(owner).filter((server) => Object.hasOwn(disabledOwner, server))) };
}

function configuredMcpServers(result: Record<string, unknown> | null): ReadonlySet<string> | null {
  const config = result?.config;
  if (typeof config !== "object" || config === null || Array.isArray(config)) return null;
  const servers = (config as Record<string, unknown>).mcp_servers;
  if (servers === undefined || servers === null) return new Set();
  return typeof servers === "object" && !Array.isArray(servers) ? new Set(Object.keys(servers)) : null;
}

/** Returns null for a reply without a readable top-level server table, so the caller fails the launch instead of guessing. */
export function applyConfigRead(launch: CodexLaunchConfig, result: Record<string, unknown> | null): CodexLaunchConfig | null {
  const configuredMcp = configuredMcpServers(result);
  return configuredMcp === null ? null : { ...launch, configuredMcp };
}

export function buildConfigReadRequest(id: number | string, cwd: string): string {
  return serializeJsonRpcLine({ jsonrpc: "2.0", id, method: "config/read", params: { cwd } });
}

function configKeySegment(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

// Passing sandbox or sandboxPolicy makes codex-cli 0.169.0 switch to built-in read-only and drop this profile's read limits.
export function codexReadonlyConfig(
  policy: ReadonlyPolicy,
  options?: CodexReadonlyConfigOptions,
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  if (!options?.outerReadonlySandbox) {
    const flatDeny = (options?.platform ?? process.platform) === "linux";
    const filesystem: Record<string, "none" | "read"> = Object.fromEntries(policy.secretPaths.map((p) => [p, "none"]));
    const scope = policy.dataDirScope;
    if (scope !== undefined) {
      // Codex Linux bwrap drops nested "read" carveouts under a "none" parent, so emit flat denied entries instead.
      if (flatDeny && policy.dataDirDenied !== undefined) {
        for (const p of policy.dataDirDenied) filesystem[p] = "none";
      } else {
        filesystem[scope.dataDir] = "none";
        for (const p of [...scope.readable, ...scope.connectable]) filesystem[p] = "read";
      }
    }
    if (policy.isolatedReadDir !== undefined) {
      if (!flatDeny || policy.isolatedReadDir.allow === undefined) {
        filesystem[policy.isolatedReadDir.root] = "none";
        if (!flatDeny && policy.isolatedReadDir.allow !== undefined) {
          filesystem[policy.isolatedReadDir.allow] = "read";
        }
      }
    }
    config.default_permissions = CODEX_READONLY_PROFILE;
    config[`permissions.${CODEX_READONLY_PROFILE}.extends`] = ":read-only";
    config[`permissions.${CODEX_READONLY_PROFILE}.network.enabled`] = true;
    config[`permissions.${CODEX_READONLY_PROFILE}.filesystem`] = filesystem;
  }
  const split = (rule: string): [string, string] => {
    const slash = rule.indexOf("/");
    return slash < 0 ? [rule, "*"] : [rule.slice(0, slash), rule.slice(slash + 1)];
  };
  const disabled = new Map<string, string[]>();
  const disabledServers = new Set<string>();
  const plan = compileReadonlyMcpHookPlan(policy);
  for (const rule of plan.denyRules) {
    const [server, tool] = split(rule);
    if (server === "*" || tool === "") continue;
    if (tool === "*") disabledServers.add(server);
    else disabled.set(server, [...(disabled.get(server) ?? []), tool]);
  }
  for (const [server, entry] of Object.entries(policy.connectors.catalog ?? {})) {
    const allowed = Object.keys(entry.tools).filter((tool) => connectorToolAllowed(policy, server, tool, null));
    if (!allowed.length) disabledServers.add(server);
    else config[`mcp_servers.${configKeySegment(server)}.enabled_tools`] = allowed;
  }
  for (const server of disabledServers) config[`mcp_servers.${configKeySegment(server)}.enabled`] = false;
  for (const [server, tools] of disabled) {
    if (!disabledServers.has(server)) config[`mcp_servers.${configKeySegment(server)}.disabled_tools`] = tools;
  }
  for (const rule of [...plan.allowRules, ...plan.allowTools]) {
    const [server, tool] = split(rule);
    if (server === "*" || tool === "*" || tool === "") continue;
    if (!connectorToolAllowed(policy, server, tool, null)) continue;
    config[`mcp_servers.${configKeySegment(server)}.tools.${configKeySegment(tool)}.approval_mode`] = "approve";
  }
  return config;
}

export interface McpElicitationContext {
  readonly: boolean;
  policy: ReadonlyPolicy | null;
}

// codex asks approval for connector tools not declared read-only (_meta.codex_approval_kind mcp_tool_call).
export function decideMcpElicitation(params: Record<string, unknown>, context: McpElicitationContext): { action: "accept" | "decline" } {
  const decline = { action: "decline" } as const;
  if (!context.readonly || context.policy === null) return decline;
  const meta = typeof params._meta === "object" && params._meta !== null ? (params._meta as Record<string, unknown>) : {};
  if (meta.codex_approval_kind !== "mcp_tool_call") return decline;
  const server = typeof params.serverName === "string" ? params.serverName : "";
  const tool = [meta.tool_name, meta.tool_title, params.toolName].find((x): x is string => typeof x === "string" && x !== "") ?? "";
  if (server === "" || tool === "") return decline;
  const raw = meta.tool_annotations;
  const annotations = typeof raw === "object" && raw !== null ? (raw as ConnectorToolAnnotations) : null;
  return connectorToolAllowed(context.policy, server, tool, annotations) ? { action: "accept" } : decline;
}

// A top-level `mcp_servers.<name>` key without a top-level transport fails thread loading with `invalid transport`.
function threadConfig(launch: CodexLaunchConfig): Record<string, unknown> {
  const { pluginMcp, configuredMcp } = launch;
  if (pluginMcp === null || configuredMcp === null) return launch.config;
  const config: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(launch.config)) {
    const ref = mcpServerKey(key);
    const plugin = ref && !configuredMcp.has(ref.server) && Object.hasOwn(pluginMcp.owner, ref.server) ? pluginMcp.owner[ref.server] : undefined;
    if (!ref || plugin === undefined) config[key] = value;
    else if (!pluginMcp.disabled.has(ref.server)) config[`plugins.${plugin}.mcp_servers.${ref.server}.${ref.rest}`] = value;
  }
  return config;
}

export function buildThreadStartRequest(
  id: number | string,
  session: Pick<AgentSessionRow, "cwd" | "model">,
  launch: CodexLaunchConfig,
): string {
  return serializeJsonRpcLine({
    jsonrpc: "2.0",
    id,
    method: "thread/start",
    params: {
      cwd: session.cwd,
      model: session.model ?? undefined,
      developerInstructions: launch.developerInstructions,
      sandbox: launch.sandbox ?? undefined,
      approvalPolicy: launch.approvalPolicy,
      config: threadConfig(launch),
    },
  });
}

export function buildThreadResumeRequest(
  id: number | string,
  session: Pick<AgentSessionRow, "vendorSessionId" | "cwd" | "model">,
  launch: CodexLaunchConfig,
): string {
  return serializeJsonRpcLine({
    jsonrpc: "2.0",
    id,
    method: "thread/resume",
    params: {
      threadId: session.vendorSessionId,
      cwd: session.cwd,
      model: session.model ?? undefined,
      developerInstructions: launch.developerInstructions,
      sandbox: launch.sandbox ?? undefined,
      approvalPolicy: launch.approvalPolicy,
      config: threadConfig(launch),
    },
  });
}

// externalSandbox stops codex from nesting its own sandbox inside an outer OS sandbox; native read-only omits sandboxPolicy to keep hub_readonly.
export function buildSandboxPolicy(
  session: Pick<AgentSessionRow, "cwd" | "addDirs">,
  readonly: boolean,
  writeScope: WriteBounds | null = null,
  osSandboxed = false,
): CodexSandboxPolicy | null {
  if (osSandboxed) return { type: "externalSandbox", networkAccess: "enabled" };
  if (readonly) return null;
  if (writeScope === null) return { type: "dangerFullAccess" };
  const roots = [session.cwd, ...session.addDirs];
  return {
    type: "workspaceWrite",
    networkAccess: true,
    writableRoots: roots.filter((dir) => scopeAllowsWrite(writeScope, dir)),
  };
}

export function combineCodexTurnText(text: string, prefixes: readonly string[] = []): string {
  const cleanPrefixes = prefixes.filter((p) => p.trim() !== "");
  if (cleanPrefixes.length === 0) return text;
  if (text.trim() === "") return cleanPrefixes.join("\n\n");
  return [...cleanPrefixes, text].join("\n\n");
}

export function checkCodexTurnText(combinedText: string): string | null {
  if (combinedText.trim() === "") return "文字是空的";
  return null;
}

export function buildTurnStartRequest(
  id: number | string,
  params: {
    threadId: string;
    combinedText: string;
    session: Pick<AgentSessionRow, "cwd" | "addDirs" | "model" | "effort">;
    readonly: boolean;
    writeScope?: WriteBounds | null;
    osSandboxed?: boolean;
    approvalPolicy?: CodexApprovalPolicy;
  },
): string {
  return serializeJsonRpcLine({
    jsonrpc: "2.0",
    id,
    method: "turn/start",
    params: {
      threadId: params.threadId,
      input: [{ type: "text", text: params.combinedText }],
      cwd: params.session.cwd,
      model: params.session.model ?? undefined,
      effort: params.session.effort ?? undefined,
      summary: "detailed",
      ...(params.approvalPolicy === undefined ? {} : { approvalPolicy: params.approvalPolicy }),
      sandboxPolicy: buildSandboxPolicy(params.session, params.readonly, params.writeScope ?? null, params.osSandboxed ?? false) ?? undefined,
    },
  });
}

// turn/steer needs the current turn id or fails with -32600, and ignores model, cwd, and sandboxPolicy.
export function buildTurnSteerRequest(id: number | string, threadId: string, expectedTurnId: string, combinedText: string): string {
  return serializeJsonRpcLine({
    jsonrpc: "2.0",
    id,
    method: "turn/steer",
    params: { threadId, expectedTurnId, input: [{ type: "text", text: combinedText }] },
  });
}

export function codexUserMessageText(item: Record<string, unknown>): string | null {
  if (item.type !== "userMessage") return null;
  const content = Array.isArray(item.content) ? (item.content as Array<Record<string, unknown>>) : [];
  return content.flatMap((c) => (c?.type === "text" && typeof c.text === "string" ? [c.text] : [])).join("\n\n");
}

export function buildTurnInterruptRequest(id: number | string, threadId: string, turnId: string): string {
  return serializeJsonRpcLine({
    jsonrpc: "2.0",
    id,
    method: "turn/interrupt",
    params: { threadId, turnId },
  });
}

export function buildJsonRpcResponse(id: number | string, result: Record<string, unknown>): string {
  return serializeJsonRpcLine({
    jsonrpc: "2.0",
    id,
    result,
  });
}

export function isCodexToolItemType(type: unknown): type is CodexToolItemType {
  return typeof type === "string" && (CODEX_TOOL_ITEM_TYPES as readonly string[]).includes(type);
}

export function extractFileChangePaths(source: Record<string, unknown>): string[] {
  const paths: string[] = [];
  if (Array.isArray(source.changes)) {
    for (const change of source.changes) {
      if (typeof change === "string" && change.trim() !== "") {
        paths.push(change);
      } else if (typeof change === "object" && change !== null) {
        const c = change as Record<string, unknown>;
        if (typeof c.path === "string" && c.path.trim() !== "") paths.push(c.path);
        else if (typeof c.filePath === "string" && c.filePath.trim() !== "") paths.push(c.filePath);
        // Renames (apply_patch Move to) put the target in kind.move_path.
        const kind = typeof c.kind === "object" && c.kind !== null ? (c.kind as Record<string, unknown>) : null;
        for (const moved of [kind?.move_path, kind?.movePath, c.move_path, c.movePath]) {
          if (typeof moved === "string" && moved.trim() !== "") paths.push(moved);
        }
      }
    }
  }
  if (Array.isArray(source.paths)) {
    for (const p of source.paths) {
      if (typeof p === "string" && p.trim() !== "") paths.push(p);
    }
  }
  if (typeof source.filePath === "string" && source.filePath.trim() !== "") {
    paths.push(source.filePath);
  }
  if (typeof source.path === "string" && source.path.trim() !== "") {
    paths.push(source.path);
  }
  return paths;
}

function buildCodexToolInput(item: Record<string, unknown>): Record<string, unknown> {
  switch (item.type) {
    case "commandExecution":
      return {
        command: typeof item.command === "string" ? item.command : "",
        ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
      };
    case "fileChange": {
      const paths = extractFileChangePaths(item);
      return {
        ...(paths[0] !== undefined ? { file_path: paths[0] } : {}),
        ...(Array.isArray(item.changes) ? { changes: item.changes } : {}),
      };
    }
    case "webSearch":
      return {
        query: typeof item.query === "string" ? item.query : "",
      };
    case "mcpToolCall": {
      const app = typeof item.appContext === "object" && item.appContext !== null ? (item.appContext as Record<string, unknown>) : null;
      const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
      const server = nonEmpty(app?.appName) ?? nonEmpty(item.server);
      const tool = nonEmpty(app?.actionName) ?? nonEmpty(item.tool);
      return {
        ...(server !== null ? { server } : {}),
        ...(tool !== null ? { tool } : {}),
        ...(typeof item.arguments === "object" && item.arguments !== null ? { arguments: item.arguments } : {}),
      };
    }
    case "collabAgentToolCall":
    case "collabToolCall":
      return {
        ...(typeof item.tool === "string" ? { tool: item.tool } : {}),
        ...(typeof item.prompt === "string" ? { prompt: item.prompt } : {}),
      };
    default:
      return {};
  }
}

export function parseCodexToolStarted(
  item: Record<string, unknown>,
  at: number,
  uuid?: string,
): AgentToolEvent | null {
  if (!isCodexToolItemType(item.type)) return null;
  const id = typeof item.id === "string" && item.id !== "" ? item.id : null;
  if (!id) return null;
  const startedAt = codexItemStartedAt(item);
  return {
    type: "agent.tool",
    ...(startedAt === undefined ? {} : { startedAt }),
    uuid: uuid ?? id,
    toolUseId: id,
    name: item.type,
    input: buildCodexToolInput(item),
    at,
  };
}

const numOrZero = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

export interface CodexUsageCounts {
  input_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  output_tokens: number;
}

export const ZERO_CODEX_USAGE_COUNTS: CodexUsageCounts = {
  input_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  output_tokens: 0,
};

export interface CodexTokenUsageState {
  lastThreadTotal: CodexUsageCounts | null;
  turnResultUsage: CodexUsageCounts | null;
  stepSeq: number;
}

export interface ParsedCodexTokenUsage {
  observeObj: Record<string, unknown>;
  resultUsage: CodexUsageCounts;
  context: number;
  nextState: CodexTokenUsageState;
  duplicate: boolean;
}

function toCodexUsageCounts(raw: Record<string, unknown>): CodexUsageCounts {
  const inputTotal = numOrZero(raw.inputTokens ?? raw.input_tokens);
  const cacheRead = numOrZero(raw.cachedInputTokens ?? raw.cached_input_tokens);
  const cacheWrite = numOrZero(raw.cacheWriteInputTokens ?? raw.cache_write_input_tokens);
  const output = numOrZero(raw.outputTokens ?? raw.output_tokens);
  return {
    input_tokens: Math.max(0, inputTotal - cacheRead),
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    output_tokens: output,
  };
}

function subtractCodexUsageCounts(cur: CodexUsageCounts, prev: CodexUsageCounts): CodexUsageCounts {
  return {
    input_tokens: Math.max(0, cur.input_tokens - prev.input_tokens),
    cache_read_input_tokens: Math.max(0, cur.cache_read_input_tokens - prev.cache_read_input_tokens),
    cache_creation_input_tokens: Math.max(0, cur.cache_creation_input_tokens - prev.cache_creation_input_tokens),
    output_tokens: Math.max(0, cur.output_tokens - prev.output_tokens),
  };
}

function addCodexUsageCounts(a: CodexUsageCounts, b: CodexUsageCounts): CodexUsageCounts {
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    cache_read_input_tokens: a.cache_read_input_tokens + b.cache_read_input_tokens,
    cache_creation_input_tokens: a.cache_creation_input_tokens + b.cache_creation_input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
  };
}

function sameCodexUsageCounts(a: CodexUsageCounts, b: CodexUsageCounts): boolean {
  return (
    a.input_tokens === b.input_tokens &&
    a.cache_read_input_tokens === b.cache_read_input_tokens &&
    a.cache_creation_input_tokens === b.cache_creation_input_tokens &&
    a.output_tokens === b.output_tokens
  );
}

function regressedCodexUsageCounts(cur: CodexUsageCounts, prev: CodexUsageCounts): boolean {
  return (
    cur.input_tokens < prev.input_tokens ||
    cur.cache_read_input_tokens < prev.cache_read_input_tokens ||
    cur.cache_creation_input_tokens < prev.cache_creation_input_tokens ||
    cur.output_tokens < prev.output_tokens
  );
}

export function parseCodexThreadTotal(tokenUsage: unknown): CodexUsageCounts | null {
  if (typeof tokenUsage !== "object" || tokenUsage === null) return null;
  const total = (tokenUsage as { total?: unknown }).total;
  return typeof total === "object" && total !== null ? toCodexUsageCounts(total as Record<string, unknown>) : null;
}

// codex inputTokens include cachedInputTokens, and total is cumulative per thread.
export function parseCodexTokenUsage(
  tokenUsage: unknown,
  turnId: string | null,
  state?: CodexTokenUsageState,
): ParsedCodexTokenUsage | null {
  if (typeof tokenUsage !== "object" || tokenUsage === null) return null;
  const tu = tokenUsage as { last?: unknown; total?: unknown };
  const rawLast = typeof tu.last === "object" && tu.last !== null ? (tu.last as Record<string, unknown>) : null;
  const rawTotal = typeof tu.total === "object" && tu.total !== null ? (tu.total as Record<string, unknown>) : null;
  const source = rawLast ?? rawTotal;
  if (!source) return null;

  const lastUsage = toCodexUsageCounts(source);
  const context =
    lastUsage.input_tokens + lastUsage.cache_read_input_tokens + lastUsage.cache_creation_input_tokens;
  const totalUsage = rawTotal ? toCodexUsageCounts(rawTotal) : null;

  const prevTotal = state ? state.lastThreadTotal : ZERO_CODEX_USAGE_COUNTS;
  const prevTurnResult = state?.turnResultUsage ?? null;
  const prevStepSeq = state?.stepSeq ?? 0;

  if (totalUsage && prevTotal && sameCodexUsageCounts(totalUsage, prevTotal)) {
    return {
      observeObj: {
        message: {
          id: `${turnId ?? "codex-turn"}:${prevStepSeq || 1}`,
          usage: ZERO_CODEX_USAGE_COUNTS,
        },
      },
      resultUsage: prevTurnResult ?? ZERO_CODEX_USAGE_COUNTS,
      context,
      nextState: {
        lastThreadTotal: totalUsage,
        turnResultUsage: prevTurnResult,
        stepSeq: prevStepSeq,
      },
      duplicate: true,
    };
  }

  let stepUsage: CodexUsageCounts;
  let nextThreadTotal: CodexUsageCounts | null;
  if (totalUsage) {
    const baseline =
      prevTotal && !regressedCodexUsageCounts(totalUsage, prevTotal)
        ? prevTotal
        : rawLast
          ? subtractCodexUsageCounts(totalUsage, lastUsage)
          : ZERO_CODEX_USAGE_COUNTS;
    stepUsage = subtractCodexUsageCounts(totalUsage, baseline);
    nextThreadTotal = totalUsage;
  } else {
    stepUsage = lastUsage;
    nextThreadTotal = prevTotal;
  }

  const nextStepSeq = prevStepSeq + 1;
  const resultUsage = prevTurnResult ? addCodexUsageCounts(prevTurnResult, stepUsage) : stepUsage;

  return {
    observeObj: {
      message: {
        id: `${turnId ?? "codex-turn"}:${nextStepSeq}`,
        usage: stepUsage,
      },
    },
    resultUsage,
    context,
    nextState: {
      lastThreadTotal: nextThreadTotal,
      turnResultUsage: resultUsage,
      stepSeq: nextStepSeq,
    },
    duplicate: false,
  };
}

const CODEX_PRIMARY_LIMIT_ID = "codex";
const CODEX_QUOTA_ERROR_CODES = new Set([
  "usageLimitExceeded",
  "rateLimitExceeded",
  "usage_limit_exceeded",
  "rate_limit_exceeded",
]);

function parseCodexWindow(raw: unknown): [QuotaWindowKey, RateLimitWindow] | null {
  if (typeof raw !== "object" || raw === null) return null;
  const w = raw as Record<string, unknown>;
  const usedPercent = typeof w.usedPercent === "number" ? w.usedPercent : w.used_percent;
  const resetsAt = typeof w.resetsAt === "number" ? w.resetsAt : w.resets_at;
  const durationMins = typeof w.windowDurationMins === "number" ? w.windowDurationMins : w.window_minutes;
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return null;
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  const key = windowKeyByMinutes(typeof durationMins === "number" ? durationMins : null);
  if (key === null) return null;
  const utilization = usedPercent / 100;
  return [key, { utilization, resetsAt, status: utilization >= 1 ? "rejected" : "allowed" }];
}

// Only the main bucket (limitId "codex") counts; premium buckets would overwrite it.
export function parseCodexRateLimits(rateLimits: unknown): RateLimitInfo | null {
  if (typeof rateLimits !== "object" || rateLimits === null) return null;
  const rawObj = rateLimits as Record<string, unknown>;
  const byId =
    typeof rawObj.rateLimitsByLimitId === "object" && rawObj.rateLimitsByLimitId !== null
      ? (rawObj.rateLimitsByLimitId as Record<string, unknown>)
      : null;
  const rl =
    byId && typeof byId[CODEX_PRIMARY_LIMIT_ID] === "object" && byId[CODEX_PRIMARY_LIMIT_ID] !== null
      ? (byId[CODEX_PRIMARY_LIMIT_ID] as Record<string, unknown>)
      : typeof rawObj.rateLimits === "object" && rawObj.rateLimits !== null
        ? (rawObj.rateLimits as Record<string, unknown>)
        : rawObj;
  const limitId = typeof rl.limitId === "string" ? rl.limitId : typeof rl.limit_id === "string" ? rl.limit_id : null;
  if (limitId !== null && limitId !== "" && limitId !== CODEX_PRIMARY_LIMIT_ID) return null;

  const windows: Record<string, RateLimitWindow> = {};
  for (const raw of [rl.primary, rl.secondary]) {
    const parsed = parseCodexWindow(raw);
    if (parsed) windows[parsed[0]] = parsed[1];
  }
  const all = Object.values(windows);
  if (all.length === 0) return null;
  const rejected = all.filter((w) => w.status === "rejected");
  const base: RateLimitInfo = {
    status: rejected.length > 0 ? "rejected" : "allowed",
    resetsAt: rejected.length > 0 ? Math.max(...rejected.map((w) => w.resetsAt)) : Math.min(...all.map((w) => w.resetsAt)),
    windows,
  };
  const reachedType =
    typeof rl.rateLimitReachedType === "string"
      ? rl.rateLimitReachedType
      : typeof rl.rate_limit_reached_type === "string"
        ? rl.rate_limit_reached_type
        : null;
  const spendReached = rl.spendControlReached === true || rl.spend_control_reached === true;
  if ((reachedType !== null && reachedType !== "") || spendReached || rawObj.ordinaryUsageAllowed === false) {
    return exhaustRateLimitInfo(base);
  }
  return base;
}

function isCodexQuotaError(turnError: unknown): boolean {
  if (typeof turnError === "string") return VENDOR_FAILURE_SIGNS.codex.quota.test(turnError);
  if (typeof turnError !== "object" || turnError === null) return false;
  const err = turnError as Record<string, unknown>;
  const code = err.codexErrorInfo ?? err.codex_error_info;
  if (typeof code === "string" && CODEX_QUOTA_ERROR_CODES.has(code)) return true;
  if (typeof code === "object" && code !== null && Object.keys(code).some((k) => CODEX_QUOTA_ERROR_CODES.has(k))) return true;
  return typeof err.message === "string" && VENDOR_FAILURE_SIGNS.codex.quota.test(err.message);
}

export function exhaustCodexRateLimitOnTurnError(current: RateLimitInfo | null, turnError: unknown): RateLimitInfo | null {
  if (!isCodexQuotaError(turnError)) return null;
  return exhaustRateLimitInfo(current);
}

export interface CodexApprovalContext {
  readonly: boolean;
  readonlyMode?: ReadonlyEnforcementMode;
  writeScope: WriteBounds | null;
  cwd: string;
}

// codex only asks for commands escalating out of its sandbox, and approved ones run unsandboxed, so enforce the write scope here.
export function decideCommandApproval(params: Record<string, unknown>, context: CodexApprovalContext): CodexApprovalDecision {
  if (context.readonly) {
    return context.readonlyMode === "fusa_fallback" ? "accept" : "decline";
  }
  const scope = context.writeScope;
  if (scope !== null) {
    const effectiveCwd = typeof params.cwd === "string" && params.cwd.trim() !== "" ? params.cwd : context.cwd;
    const command = Array.isArray(params.command) ? params.command.filter((x) => typeof x === "string").join(" ") : params.command;
    if (typeof command === "string" && commandMayWriteOutsideScope(command, scope, effectiveCwd)) return "decline";
    if (extractFileChangePaths(params).some((p) => !scopeAllowsWrite(scope, p, effectiveCwd))) return "decline";
  }
  return "accept";
}

// Real codex approval params carry only itemId; callers fill params.paths.
export function decideFileChangeApproval(params: Record<string, unknown>, context: CodexApprovalContext): CodexApprovalDecision {
  if (context.readonly) return "decline";
  const scope = context.writeScope;
  if (scope !== null) {
    const paths = extractFileChangePaths(params);
    if (paths.length === 0 || paths.some((p) => !scopeAllowsWrite(scope, p, context.cwd))) return "decline";
    if (typeof params.grantRoot === "string" && params.grantRoot.trim() !== "" && !scopeAllowsWrite(scope, params.grantRoot, context.cwd)) return "decline";
  }
  return "accept";
}
