import { classifyTurnErrorMessage, isSessionPoisonedMessage } from "../../../daemon/driver/base-driver.ts";
import { positiveContextTokens, preservePositiveContext } from "../../../daemon/driver/usage.ts";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import {
  RequestError,
  type AvailableCommand,
  type ContentBlock,
  type PermissionOption,
  type PermissionOptionKind,
  type RequestPermissionOutcome,
  type RequestPermissionRequest,
  type SessionConfigOption,
  type SessionConfigSelectOption,
  type ToolCall,
  type ToolCallUpdate,
  type ToolKind,
  type Usage,
  type UsageUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { runPs } from "../../../daemon/driver/process.ts";
import { extractStreamingToolStepInput } from "../../../daemon/driver/protocol.ts";
import { redactSecrets } from "../../../daemon/ledger/redact.ts";
import {
  MAX_MESSAGE_BYTES,
  TURN_TOOL_TARGET_MAX_CHARS,
  evaluateReadonlyMcpTool,
  mergeConnectorAnnotations,
  truncateChars,
  vendorFailureOf,
  vendorSpec,
  type AgentSessionRow,
  type AgentVendor,
  type ComposerCommand,
  type ConnectorToolAnnotations,
  type TokenUsage,
} from "../../../shared/index.ts";
import { isChecklistTool } from "../checklist.ts";
import { parseComposerCommands } from "../composer.ts";
import type {
  AcpConfigOptionsConfig,
  AcpModelConfigResolution,
  AcpPermissionDecisionContext,
  AcpPermissionsConfig,
  AcpTrackedToolCall,
} from "./types.ts";

// Unknown sessionUpdate kinds go to vendor hooks before the SDK's strict Zod parser sees them.
export const KNOWN_ACP_SESSION_UPDATES: ReadonlySet<string> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "plan_update",
  "plan_removed",
  "available_commands_update",
  "current_mode_update",
  "config_option_update",
  "session_info_update",
  "usage_update",
  "notice",
  "compaction_update",
  "compaction_summary_chunk",
  "subagent_update",
  "session_message",
  "session_message_chunk",
]);

export const REPLAYED_HISTORY_SESSION_UPDATES: ReadonlySet<string> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "plan_update",
  "plan_removed",
  "notice",
  "compaction_update",
  "compaction_summary_chunk",
  "subagent_update",
  "session_message",
  "session_message_chunk",
]);

const DEFAULT_MODEL_OPTION_IDS: readonly string[] = ["model"];
const DEFAULT_EFFORT_OPTION_IDS: readonly string[] = ["reasoning_effort", "thought_level", "thinking_effort", "effort"];
const DEFAULT_ALLOW_KINDS: readonly PermissionOptionKind[] = ["allow_always", "allow_once"];
const DEFAULT_REJECT_KINDS: readonly PermissionOptionKind[] = ["reject_once", "reject_always"];
const DEFAULT_WRITE_TOOL_KINDS: readonly ToolKind[] = ["edit", "delete", "move"];
const READONLY_ALLOWED_TOOL_KINDS: ReadonlySet<ToolKind> = new Set<ToolKind>([
  "read",
  "search",
  "think",
  "fetch",
  "execute",
]);
export const DEFAULT_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "delete",
  "move",
  "apply_patch",
  "write_file",
  "edit_file",
  "create_file",
  "delete_file",
  "remove_file",
  "rename_file",
  "move_file",
  "str_replace_editor",
  "notebook_edit",
]);

export function formatDefaultSystemPrompt(promptText: string): string {
  return `<system_instructions>\n${promptText}\n</system_instructions>`;
}

export function readAcpSystemPrompt(promptFile: string, format = formatDefaultSystemPrompt): string | null {
  const raw = readFileSync(promptFile, "utf8").trim();
  return raw === "" ? null : format(raw);
}

export function normalizeAcpUserBlocks(rawBlocks: readonly unknown[]): Array<{ type: "text"; text: string }> {
  const out: Array<{ type: "text"; text: string }> = [];
  for (const item of rawBlocks) {
    if (typeof item === "string") {
      out.push({ type: "text", text: item });
      continue;
    }
    const obj = asRecord(item);
    if (obj && typeof obj.text === "string") {
      out.push({ type: "text", text: obj.text });
    }
  }
  return out;
}

const ACP_TEXT_BLOCK_SEPARATOR = "\n\n";
const ACP_TEXT_BLOCK_SEPARATOR_BYTES = Buffer.byteLength(ACP_TEXT_BLOCK_SEPARATOR, "utf8");

export function acpMergedBlocksBytes(
  userBlocks: ReadonlyArray<ContentBlock>,
  systemPromptBlock: string | null = null,
): number {
  let totalBytes = 0;
  let inTextRun = false;
  if (systemPromptBlock !== null && systemPromptBlock.trim() !== "") {
    totalBytes += Buffer.byteLength(systemPromptBlock, "utf8");
    inTextRun = true;
  }
  for (const block of userBlocks) {
    if (block.type === "text") {
      if (block.text.trim() === "") continue;
      if (inTextRun) totalBytes += ACP_TEXT_BLOCK_SEPARATOR_BYTES;
      totalBytes += Buffer.byteLength(block.text, "utf8");
      inTextRun = true;
    } else {
      inTextRun = false;
    }
  }
  return totalBytes;
}

export function checkAcpUserBlocks(
  blocks: ReadonlyArray<{ type: "text"; text: string }>,
  maxBytes: number = MAX_MESSAGE_BYTES,
): string | null {
  if (blocks.length === 0 || blocks.every((b) => b.text.trim() === "")) {
    return "empty message text";
  }
  const totalBytes = acpMergedBlocksBytes(blocks);
  if (totalBytes > maxBytes) {
    return `message exceeds ${maxBytes} bytes (${totalBytes} bytes)`;
  }
  return null;
}

// ACP servers such as agy concatenate multiple text ContentBlocks with "", so merge consecutive text runs with "\n\n".
export function buildAcpPromptBlocks(
  userBlocks: ReadonlyArray<ContentBlock>,
  systemPromptBlock: string | null,
): ContentBlock[] {
  const out: ContentBlock[] = [];
  const pendingTexts: string[] = [];
  const flushTexts = () => {
    if (pendingTexts.length === 0) return;
    out.push({ type: "text", text: pendingTexts.join(ACP_TEXT_BLOCK_SEPARATOR) });
    pendingTexts.length = 0;
  };
  if (systemPromptBlock !== null && systemPromptBlock.trim() !== "") {
    pendingTexts.push(systemPromptBlock);
  }
  for (const b of userBlocks) {
    if (b.type === "text") {
      if (b.text.trim() !== "") pendingTexts.push(b.text);
    } else {
      flushTexts();
      out.push(b);
    }
  }
  flushTexts();
  return out;
}

export function flattenConfigSelectOptions(option: SessionConfigOption | null | undefined): SessionConfigSelectOption[] {
  if (!option || option.type !== "select" || !Array.isArray(option.options)) return [];
  const out: SessionConfigSelectOption[] = [];
  for (const entry of option.options) {
    if (typeof entry !== "object" || entry === null) continue;
    if ("options" in entry && Array.isArray(entry.options)) {
      for (const sub of entry.options) {
        if (sub && typeof sub.value === "string") out.push(sub);
      }
    } else if ("value" in entry && typeof entry.value === "string") {
      out.push(entry);
    }
  }
  return out;
}

export function findConfigOption(
  options: readonly SessionConfigOption[],
  candidateIds: readonly string[],
  category: string,
): SessionConfigOption | null {
  for (const id of candidateIds) {
    const exact = options.find((opt) => opt.id === id);
    if (exact) return exact;
    const lower = id.toLowerCase();
    const ci = options.find((opt) => opt.id.toLowerCase() === lower);
    if (ci) return ci;
  }
  return options.find((opt) => opt.category === category) ?? null;
}

export function findModelConfigOption(
  options: readonly SessionConfigOption[],
  cfg?: AcpConfigOptionsConfig,
): SessionConfigOption | null {
  return findConfigOption(
    options,
    cfg?.modelOptionIds ?? DEFAULT_MODEL_OPTION_IDS,
    cfg?.modelCategory ?? "model",
  );
}

export function findEffortConfigOption(
  options: readonly SessionConfigOption[],
  cfg?: AcpConfigOptionsConfig,
): SessionConfigOption | null {
  return findConfigOption(
    options,
    cfg?.effortOptionIds ?? DEFAULT_EFFORT_OPTION_IDS,
    cfg?.effortCategory ?? "thought_level",
  );
}

function matchSelectValue(requested: string | null, option: SessionConfigOption | null): string | null {
  if (!requested) return null;
  const choices = flattenConfigSelectOptions(option);
  const lower = requested.toLowerCase();
  return choices.find((c) => c.value === requested)?.value ??
    choices.find((c) => c.value.toLowerCase() === lower)?.value ?? null;
}

function firstValidSelectValue(option: SessionConfigOption | null): string | null {
  for (const choice of flattenConfigSelectOptions(option)) {
    if (choice.value.trim() !== "") return choice.value;
  }
  return null;
}

export function resolveModelConfigDecision(
  requestedModel: string | null,
  options: readonly SessionConfigOption[],
  cfg?: AcpConfigOptionsConfig,
  requestedEffort?: string | null,
): AcpModelConfigResolution {
  const requested = requestedModel?.trim() || null;
  const option = findModelConfigOption(options, cfg);
  const rawCurrent = option?.type === "select" ? option.currentValue.trim() || null : null;
  const choices = flattenConfigSelectOptions(option);
  const validCurrent = matchSelectValue(rawCurrent, option);
  const targetConfigId = option?.id ?? cfg?.modelOptionIds?.[0] ?? DEFAULT_MODEL_OPTION_IDS[0]!;

  if (!requested) {
    if (option && choices.length > 0 && validCurrent === null) {
      const repaired =
        matchSelectValue(cfg?.fallbackModelValue?.(option, options) ?? null, option) ??
        firstValidSelectValue(option);
      if (repaired) return { kind: "update", configId: option.id, value: repaired };
    }
    return { kind: "none" };
  }

  if (choices.length === 0) {
    if (cfg?.allowModelUpdateWhenUnlisted) {
      const directCandidate = cfg.resolveModelValue
        ? cfg.resolveModelValue(requested, option, options, requestedEffort)
        : requested;
      const directValue = directCandidate?.trim() || requested;
      if (rawCurrent !== null && directValue.toLowerCase() === rawCurrent.toLowerCase()) {
        return { kind: "already_active", value: rawCurrent };
      }
      return { kind: "update", configId: targetConfigId, value: directValue };
    }
    return { kind: "fallback", requested, fallbackValue: rawCurrent, update: null };
  }

  const candidate = cfg?.resolveModelValue
    ? cfg.resolveModelValue(requested, option, options, requestedEffort)
    : requested;
  const value = matchSelectValue(candidate, option);
  if (value && option) {
    return value === rawCurrent ? { kind: "already_active", value } : { kind: "update", configId: option.id, value };
  }
  const vendorFallback = matchSelectValue(cfg?.fallbackModelValue?.(option, options) ?? null, option);
  const fallback = vendorFallback ?? validCurrent ?? firstValidSelectValue(option);
  return {
    kind: "fallback", requested, fallbackValue: fallback,
    update: option && fallback && fallback !== rawCurrent ? { configId: option.id, value: fallback } : null,
  };
}

export function resolveEffortConfigUpdate(
  requestedEffort: string | null,
  options: readonly SessionConfigOption[],
  cfg?: AcpConfigOptionsConfig,
): { configId: string; value: string } | null {
  const requested = requestedEffort?.trim();
  if (!requested) return null;
  const option = findEffortConfigOption(options, cfg);
  if (option?.type !== "select") return null;
  const candidate = cfg?.resolveEffortValue ? cfg.resolveEffortValue(requested, option, options) : requested;
  const value = matchSelectValue(candidate, option);
  return value && option.currentValue !== value ? { configId: option.id, value } : null;
}

export function activeModelFromConfigOptions(
  options: readonly SessionConfigOption[],
  cfg?: AcpConfigOptionsConfig,
): string | null {
  const option = findModelConfigOption(options, cfg);
  if (option?.type === "select" && typeof option.currentValue === "string") {
    const trimmed = option.currentValue.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}

function selectOptionByKinds(
  options: readonly PermissionOption[],
  preferredKinds: readonly PermissionOptionKind[],
): PermissionOption | null {
  for (const kind of preferredKinds) {
    const hit = options.find((opt) => opt.kind === kind);
    if (hit) return hit;
  }
  return null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseAnnotations(raw: unknown): ConnectorToolAnnotations | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const out: ConnectorToolAnnotations = {};
  if (typeof obj.readOnlyHint === "boolean") out.readOnlyHint = obj.readOnlyHint;
  if (typeof obj.destructiveHint === "boolean") out.destructiveHint = obj.destructiveHint;
  return out;
}

export function readPermissionAnnotations(request: RequestPermissionRequest): ConnectorToolAnnotations | null {
  const call = asRecord(request.toolCall._meta);
  const meta = asRecord(request._meta);
  const sources = [call, meta, asRecord(call?.mcp), asRecord(meta?.mcp)];
  return sources.reduce<ConnectorToolAnnotations | null>((hints, source) =>
    mergeConnectorAnnotations(hints, parseAnnotations(source?.annotations)), null);
}

export function extractDefaultMcpTool(request: RequestPermissionRequest): {
  server: string;
  tool: string;
  annotations: ConnectorToolAnnotations | null;
} | null {
  const callMeta = asRecord(request.toolCall._meta);
  const reqMeta = asRecord(request._meta);
  const mcpMeta = asRecord(callMeta?.mcp) ?? asRecord(reqMeta?.mcp) ?? callMeta ?? reqMeta;
  const annotations = readPermissionAnnotations(request);

  const fallbackTool =
    typeof request.toolCall.name === "string" && request.toolCall.name.trim() !== ""
      ? request.toolCall.name.trim()
      : typeof request.toolCall.title === "string" && request.toolCall.title.trim() !== ""
        ? request.toolCall.title.trim()
        : null;

  if (mcpMeta) {
    const server =
      typeof mcpMeta.server === "string" && mcpMeta.server.trim() !== ""
        ? mcpMeta.server.trim()
        : typeof mcpMeta.serverName === "string" && mcpMeta.serverName.trim() !== ""
          ? mcpMeta.serverName.trim()
          : typeof mcpMeta.mcpServer === "string" && mcpMeta.mcpServer.trim() !== ""
            ? mcpMeta.mcpServer.trim()
            : null;
    const tool =
      typeof mcpMeta.tool === "string" && mcpMeta.tool.trim() !== ""
        ? mcpMeta.tool.trim()
        : typeof mcpMeta.toolName === "string" && mcpMeta.toolName.trim() !== ""
          ? mcpMeta.toolName.trim()
          : fallbackTool;
    if (server && tool) {
      return { server, tool, annotations };
    }
  }

  for (const candidate of [request.toolCall.name, request.toolCall.title]) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed.startsWith("mcp__")) {
      const rest = trimmed.slice("mcp__".length);
      const sep = rest.indexOf("__");
      if (sep > 0 && sep + 2 < rest.length) {
        return { server: rest.slice(0, sep), tool: rest.slice(sep + 2), annotations };
      }
    }
    const colonMatch = /^mcp[:/]([^/\s]+)\/([^\s]+)$/i.exec(trimmed);
    if (colonMatch) {
      return { server: colonMatch[1]!, tool: colonMatch[2]!, annotations };
    }
  }
  return null;
}

function hasUnresolvedMcpIdentity(request: RequestPermissionRequest): boolean {
  const callMeta = asRecord(request.toolCall._meta);
  const reqMeta = asRecord(request._meta);
  if (
    callMeta?.mcp !== undefined ||
    reqMeta?.mcp !== undefined ||
    callMeta?.mcpServer !== undefined ||
    reqMeta?.mcpServer !== undefined
  ) {
    return true;
  }
  for (const candidate of [request.toolCall.name, request.toolCall.title]) {
    if (typeof candidate !== "string") continue;
    if (/^mcp(?:_|[:/])/iu.test(candidate.trim())) return true;
  }
  return false;
}

function isWriteToolCall(
  request: RequestPermissionRequest,
  cfg?: AcpPermissionsConfig,
  resolvedKind?: ToolKind | null,
): boolean {
  const writeKinds = [...DEFAULT_WRITE_TOOL_KINDS, ...(cfg?.writeToolKinds ?? [])];
  if (
    (request.toolCall.kind && writeKinds.includes(request.toolCall.kind)) ||
    (resolvedKind && writeKinds.includes(resolvedKind))
  ) {
    return true;
  }
  const extraWriteNames = cfg?.writeToolNames
    ? new Set(cfg.writeToolNames.map((n) => n.toLowerCase()))
    : null;
  for (const raw of [request.toolCall.name, request.toolCall.title]) {
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const trimmed = raw.trim();
    const head = trimmed.split(/[\s:(]/u, 1)[0]!.toLowerCase();
    if (DEFAULT_WRITE_TOOL_NAMES.has(head) || extraWriteNames?.has(head)) {
      return true;
    }
    const prefixed = /^[A-Za-z0-9][A-Za-z0-9_.-]*:([A-Za-z0-9_]+)(?:[\s:(]|$)/u.exec(trimmed);
    if (prefixed) {
      const tail = prefixed[1]!.toLowerCase();
      if (DEFAULT_WRITE_TOOL_NAMES.has(tail) || extraWriteNames?.has(tail)) {
        return true;
      }
    }
  }
  return false;
}

// Vendor checklist tools only update the vendor's own plan state; denying one makes some CLIs cancel the whole turn.
function isVendorChecklistToolCall(context: AcpPermissionDecisionContext): boolean {
  const name = context.request.toolCall.name?.trim();
  return name !== undefined && name !== "" && isChecklistTool(vendorSpec(context.vendor), name);
}

export async function decideAcpPermission(
  context: AcpPermissionDecisionContext,
  cfg?: AcpPermissionsConfig,
): Promise<RequestPermissionOutcome> {
  if (context.closing || context.signal.aborted) {
    return { outcome: "cancelled" };
  }
  const { options } = context.request;
  if (options.length === 0) return { outcome: "cancelled" };

  const allowKinds = cfg?.allowOptionKinds ?? DEFAULT_ALLOW_KINDS;
  const rejectKinds = cfg?.rejectOptionKinds ?? DEFAULT_REJECT_KINDS;

  let allow = true;
  if (context.readonlyPolicy !== null) {
    const defaultMcp = extractDefaultMcpTool(context.request);
    const mcp = cfg?.extractMcpTool?.(context.request) ?? defaultMcp;
    if (mcp !== null) {
      const wireAnnotations = mergeConnectorAnnotations(mcp.annotations, defaultMcp?.annotations);
      allow = evaluateReadonlyMcpTool(context.readonlyPolicy, mcp.server, mcp.tool, { wireAnnotations }).allowed;
    } else if (hasUnresolvedMcpIdentity(context.request)) {
      allow = false;
    } else {
      const rawKind = context.request.toolCall.kind;
      const kind =
        rawKind === undefined || rawKind === null || rawKind === "other"
          ? (cfg?.resolveToolKind?.(context.request) ?? rawKind)
          : rawKind;
      allow =
        isVendorChecklistToolCall(context) ||
        (kind !== undefined &&
          kind !== null &&
          READONLY_ALLOWED_TOOL_KINDS.has(kind) &&
          !isWriteToolCall(context.request, cfg, kind));
    }
    // Explicit write tools cannot be re-allowed by MCP metadata or vendor hooks.
    if (isWriteToolCall(context.request, cfg)) allow = false;
  }

  if (cfg?.decide) {
    const custom = await cfg.decide(context);
    if (context.signal.aborted) return { outcome: "cancelled" };
    // Denied read-only calls may still cancel (e.g. interactive prompts) but never be re-allowed.
    if (custom !== null && (allow || custom.outcome === "cancelled")) return custom;
  }

  if (allow) {
    const chosen =
      selectOptionByKinds(options.filter((o) => DEFAULT_ALLOW_KINDS.includes(o.kind)), allowKinds);
    return chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" };
  }
  const rejected = selectOptionByKinds(options.filter((o) => DEFAULT_REJECT_KINDS.includes(o.kind)), rejectKinds);
  if (rejected) return { outcome: "selected", optionId: rejected.optionId };
  return { outcome: "cancelled" };
}

export function isAcpPermissionAllowed(
  request: RequestPermissionRequest,
  outcome: RequestPermissionOutcome,
): boolean {
  if (outcome.outcome !== "selected") return false;
  const chosen = request.options.find((opt) => opt.optionId === outcome.optionId);
  return chosen !== undefined && DEFAULT_ALLOW_KINDS.includes(chosen.kind);
}

export function describeAcpPermissionTool(request: RequestPermissionRequest): string {
  const raw =
    (typeof request.toolCall.name === "string" && request.toolCall.name.trim() !== ""
      ? request.toolCall.name
      : null) ??
    (typeof request.toolCall.title === "string" && request.toolCall.title.trim() !== ""
      ? request.toolCall.title
      : null) ??
    (typeof request.toolCall.kind === "string" && request.toolCall.kind.trim() !== ""
      ? request.toolCall.kind
      : null) ??
    "tool";
  return truncateChars(redactSecrets(raw).replace(/\s+/g, " ").trim(), TURN_TOOL_TARGET_MAX_CHARS) || "tool";
}

export function parseAcpAvailableCommands(availableCommands: readonly AvailableCommand[]): ComposerCommand[] {
  const mapped = availableCommands.map((cmd) => ({
    name: cmd.name,
    description: cmd.description,
    ...(typeof cmd.input?.hint === "string" && cmd.input.hint.trim() !== ""
      ? { argumentHint: cmd.input.hint }
      : {}),
    builtin: true,
  }));
  return parseComposerCommands(mapped) ?? [];
}

export function defaultExtractAcpToolUse(
  toolCall: ToolCall | ToolCallUpdate,
  previous?: AcpTrackedToolCall,
): { name: string; input: unknown } {
  const meta = asRecord(toolCall._meta);
  const metaName =
    typeof meta?.toolName === "string" && meta.toolName.trim() !== ""
      ? meta.toolName.trim()
      : typeof meta?.name === "string" && meta.name.trim() !== ""
        ? meta.name.trim()
        : null;
  const rawName =
    typeof toolCall.name === "string" && toolCall.name.trim() !== ""
      ? toolCall.name.trim()
      : metaName;
  const title = typeof toolCall.title === "string" && toolCall.title.trim() !== "" ? toolCall.title.trim() : null;
  const kind = typeof toolCall.kind === "string" ? toolCall.kind : null;
  const name = rawName ?? previous?.name ?? title ?? kind ?? "tool";

  const firstPath = toolCall.locations?.[0]?.path;
  let input: unknown = toolCall.rawInput !== undefined ? toolCall.rawInput : previous?.input;
  if (typeof input === "string") {
    const parsedStepInput = extractStreamingToolStepInput(input);
    const prevObj = asRecord(previous?.input);
    if (Object.keys(parsedStepInput).length > 0 || prevObj) {
      input = { ...(prevObj ?? {}), ...parsedStepInput };
    }
  }
  if (typeof firstPath === "string" && firstPath !== "") {
    const obj = asRecord(input);
    if (obj) {
      const hasPathKey =
        obj.file_path !== undefined ||
        obj.notebook_path !== undefined ||
        obj.AbsolutePath !== undefined ||
        obj.TargetFile !== undefined ||
        obj.Path !== undefined ||
        obj.path !== undefined;
      input = hasPathKey ? obj : { ...obj, path: firstPath };
    } else if (input === undefined || input === null) {
      input = { path: firstPath };
    }
  }
  return { name, input: input ?? {} };
}

const safeTokens = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

export function applyAcpUsageUpdate(current: TokenUsage, update: UsageUpdate): TokenUsage | null {
  const used = preservePositiveContext(update.used, current.context);
  if (used === current.context) return null;
  return { ...current, context: used };
}

export function mergeAcpPromptUsage(
  current: TokenUsage,
  baseAtProcessStart: TokenUsage,
  usage: Usage | null | undefined,
  latestContextUsed: number | null,
  mode: "turn" | "cumulative" = "turn",
): TokenUsage | null {
  const measured = positiveContextTokens(latestContextUsed);
  if (!usage) return measured === null || measured === current.context ? null : { ...current, context: measured };
  const input = safeTokens(usage.inputTokens);
  const cacheRead = safeTokens(usage.cachedReadTokens);
  const cacheWrite = safeTokens(usage.cachedWriteTokens);
  const output = safeTokens(usage.outputTokens) + safeTokens(usage.thoughtTokens);
  const inferredContext = preservePositiveContext(measured ?? input + cacheRead + cacheWrite, current.context);

  if (mode === "cumulative") {
    return {
      input: Math.max(current.input, baseAtProcessStart.input + input),
      cacheRead: Math.max(current.cacheRead, baseAtProcessStart.cacheRead + cacheRead),
      cacheWrite: Math.max(current.cacheWrite, baseAtProcessStart.cacheWrite + cacheWrite),
      output: Math.max(current.output, baseAtProcessStart.output + output),
      context: inferredContext,
    };
  }
  return {
    input: current.input + input,
    cacheRead: current.cacheRead + cacheRead,
    cacheWrite: current.cacheWrite + cacheWrite,
    output: current.output + output,
    context: inferredContext,
  };
}

/**
 * Precondition: error is any value thrown by an ACP RPC call or transport layer.
 * Postcondition: returns a diagnostic string combining error.message with any non-empty string, data.message, data.details, or data.error on RequestError.data (or error-like objects) without duplicating substrings already in error.message.
 */
export function acpErrorDetail(error: unknown): string {
  const record = asRecord(error);
  const data = asRecord(record?.data);
  let detail = typeof record?.message === "string" ? record.message : "";
  for (const field of [record?.data, data?.message, data?.details, data?.error]) {
    if (typeof field !== "string") continue;
    const text = field.trim();
    if (text && !detail.includes(text)) detail = detail ? `${detail}: ${text}` : text;
  }
  return detail || (typeof record?.message === "string" ? record.message : String(error));
}

export function defaultIsAcpSessionNotFoundError(error: unknown): boolean {
  const code = asRecord(error)?.code;
  if (code === -32000 || code === -32800) return false;
  const detail = acpErrorDetail(error);
  const failureKind = vendorFailureOf(detail)?.kind;
  if (failureKind === "auth" || failureKind === "account_blocked") return false;
  if (code === -32002 || isSessionPoisonedMessage(detail)) return true;
  const msg = detail.toLowerCase();
  return (
    msg.includes("not found") ||
    msg.includes("no such session") ||
    msg.includes("unknown session") ||
    msg.includes("session does not exist")
  );
}

export function classifyAcpTurnError(
  vendor: AgentVendor,
  error: unknown,
  isSessionNotFound: (error: unknown) => boolean = defaultIsAcpSessionNotFoundError,
): { subtype: string; message: string } {
  const detail = acpErrorDetail(error);
  if (error instanceof RequestError) {
    if (error.code === -32800) return { subtype: "cancelled", message: detail };
    if (error.code === -32000) return { subtype: "auth_required", message: detail };
    if (error.code === -32002) return { subtype: "session_not_found", message: detail };
  }
  const fallbackSubtype = error instanceof RequestError ? `rpc_${error.code}` : "error_during_execution";
  const classified = classifyTurnErrorMessage(vendor, detail, fallbackSubtype);
  if (classified.subtype !== fallbackSubtype) return classified;
  if (isSessionNotFound(error)) return { subtype: "session_not_found", message: detail };
  return classified;
}

export async function identifyAcpStaleProcess(
  pid: number,
  row: AgentSessionRow,
  vendor: AgentVendor,
  executablePath: string,
  launchTokens: readonly string[],
  customMatcher?: (psArgs: string, row: AgentSessionRow, executablePath: string) => boolean,
): Promise<number | null> {
  if (row.vendor !== vendor) return null;
  const out = await runPs(["-p", String(pid), "-o", "pgid=,args="]);
  if (out === null) return null;
  const line = out
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  if (!line) return null;
  const match = /^(\d+)\s+(.+)$/.exec(line);
  if (!match) return null;
  const pgid = Number(match[1]);
  const psArgs = match[2]!;
  if (!Number.isFinite(pgid) || pgid <= 0) return null;

  if (customMatcher) {
    return customMatcher(psArgs, row, executablePath) ? pgid : null;
  }

  const cliCmd = vendorSpec(vendor).cli.command;
  const exeBase = basename(executablePath);
  const hasBinary =
    psArgs.includes(executablePath) ||
    (exeBase !== "" && psArgs.includes(exeBase)) ||
    (cliCmd !== "" && psArgs.includes(cliCmd));
  if (!hasBinary) return null;
  return launchTokens.every((tok) => psArgs.includes(tok)) ? pgid : null;
}
