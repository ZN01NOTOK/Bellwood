import type { ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_SESSION_OWNER_TAG, PROBE_EXIT_GRACE_MS, PROBE_SHUTDOWN_DRAIN_MS, STDIO_DRAIN_MS, TRIGGER_STDERR_TAIL_BYTES } from "../../shared/limits.ts";
import { formatWin32MxcUnavailableMessage } from "../../shared/win32-mxc.ts";
import { kernelReadonlySandboxAvailable } from "../driver/kernel-readonly.ts";
import { forceKillTree, killFreshGroup, signalChild, termGroupAfterExit } from "../driver/process.ts";
import { getWin32MxcSupportStatus } from "../driver/write-scope.ts";
import { makeTriggerOwnerTag, removeTreeWithRetry, sendWin32Interrupt, spawnOwnedProcess } from "../platform/index.ts";
import { trackChild } from "../process-ledger.ts";
import { cleanTerminalText, credentialFreeEnv } from "../setup/setup.ts";
import { triggerLines } from "./events.ts";
import { triggerSandboxLaunch, type TriggerLaunchOptions } from "./sandbox.ts";

export interface TriggerJob {
  id: number;
  command: string;
  /** The project's main folder at launch time, so moving it takes effect without editing the trigger. */
  cwd: string | null;
  signal: AbortSignal;
  onLine: (line: string) => void;
}

export interface TriggerExit {
  code: number | null;
  stderr: string;
  runtimeMs: number;
}

function checkedCwd(cwd: string | null): string {
  if (cwd === null) throw new Error("项目没有主文件夹，触发命令未执行");
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`项目主文件夹不存在，触发命令未执行：${cwd}`);
  return cwd;
}

export function createTriggerLauncher(options: TriggerLaunchOptions) {
  return createSandboxedLauncher(options, monitor);
}

const checkEnv = new Set([
  "PATH", "PATHEXT", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "PROGRAMFILES", "COMSPEC",
  "APPDATA", "LOCALAPPDATA", "LANG", "LC_ALL", "LC_CTYPE", "SHELL", "XDG_CONFIG_HOME",
]);

type LaunchJob = Omit<TriggerJob, "onLine">;

export function createSandboxedLauncher<Job extends LaunchJob, Result>(
  options: TriggerLaunchOptions,
  observe: (child: ChildProcess, detached: boolean, job: Job, platform: NodeJS.Platform) => Promise<Result>,
  check?: { beforeSpawn(job: Job): void },
) {
  const platform = options.platform ?? process.platform;
  const baseEnv = options.baseEnv ?? process.env;
  const wrap = { ...options.wrap, env: baseEnv };
  function unavailable() {
    if (platform !== "win32") return new Error("无法创建内核只读沙箱，触发命令未执行");
    const status = getWin32MxcSupportStatus(wrap);
    options.onWin32MxcRejected?.(status);
    return new Error(formatWin32MxcUnavailableMessage(status, { suffix: "触发命令必须使用内核只读沙箱，未执行" }));
  }

  return async (job: Job): Promise<Result> => {
    job.signal.throwIfAborted();
    const cwd = checkedCwd(job.cwd);
    if (!(options.sandboxAvailable?.() ?? kernelReadonlySandboxAvailable(platform, wrap))) throw unavailable();
    const tmpDir = mkdtempSync(join(realpathSync(tmpdir()), `bellwood-trigger-${job.id}-`));
    try {
      const preparation = triggerSandboxLaunch(options, { command: job.command, cwd }, tmpDir);
      const launch = await (check ? untilAborted(preparation, job.signal) : preparation);
      job.signal.throwIfAborted();
      if (launch === null) throw unavailable();
      const env = credentialFreeEnv(baseEnv);
      for (const key of Object.keys(env)) {
        const name = key.toUpperCase();
        if (["TMPDIR", "TEMP", "TMP", ENV_SESSION_OWNER_TAG].includes(name) || (check && !checkEnv.has(name))) delete env[key];
      }
      const childEnv = {
        ...env, TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir,
        [ENV_SESSION_OWNER_TAG]: makeTriggerOwnerTag(job.id, options.tagNonce, baseEnv[ENV_SESSION_OWNER_TAG]),
      };
      check?.beforeSpawn(job);
      const { child, detached } = spawnOwnedProcess(launch.command, launch.args, { cwd, env: childEnv, stdio: [check ? "pipe" : "ignore", "pipe", "pipe"] });
      trackChild(child, `trigger:${job.id}`, { detached });
      return await observe(child, detached, job, platform);
    } finally {
      await removeTreeWithRetry(tmpDir, { repairPosixPermissions: true });
    }
  };
}

async function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let reject!: (reason: unknown) => void;
  const promise = new Promise<never>((_, fail) => { reject = fail; });
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([pending, promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function monitor(child: ChildProcess, detached: boolean, job: TriggerJob, platform: NodeJS.Platform): Promise<TriggerExit> {
  const start = performance.now();
  let runtimeMs = 0;
  let error: Error | undefined;
  let grace: NodeJS.Timeout | undefined;
  let drain: NodeJS.Timeout | undefined;
  let killing: Promise<void> | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let settled = false;
  let finish!: (code: number | null) => void;
  const completion = new Promise<number | null>((resolve) => { finish = resolve; });
  const lines = triggerLines((line) => {
    if (!job.signal.aborted) job.onLine(line);
  });
  const tail = Buffer.alloc(TRIGGER_STDERR_TAIL_BYTES);
  let size = 0;
  child.stdout!.on("data", lines.write);
  child.stdout!.once("end", lines.end);
  const onStderr = (chunk: Buffer) => {
    const kept = Math.min(size, Math.max(0, tail.length - chunk.length));
    tail.copyWithin(0, size - kept, size);
    size = kept + chunk.copy(tail, kept, Math.max(0, chunk.length - tail.length));
  };
  child.stderr!.on("data", onStderr);

  const stop = () => {
    deadline ??= setTimeout(() => finish(null), PROBE_EXIT_GRACE_MS + PROBE_SHUTDOWN_DRAIN_MS);
    const pid = child.pid;
    if (pid === undefined || child.exitCode !== null || child.signalCode !== null || grace !== undefined) return;
    grace = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      killing = forceKillTree(pid, detached).catch(() => { if (!settled) killFreshGroup(child); });
    }, PROBE_EXIT_GRACE_MS);
    try {
      if (platform === "win32") sendWin32Interrupt(child);
      else signalChild(child, "SIGTERM", platform);
    } catch {
      // Keep the escalation armed even when the interrupt transport fails.
    }
  };
  const onError = (err: Error) => {
    if (settled) return;
    error = err;
    stop();
  };
  const onExit = () => {
    runtimeMs = performance.now() - start;
    clearTimeout(grace);
    termGroupAfterExit(child);
    drain = setTimeout(() => onClose(child.exitCode), STDIO_DRAIN_MS);
  };
  const onClose = (code: number | null) => {
    if (killing) void killing.then(() => finish(code));
    else finish(code);
  };
  child.on("error", onError);
  child.stdout!.on("error", onError);
  child.stderr!.on("error", onError);
  child.once("exit", onExit);
  child.once("close", onClose);
  job.signal.addEventListener("abort", stop, { once: true });
  if (job.signal.aborted) stop();
  const code = await completion;
  settled = true;
  clearTimeout(deadline);
  clearTimeout(grace);
  clearTimeout(drain);
  job.signal.removeEventListener("abort", stop);
  child.off("exit", onExit).off("close", onClose);
  child.stdout!.off("data", lines.write).off("end", lines.end).destroy();
  child.stderr!.off("data", onStderr).destroy();
  lines.end();
  if (error) throw error;
  let offset = 0;
  while (offset < size && (tail[offset]! & 0xc0) === 0x80) offset++;
  return { code, stderr: cleanTerminalText(tail.toString("utf8", offset, size)).trimEnd(), runtimeMs };
}
