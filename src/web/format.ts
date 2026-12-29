import {
  MAX_NAME_CHARS,
  plainReportOf,
  PLAIN_REPORT_LABELS_EN,
  PM_ARCHIVE_RETENTION_MS,
  PRODUCT_NAME,
  truncateChars,
  WORKER_LINE_SUMMARY_CHARS,
  type PersonaChange,
  type TokenUsage,
  type WorkerEvent,
  type WorkerLineStatus,
} from "../shared/index.ts";
import type { ModelCatalog } from "../shared/vendors.ts";
import { API_ERRORS, GENERIC_ERROR_TEXT, LOCAL_ERRORS, type ErrorCode } from "../shared/errors.ts";
import { ApiError } from "./client.ts";
import { formatCount } from "../shared/count-format.ts";
import { formatDurationShort } from "../shared/schedule.ts";
import type { TriggerClock } from "../shared/trigger.ts";

export { formatCount };

const pad = (n: number) => String(n).padStart(2, "0");

export function formatTime(ms: number, now: Date = new Date()): string {
  const d = new Date(ms);
  if (d.toDateString() === now.toDateString()) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}/${d.getDate()}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatResetTime(resetsAtSeconds: number): string {
  return formatTime(resetsAtSeconds * 1000);
}

export function formatQuotaReset(resetsAtSeconds: number, now: Date = new Date()): string {
  const d = new Date(resetsAtSeconds * 1000);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? time : `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

const SHORT_DATE = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const LONG_DATE = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "long", day: "numeric" });
const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** The time on the same day, and the day alone on any other. */
export function formatDateShort(ms: number, now: Date = new Date()): string {
  const d = new Date(ms);
  return d.toDateString() === now.toDateString() ? clock(d) : SHORT_DATE.format(d);
}

export function formatDateTimeLong(ms: number): string {
  const d = new Date(ms);
  return `${LONG_DATE.format(d)} at ${clock(d)}`;
}

export function formatTokens(count: number): string {
  return `${formatCount(count)} ${count === 1 ? "token" : "tokens"}`;
}

export const DEFAULT_CHOICE = "Default";

export function defaultModelText(catalog: ModelCatalog): string {
  return catalog.defaultModel === null ? DEFAULT_CHOICE : `${catalog.defaultModel} (default)`;
}

export const NEEDS_YOU = "Needs You";
export const YOUR_TURN = "Your turn";

export const NO_DATA = "—";

const WORKER_TITLE_PREFIX = /^(?:界面|修复|功能|素材|排查|设计|重构|测试|清理|优化|文档)\s*[:：]\s*/;

export function cleanWorkerTitle(title: string): string {
  const cleaned = title.replace(WORKER_TITLE_PREFIX, "");
  return cleaned === "" ? title : cleaned;
}

export function formatContext(usage: TokenUsage): string {
  return usage.context > 0 ? `${formatCount(usage.context)} context` : NO_DATA;
}

const utf8Encoder = new TextEncoder();

export function byteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

export function newClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function nameError(raw: string, maxChars: number = MAX_NAME_CHARS): string | null {
  const name = raw.trim();
  if ([...name].length > maxChars) return `Name can be at most ${maxChars} characters`;
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) return "Name can't contain line breaks";
  return null;
}

export function formatTriggerClock(clock: TriggerClock): string {
  if (clock.kind === "daily") return `Daily ${clock.time}`;
  return `${clock.kind === "every" ? "Every" : "After"} ${formatDurationShort(clock.ms)}`;
}

export function shortPath(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

const WORKER_EVENT_LABELS: Readonly<Record<Exclude<WorkerEvent, "report">, string>> = {
  started: "Started",
  ended: "Ended",
  user_message: "You said",
  turn_failed: "Turn failed",
  worktree_failed: "Couldn't create worktree",
  side_chat_returned: "Sent to PM",
};
export const WORKER_REPORT_LABELS: Readonly<Record<WorkerLineStatus, string>> = {
  done: "Done",
  problem: "Problem",
  gave_up: "Gave up",
  unformatted: "Reported",
};

export function workerLineParts(line: { title: string; event: WorkerEvent; status: WorkerLineStatus | null; summary: string | null; readonly: boolean }): {
  title: string;
  state: string;
  detail: string;
} {
  const plain = plainReportOf(line);
  const state = line.event !== "report" ? WORKER_EVENT_LABELS[line.event] :
    plain ? PLAIN_REPORT_LABELS_EN[plain] : WORKER_REPORT_LABELS[line.status ?? "unformatted"];
  const detail = line.summary === null ? "" : truncateChars(line.summary.replace(/\s+/g, " ").trim(), WORKER_LINE_SUMMARY_CHARS);
  return { title: line.title, state: line.event === "started" && line.readonly ? `${state} read-only` : state, detail };
}

export interface ErrorInfo {
  text: string;
  hint?: string;
  raw: string;
}

export function errorText(err: unknown): ErrorInfo {
  if (err instanceof ApiError) return { text: err.message, ...(err.hint === undefined ? {} : { hint: err.hint }), raw: err.raw };
  return { text: GENERIC_ERROR_TEXT, raw: err instanceof Error ? err.message : "" };
}

const WEB_ERROR_TEXT: Readonly<Record<ErrorCode, string>> = {
  invalid: "Invalid request",
  not_found: "Item not found. Refresh the page and try again",
  forbidden: "You don't have permission for this action",
  conflict: "State changed. Refresh the page and try again",
  unauthorized: "Session expired. Sign in again",
  forbidden_host: `This address can't open ${PRODUCT_NAME}. Open it from the local ${PRODUCT_NAME} address`,
  forbidden_origin: `Blocked cross-origin request. Perform this action inside ${PRODUCT_NAME}`,
  forbidden_identity: "This device belongs to another account",
  forbidden_peer: "Another computer can't call this endpoint",
  peer_unauthorized: "This computer isn't paired or was removed. Pair it again in Computers",
  device_not_found: "Computer not found. Refresh the list in Computers",
  device_offline: "Can't reach this computer. Check that it's powered on and online",
  too_large: "Content is too large to send",
  busy: "Too busy right now. Try again shortly",
  unavailable: "This computer doesn't support this action",
  git_failed: "Git command failed. Try again",
  internal: "Unexpected daemon error. Try again or check the daemon log",
  shutting_down: "Daemon is shutting down. Try again after it restarts",
  network: "Can't reach the daemon. Check that it's running",
  timeout: "Request timed out. Check your connection and try again",
  access_revoked: "Access changed before the reply arrived. Open it again to check whether this went through",
  port_in_use: "Port is already in use",
  bad_port: "Invalid port number",
  ledger_locked: "Database is locked by another process",
  socket_path_too_long: "Socket path is too long",
  sandbox_unavailable: "OS sandbox is unavailable on this computer",
};

const TRANSPORT_OR_DEVICE_CODES = new Set<ErrorCode>([
  "network",
  "timeout",
  "access_revoked",
  "device_not_found",
  "device_offline",
  "unauthorized",
  "peer_unauthorized",
  "forbidden_origin",
  "forbidden_host",
]);
const LEGACY_TEXT_TO_CODE = new Map<string, ErrorCode>([
  ...Object.entries(API_ERRORS).map(([code, entry]) => [entry.text, code as ErrorCode] as const),
  ...Object.entries(LOCAL_ERRORS).map(([code, entry]) => [entry.text, code as ErrorCode] as const),
]);
const CODE_ONLY_ERROR_RE = /^[a-z_]+$/;
const HTML_OR_JSON_ERROR_RE = /^(?:<!doctype\b|<html\b|[[{])/i;

export function webErrorText(err: unknown): ErrorInfo {
  if (err instanceof ApiError) {
    const raw = err.raw.trim();
    const codeFromLegacyText = LEGACY_TEXT_TO_CODE.get(raw) ?? null;
    const effectiveCode = err.code ?? codeFromLegacyText;
    const isReadableDetail =
      raw !== "" &&
      !CODE_ONLY_ERROR_RE.test(raw) &&
      !HTML_OR_JSON_ERROR_RE.test(raw) &&
      codeFromLegacyText === null;
    if (isReadableDetail && (effectiveCode === null || !TRANSPORT_OR_DEVICE_CODES.has(effectiveCode))) {
      return { text: raw, raw: err.raw };
    }
    if (effectiveCode !== null) {
      return { text: WEB_ERROR_TEXT[effectiveCode], raw: err.raw };
    }
    return {
      text: err.status > 0 ? `Request failed (${err.status})` : "Something went wrong",
      raw: err.raw,
    };
  }
  const raw = err instanceof Error ? err.message : "";
  return { text: raw.trim() !== "" ? raw.trim() : "Something went wrong", raw };
}

const LEGACY_MIDDLE_DOT = String.fromCharCode(0xb7);

export function splitAccountSummaryParts(summary: string): readonly string[] {
  if (!summary.includes(LEGACY_MIDDLE_DOT)) return [summary];
  const parts = summary
    .split(LEGACY_MIDDLE_DOT)
    .map((part) => part.trim())
    .filter((part) => part !== "");
  return parts.length > 0 ? parts : [summary.replaceAll(LEGACY_MIDDLE_DOT, " ").trim()];
}

export class ErrorNotice extends Error {
  readonly info: ErrorInfo;
  constructor(info: ErrorInfo) {
    super(info.hint === undefined ? info.text : `${info.text}，${info.hint}`);
    this.name = "ErrorNotice";
    this.info = info;
  }
}

export type ErrorLike = string | ErrorInfo;

export function errorLine(error: ErrorLike): string {
  if (typeof error === "string") return error;
  return error.hint === undefined ? error.text : `${error.text.replace(/[。.]$/, "")}，${error.hint}`;
}

export function errorTitle(error: ErrorLike): string | undefined {
  if (typeof error === "string" || error.raw === "" || error.raw === errorLine(error)) return undefined;
  return error.raw;
}

export const ACTOR_LABELS: Readonly<Record<PersonaChange["actor"], string>> = {
  user: "You",
  pm: "Project manager",
  file: "File edit",
  fallback: "Fallback",
};

export const JUST_NOW = "just now";
export function formatAgo(ms: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - ms) / 60_000);
  if (minutes < 1) return JUST_NOW;
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function formatArchiveRemaining(archivedAt: number, now: number): string {
  const remainingMs = Math.max(0, archivedAt + PM_ARCHIVE_RETENTION_MS - now);
  const days = Math.max(1, Math.ceil(remainingMs / (24 * 60 * 60 * 1000)));
  return `Deletes in ${days}d`;
}

export function archiveDaysLeft(archivedAt: number, now: number): string | undefined {
  // A screen keeps its time for up to a minute, so it can be earlier than an archive that just happened.
  const days = Math.ceil((archivedAt + PM_ARCHIVE_RETENTION_MS - Math.max(now, archivedAt)) / (24 * 60 * 60 * 1000));
  return days > 0 ? `${days} ${days === 1 ? "day" : "days"} left` : undefined;
}
