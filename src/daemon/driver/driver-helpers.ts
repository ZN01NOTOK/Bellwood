import { MACOS_NESTED_SANDBOX_MESSAGE, isNestedMacOsSandboxError } from "../../shared/errors.ts";
import { DriverError, type DeliveredMemoryReminderOwner, type WrittenAgendaFooter, type WrittenTriggerReminders } from "../../shared/driver.ts";
import { vendorFailureOf, type AgentVendor } from "../../shared/vendors.ts";
import type { DriverChild } from "../platform/owned-execution.ts";
import {
  RESEND_NOTE,
  type AgentSessionRow,
  type DriverEvent,
  type DriverSendInput,
  type LaunchCapabilityCheck,
  type LaunchFiles,
  type MessageId,
  type MessageSource,
  type SessionId,
} from "../../shared/index.ts";
import { BackgroundTasks } from "./background-tasks.ts";
import { type PersonaNoteTaken } from "./persona-note.ts";
import { mergeUserTexts } from "./protocol.ts";
import { type PreambleTaken } from "./session-preamble.ts";
import {
  closingExitReason,
  type ClosingReason,
  type SoftCloseReason,
} from "./proc-lifecycle.ts";
import { TurnUsage } from "./usage.ts";

export interface PendingEntry extends Pick<DriverSendInput, "admitNotice" | "firstNotice"> {
  messageIds: MessageId[];
  source: MessageSource;
  text: string;
  prefixes: string[];
  resend: boolean;
  rider?: true;
  afterStopEpoch?: number;
}

export interface SteerNotice {
  readonly tools: readonly string[];
}

export interface BatchNotes {
  recovery: boolean;
  crash: boolean;
  relaunch: string | null;
  killed: string | null;
  steer: SteerNotice | null;
  persona: PersonaNoteTaken | null;
  preamble: PreambleTaken | null;
}

export const NO_NOTES: BatchNotes = {
  recovery: false,
  crash: false,
  relaunch: null,
  killed: null,
  steer: null,
  persona: null,
  preamble: null,
};

export { closingExitReason, type ClosingReason, type SoftCloseReason };
export type RetireReason = "auth" | "account_blocked" | "quota" | "session_poisoned";

export type StartupOutcome<TConflict = string | null> =
  | { kind: "ok" }
  | {
      kind: "failed";
      exitCode: number | null;
      signal: string | null;
      stderr: string;
      conflict?: TConflict;
      timedOut: boolean;
      errorMessage?: string;
    }
  | { kind: "closed"; reason: ClosingReason };

interface LaunchSnapshot {
  fingerprint: string;
  memoryListing?: LaunchFiles["memoryListing"];
  cwd: string;
  addDirs: string[];
  model: string | null;
  effort: string | null;
}

export interface BaseBatch {
  messageIds: MessageId[];
  notes: BatchNotes;
  includeDeliverySuffix?: true;
  triggerReminders?: WrittenTriggerReminders;
  agenda?: { messageId: MessageId; footer: WrittenAgendaFooter };
  memoryReminder?: { messageId: MessageId; owners: readonly DeliveredMemoryReminderOwner[] };
  delivered: boolean;
  processing: boolean;
  midTurn?: boolean;
  source: MessageSource;
  riders?: PendingEntry[];
  entries?: PendingEntry[];
  stopped?: boolean;
  released?: "cancelled" | "requeued" | null;
}

export interface BaseProc<TOutcome = StartupOutcome> {
  outerSandbox?: import("../../shared/sandbox-approval.ts").WorkerOuterSandboxMode;
  child: DriverChild;
  resume: boolean;
  launched: LaunchSnapshot;
  capabilityCheck?: LaunchCapabilityCheck;
  personaLaunched: number | null;
  backgroundHoldMaxMs: number;
  readonly initSeen: boolean;
  stderr: string;
  readonly closing: ClosingReason | null;
  retireReason: RetireReason | null;
  authEpoch: number;
  credentialRevision: string | null;
  startTimedOut: boolean;
  /** Escalation when the CLI ignores a closed stdin: SIGINT first, then SIGKILL. */
  readonly killTimer: NodeJS.Timeout | null;
  ready: Promise<TOutcome>;
  resolveReady: (o: TOutcome) => void;
  exited: Promise<void>;
}

export interface BaseSessionState<TProc extends BaseProc<any>, TBatch extends BaseBatch> {
  executionId?: string;
  id: SessionId;
  proc: TProc | null;
  inFlight: TBatch[];
  selfTurn: boolean;
  background: BackgroundTasks;
  turnInterrupted: boolean;
  /** A user stop in progress still finishes as a stop even if shutdown arrives. */
  stopRequested: boolean;
  stopEpoch: number;
  steerInterruptPending: boolean;
  steerNotice: SteerNotice | null;
  pending: PendingEntry[];
  /** Removed when a turn errors or the process crashes so the message can be resent. */
  written: Set<MessageId>;
  personaSeen: number | null;
  personaLaunched: number | null;
  preambleTaken: boolean;
  recoveryNote: boolean;
  crashNote: boolean;
  relaunchNote: string | null;
  killedNote: string | null;
  ended: boolean;
  ending: Promise<void> | null;
  exclusiveHeld: boolean;
  settleWaiters: Array<() => void>;
  /** Persist resume versus fresh only after a successful start, in case the chosen launch args were wrong. */
  resumeHint: boolean | null;
  starting: Promise<void> | null;
  /** Active pump/deliverNext/runStartup/start calls, so handover sees in-progress startup or delivery before stdin is written. */
  deliveringCount: number;
  startTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  interruptTimer: NodeJS.Timeout | null;
  interruptWaiters: Array<() => void>;
  lastEventWrite: number;
  turnUsage: TurnUsage;
  usageLatest: import("../../shared/index.ts").TokenUsage | null;
  usagePushedAt: number;
  usageTimer: NodeJS.Timeout | null;
}

export function createBaseSessionState<TProc extends BaseProc<any>, TBatch extends BaseBatch>(
  id: SessionId,
): BaseSessionState<TProc, TBatch> {
  return {
    id,
    proc: null,
    inFlight: [],
    selfTurn: false,
    background: new BackgroundTasks(),
    turnInterrupted: false,
    stopRequested: false,
    stopEpoch: 0,
    steerInterruptPending: false,
    steerNotice: null,
    pending: [],
    written: new Set(),
    personaSeen: null,
    personaLaunched: null,
    preambleTaken: false,
    recoveryNote: false,
    crashNote: false,
    relaunchNote: null,
    killedNote: null,
    ended: false,
    ending: null,
    exclusiveHeld: false,
    settleWaiters: [],
    resumeHint: null,
    starting: null,
    deliveringCount: 0,
    startTimer: null,
    idleTimer: null,
    interruptTimer: null,
    interruptWaiters: [],
    lastEventWrite: 0,
    turnUsage: new TurnUsage(),
    usageLatest: null,
    usagePushedAt: 0,
    usageTimer: null,
  };
}

export interface PendingBatchParts extends Pick<BaseBatch, "messageIds" | "source" | "riders" | "entries"> {
  body: { prefixes: string[]; text: string };
  command: boolean;
}

export interface DriverHealthSnapshot {
  healthy: boolean;
  lastError: Extract<DriverEvent, { type: "driver.error" }> | null;
}

export function entryParts(entry: PendingEntry): { prefixes: string[]; text: string } {
  return { prefixes: entry.resend && !entry.rider ? [RESEND_NOTE, ...entry.prefixes] : entry.prefixes, text: entry.text };
}

export function flatEntryText(entry: PendingEntry): string {
  const text = [...entry.prefixes, entry.text].join("\n");
  return entry.resend && !entry.rider ? `${RESEND_NOTE}\n\n${text}` : text;
}

/**
 * Queued user messages merge into one batch, but never across a command so ordering is preserved.
 * Riders never form a batch alone: with only riders pending this returns null. Otherwise every pending rider joins the
 * taken batch that is not a command, its message ids first and its text as a prefix ahead of the batch's own prefixes,
 * and leaves `remaining`. A command batch leaves riders queued for the batch after it.
 */
export function takePendingBatch(
  pending: PendingEntry[],
  isCommand: (text: string) => boolean,
): { remaining: PendingEntry[]; taken: PendingBatchParts } | null {
  let body: { prefixes: string[]; text: string };
  let main: PendingEntry[];
  let command = false;
  let remaining: PendingEntry[];
  const users = pending.filter((e) => e.source === "user" && !e.rider);
  if (users.length > 0) {
    const firstCommand = users.findIndex((e) => isCommand(e.text));
    command = firstCommand === 0;
    main = command ? users.slice(0, 1) : firstCommand === -1 ? users : users.slice(0, firstCommand);
    remaining = pending.filter((e) => !main.includes(e));
    body = main.length === 1 ? entryParts(main[0]!) : mergeUserTexts(main.map(flatEntryText));
  } else {
    const entry = pending.find((e) => !e.rider);
    if (entry === undefined) return null;
    main = [entry];
    remaining = pending.filter((e) => e !== entry);
    body = entryParts(entry);
  }
  const riders = command ? [] : remaining.filter((e) => e.rider);
  if (riders.length > 0) {
    remaining = remaining.filter((e) => !e.rider);
    body = { ...body, prefixes: [...riders.map(flatEntryText), ...body.prefixes] };
  }
  const entries = [...riders, ...main];
  return {
    remaining,
    taken: {
      body,
      messageIds: entries.flatMap((e) => e.messageIds),
      command,
      source: users.length > 0 ? "user" : "system",
      ...(riders.length > 0 ? { riders, entries } : main[0]?.admitNotice ? { entries } : {}),
    },
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function within(promise: Promise<unknown>, ms: number): Promise<"done" | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  try {
    return await Promise.race([promise.then(() => "done" as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function launchChanged(launched: LaunchSnapshot, row: AgentSessionRow, fingerprint: string): boolean {
  return (
    launched.fingerprint !== fingerprint ||
    launched.cwd !== row.cwd ||
    launched.model !== row.model ||
    launched.effort !== row.effort ||
    launched.addDirs.length !== row.addDirs.length ||
    launched.addDirs.some((d, i) => d !== row.addDirs[i])
  );
}

interface StartupExitDetailInput {
  vendorLabel: string;
  phase: string;
  exitCode: number | null;
  signal: string | null;
  stderr: string;
  errorMessage?: string;
}

export function formatStartupExitDetail(input: StartupExitDetailInput): string {
  const stderr = input.stderr.trim();
  const errMsg = input.errorMessage?.trim() ?? "";
  if (isNestedMacOsSandboxError(stderr, input.exitCode) || isNestedMacOsSandboxError(errMsg, input.exitCode)) {
    return MACOS_NESTED_SANDBOX_MESSAGE;
  }
  const detail = errMsg || stderr;
  const how = input.signal ? `signal ${input.signal}` : `exit code ${input.exitCode}`;
  return `${input.vendorLabel} exited before ${input.phase} (${how})${detail ? `: ${detail}` : ""}`;
}

const SESSION_POISONED_PATTERN =
  /invalid_thinking_signature|invalid\s+[`"']?signature[`"']?\s+in\s+(?:a\s+)?[`"']?thinking[`"']?\s+block|corrupt(?:ed)?\s+thought\s+signature|invalid\s+thought\s+signature|failed\s+to\s+rebuild\s+agent|unknown\s+model\s+key\s+MODEL_PLACEHOLDER_/i;

export function isSessionPoisonedMessage(message: string): boolean {
  return SESSION_POISONED_PATTERN.test(message);
}

export function classifyTurnErrorMessage(
  vendor: AgentVendor,
  message: string,
  fallbackSubtype: string,
): { subtype: string; message: string } {
  if (isSessionPoisonedMessage(message)) return { subtype: "session_poisoned", message };
  const kind = vendorFailureOf(message, vendor)?.kind;
  if (kind === "account_blocked") return { subtype: "account_blocked", message };
  if (kind === "auth") return { subtype: "auth_required", message };
  if (kind === "quota") return { subtype: "quota_exceeded", message };
  return { subtype: fallbackSubtype, message };
}

export function classifyStartupDriverError(vendor: AgentVendor, detail: string): DriverError {
  if (isNestedMacOsSandboxError(detail)) return new DriverError("spawn_failed", detail, vendor);
  const kind = vendorFailureOf(detail, vendor)?.kind;
  const code =
    kind === "auth" || kind === "account_blocked"
      ? "auth_failed"
      : kind === "quota"
        ? "quota_exceeded"
        : "spawn_failed";
  return new DriverError(code, detail, vendor);
}

export function shouldRetireProcessAfterTurn(
  vendor: AgentVendor,
  error: { subtype: string; message: string } | undefined,
): RetireReason | null {
  if (error === undefined) return null;
  if (error.subtype === "session_poisoned" || isSessionPoisonedMessage(error.message)) return "session_poisoned";
  if (error.subtype === "account_blocked") return "account_blocked";
  if (error.subtype === "auth_required") return "auth";
  if (error.subtype === "quota_exceeded") return "quota";
  const kind = vendorFailureOf(error.message, vendor)?.kind;
  return kind === "auth" || kind === "account_blocked" || kind === "quota" ? kind : null;
}

export function canSteerPastPending(pending: PendingEntry[], entry: PendingEntry): boolean {
  return !pending.length || (entry.source === "user" && pending.every(e => e.source === "system" && !e.rider));
}
