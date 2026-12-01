import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, opendirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, posix, win32 } from "node:path";
import { NPX_CACHE_SCAN_MAX_ENTRIES, NPX_MANIFEST_MAX_BYTES } from "../../shared/limits.ts";
import { openRegularFileNoFollowSync } from "../platform/win32/fs-safe.ts";
import { mergePathPrependedEnv } from "../platform/win32/spawn-resolution.ts";
import { resolveCmdShimNode } from "../platform/win32/windows-cmd-shim-resolution.ts";
import { isPathInsideOrEqual, normalizePathForComparison } from "../platform/win32/path-key.ts";
import type { CachedNpxFallbackReason, CachedNpxResolution, ReadonlyCacheDirsInput, ResolveCachedNpxInput } from "./sandbox-runtime.ts";

export function standardCaches(home: string, platform: NodeJS.Platform): string[] {
  const p = platform === "win32" || /^[A-Za-z]:/.test(home) ? win32 : posix;
  return [
    p.join(home, ".cache"),
    ...(platform === "darwin" ? [p.join(home, "Library", "Caches")] : []),
    p.join(home, ".npm"),
  ];
}

export function isNpxCommand(command: string): boolean {
  return /^npx(?:\.cmd)?$/i.test(command);
}

function envKeys(env: Readonly<Record<string, string | undefined>>, name: string): string[] {
  return Object.keys(env).filter(key => key.toLowerCase() === name.toLowerCase());
}

export function npmCacheOverrides(env: Readonly<Record<string, string | undefined>>, cache: string): Record<string, string> {
  const overrides: Record<string, string> = {};
  for (const key of envKeys(env, "npm_config_cache")) overrides[key] = cache;
  return { ...overrides, npm_config_cache: cache };
}

export function configuredNpmCaches(env: Readonly<Record<string, string | undefined>>): string[] {
  return envKeys(env, "npm_config_cache").map(key => env[key]).filter((dir): dir is string => !!dir);
}

export function ambiguousEnv(env: Readonly<Record<string, string>>): boolean {
  const seen = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    const prior = seen.get(key.toLowerCase());
    if (prior !== undefined && prior !== value) return true;
    seen.set(key.toLowerCase(), value);
  }
  return false;
}

export function defaultNpmCache(home: string, env: NodeJS.ProcessEnv, platform = process.platform): string {
  return platform === "win32"
    ? win32.join(env.LOCALAPPDATA || win32.join(home, "AppData", "Local"), "npm-cache")
    : join(home, ".npm");
}

export function cachedNpxLaunch(cached: Extract<CachedNpxResolution, { kind: "resolved" }>, env: NodeJS.ProcessEnv) {
  const binDir = join(cached.cacheDir, "node_modules", ".bin");
  const launchEnv = mergePathPrependedEnv(env, binDir, env.PATH);
  if (process.platform !== "win32" || cached.executable.toLowerCase().endsWith(".exe")) {
    return { command: cached.executable, args: [...cached.args], env: launchEnv };
  }
  // npm's .cmd shim starts the node it finds next to it or on PATH, which need not be Bellwood's.
  const node = resolveCmdShimNode(binDir, launchEnv);
  return node ? { command: node, args: [cached.executable, ...cached.args], env: launchEnv } : undefined;
}

export function safeCachePath(path: string, input: ReadonlyCacheDirsInput): boolean {
  const platform = input.platform ?? process.platform;
  const p = platform === "win32" || /^[A-Za-z]:/.test(path) ? win32 : posix;
  if (!p.isAbsolute(path) || p.normalize(path) !== path || p.parse(path).root === path) return false;
  const denied = [...input.protectedRoots ?? [], ...input.secretPaths ?? []];
  const overlap = (a: string, b: string) => isPathInsideOrEqual(a, b) || isPathInsideOrEqual(b, a);
  if (denied.some(root => overlap(path, root))) return false;
  if ((platform === "win32") !== (process.platform === "win32")) return true;
  // Even a missing leaf can have an existing symlink ancestor.
  for (let dir = path; dir !== dirname(dir); dir = dirname(dir)) {
    try {
      if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
      return normalizePathForComparison(realpathSync.native(dir)) === normalizePathForComparison(dir);
    } catch {
      return false;
    }
  }
  return true;
}

export function boundedJson(file: string, maxBytes: number): Record<string, unknown> | undefined {
  try {
    const fd = openRegularFileNoFollowSync(file, { nonBlock: true });
    try {
      const stat = fstatSync(fd);
      if (stat.size > maxBytes || stat.nlink !== 1) return undefined;
      const buf = Buffer.alloc(stat.size + 1);
      let used = 0;
      while (used < buf.length) {
        const bytes = readSync(fd, buf, used, buf.length - used, null);
        if (!bytes) break;
        used += bytes;
      }
      if (used !== stat.size) return undefined;
      const obj: unknown = JSON.parse(buf.toString("utf8", 0, used));
      if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj as Record<string, unknown>;
    } finally {
      closeSync(fd);
    }
  } catch {}
  return undefined;
}

const fallback = (reason: CachedNpxFallbackReason): CachedNpxResolution => ({ kind: "fallback", reason });

function localShadow(cwd: string, name: string): boolean {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const file = join(dir, "node_modules", ".bin", name);
    if (existsSync(file) || (process.platform === "win32" && existsSync(file + ".cmd"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

function resolveEntry(dir: string, pkg: string, spec: string, input: ResolveCachedNpxInput): CachedNpxResolution {
  const modules = join(dir, "node_modules");
  const pkgDir = join(modules, pkg);
  if (!safeCachePath(pkgDir, input)) return fallback("unsafe_target");
  const manifest = boundedJson(join(dir, "package.json"), NPX_MANIFEST_MAX_BYTES);
  const meta = manifest?._npx as { packages?: unknown } | undefined;
  if (!Array.isArray(meta?.packages) || meta.packages.length !== 1 || meta.packages[0] !== spec) return fallback("cache_miss");
  const data = boundedJson(join(pkgDir, "package.json"), NPX_MANIFEST_MAX_BYTES);
  if (!data || data.name !== pkg) return fallback("cache_miss");
  const bin = data.bin;
  const name = basename(pkg);
  let key = name;
  if (typeof bin !== "string") {
    if (!bin || typeof bin !== "object" || Array.isArray(bin)) return fallback("ambiguous_bin");
    if (!Object.hasOwn(bin, name)) {
      const keys = Object.keys(bin);
      if (!keys.length || new Set(Object.values(bin)).size !== 1) return fallback("ambiguous_bin");
      key = keys[0]!;
    }
  }
  if (!/^[\w@-][\w.-]*$/.test(key)) return fallback("unsafe_target");
  if (localShadow(input.cwd, key)) return fallback("local_bin_present");
  const binDir = join(modules, ".bin");
  if (!safeCachePath(binDir, input)) return fallback("unsafe_target");
  const link = join(binDir, key);
  const platform = input.platform ?? process.platform;
  try {
    let target: string;
    if (platform === "win32" && !lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const entry = typeof bin === "string" ? bin : (bin as Record<string, unknown>)[key];
      if (typeof entry !== "string" || !existsSync(link + ".cmd")) return fallback("cache_miss");
      target = realpathSync.native(join(pkgDir, entry));
      if (!/\.(?:[cm]?js|exe)$/i.test(target)) return fallback("unsafe_target");
    } else {
      target = realpathSync.native(link);
    }
    if (!isPathInsideOrEqual(pkgDir, target) || !statSync(target).isFile()) return fallback("unsafe_target");
    if (platform !== "win32") accessSync(target, constants.X_OK);
    return { kind: "resolved", executable: target, args: input.args.slice(2), packageSpec: spec, cacheDir: dir };
  } catch {
    return fallback("cache_miss");
  }
}

export function resolveCachedNpxCommand(input: ResolveCachedNpxInput): CachedNpxResolution {
  if (!isNpxCommand(input.command)) return fallback("not_npx");
  const [yes, spec] = input.args;
  const match = spec?.match(/^((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)(?:@[a-zA-Z0-9][\w.+-]*)?$/);
  if ((yes !== "-y" && yes !== "--yes") || !match || !spec) return fallback("unsupported_args");
  const pkg = match[1]!;
  if (localShadow(input.cwd, basename(pkg))) return fallback("local_bin_present");
  const { cache } = input;
  if (!safeCachePath(cache, input)) return fallback("unsafe_cache_path");
  const root = join(cache, "_npx");
  const hash = createHash("sha512").update(spec).digest("hex").slice(0, 16);
  const exact = resolveEntry(join(root, hash), pkg, spec, input);
  if (exact.kind === "resolved" || exact.reason !== "cache_miss") return exact;
  if (!safeCachePath(root, input)) return fallback("unsafe_cache_path");
  try {
    const dirs = opendirSync(root);
    try {
      for (let i = 0; i < NPX_CACHE_SCAN_MAX_ENTRIES; i++) {
        const entry = dirs.readSync();
        if (!entry) break;
        if (!entry.isDirectory() || entry.name === hash) continue;
        const result = resolveEntry(join(root, entry.name), pkg, spec, input);
        if (result.kind === "resolved") return result;
      }
    } finally {
      dirs.closeSync();
    }
  } catch {}
  return fallback("cache_miss");
}
