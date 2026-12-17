import { LRUCache } from "lru-cache";
import type { CompletedWorkItem, TaskEdge, TaskGraph, TaskNodeKey } from "../shared/index.ts";
import { GRAPH_FLOW_REM, LAYOUT_CACHE_PER_ARRAY_MAX } from "./limits.ts";
import { nodeWorkStatusOf, WORK_STATUS_META, type WorkStatus } from "./work-status.ts";

// Invariant: graph layout, overview geometry, frontier ordering, and causal spotlight are pure WeakMap-cached functions.

export interface FlowStep {
  readonly key: TaskNodeKey;
  readonly title: string;
  readonly status: WorkStatus;
  readonly parents: readonly TaskNodeKey[];
  readonly children: readonly TaskNodeKey[];
  readonly rank: number;
  readonly track: number;
  readonly index: number;
}

export interface GraphFlow {
  readonly steps: readonly FlowStep[];
  readonly layers: readonly (readonly FlowStep[])[];
  readonly edges: readonly TaskEdge[];
  readonly byKey: ReadonlyMap<TaskNodeKey, FlowStep>;
  readonly trackCount: number;
  readonly maxInLayer: number;
}

export type EdgeTone = "completed" | "active" | "unsatisfied" | "cancelled" | "neutral";

export interface EdgeVisual {
  readonly tone: EdgeTone;
  readonly width: number;
  readonly dash: string;
  readonly minimapDash: string;
}

export interface OverviewNode {
  readonly key: TaskNodeKey;
  readonly title: string;
  readonly status: WorkStatus;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly fill: string;
}

export interface OverviewEdge {
  readonly fromKey: TaskNodeKey;
  readonly toKey: TaskNodeKey;
  readonly d: string;
  readonly dash: string;
  readonly tone: EdgeTone;
}

export interface OverviewGeometry {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly offX: number;
  readonly offY: number;
  readonly nodes: readonly OverviewNode[];
  readonly edges: readonly OverviewEdge[];
}

export interface CausalSets {
  readonly focus: TaskNodeKey | null;
  readonly ancestors: ReadonlySet<TaskNodeKey>;
  readonly descendants: ReadonlySet<TaskNodeKey>;
  readonly active: ReadonlySet<TaskNodeKey> | null;
}

interface RawStep {
  key: TaskNodeKey;
  title: string;
  status: WorkStatus;
}

interface VirtualNode {
  readonly key: TaskNodeKey;
  readonly title: string;
  readonly status: WorkStatus;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly col: number;
  readonly track: number;
}

interface VirtualEdge {
  readonly fromKey: TaskNodeKey;
  readonly toKey: TaskNodeKey;
  readonly targetPortY: number;
  readonly bypassChannelY: number | null;
  readonly visual: EdgeVisual;
}

interface VirtualDag {
  readonly width: number;
  readonly height: number;
  readonly totalRows: number;
  readonly gapX: number;
  readonly nodes: readonly VirtualNode[];
  readonly edges: readonly VirtualEdge[];
  readonly byKey: ReadonlyMap<TaskNodeKey, VirtualNode>;
}

const EMPTY_SET: ReadonlySet<TaskNodeKey> = new Set();
const EMPTY_CAUSAL: CausalSets = { focus: null, ancestors: EMPTY_SET, descendants: EMPTY_SET, active: null };
const NO_FRONTIER: readonly FlowStep[] = [];

const graphFlowCache = new WeakMap<Pick<TaskGraph, "nodes" | "edges">, GraphFlow>();
const completedFlowCache = new WeakMap<Extract<CompletedWorkItem, { kind: "graph" }>, GraphFlow>();
const virtualDagCache = new WeakMap<GraphFlow, VirtualDag>();
const overviewCache = new WeakMap<GraphFlow, LRUCache<string, OverviewGeometry>>();
const frontierCache = new WeakMap<GraphFlow, readonly FlowStep[]>();
const causalCache = new WeakMap<GraphFlow, Map<TaskNodeKey, CausalSets>>();

const round1 = (n: number): number => Math.round(n * 10) / 10;
const BASE_REM_PX = 16;
const MIN_BRANCH_SCALE = 6 / (GRAPH_FLOW_REM.nodeH * BASE_REM_PX);

const FRONTIER_ORDER: Partial<Record<WorkStatus, number>> = {
  waiting: 0,
  failed: 1,
  flagged: 2,
  running: 3,
  waiting_pm: 4,
};

function buildFlow(orderedRaw: readonly RawStep[], rawEdges: readonly TaskEdge[]): GraphFlow {
  if (orderedRaw.length === 0) {
    return { steps: [], layers: [], edges: [], byKey: new Map(), trackCount: 0, maxInLayer: 0 };
  }
  const indexByKey = new Map<TaskNodeKey, number>();
  const parentsMap = new Map<TaskNodeKey, TaskNodeKey[]>();
  const childrenMap = new Map<TaskNodeKey, TaskNodeKey[]>();
  const inDeg = new Map<TaskNodeKey, number>();
  const rankMap = new Map<TaskNodeKey, number>();

  orderedRaw.forEach((step, idx) => {
    indexByKey.set(step.key, idx);
    parentsMap.set(step.key, []);
    childrenMap.set(step.key, []);
    inDeg.set(step.key, 0);
    rankMap.set(step.key, 0);
  });

  const edges: TaskEdge[] = [];
  const seenEdge = new Set<string>();
  for (const edge of rawEdges) {
    if (edge.fromKey === edge.toKey || !indexByKey.has(edge.fromKey) || !indexByKey.has(edge.toKey)) continue;
    const sig = `${edge.fromKey}\0${edge.toKey}`;
    if (seenEdge.has(sig)) continue;
    seenEdge.add(sig);
    edges.push(edge);
    childrenMap.get(edge.fromKey)!.push(edge.toKey);
    parentsMap.get(edge.toKey)!.push(edge.fromKey);
    inDeg.set(edge.toKey, (inDeg.get(edge.toKey) ?? 0) + 1);
  }

  const topo: TaskNodeKey[] = [];
  for (const step of orderedRaw) {
    if ((inDeg.get(step.key) ?? 0) === 0) topo.push(step.key);
  }
  for (let i = 0; i < topo.length; i++) {
    const u = topo[i]!;
    const uRank = rankMap.get(u) ?? 0;
    for (const v of childrenMap.get(u) ?? []) {
      if (uRank + 1 > (rankMap.get(v) ?? 0)) rankMap.set(v, uRank + 1);
      const nextDeg = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nextDeg);
      if (nextDeg === 0) topo.push(v);
    }
  }
  // Defensive fallback if malformed data ever contains a cycle.
  for (const step of orderedRaw) {
    if (!topo.includes(step.key)) topo.push(step.key);
  }

  const trackOf = new Map<TaskNodeKey, number>();
  const roots = orderedRaw.filter((s) => (parentsMap.get(s.key)?.length ?? 0) === 0);
  roots.forEach((root, idx) => trackOf.set(root.key, idx));
  let nextFallbackTrack = Math.max(1, roots.length);
  for (const key of topo) {
    if (trackOf.has(key)) continue;
    const ps = parentsMap.get(key) ?? [];
    if (ps.length === 0) {
      trackOf.set(key, nextFallbackTrack++);
      continue;
    }
    let chosen = trackOf.get(ps[0]!) ?? 0;
    if (ps.length > 1) {
      const dedicated = ps.find((p) => (childrenMap.get(p)?.length ?? 0) === 1);
      if (dedicated !== undefined) chosen = trackOf.get(dedicated) ?? chosen;
      else chosen = Math.max(...ps.map((p) => trackOf.get(p) ?? 0));
    }
    trackOf.set(key, chosen);
  }

  const byKey = new Map<TaskNodeKey, FlowStep>();
  const steps: FlowStep[] = orderedRaw.map((raw, idx) => {
    const step: FlowStep = {
      key: raw.key,
      title: raw.title,
      status: raw.status,
      parents: parentsMap.get(raw.key) ?? [],
      children: childrenMap.get(raw.key) ?? [],
      rank: rankMap.get(raw.key) ?? 0,
      track: trackOf.get(raw.key) ?? 0,
      index: idx,
    };
    byKey.set(raw.key, step);
    return step;
  });

  const byRank = new Map<number, FlowStep[]>();
  for (const step of steps) {
    const list = byRank.get(step.rank);
    if (list) list.push(step);
    else byRank.set(step.rank, [step]);
  }
  const layers = [...byRank.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([, list]) => list.toSorted((a, b) => a.track - b.track || a.index - b.index));

  for (let pass = 0; pass < 2; pass++) {
    for (let li = 1; li < layers.length; li++) {
      const prevPos = new Map<TaskNodeKey, number>();
      layers[li - 1]!.forEach((s, i) => prevPos.set(s.key, i));
      const score = (step: FlowStep): number => {
        const direct = step.parents.filter((p) => prevPos.has(p));
        if (direct.length === 0) return step.track * 10 + 5;
        return direct.reduce((sum, p) => sum + (prevPos.get(p) ?? 0), 0) / direct.length;
      };
      layers[li] = layers[li]!.toSorted((a, b) => a.track - b.track || score(a) - score(b) || a.index - b.index);
    }
  }

  const maxTrack = steps.reduce((max, s) => Math.max(max, s.track), 0);
  const maxInLayer = layers.reduce((max, l) => Math.max(max, l.length), 0);
  return { steps, layers, edges, byKey, trackCount: maxTrack + 1, maxInLayer };
}

export function graphFlowOf(graph: Pick<TaskGraph, "nodes" | "edges"> & Partial<Pick<TaskGraph, "status">>): GraphFlow {
  const hit = graphFlowCache.get(graph);
  if (hit !== undefined) return hit;
  const sorted = graph.nodes.toSorted((a, b) => a.sortOrder - b.sortOrder || a.key.localeCompare(b.key));
  const raw: RawStep[] = sorted.map((node) => ({
    key: node.key,
    title: node.title,
    status: nodeWorkStatusOf(node, graph.status),
  }));
  const flow = buildFlow(raw, graph.edges);
  graphFlowCache.set(graph, flow);
  return flow;
}

export function completedFlowOf(item: Extract<CompletedWorkItem, { kind: "graph" }>): GraphFlow {
  const hit = completedFlowCache.get(item);
  if (hit !== undefined) return hit;
  const raw: RawStep[] = item.steps.map((step) => {
    const done = item.outcome === "done" || step.done === true;
    return {
      key: step.key,
      title: step.title,
      status: done ? (step.skipped ? "skipped" : "done") : "cancelled",
    };
  });
  const flow = buildFlow(raw, item.edges);
  completedFlowCache.set(item, flow);
  return flow;
}

export function edgeVisualOf(fromStatus: WorkStatus, toStatus: WorkStatus): EdgeVisual {
  if (fromStatus === "cancelled" || toStatus === "cancelled") {
    return { tone: "cancelled", width: 1.1, dash: "2 2.5", minimapDash: "2 2" };
  }
  if (
    (fromStatus === "failed" || fromStatus === "waiting" || fromStatus === "flagged" || fromStatus === "waiting_pm" || fromStatus === "pending") &&
    toStatus === "pending"
  ) {
    return { tone: "unsatisfied", width: 1.2, dash: "3 2.5", minimapDash: "" };
  }
  if (
    fromStatus === "running" ||
    toStatus === "running" ||
    toStatus === "failed" ||
    toStatus === "waiting" ||
    fromStatus === "flagged" ||
    toStatus === "flagged"
  ) {
    return { tone: "active", width: 1.35, dash: "", minimapDash: "" };
  }
  if ((fromStatus === "done" || fromStatus === "skipped") && (toStatus === "done" || toStatus === "skipped")) {
    return { tone: "completed", width: 1.2, dash: "", minimapDash: "" };
  }
  return { tone: "neutral", width: 1.2, dash: "", minimapDash: "" };
}

function computeTargetPorts(
  edges: readonly TaskEdge[],
  byKey: ReadonlyMap<TaskNodeKey, VirtualNode>,
  portInset: number,
  portMaxStep: number,
): Map<string, number> {
  const incomingByTarget = new Map<TaskNodeKey, { fromKey: TaskNodeKey; srcY: number }[]>();
  for (const edge of edges) {
    const a = byKey.get(edge.fromKey);
    const b = byKey.get(edge.toKey);
    if (a === undefined || b === undefined) continue;
    const list = incomingByTarget.get(edge.toKey) ?? [];
    list.push({ fromKey: edge.fromKey, srcY: a.y + a.h / 2 });
    incomingByTarget.set(edge.toKey, list);
  }
  const portYBySig = new Map<string, number>();
  for (const [toKey, list] of incomingByTarget) {
    const target = byKey.get(toKey)!;
    const midY = target.y + target.h / 2;
    if (list.length === 1) {
      portYBySig.set(`${list[0]!.fromKey}\0${toKey}`, round1(midY));
      continue;
    }
    list.sort((a, b) => a.srcY - b.srcY || a.fromKey.localeCompare(b.fromKey));
    const usable = Math.max(8, target.h - portInset * 2);
    const step = Math.min(portMaxStep, usable / (list.length - 1));
    const totalSpan = step * (list.length - 1);
    const startY = midY - totalSpan / 2;
    list.forEach((entry, idx) => {
      portYBySig.set(`${entry.fromKey}\0${toKey}`, round1(startY + idx * step));
    });
  }
  return portYBySig;
}

function isHorizontalSpanObstructed(y: number, fromCol: number, toCol: number, nodes: readonly VirtualNode[]): boolean {
  for (const node of nodes) {
    if (node.col <= fromCol || node.col >= toCol) continue;
    if (y >= node.y - 4 && y <= node.y + node.h + 4) return true;
  }
  return false;
}

function pickBypassChannelY(
  a: VirtualNode,
  y1: number,
  y2: number,
  toCol: number,
  gapY: number,
  allNodes: readonly VirtualNode[],
): number {
  const inter = allNodes.filter((n) => n.col > a.col && n.col < toCol);
  if (inter.length === 0) return y1;
  const minTop = Math.min(...inter.map((n) => n.y));
  const maxBot = Math.max(...inter.map((n) => n.y + n.h));
  const margin = Math.max(8, gapY * 0.55);
  const candidates = new Set<number>([round1(minTop - margin), round1(maxBot + margin)]);
  const sortedByY = inter.toSorted((u, v) => u.y - v.y);
  for (let i = 0; i < sortedByY.length - 1; i++) {
    const upperBot = sortedByY[i]!.y + sortedByY[i]!.h;
    const lowerTop = sortedByY[i + 1]!.y;
    if (lowerTop - upperBot >= 10) {
      candidates.add(round1((upperBot + lowerTop) / 2));
    }
  }
  const clear = [...candidates].filter((cy) => !isHorizontalSpanObstructed(cy, a.col, toCol, allNodes));
  const pool = clear.length > 0 ? clear : [round1(maxBot + margin)];
  let best = pool[0]!;
  let bestCost = Math.abs(best - y1) + Math.abs(best - y2);
  for (let i = 1; i < pool.length; i++) {
    const cy = pool[i]!;
    const cost = Math.abs(cy - y1) + Math.abs(cy - y2);
    if (cost < bestCost) {
      best = cy;
      bestCost = cost;
    }
  }
  return best;
}

function virtualDagOf(flow: GraphFlow): VirtualDag {
  const hit = virtualDagCache.get(flow);
  if (hit !== undefined) return hit;

  const baseRem = BASE_REM_PX;
  const nodeW = Math.round(GRAPH_FLOW_REM.nodeW * baseRem);
  const nodeH = Math.round(GRAPH_FLOW_REM.nodeH * baseRem);
  const gapX = Math.round(GRAPH_FLOW_REM.gapX * baseRem);
  const gapY = Math.round(GRAPH_FLOW_REM.gapY * baseRem);
  const padX = Math.round(GRAPH_FLOW_REM.padX * baseRem);
  const padY = Math.round(GRAPH_FLOW_REM.padY * baseRem);

  if (flow.layers.length === 0) {
    const empty: VirtualDag = { width: padX * 2, height: padY * 2, totalRows: 1, gapX, nodes: [], edges: [], byKey: new Map() };
    virtualDagCache.set(flow, empty);
    return empty;
  }

  const trackBaseY = new Map<number, number>();
  const trackLaneCount = new Map<number, number>();
  let totalRows = 0;
  let yOffset = padY;
  for (let t = 0; t < flow.trackCount; t++) {
    trackBaseY.set(t, yOffset);
    let maxInTrackRank = 1;
    for (const layer of flow.layers) {
      const count = layer.filter((s) => s.track === t).length;
      if (count > maxInTrackRank) maxInTrackRank = count;
    }
    trackLaneCount.set(t, maxInTrackRank);
    totalRows += maxInTrackRank;
    yOffset += maxInTrackRank * nodeH + Math.max(0, maxInTrackRank - 1) * gapY + (t + 1 < flow.trackCount ? gapY : 0);
  }

  const skipCrossedCols = new Set<number>();
  for (const edge of flow.edges) {
    const fromStep = flow.byKey.get(edge.fromKey);
    const toStep = flow.byKey.get(edge.toKey);
    if (fromStep === undefined || toStep === undefined) continue;
    for (let col = fromStep.rank + 1; col < toStep.rank; col++) {
      skipCrossedCols.add(col);
    }
  }

  const nodes: VirtualNode[] = [];
  const byKey = new Map<TaskNodeKey, VirtualNode>();
  flow.layers.forEach((layer, colIdx) => {
    const byTrack = new Map<number, FlowStep[]>();
    for (const step of layer) {
      const list = byTrack.get(step.track);
      if (list) list.push(step);
      else byTrack.set(step.track, [step]);
    }
    for (const [track, trackSteps] of byTrack) {
      const baseY = trackBaseY.get(track) ?? padY;
      const tLanes = trackLaneCount.get(track) ?? 1;
      trackSteps.forEach((step, idx) => {
        let y = baseY + idx * (nodeH + gapY);
        if (flow.trackCount === 1 && layer.length === 1 && tLanes > 1 && !skipCrossedCols.has(colIdx)) {
          y = baseY + ((tLanes - 1) * (nodeH + gapY)) / 2;
        }
        const placed: VirtualNode = {
          key: step.key,
          title: step.title,
          status: step.status,
          x: padX + colIdx * (nodeW + gapX),
          y: Math.round(y),
          w: nodeW,
          h: nodeH,
          col: colIdx,
          track,
        };
        nodes.push(placed);
        byKey.set(step.key, placed);
      });
    }
  });

  const portInset = GRAPH_FLOW_REM.portInset * baseRem;
  const portMaxStep = GRAPH_FLOW_REM.portMaxStep * baseRem;
  const portYBySig = computeTargetPorts(flow.edges, byKey, portInset, portMaxStep);

  let minEdgeY = Number.POSITIVE_INFINITY;
  let maxEdgeY = 0;
  const rawEdges: VirtualEdge[] = [];
  for (const edge of flow.edges) {
    const a = byKey.get(edge.fromKey);
    const b = byKey.get(edge.toKey);
    if (a === undefined || b === undefined) continue;
    const centerY = round1(b.y + b.h / 2);
    const targetPortY = b.col === a.col + 1 ? centerY : portYBySig.get(`${edge.fromKey}\0${edge.toKey}`) ?? centerY;
    const y1 = round1(a.y + a.h / 2);
    const bypassChannelY =
      b.col - a.col > 1 && isHorizontalSpanObstructed(y1, a.col, b.col, nodes)
        ? pickBypassChannelY(a, y1, targetPortY, b.col, gapY, nodes)
        : null;
    const lo = bypassChannelY === null ? Math.min(y1, targetPortY) : Math.min(y1, targetPortY, bypassChannelY);
    const hi = bypassChannelY === null ? Math.max(y1, targetPortY) : Math.max(y1, targetPortY, bypassChannelY);
    if (lo < minEdgeY) minEdgeY = lo;
    if (hi > maxEdgeY) maxEdgeY = hi;
    rawEdges.push({
      fromKey: edge.fromKey,
      toKey: edge.toKey,
      targetPortY,
      bypassChannelY,
      visual: edgeVisualOf(a.status, b.status),
    });
  }

  const shiftY = minEdgeY < 6 ? Math.ceil(6 - minEdgeY) : 0;
  const finalNodes = shiftY === 0 ? nodes : nodes.map((n) => ({ ...n, y: n.y + shiftY }));
  const finalByKey = shiftY === 0 ? byKey : new Map(finalNodes.map((n) => [n.key, n]));
  const finalEdges =
    shiftY === 0
      ? rawEdges
      : rawEdges.map((e) => ({
          ...e,
          targetPortY: round1(e.targetPortY + shiftY),
          bypassChannelY: e.bypassChannelY === null ? null : round1(e.bypassChannelY + shiftY),
        }));

  const width = padX * 2 + flow.layers.length * nodeW + Math.max(0, flow.layers.length - 1) * gapX;
  const contentBottom = Math.max(yOffset, maxEdgeY + 6);
  const height = Math.round(contentBottom + shiftY + padY);
  const dag: VirtualDag = {
    width,
    height,
    totalRows: Math.max(1, totalRows),
    gapX,
    nodes: finalNodes,
    edges: finalEdges,
    byKey: finalByKey,
  };
  virtualDagCache.set(flow, dag);
  return dag;
}

export function overviewHeightPxOf(flow: GraphFlow, remPx = BASE_REM_PX, desktop = false): number {
  const safeRem = Number.isFinite(remPx) && remPx > 0 ? remPx : BASE_REM_PX;
  const dag = virtualDagOf(flow);
  if (desktop) {
    return Math.round(Math.max(GRAPH_FLOW_REM.minimapH, dag.height / BASE_REM_PX + 2 * GRAPH_FLOW_REM.minimapPad) * safeRem);
  }
  const heightRem = Math.min(
    GRAPH_FLOW_REM.minimapMaxH,
    GRAPH_FLOW_REM.minimapH + Math.max(0, dag.totalRows - 2) * GRAPH_FLOW_REM.minimapRowStep,
  );
  // Only very tall graphs exceed the compact strip height; allow room for separated branch hits.
  const minimumHeight = Math.ceil(dag.height * MIN_BRANCH_SCALE) + 2 * Math.round(GRAPH_FLOW_REM.minimapPad * safeRem);
  return Math.max(Math.round(heightRem * safeRem), minimumHeight);
}

export function overviewGeometryOf(flow: GraphFlow, widthPx: number, heightPx: number, padPx: number, remPx = BASE_REM_PX, desktop = false): OverviewGeometry {
  const w = Math.max(120, Math.round(widthPx));
  const h = Math.max(32, Math.round(heightPx));
  const pad = Math.max(2, Math.round(padPx));
  const safeRem = Number.isFinite(remPx) && remPx > 0 ? remPx : BASE_REM_PX;
  const cacheKey = `${w}:${h}:${pad}:${safeRem}:${desktop}`;
  let cache = overviewCache.get(flow);
  if (cache === undefined) {
    cache = new LRUCache<string, OverviewGeometry>({ max: LAYOUT_CACHE_PER_ARRAY_MAX });
    overviewCache.set(flow, cache);
  }
  const hit = cache.get(cacheKey);
  if (hit !== undefined) return hit;

  const dag = virtualDagOf(flow);
  const scaleX = (w - pad * 2) / Math.max(1, dag.width);
  const fitY = (h - pad * 2) / Math.max(1, dag.height);
  const scale = Math.min(scaleX, fitY, safeRem / BASE_REM_PX);
  const branchScale = desktop ? safeRem / BASE_REM_PX : MIN_BRANCH_SCALE;
  const scaleY = dag.totalRows === 1 ? scale : Math.max(scale, Math.min(fitY, branchScale));
  const offX = (w - dag.width * scale) / 2;
  const offY = (h - dag.height * scaleY) / 2;

  const edges: OverviewEdge[] = [];
  for (const edge of dag.edges) {
    const a = dag.byKey.get(edge.fromKey);
    const b = dag.byKey.get(edge.toKey);
    if (a === undefined || b === undefined) continue;
    const x1 = round1(offX + (a.x + a.w) * scale);
    const y1 = round1(offY + (a.y + a.h / 2) * scaleY);
    const x2 = round1(offX + b.x * scale);
    const y2 = round1(offY + edge.targetPortY * scaleY);
    let d: string;
    if (edge.bypassChannelY !== null) {
      const cy = round1(offY + edge.bypassChannelY * scaleY);
      const elbowStart = round1(x1 + dag.gapX * 0.6 * scale);
      const elbowEnd = round1(x2 - dag.gapX * 0.85 * scale);
      const c1 = round1((x1 + elbowStart) / 2);
      const c2 = round1((elbowEnd + x2) / 2);
      d = `M${x1} ${y1} C${c1} ${y1} ${c1} ${cy} ${elbowStart} ${cy} H${elbowEnd} C${c2} ${cy} ${c2} ${y2} ${x2} ${y2}`;
    } else if (Math.abs(y1 - y2) < 0.8) {
      d = `M${x1} ${y1} H${x2}`;
    } else {
      const cx = round1((x1 + x2) / 2);
      d = b.col === a.col + 1
        ? `M${x1} ${y1} H${cx} V${y2} H${x2}`
        : `M${x1} ${y1} C${cx} ${y1} ${cx} ${y2} ${x2} ${y2}`;
    }
    edges.push({
      fromKey: edge.fromKey,
      toKey: edge.toKey,
      d,
      dash: edge.visual.minimapDash,
      tone: edge.visual.tone,
    });
  }

  const maxRowH = Math.max(6, h - pad * 2);
  const nodes: OverviewNode[] = dag.nodes.map((node) => {
    const rawW = node.w * scale;
    const rawH = node.h * scaleY;
    const bw = round1(Math.max(Math.min(4, (node.w + dag.gapX / 2) * scale), rawW));
    const bh = round1(dag.totalRows === 1 ? Math.max(10, Math.min(maxRowH, rawH)) : rawH);
    const cx = offX + (node.x + node.w / 2) * scale;
    const cy = offY + (node.y + node.h / 2) * scaleY;
    return {
      key: node.key,
      title: node.title,
      status: node.status,
      x: round1(cx - bw / 2),
      y: round1(cy - bh / 2),
      w: bw,
      h: bh,
      fill: `var(${WORK_STATUS_META[node.status].minimapToken})`,
    };
  });

  const geometry: OverviewGeometry = { width: w, height: h, scale, offX, offY, nodes, edges };
  cache.set(cacheKey, geometry);
  return geometry;
}

export function activeFrontierStepsOf(flow: GraphFlow): readonly FlowStep[] {
  const hit = frontierCache.get(flow);
  if (hit !== undefined) return hit;
  const list = flow.steps
    .filter((step) => FRONTIER_ORDER[step.status] !== undefined)
    .toSorted((a, b) => (FRONTIER_ORDER[a.status] ?? 9) - (FRONTIER_ORDER[b.status] ?? 9) || a.index - b.index);
  const result = list.length === 0 ? NO_FRONTIER : list;
  frontierCache.set(flow, result);
  return result;
}

export function causalSetsOf(flow: GraphFlow, focusKey: TaskNodeKey | null): CausalSets {
  if (focusKey === null || !flow.byKey.has(focusKey)) return EMPTY_CAUSAL;
  let byFocus = causalCache.get(flow);
  if (byFocus === undefined) {
    byFocus = new Map();
    causalCache.set(flow, byFocus);
  }
  const hit = byFocus.get(focusKey);
  if (hit !== undefined) return hit;

  const ancestors = new Set<TaskNodeKey>();
  const upStack = [...(flow.byKey.get(focusKey)?.parents ?? [])];
  while (upStack.length > 0) {
    const k = upStack.pop()!;
    if (ancestors.has(k)) continue;
    ancestors.add(k);
    for (const p of flow.byKey.get(k)?.parents ?? []) upStack.push(p);
  }

  const descendants = new Set<TaskNodeKey>();
  const downStack = [...(flow.byKey.get(focusKey)?.children ?? [])];
  while (downStack.length > 0) {
    const k = downStack.pop()!;
    if (descendants.has(k)) continue;
    descendants.add(k);
    for (const c of flow.byKey.get(k)?.children ?? []) downStack.push(c);
  }

  const sets: CausalSets = {
    focus: focusKey,
    ancestors,
    descendants,
    active: new Set<TaskNodeKey>([focusKey, ...ancestors, ...descendants]),
  };
  byFocus.set(focusKey, sets);
  return sets;
}

export function isEdgeHighlighted(fromKey: TaskNodeKey, toKey: TaskNodeKey, causal: CausalSets): boolean {
  if (causal.active === null) return true;
  if (!causal.active.has(fromKey) || !causal.active.has(toKey)) return false;
  if (causal.ancestors.has(fromKey) && (causal.ancestors.has(toKey) || causal.focus === toKey)) return true;
  return (causal.focus === fromKey || causal.descendants.has(fromKey)) && causal.descendants.has(toKey);
}
