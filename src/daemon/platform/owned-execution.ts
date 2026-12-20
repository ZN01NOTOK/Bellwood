import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:os";
import { getSystemErrorName } from "node:util";
import type { observeLinux } from "./linux/observer.ts";

export type Observer = ReturnType<typeof observeLinux>;
export type Observe = (request: Parameters<typeof observeLinux>[2]) => Observer;
export type TargetRequest = Omit<Parameters<Observe>[0], "launchId">;
export type Target = Awaited<ReturnType<typeof startedTarget>>;
export type DriverChild = ChildProcessWithoutNullStreams | (Target & { stdin: NonNullable<Target["stdin"]> });

export async function startedTarget(observer: Observer) {
  const pid = await observer.started;
  if (pid === null) {
    const result = await observer.main;
    const code = result.kind === "failed" ? getSystemErrorName(-result.errno) : "EIO";
    throw Object.assign(new Error(`Target launch failed: ${code}`), { code });
  }
  const { stdin, stdout, stderr } = observer;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  const main = observer.main.then((result) => {
    if (result.kind === "exit") {
      exitCode = result.code;
      signalCode = (Object.keys(constants.signals) as NodeJS.Signals[]).find((name) => constants.signals[name] === result.signal) ?? null;
    }
    return { code: exitCode, signal: signalCode };
  });
  return {
    pid, stdin, stdout, stderr, main, signal: observer.signal,
    get exitCode() { return exitCode; },
    get signalCode() { return signalCode; },
  };
}
