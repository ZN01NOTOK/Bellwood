import type * as React from "react";
import { TargetButton } from "./button.tsx";
import type { Icon } from "./icons.ts";
import { Loader } from "./loader.tsx";
import { PermissionStrip, Strip, type StripAction } from "./strip.tsx";

/** Nothing here: one small icon and a few words. */
export function Empty({ icon: EmptyIcon, children, action }: { icon?: Icon; children: React.ReactNode; action?: StripAction }) {
  return <Middle icon={EmptyIcon} action={action}>{children}</Middle>;
}

/** A view that could not load, in its center. */
export function LoadFailed({ children, onRetry, busy = false }: { children: React.ReactNode; onRetry?: () => void; busy?: boolean }) {
  return <Middle failed action={onRetry && { label: "Try again", onClick: onRetry, busy }}>{children}</Middle>;
}

/** The part of a view that is not known yet. Only this part waits, fails and is asked for again, and what is known stands around it. */
export function Unread({ failed, onRetry, busy = false }: {
  /** Why it could not be read, or null while it is on its way. */
  failed: React.ReactNode;
  /** Left out when another try cannot change the answer. */
  onRetry?: (() => void) | undefined;
  busy?: boolean;
}) {
  return <div className="t-unread">{failed ? <LoadFailed busy={busy} {...(onRetry ? { onRetry } : {})}>{failed}</LoadFailed> : <Loader size="page" />}</div>;
}

function Middle({ icon: MiddleIcon, children, action, failed = false }: { icon?: Icon | undefined; children: React.ReactNode; action?: StripAction | undefined; failed?: boolean }) {
  return (
    <div className="t-empty" role={failed ? "alert" : "status"} data-failed={failed || undefined}>
      {MiddleIcon && <span className="t-empty-icon"><MiddleIcon /></span>}
      <span className="t-empty-text">{children}</span>
      {action && <span className="t-empty-action"><TargetButton busy={action.busy ?? false} off={action.off ?? false} onClick={action.onClick}>{action.label}</TargetButton></span>}
    </div>
  );
}

/** In place of the message box when there is nothing to write to. With out it asks, and stops makes the verb ink. */
export function EndBar({ id, children, action, out, stops = false }: {
  /** What it is about, such as the conversation and why it ended. */
  id: string;
  children: React.ReactNode;
  action?: StripAction;
  out?: StripAction;
  stops?: boolean;
}) {
  return (
    <div className="t-end-bar">
      {out && action ? (
        <PermissionStrip id={id} deny={out} allow={action} stops={stops}>{children}</PermissionStrip>
      ) : (
        <Strip id={id} news large {...(action ? { action } : {})}>{children}</Strip>
      )}
    </div>
  );
}
