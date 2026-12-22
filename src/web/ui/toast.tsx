import { useEffect, useRef, useState } from "react";
import type * as React from "react";
import { TOAST_MS } from "../limits.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { Loader } from "./loader.tsx";
import type { StripAction } from "./strip.tsx";
import { X } from "./target-icons.ts";

/** Under the header, over the content, in the middle. The parent is positioned. */
export function ToastPlace({ children }: { children: React.ReactNode }) {
  return <div className="t-toast-place">{children}</div>;
}

/** error stays until you close it, done leaves by itself, and busy leaves when its work is over. */
export function Toast({ kind, children, action, onDismiss }: {
  kind: "error" | "done" | "busy";
  children: React.ReactNode;
  action?: StripAction;
  onDismiss?: () => void;
}) {
  const [held, setHeld] = useState(false);
  const dismiss = useRef(onDismiss);
  dismiss.current = onDismiss;
  useEffect(() => {
    if (kind !== "done" || held) return;
    const timer = setTimeout(() => dismiss.current?.(), TOAST_MS);
    return () => clearTimeout(timer);
  }, [kind, held]);
  const cross = kind === "error" && onDismiss !== undefined;
  return (
    <div
      role={kind === "error" ? "alert" : "status"}
      className="t-toast"
      data-ends={action || cross ? "" : undefined}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
    >
      <div className="t-toast-body">
        <span className="t-toast-text">
          {kind === "busy" ? <span className="t-toast-busy"><Loader size="button" label="Working" />{children}</span> : children}
        </span>
        {action && <TargetButton size="small" busy={action.busy ?? false} onClick={action.onClick}>{action.label}</TargetButton>}
      </div>
      {cross && <TargetIconButton quiet aria-label="Dismiss" onClick={onDismiss}><X /></TargetIconButton>}
    </div>
  );
}
