import { useLayoutEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { PIN_REPEAT_MS } from "./limits.ts";

interface Guard {
  row: string;
  rect: DOMRect;
  type: string;
  until: number;
}

export function useSidebarPin() {
  const ref = useRef<HTMLElement>(null);
  const focus = useRef<{ key: string; device: string; previous?: HTMLButtonElement } | null>(null);
  const guard = useRef<Guard | null>(null);
  const pointer = useRef({ type: "", blocked: false });
  const clear = () => { guard.current = null; };

  useLayoutEffect(() => {
    if (!focus.current || !ref.current) return;
    const { key, device, previous } = focus.current;
    focus.current = null;
    if (previous && document.activeElement !== previous && (previous.isConnected || document.activeElement !== document.body)) return;
    const row = ref.current.querySelector<HTMLElement>(`[data-pin-row="${key}"]`);
    const toggle = ref.current.querySelector<HTMLButtonElement>(`[data-device-toggle="${device}"]`);
    const target = row?.querySelector("button") ?? toggle;
    target?.focus();
    if (target && row?.querySelector(".row-shortcuts button:disabled")) focus.current = { key, device, previous: target };
  });

  function onPointerDownCapture(event: PointerEvent<HTMLElement>) {
    focus.current = null;
    const { pointerType: type, clientX: x, clientY: y } = event;
    pointer.current = { type, blocked: false };
    const last = guard.current;
    if (!last || last.type !== type || event.button !== 0) return;
    const { left, right, top, bottom } = last.rect;
    if (performance.now() > last.until || x < left || x >= right || y < top || y >= bottom) return clear();
    const button = (event.target as Element).closest("button");
    if (!button || button.closest<HTMLElement>("[data-pin-row]")?.dataset.pinRow === last.row) return;
    pointer.current.blocked = true;
    event.preventDefault();
    event.stopPropagation();
  }

  function onClickCapture(event: MouseEvent<HTMLElement>) {
    if (event.detail && pointer.current.blocked) {
      pointer.current.blocked = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const button = (event.target as Element).closest<HTMLButtonElement>(".row-shortcuts button");
    const row = button?.closest<HTMLElement>("[data-pin-row]");
    if (!button || button.disabled || !row) return;
    if (!event.detail) {
      focus.current = { key: row.dataset.pinRow!, device: row.dataset.device! };
      return;
    }
    guard.current = {
      row: row.dataset.pinRow!, rect: button.getBoundingClientRect(), type: pointer.current.type,
      until: performance.now() + PIN_REPEAT_MS,
    };
  }

  return {
    ref, onPointerDownCapture, onClickCapture, onScrollCapture: clear,
    onPointerLeave: (event: PointerEvent) => { if (event.pointerType !== "touch") clear(); },
  };
}
