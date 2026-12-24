import { useRef } from "react";
import type * as React from "react";
import { useMobileShell } from "../shell-layout.ts";
import { TargetButton, TargetIconButton } from "./button.tsx";
import { TargetWindow } from "./dialog.tsx";
import { TargetInput, TargetTextarea } from "./input.tsx";
import { useScrollArea } from "./scroll-area.ts";
import { Strip, type StripAction } from "./strip.tsx";
import { TargetSwitch } from "./switch.tsx";
import { X } from "./target-icons.ts";
import { TruncatedText } from "./truncated-text.tsx";

/** A window that creates something: its name, one line for each field, a row of chips and the verb. Enter in a line creates it. */
export function FormDialog({ open, title, children, chips, verb = "Create", ready, busy = false, closeWhileBusy = false, error, errorAction, onSubmit, onClose }: {
  open: boolean;
  title: string;
  /** FormLine for each field. */
  children: React.ReactNode;
  chips?: React.ReactNode;
  verb?: string;
  /** Everything that is needed is filled in. */
  ready: boolean;
  busy?: boolean;
  /** Closing leaves the request running without navigating when it finishes. */
  closeWhileBusy?: boolean;
  error?: string | null;
  errorAction?: StripAction;
  onSubmit: () => void;
  onClose: () => void;
}) {
  const phone = useMobileShell();
  const locked = busy && !closeWhileBusy;
  const lines = useRef<HTMLFieldSetElement>(null);
  const scroll = useScrollArea(lines);
  const submit = () => {
    if (ready && !busy) onSubmit();
  };
  // A sandboxed frame blocks form submission, so Enter is read here instead of from a form.
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    const line = event.target instanceof HTMLInputElement;
    const box = event.target instanceof HTMLTextAreaElement && (event.metaKey || event.ctrlKey);
    if (!line && !box) return;
    event.preventDefault();
    submit();
  };
  return (
    <TargetWindow open={open} onClose={onClose} label={title} width="form" locked={locked} firstFocus={() => lines.current?.querySelector("input, textarea")}>
      <header className="t-form-head">
        <h2 className="t-form-title" aria-hidden="true"><TruncatedText>{title}</TruncatedText></h2>
        <TargetIconButton quiet aria-label="Close" disabled={locked} onClick={onClose}><X /></TargetIconButton>
      </header>
      {error && <Strip id={error} action={errorAction} place="window">{error}</Strip>}
      <fieldset ref={scroll} className="t-form" disabled={busy} data-busy={busy || undefined} onKeyDown={onKeyDown}>{children}</fieldset>
      <div className="t-form-foot">
        <fieldset className="t-form-chips" disabled={busy}>{chips}</fieldset>
        <span className="t-form-go"><TargetButton kind="main" size={phone ? "wide" : "default"} busy={busy} off={!ready} onClick={submit}>{verb}</TargetButton></span>
      </div>
    </TargetWindow>
  );
}

/** One line of a form: what it is on the left, what you write on the right. tall is for more than one line of text. */
export function FormLine({ label, tall = false, framed = false, ...props }: { label: string; tall?: boolean; framed?: boolean } & Omit<React.ComponentProps<"input"> & React.ComponentProps<"textarea">, "ref">) {
  return (
    <label className="t-form-row" data-framed={framed || undefined}>
      <span className="t-form-label">{label}</span>
      {tall ? <TargetTextarea {...props} /> : <TargetInput {...props} />}
    </label>
  );
}

export function FormSwitch({ label, checked, onCheckedChange }: { label: string; checked: boolean; onCheckedChange: (checked: boolean) => void }) {
  return (
    <label className="t-form-row" data-toggle="">
      <span>{label}</span>
      <TargetSwitch aria-label={label} checked={checked} onCheckedChange={onCheckedChange} />
    </label>
  );
}
