import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ConversationId, WorkerId } from "../shared/index.ts";
import { sessionOf } from "../shared/reminders.ts";
import { parseWorkerReport, plainReportOf } from "../shared/worker.ts";
import { useClient } from "./device-scope.tsx";
import { readDevice } from "./read-scope.ts";
import { useEnsureConversation, useLiveRead } from "./read-view.ts";
import { finalResultOf, workerEndedAtOf, workerOutcomesOf, workerPhaseOf, workersOf, type WorkerOutcome } from "./selectors.ts";
import type { ConversationView, HubState } from "./state.ts";
import { useWorkPage } from "./useWorkPage.ts";
import { sandboxByWorker } from "./waiting-state.ts";
import { findBoundTaskNode, nodeWorkStatusOf, workerWorkStatusOf } from "./work-status.ts";
import { useWorkAccess, type WorkAccess } from "./work-visit.ts";
import { endStatus, reportStatus, type EndStatus } from "./worker-facts.ts";
import { reviewSuperseded } from "./worker-status.ts";

export interface WorkerNow {
  readonly state: "working" | "waiting" | "open" | EndStatus | "unknown";
  /** When that began, or null when nothing on record says so. */
  readonly at: number | null;
  readonly waitingFor?: "you" | "pm";
  /** It is over, but its report is not loaded here, or only the ledger knows whether its review still holds. */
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

const stoppedReviews = new WeakMap<WorkerOutcome["line"], boolean>();

/** A task graph leaves the verdict of a review in its text. A PASS that it verified completes the step or counts as a result. */
function saysReviewStopped({ line, reportBody }: WorkerOutcome): boolean {
  if (line.completedStep || line.reviewFact || line.reportedVerdict !== undefined || reportBody === null) return false;
  let stopped = stoppedReviews.get(line);
  if (stopped === undefined) {
    const parsed = parseWorkerReport(reportBody);
    const verdict = parsed.kind === "ok" ? parsed.report.verdict : null;
    stopped = verdict === "FAIL" || (verdict === "PASS" && line.triggerKind === null);
    stoppedReviews.set(line, stopped);
  }
  return stopped;
}

/** The step knows it too while its graph is open, also when the report is not loaded. */
function stepReviewStopped(state: HubState, workerId: WorkerId | undefined): boolean {
  const step = findBoundTaskNode(state.activeTaskGraphs, workerId)?.node;
  return step !== undefined && step.waitReason !== "failed" && nodeWorkStatusOf(step) === "failed";
}

/** What the ledger kept at the end decides. An older Worker has only its last result, and what it was asked after that. */
function endedNow(state: HubState, view: ConversationView, latest: WorkerOutcome | null): WorkerNow {
  const { id, purgedAt } = view.conversation;
  const at = workerEndedAtOf(state, id) ?? purgedAt ?? null;
  if (view.workerKind === "side_chat") return { state: "done", at };
  const kept = finalResultOf(state, id);
  const final = typeof kept === "number" ? workerOutcomesOf(state, id).find((outcome) => outcome.id === kept) : latest;
  if (stepReviewStopped(state, view.workerId) || (final && saysReviewStopped(final))) return { state: "failed", at: final?.at ?? at };
  if (!final) return { state: kept === null ? "cancelled" : "done", at, guess: true };
  if (final.line.reviewFact) {
    // Any later work leaves a review without a current verdict, and only the ledger always knows of it.
    if (laterWork(view, final) !== null) return { state: "failed", at };
    const status = endStatus(final.line, failureIn(final), "ended");
    return { state: status, at: final.at, ...(status === "done" && { guess: true }) };
  }
  const askedAgain = view.messages.some((message) => message.sender === "pm" && message.id > final.id);
  const unanswered = kept === null ? askedAgain || plainReportOf(final.line) !== "empty" : kept === undefined && askedAgain;
  if (unanswered) return { state: "cancelled", at };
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

/** What the ledger has on one Worker, read by its number. */
export function useWorkerRecord(access: WorkAccess | null, id: ConversationId | null, workerId: WorkerId | null) {
  const list = useWorkPage(access, workerId === null ? null : { window: "workers", search: `#${workerId}` });
  const record = workerId !== null && list.first?.kind === "workers" ? list.first.items.find((item) => item.conversationId === id && item.workerId === workerId) : undefined;
  return { list, record };
}

type WorkerRecord = NonNullable<ReturnType<typeof useWorkerRecord>["record"]>;

/** The record of a Worker that is over settles what the page could only guess. */
export const settledNow = (now: WorkerNow, record: WorkerRecord | undefined): WorkerNow =>
  now.guess && record?.status === "ended" ? { state: endStatus(record.latestReport, record.failure, record.outcome), at: now.at } : now;

/** Reads the record only for a guess, and only until it is final, since every change of the project reads open lists again. */
function useSettled(device: string | null, id: ConversationId, now: WorkerNow): WorkerNow {
  const access = useWorkAccess();
  const isHere = readDevice(useClient().device) === readDevice(device);
  const workerId = useLiveRead(device, (state) => {
    const view = state?.conversations[id];
    return isHere && now.guess && access !== null && view?.conversation.pmId === access.pmId ? view.workerId ?? null : null;
  });
  const key = `${readDevice(device)}:${id}`;
  const [kept, keep] = useState<{ key: string; record: WorkerRecord } | null>(null);
  const final = kept?.key === key ? kept.record : undefined;
  const { record = final } = useWorkerRecord(access, id, final ? null : workerId);
  const isFinal = record?.status === "ended" && record.latestReport?.reviewFact?.verification !== "pending";
  useEffect(() => {
    if (isFinal && record !== final) keep({ key, record: record! });
  }, [isFinal, record, final, key]);
  return useMemo(() => settledNow(now, record), [now, record]);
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
  return useSettled(device, workerConversationId, now);
}
