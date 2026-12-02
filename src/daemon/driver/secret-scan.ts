import type { Dirent } from "node:fs";
import { opendir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  SECRET_SCAN_CONCURRENCY,
  SECRET_SCAN_DIR_BUFFER_SIZE,
  SECRET_SCAN_MAX_ENTRIES,
  SECRET_SCAN_MAX_MATCHES,
  SECRET_SCAN_MAX_MS,
} from "../../shared/limits.ts";
import { DriverError, secretGlobRegex } from "../../shared/index.ts";

export { SECRET_SCAN_MAX_ENTRIES, SECRET_SCAN_MAX_MATCHES, SECRET_SCAN_MAX_MS } from "../../shared/limits.ts";

/** Seatbelt enforces secretGlobs via kernel regex; bwrap and MXC require pre-expanded concrete paths. */
export function readonlySandboxNeedsSecretScan(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "darwin";
}

type SecretScanFailureReason = "timeout" | "max_entries" | "max_matches" | "io_error";

export class SecretScanError extends DriverError {
  readonly scanReason: SecretScanFailureReason;
  readonly errnoCode?: string;
  constructor(scanReason: SecretScanFailureReason, detail: string, errnoCode?: string) {
    super("spawn_failed", detail);
    this.name = "SecretScanError";
    this.scanReason = scanReason;
    if (errnoCode !== undefined) this.errnoCode = errnoCode;
  }
}

/** Skip VCS, dependency and build directories to keep scans bounded. */
const SECRET_SCAN_SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".pnpm-store",
  "target",
  ".venv",
  "venv",
  "vendor",
  "__pycache__",
  ".tox",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".parcel-cache",
  ".gradle",
  ".cargo",
  ".dart_tool",
  "Pods",
  "DerivedData",
  ".terraform",
  ".codegraph",
]);

export interface SecretScanLimits {
  maxEntries?: number;
  maxMs?: number;
  maxMatches?: number;
  concurrency?: number;
  now?: () => number;
  openDir?: (dir: string) => Promise<AsyncIterable<Dirent>>;
}

async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

async function statIs(path: string, kind: "file" | "directory"): Promise<boolean> {
  try {
    const st = await stat(path);
    return kind === "file" ? st.isFile() : st.isDirectory();
  } catch {
    return false;
  }
}

export async function scanSecretGlobs(
  roots: readonly string[],
  globs: readonly string[],
  limits?: SecretScanLimits,
): Promise<string[]> {
  if (roots.length === 0 || globs.length === 0) return [];
  const maxEntries = limits?.maxEntries ?? SECRET_SCAN_MAX_ENTRIES;
  const maxMs = limits?.maxMs ?? SECRET_SCAN_MAX_MS;
  const maxMatches = limits?.maxMatches ?? SECRET_SCAN_MAX_MATCHES;
  const concurrency = Math.max(1, limits?.concurrency ?? SECRET_SCAN_CONCURRENCY);
  const now = limits?.now ?? Date.now;
  const openDir = limits?.openDir ?? ((dir: string) => opendir(dir, { bufferSize: SECRET_SCAN_DIR_BUFFER_SIZE }));

  const matcher = new RegExp(globs.map((g) => `(?:${secretGlobRegex(g)})`).join("|"));
  const uniqueRoots: string[] = [];
  const seenRoots = new Set<string>();
  for (const r of roots) {
    const real = await realpathOrNull(r);
    if (real === null || seenRoots.has(real) || !(await statIs(real, "directory"))) continue;
    seenRoots.add(real);
    uniqueRoots.push(real);
  }
  if (uniqueRoots.length === 0) return [];

  const startAt = now();
  let entriesVisited = 0;
  const matched = new Set<string>();
  const checkTime = (root: string) => {
    if (now() - startAt > maxMs) {
      throw new SecretScanError("timeout", `只读沙箱扫描敏感文件耗时超限（超过 ${maxMs} ms，目录 ${root}）`);
    }
  };
  const match = (path: string, root: string) => {
    matched.add(path);
    if (matched.size > maxMatches) {
      throw new SecretScanError("max_matches", `只读沙箱扫描敏感文件超出命中数量上限（超过 ${maxMatches} 个，目录 ${root}）`);
    }
  };
  const listFailed = (dir: string, error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    return new SecretScanError("io_error", `只读沙箱扫描敏感文件出错（列不出 ${dir}：${code ?? String(error)}）`, code);
  };

  const stack: Array<{ dir: string; root: string }> = [...uniqueRoots].reverse().map((root) => ({ dir: root, root }));
  let active = 0;
  const abort: { error: Error | null } = { error: null };
  const waiters: Array<() => void> = [];
  const wakeAll = () => {
    while (waiters.length > 0) waiters.pop()!();
  };
  const wakeOne = () => {
    waiters.pop()?.();
  };

  const scanDir = async (dir: string, root: string): Promise<void> => {
    checkTime(root);
    let entries: AsyncIterable<Dirent>;
    try {
      entries = await openDir(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return;
      if (code === "EACCES" || code === "EPERM") {
        match(dir, root);
        return;
      }
      throw listFailed(dir, error);
    }
    if (abort.error !== null) {
      const closable = entries as { close?: () => Promise<void> };
      if (typeof closable.close === "function") await closable.close().catch(() => {});
      return;
    }
    try {
      for await (const entry of entries) {
        if (abort.error !== null) break;
        entriesVisited++;
        if (entriesVisited > maxEntries) {
          throw new SecretScanError("max_entries", `只读沙箱扫描敏感文件超出目录项上限（超过 ${maxEntries} 项，目录 ${root}）`);
        }
        checkTime(root);
        if (entry.isDirectory()) {
          // Dirent.isDirectory() is false for symlinks, so symlinked directories are never followed.
          if (!SECRET_SCAN_SKIP_DIRS.has(entry.name)) {
            stack.push({ dir: join(dir, entry.name), root });
            wakeOne();
          }
          continue;
        }
        if (!matcher.test(`/${entry.name}`)) continue;
        const fullPath = join(dir, entry.name);
        if (entry.isSymbolicLink() && !(await statIs(fullPath, "file"))) continue;
        if (abort.error !== null) break;
        match((await realpathOrNull(fullPath)) ?? fullPath, root);
      }
    } catch (error) {
      throw error instanceof DriverError ? error : listFailed(dir, error);
    }
  };

  const worker = async (): Promise<void> => {
    while (abort.error === null) {
      const next = stack.pop();
      if (next === undefined) {
        if (active === 0) break;
        await new Promise<void>((resolve) => waiters.push(resolve));
        continue;
      }
      active++;
      try {
        await scanDir(next.dir, next.root);
      } catch (error) {
        abort.error ??= error instanceof Error ? error : new Error(String(error));
        wakeAll();
      } finally {
        active--;
        if (active === 0 && stack.length === 0) wakeAll();
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, worker));
  if (abort.error !== null) throw abort.error;
  return [...matched].sort();
}
