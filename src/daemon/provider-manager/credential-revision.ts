import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LRUCache } from "lru-cache";
import {
  AGENT_VENDORS,
  CREDENTIAL_REVISION_CACHE_MAX,
  CREDENTIAL_REVISION_CACHE_TTL_MS,
  CREDENTIAL_REVISION_CLAUDE_JSON_MAX_BYTES,
  CREDENTIAL_REVISION_DIR_MAX_ENTRIES,
  CREDENTIAL_REVISION_LINUX_MAX_ITEMS,
  CREDENTIAL_REVISION_LINUX_TIMEOUT_MS,
  CREDENTIAL_REVISION_MACOS_SETTLE_MS,
  CREDENTIAL_REVISION_MACOS_TIMEOUT_MS,
  CREDENTIAL_REVISION_SQLITE_MAX_ROWS,
  CREDENTIAL_REVISION_WIN_TIMEOUT_MS,
  vendorSpec,
  type AgentVendor,
} from "../../shared/index.ts";
import { vendorConfigHome } from "../../shared/paths.ts";
import { runShortSubcommand } from "../../vendors/_common/setup/file-helpers.ts";
import { codexUsesKeyringStore } from "../../vendors/codex/catalog.ts";
import { VENDOR_PATHS } from "../../vendors/paths-registry.ts";
import type { VendorOsKeyringAnchor } from "../../vendors/types.ts";
import { findWinHelperBinary } from "../platform/win32/helper-bins.ts";
import type { VendorRuntimeResolver } from "./runtime-resolver.ts";

export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
}

interface ExecCommandOptions {
  readonly timeoutMs: number;
  readonly windowsHide?: boolean;
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly signal?: AbortSignal;
  readonly purpose?: string;
}

export type ExecCommandFn = (
  file: string,
  args: readonly string[],
  options: ExecCommandOptions,
) => Promise<CommandResult>;

export interface CredentialRevisionReaderOptions {
  readonly runtime: Pick<VendorRuntimeResolver, "platform" | "userHome" | "secrets" | "resolveVendorEnv" | "installed">;
  readonly now?: () => number;
  readonly cacheTtlMs?: number;
  readonly commandTimeoutMs?: number;
  readonly execCommand?: ExecCommandFn;
  readonly findWinHelper?: (env: Record<string, string | undefined>) => string | null;
}

export interface CredentialRevisionReader {
  read(vendor: AgentVendor, options?: { readonly force?: boolean; readonly signal?: AbortSignal }): Promise<string | null>;
  checkChanged(vendor: AgentVendor, options?: { readonly signal?: AbortSignal }): Promise<boolean>;
  invalidate(vendor?: AgentVendor, options?: { readonly resetBaseline?: boolean }): void;
  close(): Promise<void>;
}

interface ShortCacheEntry {
  readonly value: string | null;
  readonly expiresAt: number;
  readonly unsettled: boolean;
}

interface StatMemoEntry {
  readonly statSig: string;
  readonly digest: string;
}

interface MacKeychainCacheEntry {
  readonly dbSig: string;
  readonly value: string;
  readonly unsettled: boolean;
}

const CLAUDE_ACCOUNT_FIELDS = [
  "accountUuid",
  "emailAddress",
  "email",
  "organizationUuid",
  "organizationRole",
  "workspaceRole",
  "organizationName",
  "billingType",
  "displayName",
] as const;

const SECRET_COLUMN_RE = /token|secret|password|passwd|api_?key|private|cookie|bearer|cipher|encrypt|blob|credential/i;
const SAFE_META_COLUMN_RE =
  /^(?:id|.*_id|provider|account|email|user|username|name|url|org|type|kind|mode|status|active|is_active|selected|default|is_default|version|.*_at|time_.*|created|updated|expires|expiry|modified)$/i;
const MACOS_KEYCHAIN_REL = "Library/Keychains/login.keychain-db";
const MACOS_SECURITY_BIN = "/usr/bin/security";

function isWindowsPath(base: string): boolean {
  return /^[A-Za-z]:/.test(base) || base.startsWith("\\\\") || base.includes("\\");
}

function joinByStyle(base: string, ...parts: string[]): string {
  return isWindowsPath(base) ? win32.join(base, ...parts) : posix.join(base, ...parts);
}

function statSignature(filePath: string): string | null {
  try {
    const st = statSync(filePath, { bigint: true });
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}:${st.size}`;
  } catch {
    return null;
  }
}

const PROBE_ENV_KEYS = ["HOME", "USERPROFILE", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "PATH"] as const;

function probeProcessEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...process.env };
  for (const key of PROBE_ENV_KEYS) {
    const val = env[key];
    if (val !== undefined && val !== "") out[key] = val;
  }
  return out;
}

async function defaultExecCommand(
  file: string,
  args: readonly string[],
  options: ExecCommandOptions,
): Promise<CommandResult> {
  if (options.signal?.aborted) return { exitCode: null, stdout: "" };
  const cwd = options.cwd && existsSync(options.cwd) ? options.cwd : process.cwd();
  try {
    const res = await runShortSubcommand(file, args, {
      cwd,
      ...(options.env !== undefined ? { env: options.env } : {}),
      timeoutMs: options.timeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      purpose: options.purpose ?? "probe:cred-rev",
    });
    return { exitCode: res.code, stdout: res.stdout };
  } catch {
    return { exitCode: null, stdout: "" };
  }
}

function sha256Hex(parts: readonly string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 24);
}

function resolveAnchorFile(
  vendor: AgentVendor,
  rel: string,
  userHome: string,
  env: Record<string, string | undefined>,
): string {
  const home = vendorSpec(vendor).home;
  const claudeEnv = home.credentialAnchors?.claudeConfigDirEnv;
  if (claudeEnv) {
    const customDir = env[claudeEnv]?.trim();
    if (customDir) {
      if (rel.startsWith(".claude/")) return joinByStyle(customDir, rel.slice(".claude/".length));
      if (rel === ".claude.json") return joinByStyle(customDir, ".claude.json");
    }
  }
  const override = home.configHome;
  const base = vendorConfigHome(vendor, userHome, env);
  if (override && base && (rel === override.rel || rel.startsWith(`${override.rel}/`))) {
    const rest = rel === override.rel ? "" : rel.slice(override.rel.length + 1);
    return rest === "" ? base : joinByStyle(base, rest);
  }
  return joinByStyle(userHome, rel);
}

function computeCredentialEnvDigest(vendor: AgentVendor, env: Record<string, string | undefined>): string {
  const credEnv = VENDOR_PATHS[vendor].credentialEnv;
  const specHome = vendorSpec(vendor).home;
  const extraNames = [
    ...(specHome.configHome ? [specHome.configHome.env] : []),
    ...(specHome.credentialAnchors?.claudeConfigDirEnv ? [specHome.credentialAnchors.claudeConfigDirEnv] : []),
    ...(specHome.credentialAnchors?.envVars ?? []),
  ];
  const matched: string[] = [];
  for (const key of Object.keys(env).sort()) {
    const val = env[key];
    if (val === undefined || val === "") continue;
    const hit =
      extraNames.includes(key) ||
      credEnv?.names?.includes(key) === true ||
      credEnv?.prefixes?.some((p) => key.startsWith(p)) === true ||
      credEnv?.pattern?.test(key) === true;
    if (hit) matched.push(`${key}=${val}`);
  }
  return matched.length === 0 ? "0" : sha256Hex(matched);
}

function readDirectoryFilesFingerprint(dirPath: string, ext: string): string {
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return `${dirPath}:missing`;
  }
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith(ext))
    .map((e) => e.name)
    .sort()
    .slice(0, CREDENTIAL_REVISION_DIR_MAX_ENTRIES);
  if (files.length === 0) return `${dirPath}:empty`;
  return files
    .map((name) => {
      const full = joinByStyle(dirPath, name);
      return `${name}:${statSignature(full) ?? "missing"}`;
    })
    .join("|");
}

function readClaudeOauthAccountDigest(filePath: string, cache: LRUCache<string, StatMemoEntry>): string {
  const sig = statSignature(filePath);
  if (sig === null) {
    cache.delete(filePath);
    return "missing";
  }
  const cached = cache.get(filePath);
  if (cached !== undefined && cached.statSig === sig) return cached.digest;
  let digest = "none";
  try {
    const st = statSync(filePath);
    if (st.size <= CREDENTIAL_REVISION_CLAUDE_JSON_MAX_BYTES) {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const oauth = (parsed as Record<string, unknown>).oauthAccount;
        if (typeof oauth === "object" && oauth !== null && !Array.isArray(oauth)) {
          const rec = oauth as Record<string, unknown>;
          const parts: string[] = [];
          for (const field of CLAUDE_ACCOUNT_FIELDS) {
            const val = rec[field];
            if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
              parts.push(`${field}:${String(val)}`);
            }
          }
          digest = parts.length > 0 ? sha256Hex(parts) : "empty";
        }
      }
    } else {
      digest = "oversized";
    }
  } catch {
    digest = "unreadable";
  }
  cache.set(filePath, { statSig: sig, digest });
  return digest;
}

function readSqliteAccountMetaDigest(
  dbPath: string,
  tables: readonly string[],
  cache: LRUCache<string, StatMemoEntry>,
): string {
  const dbSig = statSignature(dbPath);
  if (dbSig === null) {
    cache.delete(dbPath);
    return "missing";
  }
  const walSig = statSignature(`${dbPath}-wal`) ?? "no-wal";
  const combinedSig = `${dbSig}|${walSig}`;
  const cached = cache.get(dbPath);
  if (cached !== undefined && cached.statSig === combinedSig) return cached.digest;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const parts: string[] = [];
    for (const table of tables) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) continue;
      let cols: Array<{ name: string; pk: number }>;
      try {
        cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; pk: number }>;
      } catch {
        parts.push(`${table}:err`);
        continue;
      }
      if (cols.length === 0) {
        parts.push(`${table}:absent`);
        continue;
      }
      const safeCols = cols
        .filter((c) => !SECRET_COLUMN_RE.test(c.name) && (c.pk > 0 || SAFE_META_COLUMN_RE.test(c.name)))
        .map((c) => c.name)
        .sort();
      try {
        if (safeCols.length === 0) {
          const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM "${table}"`).get() as { cnt?: unknown } | undefined;
          parts.push(`${table}:cnt=${String(countRow?.cnt ?? 0)}`);
        } else {
          const quoted = safeCols.map((c) => `"${c.replace(/"/g, '""')}"`).join(", ");
          const rows = db
            .prepare(`SELECT ${quoted} FROM "${table}" ORDER BY ${quoted} LIMIT ?`)
            .all(CREDENTIAL_REVISION_SQLITE_MAX_ROWS) as Array<Record<string, unknown>>;
          parts.push(`${table}:${JSON.stringify(rows)}`);
        }
      } catch {
        parts.push(`${table}:query-err`);
      }
    }
    const digest = sha256Hex(parts);
    cache.set(dbPath, { statSig: combinedSig, digest });
    return digest;
  } catch {
    return cached?.digest ?? "unreadable";
  } finally {
    try {
      db?.close();
    } catch {
    }
  }
}

export function parseMacosKeychainAttributes(stdout: string): {
  readonly acct: string | null;
  readonly cdat: string | null;
  readonly mdat: string | null;
  readonly mdatMs: number | null;
} {
  let acct: string | null = null;
  let cdat: string | null = null;
  let mdat: string | null = null;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const match = /^\s*"(acct|cdat|mdat)"<[^>]+>=(.+)$/u.exec(rawLine);
    if (!match) continue;
    const key = match[1];
    const value = match[2]!.trim();
    if (key === "acct") acct = value;
    else if (key === "cdat") cdat = value;
    else if (key === "mdat") mdat = value;
  }
  let mdatMs: number | null = null;
  if (mdat !== null) {
    const ts = /(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/u.exec(mdat);
    if (ts) {
      mdatMs = Date.UTC(
        Number(ts[1]),
        Number(ts[2]) - 1,
        Number(ts[3]),
        Number(ts[4]),
        Number(ts[5]),
        Number(ts[6]),
      );
    }
  }
  return { acct, cdat, mdat, mdatMs };
}

export function parseLinuxSearchItemsOutput(stdout: string): {
  readonly unlocked: string[];
  readonly lockedCount: number;
} {
  const arrays = [...stdout.matchAll(/\[([^\]]*)\]/gu)];
  const parsePaths = (raw: string | undefined): string[] =>
    raw === undefined ? [] : [...raw.matchAll(/'(\/org\/freedesktop\/secrets\/[^']+)'/gu)].map((m) => m[1]!);
  const unlocked = parsePaths(arrays[0]?.[1]).slice(0, CREDENTIAL_REVISION_LINUX_MAX_ITEMS);
  const locked = parsePaths(arrays[1]?.[1]);
  return { unlocked, lockedCount: locked.length };
}

function escapeGVariantString(value: string): string {
  return `'${value.replace(/\\/gu, "\\\\").replace(/'/gu, "\\'")}'`;
}

function resolveMacosServiceName(anchor: VendorOsKeyringAnchor, env: Record<string, string | undefined>): string | null {
  if (!anchor.macosService) return null;
  if (!anchor.macosServiceHashEnv) return anchor.macosService;
  const override = env[anchor.macosServiceHashEnv]?.trim();
  if (!override) return anchor.macosService;
  const suffix = createHash("sha256").update(override).digest("hex").slice(0, 8);
  return `${anchor.macosService}-${suffix}`;
}

function shouldProbeOsAnchor(
  anchor: VendorOsKeyringAnchor,
  platform: string,
  hasAnyFileCred: boolean,
  codexHome: string | null,
): boolean {
  if (anchor.mode === "codex_keyring_mode") {
    return !hasAnyFileCred && codexHome !== null && codexUsesKeyringStore(codexHome);
  }
  if (anchor.mode === "when_no_file_creds" && platform === "linux") {
    return !hasAnyFileCred;
  }
  return true;
}

async function readWindowsCredAnchor(
  anchor: VendorOsKeyringAnchor,
  userHome: string,
  env: Record<string, string | undefined>,
  execCommand: ExecCommandFn,
  findWinHelper: (e: Record<string, string | undefined>) => string | null,
  lastKnown: LRUCache<string, string>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  if (!anchor.winTarget) return "win:skip";
  if (signal.aborted) return "win:aborted";
  const helper = findWinHelper(env);
  if (helper === null) return "win:no-helper";
  const key = `win:${anchor.kind}:${anchor.winTarget}`;
  const flag = anchor.kind === "exact" ? "--exact" : "--suffix";
  const res = await execCommand(helper, ["cred-rev", flag, anchor.winTarget], {
    timeoutMs,
    windowsHide: true,
    cwd: userHome,
    env: probeProcessEnv(env),
    signal,
    purpose: "probe:cred-rev:win32",
  });
  if (signal.aborted) return "win:aborted";
  if (res.exitCode !== 0) return lastKnown.get(key) ?? "win:error";
  try {
    const parsed = JSON.parse(res.stdout) as { entries?: unknown };
    if (!Array.isArray(parsed.entries)) return lastKnown.get(key) ?? "win:error";
    const rows = parsed.entries
      .filter((e): e is { target: string; userName?: string | null; lastWritten: string } =>
        typeof e === "object" &&
        e !== null &&
        typeof (e as { target?: unknown }).target === "string" &&
        typeof (e as { lastWritten?: unknown }).lastWritten === "string",
      )
      .map((e) => `${e.target}\0${typeof e.userName === "string" ? e.userName : ""}\0${e.lastWritten}`)
      .sort();
    const digest = rows.length === 0 ? "win:empty" : sha256Hex(rows);
    lastKnown.set(key, digest);
    return digest;
  } catch {
    return lastKnown.get(key) ?? "win:error";
  }
}

async function readMacosCredAnchor(
  anchor: VendorOsKeyringAnchor,
  userHome: string,
  env: Record<string, string | undefined>,
  now: () => number,
  execCommand: ExecCommandFn,
  keychainCache: LRUCache<string, MacKeychainCacheEntry>,
  lastKnown: LRUCache<string, string>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ readonly value: string; readonly unsettled: boolean }> {
  const service = resolveMacosServiceName(anchor, env);
  if (service === null) return { value: "macos:skip", unsettled: false };
  if (signal.aborted) return { value: "macos:aborted", unsettled: false };
  const effectiveHome = env.HOME?.trim() || userHome;
  const keychainPath = joinByStyle(effectiveHome, MACOS_KEYCHAIN_REL);
  const dbSig = statSignature(keychainPath);
  if (dbSig === null) return { value: "macos:no-keychain", unsettled: false };

  const cacheKey = `${keychainPath}\0${service}\0${anchor.macosAccount ?? ""}`;
  const cached = keychainCache.get(cacheKey);
  if (cached !== undefined && cached.dbSig === dbSig && !cached.unsettled) {
    return { value: cached.value, unsettled: false };
  }

  // Never pass -w or -g: metadata-only lookup avoids triggering macOS Keychain authorization dialogs.
  const args = ["find-generic-password", "-s", service, ...(anchor.macosAccount ? ["-a", anchor.macosAccount] : [])];
  const res = await execCommand(MACOS_SECURITY_BIN, args, {
    timeoutMs,
    cwd: userHome,
    env: probeProcessEnv(env),
    signal,
    purpose: "probe:cred-rev:darwin",
  });
  if (signal.aborted) return { value: "macos:aborted", unsettled: false };
  if (res.exitCode === 44) {
    keychainCache.set(cacheKey, { dbSig, value: "macos:not_found", unsettled: false });
    lastKnown.set(cacheKey, "macos:not_found");
    return { value: "macos:not_found", unsettled: false };
  }
  if (res.exitCode !== 0) {
    return { value: lastKnown.get(cacheKey) ?? "macos:locked", unsettled: false };
  }
  const attrs = parseMacosKeychainAttributes(res.stdout);
  const unsettled = attrs.mdatMs !== null && now() < attrs.mdatMs + CREDENTIAL_REVISION_MACOS_SETTLE_MS;
  const value = sha256Hex([attrs.acct ?? "", attrs.cdat ?? "", attrs.mdat ?? ""]);
  keychainCache.set(cacheKey, { dbSig, value, unsettled });
  lastKnown.set(cacheKey, value);
  return { value, unsettled };
}

async function readLinuxCredAnchor(
  anchor: VendorOsKeyringAnchor,
  userHome: string,
  env: Record<string, string | undefined>,
  execCommand: ExecCommandFn,
  lastKnown: LRUCache<string, string>,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  if (!anchor.linuxService) return "linux:skip";
  if (signal.aborted) return "linux:aborted";
  if (!env.DBUS_SESSION_BUS_ADDRESS?.trim()) return "linux:no-dbus";
  const key = `linux:${anchor.linuxService}:${anchor.linuxUsername ?? ""}`;
  const execOpts: ExecCommandOptions = {
    timeoutMs,
    cwd: userHome,
    env: probeProcessEnv(env),
    signal,
    purpose: "probe:cred-rev:linux",
  };

  const lockedRes = await execCommand(
    "gdbus",
    [
      "call",
      "--session",
      "--dest",
      "org.freedesktop.secrets",
      "--object-path",
      "/org/freedesktop/secrets/aliases/default",
      "--method",
      "org.freedesktop.DBus.Properties.Get",
      "org.freedesktop.Secret.Collection",
      "Locked",
    ],
    execOpts,
  );
  if (signal.aborted) return "linux:aborted";
  if (lockedRes.exitCode !== 0 || /\btrue\b/iu.test(lockedRes.stdout)) {
    return lastKnown.get(key) ?? "linux:locked";
  }

  const dictEntries = [
    `'service': ${escapeGVariantString(anchor.linuxService)}`,
    ...(anchor.linuxUsername ? [`'username': ${escapeGVariantString(anchor.linuxUsername)}`] : []),
  ];
  const searchRes = await execCommand(
    "gdbus",
    [
      "call",
      "--session",
      "--dest",
      "org.freedesktop.secrets",
      "--object-path",
      "/org/freedesktop/secrets",
      "--method",
      "org.freedesktop.Secret.Service.SearchItems",
      `{${dictEntries.join(", ")}}`,
    ],
    execOpts,
  );
  if (signal.aborted) return "linux:aborted";
  if (searchRes.exitCode !== 0) return lastKnown.get(key) ?? "linux:error";

  const { unlocked, lockedCount } = parseLinuxSearchItemsOutput(searchRes.stdout);
  if (unlocked.length === 0) {
    if (lockedCount > 0) return lastKnown.get(key) ?? "linux:locked";
    lastKnown.set(key, "linux:empty");
    return "linux:empty";
  }

  const mods: string[] = [];
  for (const itemPath of unlocked) {
    if (signal.aborted) return "linux:aborted";
    // Only read the non-secret Modified timestamp property; never invoke GetSecret.
    const modRes = await execCommand(
      "gdbus",
      [
        "call",
        "--session",
        "--dest",
        "org.freedesktop.secrets",
        "--object-path",
        itemPath,
        "--method",
        "org.freedesktop.DBus.Properties.Get",
        "org.freedesktop.Secret.Item",
        "Modified",
      ],
      execOpts,
    );
    if (signal.aborted) return "linux:aborted";
    if (modRes.exitCode !== 0) return lastKnown.get(key) ?? "linux:error";
    const num = /\b(\d+)\b/u.exec(modRes.stdout)?.[1] ?? "0";
    mods.push(`${itemPath}:${num}`);
  }
  mods.sort();
  const digest = sha256Hex(mods);
  lastKnown.set(key, digest);
  return digest;
}

export function createCredentialRevisionReader(options: CredentialRevisionReaderOptions): CredentialRevisionReader {
  const { runtime } = options;
  const now = options.now ?? Date.now;
  const cacheTtlMs = options.cacheTtlMs ?? CREDENTIAL_REVISION_CACHE_TTL_MS;
  const execCommand = options.execCommand ?? defaultExecCommand;
  const findWinHelper = options.findWinHelper ?? ((env) => findWinHelperBinary("fusa-run.exe", { env }));

  const closeController = new AbortController();
  let closed = false;
  let closePromise: Promise<void> | null = null;
  const activeTasks = new Set<Promise<unknown>>();

  const shortCache = new LRUCache<AgentVendor, ShortCacheEntry>({ max: AGENT_VENDORS.length });
  const inflight = new Map<AgentVendor, Promise<ShortCacheEntry | null>>();
  const lastObserved = new Map<AgentVendor, string>();
  const claudeAccountCache = new LRUCache<string, StatMemoEntry>({ max: CREDENTIAL_REVISION_CACHE_MAX });
  const sqliteMetaCache = new LRUCache<string, StatMemoEntry>({ max: CREDENTIAL_REVISION_CACHE_MAX });
  const macKeychainCache = new LRUCache<string, MacKeychainCacheEntry>({ max: CREDENTIAL_REVISION_CACHE_MAX });
  const lastOsAnchorValue = new LRUCache<string, string>({ max: CREDENTIAL_REVISION_CACHE_MAX });

  const compute = async (vendor: AgentVendor, signal: AbortSignal): Promise<ShortCacheEntry | null> => {
    if (closed || signal.aborted) return null;
    const env = runtime.resolveVendorEnv(vendor);
    const anchors = vendorSpec(vendor).home.credentialAnchors;
    const parts: string[] = [
      `secrets:${runtime.secrets.fingerprint(vendor)}`,
      `env:${computeCredentialEnvDigest(vendor, env)}`,
    ];

    let hasAnyFileCred = false;
    for (const rel of anchors?.fileCreds ?? []) {
      const full = resolveAnchorFile(vendor, rel, runtime.userHome, env);
      const sig = statSignature(full);
      if (sig !== null) hasAnyFileCred = true;
      parts.push(`fc:${rel}:${sig ?? "missing"}`);
    }
    for (const rel of anchors?.files ?? []) {
      const full = resolveAnchorFile(vendor, rel, runtime.userHome, env);
      parts.push(`f:${rel}:${statSignature(full) ?? "missing"}`);
    }
    for (const dir of anchors?.dirs ?? []) {
      const full = resolveAnchorFile(vendor, dir.rel, runtime.userHome, env);
      parts.push(`d:${dir.rel}:${readDirectoryFilesFingerprint(full, dir.ext)}`);
    }
    if (anchors?.claudeAccountFile) {
      const full = resolveAnchorFile(vendor, anchors.claudeAccountFile, runtime.userHome, env);
      parts.push(`claudeAccount:${readClaudeOauthAccountDigest(full, claudeAccountCache)}`);
    }
    if (anchors?.sqliteAccountDb) {
      const full = resolveAnchorFile(vendor, anchors.sqliteAccountDb.rel, runtime.userHome, env);
      parts.push(`sqlite:${readSqliteAccountMetaDigest(full, anchors.sqliteAccountDb.tables, sqliteMetaCache)}`);
    }

    let unsettled = false;
    const configHome = vendorConfigHome(vendor, runtime.userHome, env);
    for (const osAnchor of anchors?.osKeyring ?? []) {
      if (closed || signal.aborted) return null;
      if (!shouldProbeOsAnchor(osAnchor, runtime.platform, hasAnyFileCred, configHome)) {
        parts.push(`os:${osAnchor.kind}:skipped`);
        continue;
      }
      if (runtime.platform === "win32") {
        parts.push(
          await readWindowsCredAnchor(
            osAnchor,
            runtime.userHome,
            env,
            execCommand,
            findWinHelper,
            lastOsAnchorValue,
            signal,
            options.commandTimeoutMs ?? CREDENTIAL_REVISION_WIN_TIMEOUT_MS,
          ),
        );
      } else if (runtime.platform === "darwin") {
        const res = await readMacosCredAnchor(
          osAnchor,
          runtime.userHome,
          env,
          now,
          execCommand,
          macKeychainCache,
          lastOsAnchorValue,
          signal,
          options.commandTimeoutMs ?? CREDENTIAL_REVISION_MACOS_TIMEOUT_MS,
        );
        if (res.unsettled) unsettled = true;
        parts.push(res.value);
      } else if (runtime.platform === "linux") {
        parts.push(
          await readLinuxCredAnchor(
            osAnchor,
            runtime.userHome,
            env,
            execCommand,
            lastOsAnchorValue,
            signal,
            options.commandTimeoutMs ?? CREDENTIAL_REVISION_LINUX_TIMEOUT_MS,
          ),
        );
      }
      if (closed || signal.aborted) return null;
    }

    if (closed || signal.aborted) return null;
    const value = sha256Hex(parts);
    const entry: ShortCacheEntry = {
      value,
      expiresAt: unsettled ? 0 : now() + cacheTtlMs,
      unsettled,
    };
    if (!unsettled && cacheTtlMs > 0) shortCache.set(vendor, entry);
    else shortCache.delete(vendor);
    return entry;
  };

  const read: CredentialRevisionReader["read"] = async (vendor, opts) => {
    if (closed || closeController.signal.aborted || opts?.signal?.aborted) return null;
    const useShared = !opts?.force && opts?.signal === undefined;
    if (useShared) {
      const cached = shortCache.get(vendor);
      if (cached !== undefined && !cached.unsettled && now() < cached.expiresAt) {
        return cached.value;
      }
      const pending = inflight.get(vendor);
      if (pending !== undefined) return (await pending)?.value ?? null;
    }
    const signal = opts?.signal ? AbortSignal.any([closeController.signal, opts.signal]) : closeController.signal;
    const task = compute(vendor, signal).finally(() => {
      activeTasks.delete(task);
      if (inflight.get(vendor) === task) inflight.delete(vendor);
    });
    activeTasks.add(task);
    if (opts?.signal === undefined) inflight.set(vendor, task);
    const result = await task;
    if (result === null || closed || signal.aborted) return null;
    if (result.value !== null && !lastObserved.has(vendor)) {
      lastObserved.set(vendor, result.value);
    }
    return result.value;
  };

  return {
    read,
    async checkChanged(vendor, opts) {
      if (closed || closeController.signal.aborted || opts?.signal?.aborted) return false;
      shortCache.delete(vendor);
      const current = await read(vendor, { force: true, ...(opts?.signal ? { signal: opts.signal } : {}) });
      if (current === null || closed || closeController.signal.aborted || opts?.signal?.aborted) return false;
      const prev = lastObserved.get(vendor);
      lastObserved.set(vendor, current);
      return prev !== undefined && prev !== current;
    },
    invalidate(vendor, options) {
      if (vendor === undefined) {
        shortCache.clear();
        claudeAccountCache.clear();
        sqliteMetaCache.clear();
        if (options?.resetBaseline) lastObserved.clear();
        return;
      }
      shortCache.delete(vendor);
      const anchors = vendorSpec(vendor).home.credentialAnchors;
      if (anchors?.claudeAccountFile) claudeAccountCache.clear();
      if (anchors?.sqliteAccountDb) sqliteMetaCache.clear();
      if (options?.resetBaseline) lastObserved.delete(vendor);
    },
    close() {
      if (closePromise !== null) return closePromise;
      closed = true;
      closeController.abort();
      closePromise = (async () => {
        while (activeTasks.size > 0) {
          await Promise.allSettled([...activeTasks]);
        }
      })();
      return closePromise;
    },
  };
}

export interface VendorCredentialsCoordinatorDeps {
  readonly revisions: CredentialRevisionReader;
  readonly installed: (vendor: AgentVendor) => boolean;
  readonly invalidateDriverAuth: (vendor: AgentVendor) => void;
  readonly clearVendorRateLimits: (vendor: AgentVendor) => void;
  readonly clearObservedQuota: (vendor: AgentVendor) => void;
  readonly refreshQuota: (vendor: AgentVendor) => void;
  readonly refreshModels: (vendor: AgentVendor) => void;
}

export interface VendorCredentialsCoordinator {
  onVendorCredentialsChanged(
    vendor: AgentVendor,
    options?: { readonly refreshQuota?: boolean; readonly refreshModels?: boolean; readonly preserveBaseline?: boolean },
  ): void;
  syncExternalChanges(vendor?: AgentVendor, options?: { readonly signal?: AbortSignal }): Promise<AgentVendor[]>;
  close(): Promise<void>;
}

export function createVendorCredentialsCoordinator(
  deps: VendorCredentialsCoordinatorDeps,
): VendorCredentialsCoordinator {
  const notifying = new Set<AgentVendor>();
  const closeController = new AbortController();
  const activeSyncs = new Set<Promise<unknown>>();
  let closed = false;
  let closePromise: Promise<void> | null = null;

  const onVendorCredentialsChanged: VendorCredentialsCoordinator["onVendorCredentialsChanged"] = (
    vendor,
    options = {},
  ) => {
    if (closed || closeController.signal.aborted || notifying.has(vendor)) return;
    notifying.add(vendor);
    try {
      deps.revisions.invalidate(vendor, { resetBaseline: !options.preserveBaseline });
      deps.invalidateDriverAuth(vendor);
      deps.clearVendorRateLimits(vendor);
      deps.clearObservedQuota(vendor);
      if (options.refreshQuota) deps.refreshQuota(vendor);
      if (options.refreshModels) deps.refreshModels(vendor);
    } finally {
      notifying.delete(vendor);
    }
  };

  return {
    onVendorCredentialsChanged,
    async syncExternalChanges(vendor, opts) {
      if (closed || closeController.signal.aborted || opts?.signal?.aborted) return [];
      const signal = opts?.signal ? AbortSignal.any([closeController.signal, opts.signal]) : closeController.signal;
      const task = (async (): Promise<AgentVendor[]> => {
        const targets = (vendor !== undefined ? [vendor] : AGENT_VENDORS).filter(
          (v) => deps.installed(v) && !notifying.has(v),
        );
        const changed: AgentVendor[] = [];
        await Promise.all(
          targets.map(async (v) => {
            if (closed || signal.aborted) return;
            if (await deps.revisions.checkChanged(v, { signal })) {
              if (closed || signal.aborted) return;
              changed.push(v);
              onVendorCredentialsChanged(v, { refreshQuota: false, refreshModels: true, preserveBaseline: true });
            }
          }),
        );
        return changed;
      })();
      activeSyncs.add(task);
      try {
        return await task;
      } finally {
        activeSyncs.delete(task);
      }
    },
    close() {
      if (closePromise !== null) return closePromise;
      closed = true;
      closeController.abort();
      closePromise = (async () => {
        await deps.revisions.close();
        while (activeSyncs.size > 0) {
          await Promise.allSettled([...activeSyncs]);
        }
      })();
      return closePromise;
    },
  };
}
