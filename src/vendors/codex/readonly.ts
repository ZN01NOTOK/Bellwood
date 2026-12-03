// Windows MXC outer read-only sandbox input for Codex (non-elevated Windows Codex cannot enforce deny-read directly).
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentSessionRow, LaunchFiles, ReadonlyPolicy } from "../../shared/index.ts";
import { envValueCaseInsensitive } from "../../shared/paths.ts";
import { writableStandardCaches } from "../../daemon/driver/sandbox-runtime.ts";
import { scanSecretGlobs, type ReadonlySandboxInput } from "../../daemon/driver/write-scope.ts";
import codexSpec from "./spec.ts";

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

function pathKey(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function codexReadonlyReadableFiles(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  realOrSelf: (p: string) => string = defaultRealOrSelf,
): string[] {
  const prefix = `${codexSpec.home.configHome?.rel ?? ".codex"}/`;
  const candidates = codexSpec.home.readonlySecrets.map((rel) => join(home, rel));
  const customHome = configuredCodexHome(home, env);
  if (customHome) {
    for (const rel of codexSpec.home.readonlySecrets) {
      if (rel.startsWith(prefix)) candidates.push(join(customHome, rel.slice(prefix.length)));
    }
  }
  return [...new Set(candidates.map(realOrSelf))];
}

export async function buildCodexWin32ReadonlySandboxInput(input: {
  row: Pick<AgentSessionRow, "cwd" | "addDirs">;
  files: LaunchFiles & { readonly: ReadonlyPolicy; tmpDir: string };
  effectiveEnv: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  homeDir?: string;
  exists?: (p: string) => boolean;
  realpath?: (p: string) => string;
}): Promise<ReadonlySandboxInput> {
  const realOrSelf = input.realpath ?? defaultRealOrSelf;
  const exists = input.exists ?? existsSync;
  const home = realOrSelf(input.homeDir ?? homedir());
  const privateTmp = realOrSelf(input.files.tmpDir);
  const cliDir = join(home, ".codex");
  const customHome = configuredCodexHome(home, input.effectiveEnv);
  const ownWritableDirs = [...new Set([cliDir, ...(customHome ? [customHome] : [])].filter(exists).map(realOrSelf))];
  const readableFiles = codexReadonlyReadableFiles(home, input.effectiveEnv, realOrSelf);
  const readableKeySet = new Set(readableFiles.map(pathKey));
  const roProtectedRoots = input.files.writeScope?.protectedRoots ?? input.files.readonly.protectedRoots;
  const allSecretPaths = [
    ...new Set([
      ...input.files.readonly.secretPaths.map(realOrSelf),
      ...(await scanSecretGlobs([input.row.cwd, ...input.row.addDirs], input.files.readonly.secretGlobs)),
    ]),
  ];
  const secretPaths = allSecretPaths.filter((p) => !readableKeySet.has(pathKey(p)));
  return {
    tmpDir: privateTmp,
    ...(input.files.readonly.stateDir ? { stateDir: input.files.readonly.stateDir } : {}),
    ...(roProtectedRoots ? { protectedRoots: roProtectedRoots } : {}),
    writableDirs: [
      ...ownWritableDirs,
      ...writableStandardCaches(home, { ...input.files.readonly, protectedRoots: roProtectedRoots }, input.platform),
    ],
    writableFileRegexes: [],
    secretPaths,
    secretGlobs: [...input.files.readonly.secretGlobs],
    ...(readableFiles.length > 0 ? { readableFiles } : {}),
    ...(input.files.readonly.dataDirScope ? { dataDirScope: input.files.readonly.dataDirScope } : {}),
    ...(input.files.readonly.isolatedReadDir ? { isolatedReadDir: input.files.readonly.isolatedReadDir } : {}),
  };
}
