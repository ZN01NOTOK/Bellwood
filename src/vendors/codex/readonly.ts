// Windows MXC outer read-only sandbox input for Codex.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { LaunchFiles, ReadonlyPolicy } from "../../shared/index.ts";
import { envValueCaseInsensitive } from "../../shared/paths.ts";
import { writableStandardCaches } from "../../daemon/driver/sandbox-runtime.ts";
import type { ReadonlySandboxInput } from "../../daemon/driver/write-scope.ts";

function defaultRealOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function expandTildeHome(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  return raw;
}

function configuredCodexHome(home: string, env: Readonly<Record<string, string | undefined>>): string | null {
  const raw = envValueCaseInsensitive(env, "CODEX_HOME")?.trim();
  return raw ? expandTildeHome(raw, home) : null;
}

export function buildCodexWin32ReadonlySandboxInput(input: {
  files: LaunchFiles & { readonly: ReadonlyPolicy; tmpDir: string };
  effectiveEnv: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  homeDir?: string;
  exists?: (p: string) => boolean;
  realpath?: (p: string) => string;
}): ReadonlySandboxInput {
  const realOrSelf = input.realpath ?? defaultRealOrSelf;
  const exists = input.exists ?? existsSync;
  const home = realOrSelf(input.homeDir ?? homedir());
  const privateTmp = realOrSelf(input.files.tmpDir);
  const cliDir = join(home, ".codex");
  const customHome = configuredCodexHome(home, input.effectiveEnv);
  const ownWritableDirs = [...new Set([cliDir, ...(customHome ? [customHome] : [])].filter(exists).map(realOrSelf))];
  const roProtectedRoots = input.files.writeScope?.protectedRoots ?? input.files.readonly.protectedRoots;
  return {
    tmpDir: privateTmp,
    ...(input.files.readonly.stateDir ? { stateDir: input.files.readonly.stateDir } : {}),
    ...(roProtectedRoots ? { protectedRoots: roProtectedRoots } : {}),
    writableDirs: [
      ...ownWritableDirs,
      ...writableStandardCaches(home, { ...input.files.readonly, protectedRoots: roProtectedRoots }, input.platform),
    ],
    writableFileRegexes: [],
    ...(input.files.readonly.workerReadBoundary ? { workerReadBoundary: input.files.readonly.workerReadBoundary } : {}),
  };
}
