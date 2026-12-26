import type { TriggerEvent, TriggerEventRun } from "./trigger-event.ts";
import { normalizeName, type MessageId, type PmId, type TaskGraphId, type WorkerId } from "./domain.ts";
import { checkHubLimit, formatHubLimitViolations, HUB_LIMITS } from "./hub-limits.ts";
import {
  TRIGGER_AFTER_MAX_MS, TRIGGER_EVERY_MAX_MINUTES, TRIGGER_EVERY_MIN_MINUTES,
} from "./limits.ts";
import { formatDurationShort, nextDailyRun, parseDailyTime, parseDurationMs, reanchorDailyRun } from "./schedule.ts";

export type TriggerId = number;

/** Only an `active` trigger can be enabled; a paused one is `active` with `enabled` off. */
export type TriggerStatus = "active" | "completed" | "expired" | "failed" | "closed";
export type TriggerLastStatus = "sent" | "skipped" | "failed";

export interface TriggerRecord {
  event?: TriggerEvent & { hasCheck?: true };
  revision?: number;
  id: TriggerId;
  pmId: PmId;
  name: string;
  command: string;
  body: string;
  enabled: boolean;
  status: TriggerStatus;
  once: boolean;
  maxPerHour: number;
  expiresAt: number | null;
  nextFireAt: number | null;
  lastFireAt: number | null;
  lastStatus: TriggerLastStatus | "unknown" | "suppressed" | null;
  lastError: string | null;
  lastMessageId: MessageId | null;
  graphId: TaskGraphId | null;
  workerId: WorkerId | null;
  createdAt: number;
  updatedAt: number;
}

const EVENT_DIAGNOSTICS = new Map([
  ["input", "Invalid check input"],
  ["launch", "Couldn’t start the check"],
  ["exit", "Check exited with an error"],
  ["empty", "Check returned no output"],
  ["invalid", "Invalid check output"],
  ["overflow", "Check output too large"],
  ["io", "Check input or output failed"],
  ["timeout", "Check timed out"],
  ["validation", "Check validation failed"],
  ["角色已删除，请重新指定 --event 和 --role 后恢复", "Role deleted. Update the role before resuming."],
]);

export function triggerErrorForUi({ event, lastError }: TriggerRecord): string | null {
  if (!event || !lastError) return lastError;
  for (const [code, text] of EVENT_DIAGNOSTICS) {
    if (lastError === code || lastError === text) return text;
  }
  return "Event trigger error";
}

// Project only at the browser boundary. The ledger and PM must retain the executable rule.
export function triggerForUi(trigger: TriggerRecord): TriggerRecord {
  if (!trigger.event) return trigger;
  const { check, ...event } = trigger.event;
  if (check) event.hasCheck = true;
  return { ...trigger, event, lastError: triggerErrorForUi(trigger) };
}

export type TriggerRunState = "waiting" | "read" | "failed" | "cleaned";

export interface TriggerRunSummary {
  eventRun?: TriggerEventRun;
  /** Null when the run's message was removed by retention. */
  messageId: MessageId | null;
  firedAt: number;
  state: TriggerRunState;
  /** Start of the PM's last reply in the turn that read the run; null when not yet read or not known. */
  replyPreview: string | null;
}

export type TriggerClock = { kind: "daily"; time: string } | { kind: "every" | "after"; ms: number };

const MINUTE_MS = 60_000;

/** Postcondition: null for an ordinary command; throws a Chinese usage error for a malformed `hub clock`. */
export function parseTriggerClock(command: string): TriggerClock | null {
  const raw = command.trim();
  if (!/^hub\s+clock(?:\s|$)/u.test(raw)) return null;
  const [, , flag, value, extra] = raw.split(/\s+/u);
  if (value !== undefined && extra === undefined) {
    if (flag === "--daily" && parseDailyTime(value) !== null) return { kind: "daily", time: value };
    const ms = parseDurationMs(value);
    if (ms !== null && flag === "--after" && ms >= 1_000 && ms <= TRIGGER_AFTER_MAX_MS) return { kind: "after", ms };
    if (ms !== null && flag === "--every" && ms >= TRIGGER_EVERY_MIN_MINUTES * MINUTE_MS && ms <= TRIGGER_EVERY_MAX_MINUTES * MINUTE_MS) {
      return { kind: "every", ms };
    }
  }
  const range = `${TRIGGER_EVERY_MIN_MINUTES}m 到 ${TRIGGER_EVERY_MAX_MINUTES / 60}h`;
  throw new Error(`hub clock 需要 --daily HH:MM、--every ${range} 或 --after 1s 到 ${TRIGGER_AFTER_MAX_MS / 3_600_000}h，三选一`);
}

/** Display code must not throw on a row it cannot explain, so a malformed clock reads as an ordinary command. */
export function triggerClockOf(command: string): TriggerClock | null {
  try {
    return parseTriggerClock(command);
  } catch {
    return null;
  }
}

export function nextTriggerTime(clock: TriggerClock, now: number, pending?: { nextFireAt: number; lastFireAt: number | null }): number {
  if (pending !== undefined) {
    return clock.kind === "daily" ? reanchorDailyRun(pending.nextFireAt, clock.time, pending.lastFireAt, now) : pending.nextFireAt;
  }
  return clock.kind === "daily" ? nextDailyRun(now, clock.time) : now + clock.ms;
}

export function triggerClockCommand(timing: { daily: string } | { everyMinutes: number }): string {
  return "daily" in timing ? `hub clock --daily ${timing.daily}` : `hub clock --every ${timing.everyMinutes}m`;
}

export function triggerSourceLabel(command: string): string {
  const clock = triggerClockOf(command);
  if (clock === null) return `命令 \`${command}\``;
  if (clock.kind === "daily") return `每天 ${clock.time}`;
  return clock.kind === "every" ? `每隔 ${formatDurationShort(clock.ms)}` : `${formatDurationShort(clock.ms)} 后一次`;
}

type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

const NAME_CONTROL_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const BAD_NAME = "触发器的名字不能是空的，也不能带换行等控制字符";

export function validateTriggerName(raw: unknown): Checked<string> {
  if (typeof raw !== "string" || NAME_CONTROL_CHARS.test(raw)) return { ok: false, error: BAD_NAME };
  const trimmed = raw.trim();
  const limit = checkHubLimit("trigger.name", trimmed);
  if (limit !== null) return { ok: false, error: formatHubLimitViolations([limit]) };
  const name = normalizeName(trimmed, HUB_LIMITS["trigger.name"].max);
  if (name === null) return { ok: false, error: BAD_NAME };
  if (name.includes("【") || name.includes("】")) return { ok: false, error: "触发器的名字里不能有“【”“】”" };
  return { ok: true, value: name };
}

export function validateTriggerBody(raw: unknown): Checked<string> {
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, error: "任务说明不能是空的" };
  const limit = checkHubLimit("trigger.body", raw);
  if (limit !== null) return { ok: false, error: formatHubLimitViolations([limit]) };
  return { ok: true, value: raw };
}

export function validateTriggerCommand(raw: unknown): Checked<{ command: string; clock: TriggerClock | null }> {
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, error: "--on 的命令不能是空的" };
  const command = raw.trim();
  const limit = checkHubLimit("trigger.command", command);
  if (limit !== null) return { ok: false, error: formatHubLimitViolations([limit]) };
  try {
    return { ok: true, value: { command, clock: parseTriggerClock(command) } };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
