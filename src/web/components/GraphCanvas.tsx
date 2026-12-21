import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import { createPortal } from "react-dom";
import type { TaskGraph, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import {
  activeFrontierStepsOf,
  causalSetsOf,
  isEdgeHighlighted,
  overviewGeometryOf,
  overviewHeightPxOf,
  type CausalSets,
  type FlowStep,
  type GraphFlow,
  type OverviewEdge,
} from "../graph-flow.ts";
import {
  GRAPH_CONTEXT_STEP_LIMIT,
  GRAPH_FLOW_REM,
  OVERVIEW_DEFAULT_WIDTH_PX,
  OVERVIEW_SYNTHETIC_ENTER_WINDOW_MS,
  OVERVIEW_TOOLTIP_GAP_PX,
  OVERVIEW_TOOLTIP_PAD_PX,
} from "../limits.ts";
import type { WorkerEntry } from "../selectors.ts";
import { readRootRemPx } from "../shell-layout.ts";
import { subscribeUiScale } from "../ui-scale.ts";
import { showStepUserCard } from "../work-panel-model.ts";
import { graphSlotQueueOf, WORK_STATUS_LABEL, WORK_STATUS_META } from "../work-status.ts";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { GraphStepRow } from "./GraphStepRow.tsx";

const EMPTY_WORKERS: ReadonlyMap<WorkerId, WorkerEntry> = new Map();

type CausalRole = "focus" | "path";

function causalRoleOf(key: TaskNodeKey, causal: CausalSets): CausalRole | undefined {
  if (causal.active === null) return undefined;
  if (causal.focus === key) return "focus";
  return causal.active.has(key) ? "path" : undefined;
}

function orderOverviewEdges(edges: readonly OverviewEdge[], causal: CausalSets): readonly OverviewEdge[] {
  if (causal.active === null) return edges;
  const muted: OverviewEdge[] = [];
  const active: OverviewEdge[] = [];
  for (const edge of edges) {
    if (isEdgeHighlighted(edge.fromKey, edge.toKey, causal)) active.push(edge);
    else muted.push(edge);
  }
  return [...muted, ...active];
}

let lastPointerDown: { x: number; y: number; at: number } | null = null;
let pointerTrackerInstalled = false;

function ensurePointerDownTracker(): void {
  if (pointerTrackerInstalled || typeof window === "undefined") return;
  pointerTrackerInstalled = true;
  window.addEventListener(
    "pointerdown",
    (ev) => {
      if (ev.clientX !== 0 || ev.clientY !== 0) {
        lastPointerDown = { x: ev.clientX, y: ev.clientY, at: Date.now() };
      }
    },
    { capture: true, passive: true },
  );
}

export interface GraphCanvasProps {
  flow: GraphFlow;
  desktop: boolean;
  graph?: TaskGraph;
  workerByKey?: ReadonlyMap<WorkerId, WorkerEntry>;
  selectedKey?: TaskNodeKey | null;
  /** Suppresses the trigger wait line when GraphDeliveryRow already renders below an all-done graph. */
  hasDeliveryRow?: boolean;
  onSelectStep?: (key: TaskNodeKey) => void;
  onOpenWorkerById?: (workerId: WorkerId) => void;
  onSkipStep?: (key: TaskNodeKey) => void;
  skipDisabled?: boolean;
}

function useStageMetrics(stage: HTMLDivElement | null): { width: number; remPx: number } {
  const [remPx, setRemPx] = useState<number>(() => readRootRemPx());
  const [width, setWidth] = useState<number>(OVERVIEW_DEFAULT_WIDTH_PX);

  useEffect(() => {
    const sync = () => setRemPx(readRootRemPx());
    sync();
    const unsub = subscribeUiScale(sync);
    const mo = new MutationObserver(sync);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ui-scale", "style"] });
    return () => {
      unsub();
      mo.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    if (stage === null) return;
    const update = (next: number) => {
      if (!Number.isFinite(next) || !(next > 0)) return;
      const snapped = Math.round(next);
      setWidth((prev) => (Math.abs(prev - snapped) < 1 ? prev : snapped));
    };
    update(stage.clientWidth || stage.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries.at(-1);
      if (entry === undefined) return;
      update(entry.contentRect.width || stage.clientWidth);
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stage]);

  return { width, remPx };
}

function OverviewTooltip({
  step,
  anchorRect,
  stageRect,
  panelElement,
}: {
  step: FlowStep;
  anchorRect: DOMRect;
  stageRect: DOMRect | null;
  panelElement: HTMLElement | null;
}): React.ReactElement | null {
  const tipRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = tipRef.current;
    const bounds = panelElement
      ? panelElement.getBoundingClientRect()
      : { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };
    const tipW = el?.offsetWidth || 120;
    const tipH = el?.offsetHeight || 26;
    const minLeft = Math.max(OVERVIEW_TOOLTIP_PAD_PX, bounds.left + OVERVIEW_TOOLTIP_PAD_PX);
    const maxLeft = Math.max(
      minLeft,
      Math.min(window.innerWidth - tipW - OVERVIEW_TOOLTIP_PAD_PX, bounds.right - tipW - OVERVIEW_TOOLTIP_PAD_PX),
    );
    const left = Math.max(minLeft, Math.min(maxLeft, anchorRect.left + anchorRect.width / 2 - tipW / 2));
    const avoidTop = stageRect !== null && stageRect.height > 0 ? stageRect.top : anchorRect.top;
    const avoidBottom = stageRect !== null && stageRect.height > 0 ? stageRect.bottom : anchorRect.bottom;
    const maxBottom = Math.min(window.innerHeight - OVERVIEW_TOOLTIP_PAD_PX, bounds.bottom - OVERVIEW_TOOLTIP_PAD_PX);
    let top = avoidBottom + OVERVIEW_TOOLTIP_GAP_PX;
    if (top + tipH > maxBottom) {
      top = avoidTop - tipH - OVERVIEW_TOOLTIP_GAP_PX;
    }
    setPos({ left: Math.round(left), top: Math.round(Math.max(OVERVIEW_TOOLTIP_PAD_PX, top)) });
  }, [anchorRect, stageRect, panelElement, step.key, step.title, step.status]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={tipRef}
      role="tooltip"
      data-overview-tooltip={step.key}
      className="work-overview-tip"
      style={{
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
      }}
    >
      {WORK_STATUS_META[step.status].detailLabel}: {step.title}
    </div>,
    document.body,
  );
}

export const GraphCanvas = memo(function GraphCanvas({
  flow,
  desktop,
  graph,
  workerByKey = EMPTY_WORKERS,
  selectedKey = null,
  hasDeliveryRow = false,
  onSelectStep,
  onOpenWorkerById,
  onSkipStep,
  skipDisabled = false,
}: GraphCanvasProps): React.ReactElement {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const [tooltip, setTooltip] = useState<{
    key: TaskNodeKey;
    rect: DOMRect;
    stageRect: DOMRect | null;
  } | null>(null);
  const [focusedKey, setFocusedKey] = useState<TaskNodeKey | null>(null);
  const [spotlightKey, setSpotlightKey] = useState<TaskNodeKey | null>(null);
  const mountGuardRef = useRef<{ x: number; y: number } | null>(null);
  const { width: stageWidth, remPx } = useStageMetrics(stageEl);

  useEffect(() => {
    ensurePointerDownTracker();
    if (lastPointerDown !== null && Date.now() - lastPointerDown.at <= OVERVIEW_SYNTHETIC_ENTER_WINDOW_MS) {
      mountGuardRef.current = { x: lastPointerDown.x, y: lastPointerDown.y };
    }
    const onMove = (ev: PointerEvent) => {
      const guard = mountGuardRef.current;
      if (guard === null) return;
      if (Math.abs(ev.clientX - guard.x) > 2 || Math.abs(ev.clientY - guard.y) > 2) {
        mountGuardRef.current = null;
      }
    };
    window.addEventListener("pointermove", onMove, { capture: true, passive: true });
    return () => window.removeEventListener("pointermove", onMove, { capture: true });
  }, []);

  const nodeByKey = useMemo(
    () => (graph === undefined ? null : new Map(graph.nodes.map((n) => [n.key, n]))),
    [graph],
  );
  const stageH = useMemo(() => overviewHeightPxOf(flow, remPx, desktop), [flow, remPx, desktop]);
  const padPx = Math.round(GRAPH_FLOW_REM.minimapPad * remPx);
  const mm = useMemo(() => overviewGeometryOf(flow, stageWidth, stageH, padPx, remPx, desktop), [flow, stageWidth, stageH, padPx, remPx, desktop]);
  const hoverKey = tooltip?.key ?? spotlightKey ?? focusedKey;
  const focusKey = hoverKey ?? selectedKey;
  const causal = useMemo(() => causalSetsOf(flow, focusKey), [flow, focusKey]);
  const orderedEdges = useMemo(() => orderOverviewEdges(mm.edges, causal), [mm.edges, causal]);

  const activeGraph = graph !== undefined && graph.status === "active";
  const liveSteps = useMemo(() => {
    if (!activeGraph) return [];
    const frontier = activeFrontierStepsOf(flow);
    if (flow.steps.length > GRAPH_CONTEXT_STEP_LIMIT) return frontier;
    if (frontier.length === 0 && !flow.steps.some((step) => step.status === "pending")) return frontier;
    const queued = graphSlotQueueOf(graph);
    return queued.length === 0 ? flow.steps : flow.steps.filter((step) => !queued.some((row) => row.key === step.key));
  }, [activeGraph, flow, graph]);
  const waitingPmStep = activeGraph ? (liveSteps.find((s) => s.status === "waiting_pm") ?? null) : null;
  const triggerWait =
    activeGraph && !hasDeliveryRow && graph.deliveryTrigger !== undefined && waitingPmStep !== null ? graph.deliveryTrigger : null;

  const clearHover = useCallback(() => {
    setTooltip(null);
    setSpotlightKey(null);
  }, []);

  useEffect(() => {
    if (tooltip !== null && !flow.byKey.has(tooltip.key)) setTooltip(null);
    if (spotlightKey !== null && !flow.byKey.has(spotlightKey)) setSpotlightKey(null);
  }, [tooltip, spotlightKey, flow.byKey]);

  useEffect(() => {
    clearHover();
    setFocusedKey(null);
  }, [desktop, selectedKey, graph?.id, clearHover]);

  useEffect(() => {
    if (tooltip === null && spotlightKey === null && focusedKey === null) return;
    const onScroll = () => clearHover();
    const onPointerDown = () => { clearHover(); setFocusedKey(null); };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onPointerDown();
    };
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [tooltip, spotlightKey, focusedKey, clearHover]);

  const handleOverviewEnter = useCallback(
    (key: TaskNodeKey, ev: React.PointerEvent<HTMLElement>) => {
      if (ev.pointerType === "touch") return;
      const guard = mountGuardRef.current;
      if (guard !== null && Math.abs(ev.clientX - guard.x) <= 2 && Math.abs(ev.clientY - guard.y) <= 2) {
        return;
      }
      mountGuardRef.current = null;
      setSpotlightKey(null);
      setTooltip({
        key,
        rect: ev.currentTarget.getBoundingClientRect(),
        stageRect: stageEl?.getBoundingClientRect() ?? null,
      });
    },
    [stageEl],
  );

  const handleOverviewFocus = useCallback(
    (key: TaskNodeKey, el: HTMLElement) => {
      if (desktop) {
        clearHover();
        setFocusedKey(key);
        return;
      }
      setSpotlightKey(null);
      setTooltip({
        key,
        rect: el.getBoundingClientRect(),
        stageRect: stageEl?.getBoundingClientRect() ?? null,
      });
    },
    [clearHover, stageEl, desktop],
  );

  const handleActivateStep = useCallback(
    (key: TaskNodeKey) => {
      clearHover();
      onSelectStep?.(key);
    },
    [clearHover, onSelectStep],
  );

  const handleOpenWorkerById = useCallback(
    (workerId: WorkerId) => {
      clearHover();
      onOpenWorkerById?.(workerId);
    },
    [clearHover, onOpenWorkerById],
  );

  const inspectedKey = tooltip?.key ?? focusedKey;
  const hoveredStep = inspectedKey === null ? null : flow.byKey.get(inspectedKey);
  const panelElement = box?.closest<HTMLElement>("aside.work-panel") ?? null;
  const interactive = onSelectStep !== undefined;
  const hasCards = liveSteps.length > 0;

  return (
    <div
      ref={setBox}
      data-graph-canvas
      data-desktop-graph={desktop || undefined}
      className="work-graph-paper"
    >
      <div role="group" aria-label="Overview" data-minimap-bar>
        <div ref={setStageEl} data-minimap-stage className="work-minimap-stage" style={{ height: stageH }}>
          <svg
            className="work-minimap-svg"
            viewBox={`0 0 ${mm.width} ${mm.height}`}
            aria-hidden="true"
          >
            {orderedEdges.map((edge) => {
              const highlighted = isEdgeHighlighted(edge.fromKey, edge.toKey, causal);
              const activeStroke = causal.active !== null && highlighted;
              const nonCausal = causal.active !== null && !highlighted;
              const stroke = activeStroke ? "var(--graph-edge-path)" : nonCausal ? "var(--graph-edge-context)" : "var(--graph-edge)";
              return (
                <path
                  key={`${edge.fromKey}->${edge.toKey}`}
                  data-edge-from={edge.fromKey}
                  data-edge-to={edge.toKey}
                  data-edge-tone={edge.tone}
                  data-causal={activeStroke ? "path" : undefined}
                  d={edge.d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={activeStroke ? 1.6 : 1.25}
                  strokeLinejoin="round"
                  strokeDasharray={edge.dash || undefined}
                  strokeLinecap="round"
                />
              );
            })}
          </svg>
          {mm.nodes.map((node) => {
            const role = causalRoleOf(node.key, causal);
            const selected = selectedKey === node.key;
            const label = `${node.title}, ${WORK_STATUS_LABEL[node.status]}`;
            const style: React.CSSProperties = {
              left: `${(node.x / mm.width) * 100}%`,
              top: `${(node.y / mm.height) * 100}%`,
              width: `${(node.w / mm.width) * 100}%`,
              height: `${(node.h / mm.height) * 100}%`,
              backgroundColor: node.fill,
            };
            if (interactive) {
              const step = nodeByKey?.get(node.key);
              const disabled = desktop && step !== undefined && graph !== undefined &&
                !showStepUserCard(step, graph.status) && resolveBoundWorker(step, workerByKey).workerId === null;
              return (
                <button
                  key={node.key}
                  type="button"
                  data-overview-step={node.key}
                  data-status={node.status}
                  data-selected={selected ? "true" : undefined}
                  data-causal={role}
                  aria-label={label}
                  aria-disabled={disabled || undefined}
                  className={disabled ? "work-minimap-node" : "work-minimap-node work-minimap-node-interactive"}
                  style={style}
                  onPointerEnter={(ev) => handleOverviewEnter(node.key, ev)}
                  onPointerLeave={clearHover}
                  onFocus={(ev) => {
                    if (ev.currentTarget.matches(":focus-visible")) handleOverviewFocus(node.key, ev.currentTarget);
                  }}
                  onBlur={() => { clearHover(); setFocusedKey(null); }}
                  onClick={disabled ? undefined : () => handleActivateStep(node.key)}
                />
              );
            }
            return (
              <div
                key={node.key}
                tabIndex={0}
                data-overview-step={node.key}
                data-status={node.status}
                data-causal={role}
                aria-label={label}
                className="work-minimap-node"
                style={style}
                onPointerEnter={(ev) => handleOverviewEnter(node.key, ev)}
                onPointerLeave={clearHover}
                onFocus={(ev) => {
                  if (ev.currentTarget.matches(":focus-visible")) handleOverviewFocus(node.key, ev.currentTarget);
                }}
                onBlur={() => { clearHover(); setFocusedKey(null); }}
              />
            );
          })}
        </div>
        {desktop && hoveredStep != null && (
          <div role="tooltip" className="work-overview-caption" data-overview-tooltip={hoveredStep.key}>
            {WORK_STATUS_META[hoveredStep.status].detailLabel}: {hoveredStep.title}
          </div>
        )}
      </div>

      {hasCards && (
        <div data-live-list className="work-live-list">
          {liveSteps.map((step) => (
            <GraphStepRow
              key={step.key}
              step={step}
              node={nodeByKey?.get(step.key) ?? null}
              graphStatus={graph?.status ?? "completed"}
              workerByKey={workerByKey}
              triggerWait={triggerWait !== null && waitingPmStep?.key === step.key ? triggerWait : null}
              selected={selectedKey === step.key}
              hovered={hoverKey === step.key}
              causalRole={causalRoleOf(step.key, causal)}
              skipDisabled={skipDisabled}
              onHoverStep={setSpotlightKey}
              onActivateStep={handleActivateStep}
              onOpenWorkerById={onOpenWorkerById !== undefined ? handleOpenWorkerById : undefined}
              onSkipStep={onSkipStep}
            />
          ))}
        </div>
      )}

      {!desktop && hoveredStep != null && tooltip !== null && (
        <OverviewTooltip
          step={hoveredStep}
          anchorRect={tooltip.rect}
          stageRect={tooltip.stageRect}
          panelElement={panelElement}
        />
      )}
    </div>
  );
});
