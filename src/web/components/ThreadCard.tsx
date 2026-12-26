import type * as React from "react";
import type { AgentVendor, ConversationId, WorkerMessageMeta } from "../../shared/index.ts";
import { describeFailure } from "../../shared/errors.ts";
import { ChevronRight } from "../ui/icons.ts";
import { cleanWorkerTitle, formatTime } from "../format.ts";
import { cn } from "../lib/utils.ts";
import { workerStatusOf, type WorkerTone } from "../worker-status.ts";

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
  const { tone, label } = workerStatusOf(line);
  const failed = line.event === "turn_failed" || line.event === "worktree_failed";
  const summary = line.summary?.trim() ?? "";
  const body = failed && summary !== "" ? describeFailure(summary, { unknown: "raw", vendor: line.vendor ?? vendor }) : null;
  const fullText = body ? body.text : summary;
  const firstLine = fullText.split(/\r?\n/, 1)[0] ?? "";
  const cleanTitle = cleanWorkerTitle(line.title);
  const ariaLabel = [cleanTitle, label, firstLine].filter(Boolean).join(", ");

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
          "text-minor text-foreground",
          open ? "bg-open" : "hover:bg-hover",
        )}
        onClick={() => onOpen(line.workerConversationId)}
      >
        {tone !== "neutral" && <span data-dot={tone} aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", PHONE_DOT[tone])} />}
        <div className="flex min-w-0 flex-1 items-baseline gap-2.5 type-row">
          <span className="min-w-0 truncate" title={cleanTitle}>
            {cleanTitle}
          </span>
          {createdAt !== undefined && <span className="shrink-0 text-muted-foreground tabular-nums text-xs ml-auto">{formatTime(createdAt)}</span>}
        </div>
        <ChevronRight className="shrink-0 self-center text-muted-foreground size-3" aria-hidden="true" />
      </button>
    </article>
  );
}
