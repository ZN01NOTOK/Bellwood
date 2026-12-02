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
import { STICKY_COMPACT_DEFAULT_WIDTH_PX, STICKY_FRONTIER_MAX_ROWS } from "../limits.ts";
import type { WorkerEntry } from "../selectors.ts";
import { readRootRemPx } from "../shell-layout.ts";
import { subscribeUiScale } from "../ui-scale.ts";
import { WORK_STATUS_META } from "../work-status.ts";
import { resolveBoundWorker } from "./GateDecisionCard.tsx";
import { chatCardIdOf } from "./GraphStepInspector.tsx";
import { CompactStickyNote, StickyHoverPopover, WideStickyCard } from "./StickyNoteParts.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

const EMPTY_WORKERS: ReadonlyMap<WorkerId, WorkerEntry> = new Map();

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
  nodeByKey,
  workerByKey,
  selectedKey,
  scrollerRef,
  onEnter,
  onLeave,
  onFocusVisible,
  onBlur,
  onActivateStep,
  onOpenWorkerById,
}: {
  layout: DagLayout;
  causal: CausalSets;
  nodeByKey: ReadonlyMap<TaskNodeKey, TaskNode> | null;
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  selectedKey: TaskNodeKey | null;
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  onEnter: (key: TaskNodeKey, ev: React.PointerEvent<HTMLElement>) => void;
  onLeave: () => void;
  onFocusVisible: (key: TaskNodeKey, el: HTMLElement) => void;
  onBlur: () => void;
  onActivateStep: (key: TaskNodeKey) => void;
  onOpenWorkerById?: ((workerId: WorkerId) => void) | undefined;
}): React.ReactElement {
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
          {layout.edges.map((edge) => {
            const highlighted = isEdgeHighlighted(edge.fromKey, edge.toKey, causal);
            const dimmed = causal.active !== null && !highlighted;
            const activeStroke = causal.active !== null && highlighted;
            const stroke = activeStroke ? "var(--send-ink)" : edge.visual.color;
            const strokeWidth = activeStroke ? edge.visual.width + 0.35 : edge.visual.width;
            return (
              <g
                key={`${edge.fromKey}->${edge.toKey}`}
                data-edge-from={edge.fromKey}
                data-edge-to={edge.toKey}
                data-edge-tone={edge.visual.tone}
                data-dimmed={dimmed ? "true" : undefined}
                className="sticky-edge"
                opacity={dimmed ? 0.18 : 1}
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
          const bound = realNode !== null ? resolveBoundWorker(realNode, workerByKey) : { workerId: null, worker: null };
          const dimmed = causal.active !== null && !causal.active.has(placed.key);
          const canOpenWorker = bound.workerId !== null && onOpenWorkerById !== undefined;
          return (
            <WideStickyCard
              key={placed.key}
              node={placed}
              workerId={bound.workerId}
              selected={selectedKey === placed.key}
              dimmed={dimmed}
              onEnter={(ev) => onEnter(placed.key, ev)}
              onLeave={onLeave}
              onFocusVisible={(el) => onFocusVisible(placed.key, el)}
              onBlur={onBlur}
              onClick={() => onActivateStep(placed.key)}
              onOpenWorkerClick={canOpenWorker ? () => onOpenWorkerById(bound.workerId!) : undefined}
            />
          );
        })}
      </div>
    </div>
  );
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
}): React.ReactElement | null {
  if (visibleFrontier.length === 0 && watchWait === null) return null;
  return (
    <div className="sticky-frontier-strip" data-frontier-strip>
      {visibleFrontier.map((step, idx, arr) => {
        const pill = WORK_STATUS_META[step.status].pillLabel;
        const realNode = nodeByKey?.get(step.key) ?? null;
        const bound = realNode !== null ? resolveBoundWorker(realNode, workerByKey) : { workerId: null, worker: null };
        const showOverflow = idx === arr.length - 1 && overflow > 0;
        return (
          <button
            key={step.key}
            type="button"
            className="sticky-frontier-row pointer-coarse:min-h-11"
            data-frontier-key={step.key}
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
              {(step.status === "waiting" || step.status === "flagged" || step.status === "failed") && pill !== null ? (
                <span className="work-status-pill" data-status={step.status}>
                  {pill}
                </span>
              ) : bound.workerId !== null ? (
                <span>#{bound.workerId}</span>
              ) : null}
              {showOverflow && <span className="sticky-frontier-more">+{overflow}</span>}
            </span>
          </button>
        );
      })}
      {watchWait !== null && waitingPmStep !== null && (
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
}: GraphCanvasProps): React.ReactElement {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [hoverKey, setHoverKey] = useState<TaskNodeKey | null>(null);
  const [hoverRect, setHoverRect] = useState<DOMRect | null>(null);
  const accentColor = useAccentColor();
  const { width: paperWidth, remPx } = useCanvasMetrics(box);

  const nodeByKey = useMemo(
    () => (graph === undefined ? null : new Map(graph.nodes.map((n) => [n.key, n]))),
    [graph],
  );
  const wideLayout = useMemo(() => (wide ? wideStickyLayoutOf(flow, remPx) : null), [wide, flow, remPx]);
  const compactLayout = useMemo(() => (wide ? null : compactStickyLayoutOf(flow, paperWidth)), [wide, flow, paperWidth]);
  const focusKey = hoverKey ?? selectedKey;
  const causal = useMemo(() => causalSetsOf(flow, focusKey), [flow, focusKey]);
  const frontierSteps = useMemo(() => activeFrontierStepsOf(flow), [flow]);

  const clearHover = useCallback(() => {
    setHoverKey(null);
    setHoverRect(null);
  }, []);

  useEffect(() => {
    if (hoverKey !== null && !flow.byKey.has(hoverKey)) clearHover();
  }, [hoverKey, flow.byKey, clearHover]);

  useEffect(() => {
    if (hoverKey === null) return;
    const onScroll = () => clearHover();
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", onScroll, { capture: true });
  }, [hoverKey, clearHover]);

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
    setHoverKey(key);
    setHoverRect(ev.currentTarget.getBoundingClientRect());
  }, []);

  const handleNoteFocus = useCallback((key: TaskNodeKey, el: HTMLElement) => {
    setHoverKey(key);
    setHoverRect(el.getBoundingClientRect());
  }, []);

  const handleStepActivate = useCallback(
    (key: TaskNodeKey) => {
      clearHover();
      onSelectStep?.(key);
    },
    [clearHover, onSelectStep],
  );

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

  const hoveredStep = hoverKey !== null ? (flow.byKey.get(hoverKey) ?? null) : null;
  const hoveredNode = hoverKey !== null && nodeByKey !== null ? (nodeByKey.get(hoverKey) ?? null) : null;
  const hoveredWorkerId = hoveredNode !== null ? resolveBoundWorker(hoveredNode, workerByKey).workerId : null;
  const hoveredHasChat =
    hoveredNode !== null && graph !== undefined && chatCardIdOf(hoveredNode, graph.status, asks, graph.id) !== null;
  const panelElement = box?.closest<HTMLElement>("aside.work-panel") ?? null;

  const hoverPopover =
    hoveredStep !== null && hoverRect !== null ? (
      <StickyHoverPopover
        step={hoveredStep}
        node={hoveredNode}
        graphStatus={graph?.status ?? "completed"}
        deliveryWatch={graph?.deliveryWatch}
        workerId={hoveredWorkerId}
        hasChatCard={hoveredHasChat}
        anchorRect={hoverRect}
        panelElement={panelElement}
        accentStyle={accentStyle}
      />
    ) : null;

  if (wide && wideLayout !== null) {
    return (
      <div ref={setBox} data-graph-canvas data-graph-mode="wide" className="work-graph-paper">
        <WideStickyStage
          layout={wideLayout}
          causal={causal}
          nodeByKey={nodeByKey}
          workerByKey={workerByKey}
          selectedKey={selectedKey}
          scrollerRef={scrollerRef}
          onEnter={handleNoteEnter}
          onLeave={clearHover}
          onFocusVisible={handleNoteFocus}
          onBlur={clearHover}
          onActivateStep={handleStepActivate}
          onOpenWorkerById={onOpenWorkerById}
        />
        {hoverPopover}
      </div>
    );
  }

  const layout = compactLayout!;
  const interactive = onSelectStep !== undefined;
  const activeGraph = graph !== undefined && graph.status === "active";
  const waitingPmStep = activeGraph ? (flow.steps.find((s) => s.status === "waiting_pm") ?? null) : null;
  const watchWait =
    activeGraph && !hasDeliveryRow && graph.deliveryWatch !== undefined && waitingPmStep !== null ? graph.deliveryWatch : null;
  const maxStepRows = watchWait !== null ? STICKY_FRONTIER_MAX_ROWS - 1 : STICKY_FRONTIER_MAX_ROWS;
  const visibleFrontier = activeGraph ? frontierSteps.slice(0, maxStepRows) : [];
  const frontierOverflow = activeGraph ? Math.max(0, frontierSteps.length - visibleFrontier.length) : 0;
  const needsCompactScroll = layout.width > paperWidth + 1;

  return (
    <div ref={setBox} data-graph-canvas data-graph-mode="compact" className="work-graph-paper">
      <div className={needsCompactScroll ? "sticky-stage-scroll" : undefined}>
        <div className="sticky-stage" style={{ width: needsCompactScroll ? layout.width : "100%", height: layout.height }}>
          <svg
            aria-hidden="true"
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            preserveAspectRatio="none"
            className="sticky-svg"
          >
            {layout.edges.map((edge) => {
              const highlighted = isEdgeHighlighted(edge.fromKey, edge.toKey, causal);
              const dimmed = causal.active !== null && !highlighted;
              const activeStroke = causal.active !== null && highlighted;
              return (
                <path
                  key={`${edge.fromKey}->${edge.toKey}`}
                  data-edge-from={edge.fromKey}
                  data-edge-to={edge.toKey}
                  data-edge-tone={edge.visual.tone}
                  data-dimmed={dimmed ? "true" : undefined}
                  d={edge.d}
                  fill="none"
                  stroke={activeStroke ? "var(--send-ink)" : edge.visual.color}
                  strokeWidth={activeStroke ? edge.visual.width + 0.35 : edge.visual.width}
                  strokeDasharray={edge.visual.dash || undefined}
                  strokeLinecap="round"
                  className="sticky-edge"
                  opacity={dimmed ? 0.18 : 1}
                />
              );
            })}
          </svg>
          {layout.nodes.map((placed) => {
            const dimmed = causal.active !== null && !causal.active.has(placed.key);
            return (
              <CompactStickyNote
                key={placed.key}
                node={placed}
                hovered={hoverKey === placed.key}
                dimmed={dimmed}
                interactive={interactive}
                onEnter={(ev) => handleNoteEnter(placed.key, ev)}
                onLeave={clearHover}
                onFocusVisible={(el) => handleNoteFocus(placed.key, el)}
                onBlur={clearHover}
                onClick={interactive ? () => handleStepActivate(placed.key) : undefined}
              />
            );
          })}
        </div>
      </div>

      <StickyFrontierStrip
        visibleFrontier={visibleFrontier}
        overflow={frontierOverflow}
        watchWait={watchWait}
        waitingPmStep={waitingPmStep}
        nodeByKey={nodeByKey}
        workerByKey={workerByKey}
        hoverKey={hoverKey}
        onHoverStep={setHoverKey}
        onActivateStep={handleStepActivate}
      />

      {hoverPopover}
    </div>
  );
});
