import { useId, useLayoutEffect, useRef, useState } from "react";
import type * as React from "react";
import { createPortal } from "react-dom";
import type { TaskGraph, TaskNode, WorkerId } from "../../shared/index.ts";
import type { FlowStep, PlacedDagNode } from "../graph-flow.ts";
import {
  STICKY_POPOVER_GAP_PX,
  STICKY_POPOVER_MIN_WIDTH_PX,
  STICKY_POPOVER_PAD_PX,
  STICKY_POPOVER_TOP_GUARD_PX,
  STICKY_POPOVER_WIDTH_PX,
} from "../limits.ts";
import {
  slotQueueTextOf,
  stepStatusDetailLabelOf,
  WORK_STATUS_LABEL,
  WORK_STATUS_META,
  type WorkStatus,
} from "../work-status.ts";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export function stickyNotePaths(
  w: number,
  h: number,
  r: number,
  f: number,
  fr: number,
  inset: number,
): { bodyD: string; flapD: string } {
  const x0 = inset;
  const y0 = inset;
  const x1 = w - inset;
  const y1 = h - inset;
  const bodyD = `M${x0 + r} ${y0} L${x1 - r} ${y0} Q${x1} ${y0} ${x1} ${y0 + r} L${x1} ${y1 - f} L${x1 - f} ${y1} L${x0 + r} ${y1} Q${x0} ${y1} ${x0} ${y1 - r} L${x0} ${y0 + r} Q${x0} ${y0} ${x0 + r} ${y0} Z`;
  const flapD = `M${x1 - f} ${y1} L${x1 - f} ${y1 - f + fr} Q${x1 - f} ${y1 - f} ${x1 - f + fr} ${y1 - f} L${x1} ${y1 - f} Z`;
  return { bodyD, flapD };
}

function InlineStepGlyph({ status, cx, cy, size }: { status: WorkStatus; cx: number; cy: number; size: number }): React.ReactElement | null {
  if (status === "pending") return null;
  const scale = size / 12;
  const tx = cx - size / 2;
  const ty = cy - size / 2;
  return (
    <g transform={`translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${scale.toFixed(3)})`} className="sticky-note-glyph">
      {status === "done" && (
        <path d="M2.4 6.4 L5.0 8.9 L9.7 3.4" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
      )}
      {status === "skipped" && (
        <path d="M3.1 3.3 L6.8 6 L3.1 8.7 M8.6 3.3 V8.7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      )}
      {status === "running" && (
        <>
          <circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.35" />
          <path d="M6 6 V1.8 A4.2 4.2 0 0 1 10.2 6 A4.2 4.2 0 0 1 6 10.2 Z" fill="currentColor" />
        </>
      )}
      {status === "waiting" && (
        <>
          <circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.4" />
          <path d="M6 3.5 V6 L8.1 7.2" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {status === "flagged" && (
        <>
          <path d="M3.4 10.2 V2.3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M3.4 2.5 L9.5 4.8 L3.4 7.1 Z" fill="currentColor" fillOpacity="0.24" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        </>
      )}
      {status === "waiting_pm" && (
        <path d="M4.4 3.2 V8.8 M7.6 3.2 V8.8" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
      )}
      {status === "failed" && (
        <>
          <path d="M6 2.5 V6.6" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
          <circle cx="6" cy="9.2" r="1.0" fill="currentColor" />
        </>
      )}
      {status === "cancelled" && (
        <path d="M3.7 8.3 L8.3 3.7" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      )}
    </g>
  );
}

function StickyNoteSurfaceSvg({
  w,
  h,
  bodyD,
  flapD,
  status,
  strokeW,
  dash,
  className,
  glyph,
}: {
  w: number;
  h: number;
  bodyD: string;
  flapD: string;
  status: WorkStatus;
  strokeW: number;
  dash: string | undefined;
  className: string;
  glyph?: { cx: number; cy: number; size: number } | undefined;
}): React.ReactElement {
  const clipId = useId();
  const gradId = useId();
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className={className} aria-hidden="true">
      <defs>
        <clipPath id={clipId}>
          <path d={bodyD} />
        </clipPath>
        {status === "running" && (
          <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="35%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0" />
            <stop offset="30%" stopColor="#ffffff" stopOpacity="0" />
            <stop offset="44%" stopColor="#ffffff" stopOpacity="0.16" />
            <stop offset="50%" stopColor="#ffffff" stopOpacity="0.48" />
            <stop offset="56%" stopColor="#ffffff" stopOpacity="0.16" />
            <stop offset="70%" stopColor="#ffffff" stopOpacity="0" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0" />
          </linearGradient>
        )}
      </defs>
      <path d={bodyD} className="sticky-note-body" />
      {status === "running" && (
        <g clipPath={`url(#${clipId})`}>
          <rect x={-w * 0.5} y={0} width={w * 2} height={h} fill={`url(#${gradId})`} className="sticky-note-shimmer-rect" />
        </g>
      )}
      <path d={flapD} className="sticky-note-flap" />
      <path
        d={bodyD}
        fill="none"
        className="sticky-note-stroke"
        strokeWidth={strokeW}
        strokeDasharray={dash}
        strokeLinejoin="round"
      />
      {glyph !== undefined && <InlineStepGlyph status={status} cx={glyph.cx} cy={glyph.cy} size={glyph.size} />}
    </svg>
  );
}

export function CompactStickyNote({
  node,
  hovered,
  dimmed,
  interactive,
  decorative = false,
  onEnter,
  onLeave,
  onFocusVisible,
  onBlur,
  onClick,
}: {
  node: PlacedDagNode;
  hovered: boolean;
  dimmed: boolean;
  interactive: boolean;
  decorative?: boolean;
  onEnter: (ev: React.PointerEvent<HTMLElement>) => void;
  onLeave: () => void;
  onFocusVisible: (el: HTMLElement) => void;
  onBlur: () => void;
  onClick?: (() => void) | undefined;
}): React.ReactElement {
  const { w, h, status } = node;
  const r = h >= 24 ? 5 : h >= 20 ? 4.2 : 3.6;
  const f = Math.min(h >= 24 ? 6.5 : h >= 20 ? 5.8 : 5.2, Math.max(4, w * 0.28));
  const strokeW = status === "waiting" ? 1.5 : status === "flagged" ? 1.35 : 1;
  const inset = strokeW / 2 + 0.25;
  const { bodyD, flapD } = stickyNotePaths(w, h, r, f, 1.25, inset);
  const canFitGlyph = w >= 16 && h >= 15;
  const glyphSize = Math.min(11, Math.max(8, Math.min(h * 0.54, (w - f) * 0.7)));
  const glyph = canFitGlyph ? { cx: (w - f * 0.36) / 2, cy: h / 2, size: glyphSize } : undefined;
  const label = `${node.title}, ${WORK_STATUS_LABEL[status]}`;
  const svg = (
    <StickyNoteSurfaceSvg
      w={w}
      h={h}
      bodyD={bodyD}
      flapD={flapD}
      status={status}
      strokeW={strokeW}
      dash={status === "cancelled" || status === "skipped" ? "3 2.5" : undefined}
      className="sticky-note-svg"
      glyph={glyph}
    />
  );

  if (decorative) {
    return (
      <span
        data-step-key={node.key}
        data-status={status}
        data-dimmed={dimmed ? "true" : undefined}
        aria-hidden="true"
        className="sticky-note-btn sticky-note-readonly pointer-events-none"
        style={{ left: node.x, top: node.y, width: w, height: h }}
      >
        {svg}
      </span>
    );
  }

  const commonProps = {
    "data-step-key": node.key,
    "data-status": status,
    "data-hovered": hovered ? "true" : undefined,
    "data-dimmed": dimmed ? "true" : undefined,
    "aria-label": label,
    style: { left: node.x, top: node.y, width: w, height: h },
    onPointerEnter: onEnter,
    onPointerLeave: onLeave,
    onFocus: (ev: React.FocusEvent<HTMLElement>) => {
      if (ev.currentTarget.matches(":focus-visible")) onFocusVisible(ev.currentTarget);
    },
    onBlur,
  };

  if (interactive && onClick !== undefined) {
    return (
      <button type="button" {...commonProps} className="sticky-note-btn" onClick={onClick}>
        {svg}
      </button>
    );
  }

  return (
    <div {...commonProps} tabIndex={0} className="sticky-note-btn sticky-note-readonly">
      {svg}
    </div>
  );
}

export function WideStickyCard({
  node,
  workerId,
  selected,
  dimmed,
  onEnter,
  onLeave,
  onFocusVisible,
  onBlur,
  onClick,
  onOpenWorkerClick,
}: {
  node: PlacedDagNode;
  workerId: WorkerId | null;
  selected: boolean;
  dimmed: boolean;
  onEnter: (ev: React.PointerEvent<HTMLDivElement>) => void;
  onLeave: () => void;
  onFocusVisible: (el: HTMLElement) => void;
  onBlur: () => void;
  onClick: () => void;
  onOpenWorkerClick?: (() => void) | undefined;
}): React.ReactElement {
  const { w, h, status } = node;
  const f = 10;
  const strokeW = selected ? 1.65 : status === "waiting" ? 1.5 : status === "flagged" ? 1.35 : 1;
  const inset = strokeW / 2 + 0.25;
  const { bodyD, flapD } = stickyNotePaths(w, h, 7, f, 2.2, inset);

  return (
    <div
      role="button"
      tabIndex={0}
      data-step-key={node.key}
      data-status={status}
      data-selected={selected ? "true" : undefined}
      data-dimmed={dimmed ? "true" : undefined}
      aria-label={`${node.title}, ${WORK_STATUS_LABEL[status]}`}
      aria-pressed={selected}
      className="sticky-wide-card"
      style={{ left: node.x, top: node.y, width: w, height: h }}
      onPointerEnter={onEnter}
      onPointerLeave={onLeave}
      onFocus={(ev) => {
        if (ev.target === ev.currentTarget && ev.currentTarget.matches(":focus-visible")) {
          onFocusVisible(ev.currentTarget);
        }
      }}
      onBlur={onBlur}
      onClick={onClick}
      onKeyDown={(ev) => {
        if (ev.target !== ev.currentTarget) return;
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          onClick();
        }
      }}
    >
      <StickyNoteSurfaceSvg
        w={w}
        h={h}
        bodyD={bodyD}
        flapD={flapD}
        status={status}
        strokeW={strokeW}
        dash={status === "cancelled" || status === "skipped" ? "3.5 2.5" : undefined}
        className="sticky-wide-bg"
      />
      <div className="sticky-wide-content">
        <WorkStatusIcon status={status} className="sticky-wide-icon" />
        <div className="sticky-wide-text">
          <span className="sticky-wide-title">{node.title}</span>
          {workerId !== null && (
            onOpenWorkerClick !== undefined ? (
              <button
                type="button"
                className="sticky-wide-worker-tag"
                aria-label={`Open Worker #${workerId}`}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onOpenWorkerClick();
                }}
              >
                #{workerId}
              </button>
            ) : (
              <span className="sticky-wide-worker-tag sticky-wide-worker-static">#{workerId}</span>
            )
          )}
        </div>
      </div>
    </div>
  );
}

export function StickyHoverPopover({
  step,
  node,
  graphStatus,
  deliveryWatch,
  workerId,
  hasChatCard,
  anchorRect,
  panelElement,
  canvasElement,
  accentStyle,
}: {
  step: FlowStep;
  node: TaskNode | null;
  graphStatus: TaskGraph["status"];
  deliveryWatch?: { watchId: number; body: string } | undefined;
  workerId: WorkerId | null;
  hasChatCard: boolean;
  anchorRect: DOMRect;
  panelElement: HTMLElement | null;
  canvasElement: HTMLElement | null;
  accentStyle: React.CSSProperties;
}): React.ReactElement | null {
  const cardRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);
  const status = step.status;
  const detailLabel = node !== null ? stepStatusDetailLabelOf(node, graphStatus) : WORK_STATUS_META[status].detailLabel;
  const queueText = node !== null && graphStatus === "active" && node.status === "pending" ? slotQueueTextOf(node) : null;
  const watchText =
    graphStatus === "active" && status === "waiting_pm" && deliveryWatch !== undefined
      ? `Waiting for #${deliveryWatch.watchId}: ${deliveryWatch.body}`
      : null;
  const summary = node?.artifact?.summary?.trim() || queueText || "";

  useLayoutEffect(() => {
    const cardEl = cardRef.current;
    const panel = panelElement ?? document.querySelector<HTMLElement>("aside.work-panel");
    const bounds = panel
      ? panel.getBoundingClientRect()
      : { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight, width: window.innerWidth };
    const cardW = Math.round(
      Math.min(
        STICKY_POPOVER_WIDTH_PX,
        Math.max(STICKY_POPOVER_MIN_WIDTH_PX, bounds.width - STICKY_POPOVER_PAD_PX * 2),
      ),
    );
    if (cardEl !== null) cardEl.style.width = `${cardW}px`;
    const cardH = cardEl?.offsetHeight || 92;
    const minLeft = Math.max(STICKY_POPOVER_GAP_PX, bounds.left + STICKY_POPOVER_PAD_PX);
    const maxLeft = Math.max(minLeft, Math.min(window.innerWidth - cardW - STICKY_POPOVER_GAP_PX, bounds.right - cardW - STICKY_POPOVER_PAD_PX));
    const left = Math.max(minLeft, Math.min(maxLeft, anchorRect.left + anchorRect.width / 2 - cardW / 2));
    // Clamp above-note popovers to the graph canvas top so they never cover the graph title or action bar.
    const canvasTop = canvasElement?.getBoundingClientRect().top ?? 0;
    const minTop = Math.max(STICKY_POPOVER_GAP_PX, bounds.top + STICKY_POPOVER_TOP_GUARD_PX, canvasTop);
    let top = anchorRect.top - cardH - STICKY_POPOVER_GAP_PX;
    if (top < minTop) {
      top = Math.min(window.innerHeight - cardH - STICKY_POPOVER_GAP_PX, anchorRect.bottom + STICKY_POPOVER_GAP_PX);
    }
    setPos({ left: Math.round(left), top: Math.round(Math.max(STICKY_POPOVER_GAP_PX, top)), width: cardW });
  }, [anchorRect, panelElement, canvasElement, step.key, detailLabel, watchText, summary]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={cardRef}
      role="tooltip"
      data-sticky-hover-card={step.key}
      className="sticky-hover-card"
      style={{
        ...accentStyle,
        width: pos?.width ?? STICKY_POPOVER_WIDTH_PX,
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
      }}
    >
      <div className="sticky-hc-top">
        <WorkStatusIcon status={status} />
        <span className="sticky-hc-title">{step.title}</span>
      </div>
      <div className="sticky-hc-meta">
        <span className="work-status-pill" data-status={status}>
          {detailLabel}
        </span>
        {workerId !== null && <span className="sticky-hc-worker">Worker #{workerId}</span>}
        {hasChatCard && <span className="sticky-hc-worker">In chat</span>}
      </div>
      {watchText !== null && <p className="sticky-hc-summary">{watchText}</p>}
      {summary.length > 0 && <p className="sticky-hc-summary">{summary}</p>}
    </div>,
    document.body,
  );
}
