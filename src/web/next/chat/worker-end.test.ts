import { describe, expect, it } from "vitest";
import type { TurnSummary } from "../../../shared/turn.ts";
import type { WorkerOutcome } from "../../selectors.ts";
import type { ConversationView } from "../../state.ts";
import { makeMessage, makeSession, makeUserMessage, makeWorkerConversation } from "../../test-utils.ts";
import { unshownFailureOf } from "./worker-end.ts";

const WORKER = 30;
const outcomeOf = (event: WorkerOutcome["line"]["event"], summary: string | null = "exit 1"): WorkerOutcome => ({
  id: 10, at: 1_000, reportBody: null, line: { workerId: 3, workerConversationId: WORKER, title: "Fix the retry", readonly: false, event, status: null, summary },
});
const failedTurn = (over: Partial<TurnSummary> = {}): TurnSummary => ({
  id: 900, sessionId: 9, conversationId: WORKER, cause: "input", status: "ended", outcome: "failed", stopSource: null, failureReason: null, parentTurnId: null,
  startedAt: 1_000, endedAt: 2_000, durationMs: 1_000, firstOutputId: null, lastOutputId: null, inputs: [], background: null, ...over,
});
const task = makeMessage({ id: 2, conversationId: WORKER, sender: "pm" });
const viewOf = (over: Partial<ConversationView> = {}): ConversationView => ({ conversation: makeWorkerConversation({ id: WORKER }), messages: [task], hasMore: false, ...over });
const idle = makeSession({ sessionId: 9, conversationId: WORKER });

describe("a failure that nothing on the page shows", () => {
  it.each<[string, ReturnType<typeof unshownFailureOf>, string | null]>([
    ["is what the project recorded", unshownFailureOf(viewOf(), outcomeOf("turn_failed"), idle), "exit 1"],
    ["is the reason of the turn before that", unshownFailureOf(viewOf({ turns: [failedTurn({ failureReason: "Out of memory" })] }), outcomeOf("turn_failed"), idle), "Out of memory"],
    ["is there without a reason too", unshownFailureOf(viewOf(), outcomeOf("turn_failed", null), idle), ""],
    ["is why there is no worktree", unshownFailureOf(viewOf(), outcomeOf("worktree_failed", "disk full"), null), "disk full"],
  ])("%s", (_, shown, expected) => expect(shown).toBe(expected));

  it.each<[string, ReturnType<typeof unshownFailureOf>]>([
    ["nothing ended", unshownFailureOf(viewOf(), null, idle)],
    ["it reported", unshownFailureOf(viewOf(), outcomeOf("report"), idle)],
    ["the closed box says all there is to say", unshownFailureOf(viewOf(), outcomeOf("worktree_failed", null), null)],
    ["it works again", unshownFailureOf(viewOf(), outcomeOf("turn_failed"), makeSession({ sessionId: 9, conversationId: WORKER, status: "running", activity: "working" }))],
    ["later messages follow it", unshownFailureOf(viewOf({ messages: [task, makeMessage({ id: 11, conversationId: WORKER })] }), outcomeOf("turn_failed"), idle)],
    ["a new turn started without a message", unshownFailureOf(viewOf({ turns: [failedTurn({ startedAt: 1_500, outcome: "ok" })] }), outcomeOf("turn_failed"), idle)],
    ["the message it failed on says so", unshownFailureOf(viewOf({ messages: [task, makeUserMessage({ id: 5, conversationId: WORKER, status: "failed" })] }), outcomeOf("turn_failed"), idle)],
    ["its turn says so", unshownFailureOf(viewOf({ turns: [failedTurn({ firstOutputId: 4 })] }), outcomeOf("turn_failed"), idle)],
    ["its messages were cleared", unshownFailureOf(viewOf({ conversation: makeWorkerConversation({ id: WORKER, purgedAt: 5 }) }), outcomeOf("turn_failed"), idle)],
  ])("is none when %s", (_, shown) => expect(shown).toBeNull());
});
