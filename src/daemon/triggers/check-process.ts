import type { ChildProcess } from "node:child_process";
import {
  PROBE_SHUTDOWN_DRAIN_MS, STDIO_DRAIN_MS, TRIGGER_CHECK_INPUT_BYTES, TRIGGER_CHECK_OUTPUT_BYTES, TRIGGER_CHECK_TIMEOUT_MS,
} from "../../shared/limits.ts";
import { checkTriggerScript } from "../../shared/trigger-event.ts";
import { forceKillTree, killFreshGroup, termGroupAfterExit } from "../driver/process.ts";
import { checkOutput, type CheckResult } from "./check-protocol.ts";
import { createSandboxedLauncher } from "./launch.ts";
import type { TriggerLaunchOptions } from "./sandbox.ts";

export interface CheckLaunch {
  id: number;
  cwd: string | null;
  command: string;
  input: string;
  signal: AbortSignal;
  current(): boolean;
  retainUntil?(cleanup: Promise<unknown>): void;
}

export function createCheckLauncher(options: TriggerLaunchOptions) {
  const launch = createSandboxedLauncher(options, observe, {
    beforeSpawn(job) {
      if (!job.current()) throw new Error("Stale check");
      job.signal.throwIfAborted();
    },
  });
  return async (job: CheckLaunch): Promise<CheckResult> => {
    if (Buffer.byteLength(job.input) > TRIGGER_CHECK_INPUT_BYTES) return { result: "failed", reason: "input" };
    if (checkTriggerScript(job.command)) return { result: "failed", reason: "launch" };
    const deadline = performance.now() + TRIGGER_CHECK_TIMEOUT_MS;
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), TRIGGER_CHECK_TIMEOUT_MS);
    const signal = AbortSignal.any([job.signal, timeout.signal]);
    const expired = () => timeout.signal.aborted || performance.now() >= deadline;
    let abort!: () => void;
    const cancelled = new Promise<null>((resolve) => { abort = () => resolve(null); });
    signal.addEventListener("abort", abort, { once: true });
    let stale = false;
    let result: CheckResult;
    try {
      const pending = launch({ ...job, signal, current: () => {
        signal.removeEventListener("abort", abort);
        stale = !job.current();
        return !stale && !expired();
      } }).catch((): CheckResult => ({ result: "failed", reason: "launch" }));
      // Preparation can still write private files after the caller's deadline.
      const outcome = await Promise.race([pending, cancelled]);
      if (outcome === null) job.retainUntil?.(pending);
      result = outcome ?? { result: "cancelled" };
    } finally {
      signal.removeEventListener("abort", abort);
      clearTimeout(timer);
    }
    if (job.signal.aborted) return { result: "cancelled" };
    if (expired()) return { result: "failed", reason: "timeout" };
    return stale ? { result: "stale" } : result;
  };
}

async function observe(child: ChildProcess, detached: boolean, job: CheckLaunch): Promise<CheckResult> {
  const stdin = child.stdin!;
  const stdout = child.stdout!;
  const stderr = child.stderr!;
  const bytes = Buffer.alloc(TRIGGER_CHECK_OUTPUT_BYTES);
  let size = 0;
  let failure: CheckResult | undefined;
  let drain: NodeJS.Timeout | undefined;
  let killing: Promise<void> | undefined;
  let finish!: (code: number | null) => void;
  const closed = new Promise<number | null>((resolve) => { finish = resolve; });

  const stop = (result: CheckResult) => {
    if (failure) return;
    failure = result;
    drain ??= setTimeout(() => finish(null), PROBE_SHUTDOWN_DRAIN_MS);
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      killing = forceKillTree(child.pid, detached).catch(() => killFreshGroup(child));
    }
  };
  const abort = () => stop({ result: "cancelled" });
  const io = () => stop({ result: "failed", reason: "io" });
  const onExit = () => {
    termGroupAfterExit(child);
    drain ??= setTimeout(() => finish(null), STDIO_DRAIN_MS);
  };
  const onClose = (code: number | null) => {
    if (killing) void killing.then(() => finish(code));
    else finish(code);
  };
  child.once("exit", onExit).once("close", onClose);
  child.on("error", () => stop({ result: "failed", reason: "launch" }));
  stdin.on("error", io);
  stderr.on("error", io).resume();
  stdout.on("error", io).on("data", (chunk: Buffer) => {
    if (failure) return;
    if (chunk.length > bytes.length - size) stop({ result: "failed", reason: "overflow" });
    else size += chunk.copy(bytes, size);
  });
  job.signal.addEventListener("abort", abort, { once: true });
  if (job.signal.aborted) abort();
  else stdin.end(job.input);
  const code = await closed;
  clearTimeout(drain);
  job.signal.removeEventListener("abort", abort);
  child.off("exit", onExit).off("close", onClose);
  const complete = stdin.writableFinished && stdout.readableEnded && stderr.readableEnded;
  stdin.destroy();
  stdout.destroy();
  stderr.destroy();
  if (failure) return failure;
  if (code !== 0) return { result: "failed", reason: "exit" };
  if (!complete) return { result: "failed", reason: "io" };
  return checkOutput(bytes.subarray(0, size));
}
