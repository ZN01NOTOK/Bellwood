import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import type { TaskNodeKey } from "../../shared/index.ts";
import {
  activeFrontierScrollLeftOf,
  causalSetsOf,
  compactLinearLayoutOf,
  graphPresentationOf,
  horizontalDagLayoutOf,
  isEdgeHighlighted,
  minimapGeometryOf,
  type CausalSets,
  type DagLayout,
  type GraphFlow,
  type PlacedDagNode,
} from "../graph-flow.ts";
import { cn } from "../lib/utils.ts";
import { GRAPH_EDGE_FADE_THRESHOLD_PX, GRAPH_FLOW_REM, GRAPH_MINIMAP_MIN_LENS_PX } from "../limits.ts";
import { readRootRemPx } from "../shell-layout.ts";
import { subscribeUiScale } from "../ui-scale.ts";
import { WORK_STATUS_LABEL, WORK_STATUS_META } from "../work-status.ts";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export interface GraphCanvasProps {
  flow: GraphFlow;
  /** Expanded split pane uses slightly wider cards and gaps. */
  wide?: boolean;
  /** Currently selected step key for causal spotlight and active ring. */
  selectedKey?: TaskNodeKey | null;
  /** Incrementing nonce tells the canvas to scroll selectedKey into view. */
  scrollToSelectedNonce?: number;
  /** Omit for read-only historical graphs in Completed. */
  onSelectStep?: (key: TaskNodeKey) => void;
}

function useCanvasMetrics(box: HTMLDivElement | null): { width: number; remPx: number } {
  const [remPx, setRemPx] = useState<number>(() => readRootRemPx());
  const [width, setWidth] = useState<number>(0);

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
    if (box === null) {
      setWidth(0);
      return;
    }
    const update = (next: number) => {
      const safe = Number.isFinite(next) && next > 0 ? next : 0;
      setWidth((prev) => (Math.abs(prev - safe) < 0.5 ? prev : safe));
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

function DagCard({
  node,
  singleLine,
  selected,
  causal,
  interactive,
  onSelect,
  onHover,
}: {
  node: PlacedDagNode;
  singleLine: boolean;
  selected: boolean;
  causal: CausalSets;
  interactive: boolean;
  onSelect?: (key: TaskNodeKey) => void;
  onHover?: (key: TaskNodeKey | null) => void;
}): React.ReactElement {
  const pill = WORK_STATUS_META[node.status].pillLabel;
  const dimmed = causal.active !== null && !causal.active.has(node.key);
  const causalRole = selected
    ? "selected"
    : causal.ancestors.has(node.key)
      ? "upstream"
      : causal.descendants.has(node.key)
        ? "downstream"
        : undefined;
  const hasTopRow = !singleLine && pill !== null;
  const style: React.CSSProperties = { left: node.x, top: node.y, width: node.w, height: node.h };
  const cardClass = cn(
    "work-dag-node",
    singleLine ? "work-dag-node-single" : hasTopRow ? "work-dag-node-stacked" : "work-dag-node-row",
    interactive && "work-dag-node-interactive",
    selected && "work-dag-node-selected",
    dimmed && "work-dag-dimmed",
  );

  const content = singleLine ? (
    <>
      <WorkStatusIcon status={node.status} />
      <span className="work-dag-title work-dag-title-single" title={node.title}>
        {node.title}
      </span>
      {pill !== null && (
        <span className="work-status-pill" data-status={node.status}>
          {pill}
        </span>
      )}
    </>
  ) : hasTopRow ? (
    <>
      <span className="work-dag-node-top">
        <WorkStatusIcon status={node.status} />
        <span className="work-status-pill" data-status={node.status}>
          {pill}
        </span>
      </span>
      <span className="work-dag-title" title={node.title}>
        {node.title}
      </span>
    </>
  ) : (
    <>
      <WorkStatusIcon status={node.status} className="work-dag-row-icon" />
      <span className="work-dag-title" title={node.title}>
        {node.title}
      </span>
    </>
  );

  if (interactive && onSelect !== undefined) {
    return (
      <button
        type="button"
        data-step-key={node.key}
        data-status={node.status}
        data-selected={selected ? "true" : undefined}
        data-causal={causalRole}
        data-dimmed={dimmed ? "true" : undefined}
        aria-label={`${node.title}, ${WORK_STATUS_LABEL[node.status]}`}
        aria-pressed={selected}
        title={node.title}
        style={style}
        onClick={() => onSelect(node.key)}
        onPointerEnter={() => onHover?.(node.key)}
        onPointerLeave={() => onHover?.(null)}
        className={cardClass}
      >
        {content}
      </button>
    );
  }

  return (
    <div
      data-step-key={node.key}
      data-status={node.status}
      data-causal={causalRole}
      data-dimmed={dimmed ? "true" : undefined}
      title={node.title}
      style={style}
      className={cardClass}
    >
      {content}
      <span className="sr-only">{WORK_STATUS_LABEL[node.status]}</span>
    </div>
  );
}

function MinimapBar({
  layout,
  causal,
  selectedKey,
  availableWidth,
  remPx,
  lens,
  onJumpRatio,
  onFocusActive,
  onScrollStart,
}: {
  layout: DagLayout;
  causal: CausalSets;
  selectedKey: TaskNodeKey | null;
  availableWidth: number;
  remPx: number;
  lens: { left: number; width: number };
  onJumpRatio: (ratio: number) => void;
  onFocusActive: () => void;
  onScrollStart: () => void;
}): React.ReactElement {
  const stageRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const paperPadPx = Math.round(GRAPH_FLOW_REM.paperPadInline * remPx);
  const mmW = Math.max(200, Math.round(availableWidth - paperPadPx));
  const mmH = Math.round(GRAPH_FLOW_REM.minimapH * remPx);
  const mmPad = Math.round(GRAPH_FLOW_REM.minimapPad * remPx);
  const mm = useMemo(() => minimapGeometryOf(layout, mmW, mmH, mmPad), [layout, mmW, mmH, mmPad]);

  const jumpAt = useCallback(
    (clientX: number) => {
      const stage = stageRef.current;
      if (stage === null) return;
      const rect = stage.getBoundingClientRect();
      if (!(rect.width > 0)) return;
      const svgX = ((clientX - rect.left) / rect.width) * mm.width;
      const contentSpan = Math.max(1, layout.width * mm.scale);
      const ratio = (svgX - mm.offX) / contentSpan;
      onJumpRatio(Math.max(0, Math.min(1, ratio)));
    },
    [layout.width, mm.offX, mm.scale, mm.width, onJumpRatio],
  );

  const lensLeft = Math.max(1, Math.min(mm.width - 10, mm.offX + lens.left * layout.width * mm.scale));
  const lensW = Math.max(
    GRAPH_MINIMAP_MIN_LENS_PX,
    Math.min(mm.width - lensLeft - 1, lens.width * layout.width * mm.scale),
  );

  return (
    <div className="work-minimap-bar" data-minimap-bar>
      <div className="work-minimap-head">
        <span className="text-xs font-medium text-muted-foreground">Overview</span>
        <div className="flex items-center gap-1.5 pointer-coarse:gap-2">
          <button type="button" className="work-minimap-btn touch-target" onClick={onFocusActive}>
            Focus active
          </button>
          <button type="button" className="work-minimap-btn touch-target" onClick={onScrollStart}>
            Start
          </button>
        </div>
      </div>
      <div
        ref={stageRef}
        role="presentation"
        data-minimap-stage
        className="work-minimap-stage"
        style={{ height: mmH }}
        onPointerDown={(event) => {
          draggingRef.current = true;
          jumpAt(event.clientX);
          event.currentTarget.setPointerCapture?.(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (draggingRef.current) jumpAt(event.clientX);
        }}
        onPointerUp={() => {
          draggingRef.current = false;
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
      >
        <svg className="block h-full w-full" viewBox={`0 0 ${mm.width} ${mm.height}`} preserveAspectRatio="none" aria-hidden="true">
          {mm.edges.map((edge) => {
            const dimmed = causal.active !== null && !isEdgeHighlighted(edge.fromKey, edge.toKey, causal);
            return (
              <path
                key={`${edge.fromKey}->${edge.toKey}`}
                d={edge.d}
                fill="none"
                stroke={edge.color}
                strokeWidth={causal.active !== null && !dimmed ? 1.5 : 1}
                strokeDasharray={edge.dash || undefined}
                opacity={dimmed ? 0.22 : 1}
              />
            );
          })}
          {mm.nodes.map((node) => {
            const dimmed = causal.active !== null && !causal.active.has(node.key);
            const selected = selectedKey === node.key;
            return (
              <rect
                key={node.key}
                x={node.x}
                y={node.y}
                width={node.w}
                height={node.h}
                rx={2.5}
                fill={node.fill}
                opacity={dimmed ? 0.22 : 1}
                stroke={selected ? "var(--select-line)" : undefined}
                strokeWidth={selected ? 1.5 : undefined}
              />
            );
          })}
          <rect
            data-minimap-lens
            x={lensLeft}
            y={2}
            width={lensW}
            height={Math.max(8, mm.height - 4)}
            rx={4}
            fill="var(--graph-lens-bg)"
            stroke="var(--graph-lens-border)"
            strokeWidth={1.5}
          />
        </svg>
      </div>
    </div>
  );
}

export const GraphCanvas = memo(function GraphCanvas({
  flow,
  wide = false,
  selectedKey = null,
  scrollToSelectedNonce = 0,
  onSelectStep,
}: GraphCanvasProps): React.ReactElement {
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{ active: boolean; startX: number; startScroll: number }>({ active: false, startX: 0, startScroll: 0 });
  const centeredOnceRef = useRef(false);
  const [hoverKey, setHoverKey] = useState<TaskNodeKey | null>(null);
  const [scrollState, setScrollState] = useState({ leftRatio: 0, widthRatio: 1, fadeLeft: false, fadeRight: false });

  const { width: paperWidth, remPx } = useCanvasMetrics(box);
  const innerAvailW = Math.max(0, paperWidth - Math.round(GRAPH_FLOW_REM.paperPadInline * remPx));
  const horizontal = useMemo(() => horizontalDagLayoutOf(flow, { wide, remPx }), [flow, wide, remPx]);
  const presentation = useMemo(
    () => graphPresentationOf(flow, horizontal.width, innerAvailW),
    [flow, horizontal.width, innerAvailW],
  );
  const activeLayout = useMemo(
    () => (presentation.mode === "compact-linear" ? compactLinearLayoutOf(flow, innerAvailW, remPx) : horizontal),
    [presentation.mode, flow, innerAvailW, remPx, horizontal],
  );

  const focusKey = selectedKey ?? hoverKey;
  const causal = useMemo(() => causalSetsOf(flow, focusKey), [flow, focusKey]);

  const syncScrollState = useCallback(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    const cw = scroller.clientWidth;
    const sw = scroller.scrollWidth;
    const sl = scroller.scrollLeft;
    if (!(sw > 0) || !(cw > 0)) return;
    const widthRatio = Math.min(1, cw / sw);
    const maxScroll = Math.max(1, sw - cw);
    const leftRatio = sw <= cw ? 0 : (sl / maxScroll) * Math.max(0, 1 - widthRatio);
    const fadeLeft = sl > GRAPH_EDGE_FADE_THRESHOLD_PX;
    const fadeRight = sl < sw - cw - GRAPH_EDGE_FADE_THRESHOLD_PX;
    setScrollState((prev) =>
      Math.abs(prev.leftRatio - leftRatio) < 0.002 &&
      Math.abs(prev.widthRatio - widthRatio) < 0.002 &&
      prev.fadeLeft === fadeLeft &&
      prev.fadeRight === fadeRight
        ? prev
        : { leftRatio, widthRatio, fadeLeft, fadeRight },
    );
  }, []);

  const focusActiveFrontier = useCallback(() => {
    const scroller = scrollerRef.current;
    if (scroller === null || presentation.mode !== "horizontal") return;
    scroller.scrollLeft = activeFrontierScrollLeftOf(activeLayout, scroller.clientWidth, scroller.scrollWidth);
    syncScrollState();
  }, [activeLayout, presentation.mode, syncScrollState]);

  const scrollToStart = useCallback(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    scroller.scrollLeft = 0;
    syncScrollState();
  }, [syncScrollState]);

  const jumpToRatio = useCallback(
    (ratio: number) => {
      const scroller = scrollerRef.current;
      if (scroller === null) return;
      const target = ratio * scroller.scrollWidth - scroller.clientWidth / 2;
      scroller.scrollLeft = Math.max(0, Math.min(scroller.scrollWidth - scroller.clientWidth, target));
      syncScrollState();
    },
    [syncScrollState],
  );

  useLayoutEffect(() => {
    if (!presentation.showMinimap) {
      centeredOnceRef.current = false;
      return;
    }
    if (!centeredOnceRef.current) {
      centeredOnceRef.current = true;
      focusActiveFrontier();
    } else {
      syncScrollState();
    }
  }, [presentation.showMinimap, focusActiveFrontier, syncScrollState]);

  useEffect(() => {
    if (scrollToSelectedNonce === 0 || selectedKey === null || !presentation.showMinimap) return;
    const scroller = scrollerRef.current;
    const node = activeLayout.byKey.get(selectedKey);
    if (scroller === null || node === undefined) return;
    const target = node.x + node.w / 2 - scroller.clientWidth / 2;
    scroller.scrollLeft = Math.max(0, Math.min(scroller.scrollWidth - scroller.clientWidth, target));
    syncScrollState();
  }, [scrollToSelectedNonce, selectedKey, presentation.showMinimap, activeLayout, syncScrollState]);

  useEffect(() => {
    if (selectedKey !== null) setHoverKey(null);
  }, [selectedKey]);

  const handleHover = useCallback(
    (key: TaskNodeKey | null) => {
      if (selectedKey !== null || onSelectStep === undefined) return;
      setHoverKey(key);
    },
    [selectedKey, onSelectStep],
  );

  const singleLine = presentation.mode === "compact-linear";
  const interactive = onSelectStep !== undefined;

  return (
    <div
      ref={setBox}
      data-graph-canvas
      data-graph-layout={presentation.mode}
      data-minimap-hidden={presentation.showMinimap ? "false" : "true"}
      className="work-graph-paper"
    >
      {presentation.showMinimap && (
        <MinimapBar
          layout={activeLayout}
          causal={causal}
          selectedKey={selectedKey}
          availableWidth={paperWidth}
          remPx={remPx}
          lens={{ left: scrollState.leftRatio, width: scrollState.widthRatio }}
          onJumpRatio={jumpToRatio}
          onFocusActive={focusActiveFrontier}
          onScrollStart={scrollToStart}
        />
      )}
      <div className="work-hflow-wrap">
        {presentation.showMinimap && (
          <>
            <div aria-hidden="true" className={cn("work-hflow-fade work-hflow-fade-left", !scrollState.fadeLeft && "opacity-0")} />
            <div aria-hidden="true" className={cn("work-hflow-fade work-hflow-fade-right", !scrollState.fadeRight && "opacity-0")} />
          </>
        )}
        <div
          ref={scrollerRef}
          data-graph-scroller
          className={cn("work-hflow-scroller", !presentation.showMinimap && "work-hflow-no-scroll")}
          onScroll={presentation.showMinimap ? syncScrollState : undefined}
          onPointerDown={(event) => {
            if (!presentation.showMinimap) return;
            if ((event.target as Element).closest("button") !== null) return;
            const scroller = scrollerRef.current;
            if (scroller === null) return;
            dragStateRef.current = { active: true, startX: event.clientX, startScroll: scroller.scrollLeft };
            scroller.setPointerCapture?.(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!dragStateRef.current.active) return;
            const scroller = scrollerRef.current;
            if (scroller === null) return;
            scroller.scrollLeft = dragStateRef.current.startScroll - (event.clientX - dragStateRef.current.startX);
          }}
          onPointerUp={() => {
            dragStateRef.current.active = false;
          }}
          onPointerCancel={() => {
            dragStateRef.current.active = false;
          }}
        >
          <div className="work-dag-canvas" style={{ width: activeLayout.width, height: activeLayout.height }}>
            <svg
              aria-hidden="true"
              width={activeLayout.width}
              height={activeLayout.height}
              viewBox={`0 0 ${activeLayout.width} ${activeLayout.height}`}
              className="work-dag-svg"
            >
              {activeLayout.edges.map((edge) => {
                const highlighted = isEdgeHighlighted(edge.fromKey, edge.toKey, causal);
                const dimmed = causal.active !== null && !highlighted;
                const strokeW = causal.active !== null && highlighted ? Math.max(2, edge.visual.width + 0.45) : edge.visual.width;
                return (
                  <g
                    key={`${edge.fromKey}->${edge.toKey}`}
                    data-edge-from={edge.fromKey}
                    data-edge-to={edge.toKey}
                    data-edge-tone={edge.visual.tone}
                    data-dimmed={dimmed ? "true" : undefined}
                    className={cn("work-dag-edge", dimmed && "work-dag-dimmed")}
                  >
                    <path
                      d={edge.d}
                      fill="none"
                      stroke={edge.visual.color}
                      strokeWidth={strokeW}
                      strokeDasharray={edge.visual.dash || undefined}
                      strokeLinecap="round"
                    />
                    <path
                      d={edge.arrowD}
                      fill="none"
                      stroke={edge.visual.color}
                      strokeWidth={strokeW}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </g>
                );
              })}
            </svg>
            {activeLayout.nodes.map((node) => (
              <DagCard
                key={node.key}
                node={node}
                singleLine={singleLine}
                selected={selectedKey === node.key}
                causal={causal}
                interactive={interactive}
                onSelect={onSelectStep}
                onHover={handleHover}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
});
