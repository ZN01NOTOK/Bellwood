import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { posix, win32, type PlatformPath } from "node:path";
import { writableStandardCaches } from "../../daemon/driver/sandbox-runtime.ts";
import {
  WORKER_NEEDS_OS_SANDBOX_MESSAGE,
  secretGlobRegex,
  type ReadonlySandboxInput,
} from "../../daemon/driver/write-scope.ts";
import {
  createDirectoryLinkOrManagedCopySync,
  isPathInsideOrEqual,
  normalizePathForComparison,
  openRegularFileNoFollowSync,
} from "../../daemon/platform/index.ts";
import type { ReadonlyPolicy } from "../../shared/index.ts";
import { PI_READONLY_CONFIG_FILE_MAX_BYTES } from "./limits.ts";

export const READONLY_PI_NEEDS_SANDBOX_MESSAGE = WORKER_NEEDS_OS_SANDBOX_MESSAGE;

export const PI_READONLY_CLI_ARGS: readonly string[] = ["--exclude-tools", "edit,write", "--no-mcp"];

// Copied as regular 0600 files into private tmpDir so proper-lockfile locks there without touching real user config.
const PI_READONLY_CREDENTIAL_FILES: readonly string[] = ["auth.json", "models.json"];
const PI_READONLY_CONFIG_FILES: readonly string[] = ["models-store.json", "settings.json", "keybindings.json"];
const PI_READONLY_RESOURCE_DIRS: readonly string[] = ["bin", "skills", "extensions", "prompts", "themes", "npm", "git"];

function isWinPathStyle(p: string, platform?: NodeJS.Platform): boolean {
  return platform === "win32" || /^[A-Za-z]:/.test(p) || (p.includes("\\") && !p.includes("/"));
}

function pathLibFor(p: string, platform?: NodeJS.Platform): PlatformPath {
  return isWinPathStyle(p, platform) ? win32 : posix;
}

function trimSlash(p: string): string {
  if (/^[A-Za-z]:[\\/]*$/.test(p)) {
    const sep = p.includes("\\") ? "\\" : "/";
    return `${p.slice(0, 2)}${sep}`;
  }
  const trimmed = p.replace(/[\\/]+$/, "");
  if (trimmed === "") return p.includes("\\") ? "\\" : "/";
  return trimmed;
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function expandTilde(raw: string, homeDir: string, pathLib: PlatformPath): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return pathLib.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function readEnvValue(env: Readonly<Record<string, string | undefined>> | undefined, key: string): string | undefined {
  if (!env) return undefined;
  const direct = env[key];
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return undefined;
}

export function resolvePiConfigDir(
  homeDir: string,
  env?: Readonly<Record<string, string | undefined>>,
  platform?: NodeJS.Platform,
): string {
  const pathLib = pathLibFor(homeDir, platform);
  const override = readEnvValue(env, "PI_CODING_AGENT_DIR");
  if (override !== undefined) return trimSlash(expandTilde(override, trimSlash(homeDir), pathLib));
  return pathLib.join(trimSlash(homeDir), ".pi", "agent");
}

function resolvePiSessionsDir(
  homeDir: string,
  configDir: string,
  env?: Readonly<Record<string, string | undefined>>,
  platform?: NodeJS.Platform,
): string {
  const pathLib = pathLibFor(configDir, platform);
  const override = readEnvValue(env, "PI_CODING_AGENT_SESSION_DIR");
  if (override !== undefined) return trimSlash(expandTilde(override, trimSlash(homeDir), pathLib));
  return pathLib.join(trimSlash(configDir), "sessions");
}

function protectedWriteBoundaries(policy: ReadonlyPolicy, real: (p: string) => string): string[] {
  return [
    ...(policy.protectedRoots ?? []),
    ...(policy.dataDirScope ? [policy.dataDirScope.dataDir] : []),
    ...(policy.stateDir ? [policy.stateDir] : []),
    ...policy.secretPaths,
  ].map(real);
}

function isSafeWritableSessionDir(
  dir: string,
  policy: ReadonlyPolicy,
  real: (p: string) => string,
  platform?: NodeJS.Platform,
): boolean {
  const pathLib = pathLibFor(dir, platform);
  if (!pathLib.isAbsolute(dir) || pathLib.parse(dir).root === dir) return false;
  const normalized = trimSlash(real(dir));
  const boundaries = protectedWriteBoundaries(policy, real);
  return !boundaries.some((b) => isPathInsideOrEqual(b, normalized) || isPathInsideOrEqual(normalized, b));
}

function canonicalEntryPath(p: string): string {
  const pathLib = pathLibFor(p);
  return posix.join(realpathOrSelf(pathLib.dirname(p)).replace(/\\/g, "/"), pathLib.basename(p));
}

function matchesSecretGlob(targetPath: string, secretGlobs: readonly string[]): boolean {
  const normalized = targetPath.replace(/\\/g, "/");
  return secretGlobs.some((glob) => new RegExp(secretGlobRegex(glob)).test(normalized));
}

function isBlockedStageTarget(
  realTarget: string,
  policy: ReadonlyPolicy,
  excludedSelfKeys: ReadonlySet<string>,
): boolean {
  const hardBoundaries = [
    ...(policy.protectedRoots ?? []),
    ...(policy.dataDirScope ? [policy.dataDirScope.dataDir] : []),
    ...(policy.stateDir ? [policy.stateDir] : []),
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

function readBoundedRegularFileSync(realTarget: string, platform?: NodeJS.Platform): Buffer | null {
  let fd: number;
  try {
    fd = openRegularFileNoFollowSync(realTarget, { nonBlock: true, platform });
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > PI_READONLY_CONFIG_FILE_MAX_BYTES) return null;
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    while (true) {
      const n = readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) break;
      total += n;
      if (total > PI_READONLY_CONFIG_FILE_MAX_BYTES) return null;
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export interface StagedPiReadonlyAgentDir {
  agentDir: string;
  sessionsDir: string;
}

export function preparePiReadonlyAgentDir(input: {
  homeDir: string;
  tmpDir: string;
  policy: ReadonlyPolicy;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
}): StagedPiReadonlyAgentDir {
  const platform = input.platform ?? process.platform;
  const pathLib = pathLibFor(input.tmpDir, platform);
  const privateTmp = realpathSync.native(input.tmpDir);
  if (!lstatSync(privateTmp).isDirectory()) {
    throw new Error(`Session tmpDir is not a directory: ${privateTmp}`);
  }

  // Fresh O_CREAT|O_EXCL directory per launch prevents planted-symlink overwrites across respawns.
  const stagedDir = mkdtempSync(pathLib.join(privateTmp, "pi-agent-"));
  if (platform !== "win32") {
    chmodSync(stagedDir, 0o700);
  }

  const home = trimSlash(realpathOrSelf(input.homeDir));
  const defaultConfigDir = trimSlash(realpathOrSelf(pathLib.join(home, ".pi", "agent")));
  const sourceConfigDir = trimSlash(realpathOrSelf(resolvePiConfigDir(home, input.env, platform)));

  const stageFile = (fileName: string, allowSelfSecret: boolean) => {
    const srcPath = pathLib.join(sourceConfigDir, fileName);
    let realTarget: string;
    try {
      realTarget = realpathSync(srcPath);
    } catch {
      return;
    }
    const excluded = allowSelfSecret
      ? new Set([
          normalizePathForComparison(canonicalEntryPath(srcPath)),
          normalizePathForComparison(canonicalEntryPath(pathLib.join(defaultConfigDir, fileName))),
        ])
      : new Set<string>();
    if (isBlockedStageTarget(realTarget, input.policy, excluded)) return;
    const content = readBoundedRegularFileSync(realTarget, platform);
    if (content === null) return;
    writeFileSync(pathLib.join(stagedDir, fileName), content, { mode: 0o600 });
  };

  for (const name of PI_READONLY_CREDENTIAL_FILES) stageFile(name, true);
  for (const name of PI_READONLY_CONFIG_FILES) stageFile(name, false);

  const noSelfExclusions = new Set<string>();
  for (const dirName of PI_READONLY_RESOURCE_DIRS) {
    const srcDir = pathLib.join(sourceConfigDir, dirName);
    let realTarget: string;
    try {
      realTarget = realpathSync(srcDir);
      if (!statSync(realTarget).isDirectory()) continue;
    } catch {
      continue;
    }
    if (isBlockedStageTarget(realTarget, input.policy, noSelfExclusions)) continue;
    try {
      createDirectoryLinkOrManagedCopySync(realTarget, pathLib.join(stagedDir, dirName), { platform });
    } catch {
    }
  }

  const fallbackSessionsDir = pathLib.join(stagedDir, "sessions");
  const candidateSessionsDir = resolvePiSessionsDir(home, sourceConfigDir, input.env, platform);
  let sessionsDir = fallbackSessionsDir;
  if (isSafeWritableSessionDir(candidateSessionsDir, input.policy, realpathOrSelf, platform)) {
    const realCandidate = trimSlash(realpathOrSelf(candidateSessionsDir));
    if (existsSync(realCandidate) && statSync(realCandidate).isDirectory()) {
      sessionsDir = realCandidate;
    } else if (existsSync(sourceConfigDir)) {
      try {
        mkdirSync(realCandidate, { recursive: true, mode: 0o700 });
        sessionsDir = trimSlash(realpathOrSelf(realCandidate));
      } catch {
        sessionsDir = fallbackSessionsDir;
      }
    }
  }

  return { agentDir: stagedDir, sessionsDir };
}

export function piReadonlySandboxInput(input: {
  homeDir: string;
  tmpDir: string;
  policy: ReadonlyPolicy;
  env?: Readonly<Record<string, string | undefined>>;
  sessionsDir?: string;
  realpath?: (p: string) => string;
}): ReadonlySandboxInput {
  const real = input.realpath ?? realpathOrSelf;
  const inferredPlatform: NodeJS.Platform = isWinPathStyle(input.homeDir) ? "win32" : process.platform;
  const home = trimSlash(real(input.homeDir));
  const configDir = trimSlash(real(resolvePiConfigDir(home, input.env, inferredPlatform)));
  const sessionsCandidate = trimSlash(
    real(input.sessionsDir ?? resolvePiSessionsDir(home, configDir, input.env, inferredPlatform)),
  );

  const writableDirs = [
    ...(isSafeWritableSessionDir(sessionsCandidate, input.policy, real, inferredPlatform) ? [sessionsCandidate] : []),
    ...writableStandardCaches(home, input.policy, inferredPlatform),
  ];

  return {
    tmpDir: real(input.tmpDir),
    ...(input.policy.stateDir ? { stateDir: input.policy.stateDir } : {}),
    ...(input.policy.protectedRoots ? { protectedRoots: input.policy.protectedRoots } : {}),
    writableDirs: [...new Set(writableDirs)],
    writableFileGlobs: [],
    writableFileRegexes: [],
    secretPaths: input.policy.secretPaths.map(real),
    secretGlobs: [...input.policy.secretGlobs],
    ...(input.policy.dataDirScope ? { dataDirScope: input.policy.dataDirScope } : {}),
  };
}
