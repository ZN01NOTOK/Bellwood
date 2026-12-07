import type * as React from "react";
import type { WorkerId } from "../../shared/index.ts";
import { WORK_STATUS_ICON_COLORS } from "../../shared/ui-tokens.ts";
import { cn } from "../lib/utils.ts";
import type { WorkStatus } from "../work-status.ts";

export type WorkStatusSource = "header" | "card" | "expanded-card" | "user-action" | "row" | "completed-row" | "popover" | "role-row";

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
  const waitingFill = tone === "accent" ? "var(--send)" : WORK_STATUS_ICON_COLORS.waiting.fill;
  const waitingStroke = tone === "accent" ? "var(--send-ink)" : WORK_STATUS_ICON_COLORS.waiting.stroke;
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
      {status === "done" && (
        <>
          <circle cx="8" cy="8" r="6.2" fill={WORK_STATUS_ICON_COLORS.done.fill} stroke={WORK_STATUS_ICON_COLORS.done.stroke} strokeWidth="1.25" />
          <path d="M5.2 8.2 7.1 10.1 10.8 6.1" stroke={WORK_STATUS_ICON_COLORS.done.mark} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {status === "skipped" && (
        <>
          <circle cx="8" cy="8" r="6.2" fill={WORK_STATUS_ICON_COLORS.skipped.fill} stroke={WORK_STATUS_ICON_COLORS.skipped.stroke} strokeWidth="1.25" strokeDasharray="2.5 2" />
          <path d="M5.5 5.4 L8.6 8 L5.5 10.6 M10.3 5.4 V10.6" stroke={WORK_STATUS_ICON_COLORS.skipped.mark} strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {status === "running" && (
        <>
          <circle cx="8" cy="8" r="6.2" stroke={WORK_STATUS_ICON_COLORS.running.stroke} strokeWidth="1.35" />
          <path d="M8 8 V3.6 A4.4 4.4 0 0 1 12.4 8 A4.4 4.4 0 0 1 8 12.4 Z" fill={WORK_STATUS_ICON_COLORS.running.fill} />
        </>
      )}
      {status === "waiting" && (
        <>
          <circle cx="8" cy="8" r="6.2" fill={waitingFill} stroke={waitingStroke} strokeWidth="1.35" />
          <path d="M8 4.6 V8 L10.4 9.4" stroke={waitingStroke} strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {status === "flagged" && (
        <>
          <path d="M4.2 13.2 V2.8" stroke={WORK_STATUS_ICON_COLORS.flagged.pole} strokeWidth="1.55" strokeLinecap="round" />
          <path
            d="M4.2 3.1 L12.4 5.9 L4.2 8.7 Z"
            fill={WORK_STATUS_ICON_COLORS.flagged.fill}
            stroke={WORK_STATUS_ICON_COLORS.flagged.stroke}
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </>
      )}
      {status === "waiting_pm" && (
        <>
          <circle cx="8" cy="8" r="6.2" fill={WORK_STATUS_ICON_COLORS.waiting_pm.fill} stroke={WORK_STATUS_ICON_COLORS.waiting_pm.stroke} strokeWidth="1.3" />
          <path d="M6.4 5.4 V10.6 M9.6 5.4 V10.6" stroke={WORK_STATUS_ICON_COLORS.waiting_pm.mark} strokeWidth="1.5" strokeLinecap="round" />
        </>
      )}
      {status === "failed" && (
        <>
          <circle cx="8" cy="8" r="6.2" fill={WORK_STATUS_ICON_COLORS.failed.fill} stroke={WORK_STATUS_ICON_COLORS.failed.stroke} strokeWidth="1.3" />
          <path d="M8 4.8 V8.5" stroke={WORK_STATUS_ICON_COLORS.failed.mark} strokeWidth="1.55" strokeLinecap="round" />
          <circle cx="8" cy="10.9" r="0.95" fill={WORK_STATUS_ICON_COLORS.failed.mark} />
        </>
      )}
      {status === "pending" && <circle cx="8" cy="8" r="5.5" stroke={WORK_STATUS_ICON_COLORS.pending.stroke} strokeWidth="1.35" />}
      {status === "cancelled" && (
        <>
          <circle cx="8" cy="8" r="6.2" stroke={WORK_STATUS_ICON_COLORS.cancelled.stroke} strokeWidth="1.3" />
          <path d="M5.6 10.4 10.4 5.6" stroke={WORK_STATUS_ICON_COLORS.cancelled.mark} strokeWidth="1.3" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}
