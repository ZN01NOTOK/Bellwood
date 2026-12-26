import type { MessageId, PmId, WorkerId } from "./domain.ts";
import type { TriggerId } from "./trigger.ts";

export interface TriggerSource {
  pmId: PmId;
  workerId: WorkerId;
  messageId: MessageId;
  kind: "report" | "turn-failed" | "review-result";
}

export interface TriggerVersion {
  triggerId: TriggerId;
  revision: number;
}

export interface BoundReminder extends TriggerVersion {
  text: string;
}

export interface TriggerBinding {
  source: TriggerSource | (Omit<TriggerSource, "kind"> & { kind: "worker-brief" });
  reminders: BoundReminder[];
}

export interface InternalFire {
  source: TriggerSource;
  revision: number;
}

export function internalFireKey(triggerId: TriggerId, { source, revision }: InternalFire): string {
  return `internal:${source.pmId}:${triggerId}:${revision}:${source.kind}:${source.messageId}`;
}
