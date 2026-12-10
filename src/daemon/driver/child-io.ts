// Pure child-process spawn, stdio line framing, exit draining, and stale-process reaping with no session state decisions.
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  DriverError,
  KILL_WAIT_MS,
  STDERR_TAIL_CHARS,
  STDIO_DRAIN_MS,
  notFoundCode,
  type AgentVendor,
  type DriverOptions,
} from "../../shared/index.ts";
import { vendorSpec } from "../../shared/vendors.ts";
import { withChecklistEnv } from "../../vendors/_common/checklist.ts";
import { spawnOwnedProcess } from "../platform/index.ts";
import { trackChild } from "../process-ledger.ts";
import { errorMessage } from "./driver-helpers.ts";
import {
  forceKillTree,
  killChildAndWait,
  signalPid,
  signalTarget,
  streamClosed,
  termGroupAfterExit,
  waitForExit,
} from "./process.ts";
import { buildChildEnv } from "./protocol.ts";

interface SpawnDetachedChildInput {
  vendor: AgentVendor;
  binaryPath: string;
  command: string;
  args: string[];
  cwd: string;
  driverEnv: DriverOptions["env"];
  extraEnv: Record<string, string>;
  isShuttingDown: () => boolean;
  assertRunning: () => void;
  onCleanup?: () => void;
}

export async function spawnDetachedChild(input: SpawnDetachedChildInput): Promise<ChildProcessWithoutNullStreams> {
  let spawned: { child: ChildProcessWithoutNullStreams; detached: boolean };
  try {
    const resolvedDriverEnv = typeof input.driverEnv === "function" ? input.driverEnv() : input.driverEnv;
    spawned = spawnOwnedProcess(input.command, input.args, {
      cwd: input.cwd,
      env: withChecklistEnv(vendorSpec(input.vendor), buildChildEnv(process.env, { ...resolvedDriverEnv, ...input.extraEnv })),
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    input.onCleanup?.();
    throw new DriverError("spawn_failed", `${input.binaryPath}: ${errorMessage(error)}`, input.vendor);
  }
  const { child, detached } = spawned;
  trackChild(child, `agent:${input.vendor}`, { detached });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  } catch (error) {
    input.onCleanup?.();
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new DriverError(notFoundCode(input.vendor), `${input.binaryPath}: ${errorMessage(error)}`, input.vendor);
    }
    throw new DriverError("spawn_failed", `${input.binaryPath}: ${errorMessage(error)}`, input.vendor);
  }
  if (input.isShuttingDown()) {
    await killChildAndWait(child);
    input.onCleanup?.();
    input.assertRunning();
  }
  return child;
}

interface AttachChildStdioCallbacks {
  redactText: (text: string) => string;
  onLine: (rawLine: string) => void;
  onExitCleanup?: () => void;
  onExitDrained: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export function attachChildStdio(
  child: ChildProcessWithoutNullStreams,
  stderrTarget: { stderr: string },
  callbacks: AttachChildStdioCallbacks,
): void {
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrTarget.stderr = callbacks.redactText((stderrTarget.stderr + chunk).slice(-STDERR_TAIL_CHARS));
  });
  // Split on \n manually because node:readline also breaks on U+2028 and U+2029, which may appear inside JSON strings.
  let buffered = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffered += chunk;
    for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
      const line = buffered.slice(0, nl);
      buffered = buffered.slice(nl + 1);
      callbacks.onLine(line);
    }
  });
  // Use exit, not close; grandchildren may hold stdout open and close would wait forever.
  const drained = Promise.all([streamClosed(child.stdout), streamClosed(child.stderr)]);
  child.once("exit", (code, signal) => {
    callbacks.onExitCleanup?.();
    // Whatever the exit reason, signal the original process group once more to reap orphaned children.
    termGroupAfterExit(child);
    const timer = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, STDIO_DRAIN_MS);
    void drained.then(() => {
      clearTimeout(timer);
      if (buffered !== "") callbacks.onLine(buffered);
      buffered = "";
      callbacks.onExitDrained(code, signal);
    });
  });
}

interface ParseOutputLineCallbacks {
  onParsed: (obj: Record<string, unknown>, line: string, at: number) => void;
  onBadLine: (line: string) => void;
  onError: (error: unknown) => void;
}

export function parseOutputLine(rawLine: string, callbacks: ParseOutputLineCallbacks): void {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  try {
    if (line.trim() === "") return;
    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      obj = parsed as Record<string, unknown>;
    } catch {
      callbacks.onBadLine(line);
      return;
    }
    callbacks.onParsed(obj, line, Date.now());
  } catch (error) {
    callbacks.onError(error);
  }
}

export async function reapStaleProcess(pid: number, pgid: number, interruptGraceMs: number): Promise<void> {
  const target = signalTarget(pid);
  if (target !== null) signalPid(target, "SIGINT");
  if (await waitForExit(pid, interruptGraceMs)) {
    if (pgid === pid) termGroupAfterExit({ pid });
  } else {
    // Kill by group only when the child leads its own group (we spawned it detached); otherwise unrelated group members would die.
    await forceKillTree(pid, pgid === pid);
    await waitForExit(pid, KILL_WAIT_MS);
  }
}
