import type { CompletedWorkItem, TaskEdge, TaskGraph, TaskNodeKey } from "../shared/index.ts";
import { GRAPH_FLOW_REM, GRAPH_SMALL_LINEAR_MAX_STEPS } from "./limits.ts";
import { nodeWorkStatusOf, WORK_STATUS_META, type WorkStatus } from "./work-status.ts";

// Invariant: graph layout, edge styling, and causal spotlight are pure WeakMap-cached functions of graph data and scale.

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
  readonly color: string;
  readonly width: number;
  readonly dash: string;
  readonly minimapDash: string;
}

export interface PlacedDagNode {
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

export interface PlacedDagEdge {
  readonly fromKey: TaskNodeKey;
  readonly toKey: TaskNodeKey;
  readonly d: string;
  readonly arrowD: string;
  readonly visual: EdgeVisual;
  readonly targetPortY: number;
}

export interface DagLayout {
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly PlacedDagNode[];
  readonly edges: readonly PlacedDagEdge[];
  readonly byKey: ReadonlyMap<TaskNodeKey, PlacedDagNode>;
  readonly gapX: number;
}

export interface CausalSets {
  readonly focus: TaskNodeKey | null;
  readonly ancestors: ReadonlySet<TaskNodeKey>;
  readonly descendants: ReadonlySet<TaskNodeKey>;
  readonly active: ReadonlySet<TaskNodeKey> | null;
}

export interface GraphPresentation {
  readonly mode: "horizontal" | "compact-linear";
  readonly showMinimap: boolean;
}

export interface MinimapNode {
  readonly key: TaskNodeKey;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly fill: string;
}

export interface MinimapEdge {
  readonly fromKey: TaskNodeKey;
  readonly toKey: TaskNodeKey;
  readonly d: string;
  readonly color: string;
  readonly dash: string;
}

export interface MinimapGeometry {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly offX: number;
  readonly offY: number;
  readonly nodes: readonly MinimapNode[];
  readonly edges: readonly MinimapEdge[];
}

interface RawStep {
  key: TaskNodeKey;
  title: string;
  status: WorkStatus;
}

const EMPTY_SET: ReadonlySet<TaskNodeKey> = new Set();
const EMPTY_CAUSAL: CausalSets = { focus: null, ancestors: EMPTY_SET, descendants: EMPTY_SET, active: null };

const graphFlowCache = new WeakMap<Pick<TaskGraph, "nodes" | "edges">, GraphFlow>();
const completedFlowCache = new WeakMap<Extract<CompletedWorkItem, { kind: "graph" }>, GraphFlow>();
const horizontalDagCache = new WeakMap<GraphFlow, Map<string, DagLayout>>();
const causalCache = new WeakMap<GraphFlow, Map<TaskNodeKey, CausalSets>>();

const round1 = (n: number): number => Math.round(n * 10) / 10;

const FRONTIER_PRIORITY: readonly WorkStatus[] = ["failed", "waiting", "flagged", "running", "waiting_pm", "pending"];
const ACTIVE_FRONTIER_STATUSES: ReadonlySet<WorkStatus> = new Set(FRONTIER_PRIORITY);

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
  const raw: RawStep[] = item.steps.map((step) => ({
    key: step.key,
    title: step.title,
    status: item.outcome === "done" ? "done" : step.done === true ? "done" : "cancelled",
  }));
  const flow = buildFlow(raw, item.edges);
  completedFlowCache.set(item, flow);
  return flow;
}

export function edgeVisualOf(fromStatus: WorkStatus, toStatus: WorkStatus): EdgeVisual {
  if (fromStatus === "cancelled" || toStatus === "cancelled") {
    return { tone: "cancelled", color: "#cfc7bc", width: 1.2, dash: "2 3", minimapDash: "2 2" };
  }
  if (
    (fromStatus === "failed" || fromStatus === "waiting" || fromStatus === "flagged" || fromStatus === "waiting_pm" || fromStatus === "pending") &&
    toStatus === "pending"
  ) {
    return { tone: "unsatisfied", color: "#a3988c", width: 1.4, dash: "4 3", minimapDash: "2.5 2" };
  }
  if (
    fromStatus === "running" ||
    toStatus === "running" ||
    toStatus === "failed" ||
    toStatus === "waiting" ||
    fromStatus === "flagged" ||
    toStatus === "flagged"
  ) {
    return { tone: "active", color: "#524234", width: 1.5, dash: "", minimapDash: "" };
  }
  if (fromStatus === "done" && toStatus === "done") {
    return { tone: "completed", color: "#d6cec3", width: 1.35, dash: "", minimapDash: "" };
  }
  return { tone: "neutral", color: "#cdc4b9", width: 1.35, dash: "", minimapDash: "" };
}

function arrowRightD(tx: number, ty: number): string {
  return `M${round1(tx - 4.4)} ${round1(ty - 3.3)} L${round1(tx)} ${round1(ty)} L${round1(tx - 4.4)} ${round1(ty + 3.3)}`;
}

function arrowDownD(tx: number, ty: number): string {
  return `M${round1(tx - 3.3)} ${round1(ty - 4.4)} L${round1(tx)} ${round1(ty)} L${round1(tx + 3.3)} ${round1(ty - 4.4)}`;
}

function computeTargetPorts(
  edges: readonly TaskEdge[],
  byKey: ReadonlyMap<TaskNodeKey, PlacedDagNode>,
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

function isHorizontalSpanObstructed(
  y: number,
  fromCol: number,
  toCol: number,
  nodes: readonly PlacedDagNode[],
): boolean {
  for (const node of nodes) {
    if (node.col <= fromCol || node.col >= toCol) continue;
    if (y >= node.y - 4 && y <= node.y + node.h + 4) return true;
  }
  return false;
}

function pickBypassChannelY(
  a: PlacedDagNode,
  y1: number,
  y2: number,
  toCol: number,
  gapY: number,
  allNodes: readonly PlacedDagNode[],
): number {
  const inter = allNodes.filter((n) => n.col > a.col && n.col < toCol);
  if (inter.length === 0) return y1;
  const minTop = Math.min(...inter.map((n) => n.y));
  const maxBot = Math.max(...inter.map((n) => n.y + n.h));
  const candidates = new Set<number>([
    round1(minTop - Math.max(8, gapY * 0.55)),
    round1(maxBot + Math.max(8, gapY * 0.55)),
  ]);
  const sortedByY = inter.toSorted((u, v) => u.y - v.y);
  for (let i = 0; i < sortedByY.length - 1; i++) {
    const upperBot = sortedByY[i]!.y + sortedByY[i]!.h;
    const lowerTop = sortedByY[i + 1]!.y;
    if (lowerTop - upperBot >= 10) {
      candidates.add(round1((upperBot + lowerTop) / 2));
    }
  }
  const clear = [...candidates].filter((cy) => !isHorizontalSpanObstructed(cy, a.col, toCol, allNodes));
  const pool = clear.length > 0 ? clear : [round1(maxBot + Math.max(8, gapY * 0.55))];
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

function routeHorizontalEdge(
  a: PlacedDagNode,
  b: PlacedDagNode,
  targetPortY: number,
  gapX: number,
  gapY: number,
  allNodes: readonly PlacedDagNode[],
): { d: string; minY: number; maxY: number } {
  const x1 = round1(a.x + a.w);
  const y1 = round1(a.y + a.h / 2);
  const x2 = round1(b.x - 1);
  const y2 = round1(targetPortY);
  const span = b.col - a.col;
  if (span > 1) {
    const blocked = isHorizontalSpanObstructed(y1, a.col, b.col, allNodes);
    const channelY = blocked ? pickBypassChannelY(a, y1, y2, b.col, gapY, allNodes) : y1;
    const elbowStart = round1(x1 + gapX * 0.6);
    const elbowEnd = round1(b.x - gapX * 0.85);
    if (!blocked) {
      if (Math.abs(y1 - y2) < 1) return { d: `M${x1} ${y1} H${x2}`, minY: y1, maxY: y1 };
      const cx = round1((elbowEnd + x2) / 2);
      return {
        d: `M${x1} ${y1} H${elbowEnd} C${cx} ${y1} ${cx} ${y2} ${x2} ${y2}`,
        minY: Math.min(y1, y2),
        maxY: Math.max(y1, y2),
      };
    }
    const c1 = round1((x1 + elbowStart) / 2);
    const c2 = round1((elbowEnd + x2) / 2);
    return {
      d: `M${x1} ${y1} C${c1} ${y1} ${c1} ${channelY} ${elbowStart} ${channelY} H${elbowEnd} C${c2} ${channelY} ${c2} ${y2} ${x2} ${y2}`,
      minY: Math.min(y1, y2, channelY),
      maxY: Math.max(y1, y2, channelY),
    };
  }
  if (Math.abs(y1 - y2) < 1) return { d: `M${x1} ${y1} H${x2}`, minY: y1, maxY: y1 };
  const cx = round1((x1 + x2) / 2);
  return {
    d: `M${x1} ${y1} C${cx} ${y1} ${cx} ${y2} ${x2} ${y2}`,
    minY: Math.min(y1, y2),
    maxY: Math.max(y1, y2),
  };
}

export function horizontalDagLayoutOf(flow: GraphFlow, opts: { wide: boolean; remPx: number }): DagLayout {
  const remPx = Number.isFinite(opts.remPx) && opts.remPx > 0 ? opts.remPx : 16;
  const cacheKey = `${opts.wide ? 1 : 0}:${Math.round(remPx * 10)}`;
  let byKeyCache = horizontalDagCache.get(flow);
  if (byKeyCache === undefined) {
    byKeyCache = new Map();
    horizontalDagCache.set(flow, byKeyCache);
  }
  const hit = byKeyCache.get(cacheKey);
  if (hit !== undefined) return hit;

  const nodeW = Math.round((opts.wide ? GRAPH_FLOW_REM.nodeWideW : GRAPH_FLOW_REM.nodeW) * remPx);
  const nodeH = Math.round(GRAPH_FLOW_REM.nodeH * remPx);
  const gapX = Math.round((opts.wide ? GRAPH_FLOW_REM.gapWideX : GRAPH_FLOW_REM.gapX) * remPx);
  const gapY = Math.round(GRAPH_FLOW_REM.gapY * remPx);
  const padX = Math.round(GRAPH_FLOW_REM.padX * remPx);
  const padY = Math.round(GRAPH_FLOW_REM.padY * remPx);

  if (flow.layers.length === 0) {
    const empty: DagLayout = { width: padX * 2, height: padY * 2, nodes: [], edges: [], byKey: new Map(), gapX };
    byKeyCache.set(cacheKey, empty);
    return empty;
  }

  const trackBaseY = new Map<number, number>();
  const trackLaneCount = new Map<number, number>();
  let yOffset = padY;
  for (let t = 0; t < flow.trackCount; t++) {
    trackBaseY.set(t, yOffset);
    let maxInTrackRank = 1;
    for (const layer of flow.layers) {
      const count = layer.filter((s) => s.track === t).length;
      if (count > maxInTrackRank) maxInTrackRank = count;
    }
    trackLaneCount.set(t, maxInTrackRank);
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

  const nodes: PlacedDagNode[] = [];
  const byKey = new Map<TaskNodeKey, PlacedDagNode>();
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
        const placed: PlacedDagNode = {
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

  const portInset = GRAPH_FLOW_REM.portInset * remPx;
  const portMaxStep = GRAPH_FLOW_REM.portMaxStep * remPx;
  const portYBySig = computeTargetPorts(flow.edges, byKey, portInset, portMaxStep);

  let minEdgeY = Number.POSITIVE_INFINITY;
  let maxEdgeY = 0;
  const edges: PlacedDagEdge[] = [];
  for (const edge of flow.edges) {
    const a = byKey.get(edge.fromKey);
    const b = byKey.get(edge.toKey);
    if (a === undefined || b === undefined) continue;
    const targetPortY = portYBySig.get(`${edge.fromKey}\0${edge.toKey}`) ?? round1(b.y + b.h / 2);
    const routed = routeHorizontalEdge(a, b, targetPortY, gapX, gapY, nodes);
    if (routed.minY < minEdgeY) minEdgeY = routed.minY;
    if (routed.maxY > maxEdgeY) maxEdgeY = routed.maxY;
    edges.push({
      fromKey: edge.fromKey,
      toKey: edge.toKey,
      d: routed.d,
      arrowD: arrowRightD(b.x - 1, targetPortY),
      visual: edgeVisualOf(a.status, b.status),
      targetPortY,
    });
  }

  const width = padX * 2 + flow.layers.length * nodeW + Math.max(0, flow.layers.length - 1) * gapX;
  const contentBottom = Math.max(yOffset, maxEdgeY + 6);
  const shiftY = minEdgeY < 6 ? Math.ceil(6 - minEdgeY) : 0;
  const finalNodes = shiftY === 0 ? nodes : nodes.map((n) => ({ ...n, y: n.y + shiftY }));
  const finalByKey = shiftY === 0 ? byKey : new Map(finalNodes.map((n) => [n.key, n]));
  const finalEdges =
    shiftY === 0
      ? edges
      : (() => {
          const shiftedPorts = computeTargetPorts(flow.edges, finalByKey, portInset, portMaxStep);
          return flow.edges.flatMap((edge) => {
            const a = finalByKey.get(edge.fromKey);
            const b = finalByKey.get(edge.toKey);
            if (a === undefined || b === undefined) return [];
            const tp = shiftedPorts.get(`${edge.fromKey}\0${edge.toKey}`) ?? round1(b.y + b.h / 2);
            return [
              {
                fromKey: edge.fromKey,
                toKey: edge.toKey,
                d: routeHorizontalEdge(a, b, tp, gapX, gapY, finalNodes).d,
                arrowD: arrowRightD(b.x - 1, tp),
                visual: edgeVisualOf(a.status, b.status),
                targetPortY: tp,
              },
            ];
          });
        })();
  const height = Math.round(contentBottom + shiftY + padY);
  const layout: DagLayout = { width, height, nodes: finalNodes, edges: finalEdges, byKey: finalByKey, gapX };
  byKeyCache.set(cacheKey, layout);
  return layout;
}

export function graphPresentationOf(
  flow: Pick<GraphFlow, "steps" | "maxInLayer">,
  horizontalWidthPx: number,
  availableWidthPx: number,
): GraphPresentation {
  const isSmallLinear = flow.steps.length > 0 && flow.steps.length <= GRAPH_SMALL_LINEAR_MAX_STEPS && flow.maxInLayer === 1;
  if (!(availableWidthPx > 0)) {
    return { mode: "horizontal", showMinimap: false };
  }
  const fitsHorizontal = horizontalWidthPx <= availableWidthPx;
  if (isSmallLinear && !fitsHorizontal) {
    return { mode: "compact-linear", showMinimap: false };
  }
  return { mode: "horizontal", showMinimap: !fitsHorizontal };
}

export function compactLinearLayoutOf(flow: GraphFlow, availableWidthPx: number, remPx: number): DagLayout {
  const safeRem = Number.isFinite(remPx) && remPx > 0 ? remPx : 16;
  const innerW = Math.max(160, Math.floor(availableWidthPx));
  const cardW = Math.min(Math.round(GRAPH_FLOW_REM.compactCardMaxW * safeRem), Math.max(140, innerW - 8));
  const cardH = Math.round(GRAPH_FLOW_REM.compactCardH * safeRem);
  const gapY = Math.round(GRAPH_FLOW_REM.compactGapY * safeRem);
  const padY = Math.round(GRAPH_FLOW_REM.padY * safeRem);
  const x = Math.round((innerW - cardW) / 2);

  const ordered = flow.layers.flat();
  const nodes: PlacedDagNode[] = [];
  const byKey = new Map<TaskNodeKey, PlacedDagNode>();
  ordered.forEach((step, idx) => {
    const placed: PlacedDagNode = {
      key: step.key,
      title: step.title,
      status: step.status,
      x,
      y: padY + idx * (cardH + gapY),
      w: cardW,
      h: cardH,
      col: 0,
      track: 0,
    };
    nodes.push(placed);
    byKey.set(step.key, placed);
  });

  const edges: PlacedDagEdge[] = [];
  for (const edge of flow.edges) {
    const a = byKey.get(edge.fromKey);
    const b = byKey.get(edge.toKey);
    if (a === undefined || b === undefined) continue;
    const cx = round1(a.x + a.w / 2);
    const y1 = round1(a.y + a.h);
    const y2 = round1(b.y - 1);
    edges.push({
      fromKey: edge.fromKey,
      toKey: edge.toKey,
      d: `M${cx} ${y1} V${y2}`,
      arrowD: arrowDownD(cx, y2),
      visual: edgeVisualOf(a.status, b.status),
      targetPortY: y2,
    });
  }

  const height = padY * 2 + ordered.length * cardH + Math.max(0, ordered.length - 1) * gapY;
  return { width: innerW, height, nodes, edges, byKey, gapX: 0 };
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

export function activeFrontierScrollLeftOf(layout: DagLayout, viewportPx: number, scrollWidthPx: number): number {
  const maxScroll = Math.max(0, scrollWidthPx - viewportPx);
  if (maxScroll <= 0) return 0;
  const frontier = layout.nodes.filter((n) => ACTIVE_FRONTIER_STATUSES.has(n.status));
  if (frontier.length === 0) return 0;
  const minLeft = Math.min(...frontier.map((n) => n.x));
  const maxRight = Math.max(...frontier.map((n) => n.x + n.w));
  if (maxRight - minLeft <= viewportPx) {
    const mid = (minLeft + maxRight) / 2;
    return Math.max(0, Math.min(maxScroll, Math.round(mid - viewportPx / 2)));
  }
  const primary = FRONTIER_PRIORITY.map((status) => frontier.find((n) => n.status === status)).find(
    (node): node is PlacedDagNode => node !== undefined,
  ) ?? frontier[0]!;
  const target = primary.x - (viewportPx - primary.w) * 0.48;
  return Math.max(0, Math.min(maxScroll, Math.round(target)));
}

export function minimapGeometryOf(layout: DagLayout, widthPx: number, heightPx: number, padPx: number): MinimapGeometry {
  const w = Math.max(120, Math.round(widthPx));
  const h = Math.max(32, Math.round(heightPx));
  const scaleX = (w - padPx * 2) / Math.max(1, layout.width);
  const scaleY = (h - padPx * 2) / Math.max(1, layout.height);
  const scale = Math.min(scaleX, scaleY);
  const offX = (w - layout.width * scale) / 2;
  const offY = (h - layout.height * scale) / 2;

  const edges: MinimapEdge[] = [];
  for (const edge of layout.edges) {
    const a = layout.byKey.get(edge.fromKey);
    const b = layout.byKey.get(edge.toKey);
    if (a === undefined || b === undefined) continue;
    const x1 = round1(offX + (a.x + a.w) * scale);
    const y1 = round1(offY + (a.y + a.h / 2) * scale);
    const x2 = round1(offX + b.x * scale);
    const y2 = round1(offY + edge.targetPortY * scale);
    const cx = round1((x1 + x2) / 2);
    edges.push({
      fromKey: edge.fromKey,
      toKey: edge.toKey,
      d: `M${x1} ${y1} C${cx} ${y1} ${cx} ${y2} ${x2} ${y2}`,
      color: edge.visual.color,
      dash: edge.visual.minimapDash,
    });
  }

  const nodes: MinimapNode[] = layout.nodes.map((node) => ({
    key: node.key,
    x: round1(offX + node.x * scale),
    y: round1(offY + node.y * scale),
    w: round1(Math.max(8, node.w * scale)),
    h: round1(Math.max(5.5, node.h * scale)),
    fill: WORK_STATUS_META[node.status].minimapFill,
  }));

  return { width: w, height: h, scale, offX, offY, nodes, edges };
}
