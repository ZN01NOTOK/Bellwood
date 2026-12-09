import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { LRUCache } from "lru-cache";
import type { RequestPermissionRequest, SessionConfigOption, ToolKind } from "@agentclientprotocol/sdk/unstable";
import { classifyTurnErrorMessage } from "../../daemon/driver/base-driver.ts";
import { normalizePathForComparison } from "../../daemon/platform/index.ts";
import type { Driver, ReadonlyPolicy } from "../../shared/index.ts";
import {
  createAcpDriver,
  flattenConfigSelectOptions,
  type AcpDriverConfig,
  type AcpDriverOptions,
  type AcpPermissionDecisionContext,
  type AcpPromptOutcomeCheck,
} from "../_common/acp/index.ts";
import {
  canonicalEntryPath,
  isBlockedStageTarget,
  isSafeWritableSessionDir,
  linkDirectoryWithoutCopySync,
  matchesSecretGlob,
  pathLibFor,
  readBoundedRegularFileSync,
  realpathOrSelf,
  realpathWithMissingTail,
  trimSlash,
  type SessionDirBoundaryContext,
} from "../_common/readonly-stage.ts";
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
import { KIMI_HOME_ENV, KIMI_HOME_REL } from "./spec.ts";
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
  "AgentSwarm",
  "EnterPlanMode",
  "ExitPlanMode",
  "CreateGoal",
  "UpdateGoal",
  "SetGoalBudget",
  "CronCreate",
  "CronDelete",
];

// Kimi 2.7.2 omits toolCall.kind on session/request_permission; only this strict allowlist resolves a read-only kind.
const KIMI_SAFE_TOOL_KINDS: ReadonlyMap<string, ToolKind> = new Map<string, ToolKind>([
  ["bash", "execute"],
  ["shell", "execute"],
  ["powershell", "execute"],
  ["read", "read"],
  ["readfile", "read"],
  ["readmediafile", "read"],
  ["glob", "search"],
  ["grep", "search"],
  ["websearch", "fetch"],
  ["fetchurl", "fetch"],
]);

const READONLY_RUNTIME_SUBDIRS = ["sessions", "logs", "locks", "credentials"] as const;
const READONLY_RUNTIME_FILES = ["session_index.jsonl"] as const;
// credentials/mcp (MCP OAuth tokens) is its own secret path, so it stays hidden inside the readable credentials directory.
// yolo auto-approves every tool, so read-only Workers must not load the user's MCP server lists or MCP OAuth tokens.
const KIMI_USER_MCP_FILES = ["mcp.json", join("plugins", "installed.json"), join("credentials", "mcp")] as const;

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

function copySafeKimiRegularFile(input: {
  srcPath: string;
  destPath: string;
  policy: ReadonlyPolicy;
  excludedSelfKeys: ReadonlySet<string>;
  platform: NodeJS.Platform;
}): void {
  const { srcPath, destPath, policy, excludedSelfKeys, platform } = input;
  const lst = lstatSync(srcPath, { throwIfNoEntry: false });
  if (lst === undefined || lst.isSymbolicLink() || !lst.isFile()) return;
  if (matchesSecretGlob(srcPath, policy.secretGlobs)) return;
  let realTarget: string;
  try {
    realTarget = realpathSync.native(srcPath);
  } catch {
    return;
  }
  if (isBlockedStageTarget(realTarget, policy, excludedSelfKeys)) return;
  const content = readBoundedRegularFileSync(srcPath, KIMI_FALLBACK_CONFIG_MAX_BYTES, { platform });
  if (content === null) return;
  writeFileSync(destPath, content, { mode: 0o600 });
}

function resolveSafeKimiSessionsDir(
  sourceKimiHome: string,
  defaultKimiHome: string,
  stagePolicy: ReadonlyPolicy,
  blockedWriteDirs: readonly string[],
  platform: NodeJS.Platform,
): string | null {
  const pathLib = pathLibFor(sourceKimiHome, platform);
  const candidate = pathLib.join(sourceKimiHome, "sessions");
  const existing = lstatSync(candidate, { throwIfNoEntry: false });
  if (existing !== undefined && (existing.isSymbolicLink() || !existing.isDirectory())) return null;
  const resolveReal = (p: string) => realpathWithMissingTail(p, pathLib);
  const boundaryCtx: SessionDirBoundaryContext = {
    policy: stagePolicy,
    configDirs: [sourceKimiHome, defaultKimiHome],
    blockedWriteDirs,
    extraSecretPaths: [
      pathLib.join(sourceKimiHome, "config.toml"),
      pathLib.join(sourceKimiHome, "credentials"),
      pathLib.join(sourceKimiHome, "credentials", "mcp"),
      pathLib.join(sourceKimiHome, "mcp.json"),
      pathLib.join(sourceKimiHome, "plugins"),
    ],
    real: resolveReal,
    platform,
  };
  if (!isSafeWritableSessionDir(candidate, boundaryCtx)) return null;
  const realCandidate = trimSlash(resolveReal(candidate));
  if (!isSafeWritableSessionDir(realCandidate, boundaryCtx)) return null;
  if (existing !== undefined) return realCandidate;
  try {
    mkdirSync(realCandidate, { recursive: true, mode: 0o700 });
    const created = lstatSync(realCandidate, { throwIfNoEntry: false });
    if (created === undefined || created.isSymbolicLink() || !created.isDirectory()) return null;
    const createdReal = trimSlash(realpathOrSelf(realCandidate));
    return isSafeWritableSessionDir(createdReal, boundaryCtx) ? createdReal : null;
  } catch {
    return null;
  }
}

// Under Windows fusa_fallback, hiddenPaths cannot mask user-level MCP configs outside dataDir, so stage a clean KIMI_CODE_HOME.
export function prepareKimiReadonlyFallbackHome(input: {
  sourceKimiHome: string;
  tmpDir: string;
  policy: ReadonlyPolicy;
  homeDir?: string;
  blockedWriteDirs?: readonly string[];
  platform?: NodeJS.Platform;
}): string {
  const platform = input.platform ?? process.platform;
  const privateTmp = realpathSync.native(input.tmpDir);
  if (!lstatSync(privateTmp).isDirectory()) {
    throw new Error(`Session tmpDir is not a directory: ${privateTmp}`);
  }
  // Fresh O_CREAT|O_EXCL directory per launch prevents planted-symlink overwrites and preserves prior sessions across respawns.
  const stagedDir = mkdtempSync(join(privateTmp, "kimi-ro-home-"));
  if (platform !== "win32") chmodSync(stagedDir, 0o700);
  for (const sub of READONLY_RUNTIME_SUBDIRS) {
    if (sub === "sessions") continue;
    mkdirSync(join(stagedDir, sub), { recursive: true, mode: 0o700 });
  }
  const createLocalSessions = () => mkdirSync(join(stagedDir, "sessions"), { recursive: true, mode: 0o700 });

  let realSourceHome: string;
  try {
    realSourceHome = realpathSync.native(input.sourceKimiHome);
    if (!statSync(realSourceHome).isDirectory()) {
      createLocalSessions();
      return stagedDir;
    }
  } catch {
    createLocalSessions();
    return stagedDir;
  }

  const defaultKimiHome = join(realpathOrSelf(input.homeDir ?? homedir()), KIMI_HOME_REL);
  const stagePolicy: ReadonlyPolicy = {
    ...input.policy,
    secretPaths: [
      ...new Set([
        ...input.policy.secretPaths,
        join(realSourceHome, "credentials", "mcp"),
        join(realSourceHome, "mcp.json"),
        join(realSourceHome, "plugins"),
        join(realSourceHome, "plugins", "installed.json"),
      ]),
    ],
  };

  if (isBlockedStageTarget(realSourceHome, stagePolicy, new Set())) {
    createLocalSessions();
    return stagedDir;
  }

  const safeSessions = resolveSafeKimiSessionsDir(
    realSourceHome,
    defaultKimiHome,
    stagePolicy,
    input.blockedWriteDirs ?? [],
    platform,
  );
  if (safeSessions === null || !linkDirectoryWithoutCopySync(safeSessions, join(stagedDir, "sessions"), platform)) {
    createLocalSessions();
  }

  const configPath = join(realSourceHome, "config.toml");
  const configExclusions = new Set([
    normalizePathForComparison(canonicalEntryPath(configPath, platform)),
    normalizePathForComparison(canonicalEntryPath(join(defaultKimiHome, "config.toml"), platform)),
  ]);
  copySafeKimiRegularFile({
    srcPath: configPath,
    destPath: join(stagedDir, "config.toml"),
    policy: stagePolicy,
    excludedSelfKeys: configExclusions,
    platform,
  });

  const srcCreds = join(realSourceHome, "credentials");
  const credsLstat = lstatSync(srcCreds, { throwIfNoEntry: false });
  if (credsLstat !== undefined && !credsLstat.isSymbolicLink() && credsLstat.isDirectory()) {
    const credDirExclusions = new Set([
      normalizePathForComparison(canonicalEntryPath(srcCreds, platform)),
      normalizePathForComparison(canonicalEntryPath(join(defaultKimiHome, "credentials"), platform)),
    ]);
    const realSrcCreds = realpathOrSelf(srcCreds);
    if (!isBlockedStageTarget(realSrcCreds, stagePolicy, credDirExclusions)) {
      try {
        const entries = readdirSync(srcCreds, { withFileTypes: true }).slice(0, KIMI_MAX_CREDENTIAL_ENTRIES);
        for (const entry of entries) {
          if (entry.name.toLowerCase() === "mcp") continue;
          if (!entry.isFile()) continue;
          copySafeKimiRegularFile({
            srcPath: join(srcCreds, entry.name),
            destPath: join(stagedDir, "credentials", entry.name),
            policy: stagePolicy,
            excludedSelfKeys: credDirExclusions,
            platform,
          });
        }
      } catch {
      }
    }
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

export function resolveKimiToolKind(request: RequestPermissionRequest): ToolKind | undefined {
  const raw =
    typeof request.toolCall.name === "string" && request.toolCall.name.trim() !== ""
      ? request.toolCall.name
      : request.toolCall.title;
  if (typeof raw !== "string") return undefined;
  return KIMI_SAFE_TOOL_KINDS.get(raw.trim().toLowerCase());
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
          policy: ctx.files.readonly,
          blockedWriteDirs: [ctx.row.cwd, ...ctx.row.addDirs],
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
      resolveToolKind: resolveKimiToolKind,
      decide: decideKimiPermission,
    },
    readonlySandbox: {
      writableDirs: (homeDir) => {
        const dirs = READONLY_RUNTIME_SUBDIRS.map((sub) => join(realKimiHome(homeDir, resolveEnv()), sub));
        for (const dir of dirs) mkdirSync(dir, { recursive: true, mode: 0o700 });
        return dirs;
      },
      writableFileGlobs: (homeDir) => READONLY_RUNTIME_FILES.map((file) => join(realKimiHome(homeDir, resolveEnv()), file)),
      hiddenPaths: (homeDir, cwd) => [
        ...KIMI_USER_MCP_FILES.map((file) => join(realKimiHome(homeDir, resolveEnv()), file)),
        ...kimiProjectMcpFiles(cwd),
      ],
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
