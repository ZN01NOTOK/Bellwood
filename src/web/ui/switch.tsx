import type * as React from "react";
import { cn } from "../lib/utils.ts";
import { useMobileShell } from "../shell-layout.ts";
import { BusyIcon } from "./status-glyphs.tsx";

export function Switch({
  checked,
  onCheckedChange,
  variant = "default",
  className,
  ...props
}: Omit<React.ComponentProps<"button">, "onClick" | "role"> & { checked: boolean; onCheckedChange: (checked: boolean) => void; variant?: "default" | "settings" }) {
  const desktop = !useMobileShell();
  const settings = variant === "settings";
  const position = checked ? (settings ? "translate-x-3" : "translate-x-4") : "translate-x-0";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      data-slot="switch"
      className={cn(
        "switch-track touch-target relative inline-flex h-5 shrink-0 cursor-pointer items-center rounded-pill transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-border-focus focus-visible:outline-offset-1 disabled:cursor-not-allowed",
        settings ? "settings-switch w-8" : "w-9",
        desktop && "desktop-switch",
        checked ? "switch-track-on" : "switch-track-off",
        className,
      )}
      onClick={() => onCheckedChange(!checked)}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn("pointer-events-none block switch-thumb rounded-pill transition-transform duration-[var(--motion-press)] ease-out motion-reduce:transition-none", position)}
      >
        {desktop && (props["aria-busy"] === true || props["aria-busy"] === "true") && <BusyIcon className="size-full" stroke="var(--preferences-switch-press)" />}
      </span>
    </button>
  );
}

/** Target look. A busy switch shows the choice at once and takes no second click. */
export function TargetSwitch({ checked, onCheckedChange, busy = false, className, ...props }: Omit<React.ComponentProps<"button">, "onClick" | "role" | "type"> & {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  busy?: boolean;
}) {
  return (
    <button
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      className={cn("t-switch", className)}
      {...props}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => {
        if (!busy) onCheckedChange(!checked);
      }}
    >
      <span aria-hidden="true" className="t-switch-thumb" />
    </button>
  );
}
