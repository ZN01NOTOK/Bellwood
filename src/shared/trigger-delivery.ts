import type { TriggerEventReminder } from "./trigger-event.ts";

export type InternalFire = Omit<TriggerEventReminder, "name" | "body">;

export function internalFireKey({ pmId, triggerId, revision, kind, sourceId }: InternalFire): string {
  return `internal:${pmId}:${triggerId}:${revision}:${kind}:${sourceId}`;
}
