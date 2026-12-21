import { memo, useRef, useEffect, useState } from "react";
import { systemNoticeText, workerEventOf, type ChecklistStatus, type Message, type WorkerMessageMeta } from "../../shared/index.ts";
import { workerLineParts } from "../format.ts";
import type { WorkStatus } from "../work-status.ts";
import { WorkStatusIcon } from "./WorkStatusIcon.tsx";
import { useMobileShell } from "../shell-layout.ts";
import { cn } from "../lib/utils.ts";
import { SECOND_TICK_MS } from "../limits.ts";
import { formatDuration, workedFor } from "../step-labels.ts";
import { resolveTurnProgressView, type ChecklistStepView, type TurnProgressModel } from "../turn-progress.ts";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible.tsx";
import { ChevronRight } from "../ui/icons.ts";
import { useNow } from "../useNow.ts";
import type { MessageActions } from "./Messages.tsx";

const TEXT_BUTTON = "touch-target cursor-pointer transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus";
const CHEVRON_CLS = "size-3 shrink-0 transition-transform duration-200 group-data-[state=open]:rotate-90 motion-reduce:transition-none";
const STATUS_LABEL: Readonly<Record<ChecklistStatus, string>> = {
  pending: "Pending",
  in_progress: "In progress",
  completed: "Completed",
  cancelled: "Cancelled",
};

export interface TurnProgressProps {
  progress: TurnProgressModel;
  /** True while the owning turn has not ended; defaults to workedForMs === null || status !== null for legacy callers. */
  running?: boolean;
  /** Live action text from AgentStatus while the turn runs; null once the turn ended. */
  status: React.ReactNode | null;
  /** Start of the shown action in epoch ms; null hides the live time. */
  stepStartedAt: number | null;
  workedForMs: number | null;
  showDuration?: boolean;
  onOpenWorker: MessageActions["onOpenWorker"];
}

function WorkerLineButton({ line, onOpen }: { line: WorkerMessageMeta; onOpen: MessageActions["onOpenWorker"] }) {
  const { title, state, detail } = workerLineParts(line);
  return (
    <button
      type="button"
      aria-label={[title, state, detail].filter((part) => part !== "").join(" ")}
      className={cn(TEXT_BUTTON, "inline-flex flex-wrap gap-x-2 text-left [overflow-wrap:anywhere]")}
      onClick={() => onOpen(line.workerConversationId)}
    >
      <span className="text-foreground">{title}</span>
      <span>{state}</span>
      {detail !== "" && <span>{detail}</span>}
    </button>
  );
}

function WorkStep({ message, onOpenWorker }: { message: Message; onOpenWorker: MessageActions["onOpenWorker"] }) {
  const line = workerEventOf(message);
  if (line) {
    return (
      <li>
        <WorkerLineButton line={line} onOpen={onOpenWorker} />
      </li>
    );
  }
  if (message.sender === "system") return <li className="[overflow-wrap:anywhere]">{systemNoticeText(message)}</li>;
  return <li className="font-mono [overflow-wrap:anywhere]">{message.text}</li>;
}

function ProcessList({ work, onOpenWorker, className }: { work: readonly Message[]; onOpenWorker: MessageActions["onOpenWorker"]; className?: string }) {
  return (
    <ul className={cn("space-y-1 text-xs leading-relaxed text-muted-foreground", className)} data-progress-process>
      {work.map((m) => (
        <WorkStep key={m.id} message={m} onOpenWorker={onOpenWorker} />
      ))}
    </ul>
  );
}

const CHECKLIST_WORK_STATUS = {
  completed: "done",
  in_progress: "running",
  pending: "pending",
  cancelled: "cancelled",
} satisfies Record<ChecklistStatus, WorkStatus>;

export function ChecklistStatusIcon({ status, running = true }: { status: ChecklistStatus; running?: boolean }) {
  const previous = useRef(status);
  const [draw, setDraw] = useState(false);
  useEffect(() => {
    setDraw(previous.current !== "completed" && status === "completed");
    previous.current = status;
  }, [status]);
  return <WorkStatusIcon status={CHECKLIST_WORK_STATUS[status]} textOnly={!running && status !== "completed"}
    className={cn("turn-progress-icon rounded-full", draw && "draw-check")} />;
}

export function ActionElapsed({ startedAt }: { startedAt: number }): React.ReactNode {
  const now = useNow(SECOND_TICK_MS);
  return (
    <span className="shrink-0 tabular-nums" data-action-elapsed>
      {formatDuration(now - startedAt)}
    </span>
  );
}

function ChecklistRow({ step, running, onOpenWorker }: { step: ChecklistStepView; running: boolean; onOpenWorker: MessageActions["onOpenWorker"] }) {
  const [open, setOpen] = useState(false);
  const { item, process } = step;
  const mobile = useMobileShell();
  const unfinished = !running && item.status === "in_progress";
  const showState = !mobile && (item.status === "cancelled" || item.status === "pending" || unfinished);
  const stateLabel = !mobile && unfinished ? "Unfinished" : STATUS_LABEL[item.status];
  const label = running && item.status === "in_progress" ? (item.activeTitle ?? item.title) : item.title;
  const tone = item.status === "in_progress" ? "font-semibold text-foreground" : item.status === "completed" ? "turn-progress-done" : "turn-progress-muted";
  const title = (
    <span className="min-w-0 [overflow-wrap:anywhere]">
      {label}<span className="sr-only">, {stateLabel}</span>
      {showState && <span aria-hidden="true" className="ml-2 type-work-meta text-muted-foreground">{stateLabel}</span>}
    </span>
  );
  const expandable = !running && process.length > 0;
  if (!expandable) {
    return (
      <li className="turn-progress-item" data-checklist-item={item.id} data-status={item.status}>
        <div className={cn("turn-progress-row", tone)}>
          <ChecklistStatusIcon status={item.status} running={running} />
          {title}
        </div>
      </li>
    );
  }
  return (
    <li className="turn-progress-item" data-checklist-item={item.id} data-status={item.status}>
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger
          className={cn(
            "group/step turn-progress-row turn-progress-step-trigger w-fit max-w-full min-w-11 cursor-pointer rounded-sm text-left transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-border-focus",
            tone,
          )}
        >
          <ChecklistStatusIcon status={item.status} running={running} />
          {title}
          <ChevronRight
            className="mt-1 size-3 shrink-0 text-disabled-foreground transition-[color,transform] duration-200 group-hover/step:text-foreground group-data-[state=open]/step:rotate-90 motion-reduce:transition-none"
            aria-hidden="true"
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="action-details">
          <ProcessList work={process} onOpenWorker={onOpenWorker} className="turn-progress-step-process pt-0.5 pb-1.5" />
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function Checklist({
  steps,
  running,
  onOpenWorker,
  className,
}: {
  steps: readonly ChecklistStepView[];
  running: boolean;
  onOpenWorker: MessageActions["onOpenWorker"];
  className?: string;
}) {
  return (
    <ol className={cn("turn-progress-list", className)} data-checklist data-ended={running ? undefined : ""}>
      {steps.map((step) => (
        <ChecklistRow key={step.item.id} step={step} running={running} onOpenWorker={onOpenWorker} />
      ))}
    </ol>
  );
}

export const TurnProgress = memo(function TurnProgress({
  progress, status, stepStartedAt, workedForMs, running = workedForMs === null || status !== null, showDuration = false, onOpenWorker,
}: TurnProgressProps): React.ReactNode {
  const [actionOpen, setActionOpen] = useState(false);
  const [endedOpen, setEndedOpen] = useState(false);
  const secondary = useMobileShell() ? "text-minor text-muted-foreground" : "type-work-meta text-muted-foreground";
  const view = resolveTurnProgressView({ progress, running, hasStatus: status !== null, workedForMs, showDuration });
  if (view.kind === "hidden") return null;
  if (view.kind === "running") {
    return (
      <div className="flex flex-col" data-turn-progress="running">
        {view.steps && <Checklist steps={view.steps} running onOpenWorker={onOpenWorker} className={view.hasStatus ? "mb-1.5" : undefined} />}
        {!view.hasStatus ? null : view.activeProcess.length > 0 ? (
          <Collapsible open={actionOpen} onOpenChange={setActionOpen} className={secondary} data-work-line>
            <CollapsibleTrigger className={cn("group inline-flex max-w-full items-center gap-2 text-left", TEXT_BUTTON, secondary)}>
              <span className="min-w-0 [overflow-wrap:anywhere]">{status}</span>
              {stepStartedAt !== null && <ActionElapsed startedAt={stepStartedAt} />}
              <ChevronRight className={CHEVRON_CLS} aria-hidden="true" />
            </CollapsibleTrigger>
            <CollapsibleContent className="action-details">
              <ProcessList work={view.activeProcess} onOpenWorker={onOpenWorker} className="mt-1.5 mb-1 border-l border-border pl-3" />
            </CollapsibleContent>
          </Collapsible>
        ) : (
          <div className={cn("inline-flex max-w-full items-center gap-2", secondary)} data-work-line>
            <span className="min-w-0 [overflow-wrap:anywhere]">{status}</span>
            {stepStartedAt !== null && <ActionElapsed startedAt={stepStartedAt} />}
          </div>
        )}
      </div>
    );
  }

  if (view.kind === "ended_summary") {
    return <div className={cn(secondary, "tabular-nums")} data-turn-progress="ended">{workedFor(view.workedForMs)}</div>;
  }

  return (
    <div className="flex flex-col" data-turn-progress="ended">
      <Collapsible open={endedOpen} onOpenChange={setEndedOpen} className={secondary} data-work-line>
        <CollapsibleTrigger className={cn("group inline-flex max-w-full items-center gap-1.5 text-left tabular-nums pointer-coarse:min-h-11", TEXT_BUTTON, secondary)}>
          <span>{workedFor(view.workedForMs)}</span>
          <ChevronRight className={CHEVRON_CLS} aria-hidden="true" />
        </CollapsibleTrigger>
        <CollapsibleContent className="action-details">
          {view.steps ? (
            <Checklist steps={view.steps} running={false} onOpenWorker={onOpenWorker} className="mt-1" />
          ) : (
            <ProcessList work={view.unassigned} onOpenWorker={onOpenWorker} className="mt-1.5 mb-1 border-l border-border pl-3" />
          )}
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
});
