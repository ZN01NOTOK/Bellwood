import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { useMobileShell } from "../shell-layout.ts";
import type { Icon } from "./icons.ts";
import { StateMark, type TargetState } from "./status-glyphs.tsx";
import { ChevronDown, ChevronRight } from "./target-icons.ts";

export interface RowProps extends Omit<React.ComponentProps<"button">, "type" | "name" | "children"> {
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
  /** Already over: gray text. */
  over?: boolean;
}

/** One line of any list. Without onClick it is only shown. */
export function Row({ name, state, icon: RowIcon, end, actions, selected = false, rail = false, over = false, disabled = false, className, onClick, ...props }: RowProps) {
  const phone = useMobileShell();
  const inside = (
    <>
      <span className="t-slot">{state ? <StateMark state={state} /> : RowIcon ? <RowIcon /> : null}</span>
      <span className="t-row-name" title={name}>{name}</span>
      {end !== undefined && end !== null && <span className="t-row-end">{end}</span>}
    </>
  );
  return (
    <div
      className={cn("t-row", className)}
      data-phone={phone || undefined}
      data-selected={selected || undefined}
      data-rail={rail || undefined}
      data-over={over || undefined}
      data-needs-you={state === "needsYou" || undefined}
    >
      {onClick === undefined ? (
        <div className="t-row-main">{inside}</div>
      ) : (
        <button
          className="t-row-main"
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

/** The gray line over a group. It folds the group, opens a page with all of it, or only names it. */
export function GroupTitle({ name, icon: TitleIcon, end, action, open, onToggle, onOpen, flush = false }: {
  name: string;
  icon?: Icon;
  end?: string;
  action?: React.ReactNode;
  open?: boolean;
  onToggle?: () => void;
  onOpen?: () => void;
  /** No space above, for the first group in a view. */
  flush?: boolean;
}) {
  const phone = useMobileShell();
  const inside = (
    <>
      {TitleIcon && <span className="t-slot"><TitleIcon /></span>}
      <span className="t-group-name" title={name}>{name}</span>
      {onToggle && <span className="t-group-turn"><ChevronDown /></span>}
      {!onToggle && onOpen && <span className="t-group-turn"><ChevronRight /></span>}
      {end && <span className="t-group-end">{end}</span>}
    </>
  );
  const press = onToggle ?? onOpen;
  return (
    <div className="t-group" data-flush={flush || undefined} data-phone={phone || undefined}>
      {press ? (
        <button type="button" className="t-group-toggle" aria-expanded={onToggle ? open === true : undefined} onClick={press}>{inside}</button>
      ) : (
        <div className="t-group-toggle">{inside}</div>
      )}
      {action}
    </div>
  );
}
