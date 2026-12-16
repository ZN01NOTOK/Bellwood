import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { buildReadonlyPolicy, TRIGGER_SECRET_HOME_PATHS } from "../../shared/readonly-policy.ts";
import { dataDirReadScope } from "../../shared/write-scope.ts";
import { kernelReadonlySandboxAvailable } from "../driver/kernel-readonly.ts";
import { fallbackReadBoundaryOf } from "../driver/win32-sandbox.ts";
import {
  SecretScanError,
  prepareOsSandboxForLaunch,
  readonlySandboxNeedsSecretScan,
  scanSecretGlobs,
  wrapInReadonlyOsSandbox,
  type OsSandboxWrapOptions,
  type ReadonlySandboxInput,
  type SecretScanLimits,
} from "../driver/write-scope.ts";
import type { Win32MxcSupportStatus } from "../platform/index.ts";
import { sideChatMemoryRootPath } from "../side-chat-memory.ts";
import { resolveSetupShell } from "../setup/setup.ts";

export interface TriggerLaunchOptions {
  dataDir: string;
  stateDir: string;
  protectedRoots?: () => readonly string[];
  /** Stable per data directory, so the owner tag of a trigger process survives a daemon restart. */
  tagNonce: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  sandboxAvailable?: () => boolean;
  wrap?: Pick<OsSandboxWrapOptions, "disableWin32Mxc">;
  baseEnv?: Record<string, string | undefined>;
  scanLimits?: SecretScanLimits;
  onWin32MxcRejected?: (status: Win32MxcSupportStatus) => void;
}

const TRANSIENT_LAUNCH_ERRNO_CODES: ReadonlySet<string> = new Set(["EAGAIN", "EBUSY", "EMFILE", "ENFILE", "ENOMEM", "ETIMEDOUT", "EIO"]);

export function isTransientLaunchError(error: unknown): boolean {
  if (error instanceof SecretScanError) {
    return (
      error.scanReason === "timeout" ||
      (error.scanReason === "io_error" && error.errnoCode !== undefined && TRANSIENT_LAUNCH_ERRNO_CODES.has(error.errnoCode))
    );
  }
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && TRANSIENT_LAUNCH_ERRNO_CODES.has(code);
}

const realOrSelf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * The command may read the project and reach the network, but writes only to its own temporary folder and cannot read the
 * data directory or the home credential list, except code host logins: a trigger exists to ask outside
 * services with the user's own tools. Hub tokens and model credentials are removed from its environment.
 */
async function sandboxInput(options: TriggerLaunchOptions, cwd: string, tmpDir: string, platform: NodeJS.Platform): Promise<ReadonlySandboxInput> {
  const dataDir = realOrSelf(options.dataDir);
  const policy = buildReadonlyPolicy({
    homeDir: realOrSelf(options.homeDir ?? homedir()), homeSecrets: TRIGGER_SECRET_HOME_PATHS, stateDir: options.stateDir, env: options.baseEnv ?? process.env,
  });
  const scannedSecrets = readonlySandboxNeedsSecretScan(platform)
    ? await scanSecretGlobs([cwd], policy.secretGlobs, options.scanLimits)
    : [];
  return {
    tmpDir,
    stateDir: options.stateDir,
    protectedRoots: [dataDir, ...(options.protectedRoots?.() ?? [])],
    writableDirs: [],
    writableFileRegexes: [],
    secretPaths: [...new Set([...policy.secretPaths, ...scannedSecrets])],
    secretGlobs: policy.secretGlobs,
    dataDirScope: dataDirReadScope({ dataDir }),
    isolatedReadDir: { root: sideChatMemoryRootPath(options.stateDir, { platform: options.platform }) },
  };
}

const wrapOptionsOf = (options: TriggerLaunchOptions): OsSandboxWrapOptions => ({
  ...options.wrap, env: options.baseEnv ?? process.env,
});

/** Prepares the OS sandbox and returns the wrapped shell command; null when this computer cannot build the sandbox. */
export async function triggerSandboxLaunch(
  options: TriggerLaunchOptions, job: { command: string; cwd: string }, tmpDir: string,
): Promise<{ command: string; args: string[] } | null> {
  const platform = options.platform ?? process.platform;
  const env = options.baseEnv ?? process.env;
  const wrapOptions = { ...wrapOptionsOf(options), available: true };
  if (!kernelReadonlySandboxAvailable(platform, wrapOptions)) return null;
  const input = await sandboxInput(options, job.cwd, tmpDir, platform);
  const boundary = fallbackReadBoundaryOf(input);
  const readonly = {
    secretPaths: input.secretPaths ?? [], secretGlobs: input.secretGlobs ?? [], connectors: { extraAllow: [], deny: [] },
    stateDir: options.stateDir, protectedRoots: [...(input.protectedRoots ?? [])],
    ...(boundary === undefined ? {} : { workerReadBoundary: boundary }),
  };
  await prepareOsSandboxForLaunch({ dataDir: options.dataDir, stateDir: options.stateDir, writeScope: null, readonly }, platform, { env });
  const shell = resolveSetupShell(job.command, env, undefined, platform);
  const launch = wrapInReadonlyOsSandbox({ command: shell.program, args: shell.args }, input, platform, wrapOptions);
  return launch.osSandboxed ? { command: launch.command, args: launch.args } : null;
}
