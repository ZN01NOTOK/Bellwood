import { useRef } from "react";
import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { usePressGuard } from "../use-press-guard.ts";
import { useTakeFocus } from "../use-take-focus.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { useScrollArea } from "./scroll-area.ts";
import { X } from "./target-icons.ts";

export interface StripAction {
  label: string;
  onClick: () => void;
  busy?: boolean;
}

/** `off` is for one that cannot be chosen yet, such as Allow before all that it allows is known. */
type PermissionAction = StripAction & { off?: boolean };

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
export function PermissionStrip({ id, children, details, deny, allow, stops = false, takeFocus = false, className }: {
  /** Which request this is. A new one starts its own half second. */
  id: string;
  children: React.ReactNode;
  /** All that is asked for, where nothing else on the screen says it. */
  details?: string | undefined;
  /** Leave it out when there is only one thing to say. */
  deny?: PermissionAction;
  allow: PermissionAction;
  /** The verb ends or deletes something. */
  stops?: boolean;
  /** You opened it yourself. One that arrives leaves the focus where you type. */
  takeFocus?: boolean;
  className?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const scroll = useScrollArea<HTMLSpanElement>();
  const guard = usePressGuard(JSON.stringify([id, deny?.label, allow.label]));
  useTakeFocus(root, takeFocus);
  const busy = deny?.busy === true || allow.busy === true;
  const button = (name: "deny" | "allow", action: PermissionAction, kind: "line" | "main" | "stop") => {
    const off = action.off === true || (busy && action.busy !== true);
    return <TargetButton size="small" kind={kind} busy={action.busy ?? false} off={off} {...guard(name, action.onClick, !busy && !off)}>{action.label}</TargetButton>;
  };
  return (
    <div ref={root} role="group" aria-label="Permission" tabIndex={-1} className={cn("t-strip", className)} data-place="edge">
      <span className="t-strip-text">{children}</span>
      {details && <span ref={scroll} className="t-strip-details">{details}</span>}
      <span className="t-strip-actions">
        {deny && button("deny", deny, "line")}
        {button("allow", allow, stops ? "stop" : deny ? "main" : "line")}
      </span>
    </div>
  );
}
