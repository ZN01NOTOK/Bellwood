import type { TriggerEventReminder } from "./trigger-event.ts";

export type InternalFire = Omit<TriggerEventReminder, "name" | "body"> & { bundle?: TriggerEventReminder[] };

export function internalFireKey({ pmId, triggerId, revision, kind, sourceId, bundle }: InternalFire): string {
  return `internal:${pmId}:${triggerId}:${revision}:${kind}:${sourceId}` + (bundle ? ":" + bundle.map(item => item.runId).join(",") : "");
}
