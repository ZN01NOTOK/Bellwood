import { useLayoutEffect, useRef } from "react";
import type * as React from "react";
import { SETTLE_MS } from "./limits.ts";

interface Press {
  readonly action: string;
  readonly turn: number;
  readonly byKey: boolean;
  readonly counts: boolean;
}

type ButtonEvents = Pick<React.DOMAttributes<HTMLButtonElement>, "onPointerDown" | "onPointerCancel" | "onKeyDown" | "onKeyUp" | "onBlur" | "onClick">;

/**
 * Judges a press by the moment it began. `subject` names everything that a press answers, so a new subject starts its own SETTLE_MS.
 * Postcondition: `run` is called at most once for each press, and only when it began on this action, after the subject had settled, and ended on the same subject.
 */
export function usePressGuard(subject: string): (action: string, run: () => void, open?: boolean) => ButtonEvents {
  const since = useRef(Number.POSITIVE_INFINITY);
  const turn = useRef(0);
  const press = useRef<Press | null>(null);
  useLayoutEffect(() => {
    since.current = performance.now();
    turn.current++;
  }, [subject]);
  // The event can be older than now: a press that waited behind the change it was not meant for.
  const settledAt = (event: React.SyntheticEvent) => Math.min(event.timeStamp, performance.now()) - since.current >= SETTLE_MS;
  const forget = () => {
    press.current = null;
  };
  return (action, run, open = true) => {
    const begin = (event: React.SyntheticEvent, byKey: boolean) => {
      press.current = { action, turn: turn.current, byKey, counts: open && settledAt(event) };
    };
    return {
      onPointerDown: (event) => {
        if (event.button !== 0 || (event.pointerType === "touch" && !event.isPrimary)) forget();
        else begin(event, false);
      },
      onPointerCancel: forget,
      onKeyDown: (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        if (event.repeat) event.preventDefault();
        else begin(event, true);
      },
      onKeyUp: (event) => {
        // Space clicks on release, so a key that went down on another control must not click here.
        if (event.key === " " && !(press.current?.byKey && press.current.action === action)) event.preventDefault();
      },
      onBlur: () => {
        if (press.current?.byKey && press.current.action === action) forget();
      },
      onClick: (event) => {
        const began = press.current;
        forget();
        const isPointer = event.detail !== 0;
        // Assistive technology clicks without a key or a pointer, so its press begins here.
        const counts = began && (isPointer || began.byKey) ? began.counts && began.action === action && began.turn === turn.current : !isPointer && settledAt(event);
        if (open && counts) run();
      },
    };
  };
}
