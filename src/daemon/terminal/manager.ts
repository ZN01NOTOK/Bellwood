import { statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { clampTerminalDimensions, TERMINAL_MAX_PER_PM, TERMINAL_MAX_CONCURRENT, TERMINAL_MAX_EXITED_RETAINED, TERMINAL_EXIT_RETAIN_MS } from "../../shared/index.ts";
import { makeTerminalOwnerTag } from "../platform/process-tag.ts";
import { buildTerminalEnv, resolveInteractiveShell } from "../platform/pty.ts";
import { TerminalSession } from "./session.ts";
import type { ApiErrorCode } from "../../shared/errors.ts";
import type {
  OpenTerminalRequest,
  OpenTerminalResponse,
  PmId,
  TerminalCloseReason,
  TerminalId,
  TerminalSessionSummary,
} from "../../shared/index.ts";
import type { PtyDriver, PtyProcess } from "../platform/pty.ts";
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
  send(data: string, flushed?: () => void): void;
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

export function createTerminalManager(options: TerminalManagerOptions): TerminalManager {
  const active = new Map<TerminalId, TerminalSession>();
  const retained = new Map<TerminalId, { session: TerminalSession; timer: NodeJS.Timeout }>();
  let closing = false;
  let sequence = 0;
  const forget = (id: TerminalId) => {
    clearTimeout(retained.get(id)?.timer);
    retained.delete(id);
  };
  const retire = (session: TerminalSession) => {
    const id = session.summary.id;
    active.delete(id);
    if (closing) return;
    const timer = setTimeout(() => forget(id), options.exitRetainMs ?? TERMINAL_EXIT_RETAIN_MS).unref();
    retained.set(id, { session, timer });
    while (retained.size > TERMINAL_MAX_EXITED_RETAINED) forget(retained.keys().next().value!);
  };
  const lookup = (id: TerminalId) => active.get(id) ?? retained.get(id)?.session;
  const forPm = (pmId: PmId) => [...active.values()].filter((s) => s.summary.pmId === pmId);
  return {
    async open(pmId, input = {}) {
      if (closing) throw new TerminalManagerError("shutting_down", 503, "Terminal service is stopping");
      const sessions = forPm(pmId);
      const folder = options.folders.resolve(pmId, input.folderId ?? sessions[0]?.summary.folderId);
      if (!folder || !statSync(folder.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new TerminalManagerError("not_found", 404, "Project folder is unavailable");
      if (folder.archived) throw new TerminalManagerError("conflict", 409, "Project is archived");
      const reuse = sessions.find((s) => s.summary.folderId === folder.folderId);
      if (reuse && !reuse.stopping && reuse.summary.status === "running") return { terminal: reuse.summary, reused: true };
      if (sessions.length >= (options.maxPerPm ?? TERMINAL_MAX_PER_PM)) throw new TerminalManagerError("conflict", 409, "End the current terminal first");
      if (active.size >= (options.maxConcurrent ?? TERMINAL_MAX_CONCURRENT)) throw new TerminalManagerError("busy", 429, "Too many active terminals");
      const id = randomUUID();
      const tagId = ++sequence;
      const tag = makeTerminalOwnerTag(tagId, options.tagNonce);
      const base = options.baseEnv ?? process.env;
      const shell = resolveInteractiveShell(base);
      const env = buildTerminalEnv(base, { ownerTag: makeTerminalOwnerTag(tagId, options.tagNonce, options.parentTag) });
      const dims = clampTerminalDimensions(input.cols, input.rows);
      const now = (options.now ?? Date.now)();
      const summary: TerminalSessionSummary = {
        id, pmId, folderId: folder.folderId, folderName: folder.folderName, cwd: folder.cwd, status: "running", ...dims,
        exitCode: null, signal: null, closeReason: null, createdAt: now, updatedAt: now, exitedAt: null,
      };
      let proc: PtyProcess;
      try {
        proc = options.ptyDriver.spawn({ ...shell, cwd: folder.cwd, env, ...dims });
      } catch (error) {
        options.log?.(`Could not start project terminal: ${String(error)}`);
        throw new TerminalManagerError("unavailable", 501, "Could not start the interactive shell");
      }
      try {
        active.set(id, new TerminalSession(summary, proc, options, tagId, tag, retire));
      } catch (error) {
        proc.kill("SIGKILL");
        throw error;
      }
      return { terminal: summary, reused: false };
    },
    list(pmId) {
      return [...active.values(), ...Array.from(retained.values(), (item) => item.session)].map((s) => s.summary).filter((s) => pmId === undefined || s.pmId === pmId);
    },
    get: (id) => lookup(id)?.summary ?? null,
    attach(id, socket) {
      const session = lookup(id);
      if (!session || closing) return false;
      session.attach(socket);
      return true;
    },
    async end(id, reason = "user_ended") {
      const session = lookup(id);
      if (!session) return false;
      await session.end(reason);
      forget(id);
      return true;
    },
    async onPmArchived(pmId) {
      await Promise.all(forPm(pmId).map((s) => s.end("pm_archived")));
    },
    async onFolderDetached(pmId, folderId) {
      await Promise.all(forPm(pmId).filter((s) => s.summary.folderId === folderId).map((s) => s.end("folder_detached")));
    },
    activeTagIds: () => new Set(Array.from(active.values(), (s) => s.tagId)),
    async shutdown() {
      closing = true;
      for (const id of retained.keys()) forget(id);
      await Promise.all(Array.from(active.values(), (s) => s.end("daemon_shutdown")));
    },
  };
}
