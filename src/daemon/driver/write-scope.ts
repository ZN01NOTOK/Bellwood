// Maps the generic write scope to each OS sandbox. A process already inside the OS sandbox cannot start the vendor's own sandbox, so each vendor disables it.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import { dirname, join } from "node:path";
import { WORKER_NEEDS_OS_SANDBOX_MESSAGE } from "../../shared/errors.ts";
export { WORKER_NEEDS_OS_SANDBOX_MESSAGE } from "../../shared/errors.ts";
import {
  AGENT_VENDORS,
  DriverError,
  dataDirReadScope,
  formatWin32MxcUnavailableMessage,
  prependMissingArgs,
  protectedRootsOf,
  sanitizeWin32MxcDetail,
  secretGlobRegex,
  vendorSpec,
  type AgentVendor,
  type DataDirReadScope,
  type IsolatedReadDir,
  type WriteScope,
} from "../../shared/index.ts";
export { secretGlobRegex } from "../../shared/index.ts";
import { dataDirDenyList, isolatedReadDirDenyList } from "./data-dir-deny.ts";
export { dataDirDenyList, isolatedReadDirDenyList, toolLayerReadScope } from "./data-dir-deny.ts";
import {
  inferStateDirFromReadonlyInput,
  resetWin32DeniedRootCacheForTest,
  win32WorkerSandboxArgs,
} from "./win32-sandbox.ts";
export {
  FUSA_RUN_EXE,
  applyWin32DeniedRootAcl,
  prepareOsSandboxForLaunch,
  win32WorkerSandboxArgs,
  type OsSandboxLaunchPrep,
} from "./win32-sandbox.ts";
import {
  isPathInsideOrEqual,
  normalizePathForComparison,
  probeWin32MxcSupport,
  resetWin32MxcCacheForTest,
  runWin32SandboxProbe,
  wrapReadonlyWithWin32Mxc,
  type Win32MxcSupportStatus,
} from "../platform/index.ts";

export interface SpawnCommand {
  command: string;
  args: string[];
}

export type ReadonlyEnforcementMode = "native" | "mxc" | "fusa_fallback";

export interface ScopedSpawn extends SpawnCommand {
  osSandboxed: boolean;
  readonlyMode?: ReadonlyEnforcementMode;
}

export interface OsSandboxWrapOptions {
  available?: boolean;
  uid?: number;
  exists?: (path: string) => boolean;
  realpath?: (path: string) => string;
  isDirectory?: (path: string) => boolean;
  expandGlobs?: (globs: readonly string[]) => string[];
  mountInfo?: string;
  env?: NodeJS.ProcessEnv;
  ownSandboxOffArgs?: readonly string[];
  stateDir?: string;
  workerId?: string;
  winHelperPath?: string;
  disableWin32Mxc?: boolean;
  allowWin32FusaFallback?: boolean;
}

export interface WriteScopeEnforcer {
  spawnCommand(base: SpawnCommand, scope: WriteScope | null, platform?: NodeJS.Platform, options?: OsSandboxWrapOptions): ScopedSpawn;
  ownSandboxOffArgs: readonly string[];
}

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
export const BWRAP = "bwrap";
const BWRAP_PROBE_TIMEOUT_MS = 3_000;

export interface Win32MxcReadonlyProvider {
  available(): boolean;
  status?(): Win32MxcSupportStatus;
  wrapReadonly(base: SpawnCommand, input: ReadonlySandboxInput, options?: OsSandboxWrapOptions): SpawnCommand;
}

let registeredMxcProvider: Win32MxcReadonlyProvider | null = null;

const defaultWin32MxcProvider: Win32MxcReadonlyProvider = {
  available: () => probeWin32MxcSupport().available,
  status: () => probeWin32MxcSupport(),
  wrapReadonly: (base, input, options) => {
    const real = options?.realpath ?? realpathOrSelf;
    const expand = options?.expandGlobs ?? ((globs: readonly string[]) => expandWritableFileGlobs(globs, real));
    return wrapReadonlyWithWin32Mxc(
      base,
      {
        tmpDir: input.tmpDir,
        stateDir: inferStateDirFromReadonlyInput(input, options),
        protectedRoots: [...(input.protectedRoots ?? []), ...(input.isolatedReadDir ? [input.isolatedReadDir.root] : [])],
        writableDirs: input.writableDirs,
        writableFilePaths: expand(input.writableFileGlobs ?? []),
        // MXC deniedPaths cannot express "allow inside a denied dir", so the read boundary is expanded into a flat list.
        secretPaths: [
          ...input.secretPaths,
          ...(input.dataDirScope ? dataDirDenyList(input.dataDirScope) : []),
          ...(input.isolatedReadDir ? isolatedReadDirDenyList(input.isolatedReadDir, real) : []),
        ],
        readableFiles: input.readableFiles,
      },
      {
        env: options?.env,
        exists: options?.exists,
        realpath: options?.realpath,
        ownSandboxOffArgs: options?.ownSandboxOffArgs,
      },
    );
  },
};

function activeWin32MxcProvider(options?: OsSandboxWrapOptions): Win32MxcReadonlyProvider | null {
  if (options?.disableWin32Mxc) return null;
  return registeredMxcProvider ?? defaultWin32MxcProvider;
}

export function registerWin32MxcReadonlyProvider(provider: Win32MxcReadonlyProvider | null): void {
  registeredMxcProvider = provider;
}

export function getWin32MxcSupportStatus(options?: OsSandboxWrapOptions): Win32MxcSupportStatus {
  const checkedAt = Date.now();
  const nodeVersion = process.versions.node;
  if (options?.disableWin32Mxc) {
    return {
      available: false,
      reason: "probe_failed",
      detail: "MXC disabled by options",
      warnings: [],
      nodeVersion,
      checkedAt,
    };
  }
  const provider = activeWin32MxcProvider(options);
  if (!provider) {
    return {
      available: false,
      reason: "probe_failed",
      warnings: [],
      nodeVersion,
      checkedAt,
    };
  }
  try {
    if (provider.status) return provider.status();
    const ok = provider.available() === true;
    return {
      available: ok,
      reason: ok ? "ok" : "probe_failed",
      warnings: [],
      nodeVersion,
      checkedAt,
    };
  } catch (err) {
    return {
      available: false,
      reason: "probe_failed",
      detail: err instanceof Error ? err.message : String(err),
      warnings: [],
      nodeVersion,
      checkedAt,
    };
  }
}

export function formatWin32MxcLogLine(status: Win32MxcSupportStatus, phase?: string): string {
  const detail = sanitizeWin32MxcDetail(status.detail) ?? "none";
  const warnings = status.warnings.length > 0 ? status.warnings.join("; ") : "none";
  const prefix = phase ? `[win32-mxc] (${phase})` : "[win32-mxc]";
  return `${prefix} available=${status.available} reason=${status.reason} tier=${status.tier ?? "none"} node=${status.nodeVersion} detail=${detail} warnings=${warnings}`;
}

export function win32MxcReadonlyAvailable(options?: OsSandboxWrapOptions): boolean {
  try {
    return activeWin32MxcProvider(options)?.available() === true;
  } catch {
    return false;
  }
}

export function bwrapProbeArgs(uid: number = process.getuid?.() ?? 0): string[] {
  return [
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--bind",
    "/",
    "/",
    "--proc",
    "/proc",
    "--dev-bind",
    "/dev",
    "/dev",
    "--perms",
    "0700",
    "--tmpfs",
    `/run/user/${uid}`,
    "--",
    "/bin/true",
  ];
}

/** Cache only success, so running scripts/linux-sandbox-setup.sh takes effect without a daemon restart. */
let linuxSandboxCachedTrue = false;
/** Same for the Windows probe, so fixing the helper takes effect on the next launch. */
let win32SandboxCachedTrue = false;
/** Injected probes cache separately from the real probe's module cache. */
let customProbeCachedTrue = new WeakSet<() => boolean>();

function runProbe(probe: () => boolean): boolean {
  try {
    return probe();
  } catch {
    return false;
  }
}

function realBwrapProbe(): boolean {
  execFileSync(BWRAP, bwrapProbeArgs(), {
    stdio: "ignore",
    timeout: BWRAP_PROBE_TIMEOUT_MS,
  });
  return true;
}

function probeLinuxBwrap(customProbe?: () => boolean): boolean {
  if (customProbe) {
    if (customProbeCachedTrue.has(customProbe)) return true;
    const ok = runProbe(customProbe);
    if (ok) customProbeCachedTrue.add(customProbe);
    return ok;
  }
  if (linuxSandboxCachedTrue) return true;
  const ok = runProbe(realBwrapProbe);
  if (ok) linuxSandboxCachedTrue = true;
  return ok;
}

function probeWin32Sandbox(customProbe?: () => boolean): boolean {
  if (customProbe) {
    if (customProbeCachedTrue.has(customProbe)) return true;
    const ok = runProbe(customProbe);
    if (ok) customProbeCachedTrue.add(customProbe);
    return ok;
  }
  if (win32SandboxCachedTrue) return true;
  const ok = runProbe(() => runWin32SandboxProbe());
  if (ok) win32SandboxCachedTrue = true;
  return ok;
}

export function resetOsSandboxCacheForTest(): void {
  linuxSandboxCachedTrue = false;
  win32SandboxCachedTrue = false;
  registeredMxcProvider = null;
  resetWin32MxcCacheForTest();
  resetWin32DeniedRootCacheForTest();
  customProbeCachedTrue = new WeakSet();
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function isDirSync(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function escapeRegexChar(s: string): string {
  return s.replace(/[.^$*+?()[\]{}|\\]/g, "\\$&");
}

/** SBPL string literals escape " and \. */
function sbplString(s: string): string {
  return `"${s.replace(/[\\"]/g, "\\$&")}"`;
}

/** Backslashes inside SBPL #"..." regex literals reach the regex unchanged, unlike string literals. */
function sbplRegex(re: string): string {
  return `#"${re.replace(/"/g, '\\"')}"`;
}

/** Deny reads on the whole data dir but keep metadata, so tools walking up for config files stat it without hitting EPERM. */
function seatbeltReadBoundary(scope: DataDirReadScope): string[] {
  return [
    `(deny file-read* (subpath ${sbplString(scope.dataDir)}))`,
    `(allow file-read-metadata (subpath ${sbplString(scope.dataDir)}))`,
    ...scope.readable.map((p) => `(allow file-read* (subpath ${sbplString(p)}))`),
    ...scope.connectable.map((p) => `(allow file-read* (literal ${sbplString(p)}))`),
    `(deny network-outbound (regex ${sbplRegex(`^${escapeRegexChar(scope.dataDir)}/`)}))`,
    ...scope.connectable.map((p) => `(allow network-outbound (literal ${sbplString(p)}))`),
  ];
}

/** Later sandbox-exec rules override earlier ones. Paths must be real paths because the sandbox compares resolved paths. */
export function seatbeltProfile(scope: WriteScope): string {
  return [
    "(version 1)",
    "(allow default)",
    ...protectedRootsOf(scope).map((root) => `(deny file-write* (subpath ${sbplString(root)}))`),
    ...scope.writableDirs.map((dir) => `(allow file-write* (subpath ${sbplString(dir)}))`),
    ...seatbeltReadBoundary(scope.readScope),
    ...(scope.deniedRoots ?? []).flatMap((root) => [
      `(deny file-write* (subpath ${sbplString(root)}))`,
      `(deny file-read* (subpath ${sbplString(root)}))`,
    ]),
    ...(scope.isolatedReadDir === undefined
      ? []
      : [
          `(deny file-write* (subpath ${sbplString(scope.isolatedReadDir.root)}))`,
          ...seatbeltIsolatedReadBoundary(scope.isolatedReadDir),
        ]),
  ].join("\n");
}

export interface ReadonlySandboxInput {
  tmpDir: string;
  stateDir?: string;
  protectedRoots?: readonly string[];
  writableDirs: string[];
  writableFileGlobs?: string[];
  writableFileRegexes: string[];
  secretPaths: string[];
  secretGlobs: string[];
  /** Credentials the vendor itself must read at startup override secretPaths and secretGlobs. */
  readableFiles?: string[];
  dataDirScope?: DataDirReadScope;
  isolatedReadDir?: IsolatedReadDir;
}

export function readonlySeatbeltDeviceRules(): string[] {
  const slave = '(regex #"^/dev/ttys[0-9]+$")';
  return [
    "(allow pseudo-tty)",
    '(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (literal "/dev/tty") (literal "/dev/ptmx") (regex #"^/dev/fd/"))',
    `(deny file-read-data ${slave})`,
    `(allow file-read-data file-write-data (require-all ${slave} (extension "com.apple.sandbox.pty")))`,
  ];
}

function writableFileGlobRegex(glob: string): string {
  return `^${glob.split("*").map(escapeRegexChar).join("[^/]*")}$`;
}

function seatbeltIsolatedReadBoundary(iso: IsolatedReadDir): string[] {
  return [
    `(deny file-read* (subpath ${sbplString(iso.root)}))`,
    ...(iso.allow === undefined
      ? []
      : [`(allow file-read-metadata (literal ${sbplString(iso.root)}))`, `(allow file-read* (subpath ${sbplString(iso.allow)}))`]),
  ];
}

export function readonlySeatbeltProfile(input: ReadonlySandboxInput): string {
  const fileRegexes =
    input.writableFileRegexes.length > 0
      ? input.writableFileRegexes
      : (input.writableFileGlobs ?? []).map(writableFileGlobRegex);
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    ...readonlySeatbeltDeviceRules(),
    ...[input.tmpDir, ...input.writableDirs].map((dir) => `(allow file-write* (subpath ${sbplString(dir)}))`),
    ...fileRegexes.map((re) => `(allow file-write* (regex ${sbplRegex(re)}))`),
    ...(input.dataDirScope === undefined ? [] : seatbeltReadBoundary(input.dataDirScope)),
    ...(input.isolatedReadDir === undefined ? [] : seatbeltIsolatedReadBoundary(input.isolatedReadDir)),
    ...input.secretPaths.map((p) => `(deny file-read* (subpath ${sbplString(p)}))`),
    ...input.secretGlobs.map((g) => `(deny file-read* (regex ${sbplRegex(secretGlobRegex(g))}))`),
    ...(input.readableFiles ?? []).map((f) => `(allow file-read* (literal ${sbplString(f)}))`),
  ].join("\n");
}

export function expandWritableFileGlobs(globs: readonly string[], realpath: (p: string) => string = realpathOrSelf): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const addFile = (p: string) => {
    const real = realpath(p);
    if (!seen.has(real)) {
      seen.add(real);
      results.push(real);
    }
  };

  for (const glob of globs) {
    if (!glob.includes("*")) {
      try {
        if (statSync(glob).isFile()) addFile(glob);
      } catch {
      }
      continue;
    }
    const normalizedGlob = glob.replace(/\\/g, "/");
    const parts = normalizedGlob.split("/");
    const firstWild = parts.findIndex((seg) => seg.includes("*"));
    if (firstWild < 0) continue;
    const baseDir = parts.slice(0, firstWild).join("/") || "/";
    const rest = parts.slice(firstWild);
    let currentDirs = [baseDir];
    for (let i = 0; i < rest.length && currentDirs.length > 0; i++) {
      const seg = rest[i]!;
      const segRe = new RegExp(`^${seg.split("*").map(escapeRegexChar).join("[^/]*")}$`);
      const isLast = i === rest.length - 1;
      const nextDirs: string[] = [];
      for (const dir of currentDirs) {
        let entries: Dirent[];
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!segRe.test(entry.name)) continue;
          const childPath = join(dir, entry.name);
          if (isLast) {
            try {
              if (entry.isFile() || (entry.isSymbolicLink() && statSync(childPath).isFile())) addFile(childPath);
            } catch {
            }
          } else {
            try {
              if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(childPath).isDirectory())) nextDirs.push(childPath);
            } catch {
            }
          }
        }
      }
      currentDirs = nextDirs;
    }
  }
  return results;
}

/** Mask WSL2 interop and cross-distro directories with empty 0700 tmpfs so the sandbox cannot escape through interop sockets. */
export const WSL_ISOLATED_DIRS: readonly string[] = ["/run/WSL", "/mnt/wsl", "/mnt/wslg"];

export const WSL_SANITIZED_ENV_VARS: readonly string[] = ["WSL_INTEROP", "WSLENV"];

function unescapeMountInfoPath(encoded: string): string {
  return encoded.replace(/\\([0-7]{3})/g, (_m, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));
}

function readLinuxMountInfo(): string {
  if (process.platform !== "linux") return "";
  try {
    return readFileSync("/proc/self/mountinfo", "utf8");
  } catch {
    return "";
  }
}

export function parseWslDrvfsMounts(mountInfo: string): string[] {
  if (!mountInfo) return [];
  const mounts: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of mountInfo.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const sep = line.indexOf(" - ");
    if (sep < 0) continue;
    const leftFields = line.slice(0, sep).split(" ");
    const rightFields = line.slice(sep + 3).split(" ");
    const rawMountPoint = leftFields[4];
    const fstype = rightFields[0] ?? "";
    const mountSource = rightFields[1] ?? "";
    const superOpts = rightFields[2] ?? "";
    if (!rawMountPoint) continue;
    const isDrvfs =
      fstype === "drvfs" ||
      mountSource === "drvfs" ||
      /(?:^|,|;)aname=drvfs(?:$|,|;)/.test(superOpts);
    if (!isDrvfs) continue;
    const mountPoint = unescapeMountInfoPath(rawMountPoint);
    if (!mountPoint.startsWith("/") || mountPoint === "/" || seen.has(mountPoint)) continue;
    seen.add(mountPoint);
    mounts.push(mountPoint);
  }
  return mounts;
}

function appendWslIsolationArgs(args: string[], options?: OsSandboxWrapOptions): string[] {
  const real = options?.realpath ?? realpathOrSelf;
  const exists = options?.exists ?? existsSync;
  const rawMountInfo = options?.mountInfo ?? (options?.exists ? "" : readLinuxMountInfo());
  const env = options?.env ?? process.env;

  const seenMasked = new Set<string>();
  const maskedDrvfs: string[] = [];
  const maskDir = (dir: string, isDrvfs: boolean) => {
    const target = real(dir);
    if (seenMasked.has(target) || !exists(target)) return;
    seenMasked.add(target);
    args.push("--perms", "0700", "--tmpfs", target);
    if (isDrvfs) maskedDrvfs.push(target);
  };

  for (const dir of WSL_ISOLATED_DIRS) maskDir(dir, false);
  for (const mnt of parseWslDrvfsMounts(rawMountInfo)) maskDir(mnt, true);

  for (const key of WSL_SANITIZED_ENV_VARS) {
    if (env[key] !== undefined) {
      args.push("--unsetenv", key);
    }
  }

  if (maskedDrvfs.length > 0 && typeof env.PATH === "string") {
    const segments = env.PATH.split(":");
    const filtered = segments.filter(
      (seg) => !maskedDrvfs.some((mnt) => seg === mnt || seg.startsWith(`${mnt}/`)),
    );
    if (filtered.length !== segments.length) {
      args.push("--setenv", "PATH", filtered.join(":"));
    }
  }
  return [...seenMasked];
}

/** bwrap --bind is recursive and re-exposes nested WSL or drvfs mounts hidden earlier, so masks inside allowed directories are applied again last. */
function remaskNestedWslDirs(args: string[], masked: readonly string[], boundDirs: Iterable<string>): void {
  const bound = [...boundDirs];
  for (const dir of masked) {
    if (bound.some((b) => dir.startsWith(b === "/" ? "/" : `${b}/`) && dir !== b)) {
      args.push("--perms", "0700", "--tmpfs", dir);
    }
  }
}

/** bwrap replaces the data dir with an empty 0700 tmpfs and remounts allowed entries read-only. */
function appendReadBoundaryArgs(
  args: string[],
  scope: DataDirReadScope,
  real: (p: string) => string,
  exists: (p: string) => boolean,
): { dataDir: string | null; bound: string[] } {
  const dataDir = real(scope.dataDir);
  if (!exists(dataDir)) return { dataDir: null, bound: [] };
  args.push("--perms", "0700", "--tmpfs", dataDir);
  const bound: string[] = [];
  for (const [flag, paths] of [["--ro-bind", scope.readable], ["--bind", scope.connectable]] as const) {
    for (const p of paths) {
      const target = real(p);
      if (bound.includes(target) || !exists(target)) continue;
      args.push(flag, target, target);
      bound.push(target);
    }
  }
  return { dataDir, bound };
}

function insideOrSame(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith("/") ? parent : `${parent}/`);
}

export function bwrapArgs(
  base: SpawnCommand,
  scope: WriteScope,
  options?: OsSandboxWrapOptions,
): string[] {
  const uid = options?.uid ?? process.getuid?.() ?? 0;
  const real = options?.realpath ?? realpathOrSelf;
  const exists = options?.exists ?? existsSync;
  const ownSandboxOffArgs = options?.ownSandboxOffArgs ?? [];

  const args: string[] = [
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--bind",
    "/",
    "/",
    "--proc",
    "/proc",
    "--dev-bind",
    "/dev",
    "/dev",
    "--perms",
    "0700",
    "--tmpfs",
    `/run/user/${uid}`,
  ];

  const masked = appendWslIsolationArgs(args, options);
  const boundary = appendReadBoundaryArgs(args, scope.readScope, real, exists);

  const bound: string[] = [...boundary.bound];
  const seenRoots = new Set<string>();
  for (const rawRoot of protectedRootsOf(scope)) {
    const root = real(rawRoot);
    if (seenRoots.has(root) || !exists(root)) continue;
    seenRoots.add(root);
    // The data dir is already a tmpfs with allowed entries remounted, so binding it again would undo the mask.
    if (boundary.dataDir !== null && insideOrSame(root, boundary.dataDir)) continue;
    args.push("--ro-bind", root, root);
    bound.push(root);
  }

  const seenWritable = new Set<string>();
  for (const dir of scope.writableDirs) {
    const target = real(dir);
    if (seenWritable.has(target) || !exists(target)) continue;
    seenWritable.add(target);
    args.push("--bind", target, target);
  }
  remaskNestedWslDirs(args, masked, [...bound, ...seenWritable]);
  const isoRootKey = scope.isolatedReadDir === undefined ? null : normalizePathForComparison(real(scope.isolatedReadDir.root));
  for (const rawDenied of scope.deniedRoots ?? []) {
    const target = real(rawDenied);
    if (!exists(target)) continue;
    if (isoRootKey !== null && normalizePathForComparison(target) === isoRootKey) continue;
    args.push("--perms", "0700", "--tmpfs", target, "--remount-ro", target);
  }
  if (scope.isolatedReadDir !== undefined) {
    const isoRoot = real(scope.isolatedReadDir.root);
    if (exists(isoRoot)) {
      args.push("--perms", "0700", "--tmpfs", isoRoot);
      if (scope.isolatedReadDir.allow !== undefined) {
        const isoAllow = real(scope.isolatedReadDir.allow);
        if (exists(isoAllow) && isPathInsideOrEqual(isoRoot, isoAllow) && normalizePathForComparison(isoAllow) !== normalizePathForComparison(isoRoot)) {
          args.push("--ro-bind", isoAllow, isoAllow);
        }
      }
      args.push("--remount-ro", isoRoot);
    }
  }
  if (boundary.dataDir !== null) args.push("--remount-ro", boundary.dataDir);

  args.push("--", base.command, ...prependMissingArgs(ownSandboxOffArgs, base.args));
  return args;
}

export function readonlyBwrapArgs(
  base: SpawnCommand,
  input: ReadonlySandboxInput,
  options?: OsSandboxWrapOptions,
): string[] {
  const uid = options?.uid ?? process.getuid?.() ?? 0;
  const real = options?.realpath ?? realpathOrSelf;
  const exists = options?.exists ?? existsSync;
  const isDir = options?.isDirectory ?? isDirSync;
  const expand = options?.expandGlobs ?? ((globs) => expandWritableFileGlobs(globs, real));

  const args: string[] = [
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--ro-bind",
    "/",
    "/",
    "--proc",
    "/proc",
    "--dev-bind",
    "/dev",
    "/dev",
    "--perms",
    "0700",
    "--tmpfs",
    `/run/user/${uid}`,
  ];

  const masked = appendWslIsolationArgs(args, options);
  const boundary = input.dataDirScope === undefined ? { dataDir: null, bound: [] } : appendReadBoundaryArgs(args, input.dataDirScope, real, exists);

  const seenBind = new Set<string>(boundary.bound);
  for (const dir of [input.tmpDir, ...input.writableDirs]) {
    const target = real(dir);
    if (seenBind.has(target) || !exists(target)) continue;
    seenBind.add(target);
    args.push("--bind", target, target);
  }
  remaskNestedWslDirs(args, masked, seenBind);

  for (const file of expand(input.writableFileGlobs ?? [])) {
    const target = real(file);
    if (seenBind.has(target) || !exists(target)) continue;
    seenBind.add(target);
    args.push("--bind", target, target);
  }

  if (input.isolatedReadDir !== undefined) {
    const isoRoot = real(input.isolatedReadDir.root);
    if (exists(isoRoot)) {
      args.push("--perms", "0700", "--tmpfs", isoRoot);
      if (input.isolatedReadDir.allow !== undefined) {
        const isoAllow = real(input.isolatedReadDir.allow);
        if (exists(isoAllow) && isPathInsideOrEqual(isoRoot, isoAllow) && normalizePathForComparison(isoAllow) !== normalizePathForComparison(isoRoot)) {
          args.push("--ro-bind", isoAllow, isoAllow);
        }
      }
      args.push("--remount-ro", isoRoot);
    }
  }

  const seenSecrets = new Set<string>((input.readableFiles ?? []).map(real));
  for (const secret of input.secretPaths) {
    const target = real(secret);
    if (seenSecrets.has(target) || !exists(target)) continue;
    seenSecrets.add(target);
    if (isDir(target)) {
      args.push("--tmpfs", target);
    } else {
      args.push("--ro-bind", "/dev/null", target);
    }
  }
  if (boundary.dataDir !== null) args.push("--remount-ro", boundary.dataDir);

  args.push("--", base.command, ...base.args);
  return args;
}

export {
  SECRET_SCAN_MAX_ENTRIES,
  SECRET_SCAN_MAX_MATCHES,
  SECRET_SCAN_MAX_MS,
  SecretScanError,
  readonlySandboxNeedsSecretScan,
  scanSecretGlobs,
  type SecretScanLimits,
} from "./secret-scan.ts";

export interface OsSandboxBackend {
  available(): boolean;
  wrap(base: SpawnCommand, scope: WriteScope, options?: OsSandboxWrapOptions): SpawnCommand;
  wrapReadonly(base: SpawnCommand, input: ReadonlySandboxInput, options?: OsSandboxWrapOptions): SpawnCommand;
}

const seatbeltBackend: OsSandboxBackend = {
  available: () => true,
  wrap: (base, scope, options) => ({
    command: SANDBOX_EXEC,
    args: ["-p", seatbeltProfile(scope), base.command, ...prependMissingArgs(options?.ownSandboxOffArgs ?? [], base.args)],
  }),
  wrapReadonly: (base, input) => ({
    command: SANDBOX_EXEC,
    args: ["-p", readonlySeatbeltProfile(input), base.command, ...base.args],
  }),
};

const bubblewrapBackend: OsSandboxBackend = {
  available: () => probeLinuxBwrap(),
  wrap: (base, scope, options) => ({
    command: BWRAP,
    args: bwrapArgs(base, scope, options),
  }),
  wrapReadonly: (base, input, options) => ({
    command: BWRAP,
    args: readonlyBwrapArgs(base, input, options),
  }),
};

const win32Backend: OsSandboxBackend = {
  available: () => probeWin32Sandbox(),
  wrap: (base, scope, options) => win32WorkerSandboxArgs(base, scope, options),
  wrapReadonly: (base, input, options) => {
    const mxc = activeWin32MxcProvider(options);
    if (mxc && win32MxcReadonlyAvailable(options)) {
      return mxc.wrapReadonly(base, input, options);
    }
    throw new DriverError("win32_mxc_unavailable", formatWin32MxcUnavailableMessage(getWin32MxcSupportStatus(options)));
  },
};

export const OS_SANDBOX_BACKENDS: Partial<Record<NodeJS.Platform, OsSandboxBackend>> = {
  darwin: seatbeltBackend,
  linux: bubblewrapBackend,
  win32: win32Backend,
};

export function osSandboxAvailable(
  platform: NodeJS.Platform = process.platform,
  customLinuxProbe?: (() => boolean) | { probe?: () => boolean },
): boolean {
  if ((platform === "linux" || platform === "win32") && customLinuxProbe !== undefined) {
    const fn = typeof customLinuxProbe === "function" ? customLinuxProbe : customLinuxProbe.probe;
    return platform === "linux" ? probeLinuxBwrap(fn) : probeWin32Sandbox(fn);
  }
  return OS_SANDBOX_BACKENDS[platform]?.available() ?? false;
}

export function wrapInOsSandbox(
  base: SpawnCommand,
  scope: WriteScope | null,
  platform: NodeJS.Platform = process.platform,
  options?: OsSandboxWrapOptions,
): ScopedSpawn {
  if (scope === null) return { ...base, osSandboxed: false };
  const backend = OS_SANDBOX_BACKENDS[platform];
  const isAvailable = options?.available ?? (backend ? backend.available() : false);
  if (!backend || !isAvailable) return { ...base, osSandboxed: false };
  return { ...backend.wrap(base, scope, options), osSandboxed: true };
}

export type PreparedReadonlyOsSandbox =
  | { readonly osSandboxed: false }
  | {
      readonly osSandboxed: true;
      readonly readonlyMode?: ReadonlyEnforcementMode;
      wrap(base: SpawnCommand): ScopedSpawn;
    };

export function prepareReadonlyOsSandbox(
  input: ReadonlySandboxInput,
  platform: NodeJS.Platform = process.platform,
  options?: OsSandboxWrapOptions,
): PreparedReadonlyOsSandbox {
  const backend = OS_SANDBOX_BACKENDS[platform];
  const isAvailable = options?.available ?? (backend ? backend.available() : false);
  if (!backend || !isAvailable) return { osSandboxed: false };
  if (platform === "win32") {
    const mxc = activeWin32MxcProvider(options);
    if (mxc && win32MxcReadonlyAvailable(options)) {
      return {
        osSandboxed: true,
        readonlyMode: "mxc",
        wrap: (base) => ({
          ...mxc.wrapReadonly(base, input, options),
          osSandboxed: true,
          readonlyMode: "mxc",
        }),
      };
    }
    if (options?.allowWin32FusaFallback === true) {
      const stateDir = inferStateDirFromReadonlyInput(input, options);
      const dataDir = input.dataDirScope?.dataDir ?? dirname(stateDir);
      const fallbackScope: WriteScope = {
        dataDir,
        protectedRoots: [dataDir, ...(input.protectedRoots ?? [])],
        ...(input.isolatedReadDir ? { deniedRoots: [input.isolatedReadDir.root], isolatedReadDir: input.isolatedReadDir } : {}),
        writableDirs: [],
        readScope: input.dataDirScope ?? dataDirReadScope({ dataDir }),
      };
      return {
        osSandboxed: true,
        readonlyMode: "fusa_fallback",
        wrap: (base) => ({
          ...win32WorkerSandboxArgs(base, fallbackScope, {
            ...options,
            stateDir,
            // Always pin a dedicated non-writable SID so readonly sessions never share the "main" Worker SID.
            workerId: "readonly",
          }),
          osSandboxed: true,
          readonlyMode: "fusa_fallback",
        }),
      };
    }
    return { osSandboxed: false };
  }
  return {
    osSandboxed: true,
    wrap: (base) => ({ ...backend.wrapReadonly(base, input, options), osSandboxed: true }),
  };
}

export function wrapInReadonlyOsSandbox(
  base: SpawnCommand,
  input: ReadonlySandboxInput,
  platform: NodeJS.Platform = process.platform,
  options?: OsSandboxWrapOptions,
): ScopedSpawn {
  const prepared = prepareReadonlyOsSandbox(input, platform, options);
  return prepared.osSandboxed ? prepared.wrap(base) : { ...base, osSandboxed: false };
}

function osSandboxEnforcer(ownSandboxOffArgs: readonly string[] = []): WriteScopeEnforcer {
  return {
    spawnCommand: (base, scope, platform, options) => wrapInOsSandbox(base, scope, platform, { ...options, ownSandboxOffArgs }),
    ownSandboxOffArgs,
  };
}

export const WRITE_SCOPE_ENFORCERS: Readonly<Record<AgentVendor, WriteScopeEnforcer>> = Object.fromEntries(
  AGENT_VENDORS.map((vendor) => [vendor, osSandboxEnforcer(vendorSpec(vendor).capabilities.ownSandboxOffArgs)]),
) as Record<AgentVendor, WriteScopeEnforcer>;

/** Every vendor spawn goes through here; a Worker with a write scope but no OS sandbox is refused. */
export function spawnInWriteScope(
  vendor: AgentVendor,
  base: SpawnCommand,
  scope: WriteScope | null,
  _log?: (line: string) => void,
  _sessionLabel?: string,
  platform: NodeJS.Platform = process.platform,
  options?: OsSandboxWrapOptions,
): ScopedSpawn {
  const enforcer = WRITE_SCOPE_ENFORCERS[vendor];
  const launch = enforcer.spawnCommand(base, scope, platform, options);
  if (scope !== null && !launch.osSandboxed) {
    throw new DriverError("sandbox_unavailable", WORKER_NEEDS_OS_SANDBOX_MESSAGE, vendor);
  }
  return launch;
}
