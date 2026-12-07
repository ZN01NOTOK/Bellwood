import { SideChatRenameForm } from "./SideChatRenameForm.tsx";
import { useState } from "react";
import type * as React from "react";
import { isAgentVendor, type ModelCatalog, type ReadonlySandboxFallbackInfo, type SessionState, type WorkerId, type WorkerWorkspace } from "../../shared/index.ts";
import { HEADER_ICON, MINUTE_TICK_MS } from "../limits.ts";
import { cn } from "../lib/utils.ts";
import type { WorkerEntry } from "../selectors.ts";
import { Button } from "../ui/button.tsx";
import { MoreHorizontal } from "../ui/icons.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { useNow } from "../useNow.ts";
import { WORK_STATUS_LABEL, type WorkStatus } from "../work-status.ts";
import { formatModelSummary } from "./InfoTab.tsx";
import { WorkPanelDetailHeader } from "./WorkPanel.tsx";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";

const menuRow = "flex min-h-8 pointer-coarse:min-h-11 w-full cursor-pointer items-center rounded-xs px-2.5 py-1.5 text-left text-minor font-medium transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus";

export interface ReadonlyFallbackNotice {
  pill: "Worktree RO" | "Tool-level RO";
  isolation: "Worktree + tool guard" | "Tool guard only";
  title: string;
}

export function readonlyFallbackNoticeOf(
  fallback: ReadonlySandboxFallbackInfo | undefined,
  workspace: WorkerWorkspace | undefined,
): ReadonlyFallbackNotice | null {
  if (fallback?.mode !== "fallback" || workspace === undefined) return null;
  const mxcPart = `MXC unavailable: ${fallback.label}${fallback.detail ? ` (${fallback.detail})` : ""}`;
  if (workspace === "worktree") {
    return {
      pill: "Worktree RO",
      isolation: "Worktree + tool guard",
      title: `Not OS kernel read-only: disposable worktree with tool guard only. ${mxcPart}`,
    };
  }
  return {
    pill: "Tool-level RO",
    isolation: "Tool guard only",
    title: `Not OS kernel read-only: tool guard only without full-disk read-only container. ${mxcPart}`,
  };
}

export interface WorkerMenuFacts {
  /** `Opus 5.5 Max`, or null when unknown. */
  model: string | null;
  /** Null before the Worker starts; `endedAt` is null while it still runs. */
  duration: { startedAt: number; endedAt: number | null } | null;
  branch: string | null;
  readonly?: boolean;
  isolation?: ReadonlyFallbackNotice;
}

export interface WorkerDetailHeaderProps {
  title: string;
  workerId?: WorkerId | null | undefined;
  sideChat?: boolean;
  renameConversationId?: number;
  status: WorkStatus;
  facts: WorkerMenuFacts;
  /** Null hides Stop (nothing running). */
  onStop: (() => void) | null;
  /** Null hides End (already ended or read-only). */
  onEnd: (() => void) | null;
  onBack: () => void;
  backLabel: string;
  /** Omitted on full-screen phone pages where Back is the sole exit. */
  onClose?: () => void;
}

export function formatWorkerDuration(ms: number): string | null {
  if (!Number.isFinite(ms)) return null;
  const totalMinutes = Math.floor(Math.max(0, ms) / 60_000);
  if (totalMinutes < 1) return "<1m";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${totalMinutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

function LiveWorkerDuration({ startedAt }: { startedAt: number }) {
  return formatWorkerDuration(useNow(MINUTE_TICK_MS) - startedAt);
}

export function workerMenuFactsOf({
  worker,
  session,
  createdAt,
  endedAt,
  branch,
  readonly,
  isolation,
  catalog,
}: {
  worker: WorkerEntry | undefined;
  session: SessionState | null;
  createdAt: number | null;
  endedAt: number | null;
  branch: string | null;
  readonly?: boolean;
  isolation?: ReadonlyFallbackNotice | null;
  catalog: ModelCatalog | null;
}): WorkerMenuFacts {
  const vendor = worker?.vendor ?? session?.vendor;
  const rawModel = worker?.model ?? session?.model ?? null;
  const rawEffort = worker?.effort ?? session?.effort ?? null;
  const model =
    isAgentVendor(vendor) && catalog !== null && (rawModel !== null || rawEffort !== null || catalog.defaultModel !== null)
      ? formatModelSummary({ vendor, model: rawModel, effort: rawEffort }, catalog)
      : null;
  const endRef = worker?.ended ? (endedAt ?? session?.lastEventAt ?? null) : null;
  const duration = createdAt === null || (worker?.ended && endRef === null) ? null : { startedAt: createdAt, endedAt: endRef };
  const isReadonly = readonly === true;
  return {
    model,
    duration,
    branch: branch ?? worker?.branch ?? null,
    ...(isReadonly ? { readonly: true } : {}),
    ...(isReadonly && isolation ? { isolation } : {}),
  };
}

/**
 * Postcondition: back arrow, status icon, title, a `⋯` popover holding model and effort, duration, branch, Stop, and
 * End, then Close; no meta line under the header. The body below is the existing WorkerConversation, whose message list
 * and composer are the main chat's.
 */
export function WorkerDetailHeader({
  title,
  workerId,
  sideChat,
  renameConversationId,
  status,
  facts,
  onStop,
  onEnd,
  onBack,
  backLabel,
  onClose,
}: WorkerDetailHeaderProps): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const hasFacts = facts.model !== null || facts.duration !== null || facts.branch !== null || facts.readonly === true;
  const hasActions = renameConversationId !== undefined || onStop !== null || onEnd !== null;

  const header = (
    <WorkPanelDetailHeader
      title={
        <div
          className="flex min-w-0 items-center gap-2"
          data-worker-id={workerId != null ? String(workerId) : undefined}
          data-worker-status-source={workerId != null ? "header" : undefined}
        >
          <WorkStatusIcon status={status} workerId={workerId} statusSource="header" />
          <h1 title={title} className="min-w-0 truncate text-minor font-semibold text-foreground">
            {title}
          </h1>
          <span className="sr-only">{WORK_STATUS_LABEL[status]}</span>
        </div>
      }
      closeLabel={sideChat ? "Hide work panel" : undefined}
      backLabel={backLabel}
      onBack={onBack}
      {...(onClose !== undefined ? { onClose } : {})}
      actions={
        <>
          {facts.readonly === true && facts.isolation !== undefined && (
            <span
              title={facts.isolation.title}
              className="shrink-0 whitespace-nowrap rounded-xs bg-warn px-1.5 py-0.5 text-xs font-medium text-warn-foreground"
            >
              {facts.isolation.pill}
            </span>
          )}
          <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="work-panel-close shrink-0"
                {...(sideChat && { "aria-haspopup": false })}
                aria-label="More worker actions"
                title="More worker actions"
              >
                <MoreHorizontal {...HEADER_ICON} aria-hidden="true" />
              </Button>
            </PopoverTrigger>
            <PopoverContent {...(sideChat ? { role: "group", "aria-label": "Side chat actions" } : {})} align="end" className="w-60 p-0">
              {hasFacts && (
                <dl className="grid grid-cols-1 gap-1.5 px-3 py-2.5 text-xs">
                  {facts.model !== null && (
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">Model</dt>
                      <dd title={facts.model} className="min-w-0 truncate font-medium text-foreground">
                        {facts.model}
                      </dd>
                    </div>
                  )}
                  {facts.duration !== null && (
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">Duration</dt>
                      <dd className="shrink-0 text-foreground tabular-nums">
                        {facts.duration.endedAt === null
                          ? <LiveWorkerDuration startedAt={facts.duration.startedAt} />
                          : formatWorkerDuration(facts.duration.endedAt - facts.duration.startedAt)}
                      </dd>
                    </div>
                  )}
                  {facts.branch !== null && (
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">Branch</dt>
                      <dd title={facts.branch} className="min-w-0 truncate font-mono text-foreground">
                        {facts.branch}
                      </dd>
                    </div>
                  )}
                  {facts.readonly === true && (
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">Access</dt>
                      <dd className="shrink-0 text-foreground">Read-only</dd>
                    </div>
                  )}
                  {facts.readonly === true && facts.isolation !== undefined && (
                    <div className="flex items-baseline justify-between gap-3">
                      <dt className="shrink-0 text-muted-foreground">Isolation</dt>
                      <dd title={facts.isolation.title} className="min-w-0 truncate font-medium text-warn-foreground">
                        {facts.isolation.isolation}
                      </dd>
                    </div>
                  )}
                </dl>
              )}
              {hasActions && (
                <div className={cn("p-1.5", hasFacts && "border-t border-border")}>
                  {renameConversationId !== undefined && (
                    <button type="button" className={cn(menuRow, "text-foreground")} onClick={() => { setOpen(false); setRenaming(true); }}>
                      Rename
                    </button>
                  )}
                  {onStop !== null && (
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        onStop();
                      }}
                      className={cn(menuRow, "text-foreground")}
                    >
                      Stop
                    </button>
                  )}
                  {onEnd !== null && (
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        onEnd();
                      }}
                      className={cn(menuRow, "text-danger")}
                    >
                      End
                    </button>
                  )}
                </div>
              )}
              {!hasFacts && !hasActions && <p className="px-3 py-2.5 text-xs text-muted-foreground">No details available</p>}
            </PopoverContent>
          </Popover>
        </>
      }
    />
  );
  return <>
    {header}
    {renaming && renameConversationId !== undefined && (
      <SideChatRenameForm conversationId={renameConversationId} title={title} onClose={() => setRenaming(false)} />
    )}
  </>;
}
