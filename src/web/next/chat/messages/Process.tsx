import type { ReactNode } from "react";
import type { Message } from "../../../../shared/index.ts";
import { SECOND_TICK_MS } from "../../../limits.ts";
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

/** Closes a reply with its Copy, after what `line` says about the work. What the line opens goes under both. */
export function ReplyFoot({ line, copy, children }: { line?: ReactNode; copy?: string | undefined; children?: ReactNode }) {
  return (
    <div className="nc-parts">
      <TargetReplyFoot>{line}{copy !== undefined && <CopyText text={copy} />}</TargetReplyFoot>
      {children}
    </div>
  );
}

/** What the agent does now, with its time. It opens the steps so far. */
export function RunningNow({ id, line, steps }: { id: string; line: RunningLine; steps: readonly Message[] }) {
  const [isOpen, toggle] = useOpened(`${id}:now`);
  const now = useNow(SECOND_TICK_MS, line.startedAt === null ? line.retryAt : Infinity);
  const time = runningTimeAt(line, now);
  return (
    <ReplyFoot line={<QuietLine working={line.isWorking} {...(time === undefined ? {} : { time })} {...(steps.length > 0 ? { onOpen: toggle, expanded: isOpen } : {})}>{runningTextAt(line, now)}</QuietLine>}>
      {isOpen && steps.length > 0 && <StepLines steps={steps.map(stepLineOf)} />}
    </ReplyFoot>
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

/** How long a piece of work took, and what was done in it. */
export function EndedWork({ id, view, isStopped, failure, copy }: {
  id: string;
  view: Extract<TurnProgressView, { kind: "ended_summary" | "ended_expandable" }>;
  isStopped: boolean;
  failure: string | null;
  copy: string | undefined;
}) {
  const [isOpen, toggle] = useOpened(id);
  const hasSteps = view.kind === "ended_expandable";
  const text = isStopped ? `Stopped after ${formatDuration(view.workedForMs)}` : workedFor(view.workedForMs);
  if (!hasSteps && failure === null) return <ReplyFoot line={<QuietLine>{text}</QuietLine>} copy={copy} />;
  return (
    <ReplyFoot line={<QuietLine onOpen={toggle} expanded={isOpen}>{text}</QuietLine>} copy={copy}>
      {isOpen && hasSteps && view.steps && <div>{view.steps.map((step) => <EndedStep key={step.item.id} id={id} step={step} />)}</div>}
      {isOpen && hasSteps && !view.steps && <StepLines steps={view.unassigned.map(stepLineOf)} />}
      {isOpen && failure !== null && <RawFailure text={failure} />}
    </ReplyFoot>
  );
}

/** The checklist, the line under a reply and what it opens. `copy` is the whole reply, once it is done. */
export function TurnWork({ id, view, line, isStopped, failure, copy }: { id: string; view: TurnProgressView; line: RunningLine | null; isStopped: boolean; failure: string | null; copy: string | undefined }) {
  if (view.kind === "hidden") return copy === undefined ? null : <ReplyFoot copy={copy} />;
  if (view.kind !== "running") return <EndedWork id={id} view={view} isStopped={isStopped} failure={failure} copy={copy} />;
  return (
    <>
      {view.steps && (
        <div>
          {view.steps.map(({ item }) => {
            const isNow = item.status === "in_progress" && line !== null;
            return <ChecklistRow key={item.id} state={item.status === "completed" ? "done" : isNow ? "now" : undefined}>{isNow ? item.activeTitle ?? item.title : item.title}</ChecklistRow>;
          })}
        </div>
      )}
      {line && <RunningNow id={id} line={line} steps={view.activeProcess} />}
    </>
  );
}
