import { useMobileShell } from "../shell-layout.ts";
import type * as React from "react";
import type { AgentVendor, ConversationId, WorkerMessageMeta } from "../../shared/index.ts";
import { describeFailure } from "../../shared/errors.ts";
import { ChevronRight } from "../ui/icons.ts";
import { cleanWorkerTitle, formatTime } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { workerStatusOf, type WorkerTone } from "../worker-status.ts";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

export interface ThreadCardProps {
  messageId?: number;
  highlighted?: boolean;
  /** A report, turn_failed, or worktree_failed Worker event. */
  line: WorkerMessageMeta;
  /** The Worker is open in the side panel. */
  open: boolean;
  /** Message creation timestamp in epoch ms when available. */
  createdAt?: number;
  vendor?: AgentVendor;
  /** The row directly follows another report row, so a hairline parts the two instead of the gap before a run. */
  joined?: boolean;
  onOpen: (workerConversationId: ConversationId) => void;
}

const PHONE_DOT: Record<Exclude<WorkerTone, "neutral">, string> = {
  success: "bg-success",
  flagged: "bg-flagged",
  danger: "bg-danger",
};

export function ThreadCard({ messageId, highlighted, line, open, createdAt, vendor, joined = false, onOpen }: ThreadCardProps): React.ReactElement {
  const mobile = useMobileShell();
  const verdict = !mobile && line.event === "report" && !line.reviewFact && line.reportedVerdict;
  const { tone, label } = verdict === "FAIL" ? { tone: "danger" as const, label: "Reported review failure" }
    : verdict === "PASS" && line.status === "done" ? { tone: "neutral" as const, label: "Review not verified" } : workerStatusOf(line);
  const failed = line.event === "turn_failed" || line.event === "worktree_failed";
  const summary = line.summary?.trim() ?? "";
  const body = failed && summary !== "" ? describeFailure(summary, { unknown: "raw", vendor: line.vendor ?? vendor }) : null;
  const fullText = body ? body.text : summary;
  const firstLine = fullText.split(/\r?\n/, 1)[0] ?? "";
  const cleanTitle = cleanWorkerTitle(line.title);
  const completed = !mobile && line.completedStep && tone === "success";
  const report = !mobile && !completed && line.event === "report" && (label === null || tone === "success") ? "Reported" : label;
  const ariaLabel = [cleanTitle, report, firstLine].filter(Boolean).join(", ");
  const showReport = !mobile && !completed && report !== null;

  return (
    <article
      data-message-id={messageId}
      data-highlighted={highlighted || undefined}
      className={cn("flex flex-col items-start", highlighted && "rounded-sm outline-2 outline-offset-4 outline-border-focus", joined ? "border-t border-border" : "mt-4")}
      data-side="left"
      data-worker-report
      data-joined={joined ? "" : undefined}
      data-tone={tone}
      data-open={open ? "" : undefined}
    >
      <button
        type="button"
        data-bubble
        aria-label={ariaLabel}
        className={cn(
          "group touch-target flex h-6.5 w-full cursor-pointer items-center gap-2 rounded-pill px-3.5 in-[[data-shell=mobile]]:pl-0 text-left transition-colors focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-1 motion-reduce:transition-none pointer-coarse:h-11",
          mobile && "text-minor",
          open ? "bg-open" : "hover:bg-hover",
        )}
        onClick={() => onOpen(line.workerConversationId)}
      >
        {mobile && tone !== "neutral" && <span data-dot={tone} aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", PHONE_DOT[tone])} />}
        {completed && <WorkStatusIcon status="done" />}
        <div className="flex min-w-0 flex-1 items-baseline gap-2.5 leading-5">
          <span className={cn("min-w-0 truncate text-foreground", !mobile && "type-meta")} title={cleanTitle}>
            {cleanTitle}
          </span>
          {showReport && <span className="ml-auto max-w-[50%] shrink-0 truncate type-work-meta text-muted-foreground" title={report}>{report}</span>}
          {createdAt !== undefined && <span className={cn("shrink-0 text-muted-foreground tabular-nums", mobile ? "text-xs" : "type-work-meta", !showReport && "ml-auto")}>{formatTime(createdAt)}</span>}
        </div>
        <ChevronRight className={cn("shrink-0 self-center text-muted-foreground", mobile ? "size-3" : "size-4")} aria-hidden="true" />
      </button>
    </article>
  );
}
