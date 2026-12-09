import { randomUUID } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { readonlySandboxUnavailableError } from "../../daemon/driver/kernel-readonly.ts";
import {
  spawnInWriteScope,
  wrapInReadonlyOsSandbox,
  type ReadonlySandboxInput,
  type ScopedSpawn,
  type SpawnCommand,
} from "../../daemon/driver/write-scope.ts";
import type {
  AgentSessionRow,
  LaunchFiles,
  WriteScope,
} from "../../shared/index.ts";
import { buildPiArgs, isValidPiSessionId } from "./protocol.ts";
import { piReadonlySandboxInput, preparePiReadonlyAgentDir } from "./readonly.ts";
import { piTranscriptPath } from "./transcript.ts";

export interface PiLaunchDeps {
  exePath: string;
  homeDir: string | undefined;
  platform?: NodeJS.Platform;
  baseEnv?: Readonly<Record<string, string | undefined>>;
  writeScopeSpawn: ((base: SpawnCommand, scope: WriteScope | null) => ScopedSpawn) | undefined;
  readonlySpawn: ((base: SpawnCommand, input: ReadonlySandboxInput) => ScopedSpawn) | undefined;
  log: Parameters<typeof spawnInWriteScope>[3];
  sessionLabel: string;
}

export interface PiLaunch {
  sessionId: string;
  effectiveFiles: LaunchFiles;
  launch: ScopedSpawn;
  tmpDir: string | null;
  childEnv: Record<string, string>;
}

export function mergeEnv(
  base: Readonly<Record<string, string | undefined>>,
  override: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  if (process.platform !== "win32") return { ...base, ...override };
  const merged: Record<string, string | undefined> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const lower = key.toLowerCase();
    for (const existing of Object.keys(merged)) {
      if (existing.toLowerCase() === lower && existing !== key) delete merged[existing];
    }
    merged[key] = value;
  }
  return merged;
}

function deleteEnvValue(env: Record<string, string>, key: string): void {
  if (process.platform === "win32") {
    const lower = key.toLowerCase();
    for (const existing of Object.keys(env)) {
      if (existing.toLowerCase() === lower) delete env[existing];
    }
    return;
  }
  delete env[key];
}

function setEnvValue(env: Record<string, string>, key: string, value: string): void {
  if (process.platform === "win32") {
    deleteEnvValue(env, key);
  }
  env[key] = value;
}

export async function preparePiLaunch(
  row: AgentSessionRow,
  files: LaunchFiles,
  resume: boolean,
  deps: PiLaunchDeps,
): Promise<PiLaunch> {
  const existingId = row.vendorSessionId.trim();
  const sessionId = isValidPiSessionId(existingId) ? existingId : randomUUID();

  const mergedEnv = mergeEnv(deps.baseEnv ?? process.env, files.env);

  const resumedTranscript = resume
    ? piTranscriptPath(
        { vendor: "pi", cwd: row.cwd, vendorSessionId: sessionId },
        { home: deps.homeDir, env: mergedEnv },
      )
    : null;

  const args = buildPiArgs({
    row,
    files,
    sessionId,
    sessionFile: resumedTranscript,
  });
  const childEnv: Record<string, string> = { ...files.env };

  const platform = deps.platform ?? process.platform;
  if (files.readonly === undefined) {
    const wrapWriteScope =
      deps.writeScopeSpawn ??
      ((base, scope) => spawnInWriteScope("pi", base, scope, deps.log, deps.sessionLabel, platform));
    const launch = wrapWriteScope({ command: deps.exePath, args }, files.writeScope ?? null);
    return { sessionId, effectiveFiles: files, launch, tmpDir: null, childEnv };
  }

  const home = realpathSync(deps.homeDir ?? homedir());
  const wrap =
    deps.readonlySpawn ??
    ((base, input) => wrapInReadonlyOsSandbox(base, input, platform, { allowWin32FusaFallback: true }));
  const privateTmp = realpathSync(files.tmpDir);
  const blockedWriteDirs = [row.cwd, ...row.addDirs];
  const staged = preparePiReadonlyAgentDir({
    homeDir: home,
    tmpDir: privateTmp,
    policy: files.readonly,
    env: mergedEnv,
    blockedWriteDirs,
  });
  const launch = wrap(
    { command: deps.exePath, args },
    piReadonlySandboxInput({
      homeDir: home,
      tmpDir: privateTmp,
      policy: files.readonly,
      env: mergedEnv,
      sessionsDir: staged.sessionsDir,
      blockedWriteDirs,
    }),
  );
  if (!launch.osSandboxed) {
    rmSync(staged.agentDir, { recursive: true, force: true });
    throw readonlySandboxUnavailableError("pi", platform, { fusaFallback: true });
  }
  setEnvValue(childEnv, "PI_CODING_AGENT_DIR", staged.agentDir);
  if (staged.sessionDirEnv !== undefined) {
    setEnvValue(childEnv, "PI_CODING_AGENT_SESSION_DIR", staged.sessionDirEnv);
  } else {
    deleteEnvValue(childEnv, "PI_CODING_AGENT_SESSION_DIR");
  }
  setEnvValue(childEnv, "TMPDIR", privateTmp);
  if (platform === "win32") {
    setEnvValue(childEnv, "TEMP", privateTmp);
    setEnvValue(childEnv, "TMP", privateTmp);
  }
  return {
    sessionId,
    effectiveFiles: files,
    launch,
    tmpDir: privateTmp,
    childEnv,
  };
}
