import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import {
  isPathInsideOrEqual,
  isUncNetworkPath,
  normalizePathForComparison,
  openRegularFileNoFollowSync,
  renameSyncWithWindowsRetry,
  unlinkDirectoryLinkSync,
  writeFileAtomicSyncWithRetry,
} from "../../daemon/platform/index.ts";
import {
  MAX_VENDOR_SYNC_CONFIG_BYTES,
  READONLY_SECRET_GLOBS,
  READONLY_SECRET_HOME_PATHS,
  secretGlobRegex,
  type LaunchFiles,
} from "../../shared/index.ts";
import { envValueCaseInsensitive } from "../../shared/paths.ts";
import { AGY_GEMINI_DIR_MAX_ENTRIES } from "./limits.ts";
import { agyHomePaths } from "./paths.ts";
import { AGY_OAUTH_CREDENTIAL_RELS } from "./spec.ts";

export const AGY_GEMINI_WORKSPACE_DIR = "agy-gemini";

const NEVER_COPY_DIRS = new Set(["antigravity-cli", "antigravity", "sandbox"]);
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface AgyMcpFilter {
  readonly active: boolean;
  readonly deniedServers: readonly string[];
  readonly mountedServers: readonly string[] | undefined;
}

export interface PrepareAgyGeminiDirOptions {
  homeDir: string;
  launchDir: string;
  files: LaunchFiles;
  dataDir?: string;
  stateDir?: string;
  protectedRoots?: readonly string[];
  platform?: NodeJS.Platform;
  // @internal Test hook for asserting link types and failure handling across platforms.
  symlinkImpl?: (target: string, path: string, type: "dir" | "file" | "junction") => void;
}

export interface PreparedAgyGeminiDir {
  readonly geminiDir: string;
  readonly warning: string | null;
}

interface BoundaryContext {
  readonly hardBoundaries: readonly string[];
  readonly strictSecretPaths: readonly string[];
  readonly entrySecretPaths: readonly string[];
  readonly secretGlobRegexes: readonly RegExp[];
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripTrailingSlashes(targetPath: string): string {
  if (targetPath === "") return "";
  if (/^[A-Za-z]:[\\/]*$/.test(targetPath)) {
    const sep = targetPath.includes("\\") ? "\\" : "/";
    return `${targetPath.slice(0, 2)}${sep}`;
  }
  if (/^\/+$/.test(targetPath)) return "/";
  return targetPath.replace(/[\\/]+$/, "");
}

function realpathWithMissingTail(target: string): string {
  const tail: string[] = [];
  let cur = stripTrailingSlashes(resolve(target));
  for (let depth = 0; depth < 32; depth++) {
    try {
      const resolved = realpathSync.native(cur);
      return tail.length === 0 ? resolved : join(resolved, ...tail.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return target;
      tail.push(basename(cur));
      cur = parent;
    }
  }
  return target;
}

function canonicalEntryPath(p: string): string {
  const clean = stripTrailingSlashes(resolve(p));
  try {
    return join(realpathSync.native(dirname(clean)), basename(clean));
  } catch {
    return clean;
  }
}

function assertDirectDirectory(dir: string, message: string): string {
  const clean = stripTrailingSlashes(resolve(dir));
  const st = lstatSync(clean);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(message);
  const real = realpathSync.native(clean);
  const expected = join(realpathSync.native(dirname(clean)), basename(clean));
  if (normalizePathForComparison(real) !== normalizePathForComparison(expected)) throw new Error(message);
  return real;
}

function ensureDirectDirectory(dir: string, message: string): string {
  const clean = stripTrailingSlashes(resolve(dir));
  const existing = lstatSync(clean, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error(message);
  } else {
    mkdirSync(clean, { mode: 0o700 });
  }
  return assertDirectDirectory(clean, message);
}

function removeEntrySafeSync(targetPath: string): void {
  const clean = stripTrailingSlashes(targetPath);
  if (clean === "" || clean === "/") return;
  const st = lstatSync(clean, { throwIfNoEntry: false });
  if (st === undefined) return;
  if (st.isSymbolicLink()) {
    unlinkDirectoryLinkSync(clean);
    return;
  }
  if (!st.isDirectory()) {
    try {
      unlinkSync(clean);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return;
  }
  for (const name of readdirSync(clean)) {
    removeEntrySafeSync(join(clean, name));
  }
  try {
    rmdirSync(clean);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

export function removeAgyGeminiDir(geminiDir: string): void {
  removeEntrySafeSync(geminiDir);
}

export function existingAgyGeminiDir(promptFile: string): string | null {
  if (promptFile.trim() === "") return null;
  const geminiDir = join(dirname(promptFile), AGY_GEMINI_WORKSPACE_DIR);
  const configDir = join(geminiDir, "config");
  try {
    const realGemini = assertDirectDirectory(geminiDir, "Invalid agy-gemini directory");
    const realConfig = assertDirectDirectory(configDir, "Invalid agy-gemini config directory");
    const st = lstatSync(join(realConfig, "mcp_config.json"));
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return realGemini;
  } catch {
    return null;
  }
}

export function resolveAgyMcpFilter(files: LaunchFiles): AgyMcpFilter {
  const denied = new Set<string>();
  for (const raw of files.capabilities?.deny.mcp ?? []) {
    const name = raw.trim();
    if (name !== "") denied.add(name);
  }
  for (const raw of files.readonly?.connectors.deny ?? []) {
    const rule = raw.trim();
    if (rule === "*" || rule === "*/*") {
      denied.add("*");
    } else if (rule.endsWith("/*")) {
      const server = rule.slice(0, -2).trim();
      if (server !== "" && !server.includes("/")) denied.add(server);
    }
  }
  const deniedServers = [...denied].sort(cmpStr);
  const mountedServers =
    files.readonly?.connectors.mountedServers === undefined
      ? undefined
      : [...new Set(files.readonly.connectors.mountedServers.map((s) => s.trim()).filter(Boolean))].sort(cmpStr);
  return {
    active: deniedServers.length > 0 || mountedServers !== undefined,
    deniedServers,
    mountedServers,
  };
}

function buildBoundaryContext(
  realHome: string,
  realLaunchDir: string,
  realGeminiDir: string,
  options: PrepareAgyGeminiDirOptions,
  platform: NodeJS.Platform,
): BoundaryContext {
  const rawHard: string[] = [realLaunchDir, realGeminiDir];
  const push = (p: string | undefined) => {
    if (p !== undefined && p.trim() !== "") rawHard.push(p.trim());
  };
  push(options.dataDir);
  push(options.stateDir);
  for (const r of options.protectedRoots ?? []) push(r);

  const ro = options.files.readonly;
  if (ro !== undefined) {
    push(ro.dataDirScope?.dataDir);
    push(ro.stateDir);
    for (const r of ro.protectedRoots ?? []) push(r);
    push(ro.isolatedReadDir?.root);
  }
  const ws = options.files.writeScope;
  if (ws !== undefined) {
    push(ws.dataDir);
    push(join(ws.dataDir, "state"));
    push(ws.readScope?.dataDir);
    for (const r of ws.protectedRoots ?? []) push(r);
    for (const r of ws.deniedRoots ?? []) push(r);
    push(ws.isolatedReadDir?.root);
  }
  const envHubHome =
    platform === "win32"
      ? envValueCaseInsensitive(options.files.env, "AGENT_HUB_HOME")
      : options.files.env.AGENT_HUB_HOME;
  if (envHubHome !== undefined && envHubHome.trim() !== "") {
    push(envHubHome);
    push(join(envHubHome.trim(), "state"));
  }

  // Derive <dataDir>/state and <dataDir> from <dataDir>/state/launch/<sessionId> for PM and normal Workers.
  const parentLaunch = dirname(realLaunchDir);
  const parentState = dirname(parentLaunch);
  if (basename(parentLaunch).toLowerCase() === "launch" && basename(parentState).toLowerCase() === "state") {
    push(parentState);
    const derivedDataDir = dirname(parentState);
    if (derivedDataDir !== parentState && !isPathInsideOrEqual(derivedDataDir, realHome)) {
      push(derivedDataDir);
    }
  }
  const defaultDataDir = join(realHome, ".agent-hub");
  push(defaultDataDir);
  push(join(defaultDataDir, "state"));

  const dedupe = (paths: readonly string[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of paths) {
      const resolved = realpathWithMissingTail(p);
      const key = normalizePathForComparison(resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(resolved);
    }
    return out;
  };

  const hardBoundaries = dedupe(rawHard);
  const oauthAllowedKeys = new Set(
    AGY_OAUTH_CREDENTIAL_RELS.map((rel) => normalizePathForComparison(canonicalEntryPath(join(realHome, rel)))),
  );
  const rawSecrets = ro !== undefined ? ro.secretPaths : READONLY_SECRET_HOME_PATHS.map((rel) => join(realHome, rel));
  const strictSecretPaths = dedupe(rawSecrets);
  const entrySecretPaths =
    ro === undefined
      ? []
      : dedupe(
          ro.secretPaths.filter((p) => !oauthAllowedKeys.has(normalizePathForComparison(canonicalEntryPath(p)))),
        );
  const globs = ro?.secretGlobs ?? READONLY_SECRET_GLOBS;
  const secretGlobRegexes = globs.map((g) => new RegExp(secretGlobRegex(g), "i"));

  return { hardBoundaries, strictSecretPaths, entrySecretPaths, secretGlobRegexes };
}

function matchesSecretGlob(targetPath: string, regexes: readonly RegExp[]): boolean {
  const normalized = targetPath.replace(/\\/g, "/");
  return regexes.some((re) => re.test(normalized));
}

function overlapsHardBoundary(target: string, boundaries: BoundaryContext): boolean {
  return boundaries.hardBoundaries.some((b) => isPathInsideOrEqual(b, target) || isPathInsideOrEqual(target, b));
}

function insideHardBoundary(target: string, boundaries: BoundaryContext): boolean {
  return boundaries.hardBoundaries.some((b) => isPathInsideOrEqual(b, target));
}

function insideSecretPaths(target: string, secretPaths: readonly string[]): boolean {
  return secretPaths.some((s) => isPathInsideOrEqual(s, target));
}

function readBoundedFileStrictSync(
  targetPath: string,
  maxBytes: number,
  platform: NodeJS.Platform,
): { ok: true; bytes: Buffer } | { ok: false; reason: string } {
  let fd: number;
  try {
    fd = openRegularFileNoFollowSync(targetPath, { nonBlock: true, platform });
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { ok: false, reason: "not a regular file" };
    if (st.nlink !== 1n) return { ok: false, reason: "hardlink rejected" };
    if (st.size > BigInt(maxBytes)) return { ok: false, reason: `exceeds ${maxBytes} bytes` };
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, reason: `exceeds ${maxBytes} bytes` };
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return { ok: true, bytes: Buffer.concat(chunks, total) };
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  } finally {
    closeSync(fd);
  }
}

function writeBufferAtomicSync(targetPath: string, bytes: Buffer, mode: number, platform: NodeJS.Platform): void {
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing !== undefined && (existing.isSymbolicLink() || existing.isDirectory())) {
    removeEntrySafeSync(targetPath);
  }
  const tmpPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const fd = openSync(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, mode);
  try {
    try {
      let offset = 0;
      while (offset < bytes.byteLength) {
        offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
      }
    } finally {
      closeSync(fd);
    }
    if (platform !== "win32") chmodSync(tmpPath, mode);
    renameSyncWithWindowsRetry(tmpPath, targetPath, { platform });
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
    }
    throw err;
  }
}

function ensureLinkSync(
  realTarget: string,
  destPath: string,
  type: "dir" | "file" | "junction",
  symlinkImpl: (target: string, path: string, type: "dir" | "file" | "junction") => void,
): void {
  const existing = lstatSync(destPath, { throwIfNoEntry: false });
  if (existing !== undefined) {
    if (existing.isSymbolicLink()) {
      try {
        const cur = readlinkSync(destPath).replace(/^\\\?\?\\/, "");
        if (normalizePathForComparison(stripTrailingSlashes(cur)) === normalizePathForComparison(stripTrailingSlashes(realTarget))) {
          return;
        }
      } catch {
      }
      unlinkDirectoryLinkSync(destPath);
    } else {
      removeEntrySafeSync(destPath);
    }
  }
  symlinkImpl(realTarget, destPath, type);
}

function filterMcpConfig(
  srcMcpConfig: string,
  filter: AgyMcpFilter,
  boundaries: BoundaryContext,
  platform: NodeJS.Platform,
): { mcpServers: Record<string, unknown>; warning: string | null } {
  try {
    lstatSync(srcMcpConfig);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { mcpServers: {}, warning: null };
    return { mcpServers: {}, warning: `读取全局 mcp_config.json 状态失败（${code ?? "unknown"}），已按空 MCP 列表降级。` };
  }

  let realTarget: string;
  try {
    realTarget = realpathSync.native(srcMcpConfig);
  } catch {
    return { mcpServers: {}, warning: "全局 mcp_config.json 是悬空或循环符号链接，已按空 MCP 列表降级。" };
  }

  if (
    insideHardBoundary(realTarget, boundaries) ||
    insideSecretPaths(realTarget, boundaries.strictSecretPaths) ||
    matchesSecretGlob(realTarget, boundaries.secretGlobRegexes) ||
    matchesSecretGlob(srcMcpConfig, boundaries.secretGlobRegexes)
  ) {
    return { mcpServers: {}, warning: "全局 mcp_config.json 指向受保护或敏感路径，已拒绝读取并按空 MCP 列表降级。" };
  }

  const readRes = readBoundedFileStrictSync(realTarget, MAX_VENDOR_SYNC_CONFIG_BYTES, platform);
  if (!readRes.ok) {
    return { mcpServers: {}, warning: `全局 mcp_config.json 未通过安全读取校验（${readRes.reason}），已按空 MCP 列表降级。` };
  }

  const raw = readRes.bytes.toString("utf8");
  if (raw.trim() === "") return { mcpServers: {}, warning: null };

  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(raw, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    return {
      mcpServers: {},
      warning: `全局 mcp_config.json 解析失败（${printParseErrorCode(errors[0]!.error)}），已按空 MCP 列表降级。`,
    };
  }
  if (!isPlainObject(parsed)) {
    return { mcpServers: {}, warning: "全局 mcp_config.json 顶层不是 JSON 对象，已按空 MCP 列表降级。" };
  }
  if (parsed.mcpServers === undefined || parsed.mcpServers === null) {
    return { mcpServers: {}, warning: null };
  }
  if (!isPlainObject(parsed.mcpServers)) {
    return { mcpServers: {}, warning: "全局 mcp_config.json 的 mcpServers 字段不是对象，已按空 MCP 列表降级。" };
  }

  const deniedSet = new Set(filter.deniedServers);
  if (deniedSet.has("*")) return { mcpServers: {}, warning: null };
  const mountedSet = filter.mountedServers === undefined ? null : new Set(filter.mountedServers);
  const filtered: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [name, value] of Object.entries(parsed.mcpServers)) {
    if (FORBIDDEN_JSON_KEYS.has(name)) continue;
    if (deniedSet.has(name)) continue;
    if (mountedSet !== null && !mountedSet.has(name)) continue;
    filtered[name] = value;
  }
  return { mcpServers: filtered, warning: null };
}

function ensureSafeCliDirAndLink(
  realHome: string,
  realGeminiDir: string,
  boundaries: BoundaryContext,
  platform: NodeJS.Platform,
  symlinkImpl: (target: string, path: string, type: "dir" | "file" | "junction") => void,
): void {
  const srcGeminiDir = join(realHome, ".gemini");
  const geminiLst = lstatSync(srcGeminiDir, { throwIfNoEntry: false });
  if (geminiLst !== undefined) {
    let realSrcGemini: string;
    try {
      realSrcGemini = realpathSync.native(srcGeminiDir);
    } catch {
      throw new Error(`Invalid or dangling .gemini directory: ${srcGeminiDir}`);
    }
    if (!statSync(realSrcGemini).isDirectory()) {
      throw new Error(`.gemini path is not a directory: ${realSrcGemini}`);
    }
    if (overlapsHardBoundary(realSrcGemini, boundaries)) {
      throw new Error(`.gemini directory overlaps a protected boundary: ${realSrcGemini}`);
    }
  }

  const { cliDir } = agyHomePaths(realHome);
  const existingCli = lstatSync(cliDir, { throwIfNoEntry: false });
  if (existingCli === undefined) {
    const resolvedTail = realpathWithMissingTail(cliDir);
    if (overlapsHardBoundary(resolvedTail, boundaries) || insideSecretPaths(resolvedTail, boundaries.entrySecretPaths)) {
      throw new Error(`Refusing to create antigravity-cli inside protected boundary: ${resolvedTail}`);
    }
    mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  }

  let realCliDir: string;
  try {
    realCliDir = realpathSync.native(cliDir);
  } catch {
    throw new Error(`Invalid or dangling antigravity-cli directory: ${cliDir}`);
  }
  if (!statSync(realCliDir).isDirectory()) {
    throw new Error(`antigravity-cli path is not a directory: ${realCliDir}`);
  }
  if (overlapsHardBoundary(realCliDir, boundaries) || insideSecretPaths(realCliDir, boundaries.entrySecretPaths)) {
    throw new Error(`antigravity-cli directory points into a protected boundary: ${realCliDir}`);
  }

  const dest = join(realGeminiDir, "antigravity-cli");
  if (platform === "win32") {
    if (isUncNetworkPath(realCliDir)) {
      throw new Error(`Cannot create Windows junction for antigravity-cli on UNC path: ${realCliDir}`);
    }
    // Never copy antigravity-cli: copying splits conversation DB writes from the user's real history.
    try {
      ensureLinkSync(realCliDir, dest, "junction", symlinkImpl);
    } catch (err) {
      throw new Error(`Failed to create Windows junction for antigravity-cli: ${(err as Error).message}`);
    }
    return;
  }
  ensureLinkSync(realCliDir, dest, "dir", symlinkImpl);
}

function mirrorEntries(
  srcDir: string,
  destDir: string,
  skipNames: ReadonlySet<string>,
  wanted: Set<string>,
  boundaries: BoundaryContext,
  platform: NodeJS.Platform,
  symlinkImpl: (target: string, path: string, type: "dir" | "file" | "junction") => void,
  warnings: string[],
): void {
  const srcLst = lstatSync(srcDir, { throwIfNoEntry: false });
  if (srcLst === undefined) return;
  let realSrcDir: string;
  try {
    realSrcDir = realpathSync.native(srcDir);
    if (!statSync(realSrcDir).isDirectory()) return;
  } catch {
    return;
  }
  if (overlapsHardBoundary(realSrcDir, boundaries)) return;

  let names: string[];
  try {
    names = readdirSync(realSrcDir).filter((n) => !skipNames.has(n)).sort(cmpStr);
  } catch {
    return;
  }
  if (names.length > AGY_GEMINI_DIR_MAX_ENTRIES) {
    warnings.push(`${srcDir} 条目数超过上限 ${AGY_GEMINI_DIR_MAX_ENTRIES}，仅映射前 ${AGY_GEMINI_DIR_MAX_ENTRIES} 项。`);
    names = names.slice(0, AGY_GEMINI_DIR_MAX_ENTRIES);
  }

  for (const name of names) {
    const srcPath = join(realSrcDir, name);
    const destPath = join(destDir, name);
    const lst = lstatSync(srcPath, { throwIfNoEntry: false });
    if (lst === undefined) continue;

    if (platform === "win32") {
      if (lst.isSymbolicLink() || lst.isDirectory()) {
        let realTarget: string;
        try {
          realTarget = realpathSync.native(srcPath);
          if (!statSync(realTarget).isDirectory()) continue;
        } catch {
          continue;
        }
        if (
          overlapsHardBoundary(realTarget, boundaries) ||
          insideSecretPaths(realTarget, boundaries.entrySecretPaths) ||
          matchesSecretGlob(realTarget, boundaries.secretGlobRegexes) ||
          matchesSecretGlob(srcPath, boundaries.secretGlobRegexes)
        ) {
          continue;
        }
        if (isUncNetworkPath(realTarget)) {
          warnings.push(`跳过 UNC 路径目录 ${name}（Windows junction 不支持网络共享）。`);
          continue;
        }
        try {
          ensureLinkSync(realTarget, destPath, "junction", symlinkImpl);
          wanted.add(name);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "EXDEV" || code === "EINVAL" || code === "ENOTSUP" || !NEVER_COPY_DIRS.has(name)) {
            warnings.push(`无法为 ${name} 创建 Windows junction（${code ?? (err as Error).message}），已跳过。`);
          } else {
            throw err;
          }
        }
        continue;
      }

      if (!lst.isFile()) continue;
      if (matchesSecretGlob(srcPath, boundaries.secretGlobRegexes)) continue;
      let realTarget: string;
      try {
        realTarget = realpathSync.native(srcPath);
      } catch {
        continue;
      }
      if (
        insideHardBoundary(realTarget, boundaries) ||
        insideSecretPaths(realTarget, boundaries.entrySecretPaths) ||
        matchesSecretGlob(realTarget, boundaries.secretGlobRegexes)
      ) {
        continue;
      }
      const readRes = readBoundedFileStrictSync(srcPath, MAX_VENDOR_SYNC_CONFIG_BYTES, "win32");
      if (!readRes.ok) continue;
      writeBufferAtomicSync(destPath, readRes.bytes, 0o600, "win32");
      wanted.add(name);
      continue;
    }

    let realTarget: string;
    let st;
    try {
      realTarget = realpathSync.native(srcPath);
      st = statSync(realTarget, { bigint: true });
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (
        overlapsHardBoundary(realTarget, boundaries) ||
        insideSecretPaths(realTarget, boundaries.entrySecretPaths) ||
        matchesSecretGlob(realTarget, boundaries.secretGlobRegexes) ||
        matchesSecretGlob(srcPath, boundaries.secretGlobRegexes)
      ) {
        continue;
      }
      ensureLinkSync(realTarget, destPath, "dir", symlinkImpl);
      wanted.add(name);
    } else if (st.isFile()) {
      if (st.nlink !== 1n) continue;
      if (
        insideHardBoundary(realTarget, boundaries) ||
        insideSecretPaths(realTarget, boundaries.entrySecretPaths) ||
        matchesSecretGlob(realTarget, boundaries.secretGlobRegexes) ||
        matchesSecretGlob(srcPath, boundaries.secretGlobRegexes)
      ) {
        continue;
      }
      ensureLinkSync(realTarget, destPath, "file", symlinkImpl);
      wanted.add(name);
    }
  }
}

function pruneStaleEntries(dir: string, wanted: ReadonlySet<string>): void {
  for (const name of readdirSync(dir)) {
    if (!wanted.has(name)) removeEntrySafeSync(join(dir, name));
  }
}

export function prepareAgyGeminiDir(options: PrepareAgyGeminiDirOptions): PreparedAgyGeminiDir | null {
  const platform = options.platform ?? process.platform;
  const symlinkImpl = options.symlinkImpl ?? symlinkSync;
  const filter = resolveAgyMcpFilter(options.files);
  const rawGeminiDir = join(options.launchDir, AGY_GEMINI_WORKSPACE_DIR);

  if (!filter.active) {
    removeAgyGeminiDir(rawGeminiDir);
    return null;
  }

  const realHome = realpathWithMissingTail(options.homeDir);
  const realLaunchDir = assertDirectDirectory(options.launchDir, "Unexpected symlink in session launch directory");
  const realGeminiDir = ensureDirectDirectory(
    join(realLaunchDir, AGY_GEMINI_WORKSPACE_DIR),
    "Unexpected symlink in agy-gemini isolation directory",
  );
  const realConfigDir = ensureDirectDirectory(
    join(realGeminiDir, "config"),
    "Unexpected symlink in agy-gemini config directory",
  );

  const boundaries = buildBoundaryContext(realHome, realLaunchDir, realGeminiDir, options, platform);
  const warnings: string[] = [];

  ensureSafeCliDirAndLink(realHome, realGeminiDir, boundaries, platform, symlinkImpl);

  const wantedTop = new Set<string>(["config", "antigravity-cli"]);
  const wantedConfig = new Set<string>(["mcp_config.json"]);

  const srcGeminiDir = join(realHome, ".gemini");
  const srcConfigDir = join(srcGeminiDir, "config");
  mirrorEntries(
    srcGeminiDir,
    realGeminiDir,
    new Set(["config", "antigravity-cli"]),
    wantedTop,
    boundaries,
    platform,
    symlinkImpl,
    warnings,
  );
  mirrorEntries(
    srcConfigDir,
    realConfigDir,
    new Set(["mcp_config.json"]),
    wantedConfig,
    boundaries,
    platform,
    symlinkImpl,
    warnings,
  );

  const { mcpConfigFile } = agyHomePaths(realHome);
  const filtered = filterMcpConfig(mcpConfigFile, filter, boundaries, platform);
  if (filtered.warning !== null) warnings.push(filtered.warning);

  const destMcpConfig = join(realConfigDir, "mcp_config.json");
  const existingMcp = lstatSync(destMcpConfig, { throwIfNoEntry: false });
  if (existingMcp !== undefined && (existingMcp.isSymbolicLink() || existingMcp.isDirectory())) {
    removeEntrySafeSync(destMcpConfig);
  }
  writeFileAtomicSyncWithRetry(destMcpConfig, `${JSON.stringify({ mcpServers: filtered.mcpServers }, null, 2)}\n`, {
    mode: 0o600,
    platform,
  });

  pruneStaleEntries(realGeminiDir, wantedTop);
  pruneStaleEntries(realConfigDir, wantedConfig);

  return {
    geminiDir: realGeminiDir,
    warning: warnings.length > 0 ? warnings.join(" ") : null,
  };
}
