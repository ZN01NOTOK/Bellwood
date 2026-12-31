import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ConversationId } from "../shared/index.ts";
import { sessionOf } from "../shared/reminders.ts";
import type { WorkerEndState } from "../shared/task-groups.ts";
import { useEnsureConversation, useLiveRead } from "./read-view.ts";
import { workerEndedAtOf, workerOutcomesOf, workerPhaseOf, workersOf, type WorkerOutcome } from "./selectors.ts";
import type { ConversationView, HubState } from "./state.ts";
import { sandboxByWorker } from "./waiting-state.ts";
import { workerWorkStatusOf } from "./work-status.ts";
import { reportStatus } from "./worker-facts.ts";
import { reviewSuperseded } from "./worker-status.ts";

export interface WorkerNow {
  readonly state: "working" | "waiting" | "open" | WorkerEndState | "unknown";
  /** When that began, or null when nothing on record says so. */
  readonly at: number | null;
  readonly waitingFor?: "you" | "pm";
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

/** The ledger decided how it ended. The computer it is on may run a version that does not say so, and then it is not known. */
function endedNow(state: HubState, { conversation, workerKind, endState }: ConversationView, latest: WorkerOutcome | null): WorkerNow {
  const at = workerEndedAtOf(state, conversation.id) ?? conversation.purgedAt ?? null;
  if (workerKind === "side_chat") return { state: "done", at };
  return endState === "done" || endState === "failed" ? { state: endState, at: latest?.at ?? at } : { state: endState ?? "open", at };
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

/** What one Worker is doing, for every place that shows it. Content of a computer that dropped off stays as it was last seen. */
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
