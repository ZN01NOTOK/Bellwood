import { describe, expect, it } from "vitest";
import type { CompletedWorkItem, TaskNode } from "../shared/index.ts";
import { MAX_GRAPH_NODES } from "../shared/limits.ts";
import {
  activeFrontierStepsOf,
  causalSetsOf,
  completedFlowOf,
  edgeVisualOf,
  graphFlowOf,
  isEdgeHighlighted,
  overviewGeometryOf,
  overviewHeightPxOf,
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

describe("overviewGeometryOf & overviewHeightPxOf", () => {
  it("centers compact chains and split/joins at the same block size without stretching to fill the rail", () => {
    const nodes = ["a", "b", "c", "d", "e"].map((key, sortOrder) => makeNode(key, { sortOrder }));
    const chain = graphFlowOf({
      nodes,
      edges: nodes.slice(1).map((node, index) => ({ fromKey: nodes[index]!.key, toKey: node.key })),
    });
    const fork = graphFlowOf({
      nodes: nodes.slice(0, 4),
      edges: [
        { fromKey: "a", toKey: "b" }, { fromKey: "a", toKey: "c" },
        { fromKey: "b", toKey: "d" }, { fromKey: "c", toKey: "d" },
      ],
    });
    for (const flow of [chain, fork]) {
      expect(overviewHeightPxOf(flow, 16)).toBe(72);
      const geo = overviewGeometryOf(flow, 368, 72, 6);
      expect(geo.nodes.every((node) => node.w === 30 && node.h === 14)).toBe(true);
      expect(overviewGeometryOf(flow, 368, 72, 6, 14).nodes[0]!.w).toBe(26.3);
      expect(overviewGeometryOf(flow, 368, 90, 8, 20).nodes[0]!.w).toBe(37.5);
    }
    const linear = overviewGeometryOf(chain, 368, 72, 6);
    expect(linear.nodes.map(({ x, y }) => [x, y])).toEqual([[79, 29], [124, 29], [169, 29], [214, 29], [259, 29]]);
    const split = overviewGeometryOf(fork, 368, 72, 6);
    expect(split.nodes.map(({ x, y }) => [x, y])).toEqual([[124, 29], [169, 18], [169, 40], [214, 29]]);
    expect(split.edges.every(({ d }) => /^M[\d.]+ [\d.]+ C[\d. ]+$/.test(d) && !/[HV]/.test(d))).toBe(true);
  });

  it("fits a multi-branch left-to-right 2D DAG inside the Overview bar with mineral fills and cached references", () => {
    const flow = graphFlowOf({
      nodes: [
        makeNode("scope", { status: "done", sortOrder: 0 }),
        makeNode("api", { status: "done", sortOrder: 1 }),
        makeNode("ui", { status: "running", sortOrder: 2 }),
        makeNode("flag", { status: "waiting", waitingFor: "pm", waitReason: "flagged", sortOrder: 3 }),
        makeNode("gate", { status: "waiting", waitingFor: "user", sortOrder: 4 }),
        makeNode("ship", { status: "pending", sortOrder: 5 }),
      ],
      edges: [
        { fromKey: "scope", toKey: "api" },
        { fromKey: "scope", toKey: "ui" },
        { fromKey: "api", toKey: "flag" },
        { fromKey: "api", toKey: "gate" },
        { fromKey: "ui", toKey: "ship" },
        { fromKey: "flag", toKey: "ship" },
        { fromKey: "gate", toKey: "ship" },
      ],
    });
    const height = overviewHeightPxOf(flow, 16);
    expect(height).toBe(72);
    const geo = overviewGeometryOf(flow, 300, height, 6);
    expect(overviewGeometryOf(flow, 300, height, 6)).toBe(geo);
    expect(geo.width).toBe(300);
    expect(geo.nodes).toHaveLength(6);
    const byKey = new Map(geo.nodes.map((n) => [n.key, n]));
    for (const n of geo.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(4);
      expect(n.x + n.w).toBeLessThanOrEqual(300);
      expect(n.y).toBeGreaterThanOrEqual(0);
      expect(n.y + n.h).toBeLessThanOrEqual(height);
    }
    expect(byKey.get("scope")!.fill).toBe("var(--overview-done)");
    expect(byKey.get("ui")!.fill).toBe("var(--overview-running)");
    expect(byKey.get("flag")!.fill).toBe("var(--graph-flagged-ink)");
    expect(byKey.get("gate")!.fill).toBe("var(--overview-waiting)");
    expect(byKey.get("ship")!.fill).toBe("var(--overview-pending)");
    expect(byKey.get("scope")!.x).toBeLessThan(byKey.get("api")!.x);
    expect(byKey.get("api")!.x).toBeLessThan(byKey.get("gate")!.x);
    expect(byKey.get("gate")!.x).toBeLessThan(byKey.get("ship")!.x);
  });

  it("compresses long 16-step chains smoothly into 320px width with zero overlap and readable block height", () => {
    const nodes = Array.from({ length: 16 }, (_, i) =>
      makeNode(`s${i + 1}`, { status: i < 12 ? "done" : i === 12 ? "running" : "pending", sortOrder: i }),
    );
    const edges = Array.from({ length: 15 }, (_, i) => ({ fromKey: `s${i + 1}`, toKey: `s${i + 2}` }));
    const flow = graphFlowOf({ nodes, edges });
    const h = overviewHeightPxOf(flow, 16);
    expect(h).toBe(72);
    const geo = overviewGeometryOf(flow, 320, h, 6);
    for (let i = 0; i < geo.nodes.length; i++) {
      const n = geo.nodes[i]!;
      expect(n.h).toBeGreaterThanOrEqual(10);
      expect(n.x + n.w).toBeLessThanOrEqual(320);
      if (i > 0) {
        const prev = geo.nodes[i - 1]!;
        expect(prev.x + prev.w).toBeLessThan(n.x);
      }
    }
  });

  it("preserves separated 6px blocks and connected edges for a full 32-step plan in a narrow rail", () => {
    const trunk = Array.from({ length: MAX_GRAPH_NODES - 1 }, (_, index) => makeNode(`step-${index}`, { sortOrder: index }));
    const branch = makeNode("fork", { sortOrder: trunk.length });
    const edges = trunk.slice(1).map((next, index) => ({ fromKey: trunk[index]!.key, toKey: next.key }));
    edges.push({ fromKey: "step-0", toKey: branch.key }, { fromKey: branch.key, toKey: "step-2" });
    const flow = graphFlowOf({ nodes: [...trunk, branch], edges });
    const geo = overviewGeometryOf(flow, 288, overviewHeightPxOf(flow), 6);
    expect(flow.layers).toHaveLength(MAX_GRAPH_NODES - 1);
    expect(geo.nodes).toHaveLength(MAX_GRAPH_NODES);
    expect(geo.edges).toHaveLength(edges.length);
    expect(geo.height).toBe(72);
    expect(geo.nodes.every((node) => node.h >= 6)).toBe(true);
    const trunkArm = geo.nodes.find((node) => node.key === "step-1")!;
    const branchArm = geo.nodes.find((node) => node.key === branch.key)!;
    expect(branchArm.x).toBe(trunkArm.x);
    expect(branchArm.y - (trunkArm.y + trunkArm.h)).toBeGreaterThan(3);
    const branchSource = geo.nodes.find((node) => node.key === "step-0")!;
    const edge = geo.edges.find(({ fromKey, toKey }) => fromKey === branchSource.key && toKey === branch.key)!;
    const coords = edge.d.match(/[\d.]+/g)!.map(Number);
    expect(coords[0]).toBeCloseTo(branchSource.x + branchSource.w, 0);
    expect(coords[1]).toBeCloseTo(branchSource.y + branchSource.h / 2, 0);
    expect(coords.at(-2)).toBeCloseTo(branchArm.x, 0);
    expect(coords.at(-1)).toBeCloseTo(branchArm.y + branchArm.h / 2, 0);
  });

  it("gives desktop branches their natural row height even when a narrow rail compresses columns", () => {
    const nodes = Array.from({ length: 23 }, (_, i) => makeNode(`s${i}`, { sortOrder: i }));
    const edges = nodes.slice(1, 17).map((n, i) => ({ fromKey: nodes[i]!.key, toKey: n.key }));
    for (const n of nodes.slice(17)) edges.push({ fromKey: "s0", toKey: n.key }, { fromKey: n.key, toKey: "s2" });
    const flow = graphFlowOf({ nodes, edges });
    for (const rem of [16, 19]) {
      const height = overviewHeightPxOf(flow, rem, true);
      expect(height).toBeGreaterThan(overviewHeightPxOf(flow, rem));
      const desktop = overviewGeometryOf(flow, 288, height, 6, rem, true);
      const touch = overviewGeometryOf(flow, 288, height, 6, rem);
      expect(desktop).not.toBe(touch);
      expect(desktop.nodes.every((n) => n.h >= rem * 0.85)).toBe(true);
      expect(desktop.edges.map((e) => [e.fromKey, e.toKey])).toEqual(edges.map((e) => [e.fromKey, e.toKey]));
      expect(desktop.nodes.find((n) => n.key === "s17")!.y).toBeGreaterThan(desktop.nodes.find((n) => n.key === "s1")!.y + rem);
    }
  });

  it("adds only the height needed to keep a maximum-width branch legible and non-overlapping", () => {
    const nodes = Array.from({ length: MAX_GRAPH_NODES }, (_, index) => makeNode(`step-${index}`, { sortOrder: index }));
    const flow = graphFlowOf({ nodes, edges: nodes.slice(1).map((node) => ({ fromKey: nodes[0]!.key, toKey: node.key })) });
    const geo = overviewGeometryOf(flow, 288, overviewHeightPxOf(flow), 6);
    const branches = geo.nodes.slice(1);
    expect(branches).toHaveLength(MAX_GRAPH_NODES - 1);
    expect(branches.every((node) => node.h >= 6 && node.y > 0 && node.y + node.h < geo.height)).toBe(true);
    for (const [index, node] of branches.slice(1).entries()) {
      expect(node.y).toBeGreaterThan(branches[index]!.y + branches[index]!.h);
    }
  });

  it("scales Overview height proportionally with root remPx and routes skip-column edges without crossing intermediate blocks", () => {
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
    const compactH = overviewHeightPxOf(flow, 16);
    const xlH = overviewHeightPxOf(flow, 20.5);
    expect(xlH).toBeGreaterThan(compactH);

    const geo = overviewGeometryOf(flow, 520, compactH, 6);
    const skipEdge = geo.edges.find((e) => e.fromKey === "docs_sync" && e.toKey === "release_notes")!;
    const match = /C[0-9.]+ [0-9.]+ [0-9.]+ ([0-9.]+) [0-9.]+ ([0-9.]+) H/.exec(skipEdge.d);
    expect(match).not.toBeNull();
    const channelY = Number(match![2]);
    const byKey = new Map(geo.nodes.map((n) => [n.key, n]));
    const fromX = byKey.get("docs_sync")!.x;
    const toX = byKey.get("release_notes")!.x;
    for (const node of geo.nodes) {
      if (node.x <= fromX || node.x >= toX) continue;
      expect(channelY < node.y || channelY > node.y + node.h).toBe(true);
    }
  });
});

describe("edgeVisualOf", () => {
  it("keeps distinct edge semantics and cancellation dashes", () => {
    expect(edgeVisualOf("done", "done")).toMatchObject({ tone: "completed", dash: "" });
    expect(edgeVisualOf("done", "failed")).toMatchObject({ tone: "active", dash: "" });
    expect(edgeVisualOf("failed", "pending")).toMatchObject({ tone: "unsatisfied", dash: "3 2.5" });
    expect(edgeVisualOf("waiting", "pending")).toMatchObject({ tone: "unsatisfied", dash: "3 2.5" });
    expect(edgeVisualOf("done", "flagged")).toMatchObject({ tone: "active", dash: "" });
    expect(edgeVisualOf("flagged", "pending")).toMatchObject({ tone: "unsatisfied", dash: "3 2.5" });
    expect(edgeVisualOf("waiting_pm", "pending")).toMatchObject({ tone: "unsatisfied", dash: "3 2.5" });
    expect(edgeVisualOf("running", "pending")).toMatchObject({ tone: "active", dash: "" });
    expect(edgeVisualOf("done", "cancelled")).toMatchObject({ tone: "cancelled", dash: "2 2.5" });

    expect(edgeVisualOf("cancelled", "pending").minimapDash).toBe("2 2");
    expect(edgeVisualOf("waiting", "pending").minimapDash).toBe("");
  });
});

describe("activeFrontierStepsOf & causalSetsOf", () => {
  it("orders active frontier steps by waiting > failed > flagged > running > waiting_pm with WeakMap caching", () => {
    const flow = graphFlowOf({
      nodes: [
        makeNode("s_done", { status: "done", sortOrder: 0 }),
        makeNode("s_run", { status: "running", sortOrder: 1 }),
        makeNode("s_flag", { status: "waiting", waitingFor: "pm", waitReason: "flagged", sortOrder: 2 }),
        makeNode("s_fail", { status: "waiting", waitingFor: "pm", waitReason: "review_failed", sortOrder: 3 }),
        makeNode("s_wait", { status: "waiting", waitingFor: "user", sortOrder: 4 }),
        makeNode("s_pm", { status: "waiting", waitingFor: "pm", sortOrder: 5 }),
        makeNode("s_pend", { status: "pending", sortOrder: 6 }),
      ],
      edges: [],
    });
    const frontier = activeFrontierStepsOf(flow);
    expect(activeFrontierStepsOf(flow)).toBe(frontier);
    expect(frontier.map((s) => s.key)).toEqual(["s_wait", "s_fail", "s_flag", "s_run", "s_pm"]);
  });

  it("maps skipped steps in completed graphs to distinct skipped status", () => {
    const flow = completedFlowOf({
      kind: "graph",
      graphId: 42,
      title: "Completed with skip",
      outcome: "done",
      finishedAt: 1_000,
      prUrl: null,
      steps: [
        { key: "a", title: "Done step", skipped: false, done: true },
        { key: "b", title: "Skipped step", skipped: true, done: true },
      ],
      edges: [{ fromKey: "a", toKey: "b" }],
    });
    expect(flow.byKey.get("a")?.status).toBe("done");
    expect(flow.byKey.get("b")?.status).toBe("skipped");
  });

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
});
