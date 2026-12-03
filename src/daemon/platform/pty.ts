import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, win32 } from "node:path";
import { constants } from "node:os";
import { ENV_SESSION_OWNER_TAG } from "../../shared/limits.ts";
import { envValueCaseInsensitive } from "../../shared/paths.ts";
import { requireWinHelperBinary } from "./win32/helper-bins.ts";
import type { TerminalDimensions } from "../../shared/terminal.ts";

export interface InteractiveShellSpec {
  readonly program: string;
  readonly args: readonly string[];
  readonly label: string;
}

export interface PtySpawnOptions {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cols: number;
  readonly rows: number;
}

export interface PtyExitEvent {
  readonly exitCode: number | null;
  readonly signal: string | null;
}

export interface PtyProcess {
  readonly pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(signal?: NodeJS.Signals): void;
  onData(listener: (chunk: string) => void): () => void;
  onExit(listener: (event: PtyExitEvent) => void): () => void;
}

export interface PtyDriver {
  spawn(options: PtySpawnOptions): PtyProcess;
}

export function resolveInteractiveShell(
  env: Record<string, string | undefined>,
  platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): InteractiveShellSpec {
  if (platform === "win32") {
    const systemRoot = envValueCaseInsensitive(env, "SystemRoot") ?? "C:\\Windows";
    const programFiles = envValueCaseInsensitive(env, "ProgramFiles") ?? "C:\\Program Files";
    const comSpec = envValueCaseInsensitive(env, "ComSpec");
    const system = win32.join(systemRoot, "System32");
    const programs = [
      win32.join(programFiles, "PowerShell", "7", "pwsh.exe"),
      win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ];
    const program = programs.find(exists) ?? comSpec ?? win32.join(system, "cmd.exe");
    return { program, args: [], label: win32.basename(program) };
  }
  const fallback = platform === "darwin" ? "/bin/zsh" : "/bin/bash";
  const program = env.SHELL || (exists(fallback) ? fallback : "/bin/sh");
  return { program, args: platform === "darwin" ? ["-l"] : [], label: basename(program) };
}

export function buildTerminalEnv(base: Record<string, string | undefined>, options: { ownerTag: string; dims?: TerminalDimensions }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !/^(?:AGENT_)?HUB_/i.test(key)) env[key] = value;
  }
  return { ...env, TERM: "xterm-256color", COLORTERM: "truecolor", [ENV_SESSION_OWNER_TAG]: options.ownerTag };
}

const esmRequire = createRequire(import.meta.url);
export function createDefaultPtyDriver(): PtyDriver {
  return {
    spawn({ program, args, cwd, env, cols, rows }) {
      const runtime = esmRequire("@lydell/node-pty") as typeof import("@lydell/node-pty");
      const windows = process.platform === "win32";
      const shell = runtime.spawn(windows ? requireWinHelperBinary("fusa-run.exe") : program,
        windows ? ["--terminal", "--", program, ...args] : [...args], { cwd, env: { ...env }, cols, rows, name: env.TERM });
      return {
        pid: shell.pid,
        write: (data) => shell.write(data),
        resize: (c, r) => shell.resize(c, r),
        pause: () => shell.pause(),
        resume: () => shell.resume(),
        kill: (signal) => windows ? shell.kill() : shell.kill(signal),
        onData(listener) {
          const sub = shell.onData(listener);
          return () => sub.dispose();
        },
        onExit(listener) {
          const sub = shell.onExit(({ exitCode, signal }) => listener({ exitCode, signal: Object.entries(constants.signals).find(([, n]) => n === signal)?.[0] ?? null }));
          return () => sub.dispose();
        },
      };
    },
  };
}
