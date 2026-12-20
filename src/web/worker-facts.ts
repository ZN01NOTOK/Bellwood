import type { GroupMember, GroupReport, WorkerFailure } from "../shared/task-groups.ts";
import type { WorkerEntry } from "./selectors.ts";
import type { WorkStatus } from "./work-status.ts";

export function reportLabel(report?: GroupReport | null, failure?: WorkerFailure) {
  if (failure === "turn_failed") return "Turn failed";
  if (failure === "worktree_failed") return "Worktree setup failed";
  if (report?.reportedVerdict === "FAIL") return "Reported review failure";
  if (report?.status === "gave_up") return "Gave up";
  if (report?.status === "problem") return "Flagged for PM";
  if (report?.reportedVerdict === "PASS") return "Review not verified";
  return report ? "Reported" : "Worker ended";
}

export function reportStatus(report?: GroupReport | null, failure?: WorkerFailure, completion?: "ended" | "done" | "cancelled"): WorkStatus | null {
  if (failure || report?.reportedVerdict === "FAIL" || report?.status === "gave_up") return "failed";
  if (report?.status === "problem") return "flagged";
  if (completion === "cancelled") return "cancelled";
  return completion && report?.status === "done" && !report.reportedVerdict && !report.reportedCommit ? "done" : null;
}

type WorkerFact = { label: string; status: WorkStatus; activityUnknown?: boolean };

export function sourceLabel(report: GroupReport) {
  const source = report.source;
  return source.kind === "group" ? source.group.name + " G" + source.group.id :
    source.kind === "unknown" ? "Group unknown" : "Ungrouped";
}

export function activityFact(worker: WorkerEntry | GroupMember, member?: GroupMember | null): WorkerFact {
  const record = "latestReport" in worker ? worker : member;
  if (worker.sandboxApprovalPending || record?.sandboxApprovalPending) return { label: "Waiting on you", status: "waiting" };
  const activity = "activityUnknown" in worker && worker.activityUnknown ? record?.activity : worker.activity;
  if (worker.preparing || (record?.preparing && (!activity || activity === "idle"))) return { label: "Preparing", status: "running" };
  if (!activity) return { label: "Active", status: "running", activityUnknown: true };
  if (activity === "idle") {
    const report = record?.latestReport;
    const failure = record?.failure;
    const status = reportStatus(report, failure);
    if (status) return { label: reportLabel(report, failure), status };
    if ("tone" in worker && (worker.reviewFailed || worker.tone === "danger")) return { label: "Failed", status: "failed" };
    if ("tone" in worker && worker.tone === "flagged") return { label: "Flagged for PM", status: "flagged" };
    return { label: "Waiting for PM", status: "waiting_pm" };
  }
  const label = activity === "background" ? "In background" : activity === "stopping" ? "Stopping" :
    activity === "preparing" ? "Preparing" : "Working";
  return { label, status: "running" };
}

export function groupSummary(workers: readonly WorkerEntry[]) {
  const labels = workers.map(w => activityFact(w).label);
  const order = ["Waiting on you", "Failed", "Flagged for PM", "Stopping", "Working", "Preparing", "In background", "Waiting for PM", "Active"];
  return order.flatMap(label => {
    const count = labels.filter(value => value === label).length;
    return !count ? [] : [count + " " + label.charAt(0).toLowerCase() + label.slice(1)];
  });
}
