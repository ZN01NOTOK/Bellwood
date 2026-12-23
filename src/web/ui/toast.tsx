import { useEffect, useRef, useState } from "react";
import type * as React from "react";
import { TOAST_MS } from "../limits.ts";
import { usePressGuard } from "../use-press-guard.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { Loader } from "./loader.tsx";
import type { StripAction } from "./strip.tsx";
import { X } from "./target-icons.ts";

/** Under the header, over the content, in the middle. The parent is positioned. */
export function ToastPlace({ children }: { children: React.ReactNode }) {
  return <div className="t-toast-place">{children}</div>;
}

interface ToastProps {
  /** Which notice this is: where it comes from and what happened. A new id is a new notice with its own time, and a press that began on the last one does nothing. */
  id: string;
  kind: "error" | "done" | "busy";
  children: React.ReactNode;
  action?: StripAction;
  onDismiss?: () => void;
}

/** error stays until you close it, done leaves by itself, and busy leaves when its work is over. */
export function Toast(props: ToastProps) {
  return <Notice key={props.id} {...props} />;
}

function Notice({ id, kind, children, action, onDismiss }: ToastProps) {
  const guard = usePressGuard(JSON.stringify([id, action?.label]), 0);
  const root = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  const [focused, setFocused] = useState(false);
  const held = over || focused;
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  const acts = action !== undefined;
  const cross = kind === "error" && onDismiss !== undefined;
  // A button that goes away with the focus sends no blur.
  useEffect(() => {
    if (focused && !root.current?.contains(document.activeElement)) setFocused(false);
  }, [focused, acts, cross]);
  useEffect(() => {
    if (kind !== "done" || held) return;
    const timer = setTimeout(() => dismiss.current?.(), TOAST_MS);
    return () => clearTimeout(timer);
  }, [kind, held]);
  return (
    <div
      ref={root}
      role={kind === "error" ? "alert" : "status"}
      className="t-toast"
      data-ends={action || cross ? "" : undefined}
      // React sends no enter to a notice that replaces another one under a resting mouse.
      onPointerOver={() => setOver(true)}
      onPointerLeave={() => setOver(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      <div className="t-toast-body">
        <span className="t-toast-text">
          {kind === "busy" ? <span className="t-toast-busy"><Loader size="button" label="Working" />{children}</span> : children}
        </span>
        {action && <TargetButton size="small" busy={action.busy ?? false} {...guard("action", action.onClick, action.busy !== true)}>{action.label}</TargetButton>}
      </div>
      {cross && <TargetIconButton quiet aria-label="Dismiss" {...guard("dismiss", onDismiss)}><X /></TargetIconButton>}
    </div>
  );
}
