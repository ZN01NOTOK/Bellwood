import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { askOf, type ConversationId } from "../shared/index.ts";
import { sessionOf } from "../shared/reminders.ts";
import { useEnsureConversation, useLiveRead } from "./read-view.ts";
import { workerEndedAtOf, workerOutcomesOf, workerPhaseOf, workersOf, type WorkerOutcome } from "./selectors.ts";
import type { ConversationView, HubState } from "./state.ts";
import { workerWorkStatusOf } from "./work-status.ts";
import { reportStatus } from "./worker-facts.ts";
import { reviewSuperseded } from "./worker-status.ts";

export interface WorkerNow {
  readonly state: "working" | "waiting" | "failed" | "done" | "ended" | "unknown";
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

function judged({ line, at }: WorkerOutcome, ended: boolean) {
  const failure = line.event === "turn_failed" || line.event === "worktree_failed" ? line.event : undefined;
  const { status, reportedVerdict, reportedCommit, reviewFact } = line;
  return { status: reportStatus({ status, reportedVerdict, reportedCommit, reviewFact }, failure, ended ? "ended" : undefined), at };
}

function endedNow(state: HubState, view: ConversationView, outcome: WorkerOutcome | null): WorkerNow {
  if (outcome) {
    const { status, at } = judged(outcome, true);
    if (status === "failed" || status === "done") return { state: status, at };
  }
  return { state: "ended", at: workerEndedAtOf(state, view.conversation.id) ?? view.conversation.purgedAt ?? null };
}

export function workerNowOf(state: HubState | undefined, id: ConversationId): WorkerNow {
  const view = state?.conversations[id];
  const pmId = view?.conversation.pmId;
  if (!state || view?.conversation.kind !== "worker" || pmId == null) return UNKNOWN;
  const latest = workerOutcomesOf(state, id).at(-1) ?? null;
  const resumedAt = latest && laterWork(view, latest);
  const outcome = resumedAt === null && !reviewSuperseded(latest?.line.reviewFact) ? latest : null;
  if (workerPhaseOf(state, id) === "ended") return endedNow(state, view, outcome);

  const worker = workersOf(state, pmId).find((w) => w.conversationId === id);
  const turn = view.turns?.at(-1);
  if (worker?.sandboxApprovalPending) {
    const card = state.pendingSandboxCards?.find((c) => c.workerId === worker.workerId);
    const asked = card && state.conversations[card.conversationId]?.messages.find((m) => askOf(m)?.sandboxApprovalRef?.approvalId === card.id);
    return { state: "waiting", at: asked?.createdAt ?? null, waitingFor: "you" };
  }
  // The result of an earlier turn is not a claim about this moment, so only the live activity decides here.
  const { tone: _tone, reviewFailed: _reviewFailed, ...live } = worker ?? {};
  const status = workerWorkStatusOf(live);
  if (status === "running") {
    const task = sessionOf(state, id)?.activity === "idle" || !turn ? view.messages.findLast((m) => m.sender === "pm") : undefined;
    return { state: "working", at: turn?.status === "running" ? turn.startedAt : task?.createdAt ?? null };
  }
  if (sessionOf(state, id) === null) return UNKNOWN;
  if (turn?.status === "ended" && turn.outcome === "failed" && (resumedAt === null || resumedAt <= turn.startedAt)) return { state: "failed", at: turn.endedAt };
  if (worker?.workerKind === "side_chat") return UNKNOWN;
  const result = outcome && judged(outcome, false);
  if (result?.status === "failed") return { state: "failed", at: result.at };
  if (view.messages.findLast((m) => m.sender === "pm" || m.sender === "user")?.status === "queued") return { state: "working", at: resumedAt };
  return { state: "waiting", at: result?.at ?? turn?.endedAt ?? null, waitingFor: "pm" };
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
