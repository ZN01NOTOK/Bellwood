// Shared session state machine for vendor drivers in src/vendors/<vendor>/driver.ts.
import type { DriverChild } from "../platform/owned-execution.ts";
import { existsSync } from "node:fs";
import {
  BACKGROUND_TASKS_HOLD_MAX_MS,
  CAPABILITY_RELAUNCH_NOTE,
  DriverError, DriverShutdownError,
  IDLE_CLOSE_MS,
  INTERRUPT_GRACE_MS,
  INTERRUPT_POST_ACK_GRACE_MS,
  KILL_WAIT_MS,
  LAST_EVENT_WRITE_MS,
  RELAUNCH_NOTE,
  RUNNING_COMMANDS_TIMEOUT_MS,
  SHUTDOWN_GRACE_MS,
  SOFT_CLOSE_TURN_MAX_MS,
  START_TIMEOUT_MS,
  backgroundTasksKilledNote,
  isSandboxDriverErrorCode,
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
  type TokenUsage,
  type Unsubscribe,
} from "../../shared/index.ts";
import type { VendorComposerBase } from "../vendors/types.ts";
import { idleDelayMs } from "./background-tasks.ts";
import { alreadyWritten, renderBatchText, readBatchFacts, forgetBatchWritten, markBatchDelivered, markBatchProcessing, releaseUntakenBatches, restoreDroppedBatch, takeBatchDeliverySuffix, takeBatchNotesPrefixes, type TakeNotesPrefixesOptions } from "./batch-bookkeeping.ts";
import { attachChildStdio, parseOutputLine, reapStaleProcess, spawnDetachedChild } from "./child-io.ts";
import { withMemoryAddDirs } from "./pm-memory-dirs.ts";
import { personaSeenAfterCompaction } from "./persona-note.ts";
import { forceKill, signalChild } from "./process.ts";
import { consumePreWriteStop, coordinateSessionInterrupt } from "./stop-coordination.ts";
import { acquireDriverSessionExclusive } from "./session-exclusive.ts";
import { dropUserEntries, type UntakenReleaseCause } from "./stop-untaken.ts";
import { applyProcTransition, runHandshakeTransition, runsTurnWhileClosing, type HardCloseReason, type SoftCloseReason } from "./proc-lifecycle.ts";
import { errorMessage, launchChanged, shouldRetireProcessAfterTurn, takePendingBatch, within, type BaseBatch, type BaseProc, type BaseSessionState, type BatchNotes, type DriverHealthSnapshot, type PendingBatchParts, type PendingEntry, type StartupOutcome } from "./driver-helpers.ts";
import { cancelThrottledUsage, flushThrottledUsage, pushThrottledUsage } from "./usage.ts";

export { NO_NOTES, canSteerPastPending, classifyStartupDriverError, classifyTurnErrorMessage, closingExitReason, createBaseSessionState, entryParts, errorMessage, flatEntryText, formatStartupExitDetail, isSessionPoisonedMessage, launchChanged, shouldRetireProcessAfterTurn, takePendingBatch, within } from "./driver-helpers.ts";
export type { BaseBatch, BaseProc, BaseSessionState, BatchNotes, DriverHealthSnapshot, PendingBatchParts, PendingEntry, SoftCloseReason, StartupOutcome } from "./driver-helpers.ts";
export { USAGE_THROTTLE_MS } from "./usage.ts";

export type BaseDriverOptions = Omit<DriverOptions, "executablePath"> & {
  workerExit?: import("../worker-exit.ts").WorkerExit;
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
  readonly #pendingLaunchAuth = new Map<SessionId, {
    authEpoch: number; credentialRevision: string | null; row?: AgentSessionRow; reviewWorkspace?: LaunchFiles["reviewWorkspace"];
    launch?: import("../worker-exit.ts").BoundLaunch; stopEpoch?: number;
  }>();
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
  protected abstract startup(st: TState, batch: TBatch, existing: TProc | null, files: LaunchFiles | null): Promise<void>;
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

  async interrupt(sessionId: SessionId, options?: { dropBackground?: boolean }): Promise<void> {
    const st = this.sessions.get(sessionId);
    if (!st) return;
    st.dropBackground = options?.dropBackground === true;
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
    return st.deliveringCount > 0 || this.busy(st);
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
      if (!proc || proc.closing || this.busy(st) || st.deliveringCount > 0 || st.background.active) continue;
      this.clearTimer(st, "idleTimer");
      this.#softClose(st, proc, "auth_refresh");
    }
  }

  workerSessionClosed(id: SessionId, ended: boolean): boolean {
    const st = this.sessions.get(id);
    return !!st && !this.shuttingDown && st.ended === ended && st.exclusiveHeld === !ended && !st.ending && !st.proc &&
      !st.starting && !st.stopRequested && !st.deliveringCount && !this.busy(st) && !st.background.active && !this.hasPendingTurn(st);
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

  async start(sessionId: SessionId, executionId?: string): Promise<void> {
    this.assertRunning();
    const st = this.deliveryState(sessionId, executionId);
    this.assertNotEnded(st);
    for (;;) {
      if (st.starting) return st.starting;
      this.assertNotEnded(st);
      if (this.opts.workerExit?.allowed(sessionId, "model", executionId) === false) throw new DriverError("session_ended", "Worker launch blocked", this.vendor);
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
      return this.#trackStarting(st, () =>
        this.spawnIdleProcess(st, this.resumeFor(st)).then((p) => {
          this.abortIfStopped(st, p);
          if (!p.closing && !this.busy(st) && !this.hasPendingTurn(st) && !st.background.active && this.#isProcStale(p)) {
            this.#softClose(st, p, "auth_refresh");
          } else {
            this.armIdle(st, p);
          }
        }),
      );
    }
  }

  end(sessionId: SessionId, stale?: () => boolean): Promise<void> {
    if (stale?.()) return Promise.resolve();
    const st = this.state(sessionId);
    if (st.ending) return st.ending;
    this.markEnding(sessionId);
    st.ending = this.#finishEnd(st, stale);
    if (stale) st.ending = st.ending.finally(() => {
      st.ending = null;
      if (stale()) st.ended = false;
    });
    return st.ending;
  }

  async #finishEnd(st: TState, stale?: () => boolean): Promise<void> {
    for (;;) {
      if (stale?.()) return;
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
    // A protected end belongs to its action, even after release or before the first delivery.
    if (!stale) this.update(st, { status: "ended", pid: null });
    else if (!stale()) this.opts.store.update(st.id, { status: "ended", pid: null });
  }

  queryCommands(_sessionId: SessionId): Promise<ComposerCommand[] | null> { return Promise.resolve(null); }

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
    if (this.opts.workerExit?.protectedSession(row.id)) return;
    const pgid = await this.identifyStaleProcess(pid, row);
    if (pgid !== null) await reapStaleProcess(pid, pgid, this.opts.interruptGraceMs);
    this.update(this.state(row.id), { pid: null, status: row.status === "ended" ? "ended" : "idle" });
  }

  protected deliveryState(id: SessionId, executionId?: string, ids: number[] = []): TState {
    const exit = this.opts.workerExit;
    if (executionId ? !exit?.allowed(id, "model", executionId) || ids.some(mid => exit.gate.inputId(id, mid) !== executionId)
        : exit?.gate.declared(id)) throw new DriverError("session_ended", "Worker launch blocked", this.vendor);
    const st = this.state(id);
    if (!executionId || st.executionId === executionId) return st;
    if (st.proc || st.starting || st.ended || st.ending || st.exclusiveHeld || st.deliveringCount || this.busy(st)) {
      throw new DriverError("session_ended", "Previous Worker execution has not settled", this.vendor);
    }
    const next = this.createSessionState(id);
    next.executionId = executionId;
    this.sessions.set(id, next);
    return next;
  }

  protected state(id: SessionId): TState {
    let st = this.sessions.get(id);
    if (!st) {
      st = this.createSessionState(id);
      this.sessions.set(id, st);
    }
    return st;
  }

  protected alreadyWritten(st: TState, input: DriverSendInput) { return alreadyWritten(st.written, input); }
  protected isPending(st: TState, ids: MessageId[]): boolean {
    // A retry may have gained or lost members while the original receipts are still pending.
    const overlaps = (batch: { messageIds: MessageId[] }) => ids.some(id => batch.messageIds.includes(id));
    return ids.some(id => st.written.has(id)) || st.inFlight.some(overlaps) || st.pending.some(overlaps);
  }

  protected takePendingEntryBatch(st: TState): PendingBatchParts | null {
    st.pending = st.pending.filter((entry) => this.systemBatchCurrent(st, entry));
    const res = takePendingBatch(st.pending, (text) => this.composer.isCommand(text));
    if (!res) return null;
    st.pending = res.remaining;
    return res.taken;
  }

  protected hasPendingTurn(st: TState): boolean {
    return st.pending.length > 0;
  }

  private systemBatchCurrent(st: TState, batch: Pick<PendingEntry, "source" | "messageIds" | "admitNotice">): boolean {
    if (st.executionId && !this.opts.workerExit?.allowed(st.id, "model", st.executionId)) return false;
    const validate = this.opts.canDeliverSystemMessage;
    return batch.admitNotice?.() !== false && (batch.source !== "system" || !validate || batch.messageIds.every(id => validate(st.id, id)));
  }

  protected discardStaleSystemBatch(st: TState, proc: TProc, batch: TBatch): boolean {
    if (readBatchFacts(st, batch, () => this.systemBatchCurrent(st, batch.notice ?? batch))) return false;
    this.dropBatch(st, batch);
    this.afterTurn(st, proc);
    return true;
  }

  protected takeNotesPrefixes(st: TState, options?: TakeNotesPrefixesOptions): { notes: BatchNotes; prefixes: string[] } {
    return takeBatchNotesPrefixes(st, {
      personaNote: this.opts.personaNote,
      sessionPreamble: this.opts.sessionPreamble,
      row: (s) => this.row(s),
      persistPersonaRevision: (s, revision) => this.update(s, { personaRevision: revision }),
      internalError: (id, detail) => this.internalError(id, detail),
    }, options);
  }

  protected enqueuePending(st: TState, entry: PendingEntry): void {
    if (st.stopRequested) entry.afterStopEpoch = st.stopEpoch;
    st.pending.push(entry);
  }

  /** On stop, queued user messages are cancelled but system messages stay queued. */
  protected dropPendingUsers(st: TState, keepAfterStopEpoch?: number): void {
    const { kept, dropped } = dropUserEntries(st.pending, keepAfterStopEpoch);
    st.pending = kept;
    if (dropped.length > 0) {
      this.emit(st, { type: "message.cancelled", messageIds: dropped, reason: "stop", at: Date.now() });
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

  protected dropBatch(st: TState, batch: TBatch, options?: { clearSteerNote?: boolean }): void { restoreDroppedBatch(st, batch, options); }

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
    if (this.opts.workerExit?.allowed(st.id, "model", st.executionId) === false) return null;
    if (!check) return this.systemBatchCurrent(st, entry) ? send() : null;
    if (!entry.admitNotice) st.pending.push(entry);
    try {
      if (await check.currentFingerprint() !== check.fingerprint) return null;
    } catch (error) {
      this.internalError(st.id, `could not check capabilities before steering: ${errorMessage(error)}`);
      return null;
    }
    if (st.ended || st.proc !== proc || (!entry.admitNotice && !st.pending.includes(entry))) return null;
    if (!entry.admitNotice) st.pending.splice(st.pending.indexOf(entry), 1);
    if (!this.systemBatchCurrent(st, entry)) return null;
    if (this.opts.workerExit?.allowed(st.id, "model", st.executionId) !== false && canSteer()) return send();
    if (!entry.admitNotice) st.pending.unshift(entry);
    return null;
  }

  protected async pump(st: TState): Promise<void> {
    st.deliveringCount++;
    try {
      for (;;) {
        this.assertRunning();
        this.assertNotEnded(st);
        if (st.starting || st.exclusiveHeld) return;
        if (this.opts.workerExit?.allowed(st.id, "model", st.executionId) === false) return;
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

  async #readCredentialRevision(force = false): Promise<string | null> {
    if (this.opts.credentialRevision === undefined) return null;
    try { return await this.opts.credentialRevision(force); } catch { return null; }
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
    if (st.ended || this.opts.workerExit?.allowed(st.id, "model", st.executionId) === false) return;
    if (opts.relaunchNote !== undefined) st.relaunchNote = opts.relaunchNote;
    const batch = this.takeBatch(st);
    if (batch) await this.startup(st, batch, null, opts.files?.memoryListing ? null : opts.files); // Files prepared for the old process carry its stale memory listing.
  }

  #isProcStale(proc: TProc): boolean {
    return proc.retireReason !== null || proc.authEpoch !== this.#authEpoch;
  }

  #trackStarting(st: TState, run: () => Promise<void>): Promise<void> {
    st.deliveringCount++;
    let task: Promise<void>;
    try {
      task = run();
    } catch (error) {
      st.deliveringCount--;
      this.#notifyIfQuiescent(st);
      throw error;
    }
    const promise: Promise<void> = task.finally(() => {
      st.deliveringCount--;
      if (st.starting === promise) {
        st.starting = null;
        this.#pendingLaunchAuth.delete(st.id);
        if (st.proc && !st.proc.closing && !this.busy(st) && this.hasPendingTurn(st)) void this.pump(st).catch(() => {}); // The turn can end before its start settles.
      }
      this.#notifyIfQuiescent(st);
    });
    st.starting = promise;
    return promise;
  }

  protected deliverNext(st: TState, proc: TProc): Promise<void> {
    return this.#trackStarting(st, async () => {
      this.clearTimer(st, "idleTimer");
      let revChanged = false;
      let authStale = this.#isProcStale(proc);
      if (!authStale && proc.credentialRevision !== null) {
        const currentRev = await this.#readCredentialRevision();
        revChanged = currentRev !== null && currentRev !== proc.credentialRevision;
        authStale = revChanged;
      }
      this.assertRunning();
      if (st.ended || st.proc !== proc || proc.closing || this.busy(st) || this.opts.workerExit?.allowed(st.id, "model", st.executionId) === false) return;
      if (authStale || this.#isProcStale(proc)) {
        return this.#relaunchForDelivery(st, proc, {
          reason: "auth_refresh",
          files: null,
          killNote: true,
          ...(revChanged ? { onClosed: () => { this.invalidateAuth(); try { this.opts.onCredentialChanged?.(); } catch {} } } : {}),
        });
      }
      let files: LaunchFiles | null = null;
      try {
        files = await this.opts.prepareLaunch(this.store(st), proc.launched.memoryListing);
      } catch (error) {
        if (proc.outerSandbox !== "vendor_only") {
          this.internalError(st.id, `prepareLaunch before writing failed, keeping the running process: ${errorMessage(error)}`);
        }
      }
      this.assertRunning();
      if (st.ended || st.proc !== proc || proc.closing || this.busy(st) || this.opts.workerExit?.allowed(st.id, "model", st.executionId) === false) return;
      if (this.#isProcStale(proc)) {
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
    });
  }

  protected runStartup(st: TState, batch: TBatch, existing: TProc | null): Promise<void> { return this.#trackStarting(st, () => this.startup(st, batch, existing, null)); }
  protected takeDeliverySuffix(st: TState, batch: TBatch) { return takeBatchDeliverySuffix(st, batch, this.opts.deliverySuffix); }
  protected withDeliverySuffix(st: TState, batch: TBatch, text: string): string { return renderBatchText(text, batch, this.takeDeliverySuffix(st, batch).text); }
  protected markDelivered(st: TState, batch: TBatch): void { markBatchDelivered(st, batch, (_id, event) => this.emit(st, event)); }
  protected markProcessing(st: TState, batch: TBatch, at: number, midTurn = batch.midTurn): void { markBatchProcessing(st, batch, at, (_id, event) => this.emit(st, event), midTurn); }
  protected forgetWritten(st: TState, batches: Iterable<TBatch | null | undefined>): void { forgetBatchWritten(st, batches); }
  protected releaseUntaken(st: TState, batches: TBatch[], cause: UntakenReleaseCause, at: number): void { releaseUntakenBatches(st, batches, cause, at, (_id, event) => this.emit(st, event)); }

  protected afterTurn(st: TState, proc: TProc, options?: { afterUserStop?: boolean }): void {
    if (options?.afterUserStop) this.dropPendingUsers(st, st.stopEpoch);
    if (st.proc !== proc || proc.closing || this.shuttingDown || st.ended || this.busy(st)) return;
    if (options?.afterUserStop && st.dropBackground && this.stopIdleBackgroundTasks(st, proc)) void this.pump(st).catch(() => {});
    else if (this.hasPendingTurn(st)) void this.deliverNext(st, proc).catch(() => {});
    else if (!st.background.active && this.#isProcStale(proc)) {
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
    if (this.shuttingDown || st.ended || st.exclusiveHeld || this.sessions.get(st.id) !== st || this.isBusy(st.id)) return;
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
    this.emit(st, { type: "background.changed", count: st.background.count, tasks: st.background.snapshot(), at });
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
    const launch = this.opts.workerExit?.bind(st.id, "model", st.executionId);
    const stopEpoch = st.stopEpoch;
    const initialAuth = this.#authEpoch;
    if (launch && !launch.valid()) throw new DriverError("session_ended", "Worker launch blocked", this.vendor);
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
    if (launch && !launch.valid()) throw new DriverError("session_ended", "Worker launch blocked", this.vendor);
    const authEpoch = launch ? initialAuth : this.#authEpoch;
    const credentialRevision = await this.#readCredentialRevision(!!launch);
    this.assertRunning();
    this.assertNotEnded(st);
    if (launch && !launch.valid()) throw new DriverError("session_ended", "Worker launch blocked", this.vendor);
    if (st.executionId) row = { ...row };
    this.#pendingLaunchAuth.set(st.id, { authEpoch, credentialRevision, ...(launch ? { launch, row } : {}), stopEpoch, reviewWorkspace: files.reviewWorkspace });
    return { row, files };
  }

  protected spawnDetachedChild(
    row: AgentSessionRow,
    binaryPath: string,
    command: string,
    args: string[],
    cwd: string,
    extraEnv: Record<string, string>,
    onCleanup?: () => void,
  ): Promise<DriverChild> {
    const pending = this.#pendingLaunchAuth.get(row.id);
    if (this.opts.workerExit?.gate.declared(row.id) && pending?.row !== row) {
      onCleanup?.();
      throw new DriverError("session_ended", "Worker launch superseded", this.vendor);
    }
    const launch = pending?.launch ?? this.opts.workerExit?.bind(row.id, "model");
    if (launch && (command !== "bwrap" || !args.includes("--unshare-pid"))) {
      onCleanup?.();
      throw new DriverError("spawn_failed", "Protected Workers require the Linux PID sandbox", this.vendor);
    }
    return spawnDetachedChild({
      reviewWorkspace: pending?.reviewWorkspace,
      verifyCredentials: launch && (async () => pending?.credentialRevision != null &&
        await this.#readCredentialRevision(true) === pending.credentialRevision),
      launch, valid: (launch || pending?.reviewWorkspace) && (() => {
        const st = this.state(row.id);
        return !this.shuttingDown && !st.ended && !st.stopRequested && !st.exclusiveHeld && pending?.stopEpoch === st.stopEpoch &&
          pending === this.#pendingLaunchAuth.get(row.id) && pending.authEpoch === this.#authEpoch &&
          (!launch || (row.generation === launch.execution.generation && row.workerId === launch.execution.workerId));
      }),
      vendor: this.vendor, binaryPath, command, args, cwd, driverEnv: this.opts.env, extraEnv,
      isShuttingDown: () => this.shuttingDown, assertRunning: () => this.assertRunning(),
      ...(onCleanup ? { onCleanup } : {}),
    });
  }

  protected createBaseProc<TOutcome = StartupOutcome>(
    child: DriverChild,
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
        memoryListing: files.memoryListing,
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
    attachChildStdio(child, proc, {
      redactText: (text) => this.redactText(text),
      onLine: (line) => this.handleOutputLine(st, proc, line),
      ...(onExitCleanup ? { onExitCleanup } : {}),
      onExitDrained: (code, signal) => this.onProcessClose(st, proc, code, signal, resolveExited),
    });
  }

  protected handleOutputLine(st: TState, proc: TProc, rawLine: string): void {
    if (st.executionId && !this.opts.workerExit?.gate.original(st.id, st.executionId)) return;
    parseOutputLine(rawLine, {
      onParsed: (obj, line, at) => {
        this.touch(st, at);
        this.onParsedLine(st, proc, obj, line, at);
      },
      onBadLine: (line) => this.reportError(st, "bad_output_line", `bad_output_line: ${line.slice(0, 200)}`),
      onError: (error) => this.internalError(st.id, `handling output line failed: ${errorMessage(error)}`),
    });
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

  protected redactText(text: string): string { return this.opts.redact ? this.opts.redact(text) : text; }

  protected reportError(
    source: SessionId | TState,
    code: DriverErrorCode,
    message: string,
    messageIds?: MessageId[],
  ): void {
    const sessionId = typeof source === "number" ? source : source.id;
    const cleanMessage = this.redactText(message);
    const event: Extract<DriverEvent, { type: "driver.error" }> = {
      type: "driver.error",
      code,
      message: cleanMessage,
      ...(messageIds !== undefined ? { messageIds } : {}),
      at: Date.now(),
    };
    this.#health.set(sessionId, { healthy: false, lastError: event });
    this.emit(source, event);
  }

  protected markHealthy(sessionId: SessionId): void {
    const prev = this.#health.get(sessionId);
    this.#health.set(sessionId, { healthy: true, lastError: prev?.lastError ?? null });
  }

  getHealth(sessionId: SessionId): DriverHealthSnapshot { return this.#health.get(sessionId) ?? { healthy: true, lastError: null }; }
  protected log(line: string): void { this.opts.log(this.redactText(line)); }
  protected logSession(sessionId: SessionId, detail: string): void { this.opts.log(`[driver] session ${sessionId}: ${this.redactText(detail)}`); }
  protected resolveInterrupt(st: TState): void { for (const w of st.interruptWaiters.splice(0)) w(); }
  protected invalidInput(st: TState, problem: string, messageIds: MessageId[]): void { this.reportError(st, "invalid_input", `invalid_input: ${problem}`, messageIds); }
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
    if (st.executionId && !this.opts.workerExit?.gate.original(st.id, st.executionId)) return;
    if (patch.lastEventAt !== undefined && patch.lastEventAt !== null) st.lastEventWrite = patch.lastEventAt;
    try {
      this.opts.store.update(st.id, patch);
    } catch (error) {
      this.internalError(st.id, `updating agent session ${st.id} failed: ${errorMessage(error)}`);
    }
  }

  protected pushUsage(st: TState, usage: TokenUsage): void { pushThrottledUsage(st, usage, (u) => this.update(st, { usage: u })); }
  protected flushUsage(st: TState): void { flushThrottledUsage(st, (u) => this.update(st, { usage: u })); }
  protected cancelUsagePush(st: TState): void { cancelThrottledUsage(st); }

  protected touch(st: TState, at: number): void {
    if (at - st.lastEventWrite >= LAST_EVENT_WRITE_MS) this.update(st, { lastEventAt: at });
  }

  protected clearTimer(st: TState, key: "startTimer" | "idleTimer" | "interruptTimer"): void {
    const timer = st[key];
    if (timer) clearTimeout(timer);
    st[key] = null;
  }

  protected emit(source: SessionId | TState, event: DriverEvent): void {
    const sessionId = typeof source === "number" ? source : source.id;
    if (typeof source !== "number" && source.executionId) {
      if (!this.opts.workerExit?.gate.original(sessionId, source.executionId)) return;
      event = { ...event, executionId: source.executionId };
    }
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
    if (this.shuttingDown) throw new DriverShutdownError(this.vendor);
  }

  protected assertNotEnded(st: TState): void {
    if (st.ended || this.store(st).status === "ended") {
      throw new DriverError("session_ended", `session ${st.id} has been ended`, this.vendor);
    }
  }
}
