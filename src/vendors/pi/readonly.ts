import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { PlatformPath } from "node:path";
import { writableStandardCaches } from "../../daemon/driver/sandbox-runtime.ts";
import {
  WORKER_NEEDS_OS_SANDBOX_MESSAGE,
  type ReadonlySandboxInput,
} from "../../daemon/driver/write-scope.ts";
import {
  createDirectoryLinkOrManagedCopySync,
  isPathInsideOrEqual,
  normalizePathForComparison,
} from "../../daemon/platform/index.ts";
import type { ReadonlyPolicy } from "../../shared/index.ts";
import {
  canonicalEntryPath,
  isBlockedStageTarget,
  isSafeWritableSessionDir,
  isWinPathStyle,
  linkDirectoryWithoutCopySync,
  pathLibFor,
  readBoundedRegularFileSync,
  realpathOrSelf,
  realpathWithMissingTail,
  trimSlash,
  type SessionDirBoundaryContext,
} from "../_common/readonly-stage.ts";
import { PI_READONLY_CONFIG_FILE_MAX_BYTES } from "./limits.ts";

export const READONLY_PI_NEEDS_SANDBOX_MESSAGE = WORKER_NEEDS_OS_SANDBOX_MESSAGE;

export const PI_READONLY_CLI_ARGS: readonly string[] = ["--exclude-tools", "edit,write", "--no-mcp"];

// Copied as regular 0600 files into private tmpDir so proper-lockfile locks there without touching real user config.
const PI_READONLY_CREDENTIAL_FILES: readonly string[] = ["auth.json", "models.json"];
const PI_READONLY_CONFIG_FILES: readonly string[] = ["models-store.json", "settings.json", "keybindings.json"];
const PI_READONLY_RESOURCE_DIRS: readonly string[] = ["bin", "skills", "extensions", "prompts", "themes", "npm", "git"];

function expandTilde(raw: string, homeDir: string, pathLib: PlatformPath): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homeDir;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return pathLib.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function readEnvValue(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
  caseInsensitive: boolean,
): string | undefined {
  if (!env) return undefined;
  const direct = env[key];
  if (typeof direct === "string" && direct.trim() !== "") return direct.trim();
  if (!caseInsensitive) return undefined;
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
  const caseInsensitive = isWinPathStyle(homeDir, platform);
  const override = readEnvValue(env, "PI_CODING_AGENT_DIR", caseInsensitive);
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
  const caseInsensitive = isWinPathStyle(homeDir, platform);
  const override = readEnvValue(env, "PI_CODING_AGENT_SESSION_DIR", caseInsensitive);
  if (override !== undefined) return trimSlash(expandTilde(override, trimSlash(homeDir), pathLib));
  return pathLib.join(trimSlash(configDir), "sessions");
}

function piConfigCredentialPaths(
  configDir: string,
  pathLib: PlatformPath,
  real: (p: string) => string,
  includeResolvedTarget: boolean,
): string[] {
  const paths: string[] = [];
  for (const file of PI_READONLY_CREDENTIAL_FILES) {
    const raw = pathLib.join(configDir, file);
    paths.push(raw);
    if (includeResolvedTarget) {
      const resolved = real(raw);
      if (resolved !== raw) paths.push(resolved);
    }
  }
  return paths;
}

export interface StagedPiReadonlyAgentDir {
  agentDir: string;
  sessionsDir: string;
  sessionDirEnv?: string;
}

export function preparePiReadonlyAgentDir(input: {
  homeDir: string;
  tmpDir: string;
  policy: ReadonlyPolicy;
  env?: Readonly<Record<string, string | undefined>>;
  blockedWriteDirs?: readonly string[];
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
  const configCredEntryPaths = piConfigCredentialPaths(sourceConfigDir, pathLib, realpathOrSelf, false);
  const stagePolicy: ReadonlyPolicy = {
    ...input.policy,
    secretPaths: [...new Set([...input.policy.secretPaths, ...configCredEntryPaths])],
  };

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
    if (isBlockedStageTarget(realTarget, stagePolicy, excluded)) return;
    const content = readBoundedRegularFileSync(realTarget, PI_READONLY_CONFIG_FILE_MAX_BYTES, { platform });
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
    if (isBlockedStageTarget(realTarget, stagePolicy, noSelfExclusions)) continue;
    try {
      createDirectoryLinkOrManagedCopySync(realTarget, pathLib.join(stagedDir, dirName), { platform });
    } catch {
    }
  }

  const fallbackSessionsDir = pathLib.join(stagedDir, "sessions");
  const caseInsensitive = isWinPathStyle(home, platform);
  const explicitSessionDirRaw = readEnvValue(input.env, "PI_CODING_AGENT_SESSION_DIR", caseInsensitive);
  const resolveReal = (p: string) => realpathWithMissingTail(p, pathLib);
  const boundaryCtx: SessionDirBoundaryContext = {
    policy: input.policy,
    configDirs: [sourceConfigDir, defaultConfigDir],
    blockedWriteDirs: input.blockedWriteDirs ?? [],
    extraSecretPaths: piConfigCredentialPaths(sourceConfigDir, pathLib, realpathOrSelf, true),
    real: resolveReal,
    platform,
  };

  const resolveWritableSessionsDir = (candidate: string, canCreateMissing: boolean): string | null => {
    if (!isSafeWritableSessionDir(candidate, boundaryCtx)) return null;
    const realCandidate = trimSlash(resolveReal(candidate));
    if (!isSafeWritableSessionDir(realCandidate, boundaryCtx)) return null;
    if (existsSync(realCandidate)) {
      return statSync(realCandidate).isDirectory() ? realCandidate : null;
    }
    if (!canCreateMissing) return null;
    try {
      mkdirSync(realCandidate, { recursive: true, mode: 0o700 });
      const createdReal = trimSlash(realpathOrSelf(realCandidate));
      return isSafeWritableSessionDir(createdReal, boundaryCtx) ? createdReal : null;
    } catch {
      return null;
    }
  };

  if (explicitSessionDirRaw === undefined) {
    const candidate = pathLib.join(sourceConfigDir, "sessions");
    const resolved = resolveWritableSessionsDir(candidate, existsSync(sourceConfigDir));
    if (resolved !== null && linkDirectoryWithoutCopySync(resolved, fallbackSessionsDir, platform)) {
      return { agentDir: stagedDir, sessionsDir: resolved };
    }
    return { agentDir: stagedDir, sessionsDir: fallbackSessionsDir };
  }

  const explicitCandidate = trimSlash(expandTilde(explicitSessionDirRaw, home, pathLib));
  const resolvedExplicit = resolveWritableSessionsDir(explicitCandidate, true);
  const sessionsDir = resolvedExplicit ?? fallbackSessionsDir;
  return { agentDir: stagedDir, sessionsDir, sessionDirEnv: sessionsDir };
}

export function piReadonlySandboxInput(input: {
  homeDir: string;
  tmpDir: string;
  policy: ReadonlyPolicy;
  env?: Readonly<Record<string, string | undefined>>;
  sessionsDir?: string;
  blockedWriteDirs?: readonly string[];
  realpath?: (p: string) => string;
}): ReadonlySandboxInput {
  const inferredPlatform: NodeJS.Platform = isWinPathStyle(input.homeDir) ? "win32" : process.platform;
  const real = input.realpath ?? ((p: string) => realpathWithMissingTail(p, pathLibFor(p, inferredPlatform)));
  const home = trimSlash(real(input.homeDir));
  const pathLib = pathLibFor(home, inferredPlatform);
  const defaultConfigDir = trimSlash(real(pathLib.join(home, ".pi", "agent")));
  const configDir = trimSlash(real(resolvePiConfigDir(home, input.env, inferredPlatform)));
  const configSecretPaths = piConfigCredentialPaths(configDir, pathLibFor(configDir, inferredPlatform), real, true);
  const realTmpDir = trimSlash(real(input.tmpDir));
  const sessionsCandidate = trimSlash(
    real(input.sessionsDir ?? resolvePiSessionsDir(home, configDir, input.env, inferredPlatform)),
  );

  const boundaryCtx: SessionDirBoundaryContext = {
    policy: input.policy,
    configDirs: [configDir, defaultConfigDir],
    blockedWriteDirs: input.blockedWriteDirs ?? [],
    extraSecretPaths: configSecretPaths,
    real,
    platform: inferredPlatform,
  };

  const writableDirs = [
    ...(!isPathInsideOrEqual(realTmpDir, sessionsCandidate) && isSafeWritableSessionDir(sessionsCandidate, boundaryCtx)
      ? [sessionsCandidate]
      : []),
    ...writableStandardCaches(home, input.policy, inferredPlatform),
  ];

  return {
    tmpDir: realTmpDir,
    ...(input.policy.stateDir ? { stateDir: input.policy.stateDir } : {}),
    ...(input.policy.protectedRoots ? { protectedRoots: input.policy.protectedRoots } : {}),
    writableDirs: [...new Set(writableDirs)],
    writableFileGlobs: [],
    writableFileRegexes: [],
    secretPaths: [...new Set([...input.policy.secretPaths.map(real), ...configSecretPaths])],
    secretGlobs: [...input.policy.secretGlobs],
    ...(input.policy.dataDirScope ? { dataDirScope: input.policy.dataDirScope } : {}),
    ...(input.policy.isolatedReadDir ? { isolatedReadDir: input.policy.isolatedReadDir } : {}),
  };
}
