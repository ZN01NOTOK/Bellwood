// Batch note prefix taking/restoring and delivery/processing/untaken bookkeeping for BaseSessionDriver.
import { appendDeliverySuffix } from "../../shared/pm-agenda.ts";
import {
  CRASH_RECOVERY_NOTE,
  HANDOVER_DELIVERY_SUFFIX_RESERVE_BYTES,
  RESTART_RECOVERY_NOTE,
  steerInterruptNote,
  type AgentSessionRow,
  type DriverEvent,
  type DriverOptions,
  type DriverSendInput,
  type SessionId,
  type SessionPreambleOptions,
} from "../../shared/index.ts";
import { measureTurnReservedBytes } from "../ledger/handover-budget.ts";
import { errorMessage, type BaseBatch, type BaseProc, type BaseSessionState, type BatchNotes } from "./driver-helpers.ts";
import { personaSeenFromRow, takePersonaNote, type PersonaNoteTaken } from "./persona-note.ts";
import { takeSessionPreamble } from "./session-preamble.ts";
import { untakenReleaseEvents, type UntakenReleaseCause } from "./stop-untaken.ts";

export interface TakeNotesPrefixesOptions {
  takePersona?: boolean;
  fromRowOnFirstPersonaCheck?: boolean;
  turnBody?: { text: string; prefixes: readonly string[] };
  systemPrompt?: string | null;
  includeDeliverySuffix?: boolean;
  extraReserveBytes?: number;
}

interface TakeNotesPrefixesCallbacks<TState> {
  personaNote: DriverOptions["personaNote"];
  sessionPreamble: DriverOptions["sessionPreamble"];
  row: (st: TState) => AgentSessionRow | null;
  persistPersonaRevision: (st: TState, revision: number) => void;
  internalError: (sessionId: SessionId, detail: string) => void;
}

export function takeBatchNotesPrefixes<
  TProc extends BaseProc<any>,
  TBatch extends BaseBatch,
  TState extends BaseSessionState<TProc, TBatch>,
>(
  st: TState,
  callbacks: TakeNotesPrefixesCallbacks<TState>,
  options?: TakeNotesPrefixesOptions,
): { notes: BatchNotes; prefixes: string[] } {
  let persona: PersonaNoteTaken | null = null;
  if (options?.takePersona !== false) {
    if ((options?.fromRowOnFirstPersonaCheck ?? true) && st.personaSeen === null) {
      st.personaSeen = personaSeenFromRow(callbacks.row(st));
    }
    persona = takePersonaNote(
      callbacks.personaNote,
      st.id,
      st,
      (revision) => callbacks.persistPersonaRevision(st, revision),
      (error) => callbacks.internalError(st.id, `personaNote failed, writing without it: ${errorMessage(error)}`),
    );
  }
  const otherPrefixes = [
    st.recoveryNote ? RESTART_RECOVERY_NOTE : null,
    st.crashNote ? CRASH_RECOVERY_NOTE : null,
    st.relaunchNote,
    st.killedNote,
    st.steerNotice !== null ? steerInterruptNote(st.steerNotice.tools) : null,
    persona?.note ?? null,
  ].filter((p): p is string => p !== null);
  const preambleOptions: SessionPreambleOptions | undefined =
    options?.turnBody === undefined || !callbacks.sessionPreamble || st.preambleTaken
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
  const preamble = takeSessionPreamble(
    callbacks.sessionPreamble,
    st.id,
    st,
    (error) => callbacks.internalError(st.id, `sessionPreamble failed, writing without it: ${errorMessage(error)}`),
    preambleOptions,
  );
  const notes: BatchNotes = {
    recovery: st.recoveryNote,
    crash: st.crashNote,
    relaunch: st.relaunchNote,
    killed: st.killedNote,
    steer: st.steerNotice,
    persona,
    preamble,
  };
  const prefixes = preamble === null || preamble.note === null ? otherPrefixes : [preamble.note, ...otherPrefixes];
  st.recoveryNote = false;
  st.crashNote = false;
  st.steerNotice = null;
  st.relaunchNote = null;
  st.killedNote = null;
  return { notes, prefixes };
}

export function restoreDroppedBatch<
  TProc extends BaseProc<any>,
  TBatch extends BaseBatch,
  TState extends BaseSessionState<TProc, TBatch>,
>(st: TState, batch: TBatch, options?: { clearSteerNote?: boolean }): void {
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

export function readBatchFacts<TProc extends BaseProc<any>, TBatch extends BaseBatch, T>(
  st: BaseSessionState<TProc, TBatch>, batch: TBatch, read: () => T,
): T {
  try { return read(); } catch (error) {
    restoreDroppedBatch(st, batch);
    if (batch.riders) st.pending.unshift(...batch.riders);
    throw error;
  }
}

export function takeBatchDeliverySuffix<
  TProc extends BaseProc<any>,
  TBatch extends BaseBatch,
  TState extends BaseSessionState<TProc, TBatch>,
>(st: TState, batch: TBatch, deliverySuffix: DriverOptions["deliverySuffix"]) {
  delete batch.triggerReminders;
  const messageId = batch.messageIds.at(-1);
  if (messageId === undefined) return { text: "", priority: undefined };
  const suffix = readBatchFacts(st, batch, () => deliverySuffix?.(st.id, batch.messageIds, batch.notes.preamble?.note ?? undefined));
  if (suffix?.agenda === undefined) delete batch.agenda;
  else batch.agenda = { messageId, footer: suffix.agenda };
  if (suffix?.memoryReminder === undefined || suffix.memoryReminder.length === 0) delete batch.memoryReminder;
  else batch.memoryReminder = { messageId, owners: suffix.memoryReminder };
  const priority = batch.source === "system" ? suffix?.priority : undefined;
  const receipt = suffix?.triggerReminders;
  if (batch.source === "system" && receipt && batch.messageIds.includes(receipt.messageId) && (priority?.required || !receipt.runIds.length)) {
    batch.triggerReminders = receipt;
  }
  const text = suffix?.text ?? "";
  return { priority, text: priority ? appendDeliverySuffix(priority.text, text) : text };
}

export function alreadyWritten(written: Set<number>, input: DriverSendInput) {
  let complete = true;
  for (const id of input.messageIds) {
    if (!written.has(id)) complete = false;
    else if (input.source === "system" && input.retryNotice?.(id)) {
      written.delete(id);
      complete = false;
    }
  }
  return complete;
}

export function renderBatchText(text: string, batch: BaseBatch, suffix: string) {
  const prefix = batch.agenda?.footer.text;
  return appendDeliverySuffix(prefix ? appendDeliverySuffix(prefix, text) : text, suffix);
}

export function markBatchDelivered<
  TProc extends BaseProc<any>,
  TBatch extends BaseBatch,
  TState extends BaseSessionState<TProc, TBatch>,
>(st: TState, batch: TBatch, emit: (sessionId: SessionId, event: DriverEvent) => void): void {
  if (batch.delivered) return;
  batch.delivered = true;
  for (const id of batch.messageIds) st.written.add(id);
  if (batch.messageIds.length === 0) return;
  emit(st.id, {
    type: "message.delivered",
    messageIds: batch.messageIds,
    // An interrupted startup can emit a synthetic delivery before the handshake succeeds.
    ...(st.proc?.initSeen && batch.triggerReminders && { triggerReminders: batch.triggerReminders }),
    ...(batch.agenda !== undefined ? { agenda: batch.agenda } : {}),
    ...(batch.memoryReminder !== undefined ? { memoryReminder: batch.memoryReminder } : {}),
    ...(batch.midTurn ? { midTurn: true as const } : {}),
    at: Date.now(),
  });
}

export function markBatchProcessing<
  TProc extends BaseProc<any>,
  TBatch extends BaseBatch,
  TState extends BaseSessionState<TProc, TBatch>,
>(
  st: TState,
  batch: TBatch,
  at: number,
  emit: (sessionId: SessionId, event: DriverEvent) => void,
  midTurn = batch.midTurn,
): void {
  markBatchDelivered(st, batch, emit);
  if (batch.processing || batch.messageIds.length === 0) return;
  batch.processing = true;
  emit(st.id, {
    type: "message.processing",
    messageIds: batch.messageIds,
    ...(midTurn ? { midTurn: true as const } : {}),
    ...(batch.notes.preamble ? { preamble: true as const } : {}),
    at,
  });
}

export function forgetBatchWritten<
  TProc extends BaseProc<any>,
  TBatch extends BaseBatch,
  TState extends BaseSessionState<TProc, TBatch>,
>(st: TState, batches: Iterable<TBatch | null | undefined>): void {
  for (const batch of batches) {
    if (!batch) continue;
    for (const id of batch.messageIds) st.written.delete(id);
    batch.notes.persona?.restore();
    batch.notes.preamble?.restore();
  }
}

export function releaseUntakenBatches<
  TProc extends BaseProc<any>,
  TBatch extends BaseBatch,
  TState extends BaseSessionState<TProc, TBatch>,
>(
  st: TState,
  batches: TBatch[],
  cause: UntakenReleaseCause,
  at: number,
  emit: (sessionId: SessionId, event: DriverEvent) => void,
): void {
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
      forgetBatchWritten(st, [batch]);
    }
  }
  for (const event of untakenReleaseEvents(batches, cause, at)) emit(st.id, event);
}
