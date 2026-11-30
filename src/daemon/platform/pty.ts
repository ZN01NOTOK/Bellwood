// Invariant: all OS-specific interactive shell selection and PTY allocation stay isolated behind this platform module.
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

/**
 * Precondition: env contains the host environment; platform defaults to process.platform.
 * Postcondition: returns the interactive login shell for macOS, Linux, or Windows without passing non-interactive flags.
 */
export function resolveInteractiveShell(
  _env: Record<string, string | undefined>,
  _platform?: NodeJS.Platform,
  _exists?: (path: string) => boolean,
): InteractiveShellSpec {
  throw new Error("Not implemented");
}

/**
 * Precondition: base holds host environment variables and ownerTag is a validated term<id>:<nonce> owner tag.
 * Postcondition: strips daemon-internal HUB_* and AGENT_HUB_* variables, sets TERM=xterm-256color, COLORTERM=truecolor, and ENV_SESSION_OWNER_TAG, and preserves normal user tooling variables.
 */
export function buildTerminalEnv(
  _base: Record<string, string | undefined>,
  _options: { readonly ownerTag: string; readonly dims?: TerminalDimensions },
): Record<string, string> {
  throw new Error("Not implemented");
}

/**
 * Postcondition: returns the default platform PtyDriver backed by the prebuilt native PTY runtime, throwing a descriptive error if the runtime is unavailable.
 */
export function createDefaultPtyDriver(): PtyDriver {
  throw new Error("Not implemented");
}
