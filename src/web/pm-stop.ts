import { useShallow } from "zustand/react/shallow";
import { describeFailure, type Failure } from "../shared/errors.ts";
import { isQuotaExhausted, systemEventOf, type ConversationId, type Message, type MessageId, type SessionId } from "../shared/index.ts";
import type { TurnId, TurnSummary } from "../shared/turn.ts";
import { sessionOf } from "../shared/reminders.ts";
import { messageVendorOf } from "./health-selectors.ts";
import { useDeviceRead, useLiveRead } from "./read-view.ts";
import { continuableTurn, inputSpent, switchableFailure } from "./retry-rules.ts";
import { pendingOf } from "./selectors.ts";
import type { ConversationView, HubState } from "./state.ts";

export interface PmStop {
  readonly kind: Failure["kind"];
  /** When the used-up quota comes back, in epoch ms. Only for that kind, and only if the provider said so. */
  readonly resumeAt: number | null;
  readonly text: string;
  /** Continue may be offered for `turnId`: it already answered in part, and nothing took its place. */
  readonly canResume: boolean;
  readonly turnId: TurnId | null;
  /** The input to send again instead, when no answer to it had begun. */
  readonly retryMessageId: MessageId | null;
  /** Another provider may take over without repeating work already done. */
  readonly switchable: boolean;
}

interface Stop {
  reason: string;
  sessionId: SessionId | null;
  turn: TurnSummary | null;
  resumes: boolean;
  retry: Message | null;
}

const isFailedInput = (m: Message) => m.sender === "user" && m.status === "failed" && m.failureReason !== null;

function stopOf({ messages, turns }: ConversationView): Stop | null {
  const input = messages.findLast((m) => m.sender === "user");
  const last = turns?.at(-1);
  const failed = last?.status === "ended" && last.outcome === "failed" ? last : null;
  const taken = Math.max(last?.lastOutputId ?? 0, ...(last?.inputs.map((i) => i.messageId) ?? []));
  if (input && input.id > taken) {
    // Something newer than the last turn: it either waits to be answered or could not be delivered.
    return isFailedInput(input) ? { reason: input.failureReason!, sessionId: input.sessionId, turn: null, resumes: false, retry: input } : null;
  }
  if (!failed) return null;
  const continuing = messages.findLast((m) => systemEventOf(m)?.event === "turn.continued");
  if (continuing && continuing.id > taken && continuing.status !== "failed") return null;
  const resumed = continuableTurn(messages, turns);
  const reason = resumed?.notice?.failureReason ?? resumed?.turn.failureReason ?? failed.failureReason;
  if (reason === null) return null;
  const retry = resumed ? null : messages.findLast((m) => isFailedInput(m) && failed.inputs.some((i) => i.messageId === m.id)) ?? null;
  return { reason, sessionId: resumed?.notice?.sessionId ?? failed.sessionId, turn: resumed?.turn ?? failed, resumes: resumed !== null, retry };
}

export function pmStopOf(state: HubState | undefined, id: ConversationId, writable: boolean): PmStop | null {
  const view = state?.conversations[id];
  if (!state || view?.conversation.kind !== "pm") return null;
  if ((sessionOf(state, id)?.activity ?? "idle") !== "idle" || pendingOf(state, id).some((p) => p.phase === "sending")) return null;
  const stop = stopOf(view);
  if (!stop) return null;
  const { kind, text } = describeFailure(stop.reason, { vendor: messageVendorOf(state, id, stop.sessionId) });
  const limit = (state.sessions.find((s) => s.sessionId === stop.sessionId) ?? sessionOf(state, id))?.rateLimit;
  const archived = state.pms.find((pm) => pm.id === view.conversation.pmId)?.archivedAt != null;
  const allowed = writable && !archived;
  return {
    kind,
    text,
    resumeAt: kind === "quota" && limit?.resetsAt && isQuotaExhausted(limit) ? limit.resetsAt * 1000 : null,
    canResume: allowed && stop.resumes,
    turnId: stop.turn?.id ?? null,
    retryMessageId: allowed ? stop.retry?.id ?? null : null,
    switchable: allowed && switchableFailure(kind) && (stop.resumes || (stop.retry !== null && !inputSpent(view.turns, stop.retry.id))),
  };
}

/** Why a PM stopped and what may be done about it, or null while it works, waits for input or has moved on. */
export function usePmStop(device: string | null, conversationId: ConversationId): PmStop | null {
  const { writable } = useDeviceRead(device);
  return useLiveRead(device, useShallow((state) => pmStopOf(state, conversationId, writable)));
}
