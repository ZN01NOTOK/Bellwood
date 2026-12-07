import type { StoredReviewVerdict, TaskNode, WorkerMessageMeta } from "../shared/index.ts";

export type WorkerTone = "success" | "flagged" | "danger" | "neutral";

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
