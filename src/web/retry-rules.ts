import { systemEventOf, type Message, type MessageId } from "../shared/index.ts";
import type { Failure } from "../shared/errors.ts";
import type { TurnSummary } from "../shared/turn.ts";

const SWITCHABLE: ReadonlySet<Failure["kind"]> = new Set<Failure["kind"]>(["quota", "auth", "account_blocked", "missing"]);

export function switchableFailure(kind: Failure["kind"] | undefined): boolean {
  return kind !== undefined && SWITCHABLE.has(kind);
}

/** `turn` is the last output turn a Continue resumes; `notice` is its failed continuation, whose reason and session are the latest. */
export interface ContinuableTurn {
  turn: TurnSummary;
  notice: Message | null;
}

/** The last output turn when it and the conversation's last turn both failed, and every turn/message after it stays on that failed continuation chain. */
export function continuableTurn(messages: readonly Message[], turns: readonly TurnSummary[] | undefined): ContinuableTurn | null {
  if (turns === undefined) return null;
  const latest = turns.at(-1);
  if (latest?.status !== "ended" || latest.outcome !== "failed") return null;
  const anchorIdx = turns.findLastIndex((t) => t.firstOutputId !== null);
  const turn = anchorIdx === -1 ? undefined : turns[anchorIdx];
  if (turn === undefined || turn.status !== "ended" || turn.outcome !== "failed" || turn.failureReason === null) return null;
  let userAfter = false;
  for (let i = messages.length - 1; i >= 0 && messages[i]!.id > turn.firstOutputId!; i--) {
    const m = messages[i]!;
    const event = systemEventOf(m);
    if (event?.event === "turn.continued" && event.turnId === turn.id) {
      if (m.status !== "failed" || userAfter) return null;
      if (turns.slice(anchorIdx + 1).some((t) => t.status !== "ended" || t.outcome !== "failed")) return null;
      return { turn, notice: m };
    }
    if (m.sender === "user") userAfter = true;
  }
  return latest.id === turn.id ? { turn, notice: null } : null;
}

export function inputSpent(turns: readonly TurnSummary[] | undefined, messageId: MessageId): boolean {
  const turn = turns?.findLast((t) => t.inputs.some((input) => input.messageId === messageId));
  return turn !== undefined && turn.firstOutputId !== null;
}
