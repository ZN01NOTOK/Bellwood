import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { usePressGuard } from "../use-press-guard.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { X } from "./target-icons.ts";

export interface StripAction {
  label: string;
  onClick: () => void;
  busy?: boolean;
}

type StripControls =
  | {
      /** Which notice this is: where it comes from and what happened. A new id starts its own half second without presses. */
      id: string;
      action?: StripAction;
      onDismiss?: () => void;
    }
  | { id?: undefined; action?: undefined; onDismiss?: undefined };

/**
 * edge is the top of a message box or the space under a header, and settings is the space under the header of a Settings page.
 * window is under the title of a window, picker is over its buttons, and float is at the top of a floating window.
 */
type StripPlace = "edge" | "settings" | "window" | "picker" | "float";

/** One sentence that says what went wrong, at most one thing to do, and a cross. */
export function Strip({ id = "", children, action, onDismiss, place = "edge", news = false, large = false, className }: StripControls & {
  children: React.ReactNode;
  place?: StripPlace;
  /** It says something that is not an error. */
  news?: boolean;
  /** A full-height button, for a strip that stands alone. */
  large?: boolean;
  className?: string;
}) {
  const guard = usePressGuard(JSON.stringify([id, action?.label]));
  return (
    <div role={news ? "status" : "alert"} className={cn("t-strip", className)} data-place={place} data-cross={onDismiss ? "" : undefined}>
      <span className="t-strip-text">{children}</span>
      {action && (
        <span className="t-strip-actions">
          <TargetButton size={large ? "default" : "small"} busy={action.busy ?? false} {...guard("action", action.onClick, action.busy !== true)}>{action.label}</TargetButton>
        </span>
      )}
      {onDismiss && <span className="t-strip-cross"><TargetIconButton quiet aria-label="Dismiss" {...guard("dismiss", onDismiss)}><X /></TargetIconButton></span>}
    </div>
  );
}

/** A permission: one sentence, the way out and the exact verb. It has no cross and takes no press that began in its first half second. */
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
  const guard = usePressGuard(JSON.stringify([id, deny?.label, allow.label]));
  const busy = deny?.busy === true || allow.busy === true;
  const button = (name: "deny" | "allow", action: StripAction, kind: "line" | "main" | "stop") => (
    <TargetButton size="small" kind={kind} busy={action.busy ?? false} off={busy && action.busy !== true} {...guard(name, action.onClick, !busy)}>{action.label}</TargetButton>
  );
  return (
    <div role="group" aria-label="Permission" className={cn("t-strip", className)} data-place="edge">
      <span className="t-strip-text">{children}</span>
      <span className="t-strip-actions">
        {deny && button("deny", deny, "line")}
        {button("allow", allow, stops ? "stop" : deny ? "main" : "line")}
      </span>
    </div>
  );
}
