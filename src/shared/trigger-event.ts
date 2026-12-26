import { checkHubLimit, formatHubLimitViolations } from "./hub-limits.ts";
import { z } from "zod";
import { TRIGGER_EVENT_COUNT_MAX, TRIGGER_EVENT_COUNT_MIN } from "./limits.ts";
import { checkWorkerRoleName, normalizeWorkerRoleName } from "./worker-role-name.ts";
import type { MessageId, PmId, WorkerId } from "./domain.ts";
import type { WorkerRoleId } from "./memory.ts";
import type { TriggerId, TriggerRecord } from "./trigger.ts";
import { WORKER_REPORT_STATUSES, type WorkerReportStatus } from "./worker.ts";

export const TRIGGER_EVENT_KINDS = ["worker-brief", "report", "review-result", "turn-failed", "before-worker-start"] as const;
export type TriggerEventKind = (typeof TRIGGER_EVENT_KINDS)[number];

export interface TriggerEvent {
  kind: TriggerEventKind;
  roleId?: WorkerRoleId;
  role?: string;
  groupId?: number;
  status?: WorkerReportStatus;
  nth?: number;
  serial?: number;
  wake?: boolean;
  check?: string;
}

export type TriggerEventInput = Omit<TriggerEvent, "roleId">;
export type TriggerEventRule = TriggerRecord & { event: TriggerEvent; revision: number };
export type TriggerEventResult = "match" | "no_match" | "unknown";
export type TriggerCheckResult =
  | { result: "match"; evidence?: string }
  | { result: "no_match" }
  | { result: "unknown"; reason?: string };

export interface TriggerEventSource {
  kind: TriggerEventKind;
  sourceId: string;
  sourceMessageId?: MessageId;
  workerId?: WorkerId;
  groupId?: number;
}

export interface TriggerEventKey extends TriggerEventSource {
  pmId: PmId;
  triggerId: TriggerId;
  revision: number;
}

export type TriggerEventDelivery = "attached" | "wake" | "before-worker-start";
export type TriggerEventRunStatus =
  | "checking" | "prepared" | "sent" | "no_match" | "unknown" | "suppressed" | "cancelled" | "failed";

export interface TriggerEventRun extends TriggerEventKey {
  id: number;
  delivery: TriggerEventDelivery;
  status: TriggerEventRunStatus;
  firedAt: number;
  updatedAt: number;
  messageId?: MessageId;
  reason?: string;
  durationMs?: number;
}

export interface TriggerEventReminder extends TriggerEventKey {
  runId: number;
  name: string;
  body: string;
}

export interface TriggerEventTestArgs {
  triggerId?: TriggerId;
  event?: TriggerEventInput;
  groupId?: number;
}

export interface TriggerEventTestResult {
  scanned: number;
  matched: number;
  unknown: number;
  complete: boolean;
  from: number | null;
  through: number | null;
  peakPerHour: number;
  examples: (TriggerEventSource & { result: TriggerEventResult; reason?: string })[];
}

const count = z.number().int().min(TRIGGER_EVENT_COUNT_MIN).max(TRIGGER_EVENT_COUNT_MAX).optional();
const eventSchema = z.object({
  kind: z.enum(TRIGGER_EVENT_KINDS),
  role: z.string().transform(normalizeWorkerRoleName).optional(),
  groupId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  status: z.enum(WORKER_REPORT_STATUSES).optional(),
  nth: count,
  serial: count,
  wake: z.boolean().optional(),
  check: z.string().trim().optional(),
}).strict();

export function checkTriggerScript(command: string): string | null {
  if (typeof command !== "string" || !command.trim() || command.includes("\0")) return "--check 不能是空命令或含空字符";
  const limit = checkHubLimit("trigger.check", command);
  return limit ? formatHubLimitViolations([limit]) : null;
}

export function validateTriggerEvent(input: unknown): { ok: true; value: TriggerEventInput } | { ok: false; error: string } {
  const parsed = eventSchema.safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    const range = field === "nth" || field === "serial" ? `，次数要是 ${TRIGGER_EVENT_COUNT_MIN} 到 ${TRIGGER_EVENT_COUNT_MAX} 的整数` : "";
    return { ok: false, error: `事件条件 ${String(field ?? "event")} 不合法${range}` };
  }
  const event = parsed.data;
  const { kind, role, status, nth, serial, check, wake } = event;
  if (role !== undefined) {
    const error = checkWorkerRoleName(role);
    if (error) return { ok: false, error };
  }
  if (nth && serial) return { ok: false, error: "--nth 和 --serial 不能同时用" };
  if (nth && kind !== "report") return { ok: false, error: "--nth 只适用于 report" };
  if (serial && kind !== "report" && kind !== "before-worker-start") return { ok: false, error: "这个事件不能用 --serial" };
  if (status && kind !== "report" && kind !== "review-result" && !(kind === "before-worker-start" && serial)) {
    return { ok: false, error: "--status 需要可核实的交回状态" };
  }
  if ((kind === "worker-brief" || kind === "before-worker-start") && (check !== undefined || wake)) {
    return { ok: false, error: "起步和派工前提醒不能用 --check 或 --wake" };
  }
  if (check !== undefined) {
    const error = checkTriggerScript(check);
    if (error) return { ok: false, error };
  }
  return { ok: true, value: event };
}
