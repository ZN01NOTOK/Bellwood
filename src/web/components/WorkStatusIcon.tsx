import type * as React from "react";
import { cn } from "../lib/utils.ts";
import type { WorkStatus } from "../work-status.ts";

export function WorkStatusIcon({
  status,
  tone = "mineral",
  className,
}: {
  status: WorkStatus;
  tone?: "mineral" | "accent";
  className?: string;
}): React.ReactElement {
  const waitingFill = tone === "accent" ? "var(--send)" : "#fff4e0";
  const waitingStroke = tone === "accent" ? "var(--send-ink)" : "#8a4b00";
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      data-status={status}
      className={cn("work-status-icon", className)}
    >
      {status === "done" && (
        <>
          <circle cx="8" cy="8" r="6.2" fill="#eef5f0" stroke="#4c8260" strokeWidth="1.25" />
          <path d="M5.2 8.2 7.1 10.1 10.8 6.1" stroke="#2e7d4f" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {status === "skipped" && (
        <>
          <circle cx="8" cy="8" r="6.2" fill="#f5f2ec" stroke="#bdb4a6" strokeWidth="1.25" strokeDasharray="2.5 2" />
          <path d="M5.5 5.4 L8.6 8 L5.5 10.6 M10.3 5.4 V10.6" stroke="#5c534b" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
      {status === "running" && (
        <>
          <circle cx="8" cy="8" r="6.2" stroke="#3f3125" strokeWidth="1.35" />
          <path d="M8 8 V3.6 A4.4 4.4 0 0 1 12.4 8 A4.4 4.4 0 0 1 8 12.4 Z" fill="#3f3125" />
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
          <path d="M4.2 13.2 V2.8" stroke="#214055" strokeWidth="1.55" strokeLinecap="round" />
          <path
            d="M4.2 3.1 L12.4 5.9 L4.2 8.7 Z"
            fill="#b6cfe0"
            stroke="#214055"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </>
      )}
      {status === "waiting_pm" && (
        <>
          <circle cx="8" cy="8" r="6.2" fill="#f2ede5" stroke="#7a7066" strokeWidth="1.3" />
          <path d="M6.4 5.4 V10.6 M9.6 5.4 V10.6" stroke="#544b43" strokeWidth="1.5" strokeLinecap="round" />
        </>
      )}
      {status === "failed" && (
        <>
          <circle cx="8" cy="8" r="6.2" fill="#faf0eb" stroke="#be4a28" strokeWidth="1.3" />
          <path d="M8 4.8 V8.5" stroke="#a83e1f" strokeWidth="1.55" strokeLinecap="round" />
          <circle cx="8" cy="10.9" r="0.95" fill="#a83e1f" />
        </>
      )}
      {status === "pending" && <circle cx="8" cy="8" r="5.5" stroke="#c7bfb4" strokeWidth="1.35" />}
      {status === "cancelled" && (
        <>
          <circle cx="8" cy="8" r="6.2" stroke="#b5ada3" strokeWidth="1.3" />
          <path d="M5.6 10.4 10.4 5.6" stroke="#b5ada3" strokeWidth="1.3" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}
