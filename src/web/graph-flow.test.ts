import { describe, expect, it } from "vitest";
import type { CompletedWorkItem, TaskNode } from "../shared/index.ts";
import {
  activeFrontierScrollLeftOf,
  causalSetsOf,
  compactLinearLayoutOf,
  completedFlowOf,
  edgeVisualOf,
  graphFlowOf,
  graphPresentationOf,
  horizontalDagLayoutOf,
  isEdgeHighlighted,
  minimapGeometryOf,
} from "./graph-flow.ts";

function makeNode(
  key: string,
  opts: Partial<Pick<TaskNode, "title" | "status" | "waitingFor" | "waitReason" | "sortOrder" | "skipped" | "artifact">> = {},
): TaskNode {
  return {
    key,
    title: opts.title ?? key,
    status: opts.status ?? "pending",
    waitingFor: opts.waitingFor ?? null,
    ...(opts.waitReason !== undefined ? { waitReason: opts.waitReason } : {}),
    skipped: opts.skipped ?? false,
    sortOrder: opts.sortOrder ?? 0,
    activeWorkerId: null,
    workerIds: [],
    artifact: opts.artifact ?? null,
    gateQuestion: null,
    gateOptions: [],
    gateSummaryMd: null,
    gateRecommended: null,
    gateAskMessageId: null,
    decision: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe("graphFlowOf", () => {
  it("groups multi-chain DAGs into lane-pinned tracks and topological layers with stable cache reference", () => {
    const graph = {
      nodes: [
        makeNode("p1_a", { status: "done", sortOrder: 0 }),
        makeNode("p1_b", { status: "waiting", waitingFor: "pm", sortOrder: 1 }),
        makeNode("p2_a", { status: "done", sortOrder: 2 }),
        makeNode("p2_fail", { status: "waiting", waitingFor: "pm", waitReason: "review_failed", sortOrder: 3 }),
        makeNode("p2_run", { status: "running", sortOrder: 4 }),
        makeNode("final", { status: "pending", sortOrder: 5 }),
      ],
      edges: [
        { fromKey: "p1_a", toKey: "p1_b" },
        { fromKey: "p2_a", toKey: "p2_fail" },
        { fromKey: "p2_a", toKey: "p2_run" },
        { fromKey: "p1_b", toKey: "final" },
        { fromKey: "p2_fail", toKey: "final" },
        { fromKey: "p2_run", toKey: "final" },
      ],
    };
    const flow = graphFlowOf(graph);
    expect(graphFlowOf(graph)).toBe(flow);
    expect(flow.trackCount).toBe(2);
    expect(flow.byKey.get("p1_a")?.track).toBe(0);
    expect(flow.byKey.get("p1_b")?.track).toBe(0);
    expect(flow.byKey.get("p2_a")?.track).toBe(1);
    expect(flow.byKey.get("p2_fail")?.status).toBe("failed");
    expect(flow.byKey.get("p1_b")?.status).toBe("waiting_pm");
    expect(flow.layers.map((layer) => layer.map((s) => s.key))).toEqual([
      ["p1_a", "p2_a"],
      ["p1_b", "p2_fail", "p2_run"],
      ["final"],
    ]);
  });

  it("maps completed and cancelled historical graphs through completedFlowOf with WeakMap caching", () => {
    const item: Extract<CompletedWorkItem, { kind: "graph" }> = {
      kind: "graph",
      graphId: 1,
      title: "Release",
      outcome: "cancelled",
      finishedAt: 1000,
      prUrl: null,
      steps: [
        { key: "a", title: "Step A", skipped: false, done: true },
        { key: "b", title: "Step B", skipped: false, done: false },
      ],
      edges: [{ fromKey: "a", toKey: "b" }],
    };
    const flow = completedFlowOf(item);
    expect(completedFlowOf(item)).toBe(flow);
    expect(flow.steps.map((s) => [s.key, s.status])).toEqual([
      ["a", "done"],
      ["b", "cancelled"],
    ]);
  });
});

describe("horizontalDagLayoutOf", () => {
  it("separates multi-input target ports vertically in source y order so incoming arrowheads never overlap", () => {
    const flow = graphFlowOf({
      nodes: [
        makeNode("p1", { status: "waiting", waitingFor: "pm", sortOrder: 0 }),
        makeNode("p2", { status: "waiting", waitingFor: "pm", waitReason: "review_failed", sortOrder: 1 }),
        makeNode("p3", { status: "running", sortOrder: 2 }),
        makeNode("join", { status: "pending", sortOrder: 3 }),
      ],
      edges: [
        { fromKey: "p1", toKey: "join" },
        { fromKey: "p2", toKey: "join" },
        { fromKey: "p3", toKey: "join" },
      ],
    });
    const layout = horizontalDagLayoutOf(flow, { wide: false, remPx: 16 });
    expect(horizontalDagLayoutOf(flow, { wide: false, remPx: 16 })).toBe(layout);
    const incoming = layout.edges.filter((e) => e.toKey === "join");
    expect(incoming).toHaveLength(3);
    const portYs = incoming.map((e) => e.targetPortY);
    expect(new Set(portYs).size).toBe(3);
    const joinNode = layout.byKey.get("join")!;
    for (const y of portYs) {
      expect(y).toBeGreaterThan(joinNode.y);
      expect(y).toBeLessThan(joinNode.y + joinNode.h);
    }
    const orderedBySource = [...incoming].sort(
      (a, b) => layout.byKey.get(a.fromKey)!.y - layout.byKey.get(b.fromKey)!.y,
    );
    expect(orderedBySource[0]!.targetPortY).toBeLessThan(orderedBySource[1]!.targetPortY);
    expect(orderedBySource[1]!.targetPortY).toBeLessThan(orderedBySource[2]!.targetPortY);
  });

  it("scales node geometry proportionally with root remPx for Compact through XL scales", () => {
    const flow = graphFlowOf({
      nodes: [makeNode("a", { status: "done", sortOrder: 0 }), makeNode("b", { status: "running", sortOrder: 1 })],
      edges: [{ fromKey: "a", toKey: "b" }],
    });
    const compact = horizontalDagLayoutOf(flow, { wide: false, remPx: 16 });
    const xl = horizontalDagLayoutOf(flow, { wide: false, remPx: 20.5 });
    expect(xl.width).toBeGreaterThan(compact.width);
    expect(xl.height).toBeGreaterThan(compact.height);
    expect(xl.nodes[0]!.h).toBeGreaterThan(compact.nodes[0]!.h);
  });
});

describe("edgeVisualOf", () => {
  it("uses strictly neutral warm-gray and warm-brown edges with zero red or pink strokes", () => {
    expect(edgeVisualOf("done", "done")).toMatchObject({ tone: "completed", dash: "" });
    expect(edgeVisualOf("done", "failed")).toMatchObject({ tone: "active", dash: "" });
    expect(edgeVisualOf("failed", "pending")).toMatchObject({ tone: "unsatisfied", dash: "4 3" });
    expect(edgeVisualOf("waiting", "pending")).toMatchObject({ tone: "unsatisfied", dash: "4 3" });
    expect(edgeVisualOf("done", "flagged")).toMatchObject({ tone: "active", dash: "" });
    expect(edgeVisualOf("flagged", "pending")).toMatchObject({ tone: "unsatisfied", dash: "4 3" });
    expect(edgeVisualOf("waiting_pm", "pending")).toMatchObject({ tone: "unsatisfied", dash: "4 3" });
    expect(edgeVisualOf("running", "pending")).toMatchObject({ tone: "active", dash: "" });
    expect(edgeVisualOf("done", "cancelled")).toMatchObject({ tone: "cancelled", dash: "2 3" });

    const all = [
      edgeVisualOf("done", "done"),
      edgeVisualOf("failed", "pending"),
      edgeVisualOf("done", "failed"),
      edgeVisualOf("waiting", "pending"),
      edgeVisualOf("running", "pending"),
      edgeVisualOf("cancelled", "pending"),
    ];
    for (const v of all) {
      expect(v.color.toLowerCase()).not.toMatch(/d92d20|ff0000|f0b5b0|be4a28|a83e1f/);
    }
  });
});

describe("graphPresentationOf & compactLinearLayoutOf", () => {
  it("auto-hides the minimap for a 3-step linear graph in a narrow 340px panel via compact vertical stack", () => {
    const smallLinear = graphFlowOf({
      nodes: [
        makeNode("s1", { title: "Repro race", status: "done", sortOrder: 0 }),
        makeNode("s2", { title: "Implement backoff", status: "running", sortOrder: 1 }),
        makeNode("s3", { title: "Smoke check", status: "pending", sortOrder: 2 }),
      ],
      edges: [
        { fromKey: "s1", toKey: "s2" },
        { fromKey: "s2", toKey: "s3" },
      ],
    });
    const horiz = horizontalDagLayoutOf(smallLinear, { wide: false, remPx: 16 });
    expect(graphPresentationOf(smallLinear, horiz.width, 300)).toEqual({
      mode: "compact-linear",
      showMinimap: false,
    });
    expect(graphPresentationOf(smallLinear, horiz.width, 800)).toEqual({
      mode: "horizontal",
      showMinimap: false,
    });

    const compact = compactLinearLayoutOf(smallLinear, 300, 16);
    expect(compact.nodes).toHaveLength(3);
    expect(compact.nodes[0]!.y).toBeLessThan(compact.nodes[1]!.y);
    expect(compact.nodes[1]!.y).toBeLessThan(compact.nodes[2]!.y);
    expect(compact.edges).toHaveLength(2);
  });

  it("shows the Overview minimap only when horizontal panning is needed for multi-branch or >3 step graphs", () => {
    const branching = graphFlowOf({
      nodes: [
        makeNode("a", { status: "done", sortOrder: 0 }),
        makeNode("b", { status: "running", sortOrder: 1 }),
        makeNode("c", { status: "waiting", waitingFor: "user", sortOrder: 2 }),
        makeNode("d", { status: "pending", sortOrder: 3 }),
      ],
      edges: [
        { fromKey: "a", toKey: "b" },
        { fromKey: "a", toKey: "c" },
        { fromKey: "b", toKey: "d" },
        { fromKey: "c", toKey: "d" },
      ],
    });
    const horiz = horizontalDagLayoutOf(branching, { wide: false, remPx: 16 });
    expect(graphPresentationOf(branching, horiz.width, 300)).toEqual({
      mode: "horizontal",
      showMinimap: true,
    });
    expect(graphPresentationOf(branching, horiz.width, 900)).toEqual({
      mode: "horizontal",
      showMinimap: false,
    });
  });
});

describe("causalSetsOf, minimapGeometryOf, and activeFrontierScrollLeftOf", () => {
  it("computes upstream ancestors, downstream descendants, and edge highlighting accurately", () => {
    const flow = graphFlowOf({
      nodes: [
        makeNode("a", { status: "done", sortOrder: 0 }),
        makeNode("b", { status: "running", sortOrder: 1 }),
        makeNode("c", { status: "done", sortOrder: 2 }),
        makeNode("d", { status: "pending", sortOrder: 3 }),
      ],
      edges: [
        { fromKey: "a", toKey: "b" },
        { fromKey: "b", toKey: "d" },
        { fromKey: "c", toKey: "d" },
      ],
    });
    const causal = causalSetsOf(flow, "b");
    expect([...causal.ancestors]).toEqual(["a"]);
    expect([...causal.descendants]).toEqual(["d"]);
    expect(isEdgeHighlighted("a", "b", causal)).toBe(true);
    expect(isEdgeHighlighted("b", "d", causal)).toBe(true);
    expect(isEdgeHighlighted("c", "d", causal)).toBe(false);
  });

  it("centers the active frontier (prioritizing failed/waiting/running) and maps minimap bounds cleanly", () => {
    const flow = graphFlowOf({
      nodes: [
        makeNode("s1", { status: "done", sortOrder: 0 }),
        makeNode("s2", { status: "done", sortOrder: 1 }),
        makeNode("s3", { status: "done", sortOrder: 2 }),
        makeNode("s4", { status: "waiting", waitingFor: "pm", waitReason: "review_failed", sortOrder: 3 }),
        makeNode("s5", { status: "pending", sortOrder: 4 }),
      ],
      edges: [
        { fromKey: "s1", toKey: "s2" },
        { fromKey: "s2", toKey: "s3" },
        { fromKey: "s3", toKey: "s4" },
        { fromKey: "s4", toKey: "s5" },
      ],
    });
    const layout = horizontalDagLayoutOf(flow, { wide: false, remPx: 16 });
    const scrollLeft = activeFrontierScrollLeftOf(layout, 300, layout.width);
    expect(scrollLeft).toBeGreaterThan(0);
    const failedNode = layout.byKey.get("s4")!;
    expect(failedNode.x).toBeGreaterThanOrEqual(scrollLeft);
    expect(failedNode.x + failedNode.w).toBeLessThanOrEqual(scrollLeft + 320);

    const mm = minimapGeometryOf(layout, 280, 46, 6);
    expect(mm.nodes).toHaveLength(5);
    expect(mm.edges).toHaveLength(4);
    expect(mm.scale).toBeGreaterThan(0);
  });

  it("routes skip-column edges through an unobstructed horizontal channel without crossing intermediate cards", () => {
    const flow = graphFlowOf({
      nodes: [
        makeNode("merge", { status: "done", sortOrder: 0 }),
        makeNode("pr2_impl", { status: "done", sortOrder: 1 }),
        makeNode("docs_sync", { status: "waiting", waitingFor: "pm", sortOrder: 2 }),
        makeNode("pr2_review", { status: "waiting", waitingFor: "pm", waitReason: "review_failed", sortOrder: 3 }),
        makeNode("pr2_fix", { status: "running", sortOrder: 4 }),
        makeNode("pr2_reverify", { status: "pending", sortOrder: 5 }),
        makeNode("gate_ship", { status: "waiting", waitingFor: "user", sortOrder: 6 }),
        makeNode("release_notes", { status: "pending", sortOrder: 7 }),
      ],
      edges: [
        { fromKey: "merge", toKey: "pr2_impl" },
        { fromKey: "merge", toKey: "docs_sync" },
        { fromKey: "pr2_impl", toKey: "pr2_review" },
        { fromKey: "pr2_review", toKey: "pr2_fix" },
        { fromKey: "pr2_fix", toKey: "pr2_reverify" },
        { fromKey: "pr2_fix", toKey: "gate_ship" },
        { fromKey: "pr2_reverify", toKey: "release_notes" },
        { fromKey: "docs_sync", toKey: "release_notes" },
      ],
    });
    const layout = horizontalDagLayoutOf(flow, { wide: false, remPx: 17.5 });
    const impl = layout.byKey.get("pr2_impl")!;
    const review = layout.byKey.get("pr2_review")!;
    const fix = layout.byKey.get("pr2_fix")!;
    expect(review.y).toBe(impl.y);
    expect(fix.y).toBe(impl.y);

    const skipEdge = layout.edges.find((e) => e.fromKey === "docs_sync" && e.toKey === "release_notes")!;
    const match = /C[0-9.]+ [0-9.]+ [0-9.]+ ([0-9.]+) [0-9.]+ ([0-9.]+) H/.exec(skipEdge.d);
    expect(match).not.toBeNull();
    const channelY = Number(match![2]);
    const fromCol = layout.byKey.get("docs_sync")!.col;
    const toCol = layout.byKey.get("release_notes")!.col;
    for (const node of layout.nodes) {
      if (node.col <= fromCol || node.col >= toCol) continue;
      expect(channelY < node.y - 2 || channelY > node.y + node.h + 2, `channelY=${channelY} hit ${node.key} [${node.y}, ${node.y + node.h}]`).toBe(true);
    }
  });
});
