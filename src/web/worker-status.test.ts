import { describe, expect, it } from "vitest";
import { reportLabel, reportStatus } from "./worker-facts.ts";
import { workerStatusOf } from "./worker-status.ts";

const line = (over: Partial<Parameters<typeof workerStatusOf>[0]>): Parameters<typeof workerStatusOf>[0] => ({
  workerId: 3,
  workerConversationId: 30,
  title: "修 X",
  readonly: false,
  event: "report",
  status: null,
  summary: null,
  ...over,
});

describe("workerStatusOf", () => {
  it("maps done to success, problem to non-red flagged, and gave_up to danger with English UI labels", () => {
    expect(workerStatusOf(line({ status: "done" }))).toEqual({ tone: "success", label: "Done" });
    expect(workerStatusOf(line({ status: "problem" }))).toEqual({ tone: "flagged", label: "Flagged" });
    expect(workerStatusOf(line({ status: "gave_up" }))).toEqual({ tone: "danger", label: "Gave up" });
  });

  it("这一轮出错、建 worktree 失败偏红，不看 status", () => {
    expect(workerStatusOf(line({ event: "turn_failed" }))).toEqual({ tone: "danger", label: "Error" });
    expect(workerStatusOf(line({ event: "worktree_failed", status: "done" }))).toEqual({ tone: "danger", label: "Error" });
  });

  it("maps review FAIL verdicts and review_failed wait reasons to danger instead of flagged", () => {
    expect(workerStatusOf(line({ status: "problem", reviewVerdict: "FAIL" }))).toEqual({ tone: "danger", label: "Review failed" });
    expect(workerStatusOf(line({ status: "problem", waitReason: "review_failed" }))).toEqual({ tone: "danger", label: "Review failed" });
    expect(workerStatusOf(line({ status: "problem", waitReason: "failed" }))).toEqual({ tone: "danger", label: "Failed" });
    expect(workerStatusOf(line({ status: "problem", waitReason: "flagged", reviewVerdict: "FAIL" }))).toEqual({ tone: "flagged", label: "Flagged" });
  });

  it.each(["PASS", "FAIL"] as const)("shows a verified %s that something later replaced as superseded, in the card and the work list", (reportedVerdict) => {
    const reviewFact = { sha: "a".repeat(40), verification: "verified", reason: null, checkedAt: 1 } as const;
    const report = { status: "done", reportedVerdict, reviewFact } as const;
    const superseded = { ...report, reviewFact: { ...reviewFact, replaced: true } } as const;
    expect(workerStatusOf(line(report))).toEqual({ tone: reportedVerdict === "FAIL" ? "danger" : "neutral", label: `${reportedVerdict} at aaaaaaaaaaaa` });
    expect(reportStatus(report as never)).toBe(reportedVerdict === "FAIL" ? "failed" : null);
    expect(workerStatusOf(line(superseded))).toEqual({ tone: "neutral", label: "Review superseded" });
    expect(reportLabel(superseded as never)).toBe("Review superseded");
    expect(reportStatus(superseded as never)).toBeNull();
  });

  it("没按格式、没有状态（老数据）是中性灰，没有说法", () => {
    expect(workerStatusOf(line({ status: "unformatted" }))).toEqual({ tone: "neutral", label: null });
    expect(workerStatusOf(line({ status: undefined }))).toEqual({ tone: "neutral", label: null });
  });
});
