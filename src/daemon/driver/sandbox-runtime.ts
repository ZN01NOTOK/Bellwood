// Invariant: sandbox runtime preparation never widens write or read access into dataDir, protectedRoots, or secretPaths; every generated temp file stays inside tmpDir and every launch shim lives read-only inside launchDir.
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CD4A_CONFIG_MAX_BYTES } from "../../shared/limits.ts";
import type { ReadonlyPolicy } from "../../shared/readonly-policy.ts";
import { writeExecutableFileAtomicSync, writeFileAtomicSyncWithRetry } from "../platform/index.ts";
import { normalizePathForComparison } from "../platform/win32/path-key.ts";
import { getActiveChildProxyEnv } from "../proxy.ts";
import { boundedJson, configuredNpmCaches, defaultNpmCache, npmCacheOverrides, safeCachePath, standardCaches } from "./npx-cache.ts";
export { resolveCachedNpxCommand } from "./npx-cache.ts";

export type SandboxRuntimeMode = "worker_normal" | "worker_readonly" | "mcp_probe";

export interface ReadonlyCacheDirsInput {
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly protectedRoots?: readonly string[];
  readonly secretPaths?: readonly string[];
  readonly ensureExists?: boolean;
}

export type CachedNpxFallbackReason =
  | "not_npx"
  | "unsupported_args"
  | "local_bin_present"
  | "unsafe_cache_path"
  | "cache_miss"
  | "ambiguous_bin"
  | "unsafe_target";

export type CachedNpxResolution =
  | {
      readonly kind: "resolved";
      readonly executable: string;
      readonly args: readonly string[];
      readonly packageSpec: string;
      readonly cacheDir: string;
    }
  | {
      readonly kind: "fallback";
      readonly reason: CachedNpxFallbackReason;
    };

export interface ResolveCachedNpxInput {
  readonly cache: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly protectedRoots?: readonly string[];
  readonly secretPaths?: readonly string[];
}

export interface SandboxRuntimeEnvInput {
  readonly mode: SandboxRuntimeMode;
  readonly tmpDir: string;
  readonly homeDir: string;
  readonly launchBinDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly protectedRoots?: readonly string[];
  readonly secretPaths?: readonly string[];
  readonly outerOsSandboxed: boolean;
}

export interface PreparedSandboxRuntime {
  readonly env: Readonly<Record<string, string>>;
  readonly launchBinDir?: string;
  readonly cd4aConfigFile?: string;
}

export interface McpProbeEnvInput {
  readonly hostEnv: Readonly<Record<string, string | undefined>>;
  readonly serverEnv?: Readonly<Record<string, string>>;
  readonly tmpDir: string;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly useIsolatedNpmCache: boolean;
}

export interface WriteLaunchNpxShimInput {
  /** Cache npm already selected for this service; the launcher asks npm itself when absent. */
  readonly cache?: string;
  /** Session cache that receives every npm write. */
  readonly isolatedCache?: string;
  /** Variables Bellwood set for the Worker, and the values they replaced (null when unset). */
  readonly injected?: Readonly<Record<string, string>>;
  readonly inherited?: Readonly<Record<string, string | null>>;
  readonly launchBinDir: string;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly protectedRoots?: readonly string[];
  readonly secretPaths?: readonly string[];
}

export function resolveReadonlyCacheDirs(input: ReadonlyCacheDirsInput): string[] {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? {};
  const native = platform === "win32" ? [
    defaultNpmCache(input.homeDir, env, platform),
    win32.join(env.LOCALAPPDATA || win32.join(input.homeDir, "AppData", "Local"), "uv"),
  ] : [];
  const lookup = [...native, ...configuredNpmCaches(env), env.XDG_CACHE_HOME, env.UV_CACHE_DIR]
    .filter((dir): dir is string => !!dir && safeCachePath(dir, input));
  return [...new Set([...checkedStandardCaches(input), ...lookup])];
}

function checkedStandardCaches(input: ReadonlyCacheDirsInput): string[] {
  return standardCaches(input.homeDir, input.platform ?? process.platform).filter(dir => {
    if (!safeCachePath(dir, input)) return false;
    if (input.ensureExists) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        return safeCachePath(dir, input) && lstatSync(dir).isDirectory();
      } catch { return false; }
    }
    return true;
  });
}

export function writableStandardCaches(homeDir: string, policy: ReadonlyPolicy, platform = process.platform): string[] {
  return checkedStandardCaches({
    homeDir, platform, ensureExists: platform !== "win32", secretPaths: policy.secretPaths,
    protectedRoots: [
      ...policy.protectedRoots ?? [],
      ...policy.dataDirScope ? [policy.dataDirScope.dataDir] : [],
      ...policy.stateDir ? [policy.stateDir] : [],
      ...policy.isolatedReadDir ? [policy.isolatedReadDir.root] : [],
    ],
  });
}

function npmEnv(tmp: string) {
  return {
    npm_config_logs_dir: join(tmp, "npm-logs"), npm_config_update_notifier: "false",
    npm_config_fund: "false", npm_config_audit: "false", npm_config_prefer_offline: "true",
  };
}

function chromeConfig(input: SandboxRuntimeEnvInput) {
  const env = input.env ?? {};
  const root = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(input.homeDir, ".config");
  const paths = [...env.PLUGIN_DATA ? [join(env.PLUGIN_DATA, "cd4a.config.json")] : [], join(root, "cd4a", "config.json")];
  const path = paths.find(p => safeCachePath(p, input) && existsSync(p));
  const user = path && boundedJson(path, CD4A_CONFIG_MAX_BYTES) || {};
  const args = Array.isArray(user.chromeArg) ? user.chromeArg.filter(arg => typeof arg === "string") : [];
  return JSON.stringify({ ...user, chromeArg: [...new Set([...args, "--no-sandbox", "--disable-setuid-sandbox"])] });
}

function assertDirectDirectory(dir: string, message: string): string {
  const resolved = resolve(dir);
  const st = lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(message);
  const real = realpathSync.native(resolved);
  // Compare against the canonical parent so OS-level ancestor symlinks (macOS /var -> /private/var) are allowed while a symlink at the leaf fails closed.
  const expected = join(realpathSync.native(dirname(resolved)), basename(resolved));
  if (normalizePathForComparison(real) !== normalizePathForComparison(expected)) throw new Error(message);
  return real;
}

export function prepareSandboxRuntime(input: SandboxRuntimeEnvInput): PreparedSandboxRuntime {
  const { tmpDir, launchBinDir } = input;
  const platform = input.platform ?? process.platform;
  const env: Record<string, string> = npmEnv(tmpDir);
  const inherited = input.env ?? {};
  if (input.mode !== "worker_normal") {
    Object.assign(env, npmCacheOverrides(inherited, join(tmpDir, "npm-cache")),
      { XDG_CACHE_HOME: join(tmpDir, "xdg-cache"), UV_CACHE_DIR: join(tmpDir, "uv-cache") });
  }
  if (!input.outerOsSandboxed || input.mode === "mcp_probe" || (platform !== "darwin" && platform !== "linux")) return { env, launchBinDir };
  const plugin = join(tmpDir, "cd4a");
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const realTmpDir = assertDirectDirectory(tmpDir, "Unexpected symlink in session tmpDir");
  // The daemon updates the trusted launch copy; a Worker can replace entries in its own tmpDir.
  let realDest: string;
  if (launchBinDir) {
    mkdirSync(launchBinDir, { recursive: true, mode: 0o700 });
    const realBinDir = assertDirectDirectory(launchBinDir, "Unexpected symlink in Chrome runtime directory");
    const dest = join(realBinDir, "cd4a");
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    realDest = assertDirectDirectory(dest, "Unexpected symlink in Chrome runtime directory");
    try { symlinkSync(realDest, join(realTmpDir, "cd4a"), "dir"); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  } else {
    const dest = join(realTmpDir, "cd4a");
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    realDest = assertDirectDirectory(dest, "Unexpected symlink in Chrome runtime directory");
  }
  const file = "cd4a.config.json";
  writeFileAtomicSyncWithRetry(join(realDest, file), chromeConfig(input), { mode: 0o600 });
  return { env: { ...env, PLUGIN_DATA: plugin }, launchBinDir, cd4aConfigFile: join(plugin, file) };
}

export function buildMcpProbeEnv(input: McpProbeEnvInput): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(input.hostEnv)) {
    if (val !== undefined && /^(PATH|HOME|USERPROFILE|SystemRoot|PATHEXT|COMSPEC|LANG|LOCALAPPDATA|APPDATA|(?:HTTP|HTTPS|ALL|NO)_PROXY|NODE_USE_ENV_PROXY)$/i.test(key)) env[key] = val;
  }
  for (const [key, val] of Object.entries(input.serverEnv ?? {})) {
    if (!/^HUB_/i.test(key)) env[key] = val;
  }
  const hasHttpProxy = () => Object.entries(env).some(([k, v]) => /^(?:HTTP|HTTPS)_PROXY$/i.test(k) && v.trim() !== "");
  const activeProxy = getActiveChildProxyEnv();
  if (!hasHttpProxy()) {
    if (activeProxy.HTTP_PROXY) env.HTTP_PROXY = activeProxy.HTTP_PROXY;
    if (activeProxy.HTTPS_PROXY) env.HTTPS_PROXY = activeProxy.HTTPS_PROXY;
  }
  if (activeProxy.NO_PROXY && hasHttpProxy() && !Object.entries(env).some(([k, v]) => /^NO_PROXY$/i.test(k) && v.trim() !== "")) {
    env.NO_PROXY = activeProxy.NO_PROXY;
  }
  if (hasHttpProxy() && !Object.keys(env).some((k) => /^NODE_USE_ENV_PROXY$/i.test(k))) {
    env.NODE_USE_ENV_PROXY = "1";
  }
  for (const key of Object.keys(env)) {
    if (/^(?:npm_config_cache|npm_config_logs_dir|XDG_CACHE_HOME|UV_CACHE_DIR|TMPDIR|TEMP|TMP)$/i.test(key)) delete env[key];
  }
  return {
    ...env, ...npmEnv(input.tmpDir), TMPDIR: input.tmpDir, TEMP: input.tmpDir, TMP: input.tmpDir,
    XDG_CACHE_HOME: join(input.tmpDir, "xdg-cache"), UV_CACHE_DIR: join(input.tmpDir, "uv-cache"),
    ...(input.useIsolatedNpmCache ? { npm_config_cache: join(input.tmpDir, "npm-cache") } : {}),
  };
}

export function replacedEnv(hostEnv: Readonly<Record<string, string | undefined>>, injected: Readonly<Record<string, string>>,
  platform = process.platform): Record<string, string | null> {
  const lookup = (key: string) => platform === "win32"
    ? Object.entries(hostEnv).find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1]
    : hostEnv[key];
  return Object.fromEntries(Object.keys(injected).map(key => [key, lookup(key) ?? null]));
}

export function prepareNpxLauncher(input: WriteLaunchNpxShimInput) {
  const { launchBinDir } = input;
  mkdirSync(launchBinDir, { recursive: true, mode: 0o700 });
  const config = join(launchBinDir, "npx.json");
  writeFileAtomicSyncWithRetry(config, JSON.stringify(input), { mode: 0o600 });
  const cli = fileURLToPath(new URL("./npx-launch.ts", import.meta.url));
  return { command: process.execPath, args: [cli, config] };
}

function shebangInterpreter(launchBinDir: string): string {
  if (!/\s/.test(process.execPath)) return process.execPath;
  const link = join(launchBinDir, ".node");
  rmSync(link, { force: true });
  symlinkSync(process.execPath, link);
  if (/\s/.test(link)) throw new Error("Node.js and the launch directory paths both contain whitespace");
  return link;
}

export function writeLaunchNpxShim(input: WriteLaunchNpxShimInput): string {
  const launcher = prepareNpxLauncher(input);
  const win = (input.platform ?? process.platform) === "win32";
  const shim = join(input.launchBinDir, win ? "npx.cmd" : "npx");
  const [cli, config] = launcher.args as [string, string];
  // A shell would rebuild the environment and reorder names that differ only in case, which changes npm's choice.
  const content = win
    ? '@echo off\r\nsetlocal DisableDelayedExpansion\r\n' + [launcher.command, cli, config].map(s => '"' + s.replaceAll("%", "%%") + '"').join(" ") + ' %*\r\n'
    : "#!" + shebangInterpreter(input.launchBinDir) + "\nprocess.argv.splice(2, 0, " + JSON.stringify(config) + ");\nimport(" + JSON.stringify(pathToFileURL(cli).href) + ");\n";
  writeExecutableFileAtomicSync(shim, content, { mode: 0o755 });
  return shim;
}
