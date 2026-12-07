import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { LRUCache } from "lru-cache";
import type { SessionConfigOption } from "@agentclientprotocol/sdk/unstable";
import { classifyTurnErrorMessage } from "../../daemon/driver/base-driver.ts";
import type { Driver } from "../../shared/index.ts";
import {
  createAcpDriver,
  flattenConfigSelectOptions,
  type AcpDriverConfig,
  type AcpDriverOptions,
  type AcpPermissionDecisionContext,
  type AcpPromptOutcomeCheck,
} from "../_common/acp/index.ts";
import {
  KIMI_FALLBACK_CONFIG_MAX_BYTES,
  KIMI_FALLBACK_HOMES_CACHE_MAX,
  KIMI_INTERRUPT_GRACE_MS,
  KIMI_MAX_CREDENTIAL_ENTRIES,
  KIMI_MAX_SCANNED_WORKSPACES,
  KIMI_SHUTDOWN_GRACE_MS,
  KIMI_START_TIMEOUT_MS,
  KIMI_TURN_OUTCOME_POLLS,
  KIMI_TURN_OUTCOME_POLL_MS,
  KIMI_WIRE_TAIL_BYTES,
} from "./limits.ts";
import { resolveKimiHome } from "./paths.ts";
import { KIMI_HOME_ENV } from "./spec.ts";
import { mergeEnvCaseAware } from "../../shared/paths.ts";

const LAUNCH_ARGS = ["acp"] as const;

// yolo skips per-tool approval round trips; read-only Workers rely on the outer OS sandbox like other os_sandbox vendors.
const SESSION_MODE_ID = "yolo";
const FALLBACK_READONLY_MODE_ID = "default";

export const KIMI_WRITE_TOOL_NAMES: readonly string[] = [
  "Write",
  "Edit",
  "WriteFile",
  "StrReplaceFile",
  "MultiEdit",
  "NotebookEdit",
  "DeleteFile",
  "Agent",
  "EnterPlanMode",
];

const READONLY_RUNTIME_SUBDIRS = ["sessions", "logs", "locks", "credentials"] as const;
const READONLY_RUNTIME_FILES = ["session_index.jsonl"] as const;
// credentials/mcp (MCP OAuth tokens) is its own secret path, so it stays hidden inside the readable credentials directory.
const OWN_READABLE = ["credentials", "config.toml"] as const;

const NATIVE_SESSION_ID = /^[\w-]+$/u;

interface KimiTurnEnded {
  reason: string;
  error?: { code?: string; message?: string };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

// Kimi also loads <cwd>/.kimi-code/mcp.json and <git root>/.mcp.json (or <cwd>/.mcp.json outside git) in trusted workspaces.
export function kimiProjectMcpFiles(cwd: string): string[] {
  const files = [join(cwd, ".kimi-code", "mcp.json"), join(cwd, ".mcp.json")];
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) {
      files.push(join(dir, ".mcp.json"));
      break;
    }
    if (dirname(dir) === dir) break;
  }
  return [...new Set(files)];
}

function findKimiWire(sessionsDir: string, sessionId: string): string | null {
  let workspaces: string[];
  try {
    workspaces = readdirSync(sessionsDir).slice(0, KIMI_MAX_SCANNED_WORKSPACES);
  } catch {
    return null;
  }
  for (const workspace of workspaces) {
    const wire = join(sessionsDir, workspace, sessionId, "agents", "main", "wire.jsonl");
    if (existsSync(wire)) return wire;
  }
  return null;
}

// Decodes complete lines appended after startOffset and returns the last main-agent turn.ended.
export function readKimiTurnEnded(wirePath: string, startOffset: number): KimiTurnEnded | null {
  let fd: number | null = null;
  try {
    fd = openSync(wirePath, "r");
    const size = statSync(wirePath).size;
    const from = Math.max(startOffset, size - KIMI_WIRE_TAIL_BYTES);
    if (size <= from) return null;
    const buf = Buffer.alloc(size - from);
    const read = readSync(fd, buf, 0, buf.length, from);
    const text = buf.subarray(0, read).toString("utf8");
    const lines = text.slice(0, text.lastIndexOf("\n") + 1).split("\n");
    if (from > startOffset) lines.shift();
    let ended: KimiTurnEnded | null = null;
    for (const line of lines) {
      if (!line.includes('"turn.ended"')) continue;
      try {
        const record = asRecord(JSON.parse(line));
        if (record?.type !== "turn.ended" || record.agentId !== "main" || typeof record.reason !== "string") continue;
        const error = asRecord(record.error);
        ended = {
          reason: record.reason,
          ...(error ? { error: { ...(typeof error.code === "string" ? { code: error.code } : {}), ...(typeof error.message === "string" ? { message: error.message } : {}) } } : {}),
        };
      } catch {
      }
    }
    return ended;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function classifyKimiTurnEnded(ended: KimiTurnEnded): { subtype: string; message: string } | null {
  if (ended.reason !== "failed") return null;
  const code = ended.error?.code ?? "unknown";
  const message = `${ended.error?.message ?? "Kimi stopped this turn because of an error"} (${code})`;
  if (code === "provider.rate_limit" || /quota/iu.test(code)) return { subtype: "quota_exceeded", message };
  if (code === "provider.auth_error") return { subtype: "auth_required", message };
  return classifyTurnErrorMessage("kimi", message, "error_during_execution");
}

function findKimiWireInHomes(kimiHomes: readonly string[], sessionId: string): string | null {
  for (const home of kimiHomes) {
    const found = findKimiWire(join(home, "sessions"), sessionId);
    if (found !== null) return found;
  }
  return null;
}

function copyBoundedRegularFile(src: string, dest: string): void {
  try {
    const st = statSync(src);
    if (!st.isFile() || st.size > KIMI_FALLBACK_CONFIG_MAX_BYTES) return;
    writeFileSync(dest, readFileSync(src), { mode: 0o600 });
  } catch {
  }
}

// Under Windows fusa_fallback, hiddenPaths cannot mask user-level MCP configs outside dataDir, so stage a clean KIMI_CODE_HOME.
export function prepareKimiReadonlyFallbackHome(input: {
  sourceKimiHome: string;
  tmpDir: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = input.platform ?? process.platform;
  const privateTmp = realpathSync.native(input.tmpDir);
  if (!lstatSync(privateTmp).isDirectory()) {
    throw new Error(`Session tmpDir is not a directory: ${privateTmp}`);
  }
  const stagedDir = join(privateTmp, "kimi-ro-home");
  rmSync(stagedDir, { recursive: true, force: true });
  mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") chmodSync(stagedDir, 0o700);
  for (const sub of READONLY_RUNTIME_SUBDIRS) {
    mkdirSync(join(stagedDir, sub), { recursive: true, mode: 0o700 });
  }
  copyBoundedRegularFile(join(input.sourceKimiHome, "config.toml"), join(stagedDir, "config.toml"));
  const srcCreds = join(input.sourceKimiHome, "credentials");
  try {
    const entries = readdirSync(srcCreds, { withFileTypes: true }).slice(0, KIMI_MAX_CREDENTIAL_ENTRIES);
    for (const entry of entries) {
      if (entry.name.toLowerCase() === "mcp") continue;
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      copyBoundedRegularFile(join(srcCreds, entry.name), join(stagedDir, "credentials", entry.name));
    }
  } catch {
  }
  return stagedDir;
}

// Kimi Code (2.5 to 2.7.1) resolves a failed non-auth turn with end_turn; wire.jsonl records the real outcome.
export function createKimiPromptOutcomeWatch(
  kimiHome: string | (() => string | readonly string[]),
): NonNullable<AcpDriverConfig["watchPromptOutcome"]> {
  const resolveHomes = (): readonly string[] => {
    const raw = typeof kimiHome === "function" ? kimiHome() : kimiHome;
    return typeof raw === "string" ? [raw] : raw;
  };
  return ({ sessionId }): AcpPromptOutcomeCheck | null => {
    if (!NATIVE_SESSION_ID.test(sessionId)) return null;
    const homes = resolveHomes();
    const before = findKimiWireInHomes(homes, sessionId);
    let startOffset = 0;
    try {
      if (before !== null) startOffset = statSync(before).size;
    } catch {
    }
    return async () => {
      const wire = before ?? findKimiWireInHomes(resolveHomes(), sessionId);
      if (wire === null) return null;
      for (let poll = 0; poll < KIMI_TURN_OUTCOME_POLLS; poll++) {
        const ended = readKimiTurnEnded(wire, startOffset);
        if (ended !== null) return classifyKimiTurnEnded(ended);
        await sleep(KIMI_TURN_OUTCOME_POLL_MS);
      }
      return null;
    };
  };
}

// Kimi answers AskUserQuestion through session/request_permission when elicitation is not advertised.
export function decideKimiPermission(context: AcpPermissionDecisionContext): { outcome: "cancelled" } | null {
  return context.request.toolCall.title === "AskUserQuestion" ? { outcome: "cancelled" } : null;
}

// Model values come from the session; a bare ID matches the provider-prefixed alias, and unlisted IDs are skipped.
export function resolveKimiModelValue(requested: string, option: SessionConfigOption | null): string | null {
  const trimmed = requested.trim().toLowerCase();
  if (trimmed === "" || option?.type !== "select") return null;
  const values = flattenConfigSelectOptions(option).map((c) => c.value);
  return values.find((v) => v.toLowerCase() === trimmed) ?? values.find((v) => v.toLowerCase().endsWith(`/${trimmed}`)) ?? null;
}

function realKimiHome(homeDir: string, env: Readonly<Record<string, string | undefined>>): string {
  const kimiHome = resolveKimiHome(homeDir, env);
  try {
    return realpathSync(kimiHome);
  } catch {
    return kimiHome;
  }
}

export function createKimiDriver(options: AcpDriverOptions): Driver {
  const resolveEnv = (): NodeJS.ProcessEnv =>
    mergeEnvCaseAware(process.env, typeof options.env === "function" ? options.env() : options.env);
  const platform = options.platform ?? process.platform;
  const stagedFallbackHomes = new LRUCache<string, true>({ max: KIMI_FALLBACK_HOMES_CACHE_MAX });
  const config: AcpDriverConfig = {
    vendor: "kimi",
    launchArgs: LAUNCH_ARGS,
    launchEnv: (ctx): Record<string, string> => {
      if (ctx.files.readonly !== undefined && ctx.readonlyMode === "fusa_fallback" && ctx.files.tmpDir) {
        const staged = prepareKimiReadonlyFallbackHome({
          sourceKimiHome: resolveKimiHome(undefined, resolveEnv()),
          tmpDir: ctx.files.tmpDir,
          platform,
        });
        stagedFallbackHomes.set(staged, true);
        return { [KIMI_HOME_ENV]: staged };
      }
      return {};
    },
    // authenticate only re-checks the stored token; a missing login fails session/new with AUTH_REQUIRED.
    authenticate: { enabled: false },
    continuation: { mode: "auto", swallowReplayOnLoad: true, fallbackToNewOnFailure: true },
    session: {
      defaultModeId: (ctx) =>
        ctx.files.readonly !== undefined && ctx.readonlyMode === "fusa_fallback"
          ? FALLBACK_READONLY_MODE_ID
          : SESSION_MODE_ID,
    },
    configOptions: {
      modelOptionIds: ["model"],
      effortOptionIds: ["thinking"],
      resolveModelValue: resolveKimiModelValue,
    },
    permissions: {
      writeToolNames: KIMI_WRITE_TOOL_NAMES,
      decide: decideKimiPermission,
    },
    readonlySandbox: {
      writableDirs: (homeDir) => {
        const dirs = READONLY_RUNTIME_SUBDIRS.map((sub) => join(realKimiHome(homeDir, resolveEnv()), sub));
        for (const dir of dirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dirs;
      },
      writableFileGlobs: (homeDir) => READONLY_RUNTIME_FILES.map((file) => join(realKimiHome(homeDir, resolveEnv()), file)),
      readableFiles: (homeDir) => OWN_READABLE.map((file) => join(realKimiHome(homeDir, resolveEnv()), file)),
      hiddenPaths: (_homeDir, cwd) => kimiProjectMcpFiles(cwd),
    },
    timeouts: {
      startTimeoutMs: KIMI_START_TIMEOUT_MS,
      shutdownGraceMs: KIMI_SHUTDOWN_GRACE_MS,
      interruptGraceMs: KIMI_INTERRUPT_GRACE_MS,
    },
    watchPromptOutcome: createKimiPromptOutcomeWatch(() => [
      ...[...stagedFallbackHomes.keys()].reverse(),
      resolveKimiHome(undefined, resolveEnv()),
    ]),
  };
  return createAcpDriver(config, options);
}
