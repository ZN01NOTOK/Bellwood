// Invariant: side-chat memory snapshots live in 128-bit random per-session dirs inside a non-listable per-daemon root outside <dataDir>/state, persisted in state/side-chat-memory.json so turns and restarts keep the same path and exits or orphan sweeps clean them up.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SessionId } from "../shared/domain.ts";
import { DriverError } from "../shared/index.ts";
import { SESSION_TMP_ORPHAN_RETENTION_MS, SIDE_CHAT_MEMORY_DIR_PREFIX } from "../shared/limits.ts";
import { LOG_PREFIX } from "../shared/names.ts";
import { isDirectCanonicalChildPath, normalizePathForComparison, removeTreeWithRetry, renameSyncWithWindowsRetry } from "./platform/index.ts";
import { dataDirOwnerId, realpathOrSelf, shortOsTmpRoot } from "./session-tmp-paths.ts";

export interface SideChatMemoryEntry {
  readonly sessionId: SessionId;
  readonly path: string;
  readonly createdAt: number;
}

export interface SideChatMemoryAllocation {
  readonly path: string;
  readonly created: boolean;
}

export interface SideChatMemoryStoreOptions {
  readonly ledgerFile: string;
  readonly tmpRoot?: string;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  readonly platform?: NodeJS.Platform;
  readonly lockListing?: (root: string) => void;
}

export interface SideChatMemorySweepResult {
  readonly removedPaths: readonly string[];
  readonly failedPaths: readonly string[];
}

export interface SideChatMemoryStore {
  readonly root: string;
  ensureRoot(options?: { readonly lock?: boolean }): string;
  allocate(sessionId: SessionId): SideChatMemoryAllocation;
  get(sessionId: SessionId): string | null;
  remove(sessionId: SessionId, signal?: AbortSignal): Promise<boolean>;
  sweepOrphans(activeSessionIds: ReadonlySet<SessionId>, signal?: AbortSignal): Promise<SideChatMemorySweepResult>;
  cleanupEmptyRoot(): boolean;
  listTracked(): SideChatMemoryEntry[];
}

const TOKEN_BYTES = 16;
const TOKEN_DIR_NAME = /^[0-9a-f]{32}$/;
const WIN_ICACLS_TIMEOUT_MS = 5_000;

export function sideChatMemoryRootPath(stateDir: string, options?: { tmpRoot?: string; platform?: NodeJS.Platform }): string {
  const tmpRoot = realpathOrSelf(options?.tmpRoot ?? shortOsTmpRoot({ platform: options?.platform }));
  return join(tmpRoot, `${SIDE_CHAT_MEMORY_DIR_PREFIX}${dataDirOwnerId(stateDir)}`);
}

function isValidEntry(value: unknown): value is SideChatMemoryEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    Number.isInteger(e.sessionId) &&
    (e.sessionId as number) > 0 &&
    typeof e.path === "string" &&
    e.path !== "" &&
    typeof e.createdAt === "number" &&
    Number.isFinite(e.createdAt)
  );
}

function readEntries(file: string): Map<SessionId, SideChatMemoryEntry> {
  const map = new Map<SessionId, SideChatMemoryEntry>();
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries?: unknown };
    if (!Array.isArray(parsed.entries)) return map;
    for (const item of parsed.entries) {
      if (isValidEntry(item)) map.set(item.sessionId, item);
    }
  } catch {
  }
  return map;
}

function isExistingManagedDir(dir: string, root: string, platform: NodeJS.Platform): boolean {
  const realRoot = realpathOrSelf(root);
  if (!isDirectCanonicalChildPath(dir, realRoot, (name) => TOKEN_DIR_NAME.test(name))) return false;
  try {
    const st = lstatSync(dir);
    const ownUid = process.getuid?.();
    if (st.isSymbolicLink() || !st.isDirectory() || (platform !== "win32" && ownUid !== undefined && st.uid !== ownUid)) {
      return false;
    }
    return normalizePathForComparison(realpathSync.native(dir)) === normalizePathForComparison(join(realRoot, basename(dir)));
  } catch {
    return false;
  }
}

function icaclsBinary(): string {
  const sysRoot = process.env.SystemRoot;
  if (sysRoot) {
    const candidate = join(sysRoot, "System32", "icacls.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "icacls";
}

function assertSafeRoot(root: string): void {
  try {
    const st = lstatSync(root);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Unexpected symlink or file at side-chat memory root: ${root}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

function isRealRootDir(root: string): boolean {
  try {
    const st = lstatSync(root);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function defaultLockRootListing(root: string, platform: NodeJS.Platform): void {
  if (platform === "win32") {
    if (process.platform !== "win32") return;
    // Non-inherited DENY ListDirectory (RD) blocks sibling discovery while Traverse allows opening known child paths.
    execFileSync(icaclsBinary(), [root, "/deny", "*S-1-1-0:(RD)"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: WIN_ICACLS_TIMEOUT_MS,
    });
    return;
  }
  // Mode 0o100 (d--x------) denies readdir and writes while keeping path traversal into known 128-bit child directories.
  chmodSync(root, 0o100);
}

function lockRootOrThrow(root: string, lockFn: (dir: string) => void): void {
  try {
    lockFn(root);
  } catch (error) {
    throw new DriverError(
      "spawn_failed",
      `侧聊记忆根目录防列目录锁定失败（${root}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function tryRelockRoot(root: string, lockFn: (dir: string) => void, log: (line: string) => void): boolean {
  try {
    lockFn(root);
    return true;
  } catch (error) {
    log(`${LOG_PREFIX} 侧聊记忆根目录重新锁定失败（${root}）：${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function setPosixRootMode(root: string, mode: number, platform: NodeJS.Platform): void {
  if (platform === "win32") return;
  chmodSync(root, mode);
}

function unlockWin32RootListing(root: string, platform: NodeJS.Platform): void {
  if (platform !== "win32" || process.platform !== "win32") return;
  execFileSync(icaclsBinary(), [root, "/remove:d", "*S-1-1-0"], {
    stdio: "ignore",
    windowsHide: true,
    timeout: WIN_ICACLS_TIMEOUT_MS,
  });
}

export async function withUnlockedWin32SideChatRoot<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  if (process.platform !== "win32" || !basename(dir).startsWith(SIDE_CHAT_MEMORY_DIR_PREFIX)) {
    return fn();
  }
  unlockWin32RootListing(dir, "win32");
  try {
    return await fn();
  } finally {
    lockRootOrThrow(dir, (target) => defaultLockRootListing(target, "win32"));
  }
}

async function removeManagedChild(
  root: string,
  childPath: string,
  platform: NodeJS.Platform,
  lockFn: (dir: string) => void,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  assertSafeRoot(root);
  const realRoot = realpathOrSelf(root);
  if (!isDirectCanonicalChildPath(childPath, realRoot, (name) => TOKEN_DIR_NAME.test(name))) {
    throw new Error(`Refusing to remove unmanaged side-chat memory path: ${childPath}`);
  }
  let st;
  try {
    st = lstatSync(childPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
  const ownUid = process.getuid?.();
  if (st.isSymbolicLink() || !st.isDirectory() || (platform !== "win32" && ownUid !== undefined && st.uid !== ownUid)) {
    throw new Error(`Refusing to remove non-owned or symlinked side-chat memory path: ${childPath}`);
  }
  let realChild: string;
  try {
    realChild = realpathSync.native(childPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
  if (normalizePathForComparison(realChild) !== normalizePathForComparison(join(realRoot, basename(childPath)))) {
    throw new Error(`Refusing to remove non-owned or symlinked side-chat memory path: ${childPath}`);
  }
  if (platform === "win32") {
    await removeTreeWithRetry(childPath, { signal });
    return true;
  }
  // Empty child contents first while root stays 0o100, then unlink the child dir under 0o300 without ever adding +r.
  if ((st.mode & 0o700) !== 0o700) {
    try {
      chmodSync(childPath, (st.mode & 0o777) | 0o700);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      throw err;
    }
  }
  let names: string[];
  try {
    names = readdirSync(childPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
  for (const name of names) {
    await removeTreeWithRetry(join(childPath, name), { signal, platform, repairPosixPermissions: true });
  }
  setPosixRootMode(root, 0o300, platform);
  try {
    rmdirSync(childPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      await removeTreeWithRetry(childPath, { signal, platform, repairPosixPermissions: true });
    }
  } finally {
    tryRelockRoot(root, lockFn, log);
  }
  return true;
}

function tryRemoveEmptyRoot(root: string): boolean {
  try {
    rmdirSync(root);
    return true;
  } catch {
    return !existsSync(root);
  }
}

export function createSideChatMemoryStore(options: SideChatMemoryStoreOptions): SideChatMemoryStore {
  const { ledgerFile, now = Date.now, log = () => {} } = options;
  const platform = options.platform ?? process.platform;
  const lockFn = options.lockListing ?? ((dir: string) => defaultLockRootListing(dir, platform));
  const tmpRoot = realpathOrSelf(options.tmpRoot ?? shortOsTmpRoot({ platform }));
  const root = sideChatMemoryRootPath(dirname(ledgerFile), { tmpRoot, platform });
  const entries = readEntries(ledgerFile);
  let win32RootLocked = false;

  const persist = () => {
    const tmp = `${ledgerFile}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(ledgerFile), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify({ version: 1, entries: [...entries.values()] }), { mode: 0o600 });
      renameSyncWithWindowsRetry(tmp, ledgerFile);
    } catch (error) {
      rmSync(tmp, { force: true });
      log(`${LOG_PREFIX} 侧聊记忆目录账本写不进 ${ledgerFile}：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const ensureRootLocked = (lock = true): string => {
    assertSafeRoot(root);
    mkdirSync(tmpRoot, { recursive: true });
    if (!existsSync(root)) {
      mkdirSync(root, { mode: platform === "win32" ? 0o700 : 0o300 });
      win32RootLocked = false;
    }
    if (lock) {
      if (platform !== "win32") {
        lockRootOrThrow(root, lockFn);
      } else if (!win32RootLocked) {
        lockRootOrThrow(root, lockFn);
        win32RootLocked = true;
      }
    }
    return realpathSync.native(root);
  };

  return {
    root,

    ensureRoot(opts) {
      return ensureRootLocked(opts?.lock !== false);
    },

    allocate(sessionId) {
      if (!Number.isInteger(sessionId) || sessionId <= 0) {
        throw new Error(`Invalid sessionId for side-chat memory allocation: ${sessionId}`);
      }
      assertSafeRoot(root);
      const existing = entries.get(sessionId);
      if (existing !== undefined && isExistingManagedDir(existing.path, root, platform)) {
        ensureRootLocked();
        return { path: existing.path, created: false };
      }
      mkdirSync(tmpRoot, { recursive: true });
      if (!existsSync(root)) {
        mkdirSync(root, { mode: platform === "win32" ? 0o700 : 0o300 });
        win32RootLocked = false;
      }
      const token = randomBytes(TOKEN_BYTES).toString("hex");
      const created = join(root, token);
      if (platform !== "win32") {
        setPosixRootMode(root, 0o300, platform);
        try {
          mkdirSync(created, { mode: 0o700 });
        } finally {
          lockRootOrThrow(root, lockFn);
        }
      } else {
        mkdirSync(created, { mode: 0o700 });
        if (!win32RootLocked) {
          lockRootOrThrow(root, lockFn);
          win32RootLocked = true;
        }
      }
      const real = realpathSync.native(created);
      if (normalizePathForComparison(dirname(real)) !== normalizePathForComparison(realpathSync.native(root))) {
        throw new Error("Unexpected symlink in side-chat memory directory");
      }
      entries.set(sessionId, { sessionId, path: real, createdAt: now() });
      persist();
      return { path: real, created: true };
    },

    get(sessionId) {
      return entries.get(sessionId)?.path ?? null;
    },

    async remove(sessionId, signal) {
      const entry = entries.get(sessionId);
      if (entry === undefined) return false;
      try {
        await removeManagedChild(root, entry.path, platform, lockFn, log, signal);
        if (entries.get(sessionId) === entry) entries.delete(sessionId);
        persist();
        return true;
      } catch (error) {
        log(`${LOG_PREFIX} 清理侧聊会话 ${sessionId} 记忆副本失败（${entry.path}）：${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },

    async sweepOrphans(activeSessionIds, signal) {
      const removedPaths: string[] = [];
      const failedPaths: string[] = [];
      const activePaths = new Set<string>();
      for (const [sid, entry] of [...entries]) {
        if (activeSessionIds.has(sid)) {
          activePaths.add(normalizePathForComparison(entry.path));
          continue;
        }
        try {
          const existed = await removeManagedChild(root, entry.path, platform, lockFn, log, signal);
          if (entries.get(sid) === entry) entries.delete(sid);
          if (existed) removedPaths.push(entry.path);
        } catch {
          failedPaths.push(entry.path);
        }
      }
      persist();

      if (!isRealRootDir(root)) return { removedPaths, failedPaths };
      const cutoff = now() - SESSION_TMP_ORPHAN_RETENTION_MS;
      const ownUid = process.getuid?.();
      let names: string[];
      try {
        if (platform === "win32") unlockWin32RootListing(root, platform);
        else setPosixRootMode(root, 0o500, platform);
        names = readdirSync(root);
      } catch {
        return { removedPaths, failedPaths };
      } finally {
        win32RootLocked = tryRelockRoot(root, lockFn, log) && platform === "win32";
      }

      for (const name of names) {
        if (!TOKEN_DIR_NAME.test(name)) continue;
        const candidate = join(root, name);
        if (activePaths.has(normalizePathForComparison(candidate))) continue;
        let st;
        try {
          st = lstatSync(candidate);
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (ownUid !== undefined && st.uid !== ownUid) continue;
        if (st.mtimeMs > cutoff) continue;
        try {
          const existed = await removeManagedChild(root, candidate, platform, lockFn, log, signal);
          if (existed) removedPaths.push(candidate);
        } catch {
          failedPaths.push(candidate);
        }
      }

      return { removedPaths, failedPaths };
    },

    cleanupEmptyRoot() {
      if (entries.size > 0 || !isRealRootDir(root)) return !existsSync(root);
      const removed = tryRemoveEmptyRoot(root);
      if (removed) win32RootLocked = false;
      return removed;
    },

    listTracked() {
      return [...entries.values()];
    },
  };
}
