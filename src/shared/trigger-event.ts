import type { MessageId, PmId, WorkerId } from "./domain.ts";
import type { WorkerRoleId } from "./memory.ts";
import type { TriggerId, TriggerRecord } from "./trigger.ts";
import type { WorkerReportStatus } from "./worker.ts";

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
