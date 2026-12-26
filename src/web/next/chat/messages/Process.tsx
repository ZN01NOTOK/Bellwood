import type { Message } from "../../../../shared/index.ts";
import { SECOND_TICK_MS } from "../../../limits.ts";
import { useWorkMark } from "../../../reply-play/glide.ts";
import { formatDuration, workedFor } from "../../../step-labels.ts";
import type { ChecklistStepView, TurnProgressView } from "../../../turn-progress.ts";
import { TargetReplyFoot } from "../../../ui/prose.tsx";
import { ChecklistRow, QuietLine, StepLines } from "../../../ui/row.tsx";
import { useNow } from "../../../useNow.ts";
import { useOpened } from "./chat-acts.ts";
import { CopyText } from "./CopyText.tsx";
import { runningTextAt, runningTimeAt } from "./running-line.ts";
import type { RunningLine } from "./running-line.ts";
import { stepLineOf } from "./steps.ts";

/** What the agent does now, with its time. The steps so far open over it, so that it stays the last line. */
export function RunningNow({ id, line, steps }: { id: string; line: RunningLine; steps: readonly Message[] }) {
  const [isOpen, toggle] = useOpened(`${id}:now`);
  const now = useNow(SECOND_TICK_MS, line.startedAt === null ? line.retryAt : Infinity);
  const time = runningTimeAt(line, now);
  const mark = useWorkMark("now");
  return (
    <>
      {isOpen && steps.length > 0 && <div className="nc-steps"><StepLines steps={steps.map(stepLineOf)} /></div>}
      <div ref={mark}>
        <TargetReplyFoot>
          <QuietLine working={line.isWorking} {...(time === undefined ? {} : { time })} {...(steps.length > 0 ? { onOpen: toggle, expanded: isOpen } : {})}>{runningTextAt(line, now)}</QuietLine>
        </TargetReplyFoot>
      </div>
    </>
  );
}

/** One step of a checklist after the work. Its name opens what was done for it. */
export function EndedStep({ id, step }: { id: string; step: ChecklistStepView }) {
  const { item, process } = step;
  const [isOpen, toggle] = useOpened(`${id}:step:${item.id}`);
  const canOpen = process.length > 0;
  return (
    <>
      <ChecklistRow state={item.status === "completed" ? "done" : undefined}>{canOpen ? (
        <span className="nc-step-name">
          <QuietLine onOpen={toggle} expanded={isOpen}>{item.title}</QuietLine>
          <span />
        </span>
      ) : item.title}</ChecklistRow>
      {isOpen && canOpen && <div className="nc-step-work"><StepLines steps={process.map(stepLineOf)} /></div>}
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
  const [isOpen, toggle] = useOpened(id);
  const mark = useWorkMark("done");
  const hasSteps = view.kind === "ended_expandable";
  const text = isStopped ? `Stopped after ${formatDuration(view.workedForMs)}` : workedFor(view.workedForMs);
  const canOpen = hasSteps || failure !== null;
  const isOpened = canOpen && isOpen;
  return (
    <>
      <div ref={mark} className={isOpened || isOverText ? "nc-over" : ""}><QuietLine {...(canOpen ? { onOpen: toggle, expanded: isOpen } : {})}>{text}</QuietLine></div>
      {isOpened && hasSteps && view.steps && <div>{view.steps.map((step) => <EndedStep key={step.item.id} id={id} step={step} />)}</div>}
      {isOpened && hasSteps && !view.steps && <div className="nc-raw"><StepLines steps={view.unassigned.map(stepLineOf)} /></div>}
      {isOpened && failure !== null && <RawFailure text={failure} />}
    </>
  );
}

/** What runs now, under everything that the turn has so far: its checklist, then the one line that stays last. */
export function WorkNow({ id, view, line, isUnderText }: { id: string; view: Extract<TurnProgressView, { kind: "running" }>; line: RunningLine | null; isUnderText: boolean }) {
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
      {line && <div className={view.steps || isUnderText ? "nc-near" : ""}><RunningNow id={id} line={line} steps={view.activeProcess} /></div>}
    </>
  );
}
