// Outer OS sandbox parameters for read-only Antigravity Workers.
import { join } from "node:path";
import { safeCachePath } from "../../daemon/driver/npx-cache.ts";
import { writableStandardCaches } from "../../daemon/driver/sandbox-runtime.ts";
import { realpathSync } from "node:fs";
import type { ReadonlyPolicy } from "../../shared/index.ts";
import { agyHomePaths } from "./paths.ts";
import { AGY_OAUTH_CREDENTIAL_RELS } from "./spec.ts";
import type { ReadonlySandboxInput } from "../../daemon/driver/write-scope.ts";

export const AGY_RUNTIME_DIRS: readonly string[] = [
  "conversations",
  "brain",
  "cache",
  "log",
  "presence",
  "updater",
  "crashes",
  "annotations",
  "mcp",
  "implicit",
];
export function agyRuntimeDirs(cli: string, homeDir: string, policy?: ReadonlyPolicy): string[] {
  const protectedRoots = [
    ...(policy?.protectedRoots ?? []),
    ...(policy?.dataDirScope ? [policy.dataDirScope.dataDir] : []),
    ...(policy?.isolatedReadDir ? [policy.isolatedReadDir.root] : []),
  ];
  return AGY_RUNTIME_DIRS.map(name => join(cli, name)).filter(dir => safeCachePath(dir, {
    homeDir, protectedRoots, secretPaths: policy?.secretPaths,
  }));
}

// run_command rewrites bin/agentapi* on every call.
export const AGY_RUNTIME_FILES: readonly string[] = [
  "cli.log",
  "conversation_summaries.db*",
  "jetbox_summaries_proto.pb",
  "last_check.timestamp",
  "bin/agentapi*",
];
export const AGY_RUNTIME_FILES_LEGACY: readonly string[] = [
  "conversation_summaries.db*",
  "agyhub_summaries_proto.pb",
];

// agy keeps its Google login in the macOS keychain; denying read fails every turn with 'Authentication required'.
export const AGY_READABLE_SECRET_HOME_PATHS: readonly string[] = ["Library/Keychains"];

function trimSlash(p: string): string {
  return p.replace(/\/+$/, "");
}

// agy matches rules against real paths (/tmp -> /private/tmp).
function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.^$*+?()[\]{}|\\]/g, "\\$&");
}

function fileRegex(path: string): string {
  return `^${path.split("*").map(escapeRegex).join("[^/]*")}$`;
}

export function agyReadonlySandboxInput(input: {
  homeDir: string;
  tmpDir: string;
  policy: ReadonlyPolicy;
  realpath?: (p: string) => string;
}): ReadonlySandboxInput {
  const real = input.realpath ?? realpathOrSelf;
  const home = trimSlash(real(input.homeDir));
  const { cliDir: cli, legacyDir: legacy } = agyHomePaths(home);
  const cmpKey = (p: string) => trimSlash(p).replace(/\\/g, "/").toLowerCase();
  const readableFiles = [
    ...AGY_OAUTH_CREDENTIAL_RELS.map((rel) => real(join(home, rel))),
    ...AGY_READABLE_SECRET_HOME_PATHS.map((rel) => real(join(home, rel))),
  ];
  const needed = new Set(readableFiles.map(cmpKey));
  const writableFileGlobs = [
    ...AGY_RUNTIME_FILES.map((f) => `${cli}/${f}`),
    ...AGY_RUNTIME_FILES_LEGACY.map((f) => `${legacy}/${f}`),
  ];
  return {
    tmpDir: real(input.tmpDir),
    ...(input.policy.stateDir ? { stateDir: input.policy.stateDir } : {}),
    ...(input.policy.protectedRoots ? { protectedRoots: input.policy.protectedRoots } : {}),
    writableDirs: [
      ...agyRuntimeDirs(cli, home, input.policy),
      ...writableStandardCaches(home, input.policy),
    ],
    writableFileGlobs,
    writableFileRegexes: writableFileGlobs.map(fileRegex),
    readableFiles,
    secretPaths: input.policy.secretPaths.map(real).filter((p) => !needed.has(cmpKey(p))),
    secretGlobs: [...input.policy.secretGlobs],
    ...(input.policy.dataDirScope ? { dataDirScope: input.policy.dataDirScope } : {}),
    ...(input.policy.isolatedReadDir ? { isolatedReadDir: input.policy.isolatedReadDir } : {}),
  };
}
