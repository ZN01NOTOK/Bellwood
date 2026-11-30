// Invariant: TerminalManager is the single authority for interactive project shells, enforcing per-PM and daemon-wide caps, bounded UTF-8 scrollback, backpressure, idle TTL, and zero-orphan teardown.
import type { ApiErrorCode } from "../../shared/errors.ts";
import type {
  OpenTerminalRequest,
  OpenTerminalResponse,
  PmId,
  TerminalCloseReason,
  TerminalId,
  TerminalSessionSummary,
} from "../../shared/index.ts";
import type { PtyDriver } from "../platform/pty.ts";
import type { ProcessLedger } from "../process-ledger.ts";

export interface ResolvedTerminalFolder {
  readonly pmId: PmId;
  readonly folderId: number;
  readonly folderName: string;
  readonly cwd: string;
  readonly archived: boolean;
}

export interface TerminalFolderResolver {
  resolve(pmId: PmId, folderId?: number): ResolvedTerminalFolder | null;
}

export interface TerminalSocket {
  readonly bufferedAmount: number;
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onMessage(listener: (raw: string) => void): () => void;
  onClose(listener: () => void): () => void;
}

export class TerminalManagerError extends Error {
  readonly code: ApiErrorCode;
  readonly statusCode: number;

  constructor(code: ApiErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = "TerminalManagerError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface TerminalManagerOptions {
  readonly folders: TerminalFolderResolver;
  readonly ptyDriver: PtyDriver;
  readonly tagNonce: string;
  readonly parentTag?: string;
  readonly baseEnv?: Record<string, string | undefined>;
  readonly processLedger?: Pick<ProcessLedger, "track">;
  readonly reapTagged?: (tag: string, roots: readonly string[]) => Promise<void>;
  readonly now?: () => number;
  readonly idleTtlMs?: number;
  readonly exitRetainMs?: number;
  readonly maxConcurrent?: number;
  readonly maxPerPm?: number;
  readonly scrollbackMaxBytes?: number;
  readonly backpressureMaxBytes?: number;
  readonly killGraceMs?: number;
  readonly log?: (line: string) => void;
}

export interface TerminalManager {
  /**
   * Precondition: pmId identifies an active unarchived PM with at least one existing project folder.
   * Postcondition: returns the PM's live terminal (reusing it when cwd matches) or spawns a new PTY within daemon concurrency caps; throws TerminalManagerError with conflict, not_found, busy, or shutting_down otherwise.
   */
  open(pmId: PmId, input?: OpenTerminalRequest): Promise<OpenTerminalResponse>;

  /**
   * Postcondition: lists live and recently retained exited terminals for pmId, or all terminals when pmId is omitted.
   */
  list(pmId?: PmId): readonly TerminalSessionSummary[];

  /**
   * Postcondition: returns the summary for terminalId, or null if unknown or already evicted.
   */
  get(terminalId: TerminalId): TerminalSessionSummary | null;

  /**
   * Precondition: terminalId exists and socket is an open authenticated WebSocket adapter.
   * Postcondition: sends a ready frame with bounded UTF-8 replay, streams live output with backpressure pause/resume, forwards validated input/resize/ping frames, and cancels idle TTL while attached.
   */
  attach(terminalId: TerminalId, socket: TerminalSocket): boolean;

  /**
   * Postcondition: terminates the terminal's PTY process tree and tagged descendants, sends an exited frame to attached sockets, and removes it from active slots; returns false when unknown.
   */
  end(terminalId: TerminalId, reason?: TerminalCloseReason): Promise<boolean>;

  /**
   * Postcondition: terminates any terminal belonging to pmId (for example when the PM is archived).
   */
  onPmArchived(pmId: PmId): Promise<void>;

  /**
   * Postcondition: terminates any terminal bound to folderId when that folder is detached from its project.
   */
  onFolderDetached(pmId: PmId, folderId: number): Promise<void>;

  /**
   * Postcondition: returns the set of active numeric terminal tag IDs so SessionProcessReaper excludes live terminals from leaked-process reports.
   */
  activeTagIds(): ReadonlySet<number>;

  /**
   * Postcondition: marks the manager closing, rejects new open calls with shutting_down, stops all timers, kills every live PTY tree and tagged descendants, and waits for all exits before resolving.
   */
  shutdown(): Promise<void>;
}

/**
 * Postcondition: constructs a TerminalManager owning all interactive shell lifecycles for one daemon instance.
 */
export function createTerminalManager(_options: TerminalManagerOptions): TerminalManager {
  throw new Error("Not implemented");
}
