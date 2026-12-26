import { triggerErrorForUi, type TriggerRecord } from "../shared/index.ts";
import type { TriggerEvent } from "../shared/trigger-event.ts";
import { formatTime, WORKER_REPORT_LABELS } from "./format.ts";

const EVENTS = {
  "worker-brief": ["Worker brief", "With the first brief"],
  report: ["Worker report", "With the report"],
  "review-result": ["Review result", "With the result"],
  "turn-failed": ["Turn failure", "With the failure notice"],
  "before-worker-start": ["Before dispatch", "Ask PM before dispatch"],
} satisfies Record<TriggerEvent["kind"], [string, string]>;

export function eventName(event: TriggerEvent): string {
  return EVENTS[event.kind]?.[0] ?? "Internal event";
}

export function hasTriggerCheck(event: TriggerRecord["event"]): boolean {
  return !!(event?.hasCheck || event?.check);
}

export function eventRows({ event, maxPerHour, expiresAt }: TriggerRecord) {
  const rows: { label: string; value: string }[] = [];
  if (!event) return rows;
  const role = event.role || (event.roleId && `#${event.roleId}`);
  if (role) rows.push({ label: "Role", value: role });
  if (event.status) rows.push({ label: "Report status", value: WORKER_REPORT_LABELS[event.status] });
  if (event.groupId) rows.push({ label: "Group", value: `#${event.groupId}` });
  if (event.nth) rows.push({ label: "Match", value: `Report ${event.nth} per Worker` });
  if (event.serial) rows.push({ label: "Match", value: `${event.serial}+ sequential Workers` });
  const check = hasTriggerCheck(event);
  if (check) rows.push({ label: "Condition", value: "Script check" });
  const delivery = event.wake || check ? "Separate PM message" : EVENTS[event.kind]?.[1] ?? "Unknown";
  rows.push({ label: "Delivery", value: delivery }, { label: "Hourly limit", value: String(maxPerHour) });
  if (expiresAt !== null) rows.push({ label: "Expires", value: formatTime(expiresAt) });
  return rows;
}

export function eventDetails(trigger: TriggerRecord): string {
  const rows = eventRows(trigger);
  if (trigger.lastFireAt !== null) rows.push({ label: "Last run", value: formatTime(trigger.lastFireAt) });
  rows.push({ label: "Last result", value: trigger.lastStatus ?? "No runs yet" });
  return [...rows.map(({ label, value }) => `${label}: ${value}`), triggerErrorForUi(trigger)].filter(Boolean).join("\n");
}
