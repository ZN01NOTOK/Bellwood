import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import type { Message, TaskGraph, TaskNode, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import {
  activeFrontierStepsOf,
  causalSetsOf,
  compactStickyLayoutOf,
  isEdgeHighlighted,
  wideStickyLayoutOf,
  type CausalSets,
  type DagLayout,
  type FlowStep,
  type GraphFlow,
} from "../graph-flow.ts";
import { useAccentColor } from "../lib/accent-scope.tsx";
import { sendColorsOf } from "../lib/palette.ts";
import {
  STICKY_COMPACT_DEFAULT_WIDTH_PX,
  STICKY_FRONTIER_MAX_ROWS,
  STICKY_SYNTHETIC_ENTER_WINDOW_MS,
} from "../limits.ts";
import type { WorkerEntry } from "../selectors.ts";
import { readRootRemPx, useMobileShell } from "../shell-layout.ts";
import { subscribeUiScale } from "../ui-scale.ts";
import { boundWorkerIdsOfNode, chatCardIdOf, isStepSkippable } from "../work-panel-model.ts";
import { WORK_STATUS_META } from "../work-status.ts";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { CompactStickyNote, StickyHoverPopover, WideStickyCard, type CausalRole } from "./StickyNoteParts.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

const EMPTY_WORKERS: ReadonlyMap<WorkerId, WorkerEntry> = new Map();
const NON_CAUSAL_EDGE_COLOR = "#ddd6cc";

function causalRoleOf(key: TaskNodeKey, causal: CausalSets): CausalRole | undefined {
  if (causal.active === null) return undefined;
  if (causal.focus === key) return "focus";
  return causal.active.has(key) ? "path" : undefined;
}

function orderEdgesForCausal(edges: DagLayout["edges"], causal: CausalSets): DagLayout["edges"] {
  if (causal.active === null) return edges;
  const muted: typeof edges[number][] = [];
  const active: typeof edges[number][] = [];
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
  wide?: boolean;
  graph?: TaskGraph;
  workerByKey?: ReadonlyMap<WorkerId, WorkerEntry>;
  asks?: readonly Message[];
  selectedKey?: TaskNodeKey | null;
  scrollToSelectedNonce?: number;
  /** Suppresses the watch wait row when GraphDeliveryRow already renders below an all-done graph. */
  hasDeliveryRow?: boolean;
  onSelectStep?: (key: TaskNodeKey) => void;
  onOpenWorkerById?: (workerId: WorkerId) => void;
  onSkipStep?: (key: TaskNodeKey) => void;
  skipDisabled?: boolean;
  onExpandGraph?: () => void;
  expandLabel?: string;
}

function useCanvasMetrics(box: HTMLDivElement | null): { width: number; remPx: number } {
  const [remPx, setRemPx] = useState<number>(() => readRootRemPx());
  const [width, setWidth] = useState<number>(STICKY_COMPACT_DEFAULT_WIDTH_PX);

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
    if (box === null) return;
    const update = (next: number) => {
      if (!Number.isFinite(next) || !(next > 0)) return;
      const snapped = Math.round(next);
      setWidth((prev) => (Math.abs(prev - snapped) < 1 ? prev : snapped));
    };
    update(box.clientWidth || box.getBoundingClientRect().width);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries.at(-1);
      if (entry === undefined) return;
      update(entry.contentRect.width || box.clientWidth);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [box]);

  return { width, remPx };
}

function WideStickyStage({
  layout,
  causal,
  graphStatus,
  nodeByKey,
  selectedKey,
  scrollerRef,
  onEnter,
  onLeave,
  onFocusVisible,
  onBlur,
  onActivateStep,
  onOpenWorkerById,
  onSkipStep,
  skipDisabled = false,
}: {
  layout: DagLayout;
  causal: CausalSets;
  graphStatus: TaskGraph["status"];
  nodeByKey: ReadonlyMap<TaskNodeKey, TaskNode> | null;
  selectedKey: TaskNodeKey | null;
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  onEnter: (key: TaskNodeKey, ev: React.PointerEvent<HTMLElement>) => void;
  onLeave: () => void;
  onFocusVisible: (key: TaskNodeKey, el: HTMLElement) => void;
  onBlur: () => void;
  onActivateStep: (key: TaskNodeKey) => void;
  onOpenWorkerById?: ((workerId: WorkerId) => void) | undefined;
  onSkipStep?: ((key: TaskNodeKey) => void) | undefined;
  skipDisabled?: boolean;
}): React.ReactElement {
  const orderedEdges = orderEdgesForCausal(layout.edges, causal);
  return (
    <div ref={scrollerRef} data-graph-scroller className="sticky-wide-scroller">
      <div className="sticky-wide-canvas" style={{ width: layout.width, height: layout.height }}>
        <svg
          aria-hidden="true"
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="sticky-svg"
        >
          {orderedEdges.map((edge) => {
            const highlighted = isEdgeHighlighted(edge.fromKey, edge.toKey, causal);
            const activeStroke = causal.active !== null && highlighted;
            const nonCausal = causal.active !== null && !highlighted;
            const stroke = activeStroke ? "var(--send-ink)" : nonCausal ? NON_CAUSAL_EDGE_COLOR : edge.visual.color;
            const strokeWidth = activeStroke ? edge.visual.width + 0.65 : edge.visual.width;
            return (
              <g
                key={`${edge.fromKey}->${edge.toKey}`}
                data-edge-from={edge.fromKey}
                data-edge-to={edge.toKey}
                data-edge-tone={edge.visual.tone}
                data-causal={activeStroke ? "path" : undefined}
                className="sticky-edge"
              >
                <path
                  d={edge.d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={strokeWidth}
                  strokeDasharray={edge.visual.dash || undefined}
                  strokeLinecap="round"
                />
                {edge.arrowD !== undefined && (
                  <path
                    d={edge.arrowD}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={strokeWidth}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                )}
              </g>
            );
          })}
        </svg>
        {layout.nodes.map((placed) => {
          const realNode = nodeByKey?.get(placed.key) ?? null;
          const workerIds = realNode !== null ? boundWorkerIdsOfNode(realNode) : [];
          const skippable = realNode !== null && onSkipStep !== undefined && isStepSkippable(realNode, graphStatus);
          const showSkip = skippable && (realNode.status !== "pending" || selectedKey === placed.key);
          return (
            <WideStickyCard
              key={placed.key}
              node={placed}
              workerIds={workerIds}
              selected={selectedKey === placed.key}
              causalRole={causalRoleOf(placed.key, causal)}
              showSkip={showSkip}
              skipDisabled={skipDisabled}
              onEnter={(ev) => onEnter(placed.key, ev)}
              onLeave={onLeave}
              onFocusVisible={(el) => onFocusVisible(placed.key, el)}
              onBlur={onBlur}
              onClick={() => onActivateStep(placed.key)}
              onOpenWorkerById={onOpenWorkerById}
              onSkip={onSkipStep !== undefined ? () => onSkipStep(placed.key) : undefined}
            />
          );
        })}
      </div>
    </div>
  );
}

function CompactStickyStage({
  layout,
  causal,
  paperWidth,
  hoverKey,
  interactive,
  touchExpandOnly,
  expandLabel,
  graphTitle,
  onEnter,
  onLeave,
  onFocusVisible,
  onBlur,
  onActivateStep,
  onExpandGraph,
}: {
  layout: DagLayout;
  causal: CausalSets;
  paperWidth: number;
  hoverKey: TaskNodeKey | null;
  interactive: boolean;
  touchExpandOnly: boolean;
  expandLabel?: string | undefined;
  graphTitle?: string | undefined;
  onEnter: (key: TaskNodeKey, ev: React.PointerEvent<HTMLElement>) => void;
  onLeave: () => void;
  onFocusVisible: (key: TaskNodeKey, el: HTMLElement) => void;
  onBlur: () => void;
  onActivateStep: (key: TaskNodeKey) => void;
  onExpandGraph: () => void;
}): React.ReactElement {
  const needsCompactScroll = !touchExpandOnly && layout.width > paperWidth + 1;
  const touchScale = touchExpandOnly && layout.width > paperWidth + 1 ? paperWidth / layout.width : 1;
  const orderedCompactEdges = orderEdgesForCausal(layout.edges, causal);
  const stageBody = (
    <div
      className="sticky-stage"
      style={{
        width: layout.width,
        height: layout.height,
        ...(touchScale < 1
          ? { transform: `scale(${touchScale})`, transformOrigin: "top left" }
          : !needsCompactScroll
            ? { margin: "0 auto" }
            : undefined),
      }}
    >
      <svg
        aria-hidden="true"
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="sticky-svg"
      >
        {orderedCompactEdges.map((edge) => {
          const highlighted = isEdgeHighlighted(edge.fromKey, edge.toKey, causal);
          const activeStroke = causal.active !== null && highlighted;
          const nonCausal = causal.active !== null && !highlighted;
          return (
            <path
              key={`${edge.fromKey}->${edge.toKey}`}
              data-edge-from={edge.fromKey}
              data-edge-to={edge.toKey}
              data-edge-tone={edge.visual.tone}
              data-causal={activeStroke ? "path" : undefined}
              d={edge.d}
              fill="none"
              stroke={activeStroke ? "var(--send-ink)" : nonCausal ? NON_CAUSAL_EDGE_COLOR : edge.visual.color}
              strokeWidth={activeStroke ? edge.visual.width + 0.65 : edge.visual.width}
              strokeDasharray={edge.visual.dash || undefined}
              strokeLinecap="round"
              className="sticky-edge"
            />
          );
        })}
      </svg>
      {layout.nodes.map((placed) => (
        <CompactStickyNote
          key={placed.key}
          node={placed}
          hovered={hoverKey === placed.key}
          causalRole={causalRoleOf(placed.key, causal)}
          interactive={interactive}
          decorative={touchExpandOnly}
          onEnter={(ev) => onEnter(placed.key, ev)}
          onLeave={onLeave}
          onFocusVisible={(el) => onFocusVisible(placed.key, el)}
          onBlur={onBlur}
          onClick={interactive && !touchExpandOnly ? () => onActivateStep(placed.key) : undefined}
        />
      ))}
    </div>
  );

  if (touchExpandOnly) {
    return (
      <button
        type="button"
        className="sticky-stage-touch-trigger"
        aria-label={expandLabel ?? (graphTitle !== undefined ? `Expand ${graphTitle}` : "Expand task graph")}
        onClick={onExpandGraph}
      >
        <div className="overflow-hidden" style={touchScale < 1 ? { height: Math.ceil(layout.height * touchScale) } : undefined}>
          {stageBody}
        </div>
      </button>
    );
  }
  return <div className={needsCompactScroll ? "sticky-stage-scroll" : undefined}>{stageBody}</div>;
}

function OverflowControl({ overflow, onExpandGraph }: { overflow: number; onExpandGraph?: (() => void) | undefined }) {
  if (overflow <= 0) return null;
  if (onExpandGraph !== undefined) {
    return (
      <button
        type="button"
        className="sticky-frontier-more-btn pointer-coarse:min-h-11"
        aria-label={`Show ${overflow} more active steps`}
        title={`Expand graph (${overflow} more)`}
        onClick={onExpandGraph}
      >
        +{overflow}
      </button>
    );
  }
  return <span className="sticky-frontier-more px-2">+{overflow}</span>;
}

function StickyFrontierStrip({
  visibleFrontier,
  overflow,
  watchWait,
  waitingPmStep,
  nodeByKey,
  workerByKey,
  hoverKey,
  onHoverStep,
  onActivateStep,
  onExpandGraph,
}: {
  visibleFrontier: readonly FlowStep[];
  overflow: number;
  watchWait: { watchId: number; body: string } | null;
  waitingPmStep: FlowStep | null;
  nodeByKey: ReadonlyMap<TaskNodeKey, TaskNode> | null;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  hoverKey: TaskNodeKey | null;
  onHoverStep: (key: TaskNodeKey | null) => void;
  onActivateStep: (key: TaskNodeKey) => void;
  onExpandGraph?: (() => void) | undefined;
}): React.ReactElement | null {
  const showWatch = watchWait !== null && waitingPmStep !== null;
  if (visibleFrontier.length === 0 && !showWatch) return null;
  return (
    <div className="sticky-frontier-strip" data-frontier-strip>
      {visibleFrontier.map((step, idx, arr) => {
        const pill = WORK_STATUS_META[step.status].pillLabel;
        const realNode = nodeByKey?.get(step.key) ?? null;
        const bound = realNode !== null ? resolveBoundWorker(realNode, workerByKey) : { workerId: null, worker: null };
        const showOverflowHere = !showWatch && idx === arr.length - 1 && overflow > 0;
        const showPill =
          (step.status === "waiting" || step.status === "flagged" || step.status === "failed" || step.status === "waiting_pm") &&
          pill !== null;
        return (
          <div key={step.key} className="sticky-frontier-item" data-frontier-key={step.key}>
            <button
              type="button"
              className="sticky-frontier-row pointer-coarse:min-h-11"
              data-hovered={hoverKey === step.key ? "true" : undefined}
              onPointerEnter={(ev) => {
                if (ev.pointerType !== "touch") onHoverStep(step.key);
              }}
              onPointerLeave={() => onHoverStep(null)}
              onClick={() => onActivateStep(step.key)}
            >
              <WorkStatusIcon status={step.status} />
              <span className="sticky-frontier-title" title={step.title}>
                {step.title}
              </span>
              <span className="sticky-frontier-right">
                {showPill ? (
                  <span className="work-status-pill" data-status={step.status}>
                    {pill}
                  </span>
                ) : bound.workerId !== null ? (
                  <span>#{bound.workerId}</span>
                ) : null}
              </span>
            </button>
            {showOverflowHere && <OverflowControl overflow={overflow} onExpandGraph={onExpandGraph} />}
          </div>
        );
      })}
      {showWatch && (
        <div className="sticky-frontier-item">
          <button
            type="button"
            className="sticky-frontier-row pointer-coarse:min-h-11"
            data-frontier-watch={watchWait.watchId}
            data-hovered={hoverKey === waitingPmStep.key ? "true" : undefined}
            onPointerEnter={(ev) => {
              if (ev.pointerType !== "touch") onHoverStep(waitingPmStep.key);
            }}
            onPointerLeave={() => onHoverStep(null)}
            onClick={() => onActivateStep(waitingPmStep.key)}
          >
            <WorkStatusIcon status="waiting_pm" />
            <span
              className="sticky-frontier-title sticky-frontier-muted"
              title={`Waiting for #${watchWait.watchId}: ${watchWait.body}`}
            >
              {`Waiting for #${watchWait.watchId}: ${watchWait.body}`}
            </span>
            <span className="sticky-frontier-right">
              <span className="work-status-pill" data-status="waiting_pm">
                {WORK_STATUS_META.waiting_pm.pillLabel}
              </span>
            </span>
          </button>
          {overflow > 0 && <OverflowControl overflow={overflow} onExpandGraph={onExpandGraph} />}
        </div>
      )}
    </div>
  );
}

export const GraphCanvas = memo(function GraphCanvas({
  flow,
  wide = false,
  graph,
  workerByKey = EMPTY_WORKERS,
  asks,
  selectedKey = null,
  scrollToSelectedNonce = 0,
  hasDeliveryRow = false,
  onSelectStep,
  onOpenWorkerById,
  onSkipStep,
  skipDisabled = false,
  onExpandGraph,
  expandLabel,
}: GraphCanvasProps): React.ReactElement {
  const mobile = useMobileShell();
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [popover, setPopover] = useState<{ key: TaskNodeKey; rect: DOMRect } | null>(null);
  const [spotlightKey, setSpotlightKey] = useState<TaskNodeKey | null>(null);
  const mountGuardRef = useRef<{ x: number; y: number } | null>(null);
  const accentColor = useAccentColor();
  const { width: paperWidth, remPx } = useCanvasMetrics(box);

  useEffect(() => {
    ensurePointerDownTracker();
    if (lastPointerDown !== null && Date.now() - lastPointerDown.at <= STICKY_SYNTHETIC_ENTER_WINDOW_MS) {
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
  const wideLayout = useMemo(() => (wide ? wideStickyLayoutOf(flow, remPx) : null), [wide, flow, remPx]);
  const compactLayout = useMemo(() => (wide ? null : compactStickyLayoutOf(flow, paperWidth, remPx)), [wide, flow, paperWidth, remPx]);
  const hoverKey = popover?.key ?? spotlightKey;
  const focusKey = hoverKey ?? selectedKey;
  const causal = useMemo(() => causalSetsOf(flow, focusKey), [flow, focusKey]);
  const frontierSteps = useMemo(() => activeFrontierStepsOf(flow), [flow]);

  const clearHover = useCallback(() => {
    setPopover(null);
    setSpotlightKey(null);
  }, []);

  useEffect(() => {
    if (popover !== null && !flow.byKey.has(popover.key)) setPopover(null);
    if (spotlightKey !== null && !flow.byKey.has(spotlightKey)) setSpotlightKey(null);
  }, [popover, spotlightKey, flow.byKey]);

  useEffect(() => {
    clearHover();
  }, [wide, selectedKey, graph?.id, clearHover]);

  useEffect(() => {
    if (popover === null && spotlightKey === null) return;
    const onScroll = () => clearHover();
    const onPointerDown = () => clearHover();
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") clearHover();
    };
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    window.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [popover, spotlightKey, clearHover]);

  useEffect(() => {
    if (!wide || scrollToSelectedNonce === 0 || selectedKey === null || wideLayout === null) return;
    const scroller = scrollerRef.current;
    const placed = wideLayout.byKey.get(selectedKey);
    if (scroller === null || placed === undefined) return;
    const target = placed.x + placed.w / 2 - scroller.clientWidth / 2;
    scroller.scrollLeft = Math.max(0, Math.min(Math.max(0, scroller.scrollWidth - scroller.clientWidth), target));
  }, [wide, scrollToSelectedNonce, selectedKey, wideLayout]);

  const handleNoteEnter = useCallback((key: TaskNodeKey, ev: React.PointerEvent<HTMLElement>) => {
    if (ev.pointerType === "touch") return;
    const guard = mountGuardRef.current;
    if (guard !== null && Math.abs(ev.clientX - guard.x) <= 2 && Math.abs(ev.clientY - guard.y) <= 2) {
      return;
    }
    mountGuardRef.current = null;
    setSpotlightKey(null);
    setPopover({ key, rect: ev.currentTarget.getBoundingClientRect() });
  }, []);

  const handleNoteFocus = useCallback((key: TaskNodeKey, el: HTMLElement) => {
    setSpotlightKey(null);
    setPopover({ key, rect: el.getBoundingClientRect() });
  }, []);

  const handleStepActivate = useCallback(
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

  const handleExpandGraph = useCallback(() => {
    clearHover();
    onExpandGraph?.();
  }, [clearHover, onExpandGraph]);

  // Portals mount on document.body outside AccentScope, so forward the four --send* tokens explicitly.
  const accentStyle = useMemo<React.CSSProperties>(() => {
    if (accentColor !== null) {
      const send = sendColorsOf(accentColor);
      return {
        "--send": send.rest,
        "--send-hover": send.hover,
        "--send-press": send.press,
        "--send-ink": send.ink,
      } as React.CSSProperties;
    }
    if (box === null || typeof getComputedStyle !== "function") return {};
    const cs = getComputedStyle(box);
    const vars: Record<string, string> = {};
    for (const name of ["--send", "--send-hover", "--send-press", "--send-ink"]) {
      const val = cs.getPropertyValue(name).trim();
      if (val) vars[name] = val;
    }
    return vars as React.CSSProperties;
  }, [accentColor, box]);

  const hoveredStep = popover !== null ? (flow.byKey.get(popover.key) ?? null) : null;
  const hoveredNode = popover !== null && nodeByKey !== null ? (nodeByKey.get(popover.key) ?? null) : null;
  const hoveredWorkerId = hoveredNode !== null ? resolveBoundWorker(hoveredNode, workerByKey).workerId : null;
  const hoveredHasChat =
    hoveredNode !== null && graph !== undefined && chatCardIdOf(hoveredNode, graph.status, asks, graph.id) !== null;
  const panelElement = box?.closest<HTMLElement>("aside.work-panel") ?? null;

  const hoverPopover =
    hoveredStep !== null && popover !== null ? (
      <StickyHoverPopover
        step={hoveredStep}
        node={hoveredNode}
        graphStatus={graph?.status ?? "completed"}
        deliveryWatch={graph?.deliveryWatch}
        workerId={hoveredWorkerId}
        hasChatCard={hoveredHasChat}
        anchorRect={popover.rect}
        panelElement={panelElement}
        canvasElement={box}
        accentStyle={accentStyle}
      />
    ) : null;

  if (wide && wideLayout !== null) {
    return (
      <div ref={setBox} data-graph-canvas data-graph-mode="wide" className="work-graph-paper">
        <WideStickyStage
          layout={wideLayout}
          causal={causal}
          graphStatus={graph?.status ?? "completed"}
          nodeByKey={nodeByKey}
          selectedKey={selectedKey}
          scrollerRef={scrollerRef}
          onEnter={handleNoteEnter}
          onLeave={clearHover}
          onFocusVisible={handleNoteFocus}
          onBlur={clearHover}
          onActivateStep={handleStepActivate}
          onOpenWorkerById={onOpenWorkerById !== undefined ? handleOpenWorkerById : undefined}
          onSkipStep={onSkipStep}
          skipDisabled={skipDisabled}
        />
        {hoverPopover}
      </div>
    );
  }

  const layout = compactLayout!;
  const interactive = onSelectStep !== undefined;
  const touchExpandOnly = mobile && onExpandGraph !== undefined;
  const activeGraph = graph !== undefined && graph.status === "active";
  const waitingPmStep = activeGraph ? (flow.steps.find((s) => s.status === "waiting_pm") ?? null) : null;
  const watchWait =
    activeGraph && !hasDeliveryRow && graph.deliveryWatch !== undefined && waitingPmStep !== null ? graph.deliveryWatch : null;
  const displayFrontier =
    watchWait !== null && waitingPmStep !== null ? frontierSteps.filter((s) => s.key !== waitingPmStep.key) : frontierSteps;
  const maxStepRows = watchWait !== null ? STICKY_FRONTIER_MAX_ROWS - 1 : STICKY_FRONTIER_MAX_ROWS;
  const visibleFrontier = activeGraph ? displayFrontier.slice(0, maxStepRows) : [];
  const frontierOverflow = activeGraph ? Math.max(0, displayFrontier.length - visibleFrontier.length) : 0;

  return (
    <div ref={setBox} data-graph-canvas data-graph-mode="compact" className="work-graph-paper">
      <CompactStickyStage
        layout={layout}
        causal={causal}
        paperWidth={paperWidth}
        hoverKey={hoverKey}
        interactive={interactive}
        touchExpandOnly={touchExpandOnly}
        expandLabel={expandLabel}
        graphTitle={graph?.title}
        onEnter={handleNoteEnter}
        onLeave={clearHover}
        onFocusVisible={handleNoteFocus}
        onBlur={clearHover}
        onActivateStep={handleStepActivate}
        onExpandGraph={handleExpandGraph}
      />

      <StickyFrontierStrip
        visibleFrontier={visibleFrontier}
        overflow={frontierOverflow}
        watchWait={watchWait}
        waitingPmStep={waitingPmStep}
        nodeByKey={nodeByKey}
        workerByKey={workerByKey}
        hoverKey={hoverKey}
        onHoverStep={setSpotlightKey}
        onActivateStep={handleStepActivate}
        onExpandGraph={onExpandGraph !== undefined ? handleExpandGraph : undefined}
      />

      {hoverPopover}
    </div>
  );
});
