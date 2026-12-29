import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { useMobileShell } from "../shell-layout.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import type { Icon } from "./icons.ts";
import { FileMark } from "./file-mark.tsx";
import { Loader } from "./loader.tsx";
import { useScrollArea } from "./scroll-area.ts";
import { StateMark, type TargetState } from "./status-glyphs.tsx";
import { ChevronDown, ChevronRight, ChevronUp, X } from "./target-icons.ts";
import { TruncatedText } from "./truncated-text.tsx";

export interface RowProps extends Omit<React.ComponentProps<"button">, "type" | "name" | "children"> {
  groupId?: number;
  name: string;
  state?: TargetState;
  icon?: Icon;
  /** At most one thing: a value, a badge or an icon. */
  end?: React.ReactNode;
  /** Icon buttons that show on hover or focus, and always on touch. They take the place of end. */
  actions?: React.ReactNode;
  selected?: boolean;
  /** The left column, where a selected row is lifted from the gray. */
  rail?: boolean;
  project?: "plain" | "with-device";
  /** Already over: gray text. */
  over?: boolean;
}

/** One line of any list. Without onClick it is only shown. */
export function Row({ name, groupId, state, icon: RowIcon, end, actions, selected = false, rail = false, project, over = false, disabled = false, className, onClick, ...props }: RowProps) {
  const phone = useMobileShell();
  const inside = (
    <>
      <span className="t-slot">{state ? <StateMark state={state} /> : RowIcon ? <RowIcon /> : null}</span>
      <TruncatedText className="t-row-name">{name}</TruncatedText>
      {end !== undefined && end !== null && <span className="t-row-end">{end}</span>}
    </>
  );
  return (
    <div
      className={cn("t-row", className)}
      data-phone={phone || undefined}
      data-selected={selected || undefined}
      data-rail={rail || undefined}
      data-project={project}
      data-over={over || undefined}
      data-needs-you={state === "needsYou" || undefined}
    >
      {onClick === undefined ? (
        <div className="t-row-main">{inside}</div>
      ) : (
        <button
          className="t-row-main"
          data-rise={groupId}
          aria-current={selected || undefined}
          {...props}
          type="button"
          aria-disabled={disabled || undefined}
          onClick={(event) => {
            if (!disabled) onClick(event);
          }}
        >
          {inside}
        </button>
      )}
      {actions && <div className="t-row-actions">{actions}</div>}
    </div>
  );
}

/** One line of a list that could not load. Its text lines up with the names of the rows around it, and the button follows the text. */
export function FailedRow({ name, onRetry, busy = false, flush = false }: {
  name: string;
  onRetry: () => void;
  /** It is being read again. The line stays until that has ended. */
  busy?: boolean;
  /** The text starts at the edge, where no rows stand around it. */
  flush?: boolean;
}) {
  return (
    <div className="t-failed" data-flush={flush || undefined}>
      <div className="t-failed-name"><Row name={name} /></div>
      <TargetButton size="small" busy={busy} onClick={onRetry}>Try again</TargetButton>
    </div>
  );
}

/** The line over a group. It folds the group, opens a page with all of it, or only names it. */
export function GroupTitle({ name, icon: TitleIcon, end, action, columns, open, onToggle, onOpen, controls, flush = false, small = false }: {
  name: string;
  icon?: Icon;
  end?: string;
  action?: React.ReactNode;
  /** The headings of a table under this title, over the columns of its settings rows. */
  columns?: readonly { id: string; label: string }[];
  open?: boolean;
  onToggle?: () => void;
  onOpen?: () => void;
  /** The id of what it folds. */
  controls?: string;
  /** No space above, for the first group in a view. */
  flush?: boolean;
  /** The left column, where the names of groups are smaller than those of the projects. */
  small?: boolean;
}) {
  const phone = useMobileShell();
  const inside = (
    <>
      <span className="t-group-label">
        {TitleIcon && <span className="t-slot"><TitleIcon /></span>}
        <TruncatedText>{name}</TruncatedText>
        {onToggle && <span className="t-group-turn"><ChevronDown /></span>}
        {!onToggle && onOpen && <span className="t-group-turn"><ChevronRight /></span>}
      </span>
      {end && <span className="t-group-end">{end}</span>}
    </>
  );
  const press = onToggle ?? onOpen;
  return (
    <div className="t-group" data-small={small || undefined} data-flush={flush || undefined} data-phone={phone || undefined}>
      {press ? (
        <button type="button" className="t-group-toggle" aria-expanded={onToggle ? open === true : undefined} aria-controls={controls} onClick={press}>{inside}</button>
      ) : (
        <div className="t-group-toggle">{inside}</div>
      )}
      {columns && <span className="t-group-columns">{columns.map((column) => <span key={column.id} id={column.id} className="t-group-column">{column.label}</span>)}</span>}
      {action}
    </div>
  );
}

/** A file as one button. reply is in a message, and attachment is on its way into one and can be removed. */
export function TargetFileCard({ kind = "reply", name, mime, onOpen, onRemove, busy = false, disabled = false }: {
  kind?: "reply" | "attachment";
  name: string;
  mime?: string;
  onOpen?: () => void;
  onRemove?: () => void;
  /** The loader stands in for the icon while the file uploads. */
  busy?: boolean;
  disabled?: boolean;
}) {
  const inside = <>{busy ? <Loader label="Uploading" /> : <FileMark name={name} mime={mime} />}<TruncatedText>{name}</TruncatedText></>;
  return (
    <span className="t-file" data-kind={kind}>
      {onOpen ? <button type="button" className="t-file-main" disabled={disabled} onClick={onOpen}>{inside}</button> : <span className="t-file-main" data-disabled={disabled || undefined}>{inside}</span>}
      {onRemove && <TargetIconButton size="tiny" quiet aria-label={`Remove ${name}`} disabled={disabled} onClick={onRemove}><X /></TargetIconButton>}
    </span>
  );
}

/** Light passes over the words, the same light as on the outgoing desktop. */
function RunningWords({ children }: { children: string }) {
  return (
    <span className="status-shimmer t-quiet-text">
      {children}
      <span className="status-shimmer-track" aria-hidden="true">
        <span className="status-shimmer-mask"><span className="status-shimmer-beam" data-text={children} /></span>
      </span>
    </span>
  );
}

/** One gray line in a conversation: what runs now with its time, how long a piece of work took, or a small piece of news. */
export function QuietLine({ children, working = false, time, onOpen, expanded, controls, onKeyDown }: {
  children: string;
  /** Work runs now, so light passes over the words. */
  working?: boolean;
  time?: string;
  onOpen?: () => void;
  /** The line folds the steps under it. Leave it out when it opens a panel. */
  expanded?: boolean;
  controls?: string;
  onKeyDown?: React.KeyboardEventHandler;
}) {
  const inside = (
    <span className="t-quiet-main" data-marked={working || undefined}>
      {working && <span className="t-slot"><StateMark state="working" /></span>}
      {working ? <RunningWords>{children}</RunningWords> : <TruncatedText className="t-quiet-text">{children}</TruncatedText>}
      {time && <span className="t-quiet-time">{time}</span>}
    </span>
  );
  if (!onOpen) return <div className="t-quiet">{inside}</div>;
  return (
    <button type="button" className="t-quiet" data-bare={working && expanded !== true ? "" : undefined} aria-expanded={expanded} aria-controls={expanded ? controls : undefined} onKeyDown={onKeyDown} onClick={onOpen}>
      {inside}
      {expanded === true ? <ChevronUp /> : !working && <ChevronRight />}
    </button>
  );
}

export function ActivityRegion({ id, panel, onScroll, onKeyDown, children }: {
  id: string | undefined;
  panel: React.Ref<HTMLDivElement>;
  onScroll: () => void;
  onKeyDown: React.KeyboardEventHandler;
  children: React.ReactNode;
}) {
  const scroll = useScrollArea(panel);
  return <div ref={scroll} className="t-activity" role="region" aria-label="Activity" id={id} tabIndex={0} onScroll={onScroll} onKeyDown={onKeyDown}>{children}</div>;
}

/** What a piece of work did, one gray line for each step, under the line that opened them. */
export function StepLines({ steps }: { steps: readonly { id?: number; text: string; code?: boolean }[] }) {
  return (
    <ul className="t-steps">
      {steps.map((step, i) => <li key={step.id ?? i} data-activity={step.id} className="t-step" data-code={step.code || undefined}>{step.text}</li>)}
    </ul>
  );
}

/** One step of a checklist. The owner keeps the order that it was given. */
export function ChecklistRow({ children, state }: {
  children: React.ReactNode;
  /** now is the step that the data marks while the work runs. Leave it out for a step that has not started. */
  state?: "done" | "now" | undefined;
}) {
  return <div className="t-check-row" aria-current={state === "now" ? "step" : undefined}><StateMark state={state === "done" ? "done" : "notDone"} /><span>{children}</span></div>;
}
