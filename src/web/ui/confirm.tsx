import { useRef } from "react";
import type * as React from "react";
import { useMobileShell } from "../shell-layout.ts";
import { TargetButton } from "./button.tsx";
import { TargetWindow } from "./dialog.tsx";
import { TargetSwitch } from "./switch.tsx";

/** One short paragraph, the way out and the exact verb. The focus starts on the way out. */
export function Confirm({ open, children, verb, out = "Cancel", stops = true, busy = false, error, option, onConfirm, onClose }: {
  open: boolean;
  children: React.ReactNode;
  /** Exactly what happens, such as Archive or Delete. */
  verb: string;
  out?: string;
  /** Ink for what stops, deletes, ends or archives. Otherwise blue. */
  stops?: boolean;
  busy?: boolean;
  /** One sentence that takes the place of the paragraph. The verb becomes Try again and the way out becomes Close. */
  error?: string | null;
  /** One more choice that goes with the action. */
  option?: { label: string; checked: boolean; onChange: (checked: boolean) => void };
  onConfirm: () => void;
  onClose: () => void;
}) {
  const wayOut = useRef<HTMLButtonElement>(null);
  const size = useMobileShell() ? "wide" : "default";
  const failed = error != null && error !== "" && !busy;
  return (
    <TargetWindow open={open} onClose={onClose} label={verb} alert locked={busy} firstFocus={() => wayOut.current}>
      <div className="t-confirm">
        <p className="t-confirm-text" role={failed ? "alert" : undefined}>{failed ? error : children}</p>
        {option && !failed && (
          <div className="t-confirm-extra">
            <span className="t-confirm-extra-label">{option.label}</span>
            <TargetSwitch aria-label={option.label} checked={option.checked} busy={busy} onCheckedChange={option.onChange} />
          </div>
        )}
        <div className="t-confirm-actions">
          <TargetButton ref={wayOut} size={size} off={busy} onClick={onClose}>{failed ? "Close" : out}</TargetButton>
          <TargetButton kind={stops ? "stop" : "main"} size={size} busy={busy} onClick={onConfirm}>{failed ? "Try again" : verb}</TargetButton>
        </div>
      </div>
    </TargetWindow>
  );
}
