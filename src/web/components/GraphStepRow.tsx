import { useEffect, useRef, useState } from "react";
import type * as React from "react";
import type { TaskGraph, TaskNode, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { cleanWorkerTitle } from "../format.ts";
import type { FlowStep } from "../graph-flow.ts";
import type { WorkerEntry } from "../selectors.ts";
import { useMobileShell } from "../shell-layout.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { boundWorkerIdsOfNode, isStepSkippable, showStepUserCard } from "../work-panel-model.ts";
import { stepStatusDetailLabelOf, triggerWaitLabel, WORK_STATUS_META, workerWorkStatusOf } from "../work-status.ts";
import { WorkGraphText } from "./WorkGraphText.tsx";
import { glyphlessStatusData, WorkStatusIcon } from "./WorkStatusIcon.tsx";
import { useStatusWordShown } from "../ui/status-glyphs.tsx";

function EarlierWorkersPopover({
  workerIds,
  workerByKey,
  onOpenWorkerById,
  onOpened,
}: {
  workerIds: readonly WorkerId[];
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  onOpenWorkerById?: ((workerId: WorkerId) => void) | undefined;
  onOpened: () => void;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const mobile = useMobileShell();
  const wordShown = useStatusWordShown();
  const count = workerIds.length;
  const plural = count === 1 ? "Worker" : "Workers";

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) onOpened();
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="work-live-more touch-target"
          aria-label={`Show ${count} earlier ${plural}`}
          title={`${count} earlier ${plural}`}
          onClick={(ev) => ev.stopPropagation()}
        >
          +{count}
        </button>
      </PopoverTrigger>
      <PopoverContent
        variant="menu"
        align="end"
        sideOffset={6}
        className="w-max min-w-44 max-w-68 p-1"
        onClick={(ev) => ev.stopPropagation()}
        onPointerDown={(ev) => ev.stopPropagation()}
      >
        <div className="flex flex-col">
          {workerIds.map((wid) => {
            const entry = workerByKey.get(wid);
            const status = entry !== undefined ? workerWorkStatusOf(entry) : null;
            const title = entry !== undefined ? cleanWorkerTitle(entry.title).trim() : "";
            const detail = status !== null ? WORK_STATUS_META[status].detailLabel : null;
            const statusText = mobile ? detail : entry?.ended ? "Ended" : detail;
            const showStatus = wordShown(status, entry?.ended === true);
            const showTitle = title.length > 0 && title !== "Worker";
            const labelParts = [`Open Worker #${wid}`, showTitle ? title : null, statusText].filter(Boolean);
            const content = (
              <>
                {status !== null && <WorkStatusIcon status={status} textOnly={entry?.ended} workerId={wid} statusSource="popover" />}
                <span className="shrink-0 font-medium text-foreground tabular-nums">#{wid}</span>
                {showTitle ? (
                  <span className="min-w-0 flex-1 truncate text-muted-foreground" title={labelParts.join(" ")}>
                    {title}
                  </span>
                ) : null}
                {(!showTitle || showStatus) && statusText !== null && <span className={mobile ? "min-w-0 flex-1 truncate text-muted-foreground" : "shrink-0 text-muted-foreground"} {...(status !== null && glyphlessStatusData(status, wid, "popover"))}>{statusText}</span>}
              </>
            );
            return onOpenWorkerById !== undefined ? (
              <button
                key={wid}
                type="button"
                aria-label={labelParts.join(" ")}
                className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-pill px-3 text-left type-meta transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-border-focus pointer-coarse:min-h-11"
                onClick={(ev) => {
                  ev.stopPropagation();
                  setOpen(false);
                  onOpenWorkerById(wid);
                }}
              >
                {content}
              </button>
            ) : (
              <span key={wid} className="worker-history-label flex h-8 items-center gap-2 px-2 type-meta">
                {content}
              </span>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function GraphStepRow({
  summary,
  step,
  node,
  graphStatus,
  workerByKey,
  triggerWait,
  selected,
  hovered,
  causalRole,
  skipDisabled,
  onHoverStep,
  onActivateStep,
  onOpenWorkerById,
  onSkipStep,
}: {
  summary?: { title: string; menu?: React.ReactNode };
  step: FlowStep;
  node: TaskNode | null;
  graphStatus: TaskGraph["status"];
  workerByKey: ReadonlyMap<WorkerId, WorkerEntry>;
  triggerWait: TaskGraph["deliveryTrigger"] | null;
  selected?: boolean;
  hovered?: boolean;
  causalRole?: "focus" | "path" | undefined;
  skipDisabled: boolean;
  onHoverStep?: (key: TaskNodeKey | null) => void;
  onActivateStep: (key: TaskNodeKey) => void;
  onOpenWorkerById?: ((workerId: WorkerId) => void) | undefined;
  onSkipStep?: ((key: TaskNodeKey) => void) | undefined;
}): React.ReactElement {
  const mobile = useMobileShell();
  const wordShown = useStatusWordShown();
  const workerIds = node !== null ? boundWorkerIdsOfNode(node) : [];
  const currentWorkerId = node !== null ? (node.activeWorkerId ?? node.workerIds.at(-1) ?? null) : null;
  const earlierWorkerIds = workerIds.length > 1 && (summary === undefined || onOpenWorkerById !== undefined) ? workerIds.slice(0, -1).reverse() : [];
  const contextOnly = step.status === "done" || step.status === "skipped" || step.status === "pending";
  const canActivate = currentWorkerId !== null || (summary === undefined ? !contextOnly : node !== null && showStepUserCard(node, graphStatus));
  const canSkip = !contextOnly && node !== null && onSkipStep !== undefined && isStepSkippable(node, graphStatus);
  const hasActions = earlierWorkerIds.length > 0 || canSkip || summary?.menu != null;
  const triggerLabel = triggerWait ? triggerWaitLabel(triggerWait) : null;

  const [confirmingSkip, setConfirmingSkip] = useState(false);
  const skipBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!canSkip || skipDisabled) setConfirmingSkip(false);
  }, [canSkip, skipDisabled, step.key]);

  useEffect(() => {
    if (!confirmingSkip) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (skipBtnRef.current !== null && ev.target instanceof Node && skipBtnRef.current.contains(ev.target)) return;
      setConfirmingSkip(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.stopPropagation();
      ev.preventDefault();
      setConfirmingSkip(false);
    };
    window.addEventListener("pointerdown", onPointerDown, { capture: true });
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, { capture: true });
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, [confirmingSkip]);

  const distinctTitle = summary !== undefined && step.title !== summary.title;
  const statusLabel = !mobile && node && step.status === "failed"
    ? stepStatusDetailLabelOf(node, graphStatus) : WORK_STATUS_META[step.status].detailLabel;
  const showStatus = wordShown(step.status);
  const cardAria = summary === undefined ? `${step.title} ${statusLabel}`
    : [summary.title, distinctTitle ? step.title : null, statusLabel, triggerLabel].filter(Boolean).join(", ");
  const wait = triggerLabel === null ? null : (
    <span className="work-live-card-wait" data-frontier-trigger={triggerWait?.triggerId} data-work-ellipsis={summary !== undefined || undefined} title={triggerLabel}>
      {triggerLabel}
    </span>
  );

  const main = (
    <button
      type="button"
      aria-label={cardAria}
      disabled={!canActivate}
      title={cardAria}
      aria-pressed={selected || undefined}
      className="work-live-card-main"
      onClick={() => {
        setConfirmingSkip(false);
        onActivateStep(step.key);
      }}
    >
      <WorkStatusIcon status={step.status} workerId={currentWorkerId} statusSource="card" />
      <span className="work-live-card-body">
        <span className="work-live-card-title" data-work-ellipsis={summary !== undefined || undefined} title={cardAria}>
          {summary?.title ?? step.title}
        </span>
        {summary === undefined ? wait : (distinctTitle || wait !== null) && (
          <span className="work-step-metadata">
            {distinctTitle && <span className="work-step-subtitle" data-work-ellipsis title={step.title}>{step.title}</span>}
            {wait}
          </span>
        )}
      </span>
      {(summary !== undefined || showStatus) && <span className="work-step-state type-meta" data-work-ellipsis title={statusLabel} {...glyphlessStatusData(step.status, currentWorkerId, "card")}>{statusLabel}</span>}
    </button>
  );

  return (
    <div
      data-live-step={step.key}
      data-single-step={summary !== undefined || undefined}
      data-status={step.status}
      data-worker-id={currentWorkerId != null ? String(currentWorkerId) : undefined}
      data-worker-status-source={currentWorkerId != null ? "card" : undefined}
      data-selected={selected ? "true" : undefined}
      data-hovered={hovered ? "true" : undefined}
      data-causal={causalRole}
      className="work-live-card"
      onPointerEnter={(ev) => {
        if (ev.pointerType !== "touch") onHoverStep?.(step.key);
      }}
      onPointerLeave={() => onHoverStep?.(null)}
      onClick={(ev) => {
        if (summary !== undefined || !canActivate || (ev.target as Element).closest("button, a") !== null) return;
        setConfirmingSkip(false);
        onActivateStep(step.key);
      }}
    >
      {summary === undefined ? main : (
        <WorkGraphText label={cardAria} passive={!canActivate}>{main}</WorkGraphText>
      )}
      {hasActions && (
        <div className="work-live-card-actions">
          {earlierWorkerIds.length > 0 && (
            <EarlierWorkersPopover
              workerIds={earlierWorkerIds}
              workerByKey={workerByKey}
              onOpenWorkerById={onOpenWorkerById}
              onOpened={() => setConfirmingSkip(false)}
            />
          )}
          {canSkip && (
            <button
              ref={skipBtnRef}
              type="button"
              className="work-live-skip touch-target"
              data-confirming={confirmingSkip ? "true" : undefined}
              aria-label={confirmingSkip ? `Confirm skip ${step.title}` : `Skip ${step.title}`}
              disabled={skipDisabled}
              onClick={(ev) => {
                ev.stopPropagation();
                if (!confirmingSkip) {
                  setConfirmingSkip(true);
                  return;
                }
                setConfirmingSkip(false);
                onSkipStep(step.key);
              }}
            >
              {confirmingSkip ? "Skip?" : "Skip"}
            </button>
          )}
          {summary?.menu}
        </div>
      )}
    </div>
  );
}
