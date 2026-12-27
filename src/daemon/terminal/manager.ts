import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { designTerminal } from "../../vendors/claude/design.ts";
import type { Db } from "../store/index.ts";
import { randomInt, randomUUID } from "node:crypto";
import {
  clampTerminalDimensions,
  sameTerminalTarget,
  terminalTargetOf,
  TERMINAL_OPEN_REQUESTS_MAX,
  TERMINAL_MAX_PER_PM,
  TERMINAL_MAX_CONCURRENT,
  TERMINAL_MAX_EXITED_RETAINED,
  TERMINAL_EXIT_RETAIN_MS,
} from "../../shared/index.ts";
import { makeTerminalOwnerTag } from "../platform/process-tag.ts";
import { buildTerminalEnv, resolveInteractiveShell } from "../platform/pty.ts";
import { TerminalSession } from "./session.ts";
import type { terminalOwners } from "./ownership.ts";
import type { ApiErrorCode } from "../../shared/errors.ts";
import type {
  OpenTerminalRequest,
  OpenTerminalResponse,
  PmId,
  TerminalCloseReason,
  TerminalId,
  TerminalSessionSummary,
  TerminalTarget,
} from "../../shared/index.ts";
import type { PtyDriver, PtyProcess } from "../platform/pty.ts";
import type { ProcessLedger } from "../process-ledger.ts";

export type TerminalReapScope =
  | { readonly kind: "roots"; readonly roots: readonly string[] }
  | { readonly kind: "exclusive_tag" };

export interface ResolvedTerminalTarget {
  readonly pmId: PmId;
  readonly target: TerminalTarget;
  readonly folderName: string;
  readonly cwd: string;
  readonly archived: boolean;
}

export interface TerminalTargetResolver {
  resolve(pmId: PmId, requested?: TerminalTarget, opts?: { allowExistingHome?: boolean }): ResolvedTerminalTarget | null;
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
  readonly owners?: ReturnType<typeof terminalOwners>;
  readonly designBinary?: () => string | null;
  readonly db: Db;
  readonly targets: TerminalTargetResolver;
  readonly ptyDriver: PtyDriver;
  readonly tagNonce: string;
  readonly parentTag?: string;
  readonly baseEnv?: Record<string, string | undefined>;
  readonly processLedger?: Pick<ProcessLedger, "track">;
  readonly reapTagged?: (tag: string, scope: TerminalReapScope) => Promise<void>;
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

export interface TerminalActivityWaitOptions {
  readonly signal?: AbortSignal;
  readonly wakeOnData?: boolean;
  readonly settleMs?: number;
}

export interface TerminalManager {
  recovering(pmId: PmId): boolean;
  receipt(pmId: PmId, clientId: string): TerminalId | null;
  designDirectory(pmId: PmId, folderId: number): string | null;
  retryCleanup(id: TerminalId): Promise<void>;
  designAvailable(): boolean;
  /**
   * Precondition: pmId identifies an active unarchived PM (with attached project folders, or folderless using the user's home directory).
   * Postcondition: returns the PM's live terminal (reusing it when the resolved target matches) or spawns a new PTY within daemon concurrency caps; throws TerminalManagerError with conflict, not_found, busy, unavailable, or shutting_down otherwise.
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

  read(terminalId: TerminalId): string | null;

  write(terminalId: TerminalId, data: string): boolean;

  waitForActivity(terminalId: TerminalId, waitMs: number, options?: TerminalActivityWaitOptions): Promise<void>;

  onChange(listener: (pmId: PmId) => void): () => void;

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
  const listeners = new Set<(pmId: PmId) => void>();
  let closing = false;
  const notify = (pmId: PmId) => {
    if (closing) return;
    for (const fn of listeners) fn(pmId);
  };
  const { db, now = Date.now } = options;
  // Live receipts from a previous daemon belong to shells that can no longer be attached.
  db.run("UPDATE terminal_open_requests SET expires_at = ? WHERE expires_at IS NULL", now() + TERMINAL_EXIT_RETAIN_MS);
  const record = (pmId: PmId, clientId: string | undefined, id: TerminalId) => {
    if (clientId !== undefined) db.run("INSERT INTO terminal_open_requests (pm_id, client_id, terminal_id) VALUES (?, ?, ?)", pmId, clientId, id);
  };
  const forget = (id: TerminalId) => {
    clearTimeout(retained.get(id)?.timer);
    retained.delete(id);
  };
  const retire = (session: TerminalSession) => {
    const id = session.summary.id;
    active.delete(id);
    try {
      db.run("UPDATE terminal_open_requests SET expires_at = ? WHERE terminal_id = ? AND expires_at IS NULL", now() + TERMINAL_EXIT_RETAIN_MS, id);
    } catch (err) {
      // A live receipt still rejects retries for this exited shell if storage is unavailable.
      options.log?.(`Could not expire terminal requests: ${String(err)}`);
    }
    const remaining = (options.exitRetainMs ?? TERMINAL_EXIT_RETAIN_MS) - (now() - session.summary.exitedAt!);
    if (closing || session.summary.cleanupFailed || session.summary.closeReason === "user_ended" || remaining <= 0) return;
    const timer = setTimeout(() => forget(id), remaining).unref();
    retained.set(id, { session, timer });
    while (retained.size > TERMINAL_MAX_EXITED_RETAINED) forget(retained.keys().next().value!);
  };
  const lookup = (id: TerminalId) => active.get(id) ?? retained.get(id)?.session;
  const forPm = (pmId: PmId) => [...active.values()].filter((s) => s.summary.pmId === pmId);
  const designProgram = () => {
    const path = options.designBinary?.();
    if (!path || !isAbsolute(path) || (process.platform === "win32" && !/\.exe$/i.test(path))) return null;
    try {
      if (!statSync(path).isFile()) return null;
      if (process.platform !== "win32") accessSync(path, constants.X_OK);
      return path;
    } catch {
      return null;
    }
  };
  return {
    recovering: (pmId) => !!options.owners?.blocks(pmId) && !forPm(pmId).length,
    designAvailable: () => !closing && designProgram() !== null,
    receipt: (pmId, clientId) => db.get<{ terminal_id: string }>(
      "SELECT terminal_id FROM terminal_open_requests WHERE pm_id = ? AND client_id = ? AND (expires_at IS NULL OR expires_at > ?)",
      pmId, clientId, now(),
    )?.terminal_id ?? null,
    designDirectory(pmId, folderId) {
      const target = options.targets.resolve(pmId, { kind: "folder", folderId });
      return target && !target.archived && statSync(target.cwd, { throwIfNoEntry: false })?.isDirectory() ? target.cwd : null;
    },
    async open(pmId, input = {}) {
      if (closing) throw new TerminalManagerError("shutting_down", 503, "Terminal service is stopping");
      const sessions = forPm(pmId);
      const liveSessions = sessions.filter((s) => !s.stopping && s.summary.status === "running");
      const liveTarget = liveSessions[0] ? terminalTargetOf(liveSessions[0].summary) : undefined;
      const requested: TerminalTarget | undefined =
        input.folderId === undefined
          ? liveTarget
          : input.folderId === null
            ? { kind: "home" }
            : { kind: "folder", folderId: input.folderId };
      const resolved = options.targets.resolve(pmId, requested, { allowExistingHome: liveTarget?.kind === "home" });
      if (!resolved) throw new TerminalManagerError("not_found", 404, "Project folder is unavailable");
      if (resolved.archived) throw new TerminalManagerError("conflict", 409, "Project is archived");
      if (!statSync(resolved.cwd, { throwIfNoEntry: false })?.isDirectory()) {
        throw new TerminalManagerError("not_found", 404, resolved.target.kind === "home" ? "Home directory is unavailable" : "Project folder is unavailable");
      }
      const { clientId } = input;
      if (input.design && (!clientId || input.folderId == null || resolved.target.kind !== "folder")) {
        throw new TerminalManagerError("invalid", 400, "Select a project folder for Design");
      }
      const reuse = liveSessions.find((s) => sameTerminalTarget(terminalTargetOf(s.summary), resolved.target));
      if (clientId !== undefined) {
        db.run("DELETE FROM terminal_open_requests WHERE expires_at <= ?", now());
        const receipt = db.get<{ terminal_id: string }>("SELECT terminal_id FROM terminal_open_requests WHERE pm_id = ? AND client_id = ?", pmId, clientId);
        if (receipt) {
          if (receipt.terminal_id === reuse?.summary.id && reuse.summary.design === input.design) {
            reuse.touchIdle();
            return { terminal: reuse.summary, reused: true };
          }
          throw new TerminalManagerError("conflict", 409, "This open request has ended");
        }
        if (db.get<{ count: number }>("SELECT count(*) AS count FROM terminal_open_requests")!.count >= TERMINAL_OPEN_REQUESTS_MAX) {
          throw new TerminalManagerError("busy", 429, "Too many recent terminal requests");
        }
      }
      if (reuse && !input.design && !reuse.summary.design) {
        reuse.touchIdle();
        record(pmId, clientId, reuse.summary.id);
        return { terminal: reuse.summary, reused: true };
      }
      if (sessions.length >= (options.maxPerPm ?? TERMINAL_MAX_PER_PM) || options.owners?.blocks(pmId)) {
        throw new TerminalManagerError("conflict", 409, "End the current terminal first");
      }
      const limit = options.maxConcurrent ?? TERMINAL_MAX_CONCURRENT;
      // Under pressure only the replay may be evicted. The owner still blocks that project.
      if (options.owners && active.size >= limit + TERMINAL_MAX_EXITED_RETAINED) {
        const failed = [...active.values()].find((s) => s.summary.cleanupFailed);
        if (failed) retire(failed);
      }
      if (active.size >= limit + TERMINAL_MAX_EXITED_RETAINED || [...active.values()].filter((s) => s.summary.status !== "exited").length >= limit) {
        throw new TerminalManagerError("busy", 429, "Too many active terminals");
      }
      const id = randomUUID();
      const tagId = randomInt(1, 2 ** 47);
      const tag = makeTerminalOwnerTag(tagId, options.tagNonce, undefined, resolved.target);
      const base = options.baseEnv ?? process.env;
      const env = buildTerminalEnv(base, { ownerTag: makeTerminalOwnerTag(tagId, options.tagNonce, options.parentTag, resolved.target) });
      const program = input.design ? designProgram() : null;
      if (input.design && !program) {
        throw new TerminalManagerError("unavailable", 501, "Design requires a local executable");
      }
      const shell = program ? designTerminal(program, env) : { ...resolveInteractiveShell(base), env };
      const dims = clampTerminalDimensions(input.cols, input.rows);
      const createdAt = now();
      const summary: TerminalSessionSummary = {
        ...(input.design && { design: input.design }),
        id, pmId, folderId: resolved.target.kind === "folder" ? resolved.target.folderId : null, folderName: resolved.folderName, cwd: resolved.cwd, status: "running", ...dims,
        exitCode: null, signal: null, closeReason: null, createdAt, updatedAt: createdAt, exitedAt: null,
      };
      record(pmId, clientId, id);
      let proc: PtyProcess;
      try {
        options.owners?.claim(tag, pmId);
        proc = options.ptyDriver.spawn({ ...shell, cwd: resolved.cwd, ...dims });
      } catch (error) {
        options.owners?.release(tag);
        db.run("DELETE FROM terminal_open_requests WHERE terminal_id = ?", id);
        options.log?.(`Could not start project terminal: ${String(error)}`);
        throw new TerminalManagerError("unavailable", 501, "Could not start the interactive shell");
      }
      try {
        active.set(id, new TerminalSession(summary, proc, options, tagId, tag, retire, notify));
      } catch (error) {
        proc.kill("SIGKILL");
        db.run("DELETE FROM terminal_open_requests WHERE terminal_id = ?", id);
        throw error;
      }
      notify(pmId);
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
    read: (id) => lookup(id)?.summary.design ? null : lookup(id)?.read() ?? null,
    write(id, data) {
      const session = active.get(id);
      return !session || session.summary.design || closing ? false : session.write(data);
    },
    async waitForActivity(id, waitMs, waitOptions) {
      const session = active.get(id);
      if (!session || closing) return;
      await session.waitForActivity(waitMs, waitOptions);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async end(id, reason = "user_ended") {
      const session = lookup(id);
      if (!session) return false;
      await session.end(reason);
      forget(id);
      return true;
    },
    async retryCleanup(id) {
      const session = active.get(id);
      if (session?.summary.cleanupFailed) await session.retryCleanup();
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
      listeners.clear();
      for (const id of retained.keys()) forget(id);
      await Promise.all(Array.from(active.values(), (s) => s.end("daemon_shutdown")));
    },
  };
}
