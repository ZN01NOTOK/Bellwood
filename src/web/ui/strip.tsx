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
  /** It cannot be chosen now, such as while something else runs, or Allow before all that it allows is known. */
  off?: boolean;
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
          <TargetButton size={large ? "default" : "small"} busy={action.busy ?? false} off={action.off ?? false} {...guard("action", action.onClick, !action.busy && !action.off)}>{action.label}</TargetButton>
        </span>
      )}
      {onDismiss && <span className="t-strip-cross"><TargetIconButton quiet aria-label="Dismiss" {...guard("dismiss", onDismiss)}><X /></TargetIconButton></span>}
    </div>
  );
}

export interface PermissionAnswers {
  /** Leave it out when there is only one thing to say. */
  deny?: StripAction | undefined;
  allow: StripAction;
}

/** The way out and the exact verb, once at a time. They take no press that began in the first half second of their subject. */
export function PermissionButtons({ subject, deny, allow, stops = false }: PermissionAnswers & { subject: string; stops?: boolean }) {
  const guard = usePressGuard(subject);
  const busy = deny?.busy === true || allow.busy === true;
  const button = (name: "deny" | "allow", action: StripAction, kind: "line" | "main" | "stop") => {
    const off = action.off === true || (busy && action.busy !== true);
    return <TargetButton size="small" kind={kind} busy={action.busy ?? false} off={off} {...guard(name, action.onClick, !busy && !off)}>{action.label}</TargetButton>;
  };
  return (
    <>
      {deny && button("deny", deny, "line")}
      {button("allow", allow, stops ? "stop" : deny ? "main" : "line")}
    </>
  );
}

/** A permission: one sentence, the way out and the exact verb. It has no cross and takes no press that began in its first half second. */
export function PermissionStrip({ id, children, failed = false, details, deny, allow, stops = false, takeFocus = false, className }: PermissionAnswers & {
  /** Which request this is. A new one starts its own half second. */
  id: string;
  children: React.ReactNode;
  /** The sentence says what went wrong instead of what is asked. */
  failed?: boolean;
  /** All that is asked for, where nothing else on the screen says it. */
  details?: string | undefined;
  /** The verb ends or deletes something. */
  stops?: boolean;
  /** You opened it yourself. One that arrives leaves the focus where you type. */
  takeFocus?: boolean;
  className?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const scroll = useScrollArea<HTMLSpanElement>();
  useTakeFocus(root, takeFocus);
  return (
    <div ref={root} role="group" aria-label="Permission" tabIndex={-1} className={cn("t-strip", className)} data-place="edge">
      <span className="t-strip-text">{failed ? <span role="alert">{children}</span> : children}</span>
      {details && <span ref={scroll} className="t-strip-details">{details}</span>}
      <span className="t-strip-actions">
        <PermissionButtons subject={JSON.stringify([id, deny?.label, allow.label])} allow={allow} stops={stops} deny={deny} />
      </span>
    </div>
  );
}
