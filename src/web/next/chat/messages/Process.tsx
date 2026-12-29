import { liveText } from "./steps.ts";
import type { Message } from "../../../../shared/index.ts";
import { SECOND_TICK_MS } from "../../../limits.ts";
import { useWorkMark } from "../../../reply-play/glide.ts";
import { formatDuration, workedFor } from "../../../step-labels.ts";
import type { ChecklistStepView, TurnProgressView } from "../../../turn-progress.ts";
import { TargetReplyFoot } from "../../../ui/prose.tsx";
import { ActivityRegion, ChecklistRow, QuietLine, StepLines } from "../../../ui/row.tsx";
import { useNow } from "../../../useNow.ts";
import { useOpened } from "./chat-acts.ts";
import { CopyText } from "./CopyText.tsx";
import { useProcessReader } from "./process-reader.ts";
import { runningTextAt, runningTimeAt } from "./running-line.ts";
import type { RunningLine } from "./running-line.ts";

export function RunningNow({ id, line, steps }: { id: string; line: RunningLine; steps: readonly Message[] }) {
  const reader = useProcessReader(id, true, steps);
  const now = useNow(SECOND_TICK_MS, line.startedAt === null ? line.retryAt : Infinity);
  const time = runningTimeAt(line, now);
  const mark = useWorkMark("now", reader.header);
  return (
    <>
      <div ref={mark}>
        <TargetReplyFoot>
          <QuietLine working={line.isWorking} time={time} {...(steps.length > 0 ? {
            controls: reader.controls, expanded: reader.expanded, onOpen: reader.toggle, onKeyDown: reader.onKeyDown,
          } : {})}>{runningTextAt(line, now)}</QuietLine>
        </TargetReplyFoot>
      </div>
      {reader.expanded && <ActivityRegion id={reader.controls} panel={reader.panel} onScroll={reader.onScroll} onKeyDown={reader.onKeyDown}>
        <StepLines steps={reader.visible(steps).map(row => {
          const live = line.items?.find(item => item.id === row.id);
          return live ? { id: row.id, text: liveText(live) + (live.background ? " (background)" : live.startedAt === null ? " (requested)" : "") } : row;
        })} />
      </ActivityRegion>}
    </>
  );
}

/** One step of a checklist after the work. Its name opens what was done for it. */
export function EndedStep({ step, reader }: { step: ChecklistStepView; reader: ReturnType<typeof useProcessReader> }) {
  const { item, process } = step;
  const isOpen = reader.groups.has(item.id);
  const canOpen = process.length > 0;
  return (
    <>
      <ChecklistRow state={item.status === "completed" ? "done" : undefined}>{canOpen ? (
        <span className="nc-step-name">
          <QuietLine onOpen={() => reader.toggleGroup(step)} expanded={isOpen}>{item.title}</QuietLine>
          <span />
        </span>
      ) : item.title}</ChecklistRow>
      {isOpen && canOpen && <div className="nc-step-work"><StepLines steps={reader.visible(process)} /></div>}
    </>
  );
}

/** The error as the agent's program wrote it, for a report or a search. */
export function RawFailure({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-1">
      <div className="nc-raw min-w-0"><StepLines steps={[{ text, code: true }]} /></div>
      <CopyText text={text} />
    </div>
  );
}

/** Work that stopped before it left anything else to show. The line opens the reason, where there is one. */
export function StoppedLine({ id, reason }: { id: string; reason: string }) {
  const [isOpen, toggle] = useOpened(id);
  return (
    <>
      <QuietLine {...(reason === "" ? {} : { onOpen: toggle, expanded: isOpen })}>It stopped</QuietLine>
      {reason !== "" && isOpen && <RawFailure text={reason} />}
    </>
  );
}

/** How long a piece of work took, close over its reply, and what was done in it. What the line opens stands between the two. */
export function WorkDone({ id, view, isStopped, failure, isOverText }: {
  id: string;
  view: Extract<TurnProgressView, { kind: "ended_summary" | "ended_expandable" }>;
  isStopped: boolean;
  failure: string | null;
  isOverText: boolean;
}) {
  const hasSteps = view.kind === "ended_expandable";
  const reader = useProcessReader(id, false, hasSteps ? view.unassigned : [], hasSteps ? view.steps : null);
  const mark = useWorkMark("done", reader.header);
  const unassigned = hasSteps ? reader.visible(view.unassigned) : [];
  const text = isStopped ? `Stopped after ${formatDuration(view.workedForMs)}` : workedFor(view.workedForMs);
  const canOpen = hasSteps || failure !== null;
  const isOpened = canOpen && reader.expanded;
  return (
    <>
      <div ref={mark} className={isOpened || isOverText ? "nc-over" : ""}>
        <QuietLine {...(canOpen ? {
          controls: reader.controls, expanded: reader.expanded, onOpen: reader.toggle, onKeyDown: reader.onKeyDown,
        } : {})}>{text}</QuietLine>
      </div>
      {isOpened && <ActivityRegion id={reader.controls} panel={reader.panel} onScroll={reader.onScroll} onKeyDown={reader.onKeyDown}>
        {hasSteps && view.steps?.map((step) => <EndedStep key={step.item.id} step={step} reader={reader} />)}
        {unassigned.length > 0 && <StepLines steps={unassigned} />}
        {failure !== null && <RawFailure text={failure} />}
      </ActivityRegion>}
    </>
  );
}

/** What runs now, under everything that the turn has so far: its checklist, then the one line that stays last. */
export function WorkNow({ id, view, line, steps, isUnderText }: { id: string; view: Extract<TurnProgressView, { kind: "running" }>; line: RunningLine | null; steps: readonly Message[]; isUnderText: boolean }) {
  const mark = useWorkMark("list");
  return (
    <>
      {view.steps && (
        <div ref={mark}>
          {view.steps.map(({ item }) => {
            const isNow = item.status === "in_progress" && line !== null;
            return <ChecklistRow key={item.id} state={item.status === "completed" ? "done" : isNow ? "now" : undefined}>{isNow ? item.activeTitle ?? item.title : item.title}</ChecklistRow>;
          })}
        </div>
      )}
      {line && <div className={view.steps || isUnderText ? "nc-near" : ""}><RunningNow id={id} line={line} steps={steps} /></div>}
    </>
  );
}
