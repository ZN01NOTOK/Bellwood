import {
  closeSync,
  fstatSync,
  readSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { posix, win32, type PlatformPath } from "node:path";
import { secretGlobRegex } from "../../daemon/driver/write-scope.ts";
import {
  isPathInsideOrEqual,
  isUncNetworkPath,
  normalizePathForComparison,
  openRegularFileNoFollowSync,
} from "../../daemon/platform/index.ts";
import type { ReadonlyPolicy } from "../../shared/index.ts";

export function isWinPathStyle(p: string, platform?: NodeJS.Platform): boolean {
  return platform === "win32" || /^[A-Za-z]:/.test(p) || (p.includes("\\") && !p.includes("/"));
}

export function pathLibFor(p: string, platform?: NodeJS.Platform): PlatformPath {
  return isWinPathStyle(p, platform) ? win32 : posix;
}

export function trimSlash(p: string): string {
  if (/^[A-Za-z]:[\\/]*$/.test(p)) {
    const sep = p.includes("\\") ? "\\" : "/";
    return `${p.slice(0, 2)}${sep}`;
  }
  const trimmed = p.replace(/[\\/]+$/, "");
  if (trimmed === "") return p.includes("\\") ? "\\" : "/";
  return trimmed;
}

export function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function realpathWithMissingTail(target: string, pathLib: PlatformPath): string {
  const tail: string[] = [];
  let cur = target;
  for (let depth = 0; depth < 32; depth++) {
    try {
      const resolved = realpathSync(cur);
      return tail.length === 0 ? resolved : pathLib.join(resolved, ...tail.reverse());
    } catch {
      const parent = pathLib.dirname(cur);
      if (parent === cur) return target;
      tail.push(pathLib.basename(cur));
      cur = parent;
    }
  }
  return target;
}

export function canonicalEntryPath(p: string, platform?: NodeJS.Platform): string {
  const pathLib = pathLibFor(p, platform);
  return posix.join(realpathOrSelf(pathLib.dirname(p)).replace(/\\/g, "/"), pathLib.basename(p));
}

export function matchesSecretGlob(targetPath: string, secretGlobs: readonly string[]): boolean {
  const normalized = targetPath.replace(/\\/g, "/");
  return secretGlobs.some((glob) => new RegExp(secretGlobRegex(glob), "i").test(normalized));
}

export function isBlockedStageTarget(
  realTarget: string,
  policy: ReadonlyPolicy,
  excludedSelfKeys: ReadonlySet<string>,
): boolean {
  const hardBoundaries = [
    ...(policy.protectedRoots ?? []),
    ...(policy.dataDirScope ? [policy.dataDirScope.dataDir] : []),
    ...(policy.stateDir ? [policy.stateDir] : []),
    ...(policy.isolatedReadDir ? [policy.isolatedReadDir.root] : []),
  ].map(realpathOrSelf);
  if (hardBoundaries.some((b) => isPathInsideOrEqual(b, realTarget))) return true;
  if (matchesSecretGlob(realTarget, policy.secretGlobs)) return true;

  for (const rawSecret of policy.secretPaths) {
    const entryKey = normalizePathForComparison(canonicalEntryPath(rawSecret));
    if (excludedSelfKeys.has(entryKey)) continue;
    const realSecret = realpathOrSelf(rawSecret);
    if (isPathInsideOrEqual(realSecret, realTarget)) return true;
  }
  return false;
}

// Uses O_NOFOLLOW (or Win32 identity re-check) and requires nlink === 1 so hardlinks cannot copy out protected files.
export function readBoundedRegularFileSync(
  targetPath: string,
  maxBytes: number,
  options?: { platform?: NodeJS.Platform },
): Buffer | null {
  let fd: number;
  try {
    fd = openRegularFileNoFollowSync(targetPath, { nonBlock: true, platform: options?.platform });
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.size > BigInt(maxBytes)) return null;
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export interface SessionDirBoundaryContext {
  policy: ReadonlyPolicy;
  configDirs: readonly string[];
  blockedWriteDirs: readonly string[];
  extraSecretPaths: readonly string[];
  real: (p: string) => string;
  platform?: NodeJS.Platform;
}

function protectedWriteBoundaries(ctx: SessionDirBoundaryContext): string[] {
  return [
    ...(ctx.policy.protectedRoots ?? []),
    ...(ctx.policy.dataDirScope ? [ctx.policy.dataDirScope.dataDir] : []),
    ...(ctx.policy.stateDir ? [ctx.policy.stateDir] : []),
    ...(ctx.policy.isolatedReadDir ? [ctx.policy.isolatedReadDir.root] : []),
    ...ctx.policy.secretPaths,
    ...ctx.extraSecretPaths,
    ...ctx.blockedWriteDirs,
  ]
    .filter((p) => p.trim() !== "")
    .map((p) => trimSlash(ctx.real(p)));
}

export function isSafeWritableSessionDir(dir: string, ctx: SessionDirBoundaryContext): boolean {
  const pathLib = pathLibFor(dir, ctx.platform);
  if (!pathLib.isAbsolute(dir) || pathLib.parse(dir).root === dir) return false;
  const normalized = trimSlash(ctx.real(dir));
  if (!pathLib.isAbsolute(normalized) || pathLib.parse(normalized).root === normalized) return false;

  const boundaries = protectedWriteBoundaries(ctx);
  if (boundaries.some((b) => isPathInsideOrEqual(b, normalized) || isPathInsideOrEqual(normalized, b))) {
    return false;
  }

  for (const cfgDir of ctx.configDirs) {
    const normalizedCfg = trimSlash(ctx.real(cfgDir));
    if (isPathInsideOrEqual(normalized, normalizedCfg)) return false;
    if (isPathInsideOrEqual(normalizedCfg, normalized)) {
      const allowedSessionsSubdir = trimSlash(pathLib.join(normalizedCfg, "sessions"));
      if (!isPathInsideOrEqual(allowedSessionsSubdir, normalized)) return false;
    }
  }
  return true;
}

// Never fall back to cpSync for sessions: copying history wastes disk and splits writes from the real directory.
export function linkDirectoryWithoutCopySync(targetDir: string, linkPath: string, platform: NodeJS.Platform): boolean {
  try {
    if (platform === "win32") {
      if (isUncNetworkPath(targetDir)) return false;
      symlinkSync(targetDir, linkPath, "junction");
      return true;
    }
    symlinkSync(targetDir, linkPath, "dir");
    return true;
  } catch {
    return false;
  }
}
