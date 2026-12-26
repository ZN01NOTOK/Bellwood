import { useLayoutEffect, useRef } from "react";
import type * as React from "react";
import { MAX_PENDING_POINTERS, SETTLE_MS } from "./limits.ts";
import { trackTouchClick } from "./touch-click.ts";

interface Press {
  readonly action: string;
  readonly counts: boolean;
}

export type ButtonEvents = Pick<React.DOMAttributes<HTMLButtonElement>, "onPointerDown" | "onPointerUp" | "onPointerCancel" | "onKeyDown" | "onKeyUp" | "onBlur" | "onClick">;

function pointerPresses() {
  const pending = new Map<number, Press>();
  const taps = new WeakMap<MouseEvent, Press>();
  let stopTouch: (() => void) | undefined;
  // Some browsers send a MouseEvent without a pointerId after pointerup.
  let fallback: number | undefined;
  function cancel(id: number) {
    pending.delete(id);
    if (fallback === id) fallback = undefined;
  }
  return {
    cancel,
    dispose: () => stopTouch?.(),
    begin(event: PointerEvent, press: Press) {
      const id = event.pointerId;
      stopTouch?.();
      if (event.isTrusted && event.pointerType === "touch") {
        stopTouch = trackTouchClick(event, (click) => {
          if (pending.get(id) !== press) return;
          cancel(id);
          taps.set(click, press);
        });
      }
      pending.delete(id);
      fallback = pending.size === 0 ? id : undefined;
      // Releasing outside the control can leave a down without a click or cancel.
      if (pending.size >= MAX_PENDING_POINTERS) pending.delete(pending.keys().next().value!);
      pending.set(id, press);
    },
    release(id: number) {
      fallback = id;
    },
    take(event: MouseEvent) {
      const tap = taps.get(event);
      if (tap) {
        taps.delete(event);
        return event.isTrusted ? tap : undefined;
      }
      const id = "pointerId" in event && typeof event.pointerId === "number" ? event.pointerId : fallback;
      if (id === undefined) return;
      const press = pending.get(id);
      cancel(id);
      return press;
    },
  };
}

/** Whether an event came after this subject had stood still for long enough. */
export function useSettled(subject: string, settle = SETTLE_MS): (event: Pick<React.SyntheticEvent, "timeStamp">) => boolean {
  const since = useRef(Number.POSITIVE_INFINITY);
  useLayoutEffect(() => {
    since.current = performance.now();
  }, [subject]);
  // The event can be older than now: a press that waited behind the change it was not meant for.
  return (event) => Math.min(event.timeStamp, performance.now()) - since.current >= settle;
}

export function usePressGuard(subject: string, settle = SETTLE_MS): (action: string, run: () => void, open?: boolean) => ButtonEvents {
  const settledAt = useSettled(subject, settle);
  const pointers = useRef<ReturnType<typeof pointerPresses> | null>(null);
  const key = useRef<(Press & { key: string }) | null>(null);
  useLayoutEffect(() => {
    pointers.current = null;
    if (key.current) key.current = { ...key.current, counts: false };
    return () => pointers.current?.dispose();
  }, [subject]);
  return (action, run, open = true) => ({
    onPointerDown: (event) => {
      const active = pointers.current ??= pointerPresses();
      if (event.button !== 0 || (event.pointerType === "touch" && !event.isPrimary)) active.cancel(event.pointerId);
      else active.begin(event.nativeEvent, { action, counts: open && settledAt(event) });
    },
    onPointerUp: (event) => pointers.current?.release(event.pointerId),
    onPointerCancel: (event) => pointers.current?.cancel(event.pointerId),
    onKeyDown: (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.repeat) event.preventDefault();
      else key.current = { action, key: event.key, counts: open && settledAt(event) };
    },
    onKeyUp: (event) => {
      if (event.key === " " && (key.current?.key !== " " || key.current.action !== action)) event.preventDefault();
    },
    onBlur: () => {
      if (key.current?.action === action) key.current = null;
    },
    onClick: (event) => {
      const native = event.nativeEvent;
      if (event.detail !== 0 || ("pointerType" in native && native.pointerType)) {
        const press = pointers.current?.take(native);
        if (open && press?.counts && press.action === action) run();
        return;
      }
      const press = key.current;
      key.current = null;
      // Assistive technology can activate a button without a preceding key or pointer.
      if (open && (press ? press.counts && press.action === action : settledAt(event))) run();
    },
  });
}

type ScopeEvents = Pick<React.DOMAttributes<HTMLElement>, "onPointerDownCapture" | "onPointerUpCapture" | "onPointerCancelCapture" | "onKeyDownCapture" | "onKeyUpCapture" | "onBlurCapture" | "onClickCapture">;

/** The same guard, without the wait, for every control inside one element. A new key is not enough: a finger that was down on the old control clicks the new one. */
export function usePressScope(subject: string): ScopeEvents {
  const guard = usePressGuard(subject, 0);
  const counts = useRef(false);
  const press = guard("", () => {
    counts.current = true;
  });
  return {
    onPointerDownCapture: press.onPointerDown,
    onPointerUpCapture: press.onPointerUp,
    onPointerCancelCapture: press.onPointerCancel,
    onKeyDownCapture: (event) => {
      // Text repeats while a key is down.
      if (!(event.target instanceof HTMLInputElement)) press.onKeyDown?.(event as React.KeyboardEvent<HTMLButtonElement>);
    },
    onKeyUpCapture: press.onKeyUp,
    onBlurCapture: press.onBlur,
    onClickCapture: (event) => {
      counts.current = false;
      press.onClick?.(event as React.MouseEvent<HTMLButtonElement>);
      if (counts.current) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

/** Keeps a floating window open when what would close it began before this subject: a press outside that is still held, or a held Escape. */
export function useDismissGuard(subject: string): (event: Event) => void {
  const since = useRef(0);
  useLayoutEffect(() => {
    since.current = performance.now();
  }, [subject]);
  return (event) => {
    // Radix closes on the release, with the event that began the press inside its own.
    const began: Event = event instanceof CustomEvent ? event.detail.originalEvent : event;
    if (began.timeStamp < since.current || (began instanceof KeyboardEvent && began.repeat)) event.preventDefault();
  };
}
