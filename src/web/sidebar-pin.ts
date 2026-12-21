import { useLayoutEffect, useRef, type FocusEvent, type MouseEvent, type PointerEvent } from "react";
import { conversationKey } from "./devices.ts";
import { PIN_REPEAT_MS } from "./limits.ts";
import type { SidebarRow } from "./sidebar.ts";

interface Guard {
  row: string;
  rect: DOMRect;
  type: string;
  until: number;
}

export function useSidebarPin(groups: readonly { key: string; active: SidebarRow[] }[]) {
  const ref = useRef<HTMLElement>(null);
  const focus = useRef<{ key: string; device: string; previous: Element } | null>(null);
  const guard = useRef<Guard | null>(null);
  const pointer = useRef({ type: "", blocked: false });
  const clear = () => { guard.current = null; };

  useLayoutEffect(() => {
    if (!focus.current || !ref.current) return;
    const { key, device, previous } = focus.current;
    if (previous.isConnected && !previous.hasAttribute("data-device-toggle")) return;
    focus.current = null;
    if (document.activeElement !== (previous.isConnected ? previous : document.body)) return;
    const row = ref.current.querySelector<HTMLElement>(`[data-pin-row="${key}"]`);
    if (row) {
      row.querySelector("button")?.focus();
      if (previous.hasAttribute("data-device-toggle") && row.closest('[aria-label="Pinned"]')) {
        row.querySelector<HTMLButtonElement>(".row-shortcuts button")?.focus();
      }
      return;
    }
    const hidden = groups.find(g => g.key === device)?.active.find(item => conversationKey(device, item.entry.id) === key);
    if (!hidden) return;
    const toggle = ref.current.querySelector<HTMLButtonElement>(`[data-device-toggle="${device}"]`);
    toggle?.focus();
    if (toggle && hidden.pinLocked) focus.current = { key, device, previous: toggle };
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
    if (!button || button.disabled || !row || !event.detail) return;
    focus.current = null;
    guard.current = {
      row: row.dataset.pinRow!, rect: button.getBoundingClientRect(), type: pointer.current.type,
      until: performance.now() + PIN_REPEAT_MS,
    };
  }

  return {
    ref, onPointerDownCapture, onClickCapture, onScrollCapture: clear,
    onFocusCapture: (event: FocusEvent) => {
      const row = event.target.closest<HTMLElement>("[data-pin-row]");
      if (row) focus.current = { key: row.dataset.pinRow!, device: row.dataset.device!, previous: event.target };
    },
    onBlurCapture: (event: FocusEvent) => {
      if (focus.current?.previous === event.target) focus.current = null;
    },
    onPointerLeave: (event: PointerEvent) => { if (event.pointerType !== "touch") clear(); },
  };
}
