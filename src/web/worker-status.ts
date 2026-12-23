import type { StoredReviewVerdict, TaskNode, WorkerMessageMeta } from "../shared/index.ts";

export type WorkerTone = "success" | "flagged" | "danger" | "neutral";

export const reviewSuperseded = (fact: WorkerMessageMeta["reviewFact"]) => fact?.verification === "superseded" || fact?.replaced === true;

export function reviewLabel(report: Pick<WorkerMessageMeta, "reviewFact" | "reportedVerdict">) {
  const fact = report.reviewFact;
  if (!fact) return null;
  if (reviewSuperseded(fact)) return "Review superseded";
  if (fact.verification === "verified" && report.reportedVerdict) return `${report.reportedVerdict} at ${fact.sha.slice(0, 12)}`;
  if (report.reportedVerdict === "FAIL") return "Reported review failure";
  return fact.verification === "pending" ? "Verification pending" : "Review not verified";
}

const REPORT_LABELS: Readonly<Record<"done" | "problem" | "gave_up", string>> = {
  done: "Done",
  problem: "Flagged",
  gave_up: "Gave up",
};

export function workerStatusOf(
  line: WorkerMessageMeta & {
    reviewVerdict?: StoredReviewVerdict | null;
    waitReason?: TaskNode["waitReason"];
  },
): { tone: WorkerTone; label: string | null } {
  if (line.event === "turn_failed" || line.event === "worktree_failed") return { tone: "danger", label: "Error" };
  const label = reviewLabel(line);
  if (label) return { tone: line.reportedVerdict === "FAIL" && !reviewSuperseded(line.reviewFact) ? "danger" : "neutral", label };
  if (line.waitReason === "review_failed" || (line.waitReason === undefined && line.reviewVerdict === "FAIL")) {
    return { tone: "danger", label: "Review failed" };
  }
  if (line.waitReason === "failed") return { tone: "danger", label: "Failed" };
  switch (line.status) {
    case "done":
      return { tone: "success", label: REPORT_LABELS.done };
    case "problem":
      return { tone: "flagged", label: REPORT_LABELS.problem };
    case "gave_up":
      return { tone: "danger", label: REPORT_LABELS.gave_up };
    default:
      return { tone: "neutral", label: null };
  }
}
