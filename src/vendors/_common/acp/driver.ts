import { checklistLaunchArgs } from "../checklist.ts";
import { randomUUID } from "node:crypto";
import { methods, type AnyMessage, type ClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import {
  NO_NOTES,
  classifyStartupDriverError,
  closingExitReason,
  createBaseSessionState,
  entryParts,
  errorMessage,
  formatStartupExitDetail,
  type PendingEntry,
  type SoftCloseReason,
  type StartupOutcome,
} from "../../../daemon/driver/base-driver.ts";
import { readonlySandboxUnavailableError } from "../../../daemon/driver/kernel-readonly.ts";
import {
  prepareReadonlyOsSandbox,
  spawnInWriteScope,
  type ReadonlyEnforcementMode,
  type ReadonlySandboxInput,
  type ScopedSpawn,
  type SpawnCommand,
} from "../../../daemon/driver/write-scope.ts";
import {
  ACP_FIRST_TURN_SYSTEM_PROMPT_RESERVE_BYTES,
  DriverError,
  MAX_MESSAGE_BYTES,
  SESSION_STEPS_KEEP,
  handoverMaxSingleMessageBytesOf,
  prependMissingArgs,
  vendorSpec,
  type AgentSessionRow,
  type ComposerCommand,
  type Driver,
  type DriverOptions,
  type DriverSendInput,
  type DriverSendResult,
  type LaunchFiles,
  type SessionExitReason,
  type SessionId,
} from "../../../shared/index.ts";
import { createSpecComposerBase } from "../composer.ts";
import { VendorSessionDriver } from "../session-driver.ts";
import {
  ZERO_USAGE,
  type AcpBatch,
  type AcpDriverHost,
  type AcpProc,
  type AcpSessionState,
  type AcpSystemPromptInjection,
} from "./driver-state.ts";
import { runAcpHandshake } from "./handshake.ts";
import {
  KNOWN_ACP_SESSION_UPDATES,
  acpMergedBlocksBytes,
  buildAcpPromptBlocks,
  checkAcpUserBlocks,
  identifyAcpStaleProcess,
  normalizeAcpUserBlocks,
  readAcpSystemPrompt,
} from "./protocol.ts";
import { buildAcpReadonlySandboxInput, createAcpClientApp, createAcpStdioStream, guardAcpFrameSize } from "./transport.ts";
import { runAcpPromptTurn } from "./turn.ts";
import { clearAcpBackgroundTasks, collectInterruptedTools, emitAcpChecklist, flushTextBuffer, handleSessionUpdate, resetTurnBuffers } from "./turn-stream.ts";
import type { AcpDriverConfig, AcpDriverOptions, AcpLaunchContext } from "./types.ts";

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function acpStartupFailure(vendor: AcpDriverConfig["vendor"], outcome: Extract<StartupOutcome, { kind: "failed" }>): DriverError {
  const detail = formatStartupExitDetail({
    vendorLabel: vendor,
    phase: "initialization",
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    stderr: outcome.stderr,
    errorMessage: outcome.errorMessage,
  });
  return classifyStartupDriverError(vendor, detail);
}


function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

export class AcpSessionDriver extends VendorSessionDriver<AcpProc, AcpBatch, AcpSessionState> {
  readonly #config: AcpDriverConfig;
  readonly #executablePath: string | (() => string);
  readonly #platform: NodeJS.Platform;
  readonly #customReadonlySpawn?: (base: SpawnCommand, input: ReadonlySandboxInput) => ScopedSpawn;
  readonly #host: AcpDriverHost;

  constructor(config: AcpDriverConfig, options: AcpDriverOptions) {
    const { executablePath, composer, readonlySpawn, platform, ...rest } = options;
    const timeouts = config.timeouts;
    super(config.vendor, {
      composer: composer ?? createSpecComposerBase(config.vendor),
      ...(timeouts?.idleCloseMs !== undefined ? { idleCloseMs: timeouts.idleCloseMs } : {}),
      ...(timeouts?.interruptGraceMs !== undefined ? { interruptGraceMs: timeouts.interruptGraceMs } : {}),
      ...(timeouts?.startTimeoutMs !== undefined ? { startTimeoutMs: timeouts.startTimeoutMs } : {}),
      ...(timeouts?.shutdownGraceMs !== undefined ? { shutdownGraceMs: timeouts.shutdownGraceMs } : {}),
      ...(timeouts?.commandsTimeoutMs !== undefined ? { commandsTimeoutMs: timeouts.commandsTimeoutMs } : {}),
      ...rest,
    });
    this.#config = config;
    this.#host = this.#createHost();
    this.#executablePath = executablePath;
    this.#platform = platform ?? process.platform;
    this.#customReadonlySpawn = readonlySpawn;
  }

  #resolveExecutablePath(): string {
    return typeof this.#executablePath === "function" ? this.#executablePath() : this.#executablePath;
  }

  #systemPromptInjection(): AcpSystemPromptInjection {
    const configured = this.#config.session?.systemPromptInjection;
    if (configured !== undefined) return configured;
    return vendorSpec(this.vendor).capabilities.systemPrompt === "resident" ? "never" : "first_turn_new_session";
  }

  #createHost(): AcpDriverHost {
    return {
      ...this.createHost(),
      config: this.#config,
      systemPromptInjection: () => this.#systemPromptInjection(),
      clientCapabilities: () => this.#clientCapabilities(),
      reinjectAfterCompaction: (st, proc) => this.#reinjectAfterCompaction(st, proc),
    };
  }


  // ACP agents send compaction_update only when the client declares session.compaction.
  #clientCapabilities(): ClientCapabilities {
    const base = this.#config.clientCapabilities ?? {};
    if (this.#systemPromptInjection() === "never") return base;
    return { ...base, session: { ...base.session, compaction: base.session?.compaction ?? {} } };
  }

  #reinjectAfterCompaction(st: AcpSessionState, proc: AcpProc): void {
    if (proc.reinjectPromptFile === null || st.reinjectPending) return;
    st.reinjectPending = true;
    this.logSession(st.id, "厂商压缩了上下文，下一条消息前重新拼产品提示词");
  }

  #takeReinjectBlock(st: AcpSessionState, proc: AcpProc): string | null {
    if (!st.reinjectPending || proc.reinjectPromptFile === null) return null;
    try {
      return readAcpSystemPrompt(proc.reinjectPromptFile, this.#config.session?.formatSystemPrompt);
    } catch (error) {
      this.logSession(st.id, `要重新拼产品提示词，但读不到提示词文件：${errorMessage(error)}`);
      return null;
    }
  }

  protected createSessionState(id: SessionId): AcpSessionState {
    return {
      ...createBaseSessionState(id),
      hasConversation: false,
      cancelSent: false,
      cachedCommands: null,
      reinjectPending: false,
    };
  }

  override markEnding(sessionId: SessionId): void {
    const st = this.sessions.get(sessionId);
    if (st) st.cachedCommands = null;
    super.markEnding(sessionId);
  }

  override queryCommands(sessionId: SessionId): Promise<ComposerCommand[] | null> {
    const st = this.sessions.get(sessionId);
    if (!st?.proc || st.proc.closing || st.cachedCommands === null) {
      return Promise.resolve(null);
    }
    return Promise.resolve([...st.cachedCommands]);
  }

  #canSteerInterrupt(st: AcpSessionState, proc: AcpProc, entry: PendingEntry): boolean {
    return (
      proc.initSeen &&
      !proc.closing &&
      !this.shuttingDown &&
      this.busy(st) &&
      st.starting === null &&
      !st.stopRequested &&
      !entry.rider &&
      !this.composer.isCommand(entry.text)
    );
  }

  async send(sessionId: SessionId, input: DriverSendInput): Promise<DriverSendResult> {
    this.assertRunning();
    const st = this.deliveryState(sessionId, input.executionId, input.messageIds);
    this.assertNotEnded(st);
    const ids = input.messageIds;
    if (ids.length === 0) {
      this.invalidInput(st, "messageIds must not be empty", ids);
      return { kind: "rejected" };
    }
    if (ids.every((id) => st.written.has(id))) {
      return { kind: "written" };
    }

    const entry: PendingEntry = {
      messageIds: [...ids],
      source: input.source,
      admitNotice: input.admitNotice,
      firstNotice: input.firstNotice,
      text: input.text,
      prefixes: [...(input.prefixes ?? [])],
      resend: input.resend ?? false,
      ...(input.rider ? { rider: true } : {}),
    };
    const parts = entryParts(entry);
    const previewBlocks = normalizeAcpUserBlocks(this.composer.buildUserContent(parts.prefixes, parts.text));
    const problem = checkAcpUserBlocks(previewBlocks);
    if (problem) {
      this.invalidInput(st, problem, ids);
      return { kind: "rejected" };
    }

    if (!this.isPending(st, ids)) {
      const queuedBytes = st.pending.reduce(
        (n, e) => n + Buffer.byteLength(e.text) + e.prefixes.reduce((sum, p) => sum + Buffer.byteLength(p), 0),
        0,
      );
      const entryBytes = Buffer.byteLength(entry.text) + entry.prefixes.reduce((n, p) => n + Buffer.byteLength(p), 0);
      if (st.pending.length >= SESSION_STEPS_KEEP || queuedBytes + entryBytes > MAX_MESSAGE_BYTES) {
        this.invalidInput(st, "ACP pending queue limit exceeded", ids);
        return { kind: "rejected" };
      }
      if (input.admitNotice && this.isBusy(sessionId)) return { kind: "queued" };
      this.enqueuePending(st, entry);
      if (input.recovery) st.recoveryNote = true;
    }
    const proc = st.proc;
    if (
      (input.interruptIfBusy === "decision" || (input.interruptIfBusy && entry.source === "user")) &&
      proc &&
      this.#canSteerInterrupt(st, proc, entry) &&
      st.pending.some((e) => e.messageIds.some((id) => ids.includes(id)))
    ) {
      this.triggerSteerInterrupt(st, proc);
    }
    await this.pump(st);
    return ids.every((id) => st.written.has(id)) ? { kind: "written" } : { kind: "queued" };
  }

  protected override sendInterrupt(st: AcpSessionState, proc: AcpProc): void {
    // Only user stops force a racing end_turn to count as interrupted; steer lets a finished turn report normally.
    if (st.stopRequested) st.turnInterrupted = true;
    if (st.cancelSent) return;
    st.cancelSent = true;
    if (proc.acpSessionId) {
      void proc.acpConn.agent
        .notify(methods.agent.session.cancel, { sessionId: proc.acpSessionId })
        .catch(() => {});
    }
    this.clearTimer(st, "interruptTimer");
    st.interruptTimer = setTimeout(() => {
      st.interruptTimer = null;
      this.sigintForInterrupt(st, proc);
    }, this.opts.interruptGraceMs);
  }

  protected override endProcStdin(_st: AcpSessionState, proc: AcpProc, _reason: SoftCloseReason): void {
    if (
      proc.initSeen &&
      proc.acpSessionId &&
      proc.initResponse?.agentCapabilities?.sessionCapabilities?.close &&
      !proc.child.stdin.destroyed &&
      !proc.child.stdin.writableEnded
    ) {
      void proc.acpConn.agent
        .request(methods.agent.session.close, { sessionId: proc.acpSessionId })
        .catch(() => {})
        .finally(() => {
          if (!proc.child.stdin.destroyed && !proc.child.stdin.writableEnded) {
            proc.child.stdin.end();
          }
        });
      const closeGrace = this.#config.timeouts?.closeSessionGraceMs ?? 200;
      const endStdinTimer = setTimeout(() => {
        if (!proc.child.stdin.destroyed && !proc.child.stdin.writableEnded) {
          proc.child.stdin.end();
        }
      }, closeGrace);
      endStdinTimer.unref();
      return;
    }
    proc.child.stdin.end();
  }

  protected override filterStaleRow(row: AgentSessionRow): boolean {
    return row.vendor === this.vendor;
  }

  protected identifyStaleProcess(pid: number, row: AgentSessionRow): Promise<number | null> {
    const staticTokens = typeof this.#config.launchArgs === "function" ? [] : this.#config.launchArgs;
    return identifyAcpStaleProcess(
      pid,
      row,
      this.vendor,
      this.#resolveExecutablePath(),
      staticTokens,
      this.#config.staleProcess?.matchesCommand,
    );
  }

  protected resumeFor(st: AcpSessionState): boolean {
    if (st.resumeHint !== null) return st.resumeHint;
    const row = this.store(st);
    return (st.hasConversation || row.hasCompletedTurn) && row.vendorSessionId.trim() !== "";
  }

  protected takeBatch(st: AcpSessionState): AcpBatch | null {
    const taken = this.takePendingEntryBatch(st);
    if (!taken) return null;
    if (taken.command) {
      return {
        messageIds: taken.messageIds,
        userBlocks: normalizeAcpUserBlocks(this.composer.buildUserContent(taken.body.prefixes, taken.body.text)),
        notes: NO_NOTES,
        delivered: false,
        processing: false,
        source: "user",
      };
    }
    const injection = this.#systemPromptInjection();
    const activeProc = st.proc && !st.proc.closing ? st.proc : null;
    const willRebakeOnSpawn =
      activeProc === null &&
      (injection === "every_process_first_turn" ||
        !this.resumeFor(st) ||
        Boolean(this.#config.continuation?.rebakesPersonaOnResume));
    const needsColdSystemPromptReserve =
      activeProc === null &&
      (injection === "every_process_first_turn" || (injection === "first_turn_new_session" && !this.resumeFor(st)));
    const { notes, prefixes } = this.takeNotesPrefixes(st, {
      takePersona: !willRebakeOnSpawn,
      fromRowOnFirstPersonaCheck: !willRebakeOnSpawn,
      turnBody: taken.body,
      systemPrompt: activeProc?.pendingSystemPromptBlock ?? null,
      ...(needsColdSystemPromptReserve ? { extraReserveBytes: ACP_FIRST_TURN_SYSTEM_PROMPT_RESERVE_BYTES } : {}),
    });
    const hasPreambleBlock = notes.preamble?.note != null && notes.preamble.note.trim() !== "";
    return {
      messageIds: taken.messageIds,
      userBlocks: normalizeAcpUserBlocks(
        this.composer.buildUserContent([...prefixes, ...taken.body.prefixes], taken.body.text),
      ),
      ...(hasPreambleBlock ? { hasPreambleBlock: true as const } : {}),
      notes,
      delivered: false,
      processing: false,
      source: taken.source,
      includeDeliverySuffix: true,
      riders: taken.riders,
      entries: taken.entries,
    };
  }

  protected spawnIdleProcess(st: AcpSessionState, resume: boolean): Promise<AcpProc> {
    return this.#spawnAndAwaitReady(st, resume, null);
  }

  protected async startup(
    st: AcpSessionState,
    batch: AcpBatch,
    existing: AcpProc | null,
    files: LaunchFiles | null,
  ): Promise<void> {
    if (!st.inFlight.includes(batch)) st.inFlight.push(batch);
    let proc = existing;
    try {
      if (!proc) {
        const resolved = files ?? (await this.resolveLaunchFiles(st, null)).files;
        if (this.consumeStoppedBatch(st, batch)) return;
        proc = await this.#spawn(st, this.resumeFor(st), resolved);
      }
      this.abortIfStopped(st, proc);
      if (this.consumeStoppedBatch(st, batch, proc)) return;
    } catch (error) {
      this.dropBatch(st, batch, { clearSteerNote: st.stopRequested || st.ended });
      throw error;
    }
    this.clearTimer(st, "idleTimer");
    this.armStartTimer(st, proc);

    const outcome = await proc.ready;
    if (outcome.kind === "closed") {
      this.dropBatch(st, batch, {
        clearSteerNote: outcome.reason === "interrupt" || outcome.reason === "shutdown" || st.stopRequested || st.ended,
      });
      if (st.ended) throw new DriverError("session_ended", `session ${st.id} has been ended`, this.vendor);
      if (outcome.reason === "interrupt") return;
      throw DriverError.closedBefore("init", outcome.reason, this.vendor);
    }
    if (outcome.kind === "failed") {
      this.dropBatch(st, batch, { clearSteerNote: st.stopRequested || st.ended });
      await proc.exited;
      if (outcome.timedOut) {
        throw new DriverError("start_timeout", `timed out waiting for ${this.vendor} session initialization (${st.id})`, this.vendor);
      }
      throw acpStartupFailure(this.vendor, outcome);
    }

    if (st.ended || proc.closing || st.proc !== proc) {
      this.dropBatch(st, batch, {
        clearSteerNote: st.ended || st.stopRequested || proc.closing === "interrupt" || proc.closing === "shutdown",
      });
      if (st.ended) throw new DriverError("session_ended", `session ${st.id} has been ended`, this.vendor);
      return;
    }
    if (this.consumeStoppedBatch(st, batch, proc)) return;

    await this.writeBatch(st, proc, batch);
  }

  protected async writeBatch(st: AcpSessionState, proc: AcpProc, batch: AcpBatch): Promise<void> {
    if (this.discardStaleSystemBatch(st, proc, batch)) return;
    if (this.consumeStoppedBatch(st, batch, proc)) return;
    const vendorCap = handoverMaxSingleMessageBytesOf(this.vendor);
    const systemBlock = proc.pendingSystemPromptBlock ?? this.#takeReinjectBlock(st, proc);
    const delivery = batch.includeDeliverySuffix ? this.takeDeliverySuffix(st, batch) : undefined;
    const priority = delivery?.priority;
    let suffix = delivery?.text ?? "";
    let baseBlocks = batch.userBlocks;
    const snapshot = batch.agenda?.footer.text;
    const blocksBytes = (blocks: ReadonlyArray<{ type: "text"; text: string }>, tail: string, sys: string | null = null): number =>
      acpMergedBlocksBytes(tail.trim() === "" ? blocks : [...blocks, { type: "text", text: tail }], sys);

    if (batch.hasPreambleBlock && blocksBytes(baseBlocks, suffix, systemBlock) > vendorCap) {
      if (batch.agenda?.footer.text === "") delete batch.agenda;
      const withoutPreamble = baseBlocks.slice(1);
      const withoutPreambleBytes = blocksBytes(withoutPreamble, suffix, systemBlock);
      const exactReserved = withoutPreambleBytes + (withoutPreambleBytes > 0 ? 2 : 0);
      let refit: string | null = null;
      if (this.opts.sessionPreamble) {
        try {
          refit = this.opts.sessionPreamble(st.id, { reservedBytes: exactReserved });
        } catch (error) {
          this.internalError(st.id, `sessionPreamble refit failed, writing without it: ${errorMessage(error)}`);
        }
      }
      const candidate = refit !== null && refit.trim() !== "" ? [{ type: "text" as const, text: refit }, ...withoutPreamble] : null;
      if (candidate !== null && blocksBytes(candidate, suffix, systemBlock) <= vendorCap) {
        baseBlocks = candidate;
        if (batch.notes.preamble) batch.notes.preamble = { ...batch.notes.preamble, note: refit };
      } else {
        baseBlocks = withoutPreamble;
        if (batch.notes.preamble) batch.notes.preamble = { ...batch.notes.preamble, note: null };
      }
    }

    if (snapshot) {
      const withSnapshot = [{ type: "text" as const, text: snapshot }, ...baseBlocks];
      if (blocksBytes(withSnapshot, suffix, systemBlock) <= vendorCap) baseBlocks = withSnapshot;
      else delete batch.agenda;
    }
    if (suffix !== "" && blocksBytes(baseBlocks, suffix, systemBlock) > vendorCap && blocksBytes(baseBlocks, "") <= vendorCap) {
      suffix = priority?.text ?? "";
      delete batch.agenda;
      delete batch.memoryReminder;
    }
    const notice = batch.entries?.find(entry => entry.admitNotice);
    let bytes = priority || notice ? blocksBytes(baseBlocks, suffix, systemBlock) : 0;
    if (priority && !priority.required && bytes > vendorCap && blocksBytes(baseBlocks, "", systemBlock) <= vendorCap) {
      this.logSession(st.id, `message ${batch.messageIds.at(-1)}: omitted priority suffix (${bytes} bytes exceeds ${vendorCap})`);
      suffix = "";
      bytes = blocksBytes(baseBlocks, "", systemBlock);
    }

    const userBlocks = suffix === "" ? baseBlocks : [...baseBlocks, { type: "text" as const, text: suffix }];
    const problem = bytes > vendorCap
      ? `message exceeds ${vendorCap} bytes (${bytes} bytes)`
      : checkAcpUserBlocks(userBlocks, vendorCap);
    if (problem) {
      if (notice?.firstNotice && notice.messageIds.length > 1) {
        // Only the head is retried here. The ledger still owns each remaining send action.
        this.dropBatch(st, batch);
        st.pending.unshift(...(batch.riders ?? []), {
          ...notice, ...notice.firstNotice, messageIds: [notice.messageIds[0]!], firstNotice: undefined,
        });
        const single = this.takeBatch(st);
        if (single) return this.writeBatch(st, proc, single);
        this.afterTurn(st, proc);
        return;
      }
      this.dropBatch(st, batch, { clearSteerNote: true });
      this.invalidInput(st, problem, batch.messageIds);
      this.afterTurn(st, proc);
      return;
    }
    const acpSessionId = proc.acpSessionId;
    if (!acpSessionId) {
      this.dropBatch(st, batch, { clearSteerNote: st.stopRequested || st.ended });
      this.internalError(st.id, "missing ACP sessionId when writing batch");
      this.afterTurn(st, proc);
      return;
    }

    this.clearTimer(st, "idleTimer");
    if (!st.inFlight.includes(batch)) st.inFlight.push(batch);
    resetTurnBuffers(st, proc);

    proc.pendingSystemPromptBlock = null;
    st.reinjectPending = false;
    const promptBlocks = buildAcpPromptBlocks(userBlocks, systemBlock);

    const startedAt = Date.now();
    this.update(st, { status: "running", lastEventAt: startedAt });

    await new Promise<void>((resolve) => {
      const onWritten = () => {
        this.markDelivered(st, batch);
        resolve();
      };
      proc.onPromptWritten = onWritten;
      void runAcpPromptTurn(this.#host, st, proc, batch, acpSessionId, promptBlocks, startedAt).finally(() => {
        if (proc.onPromptWritten === onWritten) proc.onPromptWritten = null;
        resolve();
      });
    });
  }

  async #spawnAndAwaitReady(
    st: AcpSessionState,
    resume: boolean,
    files: LaunchFiles | null,
  ): Promise<AcpProc> {
    const proc = await this.#spawn(st, resume, files);
    this.armStartTimer(st, proc);
    const outcome = await proc.ready;
    if (outcome.kind === "ok") return proc;
    if (outcome.kind === "closed") {
      if (st.ended) throw new DriverError("session_ended", `session ${st.id} has been ended`, this.vendor);
      throw DriverError.closedBefore("init", outcome.reason, this.vendor);
    }
    await proc.exited;
    if (outcome.timedOut) {
      throw new DriverError("start_timeout", `timed out waiting for ${this.vendor} session initialization (${st.id})`, this.vendor);
    }
    throw acpStartupFailure(this.vendor, outcome);
  }

  #resolveLaunchArgs(launchCtx: AcpLaunchContext): string[] {
    const raw =
      typeof this.#config.launchArgs === "function"
        ? [...this.#config.launchArgs(launchCtx)]
        : [...this.#config.launchArgs];
    return [...checklistLaunchArgs(vendorSpec(this.vendor)), ...raw];
  }

  async #wrapLaunch(
    st: AcpSessionState,
    launchCtx: AcpLaunchContext,
  ): Promise<{ spawnCmd: string; spawnArgs: string[]; extraEnv: Record<string, string>; readonlyMode?: ReadonlyEnforcementMode }> {
    const { files, executablePath: exePath } = launchCtx;
    if (!files.readonly) {
      const rawLaunchArgs = this.#resolveLaunchArgs(launchCtx);
      const extraEnv: Record<string, string> = { ...files.env, ...(this.#config.launchEnv?.(launchCtx) ?? {}) };
      const scoped = spawnInWriteScope(
        this.vendor,
        { command: exePath, args: rawLaunchArgs },
        files.writeScope ?? null,
        this.opts.log,
        String(st.id),
        this.#platform,
      );
      return { spawnCmd: scoped.command, spawnArgs: scoped.args, extraEnv };
    }
    const { input } = buildAcpReadonlySandboxInput(this.#config.readonlySandbox, launchCtx, files.readonly, files.tmpDir);
    const ownOffArgs = vendorSpec(this.vendor).capabilities.ownSandboxOffArgs ?? [];
    const buildWrappedInputArgs = () => prependMissingArgs(ownOffArgs, this.#resolveLaunchArgs(launchCtx));

    let wrapped: ScopedSpawn;
    let effectiveReadonlyMode: ReadonlyEnforcementMode | undefined;
    if (this.#customReadonlySpawn === undefined) {
      const prepared = prepareReadonlyOsSandbox(input, this.#platform, { allowWin32FusaFallback: true });
      if (!prepared.osSandboxed) {
        throw readonlySandboxUnavailableError(this.vendor, this.#platform, { fusaFallback: true });
      }
      effectiveReadonlyMode = prepared.readonlyMode ?? (this.#platform === "win32" ? undefined : "native");
      if (effectiveReadonlyMode !== undefined) launchCtx.readonlyMode = effectiveReadonlyMode;
      wrapped = prepared.wrap({ command: exePath, args: buildWrappedInputArgs() });
    } else {
      const initialArgs = buildWrappedInputArgs();
      wrapped = this.#customReadonlySpawn({ command: exePath, args: initialArgs }, input);
      if (!wrapped.osSandboxed) {
        throw readonlySandboxUnavailableError(this.vendor, this.#platform, { fusaFallback: true });
      }
      effectiveReadonlyMode = wrapped.readonlyMode ?? (this.#platform === "win32" ? undefined : "native");
      if (effectiveReadonlyMode !== undefined) launchCtx.readonlyMode = effectiveReadonlyMode;
      if (wrapped.readonlyMode !== undefined && typeof this.#config.launchArgs === "function") {
        const finalArgs = buildWrappedInputArgs();
        if (!sameArgs(initialArgs, finalArgs)) {
          wrapped = this.#customReadonlySpawn({ command: exePath, args: finalArgs }, input);
          if (!wrapped.osSandboxed) {
            throw readonlySandboxUnavailableError(this.vendor, this.#platform, { fusaFallback: true });
          }
        }
      }
    }

    const extraEnv: Record<string, string> = { ...files.env, ...(this.#config.launchEnv?.(launchCtx) ?? {}) };
    extraEnv.TMPDIR = input.tmpDir;
    if (this.#platform === "win32") {
      extraEnv.TEMP = input.tmpDir;
      extraEnv.TMP = input.tmpDir;
    }
    return {
      spawnCmd: wrapped.command,
      spawnArgs: wrapped.args,
      extraEnv,
      ...(effectiveReadonlyMode === undefined ? {} : { readonlyMode: effectiveReadonlyMode }),
    };
  }

  async #spawn(st: AcpSessionState, resume: boolean, prepared: LaunchFiles | null): Promise<AcpProc> {
    const { row, files } = await this.resolveLaunchFiles(st, prepared);
    const exePath = this.#resolveExecutablePath();
    const launchCtx: AcpLaunchContext = {
      row,
      files,
      resume,
      executablePath: exePath,
    };
    const { spawnCmd, spawnArgs, extraEnv, readonlyMode } = await this.#wrapLaunch(st, launchCtx);
    if (readonlyMode !== undefined) launchCtx.readonlyMode = readonlyMode;
    this.assertRunning();
    this.assertNotEnded(st);

    const child = await this.spawnDetachedChild(
      row,
      exePath,
      spawnCmd,
      spawnArgs,
      row.cwd,
      extraEnv,
    );

    const { baseProc, resolveExited } = this.createBaseProc<StartupOutcome>(child, resume, row, files);
    let proc!: AcpProc;
    const { stream, readableController } = createAcpStdioStream(child, {
      onWriteFailure: () => this.forceKillProc(st, proc),
      onPromptWritten: () => {
        proc.onPromptWritten?.();
        proc.onPromptWritten = null;
      },
    });
    const app = createAcpClientApp(this.#config, {
      proc: () => proc,
      isShuttingDown: () => this.shuttingDown,
      onSessionUpdate: (params) => handleSessionUpdate(this.#host, st, proc, params, Date.now()),
      onChecklist: (update) => {
        if (st.proc === proc && !proc.streamEnded && !proc.swallowingReplay) {
          emitAcpChecklist(this.#host, st, proc, update, Date.now());
        }
      },
    });
    const acpConn = app.connect(stream);

    proc = {
      ...baseProc,
      acpConn,
      acpReadableController: readableController,
      streamEnded: false,
      processScope: randomUUID(),
      readonlyPolicy: files.readonly ?? null,
      ...(readonlyMode === undefined ? {} : { readonlyMode }),
      initResponse: null,
      acpSessionId: null,
      modes: null,
      configOptions: [],
      swallowingReplay: false,
      pendingSystemPromptBlock: null,
      reinjectPromptFile: null,
      baseUsage: { ...(row.usage ?? ZERO_USAGE) },
      latestContextUsed: null,
      lastUsageUsed: null,
      turnSeq: 0,
      textSegmentSeq: 0,
      standaloneReply: null,
      deniedPermission: null,
      thinkingSeq: 0,
      checklistSeq: 0,
      textBuffer: "",
      textBufferBytes: 0,
      textMessageId: null,
      inThinkingRun: false,
      activeTools: new Map(),
      bgTextFlushTimer: null,
      onPromptWritten: null,
    };

    this.attachChildProcess(st, proc, resolveExited);
    guardAcpFrameSize(child, () => {
      this.reportError(st, "bad_output_line", "ACP protocol frame exceeds message limit");
      this.forceKillProc(st, proc);
    });
    void runAcpHandshake(this.#host, st, proc, launchCtx);
    return proc;
  }

  protected onParsedLine(
    st: AcpSessionState,
    proc: AcpProc,
    obj: Record<string, unknown>,
    rawLine: string,
    _at: number,
  ): void {
    if (proc.streamEnded) return;
    if (obj.jsonrpc !== "2.0") {
      this.reportError(st, "bad_output_line", `bad_output_line: ${rawLine.slice(0, 200)}`);
      return;
    }

    if (obj.method === "session/update" && obj.id === undefined) {
      const params = asRecord(obj.params);
      const update = asRecord(params?.update);
      const kind = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : null;
      if (kind !== null && !KNOWN_ACP_SESSION_UPDATES.has(kind)) {
        this.#config.extensions?.onCustomSessionUpdate?.({
          sessionId: typeof params?.sessionId === "string" ? params.sessionId : proc.acpSessionId,
          sessionUpdate: kind,
          update: update!,
        });
        return;
      }
    }

    if (proc.acpReadableController) {
      try {
        if ((proc.acpReadableController.desiredSize ?? 0) <= -SESSION_STEPS_KEEP) {
          this.reportError(st, "bad_output_line", "ACP incoming queue limit exceeded");
          this.#closeAcpTransport(proc);
          this.forceKillProc(st, proc);
          return;
        }
        proc.acpReadableController.enqueue(obj as unknown as AnyMessage);
      } catch {
      }
    }
  }

  #closeAcpTransport(proc: AcpProc): void {
    proc.streamEnded = true;
    proc.onPromptWritten = null;
    const ctrl = proc.acpReadableController;
    proc.acpReadableController = null;
    if (ctrl) {
      try {
        ctrl.close();
      } catch {
      }
    }
    try {
      proc.acpConn.close(new Error("ACP process closed"));
    } catch {
    }
  }

  protected onProcessClose(
    st: AcpSessionState,
    proc: AcpProc,
    code: number | null,
    signal: NodeJS.Signals | null,
    resolveExited: () => void,
  ): void {
    let shouldRespawnForSteer = false;
    try {
      const now = Date.now();
      const openTools = collectInterruptedTools(proc, st.background.descriptions());
      if (proc.initSeen && st.inFlight.length > 0) {
        flushTextBuffer(this.#host, st, proc, now);
      }
      proc.textBuffer = "";
      proc.textBufferBytes = 0;
      if (proc.bgTextFlushTimer !== null) {
        clearTimeout(proc.bgTextFlushTimer);
        proc.bgTextFlushTimer = null;
      }
      proc.activeTools.clear();
      clearAcpBackgroundTasks(this.#host, st, proc, now);
      this.#closeAcpTransport(proc);

      const at = this.beginProcessClose(st, proc);
      st.cancelSent = false;
      st.cachedCommands = null;

      if (!proc.initSeen) {
        st.steerInterruptPending = false;
        if (proc.closing === null) {
          this.forgetWritten(st, st.inFlight);
          st.inFlight = [];
          proc.resolveReady({
            kind: "failed",
            exitCode: code,
            signal,
            stderr: proc.stderr,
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
        proc.resolveReady({ kind: "closed", reason: proc.closing });
      }

      const batches = proc.initSeen || proc.closing === "interrupt" ? [...st.inFlight] : [];
      st.inFlight = [];
      st.selfTurn = false;
      st.turnInterrupted = false;
      const isSteer =
        st.steerInterruptPending &&
        !st.stopRequested &&
        proc.closing !== "shutdown" &&
        !this.shuttingDown;
      const shutdownDuringSteerInterrupt =
        this.shuttingDown && !st.stopRequested && proc.closing === "interrupt";
      st.steerInterruptPending = false;
      const stopped = proc.closing === "interrupt" || st.stopRequested || isSteer;
      const reason: SessionExitReason = shutdownDuringSteerInterrupt
        ? "shutdown"
        : closingExitReason(proc.closing, stopped ? "interrupt" : "crash");
      st.stopRequested = false;

      if (batches.length > 0 && reason === "crash") {
        st.crashNote = true;
        this.forgetWritten(st, batches);
      }
      const steerInterruptedTools = isSteer && batches.length > 0 ? openTools : [];
      if (isSteer && batches.length > 0) {
        st.steerNotice = { tools: steerInterruptedTools };
      }
      shouldRespawnForSteer = isSteer;

      this.emit(st, {
        type: "session.exited",
        reason,
        exitCode: code,
        signal,
        hadResult: batches.length === 0,
        messageIds: batches.flatMap((b) => b.messageIds),
        ...(isSteer ? { supersededBySteer: true as const } : {}),
        ...(steerInterruptedTools.length > 0 ? { interruptedTools: steerInterruptedTools } : {}),
        at,
      });
    } finally {
      this.resolveInterrupt(st);
      resolveExited();
      this.settled(st);
      if (shouldRespawnForSteer && !this.shuttingDown && !st.ended && this.hasPendingTurn(st)) {
        void this.pump(st).catch((error: unknown) => {
          this.logSession(st.id, `steer respawn failed: ${errorMessage(error)}`);
        });
      }
    }
  }
}

export function createAcpDriver(config: AcpDriverConfig, options: AcpDriverOptions): AcpSessionDriver {
  return new AcpSessionDriver(config, options);
}
