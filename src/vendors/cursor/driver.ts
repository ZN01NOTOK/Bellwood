import { CURSOR_UPDATE_TODOS_METHOD, cursorChecklistFromUpdateTodos, cursorToolNameOf } from "./checklist.ts";
// No --model: ACP sessions ignore it and it rewrites the user's ~/.cursor/cli-config.json.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import type { Driver, DriverOptions } from "../../shared/index.ts";
import {
  acpErrorDetail,
  classifyAcpTurnError,
  createAcpDriver,
  defaultExtractAcpToolUse,
  defaultIsAcpSessionNotFoundError,
  flattenConfigSelectOptions,
  type AcpDriverConfig,
  type AcpDriverOptions,
  type AcpExtensionRequestContext,
  type AcpTrackedToolCall,
} from "../_common/acp/index.ts";
import type { VendorComposerBase } from "../../daemon/vendors/types.ts";
import { CURSOR_AUTO_MODEL, cursorModelFamily } from "./catalog.ts";
import { cursorComposerBase, ensureCursorCompactCommand } from "./composer.ts";
import cursorSpec from "./spec.ts";
import {
  CURSOR_INTERRUPT_GRACE_MS,
  CURSOR_SHUTDOWN_GRACE_MS,
  CURSOR_START_TIMEOUT_MS,
} from "./limits.ts";

const LAUNCH_ARGS = ["--trust", "--approve-mcps", "acp"] as const;
const FALLBACK_READONLY_LAUNCH_ARGS = ["--trust", "acp"] as const;
const CURSOR_READONLY_RUNTIME_SUBDIRS = ["acp-sessions", "chats", "projects", "ai-tracking", "logs"] as const;
const CURSOR_STANDALONE_QUOTA_MAX_CHARS = 240;
const CURSOR_UPGRADE_PLAN_RE = /\bupgrade your plan to continue\b/i;
const CURSOR_STANDALONE_QUOTA_RE =
  /^(?:⚠️?\s*)?(?:(?:you(?:'|’)ve\s+(?:hit|reached)\s+(?:your|the)\s+[^\n]{0,120}\blimit\b[^\n]*)|(?:[^\n]*\bupgrade your plan to continue\b[^\n]*))$/iu;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

// set_config_option accepts only exact options[].value strings, so tier variants map to the family preset.
export function resolveCursorModelValue(requestedModel: string, option: SessionConfigOption | null): string | null {
  const trimmed = requestedModel.trim();
  if (trimmed === "" || option?.type !== "select") return null;
  const choices = flattenConfigSelectOptions(option);
  const lower = trimmed.toLowerCase();
  const byValue = choices.find((c) => c.value === trimmed) ?? choices.find((c) => c.value.toLowerCase() === lower);
  if (byValue) return byValue.value;
  if (lower === CURSOR_AUTO_MODEL || lower === "default") {
    return choices.find((c) => c.value === "default[]")?.value ?? null;
  }
  const family = cursorModelFamily(trimmed);
  return choices.find((c) => cursorModelFamily(c.name) === family)?.value ?? null;
}

export function fallbackCursorModelValue(option: SessionConfigOption | null): string | null {
  return flattenConfigSelectOptions(option).find((choice) => choice.value === "default[]")?.value ?? null;
}

export { acpErrorDetail as extractCursorErrorDetail, defaultIsAcpSessionNotFoundError as isCursorSessionNotFoundError };

export function classifyCursorStandaloneReply(
  standaloneReply: string,
): { subtype: "quota_exceeded"; message: string } | null {
  const trimmed = standaloneReply.trim();
  if (trimmed === "" || trimmed.length > CURSOR_STANDALONE_QUOTA_MAX_CHARS || trimmed.includes("\n")) return null;
  if (!CURSOR_STANDALONE_QUOTA_RE.test(trimmed)) return null;
  return { subtype: "quota_exceeded", message: standaloneReply };
}

export function classifyCursorTurnError(error: unknown): { subtype: string; message: string } {
  const base = classifyAcpTurnError("cursor", error);
  if (base.subtype === "error_during_execution" || base.subtype.startsWith("rpc_")) {
    if (CURSOR_UPGRADE_PLAN_RE.test(base.message)) return { subtype: "quota_exceeded", message: base.message };
  }
  return base;
}

// Decline cursor/ask_question and cursor/create_plan so the unattended child never blocks.
function handleCursorBlockingRequest(ctx: AcpExtensionRequestContext): unknown {
  if (ctx.method === "cursor/ask_question") {
    return { outcome: { outcome: "cancelled" } };
  }
  if (ctx.method === "cursor/create_plan") {
    if (ctx.signal.aborted) {
      return { outcome: { outcome: "cancelled" } };
    }
    return {
      outcome: {
        outcome: "rejected",
        reason: "Interactive plan approval is disabled in unattended Bellwood sessions.",
      },
    };
  }
  if (ctx.method.startsWith("cursor/")) {
    return { outcome: { outcome: "cancelled" } };
  }
  return undefined;
}

// ACP tool_call may carry only a human title such as 'Terminal: pnpm test'; fall back to kind.
export const extractCursorToolUse: NonNullable<AcpDriverConfig["extractToolUse"]> = (
  toolCall,
  previous?: AcpTrackedToolCall,
) => {
  const base = defaultExtractAcpToolUse(toolCall, previous);
  const actions = cursorSpec.tools?.actions ?? {};
  const toolName = cursorToolNameOf(toolCall.rawInput);
  if (toolName !== null && actions[toolName] === "todo") return { ...base, name: toolName };
  if (Object.hasOwn(actions, base.name) || base.name.startsWith("mcp__")) {
    return base;
  }
  const meta = asRecord(toolCall._meta);
  const hasExplicitName =
    (typeof toolCall.name === "string" && toolCall.name.trim() !== "") ||
    (typeof meta?.toolName === "string" && meta.toolName.trim() !== "") ||
    (typeof meta?.name === "string" && meta.name.trim() !== "");
  if (hasExplicitName) return base;

  const kind = typeof toolCall.kind === "string" ? toolCall.kind : (previous?.kind ?? null);
  if (kind && Object.hasOwn(actions, kind)) {
    return { name: kind, input: base.input };
  }
  return base;
};

export interface CursorDriverOptions extends DriverOptions {
  composer?: VendorComposerBase;
  readonlySpawn?: AcpDriverOptions["readonlySpawn"];
  platform?: AcpDriverOptions["platform"];
}

function pathBase(token: string): string {
  const unquoted = token.replace(/^["']|["']$/gu, "");
  return unquoted.split(/[\\/]/u).at(-1) ?? unquoted;
}

// A user's own cursor-agent acp lacks --trust paired with --approve-mcps or --sandbox disabled, so a reused PID is never killed.
export function isFusaCursorAcpCommand(psArgs: string, executablePath: string): boolean {
  const tokens = psArgs.trim().split(/\s+/u);
  const exeBase = pathBase(executablePath);
  const hasBinary = tokens.some((raw) => {
    const t = raw.replace(/^["']|["']$/gu, "");
    const base = pathBase(t);
    return t === executablePath || base === exeBase || base === cursorSpec.cli.command;
  });
  const hasApproveMcps = tokens.includes("--approve-mcps");
  const hasDisabledSandbox = tokens.some((t, i) => t === "--sandbox" && tokens[i + 1] === "disabled");
  return hasBinary && tokens.at(-1) === "acp" && tokens.includes("--trust") && (hasApproveMcps || hasDisabledSandbox);
}

const cursorAcpConfig: AcpDriverConfig = {
  vendor: "cursor",
  launchArgs: (ctx) =>
    ctx.files.readonly !== undefined && ctx.readonlyMode === "fusa_fallback"
      ? FALLBACK_READONLY_LAUNCH_ARGS
      : LAUNCH_ARGS,
  // Logged-in sessions can skip the 6-8s authenticate call.
  authenticate: {
    enabled: false,
  },
  continuation: {
    mode: "load",
    swallowReplayOnLoad: true,
    fallbackToNewOnFailure: true,
  },
  configOptions: {
    // New ACP sessions start from the model last set in the global acp-config.json, so always set one.
    normalizeModelAndEffort: ({ model }) => ({ model: model?.trim() || CURSOR_AUTO_MODEL, effort: null }),
    resolveModelValue: resolveCursorModelValue,
    fallbackModelValue: fallbackCursorModelValue,
  },
  extensions: {
    onBlockingRequest: handleCursorBlockingRequest,
  },
  checklist: {
    fromExtension: (method, params) => method === CURSOR_UPDATE_TODOS_METHOD ? cursorChecklistFromUpdateTodos(params) : null,
  },
  extractToolUse: extractCursorToolUse,
  readonlySandbox: {
    // cursor-agent exits if it cannot write projects/, and the sandbox only allows existing dirs.
    writableDirs: (homeDir) => {
      const dirs = CURSOR_READONLY_RUNTIME_SUBDIRS.map((sub) => join(homeDir, ".cursor", sub));
      for (const dir of dirs) mkdirSync(dir, { recursive: true });
      return dirs;
    },
    writableFileGlobs: (homeDir) => [join(homeDir, ".cursor", "statsig-cache.json")],
    readableFiles: (homeDir) => (cursorSpec.home.readonlySecrets ?? []).map((rel) => join(homeDir, rel)),
  },
  timeouts: {
    startTimeoutMs: CURSOR_START_TIMEOUT_MS,
    shutdownGraceMs: CURSOR_SHUTDOWN_GRACE_MS,
    interruptGraceMs: CURSOR_INTERRUPT_GRACE_MS,
  },
  errors: {
    classifyStandaloneReply: classifyCursorStandaloneReply,
    classifyTurnError: classifyCursorTurnError,
  },
  staleProcess: {
    matchesCommand: (psArgs, _row, executablePath) => isFusaCursorAcpCommand(psArgs, executablePath),
  },
};

export function createCursorDriver({ composer, ...rest }: CursorDriverOptions): Driver {
  const acpDriver = createAcpDriver(cursorAcpConfig, { ...rest, composer: composer ?? cursorComposerBase });

  const origOnEvent = acpDriver.onEvent.bind(acpDriver);
  const origQueryCommands = acpDriver.queryCommands.bind(acpDriver);

  acpDriver.onEvent = (listener) =>
    origOnEvent((sessionId, event) => {
      if (event.type === "commands.changed") {
        listener(sessionId, { ...event, commands: ensureCursorCompactCommand(event.commands) });
        return;
      }
      listener(sessionId, event);
    });

  acpDriver.queryCommands = async (sessionId) => {
    const cmds = await origQueryCommands(sessionId);
    return cmds === null ? null : ensureCursorCompactCommand(cmds);
  };

  return acpDriver;
}
