import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ConversationId } from "../shared/index.ts";
import { sessionOf } from "../shared/reminders.ts";
import { plainReportOf } from "../shared/worker.ts";
import { useEnsureConversation, useLiveRead } from "./read-view.ts";
import { finalResultOf, workerEndedAtOf, workerOutcomesOf, workerPhaseOf, workersOf, type WorkerOutcome } from "./selectors.ts";
import type { ConversationView, HubState } from "./state.ts";
import { sandboxByWorker } from "./waiting-state.ts";
import { workerWorkStatusOf } from "./work-status.ts";
import { endStatus, reportStatus, type EndStatus } from "./worker-facts.ts";
import { reviewSuperseded } from "./worker-status.ts";

export interface WorkerNow {
  readonly state: "working" | "waiting" | "open" | EndStatus | "unknown";
  /** When that began, or null when nothing on record says so. */
  readonly at: number | null;
  readonly waitingFor?: "you" | "pm";
  /** It is over, but the report it ended with is not loaded here. */
  readonly guess?: true;
}

const UNKNOWN: WorkerNow = { state: "unknown", at: null };

/** The input that made earlier results history: a message or a turn that came after them. */
function laterWork({ messages, turns }: ConversationView, outcome: WorkerOutcome): number | null {
  const message = messages.findLast((m) => m.sender === "pm" || m.sender === "user");
  if (message && message.id > outcome.id) return message.createdAt;
  const turn = turns?.at(-1);
  return turn && turn.startedAt > outcome.at ? turn.startedAt : null;
}

const failureIn = ({ line }: WorkerOutcome) => (line.event === "turn_failed" || line.event === "worktree_failed" ? line.event : undefined);

/** What the ledger kept at the end decides. An older Worker has only its last result, and what it was asked after that. */
function endedNow(state: HubState, view: ConversationView, latest: WorkerOutcome | null): WorkerNow {
  const { id, purgedAt } = view.conversation;
  const at = workerEndedAtOf(state, id) ?? purgedAt ?? null;
  if (view.workerKind === "side_chat") return { state: "done", at };
  const kept = finalResultOf(state, id);
  const final = typeof kept === "number" ? workerOutcomesOf(state, id).find((outcome) => outcome.id === kept) : latest;
  if (!final) return { state: kept === null ? "cancelled" : "done", at, guess: true };
  const askedAgain = view.messages.some((message) => message.sender === "pm" && message.id > final.id);
  const unanswered = kept === null ? askedAgain || plainReportOf(final.line) !== "empty" : kept === undefined && askedAgain;
  // Later work leaves a review without a current verdict, as every list of Workers says.
  if (unanswered) return { state: final.line.reviewFact ? "failed" : "cancelled", at };
  return { state: endStatus(final.line, failureIn(final), "ended"), at: final.at };
}

export function workerNowOf(state: HubState | undefined, id: ConversationId): WorkerNow {
  const view = state?.conversations[id];
  const pmId = view?.conversation.pmId;
  if (!state || view?.conversation.kind !== "worker" || pmId == null) return UNKNOWN;
  const latest = workerOutcomesOf(state, id).at(-1) ?? null;
  const resumedAt = latest && laterWork(view, latest);
  const outcome = resumedAt === null && !reviewSuperseded(latest?.line.reviewFact) ? latest : null;
  if (workerPhaseOf(state, id) === "ended") return endedNow(state, view, latest);

  const worker = workersOf(state, pmId).find((w) => w.conversationId === id);
  const turn = view.turns?.at(-1);
  if (worker?.sandboxApprovalPending) {
    return { state: "waiting", at: sandboxByWorker(state, pmId).get(worker.workerId!)?.createdAt ?? null, waitingFor: "you" };
  }
  // The result of an earlier turn is not a claim about this moment, so only the live activity decides here.
  const { tone: _tone, reviewFailed: _reviewFailed, ...live } = worker ?? {};
  const status = workerWorkStatusOf(live);
  if (status === "running") {
    const task = sessionOf(state, id)?.activity === "idle" || !turn ? view.messages.findLast((m) => m.sender === "pm") : undefined;
    return { state: "working", at: turn?.status === "running" ? turn.startedAt : task?.createdAt ?? null };
  }
  if (sessionOf(state, id) === null) return worker?.workerKind === "side_chat" ? UNKNOWN : { state: "open", at: null };
  if (turn?.status === "ended" && turn.outcome === "failed" && (resumedAt === null || resumedAt <= turn.startedAt)) return { state: "failed", at: turn.endedAt };
  if (worker?.workerKind === "side_chat") return UNKNOWN;
  if (outcome && reportStatus(outcome.line, failureIn(outcome)) === "failed") return { state: "failed", at: outcome.at };
  if (view.messages.findLast((m) => m.sender === "pm" || m.sender === "user")?.status === "queued") return { state: "working", at: resumedAt };
  return { state: "waiting", at: outcome?.at ?? turn?.endedAt ?? null, waitingFor: "pm" };
}

/** What one Worker is doing, for its line in the chat. Content of a computer that dropped off stays as it was last seen. */
export function useWorkerNow(device: string | null, workerConversationId: ConversationId): WorkerNow {
  const now = useLiveRead(device, useShallow((state) => workerNowOf(state, workerConversationId)));
  const missing = useLiveRead(device, (state) =>
    state?.phase === "ready" && state.conversations[workerConversationId] === undefined && state.lookups[workerConversationId] === undefined);
  const ensure = useEnsureConversation();
  useEffect(() => {
    if (missing) ensure(device ?? "", workerConversationId);
  }, [missing, ensure, device, workerConversationId]);
  return now;
}
