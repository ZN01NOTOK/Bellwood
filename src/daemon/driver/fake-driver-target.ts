import { PassThrough } from "node:stream";
import type { Target } from "../platform/owned-execution.ts";

export function fakeDriverTarget(pid: number, { autoExitOnStdinEnd = false } = {}) {
  let resolveExit!: (result: Awaited<Target["main"]>) => void;
  const child = {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    main: new Promise((resolve) => (resolveExit = resolve)),
    signal: (sig) => finish(null, sig),
  } satisfies Target;
  function finish(code: number | null, signal: NodeJS.Signals | null): boolean {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    child.exitCode = code;
    child.signalCode = signal;
    child.stdout.end();
    child.stderr.end();
    resolveExit({ code, signal });
    return true;
  }
  if (autoExitOnStdinEnd) child.stdin.once("finish", () => finish(0, null));
  return child;
}
