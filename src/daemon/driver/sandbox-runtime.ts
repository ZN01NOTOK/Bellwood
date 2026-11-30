// Invariant: sandbox runtime preparation never widens write or read access into dataDir, protectedRoots, or secretPaths; every generated temp file stays inside tmpDir and every launch shim lives read-only inside launchDir.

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
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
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
  readonly launchBinDir: string;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly protectedRoots?: readonly string[];
  readonly secretPaths?: readonly string[];
}

/**
 * Precondition: input.homeDir is an absolute user home path; protectedRoots and secretPaths list forbidden prefixes.
 * Postcondition: returns deduplicated platform-native writable cache directories (including valid npm_config_cache, XDG_CACHE_HOME, and UV_CACHE_DIR overrides) strictly outside protectedRoots and secretPaths, creating missing standard cache directories only when ensureExists is true.
 */
export function resolveReadonlyCacheDirs(_input: ReadonlyCacheDirsInput): string[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: input.command, input.args, and input.cwd describe a candidate command invocation; homeDir and env identify the npm cache root.
 * Postcondition: returns a verified CachedNpxResolution pointing inside <npmCache>/_npx/<hash>/node_modules/ for simple `npx -y <pkg@ver> [args...]` calls when no local node_modules/.bin shadows it, or a typed fallback reason without throwing.
 */
export function resolveCachedNpxCommand(_input: ResolveCachedNpxInput): CachedNpxResolution {
  throw new Error("Not implemented");
}

/**
 * Precondition: input.tmpDir is an existing session-owned temporary directory.
 * Postcondition: returns session-scoped runtime environment variables (npm_config_logs_dir inside tmpDir, npm noise suppression, prefer-offline, and on outer-sandboxed darwin/linux Workers a merged cd4a.config.json via PLUGIN_DATA containing --no-sandbox Chrome flags without setting isolated: true) and never modifies user files outside tmpDir.
 */
export function prepareSandboxRuntime(_input: SandboxRuntimeEnvInput): PreparedSandboxRuntime {
  throw new Error("Not implemented");
}

/**
 * Precondition: input.tmpDir is an existing probe-owned temporary directory.
 * Postcondition: returns a sanitized environment preserving proxy and OS runtime variables, stripping all HUB_* variables, isolating npm logs and XDG/UV caches under tmpDir, and isolating npm_config_cache under tmpDir when useIsolatedNpmCache is true.
 */
export function buildMcpProbeEnv(_input: McpProbeEnvInput): Record<string, string> {
  throw new Error("Not implemented");
}

/**
 * Precondition: input.launchBinDir lies inside the session launch directory (read-only to the Worker).
 * Postcondition: atomically writes a cross-platform `npx` (`npx.cmd` on win32) fast-cache wrapper inside launchBinDir that execs verified cached _npx binaries directly and strips launchBinDir from PATH before delegating misses to real npx; returns the written wrapper path.
 */
export function writeLaunchNpxShim(_input: WriteLaunchNpxShimInput): string {
  throw new Error("Not implemented");
}
