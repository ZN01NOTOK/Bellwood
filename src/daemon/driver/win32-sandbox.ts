// Windows fusa-run.exe argv construction and async NTFS ACL preparation for writable and read-only fallback Workers.
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { LRUCache } from "lru-cache";
import { WIN_PROTECTED_ROOTS_CACHE_MAX } from "../../shared/limits.ts";
import {
  DATA_DIR_READABLE_ENTRIES,
  RUN_DIR_READABLE_ENTRIES,
  SIDE_CHAT_MEMORY_DIR_PREFIX,
  prependMissingArgs,
  protectedRootsOf,
  type DataDirReadScope,
  type ReadonlyPolicy,
  type WorkerReadBoundary,
  type WriteScope,
} from "../../shared/index.ts";
import { withUnlockedWin32SideChatRoot } from "../side-chat-memory.ts";
import {
  WIN32_KEEP_AWAKE_BIN,
  allowWin32WorkerReadAcl,
  allowWin32WorkerWorktreeAcl,
  denyWin32WorkerReadAcl,
  ensureWin32ProtectedRootAcl,
  findWinHelperBinary,
  loadManagedWorktreeRoots,
  normalizePathForComparison,
} from "../platform/index.ts";
import type { OsSandboxWrapOptions, ReadonlySandboxInput, SpawnCommand } from "./write-scope.ts";

export const FUSA_RUN_EXE = WIN32_KEEP_AWAKE_BIN;

const win32DeniedRootCache = new LRUCache<string, string>({ max: WIN_PROTECTED_ROOTS_CACHE_MAX });

export function resetWin32DeniedRootCacheForTest(): void {
  win32DeniedRootCache.clear();
}

function win32DeniedRootStamp(stateDir: string, dirPath: string): string | null {
  try {
    const st = statSync(dirPath, { bigint: true });
    let sidStamp = "";
    try {
      const sidSt = statSync(join(stateDir, "win-sandbox-sids.json"), { bigint: true });
      sidStamp = `${sidSt.ino}:${sidSt.mtimeNs}:${sidSt.size}`;
    } catch {
    }
    return `${st.dev}:${st.ino}:${st.birthtimeNs}\0${sidStamp}`;
  } catch {
    return null;
  }
}

export async function applyWin32DeniedRootAcl(
  stateDir: string,
  denied: string,
  options?: { env?: Record<string, string | undefined> },
): Promise<void> {
  const apply = async () => {
    await ensureWin32ProtectedRootAcl(stateDir, denied, { env: options?.env });
    await denyWin32WorkerReadAcl(stateDir, denied, { env: options?.env });
  };
  if (process.platform === "win32" && basename(denied).startsWith(SIDE_CHAT_MEMORY_DIR_PREFIX)) {
    const key = `${normalizePathForComparison(stateDir)}\0${normalizePathForComparison(denied)}`;
    const stamp = win32DeniedRootStamp(stateDir, denied);
    if (stamp !== null && win32DeniedRootCache.get(key) === stamp) return;
    // SetNamedSecurityInfoW silently skips propagating inherited ACEs to existing children while DENY RD blocks listing the parent.
    let listable = true;
    try {
      readdirSync(denied);
    } catch {
      listable = false;
    }
    if (listable) await apply();
    else await withUnlockedWin32SideChatRoot(denied, apply);
    const afterStamp = win32DeniedRootStamp(stateDir, denied);
    if (afterStamp !== null) win32DeniedRootCache.set(key, afterStamp);
    return;
  }
  await apply();
}

function sharedReadablePaths(scope: DataDirReadScope): string[] {
  return [
    ...DATA_DIR_READABLE_ENTRIES.map((entry) => join(scope.dataDir, entry)),
    ...RUN_DIR_READABLE_ENTRIES.map((entry) => join(scope.dataDir, "run", entry)),
  ];
}

function sessionReadablePaths(scope: DataDirReadScope): string[] {
  const shared = sharedReadablePaths(scope).map(normalizePathForComparison);
  return scope.readable.filter((p) => !shared.includes(normalizePathForComparison(p)));
}

function win32ReaderKeyOf(scope: DataDirReadScope | undefined): string | null {
  if (scope === undefined) return null;
  const launchRoot = normalizePathForComparison(join(scope.dataDir, "state", "launch"));
  for (const p of scope.readable) {
    const normalized = normalizePathForComparison(p);
    const slash = normalized.lastIndexOf("/");
    if (slash < 0) continue;
    if (normalized.slice(0, slash) === launchRoot) {
      const key = normalized.slice(slash + 1);
      if (/^[A-Za-z0-9_-]{1,40}$/.test(key)) return key;
    }
  }
  return null;
}

function inferWin32WorkerId(scope: WriteScope, options?: OsSandboxWrapOptions): string {
  if (options?.workerId && options.workerId.trim() !== "") return options.workerId.trim();
  const firstWritable = scope.writableDirs[0];
  if (firstWritable) {
    const tail = basename(firstWritable.replace(/[\\/]+$/, ""));
    if (/^[A-Za-z0-9_-]{1,64}$/.test(tail)) return tail;
  }
  return "main";
}

/** The restricted-token fallback's read grants: the Worker read boundary, else the input's own read boundary (watch commands). */
export function fallbackReadBoundaryOf(input: ReadonlySandboxInput): WorkerReadBoundary | undefined {
  if (input.workerReadBoundary) return input.workerReadBoundary;
  if (!input.dataDirScope) return undefined;
  return { readScope: input.dataDirScope, ...(input.isolatedReadDir ? { isolatedReadDir: input.isolatedReadDir } : {}) };
}

export function inferStateDirFromReadonlyInput(input: ReadonlySandboxInput, options?: OsSandboxWrapOptions): string {
  if (options?.stateDir) return options.stateDir;
  if (input.stateDir) return input.stateDir;
  const acl = fallbackReadBoundaryOf(input);
  if (acl) return join(acl.readScope.dataDir, "state");
  return join(input.tmpDir, ".fusa-state");
}

export function win32WorkerSandboxArgs(
  base: SpawnCommand,
  scope: WriteScope,
  options?: OsSandboxWrapOptions,
): SpawnCommand {
  const helper =
    options?.winHelperPath ??
    findWinHelperBinary("fusa-run.exe", { env: options?.env }) ??
    FUSA_RUN_EXE;
  const stateDir = options?.stateDir ?? join(scope.dataDir, "state");
  const workerId = inferWin32WorkerId(scope, options);
  const reader = win32ReaderKeyOf(scope.readScope);
  const ownSandboxOffArgs = options?.ownSandboxOffArgs ?? [];

  return {
    command: helper,
    args: [
      "--sandbox",
      "worker",
      "--state-dir",
      stateDir,
      "--worker",
      workerId,
      ...(reader === null ? [] : ["--reader", reader]),
      "--",
      base.command,
      ...prependMissingArgs(ownSandboxOffArgs, base.args),
    ],
  };
}

export interface OsSandboxLaunchPrep {
  dataDir: string;
  stateDir: string;
  writeScope: WriteScope | null;
  readonly: ReadonlyPolicy | undefined;
}

/** Prepare sandbox state asynchronously before spawn; the wrap functions only build argv and never touch the filesystem. */
export async function prepareOsSandboxForLaunch(
  input: OsSandboxLaunchPrep,
  platform: NodeJS.Platform = process.platform,
  options?: { env?: Record<string, string | undefined> },
): Promise<void> {
  if (platform !== "win32") return;
  const { stateDir, writeScope } = input;
  if (writeScope === null && input.readonly === undefined) return;
  const roots = writeScope !== null
    ? protectedRootsOf(writeScope)
    : [input.dataDir, ...(input.readonly?.protectedRoots ?? []), ...loadManagedWorktreeRoots(stateDir, join(input.dataDir, "worktrees"))];
  const seen = new Set<string>();
  for (const root of roots) {
    const key = normalizePathForComparison(root);
    if (seen.has(key) || !existsSync(root)) continue;
    seen.add(key);
    await ensureWin32ProtectedRootAcl(stateDir, root, { env: options?.env });
  }
  const readScope = writeScope?.readScope ?? input.readonly?.workerReadBoundary?.readScope;
  if (readScope !== undefined && existsSync(readScope.dataDir)) {
    await denyWin32WorkerReadAcl(stateDir, readScope.dataDir, { env: options?.env });
    for (const p of sharedReadablePaths(readScope)) {
      if (existsSync(p)) await allowWin32WorkerReadAcl(stateDir, p, { env: options?.env });
    }
    const reader = win32ReaderKeyOf(readScope);
    if (reader !== null) {
      for (const p of sessionReadablePaths(readScope)) {
        if (existsSync(p)) await allowWin32WorkerReadAcl(stateDir, p, { reader, env: options?.env });
      }
    }
  }
  const deniedRoots = writeScope?.deniedRoots ?? [];
  for (const denied of deniedRoots) {
    if (!existsSync(denied)) continue;
    await applyWin32DeniedRootAcl(stateDir, denied, { env: options?.env });
  }
  const isolatedReadDir = writeScope?.isolatedReadDir ?? input.readonly?.workerReadBoundary?.isolatedReadDir;
  if (isolatedReadDir !== undefined) {
    const isoRoot = isolatedReadDir.root;
    const alreadyDenied = deniedRoots.some(
      (d) => normalizePathForComparison(d) === normalizePathForComparison(isoRoot),
    );
    if (!alreadyDenied && existsSync(isoRoot)) {
      await applyWin32DeniedRootAcl(stateDir, isoRoot, { env: options?.env });
    }
    if (isolatedReadDir.allow !== undefined && existsSync(isolatedReadDir.allow)) {
      const reader = win32ReaderKeyOf(readScope);
      if (reader !== null) {
        await allowWin32WorkerReadAcl(stateDir, isolatedReadDir.allow, { reader, env: options?.env });
      }
    }
  }
  if (writeScope === null) return;
  const workerId = inferWin32WorkerId(writeScope);
  for (const dir of writeScope.writableDirs) await allowWin32WorkerWorktreeAcl(stateDir, workerId, dir, { env: options?.env });
}
