import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import { createPortal } from "react-dom";
import type { TaskGraph, TaskNode, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { cleanWorkerTitle } from "../format.ts";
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
import { cn } from "../lib/utils.ts";
import {
  GRAPH_FLOW_REM,
  OVERVIEW_DEFAULT_WIDTH_PX,
  OVERVIEW_SYNTHETIC_ENTER_WINDOW_MS,
  OVERVIEW_TOOLTIP_GAP_PX,
  OVERVIEW_TOOLTIP_PAD_PX,
} from "../limits.ts";
import type { WorkerEntry } from "../selectors.ts";
import { readRootRemPx } from "../shell-layout.ts";
import { subscribeUiScale } from "../ui-scale.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { boundWorkerIdsOfNode, isStepSkippable } from "../work-panel-model.ts";
import { WORK_STATUS_LABEL, WORK_STATUS_META, workerWorkStatusOf } from "../work-status.ts";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

const EMPTY_WORKERS: ReadonlyMap<WorkerId, WorkerEntry> = new Map();
const CAUSAL_EDGE_COLOR = "#524234";
const NON_CAUSAL_EDGE_COLOR = "#e2dcd3";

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
  wide?: boolean;
  graph?: TaskGraph;
  workerByKey?: ReadonlyMap<WorkerId, WorkerEntry>;
  selectedKey?: TaskNodeKey | null;
  /** Suppresses the watch wait line when GraphDeliveryRow already renders below an all-done graph. */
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
  barRect,
  panelElement,
}: {
  step: FlowStep;
  anchorRect: DOMRect;
  stageRect: DOMRect | null;
  barRect: DOMRect | null;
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
    // Prefer below the Overview stage so the tooltip never covers blocks, the "Overview" label, or the graph title.
    const avoidTop = barRect !== null && barRect.height > 0 ? barRect.top : stageRect !== null && stageRect.height > 0 ? stageRect.top : anchorRect.top;
    const avoidBottom = stageRect !== null && stageRect.height > 0 ? stageRect.bottom : anchorRect.bottom;
    const maxBottom = Math.min(window.innerHeight - OVERVIEW_TOOLTIP_PAD_PX, bounds.bottom - OVERVIEW_TOOLTIP_PAD_PX);
    let top = avoidBottom + OVERVIEW_TOOLTIP_GAP_PX;
    if (top + tipH > maxBottom) {
      top = avoidTop - tipH - OVERVIEW_TOOLTIP_GAP_PX;
    }
    setPos({ left: Math.round(left), top: Math.round(Math.max(OVERVIEW_TOOLTIP_PAD_PX, top)) });
  }, [anchorRect, stageRect, barRect, panelElement, step.key, step.title]);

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
      {step.title}
    </div>,
    document.body,
  );
}

function EarlierWorkersPopover({
  workerIds,
  workerByKey,
  onOpenWorkerById,
  onOpened,
}: {
  workerIds: readonly WorkerId[];
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  onOpenWorkerById?: ((workerId: WorkerId) => void) | undefined;
  onOpened: () => void;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const count = workerIds.length;
  const plural = count === 1 ? "Worker" : "Workers";

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onOpened();
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="work-live-more touch-target"
          aria-label={`Show ${count} earlier ${plural}`}
          title={`${count} earlier ${plural}`}
          onClick={(ev) => ev.stopPropagation()}
        >
          +{count}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-max min-w-44 max-w-68 p-1.5"
        onClick={(ev) => ev.stopPropagation()}
        onPointerDown={(ev) => ev.stopPropagation()}
      >
        <div className="flex flex-col gap-0.5">
          {workerIds.map((wid) => {
            const entry = workerByKey.get(wid);
            const status = entry !== undefined ? workerWorkStatusOf(entry) : null;
            const title = entry !== undefined ? cleanWorkerTitle(entry.title).trim() : "";
            const statusText = status !== null ? WORK_STATUS_META[status].detailLabel : null;
            const showTitle = title.length > 0 && title !== "Worker";
            const showPill = status !== null && WORK_STATUS_META[status].pillLabel !== null;
            const labelParts = [`Open Worker #${wid}`, showTitle ? title : statusText].filter(Boolean);
            const content = (
              <>
                {status !== null && <WorkStatusIcon status={status} />}
                <span className="shrink-0 font-medium text-foreground tabular-nums">#{wid}</span>
                {showTitle ? (
                  <span className="min-w-0 flex-1 truncate text-muted-foreground" title={title}>
                    {title}
                  </span>
                ) : statusText !== null ? (
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{statusText}</span>
                ) : null}
                {showTitle && showPill && (
                  <span className="work-status-pill shrink-0" data-status={status}>
                    {WORK_STATUS_META[status].pillLabel}
                  </span>
                )}
              </>
            );
            return onOpenWorkerById !== undefined ? (
              <button
                key={wid}
                type="button"
                aria-label={labelParts.join(" ")}
                className="flex w-full cursor-pointer items-center gap-2 rounded-xs px-2 py-1.5 text-left text-xs transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus pointer-coarse:min-h-11"
                onClick={(ev) => {
                  ev.stopPropagation();
                  setOpen(false);
                  onOpenWorkerById(wid);
                }}
              >
                {content}
              </button>
            ) : (
              <span key={wid} className="flex items-center gap-2 px-2 py-1.5 text-xs">
                {content}
              </span>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function LiveStepCard({
  step,
  node,
  graphStatus,
  workerByKey,
  watchWait,
  selected,
  hovered,
  causalRole,
  skipDisabled,
  onHoverStep,
  onActivateStep,
  onOpenWorkerById,
  onSkipStep,
}: {
  step: FlowStep;
  node: TaskNode | null;
  graphStatus: TaskGraph["status"];
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  watchWait: { watchId: number; body: string } | null;
  selected: boolean;
  hovered: boolean;
  causalRole?: CausalRole | undefined;
  skipDisabled: boolean;
  onHoverStep: (key: TaskNodeKey | null) => void;
  onActivateStep: (key: TaskNodeKey) => void;
  onOpenWorkerById?: ((workerId: WorkerId) => void) | undefined;
  onSkipStep?: ((key: TaskNodeKey) => void) | undefined;
}): React.ReactElement {
  const pill = WORK_STATUS_META[step.status].pillLabel;
  const workerIds = node !== null ? boundWorkerIdsOfNode(node) : [];
  const latestWorkerId = workerIds.length > 0 ? workerIds[workerIds.length - 1]! : null;
  const earlierWorkerIds = workerIds.length > 1 ? workerIds.slice(0, -1).reverse() : [];
  const canSkip = node !== null && onSkipStep !== undefined && isStepSkippable(node, graphStatus);
  const showFooter = latestWorkerId !== null || canSkip;
  const watchLabel = watchWait !== null ? `Waiting for #${watchWait.watchId}: ${watchWait.body}` : null;

  const [confirmingSkip, setConfirmingSkip] = useState(false);
  const skipBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!canSkip || skipDisabled) setConfirmingSkip(false);
  }, [canSkip, skipDisabled, step.key]);

  useEffect(() => {
    if (!confirmingSkip) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (skipBtnRef.current !== null && ev.target instanceof Node && skipBtnRef.current.contains(ev.target)) return;
      setConfirmingSkip(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.stopPropagation();
      ev.preventDefault();
      setConfirmingSkip(false);
    };
    window.addEventListener("pointerdown", onPointerDown, { capture: true });
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [confirmingSkip]);

  const cardAria = pill !== null ? `${step.title} ${pill}` : `${step.title} ${WORK_STATUS_LABEL[step.status]}`;

  return (
    <div
      data-live-step={step.key}
      data-status={step.status}
      data-selected={selected ? "true" : undefined}
      data-hovered={hovered ? "true" : undefined}
      data-causal={causalRole}
      className="work-live-card"
      onPointerEnter={(ev) => {
        if (ev.pointerType !== "touch") onHoverStep(step.key);
      }}
      onPointerLeave={() => onHoverStep(null)}
      onClick={(ev) => {
        if ((ev.target as Element).closest("button, a") !== null) return;
        setConfirmingSkip(false);
        onActivateStep(step.key);
      }}
    >
      <button
        type="button"
        aria-label={cardAria}
        aria-pressed={selected || undefined}
        className="work-live-card-main"
        onClick={() => {
          setConfirmingSkip(false);
          onActivateStep(step.key);
        }}
      >
        <span className="work-live-card-top">
          <WorkStatusIcon status={step.status} />
          {pill !== null && (
            <span className="work-status-pill" data-status={step.status}>
              {pill}
            </span>
          )}
        </span>
        <span className="work-live-card-title" title={step.title}>
          {step.title}
        </span>
        {watchLabel !== null && watchWait !== null && (
          <span className="work-live-card-watch" data-frontier-watch={watchWait.watchId} title={watchLabel}>
            {watchLabel}
          </span>
        )}
      </button>
      {showFooter && (
        <div className="work-live-card-foot">
          {latestWorkerId !== null && (
            <div className="work-live-card-workers">
              {onOpenWorkerById !== undefined ? (
                <button
                  type="button"
                  className="work-live-worker-tag touch-target"
                  aria-label={`Open Worker #${latestWorkerId}`}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setConfirmingSkip(false);
                    onOpenWorkerById(latestWorkerId);
                  }}
                >
                  #{latestWorkerId}
                </button>
              ) : (
                <span className="work-live-worker-tag work-live-worker-static">#{latestWorkerId}</span>
              )}
              {earlierWorkerIds.length > 0 && (
                <EarlierWorkersPopover
                  workerIds={earlierWorkerIds}
                  workerByKey={workerByKey}
                  onOpenWorkerById={onOpenWorkerById}
                  onOpened={() => setConfirmingSkip(false)}
                />
              )}
            </div>
          )}
          {canSkip && (
            <button
              ref={skipBtnRef}
              type="button"
              className="work-live-skip touch-target"
              data-confirming={confirmingSkip ? "true" : undefined}
              aria-label={confirmingSkip ? `Confirm skip ${step.title}` : `Skip ${step.title}`}
              disabled={skipDisabled}
              onClick={(ev) => {
                ev.stopPropagation();
                if (!confirmingSkip) {
                  setConfirmingSkip(true);
                  return;
                }
                setConfirmingSkip(false);
                onSkipStep(step.key);
              }}
            >
              {confirmingSkip ? "Skip?" : "Skip"}
            </button>
          )}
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
  selectedKey = null,
  hasDeliveryRow = false,
  onSelectStep,
  onOpenWorkerById,
  onSkipStep,
  skipDisabled = false,
}: GraphCanvasProps): React.ReactElement {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const [barEl, setBarEl] = useState<HTMLDivElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const [tooltip, setTooltip] = useState<{
    key: TaskNodeKey;
    rect: DOMRect;
    stageRect: DOMRect | null;
    barRect: DOMRect | null;
  } | null>(null);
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
  const stageH = useMemo(() => overviewHeightPxOf(flow, remPx), [flow, remPx]);
  const padPx = Math.round(GRAPH_FLOW_REM.minimapPad * remPx);
  const mm = useMemo(() => overviewGeometryOf(flow, stageWidth, stageH, padPx), [flow, stageWidth, stageH, padPx]);
  const hoverKey = tooltip?.key ?? spotlightKey;
  const focusKey = hoverKey ?? selectedKey;
  const causal = useMemo(() => causalSetsOf(flow, focusKey), [flow, focusKey]);
  const orderedEdges = useMemo(() => orderOverviewEdges(mm.edges, causal), [mm.edges, causal]);

  const activeGraph = graph !== undefined && graph.status === "active";
  const liveSteps = useMemo(() => (activeGraph ? activeFrontierStepsOf(flow) : []), [activeGraph, flow]);
  const waitingPmStep = activeGraph ? (liveSteps.find((s) => s.status === "waiting_pm") ?? null) : null;
  const watchWait =
    activeGraph && !hasDeliveryRow && graph.deliveryWatch !== undefined && waitingPmStep !== null ? graph.deliveryWatch : null;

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
  }, [wide, selectedKey, graph?.id, clearHover]);

  useEffect(() => {
    if (tooltip === null && spotlightKey === null) return;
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
  }, [tooltip, spotlightKey, clearHover]);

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
        barRect: barEl?.getBoundingClientRect() ?? null,
      });
    },
    [stageEl, barEl],
  );

  const handleOverviewFocus = useCallback(
    (key: TaskNodeKey, el: HTMLElement) => {
      setSpotlightKey(null);
      setTooltip({
        key,
        rect: el.getBoundingClientRect(),
        stageRect: stageEl?.getBoundingClientRect() ?? null,
        barRect: barEl?.getBoundingClientRect() ?? null,
      });
    },
    [stageEl, barEl],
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

  const hoveredStep = tooltip !== null ? (flow.byKey.get(tooltip.key) ?? null) : null;
  const panelElement = box?.closest<HTMLElement>("aside.work-panel") ?? null;
  const interactive = onSelectStep !== undefined;
  const hasCards = liveSteps.length > 0;

  return (
    <div
      ref={setBox}
      data-graph-canvas
      data-graph-mode={wide ? "wide" : "compact"}
      className="work-graph-paper"
    >
      <div ref={setBarEl} className={cn("work-minimap-bar", !hasCards && "work-minimap-bar-sole")} data-minimap-bar>
        <div className="work-minimap-head">
          <span className="text-xs font-medium text-muted-foreground">Overview</span>
        </div>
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
              const stroke = activeStroke ? CAUSAL_EDGE_COLOR : nonCausal ? NON_CAUSAL_EDGE_COLOR : edge.color;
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
                  strokeWidth={activeStroke ? 1.6 : 1.1}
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
              return (
                <button
                  key={node.key}
                  type="button"
                  data-overview-step={node.key}
                  data-status={node.status}
                  data-selected={selected ? "true" : undefined}
                  data-causal={role}
                  aria-label={label}
                  className="work-minimap-node work-minimap-node-interactive"
                  style={style}
                  onPointerEnter={(ev) => handleOverviewEnter(node.key, ev)}
                  onPointerLeave={clearHover}
                  onFocus={(ev) => {
                    if (ev.currentTarget.matches(":focus-visible")) handleOverviewFocus(node.key, ev.currentTarget);
                  }}
                  onBlur={clearHover}
                  onClick={() => handleActivateStep(node.key)}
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
                onBlur={clearHover}
              />
            );
          })}
        </div>
      </div>

      {hasCards && (
        <div data-live-list className={cn("work-live-list", wide && "work-live-grid")}>
          {liveSteps.map((step) => (
            <LiveStepCard
              key={step.key}
              step={step}
              node={nodeByKey?.get(step.key) ?? null}
              graphStatus={graph?.status ?? "completed"}
              workerByKey={workerByKey}
              watchWait={watchWait !== null && waitingPmStep?.key === step.key ? watchWait : null}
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

      {hoveredStep !== null && tooltip !== null && (
        <OverviewTooltip
          step={hoveredStep}
          anchorRect={tooltip.rect}
          stageRect={tooltip.stageRect}
          barRect={tooltip.barRect}
          panelElement={panelElement}
        />
      )}
    </div>
  );
});
