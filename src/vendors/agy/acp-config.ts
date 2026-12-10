// Invariant: Antigravity ACP sessions always anchor primary cwd to row.cwd and pass auxiliary workspaces only via additionalDirectories.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { RequestPermissionOutcome, RequestPermissionRequest, SessionConfigOption, ToolKind } from "@agentclientprotocol/sdk/unstable";
import { errorMessage } from "../../daemon/driver/base-driver.ts";
import {
  DriverError,
  vendorFailureOf,
  type AgentSessionRow,
  type ConnectorToolAnnotations,
  type Driver,
  type DriverEvent,
  type LaunchFiles,
  type ReadonlyPolicy,
  type SessionCapabilities,
  type SessionId,
} from "../../shared/index.ts";
import { envValueCaseInsensitive } from "../../shared/paths.ts";
import {
  acpErrorDetail,
  createAcpDriver,
  defaultIsAcpSessionNotFoundError,
  flattenConfigSelectOptions,
  type AcpConfigOptionsConfig,
  type AcpDriverConfig,
  type AcpDriverOptions,
  type AcpLaunchContext,
  type AcpModelAndEffortInput,
  type AcpNormalizedModelAndEffort,
  type AcpPermissionDecisionContext,
} from "../_common/acp/index.ts";
import { realpathOrSelf } from "../_common/acp/driver-state.ts";
import {
  DEFAULT_WRITE_TOOL_NAMES,
  extractDefaultMcpTool,
  findEffortConfigOption,
  findModelConfigOption,
  readPermissionAnnotations,
} from "../_common/acp/protocol.ts";
import { writeAgyReadonlyMcpPlan } from "./readonly-hook.ts";
export { writeAgyReadonlyMcpPlan } from "./readonly-hook.ts";
import { agyChecklistFromStep } from "./checklist.ts";
import { agyComposerBase } from "./composer.ts";
import { prepareAgyGeminiDir, type PreparedAgyGeminiDir } from "./gemini-dir.ts";
import { defaultAgyScheduleHooks, denyHookCommand, prepareAgyLaunchWorkspace, writeAgyHookScript } from "./launch-workspace.ts";
import { AGY_EMPTY_MODEL_HANDSHAKE_RETRIES, AGY_EMPTY_MODEL_RETRY_DELAY_MS } from "./limits.ts";
import { agyHomePaths } from "./paths.ts";
import {
  agyRuntimeDirs,
  AGY_RUNTIME_FILES,
  AGY_RUNTIME_FILES_LEGACY,
} from "./readonly.ts";
import { AGY_RULES_WORKSPACE_DIR, agyRuleBudgetWarning } from "./rules.ts";
import agySpec from "./spec.ts";
import { classifyAgyStandaloneReply, createAgyPromptOutcomeWatch } from "./turn-outcome.ts";

export interface AgyAcpDriverOptions extends Omit<AcpDriverOptions, "executablePath"> {
  executablePath?: string | (() => string);
  homeDir?: string;
  defaultModel?: () => Promise<string | null>;
  // @internal Test hook for controlling empty-model handshake retries.
  emptyModelRetry?: { maxRetries: number; delayMs: number };
}

export interface AgyWorkspaceHooksOptions {
  readonly: boolean;
  readonlyPolicy?: ReadonlyPolicy;
  readonlyPlanPath?: string;
  hooksDir?: string;
  capabilities?: SessionCapabilities;
  platform?: NodeJS.Platform;
}

export const AGY_ACP_SUBAGENT_TOOL_NAMES: readonly string[] = [
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "run_workflow",
  "swarm",
];

const AGY_ACP_READONLY_INTERACTIVE_TOOL_NAMES: readonly string[] = [
  "ask_question",
];

const AGY_MCP_RESOURCE_TOOL_NAMES: readonly string[] = [
  "list_resources",
  "read_resource",
  "list_resource_templates",
  "list_mcp_resources",
  "read_mcp_resource",
  "list_mcp_resource_templates",
];

const AGY_MCP_RESOURCE_TOOL_SET: ReadonlySet<string> = new Set(AGY_MCP_RESOURCE_TOOL_NAMES);

export const AGY_ACP_WRITE_TOOL_NAMES: readonly string[] = [
  "write_to_file",
  "edit_file",
  "sed_file",
  "replace_file_content",
  "multi_replace_file_content",
  "notebook_edit",
  "delete_file",
  "write_file",
  "create_file",
  "Write",
  "Edit",
  "MultiEdit",
];

const AGY_ACP_READONLY_NONWRITE_BLOCKED_LOWER: ReadonlySet<string> = new Set(
  [...AGY_ACP_SUBAGENT_TOOL_NAMES, ...AGY_ACP_READONLY_INTERACTIVE_TOOL_NAMES].map((name) => name.toLowerCase()),
);

const AGY_ACP_OTHER_DENY_TOOL_NAMES_LOWER: ReadonlySet<string> = new Set(
  [
    ...DEFAULT_WRITE_TOOL_NAMES,
    ...AGY_ACP_WRITE_TOOL_NAMES,
    ...AGY_ACP_SUBAGENT_TOOL_NAMES,
    ...AGY_ACP_READONLY_INTERACTIVE_TOOL_NAMES,
    "schedule",
    "call_mcp_tool",
    ...AGY_MCP_RESOURCE_TOOL_NAMES,
  ].map((name) => name.toLowerCase()),
);

function normalizeAgyBuiltinToolName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || /^mcp(?:_|[:/.]|$)/i.test(trimmed)) return "";
  const match = /^(?:[A-Za-z0-9][A-Za-z0-9_.-]*:)?([A-Za-z0-9_]+)$/.exec(trimmed);
  return match ? match[1]! : "";
}

function titleHeadToken(rawTitle: string): string {
  const trimmed = rawTitle.trim();
  if (trimmed === "") return "";
  return trimmed.split(/[\s:(]/u, 1)[0] ?? "";
}

function readServerNameFromInput(input: Record<string, unknown> | null): string {
  if (!input) return "";
  for (const key of ["ServerName", "serverName", "server"] as const) {
    const value = input[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

const KNOWN_EFFORTS: readonly string[] = [...agySpec.models.efforts, "max"];

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function escapeRegex(value: string): string {
  return value.replace(/[.^$*+?()[\]{}|\\]/g, "\\$&");
}

function dirComparisonKey(dir: string): string {
  const trimmed = dir.trim();
  const isWin = /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith("\\\\") || trimmed.includes("\\");
  const noTrail = isWin
    ? trimmed.replace(/[\\/]+$/, "") || trimmed
    : trimmed.replace(/\/+$/, "") || "/";
  return isWin ? noTrail.replace(/\//g, "\\").toLowerCase() : noTrail;
}

function nodeEvalHookCommand(script: string, platform: NodeJS.Platform = process.platform): string {
  const execPath = process.execPath;
  if (platform === "win32") {
    const b64 = Buffer.from(script, "utf8").toString("base64");
    return `node -e "new Function(Buffer.from('${b64}','base64').toString('utf8'))()"`;
  }
  return `'${execPath.replaceAll("'", "'\\''")}' -e '${script.replaceAll("'", "'\\''")}'`;
}

function mcpCallGuardCommand(
  servers: readonly string[],
  platform: NodeJS.Platform = process.platform,
  hooksDir?: string,
): string {
  const cfg = {
    servers,
    reply: { decision: "deny", reason: "This MCP server is disabled for this session." },
  };
  if (hooksDir !== undefined) {
    const source = [
      'import { readFileSync } from "node:fs";',
      `const c = ${JSON.stringify(cfg)};`,
      'let d = {}; try { d = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch {}',
      'const i = (d.toolCall && d.toolCall.args) || d.tool_input || d.input || d.parameters || {};',
      'const s = String(i.ServerName || i.serverName || i.server || "").trim();',
      'if (c.servers.includes(s)) process.stdout.write(`${JSON.stringify(c.reply)}\\n`);',
      "",
    ].join("\n");
    return writeAgyHookScript(hooksDir, "guard-mcp-call.mjs", source, platform);
  }
  const cfgB64 = Buffer.from(JSON.stringify(cfg), "utf8").toString("base64");
  const script =
    `const c=JSON.parse(Buffer.from('${cfgB64}','base64').toString('utf8'));` +
    `let d={};try{d=JSON.parse(require('fs').readFileSync(0,'utf8')||'{}')}catch{}` +
    `const i=(d.toolCall&&d.toolCall.args)||d.tool_input||d.input||d.parameters||{};` +
    `const s=String(i.ServerName||i.serverName||i.server||'').trim();` +
    `if(c.servers.includes(s))console.log(JSON.stringify(c.reply));`;
  return nodeEvalHookCommand(script, platform);
}

function readonlyMcpGuardCommand(
  path: string | undefined,
  platform: NodeJS.Platform,
  hooksDir?: string,
): string {
  if (hooksDir !== undefined) {
    const source = [
      'import { readFileSync } from "node:fs";',
      'import { createRequire } from "node:module";',
      `const p = ${JSON.stringify(path ?? "")};`,
      "const require = createRequire(import.meta.url);",
      "let ok = false;",
      'try { ok = require(`${p}.cjs`)(JSON.parse(readFileSync(p, "utf8")), JSON.parse(readFileSync(0, "utf8"))); } catch {}',
      'if (!ok) process.stdout.write(`${JSON.stringify({ decision: "deny", reason: "Read-only MCP policy denied this call." })}\\n`);',
      "",
    ].join("\n");
    return writeAgyHookScript(hooksDir, "guard-readonly-mcp.mjs", source, platform);
  }
  const encoded = Buffer.from(path ?? "").toString("base64");
  const script =
    `const p=Buffer.from('${encoded}','base64').toString('utf8'),fs=require('fs');` +
    `let ok=false;try{ok=require(p+'.cjs')(JSON.parse(fs.readFileSync(p,'utf8')),JSON.parse(fs.readFileSync(0,'utf8')))}catch{}` +
    `if(!ok)console.log(JSON.stringify({decision:'deny',reason:'Read-only MCP policy denied this call.'}));`;
  return nodeEvalHookCommand(script, platform);
}

export function buildAgyAcpLaunchArgs(context: AcpLaunchContext, geminiDir?: string | null): string[] {
  const base =
    context.files.readonly === undefined
      ? ["acp", "--sandbox=false", "--dangerously-skip-permissions"]
      : ["acp", "--sandbox=false"];
  return geminiDir ? [...base, "--gemini-dir", geminiDir] : base;
}

export function buildAgyAcpAdditionalDirs(context: AcpLaunchContext, launchWorkspace: string): string[] {
  return agyAdditionalDirs(context.row.cwd, [...context.row.addDirs, launchWorkspace]);
}

export function agyAdditionalDirs(cwd: string, dirs: readonly string[]): string[] {
  const seen = new Set<string>([dirComparisonKey(cwd)]);
  const out: string[] = [];
  for (const raw of dirs) {
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    const key = dirComparisonKey(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function buildAgyWorkspaceHooks(options: AgyWorkspaceHooksOptions): Record<string, unknown> {
  const platform = options.platform ?? process.platform;
  const hooksDir = options.hooksDir;
  const hooks: Record<string, unknown> = { ...defaultAgyScheduleHooks(platform, hooksDir) };

  const deniedServers = [...new Set((options.capabilities?.deny.mcp ?? []).map((s) => s.trim()).filter(Boolean))].sort();
  const mcpWrapperPattern = ["call_mcp_tool", ...AGY_MCP_RESOURCE_TOOL_NAMES].map(escapeRegex).join("|");

  if (options.readonly) {
    const blockedTools = [
      ...AGY_ACP_WRITE_TOOL_NAMES,
      ...AGY_ACP_SUBAGENT_TOOL_NAMES,
      ...AGY_ACP_READONLY_INTERACTIVE_TOOL_NAMES,
    ];
    hooks["bellwood-readonly"] = {
      PreToolUse: [
        {
          matcher: `^(?:${blockedTools.map(escapeRegex).join("|")})$`,
          hooks: [
            {
              type: "command",
              command: denyHookCommand(
                "Read-only workers cannot modify files, spawn or message subagents, or prompt interactively.",
                platform,
                hooksDir ? { hooksDir, fileName: "deny-readonly.mjs" } : undefined,
              ),
            },
          ],
        },
        {
          matcher: `^(?:${mcpWrapperPattern}|mcp(?:__|_|[:/]).*)$`,
          hooks: [
            {
              type: "command",
              command: readonlyMcpGuardCommand(options.readonlyPlanPath, platform, hooksDir),
            },
          ],
        },
      ],
    };
  }

  if (deniedServers.length > 0) {
    const serverPatterns = [
      ...new Set(
        deniedServers.flatMap((s) => [escapeRegex(s), escapeRegex(s.replace(/[^A-Za-z0-9_]/g, "_"))]),
      ),
    ];
    hooks["bellwood-mcp-deny"] = {
      PreToolUse: [
        {
          matcher: `^mcp(?:__|_|[:/])(?:${serverPatterns.join("|")})(?:__|_|/|$)`,
          hooks: [
            {
              type: "command",
              command: denyHookCommand(
                "This MCP server is disabled for this session.",
                platform,
                hooksDir ? { hooksDir, fileName: "deny-mcp-server.mjs" } : undefined,
              ),
            },
          ],
        },
        {
          matcher: `^(?:${mcpWrapperPattern})$`,
          hooks: [{ type: "command", command: mcpCallGuardCommand(deniedServers, platform, hooksDir) }],
        },
      ],
    };
  }

  return hooks;
}

export function extractAgyAcpMcpTool(
  request: RequestPermissionRequest,
): { server: string; tool: string; annotations?: ConnectorToolAnnotations | null } | null {
  const annotations = readPermissionAnnotations(request);
  const rawName = typeof request.toolCall.name === "string" ? request.toolCall.name.trim() : "";
  const rawTitle = typeof request.toolCall.title === "string" ? request.toolCall.title.trim() : "";

  const builtinName = normalizeAgyBuiltinToolName(rawName);
  if (builtinName === "call_mcp_tool" || /^(?:call_mcp_tool|call\s+mcp\s+tool)(?:\b|:|\()/i.test(rawTitle)) {
    const input = asRecord(request.toolCall.rawInput) ?? asRecord((request.toolCall as Record<string, unknown>).args);
    let server = readServerNameFromInput(input);
    let tool =
      typeof input?.ToolName === "string" && input.ToolName.trim() !== ""
        ? input.ToolName.trim()
        : typeof input?.toolName === "string" && input.toolName.trim() !== ""
          ? input.toolName.trim()
          : typeof input?.tool === "string" && input.tool.trim() !== ""
            ? input.tool.trim()
            : "";
    if (!server || !tool) {
      const titleMatch = /Call MCP tool\s+([^/\s]+)\/([^\s]+)/i.exec(rawTitle);
      if (titleMatch) {
        server ||= titleMatch[1]!;
        tool ||= titleMatch[2]!;
      }
    }
    if (!server || !tool) {
      const fallback = extractDefaultMcpTool(request);
      if (fallback) {
        server ||= fallback.server;
        tool ||= fallback.tool;
      }
    }
    return { server: server || "?", tool: tool || "?", annotations };
  }

  const titleResourceMatch =
    /^(list_resources|read_resource|list_resource_templates|list_mcp_resources|read_mcp_resource|list_mcp_resource_templates)(?:\b|:|\()/i.exec(
      rawTitle,
    );
  const resourceTool = AGY_MCP_RESOURCE_TOOL_SET.has(builtinName)
    ? builtinName
    : (titleResourceMatch?.[1]?.toLowerCase() ?? null);
  if (resourceTool !== null) {
    const input = asRecord(request.toolCall.rawInput) ?? asRecord((request.toolCall as Record<string, unknown>).args);
    let server = readServerNameFromInput(input);
    if (!server) {
      const fallback = extractDefaultMcpTool(request);
      if (fallback) server = fallback.server;
    }
    return { server: server || "?", tool: resourceTool, annotations };
  }

  const defaultMcp = extractDefaultMcpTool(request);
  if (defaultMcp !== null) return defaultMcp;

  for (const candidate of [rawName, rawTitle.split(/[\s:(]/u, 1)[0] ?? ""]) {
    if (!candidate.startsWith("mcp_") || candidate.startsWith("mcp__")) continue;
    const rest = candidate.slice("mcp_".length);
    if (rest === "") continue;
    const sep = rest.indexOf("_");
    if (sep > 0 && sep + 1 < rest.length) {
      return { server: rest.slice(0, sep), tool: rest.slice(sep + 1), annotations };
    }
    return { server: "?", tool: "?", annotations };
  }

  return null;
}

export function normalizeAgyAcpModelAndEffort(params: AcpModelAndEffortInput): AcpNormalizedModelAndEffort {
  const model = params.model?.trim() || null;
  const effort = params.effort?.trim() || null;
  const choices = flattenConfigSelectOptions(findModelConfigOption(params.options));
  if (!model || choices.some((c) => c.value.toLowerCase() === model.toLowerCase())) return { model, effort };
  const dash = model.lastIndexOf("-");
  const suffix = model.slice(dash + 1).toLowerCase();
  const effortChoices = flattenConfigSelectOptions(findEffortConfigOption(params.options, agyAcpConfigOptions()));
  if (dash > 0 && (KNOWN_EFFORTS.includes(suffix) || effortChoices.some((c) => c.value.toLowerCase() === suffix))) {
    return { model: model.slice(0, dash), effort: effort ?? suffix };
  }
  return { model, effort };
}

export function resolveAgyAcpModelValue(
  requestedModel: string,
  option: SessionConfigOption | null,
  _allOptions: readonly SessionConfigOption[],
  requestedEffort?: string | null,
): string | null {
  const choices = flattenConfigSelectOptions(option);
  const model = requestedModel.trim().toLowerCase();
  const exact = choices.find((c) => c.value === requestedModel) ?? choices.find((c) => c.value.toLowerCase() === model);
  if (exact) return exact.value;
  const tier = choices.find((c) => requestedEffort && c.value.toLowerCase() === model + "-" + requestedEffort.trim().toLowerCase());
  if (tier) return tier.value;
  const variants = choices.filter((c) => {
    const value = c.value.toLowerCase();
    return value.startsWith(model + "-") && KNOWN_EFFORTS.includes(value.slice(model.length + 1));
  });
  return variants.length === 1 ? variants[0]!.value : null;
}

export function fallbackAgyAcpModelValue(
  option: SessionConfigOption | null,
  _allOptions?: readonly SessionConfigOption[],
): string | null {
  const choices = flattenConfigSelectOptions(option);
  if (choices.length === 0) return null;
  if (option?.type === "select") {
    const current = option.currentValue.trim();
    if (current !== "") {
      const matched =
        choices.find((c) => c.value === current) ??
        choices.find((c) => c.value.toLowerCase() === current.toLowerCase());
      if (matched) return matched.value;
    }
  }
  return choices.find((c) => c.value.trim() !== "")?.value ?? null;
}

export function unlistedAgyAcpModelCandidates(params: {
  requestedModel: string | null;
  normalizedModel: string | null;
  effort: string | null;
}): string[] {
  const candidates: string[] = [];
  const base = params.normalizedModel?.trim() || null;
  const effort = params.effort?.trim().toLowerCase() || null;
  const raw = params.requestedModel?.trim() || null;
  if (base && effort && !base.toLowerCase().endsWith(`-${effort}`)) {
    candidates.push(`${base}-${effort}`);
  }
  if (raw) {
    candidates.push(raw);
  }
  return candidates;
}

export function agyAcpConfigOptions(
  options?: {
    defaultModel?: () => Promise<string | null>;
    emptyModelRetry?: { maxRetries: number; delayMs: number };
  },
): AcpConfigOptionsConfig & Record<string, unknown> {
  return {
    modelOptionIds: ["model"],
    effortOptionIds: ["thought_level", "reasoning_effort", "effort"],
    normalizeModelAndEffort: normalizeAgyAcpModelAndEffort,
    resolveModelValue: resolveAgyAcpModelValue,
    fallbackModelValue: fallbackAgyAcpModelValue,
    allowModelUpdateWhenUnlisted: true,
    unlistedModelCandidates: unlistedAgyAcpModelCandidates,
    ...(options?.defaultModel ? { defaultModel: options.defaultModel } : {}),
    emptyModelRetry: options?.emptyModelRetry ?? {
      maxRetries: AGY_EMPTY_MODEL_HANDSHAKE_RETRIES,
      delayMs: AGY_EMPTY_MODEL_RETRY_DELAY_MS,
    },
  };
}

export function matchesAgyAcpStaleProcess(
  psArgs: string,
  row: AgentSessionRow,
  executablePath: string,
): boolean {
  if (row.vendor !== "agy") return false;
  const tokens = psArgs.trim().split(/\s+/u).filter(Boolean);
  if (tokens.length === 0) return false;
  const exeBase = basename(executablePath.replace(/\\/g, "/")).toLowerCase();
  const hasBinary = tokens.some((tok) => {
    const clean = tok.replace(/^["']|["']$/g, "");
    const base = basename(clean.replace(/\\/g, "/")).toLowerCase();
    return (
      clean === executablePath ||
      (exeBase !== "" && base === exeBase) ||
      base === "agy" ||
      base === "agy.exe" ||
      base === "agy.cmd"
    );
  });
  return hasBinary && tokens.includes("acp") && tokens.includes("--sandbox=false");
}

function rejectPermission(context: AcpPermissionDecisionContext): RequestPermissionOutcome {
  const rejected =
    context.request.options.find((o) => o.kind === "reject_once") ??
    context.request.options.find((o) => o.kind === "reject_always");
  return rejected ? { outcome: "selected", optionId: rejected.optionId } : { outcome: "cancelled" };
}

// agy 1.5.27+ emits kind="other" for built-in non-write helper tools (manage_task, update_steps, future helpers).
export function resolveAgyToolKind(request: RequestPermissionRequest): ToolKind | undefined {
  if (request.toolCall.kind !== "other") return undefined;
  if (extractAgyAcpMcpTool(request) !== null) return undefined;
  const rawName = typeof request.toolCall.name === "string" ? request.toolCall.name.trim() : "";
  const rawTitle = typeof request.toolCall.title === "string" ? request.toolCall.title.trim() : "";
  if (/^mcp(?:_|[:/.]|$)/i.test(rawName) || /^mcp(?:_|[:/.]|$)/i.test(rawTitle)) return undefined;
  const name = rawName !== "" ? normalizeAgyBuiltinToolName(rawName) : normalizeAgyBuiltinToolName(rawTitle);
  if (name === "") return undefined;
  const lowerName = name.toLowerCase();
  const lowerTitleHead = normalizeAgyBuiltinToolName(titleHeadToken(rawTitle)).toLowerCase();
  if (
    AGY_ACP_OTHER_DENY_TOOL_NAMES_LOWER.has(lowerName) ||
    (lowerTitleHead !== "" && AGY_ACP_OTHER_DENY_TOOL_NAMES_LOWER.has(lowerTitleHead))
  ) {
    return undefined;
  }
  return "execute";
}

/**
 * Precondition: error is any thrown value from an Antigravity ACP session continuation attempt.
 * Postcondition: returns true when error indicates a missing, unreadable, or cross-account poisoned Antigravity conversation, and false for authentication, account_blocked, cancellation, or unrelated errors.
 */
export function isAgySessionNotFoundError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === -32000 || code === -32800) return false;
  const detail = acpErrorDetail(error);
  const failureKind = vendorFailureOf(detail, "agy")?.kind;
  if (failureKind === "auth" || failureKind === "account_blocked") return false;
  if (defaultIsAcpSessionNotFoundError(error)) return true;
  if (/\b(?:no conversation|failed to read session)\b/i.test(detail)) return true;
  return code === -32603 && /\bfailed to load session \S+: /i.test(detail) &&
    /: (?:file is not a database|database disk image is malformed|trajectory db is not initialized)$/i.test(detail);
}

const AGY_RUN_COMMAND_TOOL_RE = /^(?:[A-Za-z0-9][A-Za-z0-9_.-]*:)?run_command$/;

export function isAgyBackgroundCommandTool(toolName: string): boolean {
  const trimmed = toolName.trim();
  if (/^mcp(?:_|[:/.]|$)/i.test(trimmed)) return false;
  return AGY_RUN_COMMAND_TOOL_RE.test(trimmed);
}

export function createAgyAcpDriver(options: AgyAcpDriverOptions): Driver {
  const { executablePath, homeDir, composer, defaultModel, emptyModelRetry, ...rest } = options;
  const workspaceByFiles = new WeakMap<LaunchFiles, string>();
  const listeners = new Set<Parameters<Driver["onEvent"]>[0]>();

  const emitWarning = (sessionId: SessionId, message: string): void => {
    const event: DriverEvent = { type: "driver.warning", uuid: randomUUID(), message, at: Date.now() };
    for (const listener of listeners) listener(sessionId, event);
  };

  const platform = rest.platform ?? process.platform;
  const readHomeFromEnv = (env: Record<string, string | undefined> | undefined): string | undefined => {
    if (!env) return undefined;
    const home = (platform === "win32" ? envValueCaseInsensitive(env, "HOME") : env.HOME)?.trim();
    if (home) return home;
    const profile = (platform === "win32" ? envValueCaseInsensitive(env, "USERPROFILE") : env.USERPROFILE)?.trim();
    return profile || undefined;
  };
  const envHome = (extraEnv?: Record<string, string | undefined>): string | undefined => {
    const fromExtra = readHomeFromEnv(extraEnv);
    if (fromExtra) return realpathOrSelf(fromExtra);
    const resolved = typeof rest.env === "function" ? rest.env() : rest.env;
    const fromDriver = readHomeFromEnv(resolved);
    return fromDriver ? realpathOrSelf(fromDriver) : undefined;
  };
  const effectiveHome = (fallback: string, extraEnv?: Record<string, string | undefined>): string =>
    homeDir !== undefined ? realpathOrSelf(homeDir) : (envHome(extraEnv) ?? fallback);

  const prepareWorkspace = (ctx: AcpLaunchContext): string => {
    const target = join(dirname(ctx.files.promptFile), AGY_RULES_WORKSPACE_DIR);
    const hooks = buildAgyWorkspaceHooks({
      readonlyPlanPath: ctx.files.readonly ? join(target, ".agents", "bellwood-readonly-mcp.json") : undefined,
      hooksDir: join(target, ".agents", "hooks"),
      readonly: ctx.files.readonly !== undefined,
      readonlyPolicy: ctx.files.readonly,
      capabilities: ctx.files.capabilities,
      platform,
    });
    const workspace = prepareAgyLaunchWorkspace(ctx.files.promptFile, ctx.files.skillsDir, hooks);
    if (ctx.files.readonly) writeAgyReadonlyMcpPlan(workspace, ctx.files.readonly, ctx.files.capabilities);
    workspaceByFiles.set(ctx.files, workspace);

    let warning: string | null;
    try {
      warning = agyRuleBudgetWarning(effectiveHome(homedir(), ctx.files.env), [ctx.row.cwd, ...ctx.row.addDirs, workspace]);
    } catch (error) {
      warning = `agy 规则预算检查失败：${errorMessage(error)}。无法确认规则是否会被截断。`;
    }
    if (warning !== null) emitWarning(ctx.row.id, warning);
    return workspace;
  };

  const workspaceFor = (ctx: AcpLaunchContext): string =>
    workspaceByFiles.get(ctx.files) ?? join(dirname(ctx.files.promptFile), AGY_RULES_WORKSPACE_DIR);

  const config: AcpDriverConfig = {
    vendor: "agy",
    launchArgs: (ctx) => {
      prepareWorkspace(ctx);
      let prepared: PreparedAgyGeminiDir | null;
      try {
        prepared = prepareAgyGeminiDir({
          homeDir: effectiveHome(homedir(), ctx.files.env),
          launchDir: dirname(ctx.files.promptFile),
          files: ctx.files,
          platform,
        });
      } catch (error) {
        if (error instanceof DriverError) throw error;
        throw new DriverError("spawn_failed", `准备 agy MCP 隔离目录失败：${errorMessage(error)}`, "agy");
      }
      if (prepared?.warning) emitWarning(ctx.row.id, prepared.warning);
      return buildAgyAcpLaunchArgs(ctx, prepared?.geminiDir);
    },
    authenticate: { enabled: false },
    continuation: {
      mode: "auto",
      swallowReplayOnLoad: true,
      fallbackToNewOnFailure: true,
      rebakesPersonaOnResume: true,
    },
    session: {
      systemPromptInjection: "never",
      extraAdditionalDirectories: (ctx) => buildAgyAcpAdditionalDirs(ctx, workspaceFor(ctx)),
    },
    configOptions: agyAcpConfigOptions({ defaultModel, emptyModelRetry }),
    permissions: {
      allowOptionKinds: ["allow_once", "allow_always"],
      rejectOptionKinds: ["reject_once", "reject_always"],
      writeToolNames: AGY_ACP_WRITE_TOOL_NAMES,
      resolveToolKind: resolveAgyToolKind,
      extractMcpTool: extractAgyAcpMcpTool,
      decide: (ctx) => {
        const rawName = typeof ctx.request.toolCall.name === "string" ? ctx.request.toolCall.name.trim() : "";
        const rawTitle = typeof ctx.request.toolCall.title === "string" ? ctx.request.toolCall.title.trim() : "";
        const name = normalizeAgyBuiltinToolName(rawName || titleHeadToken(rawTitle)).toLowerCase();
        if (name === "schedule") return rejectPermission(ctx);
        if (ctx.readonlyPolicy !== null && AGY_ACP_READONLY_NONWRITE_BLOCKED_LOWER.has(name)) {
          return rejectPermission(ctx);
        }
        return null;
      },
    },
    checklist: {
      fromToolCall: agyChecklistFromStep,
    },
    isBackgroundCommandTool: isAgyBackgroundCommandTool,
    readonlySandbox: {
      writableDirs: (resolvedHome, _cwd, launch) => {
        const { cliDir } = agyHomePaths(effectiveHome(resolvedHome));
        const dirs = agyRuntimeDirs(cliDir, effectiveHome(resolvedHome), launch.files.readonly);
        for (const dir of dirs) {
          try {
            mkdirSync(dir, { recursive: true });
          } catch {
          }
        }
        return dirs;
      },
      writableFileGlobs: (resolvedHome) => {
        const { cliDir, legacyDir } = agyHomePaths(effectiveHome(resolvedHome));
        return [
          ...AGY_RUNTIME_FILES.map((file) => join(cliDir, file)),
          ...AGY_RUNTIME_FILES_LEGACY.map((file) => join(legacyDir, file)),
        ];
      },
    },
    errors: {
      classifyStandaloneReply: classifyAgyStandaloneReply,
      isSessionNotFoundError: isAgySessionNotFoundError,
    },
    watchPromptOutcome: createAgyPromptOutcomeWatch(() => effectiveHome(homedir())),
    staleProcess: {
      matchesCommand: matchesAgyAcpStaleProcess,
    },
  };

  const acpDriver = createAcpDriver(config, {
    ...rest,
    executablePath: executablePath ?? "agy",
    composer: composer ?? agyComposerBase,
  });

  const origOnEvent = acpDriver.onEvent.bind(acpDriver);
  acpDriver.onEvent = (listener) => {
    listeners.add(listener);
    const unsub = origOnEvent(listener);
    return () => {
      listeners.delete(listener);
      unsub();
    };
  };

  return acpDriver;
}
