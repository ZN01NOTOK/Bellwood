import type { DriverEvent, MessageId, MessageSource, SessionExitReason } from "../../shared/index.ts";
import type { BaseBatch, ClosingReason } from "./driver-helpers.ts";

export type UntakenReleaseCause = "user_stop" | "shutdown" | "turn_end";

export function untakenReleaseCause(closing: ClosingReason | SessionExitReason | null, interrupted: boolean): UntakenReleaseCause {
  if (closing === "shutdown") return "shutdown";
  return closing === "interrupt" || interrupted ? "user_stop" : "turn_end";
}

export function untakenReleaseEvents(
  items: ReadonlyArray<Pick<BaseBatch, "messageIds" | "source" | "riders">>,
  cause: UntakenReleaseCause,
  at: number,
): DriverEvent[] {
  const cancelled: MessageId[] = [];
  const requeued: MessageId[] = [];
  for (const item of items) {
    const cancelUser = cause === "user_stop" && item.source === "user";
    const riders = item.riders?.flatMap((entry) => entry.messageIds) ?? [];
    for (const id of item.messageIds) (cancelUser && !riders.includes(id) ? cancelled : requeued).push(id);
  }
  return [
    ...(cancelled.length > 0 ? [{ type: "message.cancelled" as const, messageIds: cancelled, reason: "stop" as const, at }] : []),
    ...(requeued.length > 0 ? [{ type: "message.requeued" as const, messageIds: requeued, at }] : []),
  ];
}

export function dropUserEntries<E extends { messageIds: MessageId[]; source: MessageSource; afterStopEpoch?: number }>(
  pending: E[],
  keepAfterStopEpoch?: number,
): { kept: E[]; dropped: MessageId[] } {
  const drop = (e: E) => e.source === "user" && (keepAfterStopEpoch === undefined || e.afterStopEpoch !== keepAfterStopEpoch);
  return { kept: pending.filter((e) => !drop(e)), dropped: pending.filter(drop).flatMap((e) => e.messageIds) };
}
