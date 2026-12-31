import type * as React from "react";
import { cn } from "../lib/utils.ts";
import type { WorkStatus } from "../work-status.ts";

// The only definition of work-status glyphs and the busy spinner; every surface renders through these.
// Geometry is one 16px grid, one radius and one stroke, so all rings and marks read at the same size.
const CENTER = 8;
const RADIUS = 6.5;
const STROKE_WIDTH = 1.25;
const TRACK = "var(--border-strong)";
const GREEN = "var(--graph-done-ink)";
const BLUE = "var(--attention)";
const PURPLE = "var(--graph-pm-ink)";
const RED = "var(--graph-failed-ink)";
const GREY = "var(--muted-foreground)";

type GlyphShape = "clock" | "arc" | "check" | "dashed" | "skip" | "slash";

export interface WorkStatusGlyphSpec {
  readonly ink: string;
  /** Null for a status shown by its word alone. */
  readonly shape: GlyphShape | null;
  /** Whether the status word sits beside the glyph on phone; set where the shared glyph alone cannot tell statuses apart. */
  readonly phoneLabel: boolean;
}

export const WORK_STATUS_GLYPHS: Readonly<Record<WorkStatus, WorkStatusGlyphSpec>> = {
  done: { ink: GREEN, shape: "check", phoneLabel: false },
  running: { ink: GREEN, shape: "arc", phoneLabel: false },
  waiting: { ink: BLUE, shape: "clock", phoneLabel: true },
  waiting_pm: { ink: PURPLE, shape: "clock", phoneLabel: true },
  flagged: { ink: PURPLE, shape: null, phoneLabel: true },
  pending: { ink: GREY, shape: "dashed", phoneLabel: false },
  skipped: { ink: GREY, shape: "skip", phoneLabel: false },
  failed: { ink: RED, shape: "slash", phoneLabel: true },
  cancelled: { ink: RED, shape: "slash", phoneLabel: true },
};

export type StatusWordPolicy = (status: WorkStatus | null) => boolean;

const showStatusWord: StatusWordPolicy = (status) => status !== null && WORK_STATUS_GLYPHS[status].phoneLabel;

export function useStatusWordShown(): StatusWordPolicy {
  return showStatusWord;
}

function ShapeMarks({ shape }: { shape: GlyphShape }): React.ReactElement {
  const ring = <circle cx={CENTER} cy={CENTER} r={RADIUS} />;
  switch (shape) {
    case "clock":
      return <>{ring}<path d="M8 4.7v3.5l2.3 1.4" /></>;
    case "arc":
      return <><circle cx={CENTER} cy={CENTER} r={RADIUS} stroke={TRACK} /><path d="M8 1.5A6.5 6.5 0 0 1 14.5 8" /></>;
    case "check":
      return <>{ring}<path d="M5.3 8.2 7.2 10l3.5-3.8" /></>;
    case "dashed":
      return <circle cx={CENTER} cy={CENTER} r={RADIUS} strokeDasharray="2.3 2.4" />;
    case "skip":
      return <>{ring}<path d="M6.9 5.6 9.6 8 6.9 10.4" /></>;
    case "slash":
      return <>{ring}<path d="M5.7 10.3 10.3 5.7" /></>;
  }
}

export function WorkStatusGlyph({ status, className, ...props }: React.SVGProps<SVGSVGElement> & { status: WorkStatus }) {
  const { shape, ink } = WORK_STATUS_GLYPHS[status];
  if (shape === null) return null;
  const labeled = props["aria-label"] !== undefined;
  return (
    <svg
      aria-hidden={labeled ? undefined : "true"}
      role={labeled ? "img" : undefined}
      viewBox="0 0 16 16"
      fill="none"
      stroke={ink}
      strokeWidth={STROKE_WIDTH}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn(shape === "arc" && "loading-ring", className)}
      {...props}
    >
      <ShapeMarks shape={shape} />
    </svg>
  );
}

export function BusyIcon({ className, ...props }: React.SVGProps<SVGSVGElement>) {
  return <WorkStatusGlyph status="running" {...props} className={cn("size-4 shrink-0", className)} />;
}

/** The states of the target look. Three dots show work and waiting, and only work moves. */
export type TargetState = "working" | "needsYou" | "waiting" | "error" | "notDone" | "ended" | "done" | "cancelled" | "skipped";

const TARGET_STATE_LABELS: Readonly<Record<TargetState, string>> = {
  working: "Working",
  needsYou: "Needs you",
  waiting: "Waiting",
  error: "Error",
  notDone: "Not done",
  ended: "Ended, result unavailable",
  done: "Done",
  cancelled: "Cancelled",
  skipped: "Skipped",
};
const TARGET_DOT = 1.9;
const TARGET_CROSS = "m5.75 5.75 4.5 4.5M10.25 5.75l-4.5 4.5";
/** Done and cancelled share one disc, and only the symbol cut out of it differs. */
const TARGET_DISC_SYMBOLS: Partial<Record<TargetState, string>> = { done: "m5 8.3 2.1 2.1L11.1 6", cancelled: TARGET_CROSS, skipped: TARGET_CROSS };

/** target.css places and moves the working dots. */
export function StateMark({ state, label = TARGET_STATE_LABELS[state], className }: { state: TargetState; label?: string; className?: string }) {
  const symbol = TARGET_DISC_SYMBOLS[state];
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" role="img" aria-label={label} data-mark={state} className={cn("t-mark", className)}>
      {state === "working" && [0, 1, 2].map((dot) => <circle key={dot} className="t-mark-dot" cx={4.3} cy={4.3} r={TARGET_DOT} />)}
      {(state === "needsYou" || state === "waiting") && [2.3, 8, 13.7].map((x) => <circle key={x} cx={x} cy={8} r={TARGET_DOT} />)}
      {state === "error" && <><rect x={6.1} y={1.2} width={3.8} height={8.3} rx={TARGET_DOT} /><circle cx={8} cy={13} r={TARGET_DOT} /></>}
      {(state === "notDone" || state === "ended") && <circle cx={8} cy={8} r={6.25} fill="none" stroke="currentColor" strokeWidth={1.5} />}
      {symbol && <><circle cx={8} cy={8} r={7} /><path className="t-mark-symbol" d={symbol} fill="none" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" /></>}
    </svg>
  );
}
