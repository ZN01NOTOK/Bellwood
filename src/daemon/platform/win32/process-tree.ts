import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type SpawnOptions,
} from "node:child_process";
import { statSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, win32 } from "node:path";
import { PS_TIMEOUT_MS, WIN_HELPER_PROBE_TIMEOUT_MS } from "../../../shared/limits.ts";
import { findExecutable } from "../../../shared/paths.ts";
import { findWinHelperBinary, requireWinHelperBinary } from "./helper-bins.ts";
import { createWin32ControlPipeName } from "./ipc-endpoint.ts";
import { watchWindowsJob, type JobTicket } from "./protected-job.ts";
import { resolveSpawn, type ProcessSpawnSpec } from "./spawn-resolution.ts";
import { firstEnvKey } from "./windows-cmd-shim-resolution.ts";

const childControlPipes = new WeakMap< object, string >();
const liveFusaRunByPid = new Map<number, ChildProcess>();

const FUSA_RUN_SUBCOMMANDS = new Set([
  "probe",
  "inspect",
  "who-locks",
  "keep-awake",
  "cred-rev",
  "acl",
  "internal-probe-child",
]);

function isFusaRunBinary(program: string): boolean {
  const base = basename(program.replace(/\\/g, "/")).toLowerCase();
  return base === "fusa-run" || base === "fusa-run.exe";
}

function win32TargetExecutableExists(program: string, env: NodeJS.ProcessEnv): boolean {
  const pathKey = firstEnvKey(env, "PATH");
  const envPath = pathKey ? env[pathKey] : undefined;
  const pathExtKey = firstEnvKey(env, "PATHEXT");
  const pathExt = pathExtKey ? env[pathExtKey] : undefined;
  return findExecutable(program, envPath, [], { platform: "win32", pathExt }) !== null;
}

export interface SpawnOwnedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: SpawnOptions["stdio"];
  platform?: NodeJS.Platform;
  allowMissingHelperFallback?: boolean;
}

function isJobDrivePath(path: string): boolean {
  if (typeof path !== "string" || !/^[A-Za-z]:[\\/]/.test(path)) return false;
  const tail = path.slice(3);
  if (/[:<>"|?*\x00-\x1f]/.test(tail)) return false;
  return !tail.split(/[\\/]/).some((part) =>
    /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part));
}

export function observeWindowsJob(ticket: JobTicket, request: {
  mode: "direct";
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}) {
  const { command, args, cwd, env } = request;
  if (process.platform !== "win32" || request.mode !== "direct" || !isJobDrivePath(cwd)
      || !isJobDrivePath(command) || !/\.exe$/i.test(command) || isFusaRunBinary(command)
      || args.some((arg) => /mxc-runner\./i.test(arg)) || !statSync(command).isFile()) {
    throw new Error("Unsupported Windows Job target");
  }
  // Target environment overrides must never select the observer.
  const helper = requireWinHelperBinary("fusa-run.exe", { env: {} });
  if (!win32.isAbsolute(helper) || !statSync(helper).isFile()) throw new Error("Invalid Windows Job helper");
  return watchWindowsJob(ticket, (id) => spawn(helper, ["--exit-ticket", id, "--cwd", cwd, "--", command, ...args], {
    cwd: win32.dirname(helper),
    env,
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    detached: false,
    windowsHide: true,
    shell: false,
  }));
}

export interface SpawnedOwnedChild<T extends ChildProcess = ChildProcess> {
  child: T;
  /** On Windows fusa-run stays in libuv's Job so a daemon crash kills it. */
  detached: boolean;
  ctrlPipe?: string;
}

export function spawnOwnedProcess(
  program: string,
  args: readonly string[],
  options: SpawnOwnedOptions & { stdio: ["pipe", "pipe", "pipe"] },
): SpawnedOwnedChild<ChildProcessWithoutNullStreams>;
export function spawnOwnedProcess(
  program: string,
  args: readonly string[],
  options?: SpawnOwnedOptions,
): SpawnedOwnedChild<ChildProcess>;
export function spawnOwnedProcess(
  program: string,
  args: readonly string[],
  options: SpawnOwnedOptions = {},
): SpawnedOwnedChild<ChildProcess> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    const child = spawn(program, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
      detached: true,
      shell: false,
    });
    return { child, detached: true };
  }

  const env = options.env ?? process.env;
  const ctrlPipe = createWin32ControlPipeName();

  if (isFusaRunBinary(program)) {
    const sepIdx = args.indexOf("--");
    // Direct fusa-run subcommands (such as cred-rev) do not accept --ctrl-pipe run-mode flags.
    if (sepIdx < 0 && args.length > 0 && FUSA_RUN_SUBCOMMANDS.has(args[0]!)) {
      const child = spawn(program, [...args], {
        cwd: options.cwd,
        env,
        stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
        detached: false,
        windowsHide: true,
        shell: false,
      });
      return { child, detached: false };
    }
    let finalArgs: string[];
    let spawnEnv = env;
    if (sepIdx >= 0 && args[sepIdx + 1] !== undefined) {
      const headArgs = args.slice(0, sepIdx);
      const innerProgram = args[sepIdx + 1]!;
      const innerArgs = args.slice(sepIdx + 2);
      const resolvedInner = resolveSpawn(
        { program: innerProgram, args: innerArgs, cwd: options.cwd, env },
        "win32",
      );
      if (resolvedInner.options.env) {
        spawnEnv = resolvedInner.options.env;
      }
      if (!win32TargetExecutableExists(resolvedInner.file, spawnEnv)) {
        const missingChild = spawn(resolvedInner.file, resolvedInner.args, {
          cwd: options.cwd,
          env: spawnEnv,
          stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
          detached: false,
          windowsHide: true,
          shell: false,
        });
        return { child: missingChild, detached: false };
      }
      finalArgs = [
        ...headArgs,
        "--ctrl-pipe",
        ctrlPipe,
        ...(resolvedInner.rawCmdTail ? ["--raw-tail", resolvedInner.rawCmdTail] : []),
        "--",
        resolvedInner.file,
        ...(resolvedInner.rawCmdTail ? [] : resolvedInner.args),
      ];
    } else {
      finalArgs = ["--ctrl-pipe", ctrlPipe, ...args];
    }

    const child = spawn(program, finalArgs, {
      cwd: options.cwd,
      env: spawnEnv,
      stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
      detached: false,
      windowsHide: true,
      shell: false,
    });
    registerWin32OwnedChild(child, ctrlPipe);
    return { child, detached: false, ctrlPipe };
  }

  const spec: ProcessSpawnSpec = {
    program,
    args,
    cwd: options.cwd,
    env,
    stdio: options.stdio,
    detached: false,
  };
  const resolved = resolveSpawn(spec, "win32");
  const effectiveEnv = resolved.options.env ?? env;
  if (!win32TargetExecutableExists(resolved.file, effectiveEnv)) {
    const missingChild = spawn(resolved.file, resolved.args, resolved.options);
    return { child: missingChild, detached: false };
  }
  const helper = options.allowMissingHelperFallback
    ? findWinHelperBinary("fusa-run.exe", { env })
    : requireWinHelperBinary("fusa-run.exe", { env });

  if (helper === null) {
    const fallbackChild = spawn(resolved.file, resolved.args, resolved.options);
    return { child: fallbackChild, detached: false };
  }

  const fusaArgs = [
    "--ctrl-pipe",
    ctrlPipe,
    ...(resolved.rawCmdTail ? ["--raw-tail", resolved.rawCmdTail] : []),
    "--",
    resolved.file,
    ...(resolved.rawCmdTail ? [] : resolved.args),
  ];
  const child = spawn(helper, fusaArgs, {
    cwd: options.cwd,
    env: effectiveEnv,
    stdio: options.stdio ?? ["pipe", "pipe", "pipe"],
    detached: false,
    windowsHide: true,
    shell: false,
  });
  registerWin32OwnedChild(child, ctrlPipe);
  return { child, detached: false, ctrlPipe };
}

function registerWin32OwnedChild(child: ChildProcess, ctrlPipe: string): void {
  childControlPipes.set(child, ctrlPipe);
  const pid = child.pid;
  if (pid !== undefined) {
    liveFusaRunByPid.set(pid, child);
    child.once("exit", () => {
      if (liveFusaRunByPid.get(pid) === child) {
        liveFusaRunByPid.delete(pid);
      }
    });
  }
}

export function sendWin32Interrupt(child: Pick<ChildProcess, "pid" | "kill">): boolean {
  const pipeName = childControlPipes.get(child);
  if (!pipeName) return false;
  const sock = createConnection(pipeName);
  sock.on("error", () => {
    sock.destroy();
  });
  sock.once("connect", () => {
    sock.end("interrupt\n");
  });
  sock.unref();
  return true;
}

function systemTaskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  const sysRoot = env.SystemRoot || env.SYSTEMROOT || "C:\\Windows";
  return win32.join(sysRoot, "System32", "taskkill.exe");
}

export function runWin32TaskkillTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      execFile(
        systemTaskkillPath(),
        ["/pid", String(pid), "/t", "/f"],
        { timeout: PS_TIMEOUT_MS, windowsHide: true },
        () => resolve(),
      );
    } catch {
      resolve();
    }
  });
}

/** Closing fusa-run kills its Job Object; taskkill /t /f is the fallback. */
export async function killWin32ProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) return;
  const owned = liveFusaRunByPid.get(pid);
  if (owned) {
    if (owned.exitCode !== null || owned.signalCode !== null) return;
    try {
      if (owned.kill("SIGKILL")) return;
    } catch {
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
  }
  await runWin32TaskkillTree(pid);
}

export function queryProcessStartTimeSync(
  pid: number,
  options?: { platform?: NodeJS.Platform; env?: Record<string, string | undefined> },
): string | null {
  const platform = options?.platform ?? process.platform;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform !== "win32") {
    try {
      const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: PS_TIMEOUT_MS,
        env: { ...process.env, ...options?.env, LC_ALL: "C" },
      }).trim();
      return out === "" ? null : out;
    } catch {
      return null;
    }
  }

  const helper = findWinHelperBinary("fusa-run.exe", { env: options?.env });
  if (helper === null) return null;
  try {
    const out = execFileSync(helper, ["inspect", "--pid", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: WIN_HELPER_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    const parsed = JSON.parse(out) as { alive?: unknown; creationTime?: unknown };
    return parsed.alive === true && typeof parsed.creationTime === "string" && parsed.creationTime !== ""
      ? parsed.creationTime
      : null;
  } catch {
    return null;
  }
}

export function queryProcessStartTime(
  pid: number,
  options?: { platform?: NodeJS.Platform; env?: Record<string, string | undefined> },
): Promise<string | null> {
  const platform = options?.platform ?? process.platform;
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  if (platform !== "win32") {
    return new Promise((resolve) => {
      try {
        execFile(
          "ps",
          ["-o", "lstart=", "-p", String(pid)],
          {
            timeout: PS_TIMEOUT_MS,
            killSignal: "SIGKILL",
            env: { ...process.env, ...options?.env, LC_ALL: "C" },
          },
          (err, stdout) => {
            if (err) return resolve(null);
            const text = stdout.trim();
            resolve(text === "" ? null : text);
          },
        );
      } catch {
        resolve(null);
      }
    });
  }

  const helper = findWinHelperBinary("fusa-run.exe", { env: options?.env });
  if (helper === null) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      execFile(
        helper,
        ["inspect", "--pid", String(pid)],
        {
          timeout: WIN_HELPER_PROBE_TIMEOUT_MS,
          windowsHide: true,
        },
        (err, stdout) => {
          if (err) return resolve(null);
          try {
            const parsed = JSON.parse(stdout) as { alive?: unknown; creationTime?: unknown };
            resolve(
              parsed.alive === true && typeof parsed.creationTime === "string" && parsed.creationTime !== ""
                ? parsed.creationTime
                : null,
            );
          } catch {
            resolve(null);
          }
        },
      );
    } catch {
      resolve(null);
    }
  });
}
