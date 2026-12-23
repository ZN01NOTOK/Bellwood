import type * as React from "react";
import { TargetButton } from "../../ui/button.tsx";
import { usePressGuard } from "../../use-press-guard.ts";

/** A button that comes up where another one was just pressed, so a second press there must not answer for the user. */
export function AnswerButton({ about, name, kind = "line", busy = false, off = false, buttonRef, onAnswer }: {
  /** What it answers. A new one starts its own half second without presses. */
  about: string;
  name: string;
  kind?: "main" | "line";
  busy?: boolean;
  off?: boolean;
  buttonRef?: React.Ref<HTMLButtonElement>;
  onAnswer: () => void;
}) {
  const press = usePressGuard(about)("answer", onAnswer, !busy && !off);
  return (
    <TargetButton
      ref={buttonRef}
      kind={kind}
      busy={busy}
      off={off}
      onPointerDown={press.onPointerDown}
      onPointerUp={press.onPointerUp}
      onPointerCancel={press.onPointerCancel}
      onKeyDown={press.onKeyDown}
      onKeyUp={press.onKeyUp}
      onBlur={press.onBlur}
      onClick={press.onClick}
    >
      {name}
    </TargetButton>
  );
}
