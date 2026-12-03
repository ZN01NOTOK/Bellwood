import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type RmOptions,
} from "node:fs";
import {
  lstat as asyncLstat,
  open as asyncOpen,
  realpath as asyncRealpath,
  rename as asyncRename,
  rm as nodeAsyncRm,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import writeFileAtomic from "write-file-atomic";
import {
  WIN_REMOVE_PASS_DELAYS_MS,
  WIN_RENAME_RETRY_DELAYS_MS,
} from "../../../shared/limits.ts";
import { formatWin32LockHolders, queryWin32WhoLocks } from "./acl.ts";
import {
  isUncNetworkPath,
  normalizePathForComparison,
  toWin32NamespacedPath,
} from "./path-key.ts";

export const FUSA_MANAGED_COPY_MARKER = ".fusa-managed";

const WIN_DEVICE_NAMESPACE = /^(?:\\\\\.\\|\/\/\.\/|\\\\\?\\GLOBALROOT)/i;
const WIN_RESERVED_DEVICE_BASENAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..+)?$/i;

export function isWindowsDevicePath(targetPath: string): boolean {
  if (WIN_DEVICE_NAMESPACE.test(targetPath.trim())) return true;
  const base = basename(targetPath.trim().replace(/[\\/]+$/, ""));
  return WIN_RESERVED_DEVICE_BASENAME.test(base);
}

function createEloopError(targetPath: string, detail: string): NodeJS.ErrnoException {
  const err = new Error(`${detail}: ${targetPath}`) as NodeJS.ErrnoException;
  err.code = "ELOOP";
  return err;
}

/** Opens regular files without following links and rejects Windows device namespace paths (\\.\pipe, GLOBALROOT, CON, NUL). */
export function openRegularFileNoFollowSync(
  targetPath: string,
  options?: { nonBlock?: boolean; platform?: NodeJS.Platform },
): number {
  const platform = options?.platform ?? process.platform;
  if (platform === "win32" && isWindowsDevicePath(targetPath)) {
    throw createEloopError(targetPath, "refusing to open Windows device path");
  }

  if (platform !== "win32") {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (options?.nonBlock ? (fsConstants.O_NONBLOCK ?? 0) : 0);
    const fd = openSync(targetPath, flags);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) {
        const err = new Error(`not a regular file: ${targetPath}`) as NodeJS.ErrnoException;
        err.code = "EINVAL";
        throw err;
      }
      return fd;
    } catch (err) {
      closeSync(fd);
      throw err;
    }
  }

  const before = lstatSync(targetPath, { bigint: true });
  if (before.isSymbolicLink()) {
    throw createEloopError(targetPath, "symlink or junction is not allowed");
  }
  if (!before.isFile()) {
    const err = new Error(`not a regular file: ${targetPath}`) as NodeJS.ErrnoException;
    err.code = "EINVAL";
    throw err;
  }
  const expectedReal = realpathSync.native(targetPath);
  const fd = openSync(targetPath, fsConstants.O_RDONLY);
  try {
    const after = fstatSync(fd, { bigint: true });
    if (!after.isFile()) {
      throw createEloopError(targetPath, "opened handle is not a regular file");
    }
    if (after.dev !== before.dev || (before.ino !== 0n && after.ino !== before.ino)) {
      throw createEloopError(targetPath, "file identity changed during open");
    }
    const afterReal = realpathSync.native(targetPath);
    if (normalizePathForComparison(afterReal) !== normalizePathForComparison(expectedReal)) {
      throw createEloopError(targetPath, "file realpath changed during open");
    }
    return fd;
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

export async function openRegularFileNoFollow(
  targetPath: string,
  options?: { nonBlock?: boolean; platform?: NodeJS.Platform },
): Promise<FileHandle> {
  const platform = options?.platform ?? process.platform;
  if (platform === "win32" && isWindowsDevicePath(targetPath)) {
    throw createEloopError(targetPath, "refusing to open Windows device path");
  }

  if (platform !== "win32") {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (options?.nonBlock ? (fsConstants.O_NONBLOCK ?? 0) : 0);
    const handle = await asyncOpen(targetPath, flags);
    try {
      if (!(await handle.stat()).isFile()) {
        const err = new Error(`not a regular file: ${targetPath}`) as NodeJS.ErrnoException;
        err.code = "EINVAL";
        throw err;
      }
      return handle;
    } catch (err) {
      await handle.close();
      throw err;
    }
  }

  const before = await asyncLstat(targetPath, { bigint: true });
  if (before.isSymbolicLink()) {
    throw createEloopError(targetPath, "symlink or junction is not allowed");
  }
  if (!before.isFile()) {
    const err = new Error(`not a regular file: ${targetPath}`) as NodeJS.ErrnoException;
    err.code = "EINVAL";
    throw err;
  }
  const expectedReal = await asyncRealpath(targetPath);
  const handle = await asyncOpen(targetPath, fsConstants.O_RDONLY);
  try {
    const after = await handle.stat({ bigint: true });
    if (!after.isFile()) {
      throw createEloopError(targetPath, "opened handle is not a regular file");
    }
    if (after.dev !== before.dev || (before.ino !== 0n && after.ino !== before.ino)) {
      throw createEloopError(targetPath, "file identity changed during open");
    }
    const afterReal = await asyncRealpath(targetPath);
    if (normalizePathForComparison(afterReal) !== normalizePathForComparison(expectedReal)) {
      throw createEloopError(targetPath, "file realpath changed during open");
    }
    return handle;
  } catch (err) {
    await handle.close();
    throw err;
  }
}

function isRetryableRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Windows renames fail transiently with EPERM, EACCES or EBUSY while scanners hold the file, so they retry with bounded backoff. */
export function renameSyncWithWindowsRetry(
  source: string,
  target: string,
  options?: {
    platform?: NodeJS.Platform;
    delaysMs?: readonly number[];
    renameImpl?: (src: string, dst: string) => void;
  },
): void {
  const platform = options?.platform ?? process.platform;
  const delays = platform === "win32" ? (options?.delaysMs ?? WIN_RENAME_RETRY_DELAYS_MS) : [];
  const doRename = options?.renameImpl ?? renameSync;
  for (let attempt = 0; ; attempt += 1) {
    try {
      doRename(source, target);
      return;
    } catch (error) {
      if (attempt >= delays.length || !isRetryableRenameError(error)) {
        throw error;
      }
      sleepSyncMs(delays[attempt]!);
    }
  }
}

export async function renameWithWindowsRetry(
  source: string,
  target: string,
  options?: {
    platform?: NodeJS.Platform;
    delaysMs?: readonly number[];
    renameImpl?: (src: string, dst: string) => Promise<void>;
  },
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const delays = platform === "win32" ? (options?.delaysMs ?? WIN_RENAME_RETRY_DELAYS_MS) : [];
  const doRename = options?.renameImpl ?? asyncRename;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await doRename(source, target);
      return;
    } catch (error) {
      if (attempt >= delays.length || !isRetryableRenameError(error)) {
        throw error;
      }
      await delay(delays[attempt]!);
    }
  }
}

export interface WriteExecutableFileOptions {
  mode?: number;
  platform?: NodeJS.Platform;
  delaysMs?: readonly number[];
  renameImpl?: (src: string, dst: string) => void;
}

/**
 * Precondition: `targetPath` is a file path whose parent directory exists; `mode` (when given) is a POSIX permission mask (defaults to `0o755`).
 * Postcondition: `targetPath` is a regular file containing `content` with exact `mode` on POSIX, published via a closed same-directory temp file and atomic rename (with Windows retry) so concurrent Linux `execve` callers never observe `ETXTBSY` or partial content. Returns `false` without rewriting when `targetPath` is already a regular file with matching content and mode, and `true` when written or replaced. Never follows an existing symlink at `targetPath`, and leaves no temp file on failure.
 */
export function writeExecutableFileAtomicSync(
  targetPath: string,
  content: string,
  options?: WriteExecutableFileOptions,
): boolean {
  const mode = (options?.mode ?? 0o755) & 0o777;
  const platform = options?.platform ?? process.platform;
  const expectedBytes = Buffer.from(content, "utf8");

  try {
    const existing = lstatSync(targetPath);
    if (
      existing.isFile() &&
      existing.size === expectedBytes.byteLength &&
      (platform === "win32" || (existing.mode & 0o777) === mode)
    ) {
      const readFd = openRegularFileNoFollowSync(targetPath, { platform });
      try {
        if (readFileSync(readFd).equals(expectedBytes)) return false;
      } finally {
        closeSync(readFd);
      }
    }
  } catch {
  }

  const tmpPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const fd = openSync(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, mode);
  try {
    try {
      let offset = 0;
      while (offset < expectedBytes.byteLength) {
        offset += writeSync(fd, expectedBytes, offset, expectedBytes.byteLength - offset);
      }
    } finally {
      closeSync(fd);
    }
    if (platform !== "win32") {
      chmodSync(tmpPath, mode);
    }
    renameSyncWithWindowsRetry(tmpPath, targetPath, {
      platform,
      ...(options?.delaysMs !== undefined ? { delaysMs: options.delaysMs } : {}),
      ...(options?.renameImpl !== undefined ? { renameImpl: options.renameImpl } : {}),
    });
    return true;
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
    }
    throw err;
  }
}

export function writeFileAtomicSyncWithRetry(
  targetPath: string,
  content: string,
  options?: {
    mode?: number;
    fsync?: boolean;
    platform?: NodeJS.Platform;
    delaysMs?: readonly number[];
    writeImpl?: (path: string, data: string, opts: { encoding: "utf8"; mode?: number; fsync?: boolean }) => void;
  },
): void {
  const platform = options?.platform ?? process.platform;
  const delays = platform === "win32" ? (options?.delaysMs ?? WIN_RENAME_RETRY_DELAYS_MS) : [];
  const doWrite =
    options?.writeImpl ??
    ((p, d, o) => {
      writeFileAtomic.sync(p, d, o);
    });
  for (let attempt = 0; ; attempt += 1) {
    try {
      doWrite(targetPath, content, {
        encoding: "utf8",
        ...(options?.fsync !== undefined ? { fsync: options.fsync } : {}),
        ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      });
      return;
    } catch (error) {
      if (attempt >= delays.length || !isRetryableRenameError(error)) {
        throw error;
      }
      sleepSyncMs(delays[attempt]!);
    }
  }
}

export function isTransientWindowsDeleteError(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32" || typeof error !== "object" || error === null) return false;
  const code = "code" in error && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
  if (code && ["EBUSY", "ENOTEMPTY", "EPERM"].includes(code)) return true;
  const message = "message" in error && typeof (error as { message?: unknown }).message === "string"
    ? (error as { message: string }).message
    : "";
  return /directory not empty|resource busy|operation not permitted/i.test(message);
}

type AsyncRmFn = (path: string, options: RmOptions) => Promise<void>;

function isPosixPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EACCES" || code === "EPERM";
}

export function isDirectCanonicalChildPath(
  candidatePath: string,
  parentRoot: string,
  isAllowedName: (name: string) => boolean,
): boolean {
  if (candidatePath === "" || /[\\/]+$/.test(candidatePath)) return false;
  if (/(?:^|[\\/])\.\.?(?:$|[\\/])/.test(candidatePath)) return false;
  const bodyAfterPrefix = candidatePath.replace(/^(?:\\\\\?\\UNC\\|\\\\\?\\|\\\\|\/\/)/i, "");
  if (/[\\/]{2,}/.test(bodyAfterPrefix)) return false;
  const base = basename(candidatePath);
  if (base === "" || base === "." || base === ".." || /[\\/]/.test(base) || !isAllowedName(base)) return false;
  const parent = dirname(candidatePath);
  if (normalizePathForComparison(parent) !== normalizePathForComparison(parentRoot)) return false;
  return normalizePathForComparison(candidatePath) === normalizePathForComparison(join(parentRoot, base));
}

function stripPosixTrailingSlashes(targetPath: string): string {
  if (targetPath === "") return "";
  if (/^\/+$/.test(targetPath)) return "/";
  return targetPath.replace(/\/+$/, "");
}

function hasTrailingDotSegment(strippedPath: string): boolean {
  return strippedPath === "." || strippedPath === ".." || /\/\.\.?$/.test(strippedPath);
}

function resolveSafePosixRemovePath(targetPath: string): string {
  const stripped = stripPosixTrailingSlashes(targetPath);
  if (stripped === "" || stripped === "/") return stripped;
  if (hasTrailingDotSegment(stripped)) {
    let anchor = stripped;
    while (hasTrailingDotSegment(anchor)) {
      anchor = stripPosixTrailingSlashes(anchor.replace(/(?:^|\/)\.\.?$/, ""));
    }
    if (anchor !== "" && anchor !== "/") {
      try {
        if (lstatSync(anchor).isSymbolicLink()) {
          throw createEloopError(targetPath, "refusing to follow symlink via dot path segment");
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ELOOP") throw err;
      }
    }
    const err = new Error(`refusing to remove dot path: ${targetPath}`) as NodeJS.ErrnoException;
    err.code = "EINVAL";
    throw err;
  }
  // POSIX lstat/rm dereference a leaf symlink when a trailing slash is present.
  if (stripped !== targetPath) {
    let st;
    try {
      st = lstatSync(stripped);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return stripped;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw createEloopError(targetPath, "refusing to follow symlink via trailing slash");
    }
    if (!st.isDirectory()) {
      const err = new Error(`not a directory: ${targetPath}`) as NodeJS.ErrnoException;
      err.code = "ENOTDIR";
      throw err;
    }
  }
  return stripped;
}

function repairPosixDirectoryPermissions(targetPath: string, signal?: AbortSignal): void {
  const ownUid = process.getuid?.();
  if (ownUid === undefined) return;
  const rootTarget = stripPosixTrailingSlashes(targetPath);
  if (rootTarget === "" || hasTrailingDotSegment(rootTarget)) return;
  const stack: string[] = [rootTarget];
  while (stack.length > 0) {
    signal?.throwIfAborted();
    const cur = stripPosixTrailingSlashes(stack.pop()!);
    if (cur === "" || hasTrailingDotSegment(cur)) continue;
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      continue;
    }
    // POSIX chmod follows symlinks, so verify via lstat before changing mode bits.
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== ownUid) continue;
    if ((st.mode & 0o700) !== 0o700) {
      try {
        chmodSync(cur, (st.mode & 0o777) | 0o700);
      } catch {
        continue;
      }
    }
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.isFile()) continue;
      stack.push(join(cur, entry.name));
    }
  }
}

/** Never pass maxRetries to async fs.rm because it multiplies retries at every directory level. */
export async function removeTreeWithRetry(
  targetPath: string,
  options?: {
    rm?: AsyncRmFn;
    signal?: AbortSignal;
    platform?: NodeJS.Platform;
    passDelaysMs?: readonly number[];
    whoLocks?: (path: string) => string;
    repairPosixPermissions?: boolean;
  },
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const rmFn = options?.rm ?? nodeAsyncRm;
  const passDelays = platform === "win32" ? (options?.passDelaysMs ?? WIN_REMOVE_PASS_DELAYS_MS) : [];
  const effectivePath =
    platform === "win32"
      ? toWin32NamespacedPath(targetPath, platform)
      : resolveSafePosixRemovePath(targetPath);
  let repairedPosix = false;

  for (let attempt = 0; ; attempt += 1) {
    options?.signal?.throwIfAborted();
    try {
      await rmFn(effectivePath, { recursive: true, force: true });
      return;
    } catch (error) {
      if (
        platform !== "win32" &&
        options?.repairPosixPermissions === true &&
        !repairedPosix &&
        isPosixPermissionError(error)
      ) {
        repairedPosix = true;
        repairPosixDirectoryPermissions(effectivePath, options.signal);
        continue;
      }
      if (attempt >= passDelays.length || !isTransientWindowsDeleteError(error, platform)) {
        if (platform === "win32") {
          const lockSummary =
            options?.whoLocks !== undefined
              ? options.whoLocks(targetPath)
              : formatWin32LockHolders(queryWin32WhoLocks(targetPath));
          if (lockSummary !== "" && error instanceof Error) {
            error.message = `${error.message}（占用进程：${lockSummary}）`;
          }
        }
        throw error;
      }
    }
    await delay(passDelays[attempt]!, undefined, { signal: options?.signal });
  }
}

export interface ManagedSkillCopyMeta {
  version: 1;
  canonicalPath: string;
  contentHash: string;
}

export function hashDirectoryContents(dirPath: string): string {
  const hash = createHash("sha256");
  const walk = (cur: string, relPrefix: string) => {
    const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === FUSA_MANAGED_COPY_MARKER) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        hash.update(`D:${rel}\0`);
        walk(full, rel);
      } else if (entry.isFile()) {
        hash.update(`F:${rel}\0`);
        hash.update(readFileSync(full));
        hash.update("\0");
      }
    }
  };
  if (existsSync(dirPath)) {
    walk(dirPath, "");
  }
  return hash.digest("hex");
}

export function readManagedSkillCopyMeta(entryPath: string): ManagedSkillCopyMeta | null {
  const markerPath = join(entryPath, FUSA_MANAGED_COPY_MARKER);
  try {
    const raw = JSON.parse(readFileSync(markerPath, "utf8")) as Partial<ManagedSkillCopyMeta>;
    if (
      raw.version === 1 &&
      typeof raw.canonicalPath === "string" &&
      typeof raw.contentHash === "string"
    ) {
      return { version: 1, canonicalPath: raw.canonicalPath, contentHash: raw.contentHash };
    }
    return null;
  } catch {
    return null;
  }
}

/** Remove the link or junction without deleting the target's contents. */
export function unlinkDirectoryLinkSync(linkPath: string): void {
  try {
    unlinkSync(linkPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    try {
      rmdirSync(linkPath);
    } catch (rmErr) {
      if ((rmErr as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
}

/** Windows uses NTFS junctions, which need no symlink privilege but require absolute targets. */
export function createDirectoryLinkOrManagedCopySync(
  targetValue: string,
  linkPath: string,
  options?: { platform?: NodeJS.Platform },
): "symlink" | "junction" | "managed_copy" {
  const platform = options?.platform ?? process.platform;
  mkdirSync(dirname(linkPath), { recursive: true });

  if (platform !== "win32") {
    symlinkSync(targetValue, linkPath, "dir");
    return "symlink";
  }

  const absTarget = resolve(dirname(linkPath), targetValue);
  if (!isUncNetworkPath(absTarget)) {
    try {
      symlinkSync(absTarget, linkPath, "junction");
      return "junction";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EXDEV" && code !== "EINVAL" && code !== "ENOTSUP") {
        throw err;
      }
    }
  }

  rmSync(linkPath, { recursive: true, force: true });
  cpSync(absTarget, linkPath, { recursive: true });
  const meta: ManagedSkillCopyMeta = {
    version: 1,
    canonicalPath: absTarget,
    contentHash: hashDirectoryContents(absTarget),
  };
  writeFileSync(join(linkPath, FUSA_MANAGED_COPY_MARKER), `${JSON.stringify(meta, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return "managed_copy";
}
