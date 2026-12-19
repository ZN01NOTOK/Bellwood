import { describe, expect, it } from "vitest";
import type { TaskNode } from "../shared/index.ts";
import {
  completedWorkStatusOf,
  findBoundTaskNode,
  graphDeliveryOf,
  graphProgressOf,
  graphSlotQueueOf,
  nodeWorkStatusOf,
  resolveWorkerHeaderStatus,
  stepStatusDetailLabelOf,
  workerWorkStatusOf,
} from "./work-status.ts";

describe("nodeWorkStatusOf", () => {
  it("maps done steps to done and skipped steps to distinct skipped status", () => {
    expect(nodeWorkStatusOf({ status: "done", waitingFor: null, artifact: { reviewVerdict: "FAIL" } })).toBe("failed");
    expect(nodeWorkStatusOf({ status: "done", waitingFor: null })).toBe("done");
    expect(nodeWorkStatusOf({ status: "done", waitingFor: null, skipped: false })).toBe("done");
    expect(nodeWorkStatusOf({ status: "done", waitingFor: null, skipped: true })).toBe("skipped");
    expect(nodeWorkStatusOf({ status: "done", waitingFor: null, skipped: true }, "cancelled")).toBe("skipped");
    expect(
      stepStatusDetailLabelOf({
        status: "done",
        waitingFor: null,
        skipped: true,
        artifact: null,
      }),
    ).toBe("Skipped");
  });

  it("maps running steps to running and normal waiting-on-PM steps to waiting_pm", () => {
    expect(nodeWorkStatusOf({ status: "running", waitingFor: null })).toBe("running");
    expect(nodeWorkStatusOf({ status: "waiting", waitingFor: "pm" })).toBe("waiting_pm");
    expect(nodeWorkStatusOf({ status: "waiting", waitingFor: "pm", waitReason: "stopped" })).toBe("waiting_pm");
  });

  it("maps flagged waiting-on-PM steps to non-red flagged (even if a prior review verdict was FAIL)", () => {
    expect(nodeWorkStatusOf({ status: "waiting", waitingFor: "pm", waitReason: "flagged" })).toBe("flagged");
    expect(nodeWorkStatusOf({ status: "waiting", waitingFor: "pm", waitReason: "flagged", artifact: { reviewVerdict: "FAIL" } })).toBe("flagged");
    expect(
      stepStatusDetailLabelOf({
        status: "waiting",
        waitingFor: "pm",
        skipped: false,
        waitReason: "flagged",
        artifact: null,
      }),
    ).toBe("Flagged for PM");
  });

  it("maps failed and review_failed waiting-on-PM steps (and legacy FAIL verdicts) to failed", () => {
    expect(nodeWorkStatusOf({ status: "waiting", waitingFor: "pm", waitReason: "failed" })).toBe("failed");
    expect(nodeWorkStatusOf({ status: "waiting", waitingFor: "pm", waitReason: "review_failed" })).toBe("failed");
    expect(nodeWorkStatusOf({ status: "waiting", waitingFor: "pm", artifact: { reviewVerdict: "FAIL" } })).toBe("failed");
    expect(nodeWorkStatusOf({ status: "waiting", waitingFor: "pm", waitReason: "stopped", artifact: { reviewVerdict: "FAIL" } })).toBe("waiting_pm");
  });

  it("maps steps waiting on the user to waiting", () => {
    expect(nodeWorkStatusOf({ status: "waiting", waitingFor: "user" })).toBe("waiting");
  });

  it("maps pending steps to pending and cancelled steps to cancelled", () => {
    expect(nodeWorkStatusOf({ status: "pending", waitingFor: null })).toBe("pending");
    expect(nodeWorkStatusOf({ status: "cancelled", waitingFor: null })).toBe("cancelled");
  });
});

describe("workerWorkStatusOf", () => {
  it("maps an ended Worker to done", () => {
    expect(workerWorkStatusOf({ ended: true, tone: "flagged", activity: "idle" })).toBe("done");
    expect(workerWorkStatusOf({ ended: true, tone: "danger", activity: "idle" })).toBe("done");
    expect(workerWorkStatusOf({ ended: true, tone: "success", activity: "working" })).toBe("done");
  });

  it("maps an idle Worker with danger tone to failed and flagged tone to flagged", () => {
    expect(workerWorkStatusOf({ ended: false, tone: "danger", activity: "idle" })).toBe("failed");
    expect(workerWorkStatusOf({ ended: false, tone: "flagged", activity: "idle" })).toBe("flagged");
  });

  it("maps an idle open Worker without danger/flagged tone to waiting_pm and working Workers to running", () => {
    expect(workerWorkStatusOf({ ended: false, tone: "flagged", activity: "working" })).toBe("running");
    expect(workerWorkStatusOf({ ended: false, tone: "neutral", activity: "idle" })).toBe("waiting_pm");
    expect(workerWorkStatusOf({ ended: false, tone: "success", activity: "idle" })).toBe("waiting_pm");
    expect(workerWorkStatusOf({ ended: false, tone: "danger", activity: "working" })).toBe("running");
  });
});

describe("resolveWorkerHeaderStatus and findBoundTaskNode", () => {
  it("delegates bound graph steps to nodeWorkStatusOf so waiting-on-user and review FAIL match the Task Graph card", () => {
    const flaggedWorker = { ended: false, tone: "flagged" as const, activity: "idle" };
    expect(
      resolveWorkerHeaderStatus({
        worker: flaggedWorker,
        boundNode: { status: "waiting", waitingFor: "user", skipped: false, artifact: null },
        graphStatus: "active",
        session: { activity: "idle" },
        ended: false,
      }),
    ).toBe("waiting");
    expect(
      resolveWorkerHeaderStatus({
        worker: flaggedWorker,
        boundNode: { status: "waiting", waitingFor: "pm", skipped: false, gateAskPending: true, artifact: null },
        graphStatus: "active",
        session: { activity: "idle" },
        ended: false,
      }),
    ).toBe("waiting");
    expect(
      resolveWorkerHeaderStatus({
        worker: flaggedWorker,
        boundNode: { status: "waiting", waitingFor: "pm", skipped: false, waitReason: "review_failed", artifact: { reviewVerdict: "FAIL" } },
        graphStatus: "active",
        session: { activity: "idle" },
        ended: false,
      }),
    ).toBe("failed");
    expect(
      resolveWorkerHeaderStatus({
        worker: flaggedWorker,
        boundNode: { status: "waiting", waitingFor: "pm", skipped: false, artifact: { reviewVerdict: "FAIL" } },
        graphStatus: "active",
        session: { activity: "idle" },
        ended: false,
      }),
    ).toBe("failed");
    expect(
      resolveWorkerHeaderStatus({
        worker: flaggedWorker,
        boundNode: { status: "done", waitingFor: null, skipped: true, artifact: null },
        graphStatus: "cancelled",
        session: { activity: "idle" },
        ended: true,
      }),
    ).toBe("skipped");
  });

  it("falls back to workerWorkStatusOf and session state for unbound workers (error, gave_up, flagged, idle, running, ended)", () => {
    expect(
      resolveWorkerHeaderStatus({
        worker: { ended: false, tone: "danger", activity: "idle" },
        session: { activity: "idle" },
        ended: false,
      }),
    ).toBe("failed");
    expect(
      resolveWorkerHeaderStatus({
        worker: { ended: false, tone: "flagged", activity: "idle" },
        session: { activity: "idle" },
        ended: false,
      }),
    ).toBe("flagged");
    expect(
      resolveWorkerHeaderStatus({
        worker: undefined,
        session: { activity: "idle" },
        ended: false,
      }),
    ).toBe("waiting_pm");
    expect(
      resolveWorkerHeaderStatus({
        worker: undefined,
        session: { activity: "working" },
        ended: false,
      }),
    ).toBe("running");
    expect(
      resolveWorkerHeaderStatus({
        worker: undefined,
        session: { activity: "idle" },
        ended: true,
      }),
    ).toBe("done");
  });

  it("only binds the active worker or latest worker when activeWorkerId is null, never historical superseded workers", () => {
    const graph = {
      id: 1,
      status: "active" as const,
      nodes: [
        { key: "s1", status: "waiting", waitingFor: "pm", waitReason: "review_failed", activeWorkerId: null, workerIds: [10], artifact: { reviewVerdict: "FAIL" } },
        { key: "s2", status: "running", waitingFor: null, activeWorkerId: 20, workerIds: [10, 20], artifact: null },
        { key: "s3", status: "waiting", waitingFor: "user", activeWorkerId: null, workerIds: [30, 31], artifact: null },
      ],
    } as unknown as Parameters<typeof findBoundTaskNode>[0][number];
    expect(findBoundTaskNode([graph], 20)?.node.key).toBe("s2");
    // Worker #10 is latest on s1 (activeWorkerId === null) and superseded on s2 (activeWorkerId === 20), so it binds s1, not s2.
    expect(findBoundTaskNode([graph], 10)?.node.key).toBe("s1");
    // Worker #31 is latest on s3 (activeWorkerId === null), while superseded #30 is unbound.
    expect(findBoundTaskNode([graph], 31)?.node.key).toBe("s3");
    expect(findBoundTaskNode([graph], 30)).toBeNull();
    expect(findBoundTaskNode([graph], 99)).toBeNull();
    expect(findBoundTaskNode([graph], null)).toBeNull();
    expect(findBoundTaskNode([graph], undefined)).toBeNull();
  });

  it("does not inherit a rerun step's live status when opening an earlier historical worker, while preserving its own failure/review FAIL status", () => {
    const graph = {
      id: 2,
      status: "active" as const,
      nodes: [
        { key: "impl", status: "running", waitingFor: null, activeWorkerId: 20, workerIds: [10, 20], artifact: null },
        { key: "review", status: "waiting", waitingFor: "pm", waitReason: "review_failed", activeWorkerId: null, workerIds: [40], artifact: { reviewVerdict: "FAIL" } },
      ],
    } as unknown as Parameters<typeof findBoundTaskNode>[0][number];

    // Earlier ended worker #10 does not inherit successor #20's live running state.
    const endedHistoricalBound = findBoundTaskNode([graph], 10);
    expect(endedHistoricalBound).toBeNull();
    expect(
      resolveWorkerHeaderStatus({
        worker: { ended: true, tone: "success", activity: "idle" },
        boundNode: endedHistoricalBound?.node,
        graphStatus: endedHistoricalBound?.graphStatus,
        session: { activity: "idle" },
        ended: true,
      }),
    ).toBe("done");

    // Earlier unended worker #10 with its own failure/review FAIL still reports failed rather than the rerun step's running state.
    expect(
      resolveWorkerHeaderStatus({
        worker: { ended: false, tone: "danger", activity: "idle" },
        boundNode: endedHistoricalBound?.node,
        graphStatus: endedHistoricalBound?.graphStatus,
        session: { activity: "idle" },
        ended: false,
      }),
    ).toBe("failed");

    // Latest worker #40 on a review-failed step (activeWorkerId === null) stays bound and reports failed.
    const latestFailedBound = findBoundTaskNode([graph], 40);
    expect(latestFailedBound?.node.key).toBe("review");
    expect(
      resolveWorkerHeaderStatus({
        worker: { ended: true, tone: "flagged", activity: "idle" },
        boundNode: latestFailedBound?.node,
        graphStatus: latestFailedBound?.graphStatus,
        session: { activity: "idle" },
        ended: true,
      }),
    ).toBe("failed");
  });
});

describe("completedWorkStatusOf", () => {
  it("maps a cancelled outcome to cancelled and a done outcome to done", () => {
    expect(completedWorkStatusOf({ outcome: "cancelled" })).toBe("cancelled");
    expect(completedWorkStatusOf({ outcome: "done" })).toBe("done");
  });
});

describe("graphProgressOf", () => {
  const step = (key: string, status: TaskNode["status"], skipped = false): TaskNode => ({
    key,
    title: key,
    status,
    waitingFor: status === "waiting" ? "user" : null,
    skipped,
    sortOrder: 0,
    activeWorkerId: null,
    workerIds: [],
    artifact: null,
    gateQuestion: null,
    gateOptions: [],
    gateSummaryMd: null,
    gateRecommended: null,
    gateAskMessageId: null,
    decision: null,
    createdAt: 1,
    updatedAt: 1,
  });

  it("counts done and skipped steps over all steps", () => {
    expect(
      graphProgressOf({
        nodes: [step("a", "done"), step("b", "done", true), step("c", "running"), step("d", "pending")],
      }),
    ).toEqual({ done: 2, total: 4 });
  });

  it("returns 0/0 for a graph with no steps", () => {
    expect(graphProgressOf({ nodes: [] })).toEqual({ done: 0, total: 0 });
  });
});

describe("graphDeliveryOf (D-A2 option 1)", () => {
  type DeliveryNode = Pick<TaskNode, "key" | "status" | "updatedAt">;
  const node = (key: string, status: TaskNode["status"], updatedAt: number): DeliveryNode => ({ key, status, updatedAt });
  const graphOf = (status: "active" | "completed", nodes: DeliveryNode[], readySince: number | null = null) =>
    ({ status, nodes, readySince }) as unknown as Parameters<typeof graphDeliveryOf>[0];

  it("S1.1: a finished active graph reads awaiting delivery and ends with a row waiting for the PM", () => {
    const delivery = graphDeliveryOf(graphOf("active", [node("impl", "done", 100), node("review", "done", 250)], 250));
    expect(delivery).toEqual({ progress: "2/2 steps", status: "Awaiting delivery", row: { wait: { kind: "pm" }, since: 250 } });
  });

  it("S1.1: a linked trigger replaces the PM in the delivery row", () => {
    const delivery = graphDeliveryOf(graphOf("active", [node("impl", "done", 100)], 100), { triggerId: 3, name: "checks to pass" });
    expect(delivery.row).toEqual({ wait: { kind: "trigger", triggerId: 3, name: "checks to pass" }, since: 100 });
  });

  it("dates the wait from when the last step finished, not from later writes to a finished step", () => {
    const delivery = graphDeliveryOf(graphOf("active", [node("impl", "done", 100), node("review", "done", 9_000)], 250));
    expect(delivery.row?.since).toBe(250);
  });

  it("S1.2: a graph with unfinished steps, or one already finished, has no delivery row", () => {
    expect(graphDeliveryOf(graphOf("active", [node("impl", "done", 100), node("review-real", "running", 200)]))).toEqual({ progress: "1/2 steps", status: null, row: null });
    expect(graphDeliveryOf(graphOf("completed", [node("impl", "done", 100)], 100))).toEqual({ progress: "1/1 steps", status: null, row: null });
  });
});

describe("graphSlotQueueOf (S7.2)", () => {
  type QueueNode = Pick<TaskNode, "key" | "title" | "status" | "slot" | "slotQueue">;
  const graphOf = (status: "active" | "completed", nodes: QueueNode[]) => ({ status, nodes }) as unknown as Parameters<typeof graphSlotQueueOf>[0];
  const holder = { graphId: 86, nodeKey: "review-real", workerId: 1336 };

  it("names the slot and the holder, and counts the steps ahead after the first", () => {
    const rows = graphSlotQueueOf(graphOf("active", [
      { key: "review", title: "Review", status: "running", slot: null },
      { key: "review-real", title: "Real run", status: "pending", slot: "real-env", slotQueue: { position: 1, holder } },
      { key: "bench", title: "Bench", status: "pending", slot: "real-env", slotQueue: { position: 3, holder } },
    ]));
    expect(rows).toEqual([
      { key: "review-real", title: "Real run", text: "Queued for real-env, behind #86 review-real" },
      { key: "bench", title: "Bench", text: "Queued for real-env, behind #86 review-real and 2 more" },
    ]);
  });

  it("has no rows for a running holder, a step without a queue, or a graph that is no longer active", () => {
    expect(graphSlotQueueOf(graphOf("active", [{ key: "a", title: "A", status: "running", slot: "real-env" }]))).toEqual([]);
    expect(graphSlotQueueOf(graphOf("completed", [{ key: "a", title: "A", status: "pending", slot: "real-env", slotQueue: { position: 1, holder } }]))).toEqual([]);
  });
});
