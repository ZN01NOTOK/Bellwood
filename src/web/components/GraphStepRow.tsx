import { useEffect, useRef, useState } from "react";
import type * as React from "react";
import type { TaskGraph, TaskNode, TaskNodeKey, WorkerId } from "../../shared/index.ts";
import { cleanWorkerTitle } from "../format.ts";
import type { FlowStep } from "../graph-flow.ts";
import type { WorkerEntry } from "../selectors.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";
import { boundWorkerIdsOfNode, isStepSkippable } from "../work-panel-model.ts";
import { triggerWaitLabel, WORK_STATUS_META, workerWorkStatusOf } from "../work-status.ts";
import { glyphlessStatusData, WorkStatusIcon } from "./WorkStatusIcon.tsx";
import { useStatusWordShown } from "../ui/status-glyphs.tsx";

function WorkerHistoryText({ text, title, data }: { text: string; title?: string; data?: ReturnType<typeof glyphlessStatusData> }) {
  return <span className="min-w-0 flex-1 truncate text-muted-foreground" title={title} {...data}>{text}</span>;
}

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
            const showStatus = wordShown(status);
            const showTitle = title.length > 0 && title !== "Worker";
            const labelParts = [`Open Worker #${wid}`, showTitle ? title : null, detail].filter(Boolean);
            const content = (
              <>
                {status !== null && <WorkStatusIcon status={status} workerId={wid} statusSource="popover" />}
                <span className="shrink-0 font-medium text-foreground tabular-nums">#{wid}</span>
                {showTitle && <WorkerHistoryText text={title} title={labelParts.join(" ")} />}
                {(!showTitle || showStatus) && detail !== null && status !== null && (
                  <WorkerHistoryText text={detail} data={glyphlessStatusData(status, wid, "popover")} />
                )}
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
  const wordShown = useStatusWordShown();
  const workerIds = node !== null ? boundWorkerIdsOfNode(node) : [];
  const currentWorkerId = node !== null ? (node.activeWorkerId ?? node.workerIds.at(-1) ?? null) : null;
  const earlierWorkerIds = workerIds.length > 1 ? workerIds.slice(0, -1).reverse() : [];
  const contextOnly = step.status === "done" || step.status === "skipped" || step.status === "pending";
  const canActivate = currentWorkerId !== null || !contextOnly;
  const canSkip = !contextOnly && node !== null && onSkipStep !== undefined && isStepSkippable(node, graphStatus);
  const hasActions = earlierWorkerIds.length > 0 || canSkip;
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

  const statusLabel = WORK_STATUS_META[step.status].detailLabel;
  const showStatus = wordShown(step.status);
  const cardAria = `${step.title} ${statusLabel}`;
  const wait = triggerLabel === null ? null : (
    <span className="work-live-card-wait" data-frontier-trigger={triggerWait?.triggerId} title={triggerLabel}>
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
        <span className="work-live-card-title" title={cardAria}>
          {step.title}
        </span>
        {wait}
      </span>
      {showStatus && <span className="work-step-state type-meta" data-work-ellipsis title={statusLabel} {...glyphlessStatusData(step.status, currentWorkerId, "card")}>{statusLabel}</span>}
    </button>
  );

  return (
    <div
      data-live-step={step.key}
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
        if (!canActivate || (ev.target as Element).closest("button, a") !== null) return;
        setConfirmingSkip(false);
        onActivateStep(step.key);
      }}
    >
      {main}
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
        </div>
      )}
    </div>
  );
}
