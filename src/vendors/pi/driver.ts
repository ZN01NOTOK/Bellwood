import { untakenReleaseCause } from "../../daemon/driver/stop-untaken.ts";
// Lines split on \n only, so U+2028/U+2029 in JSONL never truncate a frame.
import { randomUUID } from "node:crypto";
import {
  DriverError,
  type AgentSessionPatch,
  type AgentSessionRow,
  type ComposerCommand,
  type DriverOptions,
  type DriverSendInput,
  type DriverSendResult,
  type LaunchFiles,
  type MessageId,
  type MessageSource,
  type SessionExitReason,
  type SessionId,
  type WriteScope,
} from "../../shared/index.ts";
import {
  NO_NOTES,
  closingExitReason,
  createBaseSessionState,
  entryParts,
  canSteerPastPending,
  type PendingEntry,
} from "../../daemon/driver/base-driver.ts";
import { personaSeenAtStart } from "../../daemon/driver/persona-note.ts";
import { StreamingToolPreviewTracker } from "../../daemon/driver/protocol.ts";
import type { ReadonlySandboxInput, ScopedSpawn, SpawnCommand } from "../../daemon/driver/write-scope.ts";
import type { VendorComposerBase } from "../../daemon/vendors/types.ts";
import { VendorSessionDriver } from "../_common/session-driver.ts";
import { piComposerBase } from "./composer.ts";
import {
  ZERO_RAW_COUNTS,
  clearTurnBuffers,
  newBatch,
  startupError,
  type Batch,
  type PiDriverHost,
  type PiStartupOutcome,
  type Proc,
  type SessionState,
  type Steer,
  type SteerResult,
} from "./driver-state.ts";
import {
  emitManualCompaction,
  onCompactionEnd,
  onMessageEnd,
  onMessageStart,
  onMessageUpdate,
  onToolExecutionEnd,
  onToolExecutionStart,
  onToolExecutionUpdate,
} from "./events.ts";
import {
  buildAbortLine,
  buildBlockingExtensionUiCancelLine,
  buildClearQueueLine,
  buildCompactLine,
  buildGetCommandsLine,
  buildGetSessionStatsLine,
  buildGetStateLine,
  buildPromptLine,
  checkPiTurnText,
  combinePiTurnText,
  formatPiActiveModel,
  parsePiAutoRetry,
  parsePiCompactInput,
  parsePiSessionStats,
  piOfSession,
} from "./protocol.ts";
import { mergeEnv, preparePiLaunch } from "./launch.ts";
import { finalizeTurn, requestTurnStatsAndFinalize } from "./turn.ts";

export interface PiDriverOptions extends Omit<DriverOptions, "executablePath"> {
  executablePath?: string | (() => string);
  composer?: VendorComposerBase;
  homeDir?: string;
  platform?: NodeJS.Platform;
  writeScopeSpawn?: (base: SpawnCommand, scope: WriteScope | null) => ScopedSpawn;
  readonlySpawn?: (base: SpawnCommand, input: ReadonlySandboxInput) => ScopedSpawn;
}

export class PiDriver extends VendorSessionDriver<Proc, Batch, SessionState> {
  readonly #piPath: string | (() => string);
  readonly #homeDir?: string;
  readonly #platform: NodeJS.Platform;
  readonly #writeScopeSpawn?: (base: SpawnCommand, scope: WriteScope | null) => ScopedSpawn;
  readonly #readonlySpawn?: (base: SpawnCommand, input: ReadonlySandboxInput) => ScopedSpawn;
  readonly #host: PiDriverHost;

  constructor(options: PiDriverOptions) {
    super("pi", { ...options, composer: options.composer ?? piComposerBase });
    this.#piPath = options.executablePath ?? "pi";
    this.#homeDir = options.homeDir;
    this.#platform = options.platform ?? process.platform;
    this.#writeScopeSpawn = options.writeScopeSpawn;
    this.#readonlySpawn = options.readonlySpawn;
    this.#host = this.createHost();
  }

  #resolvePiPath(): string {
    return typeof this.#piPath === "function" ? this.#piPath() : this.#piPath;
  }

  protected createSessionState(id: SessionId): SessionState {
    return {
      ...createBaseSessionState<Proc, Batch>(id),
      interruptSent: false,
      turnSeq: 0,
      toolScope: randomUUID(),
      assistantMsgSeq: 0,
      eventSeq: 0,
      lastTextBlockKey: null,
      emittedThinkingKeys: new Set(),
      emittedToolIds: new Set(),
      toolPreviews: new StreamingToolPreviewTracker(),
      completedToolIds: new Set(),
      compactedInTurn: false,
      turnTokenTotals: { ...ZERO_RAW_COUNTS },
      hasMessageUsageInTurn: false,
      turnErrorMessage: null,
      runningCompact: false,
      awaitingStats: false,
      statsTimer: null,
    };
  }

  async send(sessionId: SessionId, input: DriverSendInput): Promise<DriverSendResult> {
    this.assertRunning();
    const st = this.deliveryState(sessionId, input.executionId, input.messageIds);
    this.assertNotEnded(st);
    const ids = input.messageIds;
    if (ids.length === 0) {
      this.invalidInput(st, "messageIds 是空的", ids);
      return { kind: "rejected" };
    }
    if (ids.every((id) => st.written.has(id))) return { kind: "written" };
    const entry: PendingEntry = {
      messageIds: ids,
      source: input.source,
      admitNotice: input.admitNotice,
      text: input.text,
      prefixes: input.prefixes ?? [],
      resend: input.resend ?? false,
      ...(input.rider ? { rider: true } : {}),
    };
    const parts = entryParts(entry);
    const problem = checkPiTurnText(combinePiTurnText(parts.text, parts.prefixes, this.composer.buildUserContent));
    if (problem) {
      this.invalidInput(st, problem, ids);
      return { kind: "rejected" };
    }
    if (!this.isPending(st, ids)) {
      if (input.recovery) st.recoveryNote = true;
      const proc = st.proc;
      if (proc && this.#canSteer(st, proc, entry)) {
        const result = await this.steerWithCurrentCapabilities(st, proc, entry, () => this.#canSteer(st, proc, entry), () => this.#sendSteer(st, proc, entry));
        if (result === "written") return { kind: "written", midTurn: true };
        if (result === "cancelled") return { kind: "cancelled" };
      } else {
        if (input.admitNotice && this.isBusy(sessionId)) return { kind: "queued" };
        this.enqueuePending(st, entry);
      }
    }
    await this.pump(st);
    return ids.every((id) => st.written.has(id)) ? { kind: "written" } : { kind: "queued" };
  }

  #canSteer(st: SessionState, proc: Proc, entry: PendingEntry): boolean {
    return (
      proc.initSeen &&
      !proc.closing &&
      !this.shuttingDown &&
      this.busy(st) &&
      !st.runningCompact &&
      !st.awaitingStats &&
      st.starting === null &&
      !st.stopRequested &&
      canSteerPastPending(st.pending, entry) &&
      !this.composer.isCommand(entry.text)
    );
  }

  #sendSteer(st: SessionState, proc: Proc, entry: PendingEntry): Promise<SteerResult> {
    const batch = this.#batchOf(st, entryParts(entry), entry.messageIds, false, entry.source);
    batch.midTurn = true;
    const text = this.withDeliverySuffix(st, batch, batch.combinedText);
    st.inFlight.push(batch);
    this.clearTimer(st, "idleTimer");
    const reqId = `rpc-${++this.requestSeq}`;
    return new Promise<SteerResult>((resolve) => {
      const steer: Steer = { entry, batch, resolve };
      proc.steers.set(reqId, steer);
      proc.pendingRpcs.set(reqId, { kind: "steer" });
      proc.child.stdin.write(`${buildPromptLine(reqId, text, true)}\n`, (err) => {
        if (!err || !proc.steers.has(reqId)) return;
        proc.steers.delete(reqId);
        proc.pendingRpcs.delete(reqId);
        this.#settleSteer(st, steer, false);
        if (!this.busy(st)) this.#idleAfterSteer(st, proc);
      });
    });
  }

  #settleSteer(st: SessionState, steer: Steer, accepted: boolean): void {
    const { batch } = steer;
    if (accepted && !batch.turnDone) {
      this.markDelivered(st, batch);
      steer.resolve("written");
      return;
    }
    this.dropBatch(st, batch);
    if (batch.stopped && batch.source === "user") {
      this.emit(st, { type: "message.cancelled", messageIds: batch.messageIds, reason: "stop", at: Date.now() });
      steer.resolve("cancelled");
      return;
    }
    if (!st.ended && !steer.entry.admitNotice) st.pending.unshift(steer.entry);
    steer.resolve("queued");
  }

  #idleAfterSteer(st: SessionState, proc: Proc): void {
    this.clearTimer(st, "interruptTimer");
    st.stopRequested = false;
    st.turnInterrupted = false;
    this.resolveInterrupt(st);
    this.afterTurn(st, proc);
    this.settled(st);
  }

  protected override markMidTurnBatchesStopped(st: SessionState): void {
    for (const batch of st.inFlight) {
      if (batch.midTurn && !batch.delivered) batch.stopped = true;
    }
  }

  protected override sendInterrupt(st: SessionState, proc: Proc): void {
    st.turnInterrupted = true;
    if (st.interruptSent) return;
    st.interruptSent = true;
    const clearId = `rpc-${++this.requestSeq}`;
    const abortId = `rpc-${++this.requestSeq}`;
    proc.pendingRpcs.set(clearId, { kind: "clear_queue" });
    proc.pendingRpcs.set(abortId, { kind: "abort" });
    proc.child.stdin.write(`${buildClearQueueLine(clearId)}\n`);
    proc.child.stdin.write(`${buildAbortLine(abortId)}\n`);
    st.interruptTimer = setTimeout(() => {
      st.interruptTimer = null;
      this.sigintForInterrupt(st, proc);
    }, this.opts.interruptGraceMs);
  }

  override queryCommands(sessionId: SessionId): Promise<ComposerCommand[] | null> {
    const st = this.sessions.get(sessionId);
    const proc = st?.proc;
    if (!st || !proc || !proc.initSeen || proc.closing || this.shuttingDown) return Promise.resolve(null);
    const reqId = `rpc-${++this.requestSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => done(null), this.opts.commandsTimeoutMs);
      const done = (commands: ComposerCommand[] | null) => {
        clearTimeout(timer);
        proc.pendingRpcs.delete(reqId);
        resolve(commands);
      };
      proc.pendingRpcs.set(reqId, { kind: "commands", done });
      proc.child.stdin.write(`${buildGetCommandsLine(reqId)}\n`, (err) => {
        if (err) done(null);
      });
    });
  }

  protected override filterStaleRow(row: AgentSessionRow): boolean {
    return row.vendor === "pi";
  }

  protected identifyStaleProcess(pid: number, row: AgentSessionRow): Promise<number | null> {
    return piOfSession(pid, row.vendorSessionId);
  }

  protected override resolveInterrupt(st: SessionState): void {
    st.interruptSent = false;
    super.resolveInterrupt(st);
  }

  protected takeBatch(st: SessionState): Batch | null {
    const taken = this.takePendingEntryBatch(st);
    if (!taken) return null;
    const batch = this.#batchOf(st, taken.body, taken.messageIds, taken.command, taken.source);
    batch.riders = taken.riders;
    batch.entries = taken.entries;
    return batch;
  }

  #batchOf(
    st: SessionState,
    body: { prefixes: string[]; text: string },
    messageIds: MessageId[],
    command: boolean,
    source: MessageSource,
  ): Batch {
    if (command) {
      const combined = combinePiTurnText(body.text, body.prefixes, this.composer.buildUserContent);
      return newBatch(messageIds, body.text, combined, NO_NOTES, source, parsePiCompactInput(body.text) !== null);
    }
    const { notes, prefixes } = this.takeNotesPrefixes(st, { turnBody: body });
    const combined = combinePiTurnText(body.text, [...prefixes, ...body.prefixes], this.composer.buildUserContent);
    return { ...newBatch(messageIds, body.text, combined, notes, source, false), includeDeliverySuffix: true };
  }

  protected async writeBatch(st: SessionState, proc: Proc, batch: Batch): Promise<void> {
    if (this.discardStaleSystemBatch(st, proc, batch)) return;
    if (this.consumeStoppedBatch(st, batch, proc)) return;
    const combinedText = batch.includeDeliverySuffix !== true ? batch.combinedText : this.withDeliverySuffix(st, batch, batch.combinedText);
    const problem = checkPiTurnText(combinedText);
    if (problem) {
      st.inFlight = st.inFlight.filter((b) => b !== batch);
      this.invalidInput(st, problem, batch.messageIds);
      this.afterTurn(st, proc);
      return;
    }
    this.clearTimer(st, "idleTimer");
    if (!st.inFlight.includes(batch)) st.inFlight.push(batch);
    st.turnSeq += 1;
    st.turnInterrupted = false;
    st.stopRequested = false;
    clearTurnBuffers(st);

    const compact = batch.isCompact ? parsePiCompactInput(batch.rawText) : null;
    st.runningCompact = compact !== null;

    const reqId = `rpc-${++this.requestSeq}`;
    let line: string;
    if (compact !== null) {
      proc.pendingRpcs.set(reqId, { kind: "compact" });
      line = buildCompactLine(reqId, compact.customInstructions);
    } else {
      proc.pendingRpcs.set(reqId, { kind: "prompt_open" });
      line = buildPromptLine(reqId, combinedText, false);
    }

    await new Promise<void>((resolve) => {
      proc.child.stdin.write(`${line}\n`, (err) => {
        if (!err) {
          this.markDelivered(st, batch);
          if (compact !== null) {
            batch.echoed = true;
            this.markProcessing(st, batch, Date.now());
          }
        }
        resolve();
      });
    });
  }

  protected resumeFor(st: SessionState): boolean {
    if (st.resumeHint !== null) return st.resumeHint;
    const row = this.store(st);
    return row.hasCompletedTurn && row.vendorSessionId.trim() !== "";
  }

  protected async spawnIdleProcess(st: SessionState, resume: boolean): Promise<Proc> {
    const proc = await this.#spawn(st, resume, null);
    this.armStartTimer(st, proc);
    const outcome = await proc.ready;
    if (outcome.kind === "ok") return proc;
    if (outcome.kind === "closed") {
      throw DriverError.closedBefore("get_state", outcome.reason);
    }
    throw startupError(outcome, this.opts.startTimeoutMs);
  }

  protected startup(st: SessionState, batch: Batch, existing: Proc | null, files: LaunchFiles | null): Promise<void> {
    st.inFlight = [batch];
    const run = async () => {
      try {
        const resume = existing?.resume ?? this.resumeFor(st);
        let proc = existing;
        if (!proc) {
          const resolved = files ?? (await this.resolveLaunchFiles(st, null)).files;
          if (this.consumeStoppedBatch(st, batch)) return;
          proc = await this.#spawn(st, resume, resolved);
        }
        this.abortIfStopped(st, proc);
        if (this.consumeStoppedBatch(st, batch, proc)) return;
        this.clearTimer(st, "idleTimer");
        st.inFlight = [batch];
        this.armStartTimer(st, proc);
        const outcome = await proc.ready;
        if (outcome.kind === "ok") {
          if (st.ended || proc.closing || st.proc !== proc) {
            this.dropBatch(st, batch);
            if (st.ended) throw new DriverError("session_ended", `session ${st.id} has been ended`);
            return;
          }
          if (this.consumeStoppedBatch(st, batch, proc)) return;
          await this.writeBatch(st, proc, batch);
          return;
        }
        if (outcome.kind === "closed") {
          if (st.ended) throw new DriverError("session_ended", `session ${st.id} has been ended`);
          if (outcome.reason === "interrupt") return;
          throw DriverError.closedBefore("get_state", outcome.reason);
        }
        throw startupError(outcome, this.opts.startTimeoutMs);
      } catch (error) {
        this.dropBatch(st, batch);
        throw error;
      }
    };
    return run();
  }

  async #spawn(st: SessionState, resume: boolean, prepared: LaunchFiles | null): Promise<Proc> {
    const { row, files } = await this.resolveLaunchFiles(st, prepared);
    const exePath = this.#resolvePiPath();
    const resolvedDriverEnv = typeof this.opts.env === "function" ? this.opts.env() : this.opts.env;
    const { sessionId, effectiveFiles, launch, tmpDir, childEnv } = await preparePiLaunch(row, files, resume, {
      exePath,
      homeDir: this.#homeDir,
      platform: this.#platform,
      baseEnv: mergeEnv(process.env, resolvedDriverEnv ?? {}),
      writeScopeSpawn: this.#writeScopeSpawn,
      readonlySpawn: this.#readonlySpawn,
      log: this.opts.log,
      sessionLabel: `session ${st.id}`,
    });
    this.assertRunning();
    this.assertNotEnded(st);
    const child = await this.spawnDetachedChild(
      row,
      exePath,
      launch.command,
      launch.args,
      row.cwd,
      childEnv,
    );

    const { baseProc, resolveExited } = this.createBaseProc<PiStartupOutcome>(child, resume, row, effectiveFiles);
    const proc: Proc = {
      ...baseProc,
      sessionId,
      tmpDir,
      pendingRpcs: new Map(),
      steers: new Map(),
      lastSessionTokens: { ...ZERO_RAW_COUNTS },
    };

    this.attachChildProcess(st, proc, resolveExited);

    const initReqId = `rpc-${++this.requestSeq}`;
    const statsReqId = `rpc-${++this.requestSeq}`;
    proc.pendingRpcs.set(initReqId, { kind: "init_state" });
    proc.pendingRpcs.set(statsReqId, { kind: "init_stats" });
    proc.child.stdin.write(`${buildGetStateLine(initReqId)}\n`);
    proc.child.stdin.write(`${buildGetSessionStatsLine(statsReqId)}\n`);

    return proc;
  }

  protected onParsedLine(
    st: SessionState,
    proc: Proc,
    obj: Record<string, unknown>,
    rawLine: string,
    at: number,
  ): void {
    const cancelUi = buildBlockingExtensionUiCancelLine(obj);
    if (cancelUi !== null) {
      proc.child.stdin.write(`${cancelUi}\n`);
      return;
    }

    switch (obj.type) {
      case "response":
        this.#onRpcResponse(st, proc, obj, at);
        return;
      case "agent_start":
        if (proc.initSeen && st.inFlight.length === 0 && !st.selfTurn && st.proc === proc) {
          st.selfTurn = true;
          st.turnSeq += 1;
          this.clearTimer(st, "idleTimer");
          this.emit(st, { type: "turn.started", at });
        }
        return;
      case "message_start":
        onMessageStart(this.#host, st, obj, at);
        return;
      case "message_update":
        onMessageUpdate(this.#host, st, obj, at);
        return;
      case "message_end":
        onMessageEnd(this.#host, st, obj, at);
        return;
      case "tool_execution_start":
        onToolExecutionStart(this.#host, st, obj, at);
        return;
      case "tool_execution_update":
        onToolExecutionUpdate(this.#host, st, obj, at);
        return;
      case "tool_execution_end":
        onToolExecutionEnd(this.#host, st, obj, at);
        return;
      case "auto_retry_start": {
        const info = parsePiAutoRetry(obj, at);
        if (info) this.emit(st, { type: "api_retry", info, at });
        return;
      }
      case "compaction_end":
        onCompactionEnd(this.#host, st, obj, rawLine, at);
        return;
      case "agent_settled":
        if (!proc.initSeen) return;
        if (obj.aborted === true) st.turnInterrupted = true;
        requestTurnStatsAndFinalize(this.#host, st, proc, at);
        return;
    }
  }

  #onInitState(
    st: SessionState,
    proc: Proc,
    ok: boolean,
    errText: string,
    data: Record<string, unknown> | null,
    at: number,
  ): void {
    if (!ok) {
      proc.resolveReady({
        kind: "failed",
        exitCode: null,
        signal: null,
        stderr: proc.stderr,
        conflict: null,
        timedOut: false,
        errorMessage: errText,
      });
      this.forceKillProc(st, proc);
      return;
    }
    if (!this.completeHandshake(st, proc)) return;
    this.markHealthy(st.id);
    this.clearTimer(st, "startTimer");

    const reportedId = typeof data?.sessionId === "string" && data.sessionId.trim() !== "" ? data.sessionId.trim() : proc.sessionId;
    proc.sessionId = reportedId;
    const row = this.row(st);
    const model = formatPiActiveModel(data?.model) ?? row?.model ?? proc.launched.model;

    this.setPersonaSeen(st, personaSeenAtStart(st, row, proc.personaLaunched, !proc.resume));
    const patch: AgentSessionPatch = {
      status: "running",
      vendorSessionId: reportedId,
      lastEventAt: at,
    };
    if (row && row.hasCompletedTurn !== proc.resume) patch.hasCompletedTurn = proc.resume;
    st.resumeHint = null;
    this.update(st, patch);
    this.emit(st, { type: "session.started", resumed: proc.resume, model, tools: [], at });
    proc.resolveReady({ kind: "ok" });
  }

  #onRpcResponse(st: SessionState, proc: Proc, obj: Record<string, unknown>, at: number): void {
    const id = typeof obj.id === "string" ? obj.id : typeof obj.id === "number" ? String(obj.id) : "";
    if (id === "") return;
    const rpc = proc.pendingRpcs.get(id);
    if (!rpc) return;
    proc.pendingRpcs.delete(id);

    const ok = obj.success !== false;
    const errText = typeof obj.error === "string" && obj.error !== "" ? obj.error : `${String(obj.command ?? "rpc")} failed`;
    const data = typeof obj.data === "object" && obj.data !== null ? (obj.data as Record<string, unknown>) : null;

    switch (rpc.kind) {
      case "init_state":
        this.#onInitState(st, proc, ok, errText, data, at);
        return;

      case "init_stats": {
        if (ok) {
          const parsed = parsePiSessionStats(data);
          if (parsed.tokens) proc.lastSessionTokens = parsed.tokens;
        }
        return;
      }

      case "commands": {
        rpc.done(ok ? this.composer.parseCommands(data ?? { commands: [] }) : null);
        return;
      }

      case "steer": {
        const steer = proc.steers.get(id);
        proc.steers.delete(id);
        if (!steer) return;
        if (!ok) this.logSession(st.id, `pi steer 没收下：${errText}`);
        this.#settleSteer(st, steer, ok);
        if (!this.busy(st)) this.#idleAfterSteer(st, proc);
        return;
      }

      case "prompt_open": {
        if (!ok) {
          st.turnErrorMessage = errText;
          finalizeTurn(this.#host, st, proc, null, at);
          return;
        }
        const opening = st.inFlight.find((b) => !b.midTurn);
        if (opening) this.markProcessing(st, opening, at);
        if (data?.disposition === "handled") {
          // Extension commands run synchronously and never emit agent_settled.
          if (opening) opening.echoed = true;
          finalizeTurn(this.#host, st, proc, null, at);
        }
        return;
      }

      case "compact": {
        st.runningCompact = false;
        if (!ok) {
          st.turnErrorMessage = errText;
          finalizeTurn(this.#host, st, proc, null, at);
          return;
        }
        if (!st.compactedInTurn && data) {
          st.compactedInTurn = true;
          emitManualCompaction(this.#host, st, data, at);
        }
        requestTurnStatsAndFinalize(this.#host, st, proc, at);
        return;
      }

      case "turn_stats": {
        finalizeTurn(this.#host, st, proc, ok ? data : null, at);
        return;
      }

      case "clear_queue":
      case "abort":
        return;
    }
  }

  protected onProcessClose(
    st: SessionState,
    proc: Proc,
    code: number | null,
    signal: NodeJS.Signals | null,
    resolveExited: () => void,
  ): void {
    try {
      const at = this.beginProcessClose(st, proc);
      clearTurnBuffers(st);
      st.runningCompact = false;

      for (const rpc of proc.pendingRpcs.values()) {
        if (rpc.kind === "commands") rpc.done(null);
      }
      proc.pendingRpcs.clear();

      const steers = [...proc.steers.values()];
      proc.steers.clear();
      for (const steer of steers) this.#settleSteer(st, steer, false);

      if (!proc.initSeen) {
        if (proc.closing === null) {
          this.forgetWritten(st, st.inFlight);
          proc.resolveReady({
            kind: "failed",
            exitCode: code,
            signal,
            stderr: proc.stderr,
            conflict: null,
            timedOut: proc.startTimedOut,
          });
          this.emit(st, {
            type: "session.exited",
            reason: "startup_failed",
            exitCode: code,
            signal,
            hadResult: false,
            messageIds: [],
            at,
          });
          return;
        }
        if (proc.closing === "interrupt") {
          for (const batch of st.inFlight) this.markDelivered(st, batch);
        }
        proc.resolveReady({ kind: "closed", reason: proc.closing });
      }

      const batches = proc.initSeen || proc.closing === "interrupt" ? st.inFlight : [];
      st.inFlight = [];
      st.selfTurn = false;
      const reason: SessionExitReason = closingExitReason(proc.closing);
      const untaken = batches.filter((b) => b.midTurn && !b.echoed);
      const taken = batches.filter((b) => !untaken.includes(b));
      if (taken.length > 0 && reason === "crash") {
        st.crashNote = true;
        this.forgetWritten(st, taken);
      }
      const cause = untakenReleaseCause(reason, st.stopRequested);
      st.stopRequested = false;
      st.turnInterrupted = false;
      this.emit(st, {
        type: "session.exited",
        reason,
        exitCode: code,
        signal,
        hadResult: taken.length === 0,
        messageIds: taken.flatMap((b) => b.messageIds),
        at,
      });
      this.releaseUntaken(st, untaken, cause, at);
    } finally {
      this.resolveInterrupt(st);
      resolveExited();
      this.settled(st);
    }
  }
}

export function createPiDriver(options: PiDriverOptions): PiDriver {
  return new PiDriver(options);
}
