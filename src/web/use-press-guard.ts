import { useLayoutEffect, useRef } from "react";
import type * as React from "react";
import { MAX_PENDING_POINTERS, SETTLE_MS } from "./limits.ts";

interface Press {
  readonly action: string;
  readonly counts: boolean;
}

type ButtonEvents = Pick<React.DOMAttributes<HTMLButtonElement>, "onPointerDown" | "onPointerUp" | "onPointerCancel" | "onKeyDown" | "onKeyUp" | "onBlur" | "onClick">;

function pointerPresses() {
  const pending = new Map<number, Press>();
  // Some browsers send a MouseEvent without a pointerId after pointerup.
  let fallback: number | undefined;
  function cancel(id: number) {
    pending.delete(id);
    if (fallback === id) fallback = undefined;
  }
  return {
    cancel,
    begin(id: number, press: Press) {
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
      const id = "pointerId" in event && typeof event.pointerId === "number" ? event.pointerId : fallback;
      if (id === undefined) return;
      const press = pending.get(id);
      cancel(id);
      return press;
    },
  };
}

export function usePressGuard(subject: string): (action: string, run: () => void, open?: boolean) => ButtonEvents {
  const since = useRef(Number.POSITIVE_INFINITY);
  const pointers = useRef<ReturnType<typeof pointerPresses> | null>(null);
  const key = useRef<(Press & { key: string }) | null>(null);
  useLayoutEffect(() => {
    since.current = performance.now();
    pointers.current = null;
    if (key.current) key.current = { ...key.current, counts: false };
  }, [subject]);
  // The event can be older than now: a press that waited behind the change it was not meant for.
  const settledAt = (event: React.SyntheticEvent) => Math.min(event.timeStamp, performance.now()) - since.current >= SETTLE_MS;
  return (action, run, open = true) => ({
    onPointerDown: (event) => {
      const active = pointers.current ??= pointerPresses();
      if (event.button !== 0 || (event.pointerType === "touch" && !event.isPrimary)) active.cancel(event.pointerId);
      else active.begin(event.pointerId, { action, counts: open && settledAt(event) });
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
