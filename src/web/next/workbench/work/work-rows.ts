import type { GroupEvent, GroupMember, GroupReport, WorkerEndOutcome, WorkerFailure } from "../../../../shared/task-groups.ts";
import { cleanWorkerTitle } from "../../../format.ts";
import type { WorkerEntry } from "../../../selectors.ts";
import type { TargetState } from "../../../ui/status-glyphs.tsx";
import { activityFact, endStatus, reportLabel, reportStatus } from "../../../worker-facts.ts";
import type { EndStatus } from "../../../worker-facts.ts";
import type { WorkStatus } from "../../../work-status.ts";
import { reviewSuperseded } from "../../../worker-status.ts";
import { clockOf, timeOrDay } from "./times.ts";

/** What the row of a Worker, a step or a group says besides its name. It always has a mark. */
export interface RowFact {
  readonly state: TargetState;
  readonly end: string;
}

export interface ActiveFact extends RowFact {
  /** Its place among the kinds of work: what needs you, what moves, what waits for the PM, what failed, what is not known. */
  readonly rank: number;
  /** The end is the time it has been working. */
  readonly timed: boolean;
}

export interface EventFact {
  readonly state?: TargetState;
  readonly end: string;
  readonly name: string;
  readonly icon?: "report" | "renamed";
  /** The report that a press opens, when its text is still there. */
  readonly report?: GroupReport;
}

const UNKNOWN_RANK = 4;

export const workerName = (workerId: number, title?: string): string => (title ? `#${workerId} ${cleanWorkerTitle(title)}` : `#${workerId}`);

export function failureOf(report: GroupReport | null | undefined, failure?: WorkerFailure, reviewFailed = false): string {
  if (failure === "turn_failed") return "Turn failed";
  if (failure === "worktree_failed") return "Setup failed";
  if (report?.reportedVerdict === "FAIL" && !reviewSuperseded(report.reviewFact)) return "Review failed";
  if (report?.status === "gave_up") return "Gave up";
  if (report?.reviewFact || report?.reportedVerdict) return reportLabel(report);
  return reviewFailed ? "Review failed" : "Failed";
}

/** A Worker that is not finished, from the live list, from the group's own record, or from both. */
export function activeFact(member: GroupMember | null, live?: WorkerEntry): ActiveFact {
  const worker = live && !live.ended ? live : member;
  const fact = (state: TargetState, rank: number, end: string): ActiveFact => ({ state, rank, end, timed: false });
  // All that is known is that it has not ended.
  const open = fact("notDone", UNKNOWN_RANK, "Active");
  if (!worker) return open;
  const { status, label } = activityFact(worker, member);
  if (member?.queued && (status === null || label === "Preparing")) return fact("waiting", 1, "Queued");
  switch (status) {
    case "waiting": return fact("needsYou", 0, "");
    case "running": return label === "Working" ? { ...fact("working", 1, ""), timed: true } : fact("working", 1, label);
    case "flagged":
    case "waiting_pm": return fact("waiting", 2, label);
    case "failed": return fact("error", 3, failureOf(member?.latestReport, member?.failure, live?.reviewFailed));
    default: return open;
  }
}

/** A task group in one row: the state of whoever needs attention first, and how many of its Workers are at work. */
export function groupFact(workers: readonly WorkerEntry[], status: WorkStatus | null): RowFact {
  const working = workers.filter((worker) => activeFact(null, worker).state === "working").length;
  const { state, end } = activeFact(null, workers.find((worker) => activityFact(worker).status === status));
  return { state, end: working > 0 ? `${working} working` : end };
}

export const END_MARKS: Readonly<Record<EndStatus, TargetState>> = { done: "done", failed: "error", cancelled: "cancelled" };

/** A Worker that is over, wherever it is listed. */
export function overFact(report: GroupReport | null | undefined, failure: WorkerFailure | undefined, outcome: WorkerEndOutcome | undefined, time: string): RowFact {
  const status = endStatus(report, failure, outcome);
  return { state: END_MARKS[status], end: status === "done" ? time : status === "cancelled" ? "Cancelled" : failureOf(report, failure) };
}

export const endedFact = ({ latestReport, failure, endedAt, outcome }: Pick<GroupMember, "latestReport" | "failure" | "endedAt" | "outcome">, today: number): RowFact =>
  overFact(latestReport, failure, outcome, endedAt === null ? "" : timeOrDay(endedAt, today));

export function eventFact(event: GroupEvent, titleOf: (workerId: number) => string | undefined): EventFact {
  const time = clockOf(event.at);
  if (event.kind === "renamed") return { icon: "renamed", name: `Renamed to ${event.name ?? "another name"}`, end: time };
  const name = event.workerId === null ? "Worker" : workerName(event.workerId, titleOf(event.workerId));
  const other = event.otherGroupId === null ? null : `G${event.otherGroupId}`;
  switch (event.kind) {
    case "joined": return { name, end: `${other ? `Moved from ${other}` : "Joined"} ${time}` };
    case "left": return { name, end: `${other ? `Moved to ${other}` : "Left"} ${time}` };
    case "ended": return { name, end: `Ended ${time}` };
    case "report": {
      const { report } = event;
      if (!report) return { icon: "report", name, end: "Report gone" };
      const status = reportStatus(report);
      if (status === "failed") return { state: "error", name, end: `${failureOf(report)} ${time}`, report };
      const label = report.status === "unformatted" ? reportLabel(report) : status === "flagged" ? "Flagged" : "Reported";
      return { icon: "report", name, end: `${label} ${time}`, report };
    }
  }
}
