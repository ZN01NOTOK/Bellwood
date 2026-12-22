import { useMemo } from "react";
import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { useMobileShell } from "../shell-layout.ts";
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
  /** Whether the status word sits beside the glyph on desktop. */
  readonly label: boolean;
  /** Whether the status word sits beside the glyph on phone; set where the shared glyph alone cannot tell statuses apart. */
  readonly phoneLabel: boolean;
  readonly spin?: boolean;
}

export const WORK_STATUS_GLYPHS: Readonly<Record<WorkStatus, WorkStatusGlyphSpec>> = {
  done: { ink: GREEN, shape: "check", label: false, phoneLabel: false },
  running: { ink: GREEN, shape: "arc", label: false, phoneLabel: false, spin: true },
  waiting: { ink: BLUE, shape: "clock", label: false, phoneLabel: true },
  waiting_pm: { ink: PURPLE, shape: "clock", label: false, phoneLabel: true },
  flagged: { ink: PURPLE, shape: null, label: true, phoneLabel: true },
  pending: { ink: GREY, shape: "dashed", label: true, phoneLabel: false },
  skipped: { ink: GREY, shape: "skip", label: true, phoneLabel: false },
  failed: { ink: RED, shape: "slash", label: true, phoneLabel: true },
  cancelled: { ink: RED, shape: "slash", label: true, phoneLabel: true },
};

export type StatusWordPolicy = (status: WorkStatus | null, textOnly?: boolean) => boolean;

/** The one place that decides whether a status word is visible; callers never read the shell themselves. */
export function useStatusWordShown(): StatusWordPolicy {
  const mobile = useMobileShell();
  return useMemo<StatusWordPolicy>(() => (status, textOnly = false) => {
    if (status === null) return false;
    const spec = WORK_STATUS_GLYPHS[status];
    return mobile ? spec.phoneLabel : textOnly || spec.label;
  }, [mobile]);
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

function GlyphSvg({ shape, ink, className, ...props }: React.SVGProps<SVGSVGElement> & { shape: GlyphShape; ink: string }) {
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
      className={className}
      {...props}
    >
      <ShapeMarks shape={shape} />
    </svg>
  );
}

export function WorkStatusGlyph({ status, className, ...props }: React.SVGProps<SVGSVGElement> & { status: WorkStatus }) {
  const spec = WORK_STATUS_GLYPHS[status];
  if (spec.shape === null) return null;
  return <GlyphSvg shape={spec.shape} ink={spec.ink} {...props} className={cn(spec.spin && "loading-ring motion-safe:animate-spin", className)} />;
}

export function BusyIcon({ className, ...props }: React.SVGProps<SVGSVGElement>) {
  return <WorkStatusGlyph status="running" {...props} className={cn("size-4 shrink-0", className)} />;
}

/** The states of the target look. Three dots show work and waiting, and only work moves. */
export type TargetState = "working" | "needsYou" | "waiting" | "error" | "notDone" | "done";

const TARGET_STATE_LABELS: Readonly<Record<TargetState, string>> = {
  working: "Working",
  needsYou: "Needs you",
  waiting: "Waiting",
  error: "Error",
  notDone: "Not done",
  done: "Done",
};
const TARGET_DOT = 1.9;
const WORKING_DOTS = [["0s", "0px, 0px"], ["-0.8s", "7.4px, 7.4px"], ["-1.6s", "0px, 7.4px"]] as const;

function TargetStateShape({ state }: { state: TargetState }): React.ReactElement {
  switch (state) {
    case "working":
      return <>{WORKING_DOTS.map(([delay, rest]) => (
        <circle key={delay} className="t-mark-dot" cx={4.3} cy={4.3} r={TARGET_DOT} style={{ animationDelay: delay, "--t-dot-rest": rest } as React.CSSProperties} />
      ))}</>;
    case "needsYou":
    case "waiting":
      return <>{[2.3, 8, 13.7].map((x) => <circle key={x} cx={x} cy={8} r={TARGET_DOT} />)}</>;
    case "error":
      return <><rect x={6.1} y={1.2} width={3.8} height={8.3} rx={TARGET_DOT} /><circle cx={8} cy={13} r={TARGET_DOT} /></>;
    case "notDone":
      return <circle cx={8} cy={8} r={6.25} fill="none" stroke="currentColor" strokeWidth={1.5} />;
    case "done":
      return <><circle cx={8} cy={8} r={7} /><path className="t-mark-check" d="m5 8.3 2.1 2.1L11.1 6" fill="none" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" /></>;
  }
}

export function StateMark({ state, label = TARGET_STATE_LABELS[state], className }: { state: TargetState; label?: string; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" role="img" aria-label={label} data-mark={state} className={cn("t-mark", className)}>
      <TargetStateShape state={state} />
    </svg>
  );
}
