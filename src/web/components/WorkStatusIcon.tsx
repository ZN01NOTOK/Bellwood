import type * as React from "react";
import type { WorkerId } from "../../shared/index.ts";
import { WORK_STATUS_ICON_COLORS as C } from "../../shared/ui-tokens.ts";
import { cn } from "../lib/utils.ts";
import type { WorkStatus } from "../work-status.ts";

export type WorkStatusSource = "header" | "card" | "user-action" | "row" | "completed-row" | "popover" | "role-row";

const RING = { cx: 8, cy: 8, r: 6.2, strokeWidth: 1.35 } as const;
const MARK = { strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", fill: "none" } as const;

function Ring({ fill, stroke }: { fill: string; stroke: string }): React.ReactElement {
  return <circle {...RING} fill={fill} stroke={stroke} />;
}

function StatusMark({ status, waitingInk }: { status: WorkStatus; waitingInk: string }): React.ReactElement | null {
  switch (status) {
    case "done":
      return <path d="M5.3 8.2 7.2 10 10.7 6.2" stroke={C.done.mark} {...MARK} />;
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

export function WorkStatusIcon({
  status,
  tone = "mineral",
  workerId,
  statusSource,
  className,
}: {
  status: WorkStatus;
  tone?: "mineral" | "accent";
  workerId?: WorkerId | null | undefined;
  statusSource?: WorkStatusSource | undefined;
  className?: string;
}): React.ReactElement {
  const accent = tone === "accent" && status === "waiting";
  const ring = accent ? { fill: "var(--send)", stroke: "var(--send-ink)" } : C[status];
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      data-status={status}
      data-work-status={status}
      data-worker-id={workerId != null ? String(workerId) : undefined}
      data-worker-status-source={workerId != null ? statusSource : undefined}
      className={cn("work-status-icon", className)}
    >
      <Ring fill={ring.fill} stroke={ring.stroke} />
      <StatusMark status={status} waitingInk={accent ? "var(--send-ink)" : C.waiting.mark} />
    </svg>
  );
}
