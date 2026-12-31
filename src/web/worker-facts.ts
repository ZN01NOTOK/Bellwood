import { plainReportOf, PLAIN_REPORT_LABELS_EN } from "../shared/worker.ts";
import type { GroupMember, GroupReport, WorkerEndOutcome, WorkerFailure } from "../shared/task-groups.ts";
import type { WorkerEntry } from "./selectors.ts";
import { reviewLabel, reviewSuperseded } from "./worker-status.ts";
import { WORK_STATUS_META, workerWorkStatusOf, type WorkStatus } from "./work-status.ts";

export function reportLabel(report?: GroupReport | null, failure?: WorkerFailure) {
  if (failure === "turn_failed") return "Turn failed";
  if (failure === "worktree_failed") return "Worktree setup failed";
  if (report?.reviewFact) return reviewLabel(report)!;
  if (report?.reportedVerdict === "FAIL") return "Reported review failure";
  if (report?.status === "gave_up") return "Gave up";
  if (report?.status === "problem") return "Flagged for PM";
  if (report?.reportedVerdict === "PASS") return "Review not verified";
  return report ? PLAIN_REPORT_LABELS_EN[plainReportOf(report) ?? "returned"] : "Worker ended";
}

type Reported = Pick<GroupReport, "status" | "summary" | "reportedVerdict" | "reviewFact"> & { completedStep?: true };

export function reportStatus(report?: Reported | null, failure?: WorkerFailure): WorkStatus | null {
  if (!failure && reviewSuperseded(report?.reviewFact)) return null;
  if (failure || report?.reportedVerdict === "FAIL" || report?.status === "gave_up") return "failed";
  return report?.status === "problem" ? "flagged" : null;
}

/** A task graph checks a review itself before it completes the step. */
function reviewHolds({ reviewFact, reportedVerdict, completedStep }: Reported): boolean {
  if (reportedVerdict === "FAIL") return false;
  return reviewFact ? reviewFact.verification === "verified" && !reviewSuperseded(reviewFact) : !reportedVerdict || completedStep === true;
}

export type EndStatus = "done" | "failed" | "cancelled";

/** How a Worker that is over ended. Always one of the three, and the words of a report are not judged. */
export function endStatus(report?: Reported | null, failure?: WorkerFailure, outcome?: WorkerEndOutcome): EndStatus {
  // The ledger counts a turn without words as no answer, but the Worker did finish it.
  if (outcome === "cancelled" && !(report && plainReportOf(report) === "empty")) return "cancelled";
  if (outcome === undefined && !report && !failure) return "cancelled";
  return outcome === "failed" || failure || report?.status === "gave_up" || (report && !reviewHolds(report)) ? "failed" : "done";
}

type WorkerFact = { label: string; status: WorkStatus | null; activityUnknown?: boolean };

export function sourceLabel(report: GroupReport) {
  const source = report.source;
  return source.kind === "group" ? source.group.name + " G" + source.group.id :
    source.kind === "unknown" ? "Group unknown" : "Ungrouped";
}

// Describes live Workers; ended Workers are described by their outcome instead.
export function activityFact(worker: WorkerEntry | GroupMember, member?: GroupMember | null): WorkerFact {
  const record = "latestReport" in worker ? worker : member;
  const activity = "activityUnknown" in worker && worker.activityUnknown ? record?.activity : worker.activity;
  const sandbox = Boolean(worker.sandboxApprovalPending || record?.sandboxApprovalPending);
  const preparing = Boolean(worker.preparing || (record?.preparing && (!activity || activity === "idle")));
  // Group members carry only reports, so an idle member's report decides first; list Workers use the shared rule alone.
  const reported = activity === "idle" && !sandbox && !preparing ? reportStatus(record?.latestReport, record?.failure) : null;
  const status = reported ?? workerWorkStatusOf({
    activity: activity ?? undefined,
    preparing: worker.preparing || record?.preparing,
    sandboxApprovalPending: sandbox,
    workerKind: "workerKind" in worker ? worker.workerKind : undefined,
    tone: "tone" in worker ? worker.tone : undefined,
    reviewFailed: "reviewFailed" in worker ? worker.reviewFailed : undefined,
  });
  if (status === null) return { label: "Active", status, activityUnknown: true };
  if (reported !== null) return { label: reportLabel(record?.latestReport, record?.failure), status };
  if (status === "waiting") return { label: "Waiting on you", status };
  if (status === "running") {
    if (preparing) return { label: "Preparing", status };
    const label = activity === "background" ? "In background" : activity === "stopping" ? "Stopping" :
      activity === "preparing" ? "Preparing" : "Working";
    return { label, status };
  }
  if (status === "failed") return { label: "Failed", status };
  if (status === "flagged") return { label: "Flagged for PM", status };
  if (status === "waiting_pm") return { label: "Waiting for PM", status };
  return { label: WORK_STATUS_META[status].detailLabel, status };
}

export function groupSummary(workers: readonly WorkerEntry[]) {
  const labels = workers.map(w => activityFact(w).label);
  const order = ["Waiting on you", "Failed", "Flagged for PM", "Stopping", "Working", "Preparing", "In background", "Waiting for PM", "Active"];
  return order.flatMap(label => {
    const count = labels.filter(value => value === label).length;
    return !count ? [] : [count + " " + label.charAt(0).toLowerCase() + label.slice(1)];
  });
}
