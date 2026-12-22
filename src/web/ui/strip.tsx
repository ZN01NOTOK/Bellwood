import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { useSettled } from "../use-settled.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { X } from "./target-icons.ts";

export interface StripAction {
  label: string;
  onClick: () => void;
  busy?: boolean;
}

/** edge is the top of a message box or the space under a header. window is under the title of a window, picker is over its buttons. */
type StripPlace = "edge" | "window" | "picker";

/** One sentence that says what went wrong, at most one thing to do, and a cross. */
export function Strip({ children, action, onDismiss, place = "edge", role = "alert", large = false, className }: {
  children: React.ReactNode;
  action?: StripAction;
  onDismiss?: () => void;
  place?: StripPlace;
  /** status is for news that is not an error. */
  role?: "alert" | "status";
  /** A full-height button, for a strip that stands alone. */
  large?: boolean;
  className?: string;
}) {
  return (
    <div role={role} className={cn("t-strip", className)} data-place={place} data-cross={onDismiss ? "" : undefined}>
      <span className="t-strip-text">{children}</span>
      {action && (
        <span className="t-strip-actions">
          <TargetButton size={large ? "default" : "small"} busy={action.busy ?? false} onClick={action.onClick}>{action.label}</TargetButton>
        </span>
      )}
      {onDismiss && <span className="t-strip-cross"><TargetIconButton quiet aria-label="Dismiss" onClick={onDismiss}><X /></TargetIconButton></span>}
    </div>
  );
}

/** A permission: one sentence, the way out and the exact verb. It has no cross and takes no click in its first half second. */
export function PermissionStrip({ id, children, deny, allow, stops = false, className }: {
  /** Which request this is. A new one starts its own half second. */
  id: string;
  children: React.ReactNode;
  /** Leave it out when there is only one thing to say. */
  deny?: StripAction;
  allow: StripAction;
  /** The verb ends or deletes something. */
  stops?: boolean;
  className?: string;
}) {
  const settled = useSettled(id);
  const busy = deny?.busy === true || allow.busy === true;
  const press = (action: StripAction) => () => {
    if (settled()) action.onClick();
  };
  const button = (action: StripAction, kind: "line" | "main" | "stop") => (
    <TargetButton size="small" kind={kind} busy={action.busy ?? false} off={busy && action.busy !== true} onClick={press(action)}>{action.label}</TargetButton>
  );
  return (
    <div role="group" aria-label="Permission" className={cn("t-strip", className)} data-place="edge">
      <span className="t-strip-text">{children}</span>
      <span className="t-strip-actions">
        {deny && button(deny, "line")}
        {button(allow, stops ? "stop" : deny ? "main" : "line")}
      </span>
    </div>
  );
}
