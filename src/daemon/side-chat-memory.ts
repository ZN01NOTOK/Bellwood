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
import { SESSION_TMP_ORPHAN_RETENTION_MS, SIDE_CHAT_MEMORY_DIR_PREFIX } from "../shared/limits.ts";
import { LOG_PREFIX } from "../shared/names.ts";
import { normalizePathForComparison, removeTreeWithRetry, renameSyncWithWindowsRetry } from "./platform/index.ts";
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
}

export interface SideChatMemorySweepResult {
  readonly removedPaths: readonly string[];
  readonly failedPaths: readonly string[];
}

export interface SideChatMemoryStore {
  readonly root: string;
  allocate(sessionId: SessionId): SideChatMemoryAllocation;
  get(sessionId: SessionId): string | null;
  remove(sessionId: SessionId, signal?: AbortSignal): Promise<boolean>;
  sweepOrphans(activeSessionIds: ReadonlySet<SessionId>, signal?: AbortSignal): Promise<SideChatMemorySweepResult>;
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

function isExistingManagedDir(dir: string, root: string): boolean {
  if (normalizePathForComparison(dirname(dir)) !== normalizePathForComparison(realpathOrSelf(root))) return false;
  if (!TOKEN_DIR_NAME.test(basename(dir))) return false;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    return normalizePathForComparison(realpathSync.native(dir)) === normalizePathForComparison(dir);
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

function lockRootListing(root: string, platform: NodeJS.Platform, log: (line: string) => void): void {
  if (platform === "win32") {
    if (process.platform !== "win32") return;
    try {
      // Non-inherited DENY ListDirectory (RD) blocks sibling discovery while Traverse allows opening known child paths.
      execFileSync(icaclsBinary(), [root, "/deny", "*S-1-1-0:(RD)"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: WIN_ICACLS_TIMEOUT_MS,
      });
    } catch (error) {
      log(`${LOG_PREFIX} 侧聊记忆根目录设置防列目录 ACL 失败（${root}）：${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }
  try {
    // Mode 0o100 (d--x------) denies readdir and writes while keeping path traversal into known 128-bit child directories.
    chmodSync(root, 0o100);
  } catch {
  }
}

function setPosixRootMode(root: string, mode: number, platform: NodeJS.Platform): void {
  if (platform === "win32") return;
  try {
    chmodSync(root, mode);
  } catch {
  }
}

function unlockWin32RootListing(root: string, platform: NodeJS.Platform): void {
  if (platform !== "win32" || process.platform !== "win32") return;
  try {
    execFileSync(icaclsBinary(), [root, "/remove:d", "*S-1-1-0"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: WIN_ICACLS_TIMEOUT_MS,
    });
  } catch {
  }
}

async function removeManagedChild(root: string, childPath: string, platform: NodeJS.Platform, log: (line: string) => void, signal?: AbortSignal): Promise<void> {
  if (!existsSync(childPath)) return;
  if (platform === "win32") {
    await removeTreeWithRetry(childPath, { signal });
    return;
  }
  // Empty child contents first while root stays 0o100, then unlink the child dir under 0o300 without ever adding +r.
  let names: string[];
  try {
    names = readdirSync(childPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw err;
  }
  for (const name of names) {
    await removeTreeWithRetry(join(childPath, name), { signal });
  }
  setPosixRootMode(root, 0o300, platform);
  try {
    rmdirSync(childPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      await removeTreeWithRetry(childPath, { signal });
    }
  } finally {
    lockRootListing(root, platform, log);
  }
}

function tryRemoveEmptyRoot(root: string): void {
  try {
    rmdirSync(root);
  } catch {
  }
}

export function createSideChatMemoryStore(options: SideChatMemoryStoreOptions): SideChatMemoryStore {
  const { ledgerFile, now = Date.now, log = () => {} } = options;
  const platform = options.platform ?? process.platform;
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

  return {
    root,

    allocate(sessionId) {
      if (!Number.isInteger(sessionId) || sessionId <= 0) {
        throw new Error(`Invalid sessionId for side-chat memory allocation: ${sessionId}`);
      }
      assertSafeRoot(root);
      const existing = entries.get(sessionId);
      if (existing !== undefined && isExistingManagedDir(existing.path, root)) {
        if (platform !== "win32") {
          lockRootListing(root, platform, log);
        } else if (!win32RootLocked) {
          lockRootListing(root, platform, log);
          win32RootLocked = true;
        }
        return { path: existing.path, created: false };
      }
      mkdirSync(tmpRoot, { recursive: true });
      const rootExisted = existsSync(root);
      if (!rootExisted) {
        mkdirSync(root, { mode: 0o700 });
        win32RootLocked = false;
      }
      const token = randomBytes(TOKEN_BYTES).toString("hex");
      const created = join(root, token);
      if (platform !== "win32") {
        setPosixRootMode(root, 0o300, platform);
        try {
          mkdirSync(created, { mode: 0o700 });
        } finally {
          lockRootListing(root, platform, log);
        }
      } else {
        mkdirSync(created, { mode: 0o700 });
        if (!win32RootLocked) {
          lockRootListing(root, platform, log);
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
        await removeManagedChild(root, entry.path, platform, log, signal);
        entries.delete(sessionId);
        persist();
        if (entries.size === 0) {
          tryRemoveEmptyRoot(root);
          if (!existsSync(root)) win32RootLocked = false;
        }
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
          const existed = existsSync(entry.path);
          if (existed) await removeManagedChild(root, entry.path, platform, log, signal);
          entries.delete(sid);
          if (existed) removedPaths.push(entry.path);
        } catch {
          failedPaths.push(entry.path);
        }
      }
      persist();

      if (!existsSync(root)) return { removedPaths, failedPaths };
      const cutoff = now() - SESSION_TMP_ORPHAN_RETENTION_MS;
      const ownUid = process.getuid?.();
      let names: string[];
      if (platform === "win32") unlockWin32RootListing(root, platform);
      else setPosixRootMode(root, 0o700, platform);
      try {
        names = readdirSync(root);
      } catch {
        return { removedPaths, failedPaths };
      } finally {
        lockRootListing(root, platform, log);
        if (platform === "win32") win32RootLocked = true;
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
          await removeManagedChild(root, candidate, platform, log, signal);
          removedPaths.push(candidate);
        } catch {
          failedPaths.push(candidate);
        }
      }

      if (activePaths.size === 0) {
        tryRemoveEmptyRoot(root);
        if (!existsSync(root)) win32RootLocked = false;
      }
      return { removedPaths, failedPaths };
    },

    listTracked() {
      return [...entries.values()];
    },
  };
}
