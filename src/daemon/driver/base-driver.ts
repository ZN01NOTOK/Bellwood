import { appendDeliverySuffix } from "../../shared/pm-agenda.ts";
import { withChecklistEnv } from "../../vendors/_common/checklist.ts";
import { vendorSpec } from "../../shared/vendors.ts";
// Shared session state machine for vendor drivers in src/vendors/<vendor>/driver.ts.
import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import {
  BACKGROUND_TASKS_HOLD_MAX_MS,
  CAPABILITY_RELAUNCH_NOTE,
  CRASH_RECOVERY_NOTE,
  DriverError,
  HANDOVER_DELIVERY_SUFFIX_RESERVE_BYTES,
  IDLE_CLOSE_MS,
  INTERRUPT_GRACE_MS,
  INTERRUPT_POST_ACK_GRACE_MS,
  KILL_WAIT_MS,
  LAST_EVENT_WRITE_MS,
  RELAUNCH_NOTE,
  RESTART_RECOVERY_NOTE,
  RUNNING_COMMANDS_TIMEOUT_MS,
  SHUTDOWN_GRACE_MS,
  SOFT_CLOSE_TURN_MAX_MS,
  START_TIMEOUT_MS,
  STDERR_TAIL_CHARS,
  STDIO_DRAIN_MS,
  USAGE_PUSH_MS,
  backgroundTasksKilledNote,
  isSandboxDriverErrorCode,
  notFoundCode,
  steerInterruptNote,
  type AgentSessionPatch,
  type AgentSessionRow,
  type AgentVendor,
  type ComposerCommand,
  type Driver,
  type DriverErrorCode,
  type DriverEvent,
  type DriverEventListener,
  type DriverOptions,
  type DriverSendInput,
  type DriverSendResult,
  type LaunchFiles,
  type MessageId,
  type SessionId,
  type SessionPreambleOptions,
  type TokenUsage,
  type Unsubscribe,
} from "../../shared/index.ts";
import type { VendorComposerBase } from "../vendors/types.ts";
import { idleDelayMs } from "./background-tasks.ts";
import { withMemoryAddDirs } from "./pm-memory-dirs.ts";
import { personaSeenAfterCompaction, personaSeenFromRow, takePersonaNote, type PersonaNoteTaken } from "./persona-note.ts";
import {
  forceKill,
  forceKillTree,
  killChildAndWait,
  signalChild,
  signalPid,
  signalTarget,
  streamClosed,
  termGroupAfterExit,
  waitForExit,
} from "./process.ts";
import { buildChildEnv } from "./protocol.ts";
import { measureTurnReservedBytes } from "../ledger/handover-budget.ts";
import { spawnOwnedProcess } from "../platform/index.ts";
import { trackChild } from "../process-ledger.ts";
import { takeSessionPreamble, type PreambleTaken } from "./session-preamble.ts";
import { consumePreWriteStop, coordinateSessionInterrupt } from "./stop-coordination.ts";
import { acquireDriverSessionExclusive } from "./session-exclusive.ts";
import { dropUserEntries, untakenReleaseEvents, type UntakenReleaseCause } from "./stop-untaken.ts";
import { applyProcTransition, runHandshakeTransition, runsTurnWhileClosing, type HardCloseReason, type SoftCloseReason } from "./proc-lifecycle.ts";
import { errorMessage, launchChanged, shouldRetireProcessAfterTurn, takePendingBatch, within, type BaseBatch, type BaseProc, type BaseSessionState, type BatchNotes, type DriverHealthSnapshot, type PendingBatchParts, type PendingEntry, type StartupOutcome } from "./driver-helpers.ts";

export { NO_NOTES, classifyStartupDriverError, classifyTurnErrorMessage, closingExitReason, createBaseSessionState, entryParts, errorMessage, flatEntryText, formatStartupExitDetail, isSessionPoisonedMessage, launchChanged, shouldRetireProcessAfterTurn, takePendingBatch, within } from "./driver-helpers.ts";
export type { BaseBatch, BaseProc, BaseSessionState, BatchNotes, DriverHealthSnapshot, PendingBatchParts, PendingEntry, SoftCloseReason, StartupOutcome } from "./driver-helpers.ts";

export const USAGE_THROTTLE_MS = USAGE_PUSH_MS;

export type BaseDriverOptions = Omit<DriverOptions, "executablePath"> & {
  composer: VendorComposerBase;
};

export type ResolvedBaseDriverOptions = Required<
  Pick<DriverOptions, "idleCloseMs" | "backgroundHoldMaxMs" | "interruptGraceMs" | "interruptPostAckGraceMs" | "softCloseTurnMaxMs" | "startTimeoutMs" | "shutdownGraceMs" | "commandsTimeoutMs" | "log">
> &
  Omit<BaseDriverOptions, "composer">;

export abstract class BaseSessionDriver<
  TProc extends BaseProc<any>,
  TBatch extends BaseBatch,
  TState extends BaseSessionState<TProc, TBatch>,
> implements Driver
{
  protected readonly vendor: AgentVendor;
  protected readonly opts: ResolvedBaseDriverOptions;
  protected readonly composer: VendorComposerBase;
  protected readonly sessions = new Map<SessionId, TState>();
  readonly #listeners = new Set<DriverEventListener>();
  readonly #health = new Map<SessionId, DriverHealthSnapshot>();
  #authEpoch = 0;
  readonly #pendingLaunchAuth = new Map<SessionId, { authEpoch: number; credentialRevision: string | null }>();
  protected shuttingDown = false;
  protected requestSeq = 0;
  /** Listener errors raised while reporting a listener error go to stderr only, to avoid infinite recursion. */
  #reportingListenerError = false;

  protected constructor(vendor: AgentVendor, { composer, ...options }: BaseDriverOptions) {
    this.vendor = vendor;
    this.composer = composer;
    this.opts = {
      idleCloseMs: IDLE_CLOSE_MS,
      backgroundHoldMaxMs: BACKGROUND_TASKS_HOLD_MAX_MS,
      interruptGraceMs: INTERRUPT_GRACE_MS,
      interruptPostAckGraceMs: INTERRUPT_POST_ACK_GRACE_MS,
      softCloseTurnMaxMs: SOFT_CLOSE_TURN_MAX_MS,
      startTimeoutMs: START_TIMEOUT_MS,
      shutdownGraceMs: SHUTDOWN_GRACE_MS,
      commandsTimeoutMs: RUNNING_COMMANDS_TIMEOUT_MS,
      log: (line: string) => console.error(line),
      ...options,
    };
  }

  protected abstract createSessionState(id: SessionId): TState;
  protected abstract takeBatch(st: TState): TBatch | null;
  protected abstract startup(
    st: TState,
    batch: TBatch,
    existing: TProc | null,
    files: LaunchFiles | null,
  ): Promise<void>;
  protected abstract writeBatch(st: TState, proc: TProc, batch: TBatch): Promise<void>;
  protected abstract spawnIdleProcess(st: TState, resume: boolean): Promise<TProc>;
  protected abstract resumeFor(st: TState): boolean;
  protected abstract identifyStaleProcess(pid: number, row: AgentSessionRow): Promise<number | null>;
  protected filterStaleRow?(row: AgentSessionRow): boolean;
  protected abstract onParsedLine(
    st: TState,
    proc: TProc,
    obj: Record<string, unknown>,
    rawLine: string,
    at: number,
  ): void;
  protected abstract onProcessClose(
    st: TState,
    proc: TProc,
    code: number | null,
    signal: NodeJS.Signals | null,
    resolveExited: () => void,
  ): void;

  protected sendInterrupt(_st: TState, _proc: TProc): void {}
  protected triggerSteerInterrupt(st: TState, proc: TProc): void { st.steerInterruptPending = true; this.sendInterrupt(st, proc); }
  protected markMidTurnBatchesStopped?(st: TState): void;
  abstract send(sessionId: SessionId, input: DriverSendInput): Promise<DriverSendResult>;

  async interrupt(sessionId: SessionId): Promise<void> {
    const st = this.sessions.get(sessionId);
    if (!st) return;
    await coordinateSessionInterrupt<TProc, TBatch, TState>(st, {
      dropPendingUsers: (s) => this.dropPendingUsers(s),
      stopIdleBackgroundTasks: (s, p) => this.stopIdleBackgroundTasks(s, p),
      isBusy: (s) => this.busy(s),
      sendInterrupt: (s, p) => this.sendInterrupt(s, p),
      signalInterrupt: (s, p) => this.sigintForInterrupt(s, p),
      ...(this.markMidTurnBatchesStopped ? { markMidTurnBatchesStopped: (s) => this.markMidTurnBatchesStopped!(s) } : {}),
    });
  }

  onEvent(listener: DriverEventListener): Unsubscribe {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  isRunning(sessionId: SessionId): boolean {
    const proc = this.sessions.get(sessionId)?.proc;
    return Boolean(proc && !proc.closing);
  }

  isBusy(sessionId: SessionId): boolean {
    const st = this.sessions.get(sessionId);
    if (!st) return false;
    return st.deliveringCount > 0 || st.starting !== null || this.busy(st);
  }

  markEnding(sessionId: SessionId): void {
    const st = this.state(sessionId);
    st.ended = true;
    st.pending = [];
    st.recoveryNote = false; st.crashNote = false; st.steerInterruptPending = false; st.steerNotice = null;
    st.relaunchNote = null; st.killedNote = null;
    this.#pendingLaunchAuth.delete(st.id);
    this.clearTimer(st, "idleTimer");
  }

  invalidateAuth(): void {
    this.#authEpoch++;
    for (const st of this.sessions.values()) {
      const proc = st.proc;
      if (!proc || proc.closing || this.busy(st) || st.starting !== null || st.deliveringCount > 0 || st.background.active) continue;
      this.clearTimer(st, "idleTimer");
      this.#softClose(st, proc, "auth_refresh");
    }
  }

  isSessionExclusiveHeld(sessionId: SessionId): boolean { return this.sessions.get(sessionId)?.exclusiveHeld === true; }
  acquireSessionExclusive(sessionId: SessionId): Promise<(() => void) | null> {
    if (this.shuttingDown) return Promise.resolve(null);
    return acquireDriverSessionExclusive<TProc, TBatch, TState>(this.state(sessionId), {
      isShuttingDown: () => this.shuttingDown, isBusy: (s) => this.busy(s), hasPendingTurn: (s) => this.hasPendingTurn(s),
      clearIdleTimer: (s) => this.clearTimer(s, "idleTimer"), closeStdin: (s, p, r) => { this.#softClose(s, p, r); },
      settled: (s) => this.settled(s), pumpAfterRelease: (s) => { void this.pump(s).catch((e: unknown) => this.logSession(s.id, `post-exclusive pump failed: ${errorMessage(e)}`)); },
    });
  }
  invalidateVendorAuth(vendor: AgentVendor): void { if (vendor === this.vendor) this.invalidateAuth(); }

  async start(sessionId: SessionId): Promise<void> {
    this.assertRunning();
    const st = this.state(sessionId);
    this.assertNotEnded(st);
    for (;;) {
      if (st.starting) return st.starting;
      this.assertNotEnded(st);
      if (st.exclusiveHeld) { await new Promise<void>((r) => st.settleWaiters.push(r)); this.assertRunning(); continue; }
      const proc = st.proc;
      if (proc?.closing) {
        await proc.exited;
        this.assertRunning();
        continue;
      }
      if (proc) {
        if (proc.initSeen || st.inFlight.length > 0) return;
        const batch = this.takeBatch(st);
        return batch ? this.runStartup(st, batch, proc) : undefined;
      }
      const batch = this.takeBatch(st);
      if (batch) return this.runStartup(st, batch, null);
      const promise: Promise<void> = this.spawnIdleProcess(st, this.resumeFor(st))
        .then((p) => {
          this.abortIfStopped(st, p);
          if (!p.closing && !this.busy(st) && !this.hasPendingTurn(st) && !st.background.active && (p.retireReason !== null || p.authEpoch !== this.#authEpoch)) {
            this.#softClose(st, p, "auth_refresh");
          } else {
            this.armIdle(st, p);
          }
        })
        .finally(() => {
          if (st.starting === promise) st.starting = null;
          this.#notifyIfQuiescent(st);
        });
      st.starting = promise;
      return promise;
    }
  }

  end(sessionId: SessionId): Promise<void> {
    const st = this.state(sessionId);
    if (st.ending) return st.ending;
    this.markEnding(sessionId);
    st.ending = this.#finishEnd(st);
    return st.ending;
  }

  async #finishEnd(st: TState): Promise<void> {
    for (;;) {
      if (st.starting) { await st.starting.catch(() => {}); continue; }
      if (st.exclusiveHeld && !this.shuttingDown) { await new Promise<void>((r) => st.settleWaiters.push(r)); continue; }
      const proc = st.proc;
      if (proc && this.busy(st) && !proc.closing) { await new Promise<void>((r) => st.settleWaiters.push(r)); continue; }
      break;
    }
    const proc = st.proc;
    if (proc) {
      this.clearTimer(st, "idleTimer");
      if (!proc.closing) this.#softClose(st, proc, "idle");
      else if (runsTurnWhileClosing(proc.closing, this.busy(st))) this.sigintForInterrupt(st, proc);
      await proc.exited;
    }
    this.update(st, { status: "ended", pid: null });
  }

  queryCommands(_sessionId: SessionId): Promise<ComposerCommand[] | null> {
    return Promise.resolve(null);
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const procs: TProc[] = [];
    for (const st of this.sessions.values()) {
      for (const w of st.settleWaiters.splice(0)) w();
      this.clearTimer(st, "idleTimer");
      this.clearTimer(st, "interruptTimer");
      const proc = st.proc;
      if (!proc) continue;
      procs.push(proc);
      this.#shutdownClose(st, proc);
    }
    if (procs.length > 0) {
      const all = Promise.all(procs.map((p) => p.exited));
      if ((await within(all, this.opts.shutdownGraceMs)) === "timeout") {
        await Promise.all(procs.map((p) => forceKill(p.child)));
        await within(all, KILL_WAIT_MS);
      }
    }
  }

  async cleanupStale(): Promise<void> {
    let rows: AgentSessionRow[];
    try {
      rows = this.opts.store.listWithProcess();
    } catch (error) {
      throw new DriverError("internal_error", `listWithProcess failed: ${errorMessage(error)}`, this.vendor);
    }
    const filtered = this.filterStaleRow ? rows.filter((row) => this.filterStaleRow!(row)) : rows;
    await Promise.all(filtered.map((row) => this.#cleanupStaleRow(row)));
  }

  async #cleanupStaleRow(row: AgentSessionRow): Promise<void> {
    const pid = row.pid;
    if (pid === null) return;
    if (this.sessions.get(row.id)?.proc?.child.pid === pid) return;
    const pgid = await this.identifyStaleProcess(pid, row);
    if (pgid !== null) {
      const target = signalTarget(pid);
      if (target !== null) signalPid(target, "SIGINT");
      if (await waitForExit(pid, this.opts.interruptGraceMs)) {
        if (pgid === pid) termGroupAfterExit({ pid });
      } else {
        // Kill by group only when the child leads its own group (we spawned it detached); otherwise unrelated group members would die.
        await forceKillTree(pid, pgid === pid);
        await waitForExit(pid, KILL_WAIT_MS);
      }
    }
    this.update(this.state(row.id), { pid: null, status: row.status === "ended" ? "ended" : "idle" });
  }

  protected state(id: SessionId): TState {
    let st = this.sessions.get(id);
    if (!st) {
      st = this.createSessionState(id);
      this.sessions.set(id, st);
    }
    return st;
  }

  protected isPending(st: TState, ids: MessageId[]): boolean {
    const covers = (batchIds: MessageId[]) => ids.every((id) => batchIds.includes(id));
    if (st.inFlight.some((b) => covers(b.messageIds))) return true;
    return st.pending.some((e) => covers(e.messageIds));
  }

  protected takePendingEntryBatch(st: TState): PendingBatchParts | null {
    st.pending = st.pending.filter((entry) => this.systemBatchCurrent(st, entry));
    const res = takePendingBatch(st.pending, (text) => this.composer.isCommand(text));
    if (!res) return null;
    st.pending = res.remaining;
    return res.taken;
  }

  protected hasPendingTurn(st: TState): boolean {
    return st.pending.some((entry) => !entry.rider);
  }

  private systemBatchCurrent(st: TState, batch: Pick<BaseBatch, "source" | "messageIds">): boolean {
    const validate = this.opts.canDeliverSystemMessage;
    return batch.source !== "system" || validate === undefined || batch.messageIds.every((id) => validate(st.id, id));
  }

  protected discardStaleSystemBatch(st: TState, proc: TProc, batch: TBatch): boolean {
    const entries = batch.entries;
    const current = entries?.filter((entry) => this.systemBatchCurrent(st, entry));
    if (entries === undefined ? this.systemBatchCurrent(st, batch) : current?.length === entries.length) return false;
    this.dropBatch(st, batch);
    if (current !== undefined) st.pending.unshift(...current);
    this.afterTurn(st, proc);
    return true;
  }

  protected takeNotesPrefixes(
    st: TState,
    options?: {
      takePersona?: boolean;
      fromRowOnFirstPersonaCheck?: boolean;
      turnBody?: { text: string; prefixes: readonly string[] };
      systemPrompt?: string | null;
      includeDeliverySuffix?: boolean;
      extraReserveBytes?: number;
    },
  ): { notes: BatchNotes; prefixes: string[] } {
    const persona =
      options?.takePersona === false
        ? null
        : this.takePersonaNote(st, options?.fromRowOnFirstPersonaCheck ?? true);
    const otherPrefixes = [
      st.recoveryNote ? RESTART_RECOVERY_NOTE : null,
      st.crashNote ? CRASH_RECOVERY_NOTE : null,
      st.relaunchNote,
      st.killedNote,
      st.steerNotice !== null ? steerInterruptNote(st.steerNotice.tools) : null,
      persona?.note ?? null,
    ].filter((p): p is string => p !== null);
    const preambleOptions: SessionPreambleOptions | undefined =
      options?.turnBody === undefined || !this.opts.sessionPreamble || st.preambleTaken
        ? undefined
        : {
            reservedBytes: measureTurnReservedBytes({
              text: options.turnBody.text,
              prefixes: [...otherPrefixes, ...options.turnBody.prefixes],
              ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
              extraReserveBytes:
                (options.includeDeliverySuffix !== false ? HANDOVER_DELIVERY_SUFFIX_RESERVE_BYTES : 0) +
                (options.extraReserveBytes ?? 0),
            }),
          };
    const preamble = this.takeSessionPreamble(st, preambleOptions);
    const notes: BatchNotes = {
      recovery: st.recoveryNote, crash: st.crashNote, relaunch: st.relaunchNote, killed: st.killedNote, steer: st.steerNotice,
      persona, preamble,
    };
    const prefixes = preamble === null || preamble.note === null ? otherPrefixes : [preamble.note, ...otherPrefixes];
    st.recoveryNote = false; st.crashNote = false; st.steerNotice = null;
    st.relaunchNote = null; st.killedNote = null;
    return { notes, prefixes };
  }

  protected enqueuePending(st: TState, entry: PendingEntry): void {
    if (st.stopRequested && st.stopEpoch > 0) entry.afterStopEpoch = st.stopEpoch;
    st.pending.push(entry);
  }

  /** On stop, queued user messages are cancelled but system messages stay queued. */
  protected dropPendingUsers(st: TState, keepAfterStopEpoch?: number): void {
    const { kept, dropped } = dropUserEntries(st.pending, keepAfterStopEpoch);
    st.pending = kept;
    if (dropped.length > 0) {
      this.emit(st.id, { type: "message.cancelled", messageIds: dropped, reason: "stop", at: Date.now() });
    }
  }

  protected consumeStoppedBatch(st: TState, batch: TBatch, proc?: TProc): boolean {
    if (!consumePreWriteStop(st, batch)) return false;
    this.dropBatch(st, batch, { clearSteerNote: true });
    this.releaseUntaken(st, [batch], "user_stop", Date.now());
    this.resolveInterrupt(st);
    if (proc && st.proc === proc && !proc.closing) {
      if (proc.initSeen) this.afterTurn(st, proc, { afterUserStop: true });
      else this.sigintForInterrupt(st, proc);
    }
    this.settled(st);
    return true;
  }

  protected dropBatch(st: TState, batch: TBatch, options?: { clearSteerNote?: boolean }): void {
    st.inFlight = st.inFlight.filter((b) => b !== batch);
    if (batch.notes.recovery) st.recoveryNote = true;
    if (batch.notes.crash) st.crashNote = true;
    if (batch.notes.relaunch !== null) st.relaunchNote = batch.notes.relaunch;
    if (batch.notes.killed !== null) st.killedNote = batch.notes.killed;
    if (options?.clearSteerNote) st.steerNotice = null;
    else if (batch.notes.steer !== null) st.steerNotice = batch.notes.steer;
    batch.notes.persona?.restore();
    batch.notes.preamble?.restore();
  }

  protected takeSessionPreamble(st: TState, options?: SessionPreambleOptions): PreambleTaken | null {
    return takeSessionPreamble(
      this.opts.sessionPreamble,
      st.id,
      st,
      (error) => this.internalError(st.id, `sessionPreamble failed, writing without it: ${errorMessage(error)}`),
      options,
    );
  }

  protected takePersonaNote(st: TState, fromRowOnFirstCheck = true): PersonaNoteTaken | null {
    if (fromRowOnFirstCheck && st.personaSeen === null) {
      st.personaSeen = personaSeenFromRow(this.row(st));
    }
    return takePersonaNote(
      this.opts.personaNote,
      st.id,
      st,
      (revision) => this.update(st, { personaRevision: revision }),
      (error) => this.internalError(st.id, `personaNote failed, writing without it: ${errorMessage(error)}`),
    );
  }

  protected setPersonaSeen(st: TState, revision: number | null): void {
    if (revision === null || revision === st.personaSeen) return;
    st.personaSeen = revision;
    this.update(st, { personaRevision: revision });
  }

  protected async steerWithCurrentCapabilities<T>(
    st: TState,
    proc: TProc,
    entry: PendingEntry,
    canSteer: () => boolean,
    send: () => Promise<T>,
  ): Promise<T | null> {
    const check = proc.capabilityCheck;
    if (!check) return this.systemBatchCurrent(st, entry) ? send() : null;
    st.pending.push(entry);
    try {
      if (await check.currentFingerprint() !== check.fingerprint) return null;
    } catch (error) {
      this.internalError(st.id, `could not check capabilities before steering: ${errorMessage(error)}`);
      return null;
    }
    if (st.ended || st.proc !== proc || st.pending.length !== 1 || st.pending[0] !== entry) return null;
    st.pending.shift();
    if (!this.systemBatchCurrent(st, entry)) return null;
    if (canSteer()) return send();
    st.pending.unshift(entry);
    return null;
  }

  protected async pump(st: TState): Promise<void> {
    st.deliveringCount++;
    try {
      for (;;) {
        this.assertRunning();
        this.assertNotEnded(st);
        if (st.starting || st.exclusiveHeld) return;
        const proc = st.proc;
        if (proc?.closing) {
          await proc.exited;
          continue;
        }
        if (proc && this.busy(st)) return;
        if (!this.hasPendingTurn(st)) return;
        if (proc) {
          await this.deliverNext(st, proc);
          continue;
        }
        const batch = this.takeBatch(st);
        if (!batch) return;
        return await this.runStartup(st, batch, null);
      }
    } finally {
      st.deliveringCount--;
      this.#notifyIfQuiescent(st);
    }
  }

  async #readCredentialRevision(): Promise<string | null> {
    if (this.opts.credentialRevision === undefined) return null;
    try { return await this.opts.credentialRevision(); } catch { return null; }
  }

  async #relaunchForDelivery(
    st: TState,
    proc: TProc,
    opts: { reason: SoftCloseReason; files: LaunchFiles | null; relaunchNote?: string; killNote?: boolean; onClosed?: () => void },
  ): Promise<void> {
    if (opts.killNote && st.background.active) st.killedNote = backgroundTasksKilledNote("relaunch", st.background.descriptions());
    this.#softClose(st, proc, opts.reason);
    opts.onClosed?.();
    await proc.exited;
    this.assertRunning();
    if (st.ended) return;
    if (opts.relaunchNote !== undefined) st.relaunchNote = opts.relaunchNote;
    const batch = this.takeBatch(st);
    if (batch) await this.startup(st, batch, null, opts.files);
  }

  protected deliverNext(st: TState, proc: TProc): Promise<void> {
    st.deliveringCount++;
    const run = async () => {
      this.clearTimer(st, "idleTimer");
      let revChanged = false;
      let authStale = proc.retireReason !== null || proc.authEpoch !== this.#authEpoch;
      if (!authStale && proc.credentialRevision !== null) {
        const currentRev = await this.#readCredentialRevision();
        revChanged = currentRev !== null && currentRev !== proc.credentialRevision;
        authStale = revChanged;
      }
      this.assertRunning();
      if (st.ended || st.proc !== proc || proc.closing || this.busy(st)) return;
      if (authStale || proc.retireReason !== null || proc.authEpoch !== this.#authEpoch) {
        return this.#relaunchForDelivery(st, proc, {
          reason: "auth_refresh",
          files: null,
          killNote: true,
          ...(revChanged ? { onClosed: () => { this.invalidateAuth(); try { this.opts.onCredentialChanged?.(); } catch {} } } : {}),
        });
      }
      let files: LaunchFiles | null = null;
      try {
        files = await this.opts.prepareLaunch(this.store(st));
      } catch (error) {
        if (proc.outerSandbox !== "vendor_only") {
          this.internalError(st.id, `prepareLaunch before writing failed, keeping the running process: ${errorMessage(error)}`);
        }
      }
      this.assertRunning();
      if (st.ended || st.proc !== proc || proc.closing || this.busy(st)) return;
      if (proc.retireReason !== null || proc.authEpoch !== this.#authEpoch) {
        return this.#relaunchForDelivery(st, proc, {
          reason: "auth_refresh",
          files: null,
          killNote: true,
        });
      }
      if (proc.outerSandbox === "vendor_only" && files?.outerSandbox !== "vendor_only") {
        return this.#relaunchForDelivery(st, proc, { reason: "idle", files });
      }
      const row = files ? this.row(st) : null;
      const settingsChanged = files !== null && row !== null && launchChanged(proc.launched, row, files.fingerprint);
      const capabilitiesChanged = files?.capabilityCheck?.fingerprint !== proc.capabilityCheck?.fingerprint;
      if (files && row && (settingsChanged || (capabilitiesChanged && !st.background.active))) {
        return this.#relaunchForDelivery(st, proc, {
          reason: "idle",
          files,
          killNote: true,
          relaunchNote: settingsChanged ? RELAUNCH_NOTE : CAPABILITY_RELAUNCH_NOTE,
        });
      }
      const batch = this.takeBatch(st);
      if (!batch) return this.armIdle(st, proc);
      if (proc.initSeen) await this.writeBatch(st, proc, batch);
      else await this.startup(st, batch, proc, null);
    };
    const promise: Promise<void> = run().finally(() => {
      st.deliveringCount--;
      if (st.starting === promise) st.starting = null;
      this.#notifyIfQuiescent(st);
    });
    st.starting = promise;
    return promise;
  }

  protected runStartup(st: TState, batch: TBatch, existing: TProc | null): Promise<void> {
    st.deliveringCount++;
    const promise: Promise<void> = this.startup(st, batch, existing, null).finally(() => {
      st.deliveringCount--;
      if (st.starting === promise) st.starting = null;
      this.#notifyIfQuiescent(st);
    });
    st.starting = promise;
    return promise;
  }

  protected takeDeliverySuffix(st: TState, batch: TBatch): string {
    const messageId = batch.messageIds.at(-1);
    if (messageId === undefined) return "";
    const suffix = this.opts.deliverySuffix?.(st.id, batch.messageIds, batch.notes.preamble?.note ?? undefined);
    if (suffix?.agenda === undefined) delete batch.agenda;
    else batch.agenda = { messageId, footer: suffix.agenda };
    if (suffix?.memoryReminder === undefined || suffix.memoryReminder.length === 0) delete batch.memoryReminder;
    else batch.memoryReminder = { messageId, owners: suffix.memoryReminder };
    return suffix?.text ?? "";
  }

  protected withDeliverySuffix(st: TState, batch: TBatch, text: string): string {
    return appendDeliverySuffix(text, this.takeDeliverySuffix(st, batch));
  }

  protected markDelivered(st: TState, batch: TBatch): void {
    if (batch.delivered) return;
    batch.delivered = true;
    for (const id of batch.messageIds) st.written.add(id);
    if (batch.messageIds.length === 0) return;
    this.emit(st.id, {
      type: "message.delivered",
      messageIds: batch.messageIds,
      ...(batch.agenda !== undefined ? { agenda: batch.agenda } : {}),
      ...(batch.memoryReminder !== undefined ? { memoryReminder: batch.memoryReminder } : {}),
      ...(batch.midTurn ? { midTurn: true as const } : {}),
      at: Date.now(),
    });
  }

  protected markProcessing(st: TState, batch: TBatch, at: number, midTurn = batch.midTurn): void {
    this.markDelivered(st, batch);
    if (batch.processing || batch.messageIds.length === 0) return;
    batch.processing = true;
    this.emit(st.id, {
      type: "message.processing",
      messageIds: batch.messageIds,
      ...(midTurn ? { midTurn: true as const } : {}),
      ...(batch.notes.preamble ? { preamble: true as const } : {}),
      at,
    });
  }

  protected forgetWritten(st: TState, batches: Iterable<TBatch | null | undefined>): void {
    for (const batch of batches) {
      if (!batch) continue;
      for (const id of batch.messageIds) st.written.delete(id);
      batch.notes.persona?.restore();
      batch.notes.preamble?.restore();
    }
  }

  protected releaseUntaken(st: TState, batches: TBatch[], cause: UntakenReleaseCause, at: number): void {
    for (const batch of batches) {
      const cancelled = cause === "user_stop" && batch.source === "user";
      batch.released = cancelled ? "cancelled" : "requeued";
      if (cancelled) {
        for (const rider of batch.riders ?? []) {
          for (const id of rider.messageIds) st.written.delete(id);
        }
        batch.notes.persona?.restore();
        batch.notes.preamble?.restore();
      } else {
        this.forgetWritten(st, [batch]);
      }
    }
    for (const event of untakenReleaseEvents(batches, cause, at)) this.emit(st.id, event);
  }

  protected afterTurn(st: TState, proc: TProc, options?: { afterUserStop?: boolean }): void {
    if (options?.afterUserStop) this.dropPendingUsers(st, st.stopEpoch);
    if (st.proc !== proc || proc.closing || this.shuttingDown || st.ended || this.busy(st)) return;
    if (this.hasPendingTurn(st)) void this.deliverNext(st, proc).catch(() => {});
    else if (!st.background.active && (proc.retireReason !== null || proc.authEpoch !== this.#authEpoch)) {
      this.clearTimer(st, "idleTimer");
      this.#softClose(st, proc, "auth_refresh");
    } else this.armIdle(st, proc);
  }

  protected busy(st: TState): boolean {
    return st.inFlight.length > 0 || st.selfTurn;
  }

  protected settled(st: TState): void {
    for (const w of st.settleWaiters.splice(0)) w();
    this.#notifyIfQuiescent(st);
  }

  #notifyIfQuiescent(st: TState): void {
    if (this.shuttingDown || st.ended || st.exclusiveHeld || this.isBusy(st.id)) return;
    try {
      this.opts.onSessionQuiescent?.(st.id);
    } catch (error) {
      this.internalError(st.id, `onSessionQuiescent failed: ${errorMessage(error)}`);
    }
  }

  protected onBackgroundTasksChanged(st: TState, proc: TProc, rawTasks: unknown): void {
    if (st.proc !== proc) return;
    const wasActive = st.background.active;
    const at = Date.now();
    if (!st.background.replace(rawTasks, at)) return;
    this.emit(st.id, { type: "background.changed", count: st.background.count, tasks: st.background.snapshot(), at });
    if (st.background.active === wasActive || st.idleTimer === null) return;
    // Vendors report the drain right before they start a turn of their own, so a stale process retires in afterTurn instead.
    if (!proc.closing && !this.busy(st) && !st.ended) this.armIdle(st, proc);
  }

  protected stopIdleBackgroundTasks(st: TState, proc: TProc): Promise<void> | null {
    if (this.busy(st) || !st.background.active) return null;
    this.logSession(st.id, `停止时只剩 ${st.background.count} 个后台任务，关掉进程把它们一起停掉`);
    st.killedNote = backgroundTasksKilledNote("stopped", st.background.descriptions());
    this.clearTimer(st, "idleTimer");
    proc.child.stdin.end();
    // SIGINT now: a delayed one is wiped by a shutdown landing in the grace, and lets a turn started by the drain finish as a report.
    this.sigintForInterrupt(st, proc);
    return proc.exited;
  }

  protected armIdle(st: TState, proc: TProc): void {
    this.clearTimer(st, "idleTimer");
    st.idleTimer = setTimeout(() => {
      st.idleTimer = null;
      if (st.proc !== proc || proc.closing || this.busy(st) || this.hasPendingTurn(st) || st.starting || st.ended) return;
      if (st.background.active) {
        this.logSession(
          st.id,
          `后台任务还有 ${st.background.count} 个没结束，已超过 ${proc.backgroundHoldMaxMs} ms，照常空闲关闭`,
        );
        st.killedNote = backgroundTasksKilledNote("hold_max", st.background.descriptions());
      }
      this.#softClose(st, proc, "idle");
    }, idleDelayMs(st.background, this.opts.idleCloseMs, proc.backgroundHoldMaxMs));
  }

  protected endProcStdin(_st: TState, proc: TProc, _reason: SoftCloseReason): void { proc.child.stdin.end(); }

  #softClose(st: TState, proc: TProc, reason: SoftCloseReason): boolean {
    return applyProcTransition(proc, { type: "soft_close", reason }, {
      endStdin: () => this.endProcStdin(st, proc, reason),
      sendSigint: () => signalChild(proc.child, "SIGINT"),
      forceKill: () => this.forceKillProc(st, proc),
      shouldDeferSoftClose: () => st.proc === proc && !st.ended && runsTurnWhileClosing(proc.closing, this.busy(st)),
      onSoftCloseCapExceeded: () => {
        this.logSession(st.id, `进程关闭后厂商自己开的这一轮超过 ${this.opts.softCloseTurnMaxMs} ms 还没结束，按系统中断收掉`);
        this.sigintForInterrupt(st, proc);
      },
      interruptGraceMs: this.opts.interruptGraceMs,
      softCloseTurnMaxMs: this.opts.softCloseTurnMaxMs,
    });
  }

  #shutdownClose(st: TState, proc: TProc): void {
    const busy = this.busy(st);
    // A pending user stop wins over shutdown, so the message is marked stopped instead of kept for replay.
    const reason: HardCloseReason = st.stopRequested && busy ? "interrupt" : "shutdown";
    applyProcTransition(proc, { type: "hard_close", reason, busy, shutdownPath: true }, {
      endStdin: () => { proc.child.stdin.end(); },
      sendSigint: () => { signalChild(proc.child, "SIGINT"); },
    });
  }

  protected completeHandshake(st: TState, proc: TProc): boolean {
    return runHandshakeTransition(proc, { attached: st.proc === proc, stopRequested: st.stopRequested, shuttingDown: this.shuttingDown, ended: st.ended }, (reason, action) => {
      this.clearTimer(st, "startTimer");
      if (action === "interrupt") this.sigintForInterrupt(st, proc);
      else if (action === "shutdown") this.#shutdownClose(st, proc);
      else if (action === "soft_idle") this.#softClose(st, proc, "idle");
      proc.resolveReady({ kind: "closed", reason });
    });
  }

  protected sigintForInterrupt(st: TState, proc: TProc): void {
    if (st.proc !== proc) return;
    applyProcTransition(proc, { type: "hard_close", reason: "interrupt", busy: this.busy(st) }, {
      sendSigint: () => signalChild(proc.child, "SIGINT"),
      forceKill: () => this.forceKillProc(st, proc),
      interruptGraceMs: this.opts.interruptGraceMs,
    });
  }

  protected abortIfStopped(st: TState, proc: TProc): void {
    this.assertRunning();
    if (!st.ended) return;
    if (!proc.closing) this.#softClose(st, proc, "idle");
    throw new DriverError("session_ended", `session ${st.id} has been ended`, this.vendor);
  }

  protected armStartTimer(st: TState, proc: TProc): void {
    if (st.startTimer || proc.initSeen) return;
    st.startTimer = setTimeout(() => {
      st.startTimer = null;
      if (st.proc !== proc || proc.initSeen) return;
      proc.startTimedOut = true;
      this.forceKillProc(st, proc);
    }, this.opts.startTimeoutMs);
  }

  protected async resolveLaunchFiles(
    st: TState,
    prepared: LaunchFiles | null,
  ): Promise<{ row: AgentSessionRow; files: LaunchFiles }> {
    let row = this.store(st);
    let files = prepared;
    if (!files) {
      try {
        files = await this.opts.prepareLaunch(row);
      } catch (error) {
        if (error instanceof DriverError && (error.code === "session_ended" || isSandboxDriverErrorCode(error.code))) throw error;
        throw new DriverError("spawn_failed", this.redactText(`prepareLaunch failed: ${errorMessage(error)}`), this.vendor);
      }
      row = this.store(st);
    }
    this.assertRunning();
    this.assertNotEnded(st);
    if (!existsSync(row.cwd)) {
      throw new DriverError("spawn_failed", `working directory does not exist: ${row.cwd}`, this.vendor);
    }
    const authEpoch = this.#authEpoch;
    const credentialRevision = await this.#readCredentialRevision();
    this.assertRunning();
    this.assertNotEnded(st);
    this.#pendingLaunchAuth.set(st.id, { authEpoch, credentialRevision });
    return { row, files };
  }

  protected async spawnDetachedChild(
    binaryPath: string,
    command: string,
    args: string[],
    cwd: string,
    extraEnv: Record<string, string>,
    onCleanup?: () => void,
  ): Promise<ChildProcessWithoutNullStreams> {
    let spawned: { child: ChildProcessWithoutNullStreams; detached: boolean };
    try {
      const resolvedDriverEnv = typeof this.opts.env === "function" ? this.opts.env() : this.opts.env;
      spawned = spawnOwnedProcess(command, args, {
        cwd,
        env: withChecklistEnv(vendorSpec(this.vendor), buildChildEnv(process.env, { ...resolvedDriverEnv, ...extraEnv })),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      onCleanup?.();
      throw new DriverError("spawn_failed", `${binaryPath}: ${errorMessage(error)}`, this.vendor);
    }
    const { child, detached } = spawned;
    trackChild(child, `agent:${this.vendor}`, { detached });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
    } catch (error) {
      onCleanup?.();
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new DriverError(notFoundCode(this.vendor), `${binaryPath}: ${errorMessage(error)}`, this.vendor);
      }
      throw new DriverError("spawn_failed", `${binaryPath}: ${errorMessage(error)}`, this.vendor);
    }
    if (this.shuttingDown) {
      await killChildAndWait(child);
      onCleanup?.();
      this.assertRunning();
    }
    return child;
  }

  protected createBaseProc<TOutcome = StartupOutcome>(
    child: ChildProcessWithoutNullStreams,
    resume: boolean,
    row: AgentSessionRow,
    files: LaunchFiles,
  ): { baseProc: BaseProc<TOutcome>; resolveExited: () => void } {
    let resolveReady!: (o: TOutcome) => void;
    let resolveExited!: () => void;
    const launchAuth = this.#pendingLaunchAuth.get(row.id);
    this.#pendingLaunchAuth.delete(row.id);
    const baseProc: BaseProc<TOutcome> = {
      child,
      resume,
      capabilityCheck: files.capabilityCheck,
      outerSandbox: files.outerSandbox,
      launched: {
        fingerprint: files.fingerprint,
        cwd: row.cwd,
        addDirs: [...row.addDirs],
        model: row.model,
        effort: row.effort,
      },
      personaLaunched: files.personaRevision ?? null,
      backgroundHoldMaxMs: files.backgroundHoldMaxMs ?? this.opts.backgroundHoldMaxMs,
      initSeen: false,
      stderr: "",
      closing: null,
      retireReason: null,
      authEpoch: launchAuth?.authEpoch ?? this.#authEpoch,
      credentialRevision: launchAuth?.credentialRevision ?? null,
      startTimedOut: false,
      killTimer: null,
      ready: new Promise((resolve) => (resolveReady = resolve)),
      resolveReady: (o) => resolveReady(o),
      exited: new Promise((resolve) => (resolveExited = resolve)),
    };
    return { baseProc, resolveExited: () => resolveExited() };
  }

  protected attachChildProcess(
    st: TState,
    proc: TProc,
    resolveExited: () => void,
    onExitCleanup?: () => void,
  ): void {
    const { child } = proc;
    st.proc = proc;
    st.background.clear();
    this.update(st, { pid: child.pid ?? null });
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      proc.stderr = this.redactText((proc.stderr + chunk).slice(-STDERR_TAIL_CHARS));
    });
    // Split on \n manually because node:readline also breaks on U+2028 and U+2029, which may appear inside JSON strings.
    let buffered = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      for (let nl = buffered.indexOf("\n"); nl >= 0; nl = buffered.indexOf("\n")) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        this.handleOutputLine(st, proc, line);
      }
    });
    // Use exit, not close; grandchildren may hold stdout open and close would wait forever.
    const drained = Promise.all([streamClosed(child.stdout), streamClosed(child.stderr)]);
    child.once("exit", (code, signal) => {
      onExitCleanup?.();
      // Whatever the exit reason, signal the original process group once more to reap orphaned children.
      termGroupAfterExit(child);
      const timer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, STDIO_DRAIN_MS);
      void drained.then(() => {
        clearTimeout(timer);
        if (buffered !== "") this.handleOutputLine(st, proc, buffered);
        buffered = "";
        this.onProcessClose(st, proc, code, signal, resolveExited);
      });
    });
  }

  protected handleOutputLine(st: TState, proc: TProc, rawLine: string): void {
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
        this.reportError(st.id, "bad_output_line", `bad_output_line: ${line.slice(0, 200)}`);
        return;
      }
      const at = Date.now();
      this.touch(st, at);
      this.onParsedLine(st, proc, obj, line, at);
    } catch (error) {
      this.internalError(st.id, `handling output line failed: ${errorMessage(error)}`);
    }
  }

  protected beginProcessClose(st: TState, proc: TProc): number {
    if (st.proc === proc) {
      st.proc = null;
      st.background.clear();
    }
    applyProcTransition(proc, { type: "exit" });
    this.clearTimer(st, "startTimer");
    this.clearTimer(st, "idleTimer");
    this.clearTimer(st, "interruptTimer");
    this.flushUsage(st);
    st.turnUsage.reset();
    const at = Date.now();
    this.update(st, { pid: null, status: "idle", lastEventAt: at });
    return at;
  }

  protected redactText(text: string): string {
    return this.opts.redact ? this.opts.redact(text) : text;
  }

  protected reportError(
    sessionId: SessionId,
    code: DriverErrorCode,
    message: string,
    messageIds?: MessageId[],
  ): void {
    const cleanMessage = this.redactText(message);
    const event: Extract<DriverEvent, { type: "driver.error" }> = {
      type: "driver.error",
      code,
      message: cleanMessage,
      ...(messageIds !== undefined ? { messageIds } : {}),
      at: Date.now(),
    };
    this.#health.set(sessionId, { healthy: false, lastError: event });
    this.emit(sessionId, event);
  }

  protected markHealthy(sessionId: SessionId): void {
    const prev = this.#health.get(sessionId);
    this.#health.set(sessionId, { healthy: true, lastError: prev?.lastError ?? null });
  }

  getHealth(sessionId: SessionId): DriverHealthSnapshot { return this.#health.get(sessionId) ?? { healthy: true, lastError: null }; }
  protected log(line: string): void { this.opts.log(this.redactText(line)); }
  protected logSession(sessionId: SessionId, detail: string): void { this.opts.log(`[driver] session ${sessionId}: ${this.redactText(detail)}`); }
  protected resolveInterrupt(st: TState): void { for (const w of st.interruptWaiters.splice(0)) w(); }
  protected invalidInput(st: TState, problem: string, messageIds: MessageId[]): void { this.reportError(st.id, "invalid_input", `invalid_input: ${problem}`, messageIds); }
  protected forceKillProc(st: TState, proc: TProc): void {
    forceKill(proc.child).catch((error: unknown) => this.internalError(st.id, `force kill failed: ${errorMessage(error)}`));
  }
  protected internalError(sessionId: SessionId, detail: string): void { this.reportError(sessionId, "internal_error", `internal_error: ${detail}`); }

  protected store(st: TState): AgentSessionRow {
    let row: AgentSessionRow | null;
    try {
      row = this.opts.store.get(st.id);
    } catch (error) {
      throw new DriverError("internal_error", `reading agent session ${st.id} failed: ${errorMessage(error)}`, this.vendor);
    }
    if (!row) throw new DriverError("internal_error", `no agent session ${st.id}`, this.vendor);
    const roleIds = row.role === "pm" && row.pmId !== null ? this.opts.activeRoleIdsForPm?.(row.pmId) : undefined;
    return withMemoryAddDirs(row, this.opts.pmMemoryDir, {
      ...(this.opts.roleMemoryDir === undefined ? {} : { roleMemoryDir: this.opts.roleMemoryDir }),
      ...(roleIds === undefined ? {} : { roleIds }),
    });
  }

  protected row(st: TState): AgentSessionRow | null {
    try {
      return this.store(st);
    } catch (error) {
      this.internalError(st.id, errorMessage(error));
      return null;
    }
  }

  protected update(st: TState, patch: AgentSessionPatch): void {
    if (patch.lastEventAt !== undefined && patch.lastEventAt !== null) st.lastEventWrite = patch.lastEventAt;
    try {
      this.opts.store.update(st.id, patch);
    } catch (error) {
      this.internalError(st.id, `updating agent session ${st.id} failed: ${errorMessage(error)}`);
    }
  }

  /** Throttle live usage pushes to USAGE_THROTTLE_MS but always deliver the latest value. */
  protected pushUsage(st: TState, usage: TokenUsage): void {
    st.usageLatest = usage;
    const wait = USAGE_THROTTLE_MS - (Date.now() - st.usagePushedAt);
    if (wait <= 0) this.flushUsage(st);
    else if (st.usageTimer === null) {
      st.usageTimer = setTimeout(() => this.flushUsage(st), wait);
      st.usageTimer.unref();
    }
  }

  protected flushUsage(st: TState): void {
    const usage = st.usageLatest;
    this.cancelUsagePush(st);
    if (usage === null) return;
    st.usagePushedAt = Date.now();
    this.update(st, { usage });
  }

  protected cancelUsagePush(st: TState): void {
    if (st.usageTimer) clearTimeout(st.usageTimer);
    st.usageTimer = null;
    st.usageLatest = null;
  }

  protected touch(st: TState, at: number): void {
    if (at - st.lastEventWrite >= LAST_EVENT_WRITE_MS) this.update(st, { lastEventAt: at });
  }

  protected clearTimer(st: TState, key: "startTimer" | "idleTimer" | "interruptTimer"): void {
    const timer = st[key];
    if (timer) clearTimeout(timer);
    st[key] = null;
  }

  protected emit(sessionId: SessionId, event: DriverEvent): void {
    const st = this.sessions.get(sessionId);
    const proc = st?.proc;
    if (st && proc && event.type === "turn.ended" && !event.ok && !event.interrupted && !proc.closing) {
      const retire = shouldRetireProcessAfterTurn(this.vendor, event.error);
      if (retire !== null) {
        proc.retireReason = retire;
        if (retire === "session_poisoned") st.resumeHint = false;
      }
    } else if (st && proc && event.type === "context.compacted") {
      this.setPersonaSeen(st, personaSeenAfterCompaction(st, proc.personaLaunched, proc.resume));
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener(sessionId, event);
      } catch (error) {
        this.#listenerFailed(sessionId, event, error);
      }
    }
  }

  /** Listener errors must not break the driver, but they are logged as internal_error. */
  #listenerFailed(sessionId: SessionId, event: DriverEvent, error: unknown): void {
    const detail = `listener threw on ${event.type}: ${errorMessage(error)}`;
    if (this.#reportingListenerError) {
      console.error(`[driver] session ${sessionId}: ${detail}`);
      return;
    }
    this.#reportingListenerError = true;
    try {
      this.internalError(sessionId, detail);
    } finally {
      this.#reportingListenerError = false;
    }
  }

  protected assertRunning(): void {
    if (this.shuttingDown) throw new DriverError("spawn_failed", "driver is shutting down", this.vendor);
  }

  protected assertNotEnded(st: TState): void {
    if (st.ended || this.store(st).status === "ended") {
      throw new DriverError("session_ended", `session ${st.id} has been ended`, this.vendor);
    }
  }
}
