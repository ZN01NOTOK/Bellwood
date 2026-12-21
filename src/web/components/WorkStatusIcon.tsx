import type * as React from "react";
import type { WorkerId } from "../../shared/index.ts";
import { WORK_STATUS_ICON_COLORS as C } from "../../shared/ui-tokens.ts";
import { useResolvedTheme } from "../ui-theme.ts";
import { useMobileShell } from "../shell-layout.ts";
import { cn } from "../lib/utils.ts";
import { Circle, CircleCheck, Clock, Clock3, Loader2, LoaderCircle, MessageCircleMore, type Icon } from "../ui/icons.ts";
import type { WorkStatus } from "../work-status.ts";

export type WorkStatusSource = "header" | "card" | "user-action" | "row" | "completed-row" | "popover" | "role-row";

export function desktopWorkMark(status: WorkStatus | null, textOnly = false) {
  if (textOnly) return null;
  switch (status) {
    case "running": return "ring";
    case "waiting": return "user";
    case "waiting_pm":
    case "flagged": return "pm";
    case "pending": return "queue";
    case "done": return "check";
    default: return null;
  }
}

export function workStatusData(status: WorkStatus, workerId?: WorkerId | null, source?: WorkStatusSource) {
  return {
    "data-status": status,
    "data-work-status": status,
    "data-worker-id": workerId != null ? String(workerId) : undefined,
    "data-worker-status-source": workerId != null ? source : undefined,
  };
}

const PHONE_GRAPH_MARKS: Partial<Record<WorkStatus, Icon>> = {
  done: CircleCheck, waiting: Clock, waiting_pm: MessageCircleMore, running: Loader2, pending: Circle,
};

const RING = { cx: 8, cy: 8, r: 6.2, strokeWidth: 1.35 } as const;
const MARK = { strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", fill: "none" } as const;

function Ring({ fill, stroke }: { fill: string; stroke: string }): React.ReactElement {
  return <circle {...RING} fill={fill} stroke={stroke} />;
}

function DoneMark({ dark }: { dark: boolean }) {
  if (dark) return <g color="var(--graph-done-ink)" fill="var(--graph-done-bg)" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="8" cy="8" r="6.25" />
    <path d="m4.9 8.1 2.05 2.1 4.25-4.4" fill="none" strokeWidth="1.55" />
  </g>;
  return <>
    <Ring fill={C.done.fill} stroke={C.done.stroke} />
    <path d="M5.3 8.2 7.2 10 10.7 6.2" stroke={C.done.mark} {...MARK} />
  </>;
}

export function WorkGroupIcon() {
  return <svg aria-hidden="true" viewBox="0 0 16 16" className="work-group-icon size-4 shrink-0 text-muted-foreground"
    stroke="currentColor" fill="none" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="m8 1.5 6.5 3.4L8 8.3 1.5 4.9Zm-6.5 6L8 11l6.5-3.5m-13 3L8 14l6.5-3.5" />
  </svg>;
}

function PhoneStatusMark({ status, waitingInk }: { status: Exclude<WorkStatus, "done">; waitingInk: string }): React.ReactElement | null {
  switch (status) {
    case "running":
      return <circle cx="8" cy="8" r="2.4" fill={C.running.mark} />;
    case "waiting":
      return <path d="M8 5 V8 L10.1 9.2" stroke={waitingInk} {...MARK} />;
    case "flagged":
      return (
        <>
          <path d="M6.2 4.9 V11.1" stroke={C.flagged.mark} {...MARK} />
          <path d="M6.2 5.1 L10.4 6.6 L6.2 8.1 Z" fill={C.flagged.mark} stroke={C.flagged.mark} strokeWidth="0.9" strokeLinejoin="round" />
        </>
      );
    case "waiting_pm":
      return (
        <>
          <circle cx="6.1" cy="8" r="1.1" fill={C.waiting_pm.mark} />
          <circle cx="9.9" cy="8" r="1.1" fill={C.waiting_pm.mark} />
        </>
      );
    case "failed":
      return (
        <>
          <path d="M8 4.9 V8.5" stroke={C.failed.mark} {...MARK} />
          <circle cx="8" cy="10.9" r="0.95" fill={C.failed.mark} />
        </>
      );
    case "skipped":
      return <path d="M7 5.4 9.6 8 7 10.6" stroke={C.skipped.mark} {...MARK} />;
    case "cancelled":
      return <path d="M5.7 10.3 10.3 5.7" stroke={C.cancelled.mark} {...MARK} />;
    case "pending":
      return null;
  }
}

function PhoneDarkMark({ status }: { status: Exclude<WorkStatus, "done"> }) {
  const tone = status === "waiting_pm" ? "pm" : status;
  const mark = (() => {
    switch (status) {
      case "running":
        return <><path d="M8 1.7A6.3 6.3 0 1 1 2.55 4.84" fill="none" strokeWidth="1.5" /><circle cx="8" cy="8" r="2.4" fill="currentColor" stroke="none" /></>;
      case "waiting_pm":
        return <><path d="M6.2 12.6 3 14v-3a3 3 0 0 1-1.3-2.5V5.8A3.3 3.3 0 0 1 5 2.5h6a3.3 3.3 0 0 1 3.3 3.3v3.5a3.3 3.3 0 0 1-3.3 3.3Z" /><path strokeWidth="2.2" d="M6.3 7.5h.01m3.39 0h.01" /></>;
      case "waiting":
        return <><circle cx="8" cy="8" r="6.25" /><path fill="none" d="M8 4.65v3.6l2.4 1.4" /></>;
      case "flagged":
        return <path d="M3.7 14V2.4c3.4-2.4 5.2 2.4 9 .2v6.3c-3.8 2.2-5.8-2.6-9-.2" strokeWidth="1.45" />;
      case "failed":
        return <><path d="M6.9 2.7Q8 .85 9.1 2.7l5.1 9.1q.9 1.7-1.1 1.7H2.9q-2 0-1.1-1.7Z" /><path d="M8 6v2.65m0 2.3h.01" strokeWidth="1.55" /></>;
      case "skipped":
        return <path d="m3.6 3.6 6 4.4-6 4.4zm8.4 0v8.8" strokeWidth="1.5" />;
      case "pending":
        return <circle cx="8" cy="8" r="6" strokeDasharray="2.32 2.39" />;
      case "cancelled":
        return <><circle cx="8" cy="8" r="6" /><path d="M3.8 12.2 12.2 3.8" /></>;
    }
  })();
  return (
    <g color={`var(--graph-${tone}-ink)`} fill={`var(--graph-${tone}-bg)`} stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
      {mark}
    </g>
  );
}

export function WorkStatusIcon({
  status,
  tone = "mineral",
  textOnly = false,
  workerId,
  statusSource,
  className,
}: {
  status: WorkStatus;
  tone?: "mineral" | "accent" | "graph" | "overview-worker";
  textOnly?: boolean;
  workerId?: WorkerId | null | undefined;
  statusSource?: WorkStatusSource | undefined;
  className?: string;
}): React.ReactElement {
  const dark = useResolvedTheme() === "dark";
  const mobile = useMobileShell();
  const props = {
    "aria-hidden": true,
    ...workStatusData(status, workerId, statusSource),
    className: cn("work-status-icon", className),
  } as const;
  if (!mobile) {
    const mark = desktopWorkMark(status, textOnly);
    if (!mark) return <span {...props} />;
    if (tone === "overview-worker") {
      if (status === "running") return <LoaderCircle {...props} strokeWidth={1.7} color="var(--work-worker-running)"
        className={cn(props.className, "motion-safe:animate-spin")} />;
      if (status === "waiting" || status === "waiting_pm") return <Clock3 {...props} strokeWidth={1.7} color="var(--work-worker-waiting)" />;
    }
    if (mark === "ring") return <Loader2 {...props} className={cn(props.className, "text-foreground")} />;
    if (mark === "check") return <svg viewBox="0 0 16 16" {...props}><DoneMark dark={dark} /></svg>;
    const stroke = mark === "pm" ? "var(--graph-pm-ink)" : mark === "user" ? "var(--attention)" : "var(--muted-foreground)";
    const fill = mark === "pm" ? "var(--graph-pm-bg)" : mark === "user" ? "var(--graph-running-bg)" : "none";
    return <svg viewBox="0 0 16 16" {...props}>
      <Ring fill={fill} stroke={stroke} />
      <path d="M8 4.65v3.6l2.4 1.4" stroke={stroke} {...MARK} />
    </svg>;
  }
  const GraphMark = tone === "graph" ? PHONE_GRAPH_MARKS[status] : undefined;
  if (GraphMark) return <GraphMark {...props} data-graph-mark strokeWidth={1.75} />;
  if (status === "done") return <svg viewBox="0 0 16 16" fill="none" {...props}><DoneMark dark={dark} /></svg>;
  const accent = tone === "accent" && status === "waiting";
  const ring = accent ? { fill: "var(--send)", stroke: "var(--send-ink)" } : C[status];
  return (
    <svg viewBox="0 0 16 16" fill="none" {...props}>
      {dark ? <PhoneDarkMark status={status} /> : (
        <>
          <Ring fill={ring.fill} stroke={ring.stroke} />
          <PhoneStatusMark status={status} waitingInk={accent ? "var(--send-ink)" : C.waiting.mark} />
        </>
      )}
    </svg>
  );
}
