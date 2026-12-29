import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { conversationKey } from "./devices.ts";
import { PIN_REPEAT_MS } from "./limits.ts";
import type { SidebarRow } from "./sidebar.ts";

interface Guard {
  row: string;
  rect: DOMRect;
  type: string;
  until: number;
}

type Groups = readonly { key: string; active: SidebarRow[] }[];
type PinRow = { node: HTMLElement; device: string; key: string; pinned: boolean };
type Registry = { rows: Map<string, PinRow>; headings: Map<string, HTMLElement> };
type Press = Pick<MouseEvent, "target" | "detail" | "preventDefault" | "stopPropagation">;
type Down = Press & Pick<PointerEvent, "pointerType" | "clientX" | "clientY" | "button">;

function rowOf(target: Element, registry?: Registry) {
  if (registry) {
    const node = target.closest("li");
    for (const row of registry.rows.values()) if (row.node === node) return row;
    return undefined;
  }
  const node = target.closest<HTMLElement>("[data-pin-row]");
  return node && { node, key: node.dataset.pinRow!, device: node.dataset.device! };
}

export function useSidebarPin(groups: Groups, registry?: Registry) {
  const ref = useRef<HTMLElement>(null);
  const focus = useRef<{ key: string; device: string; previous: Element; heading: boolean } | null>(null);
  const guard = useRef<Guard | null>(null);
  const pointer = useRef({ type: "", blocked: false });
  const clear = () => { guard.current = null; };

  useLayoutEffect(() => {
    if (!focus.current || !ref.current) return;
    const { key, device, previous, heading } = focus.current;
    if (previous.isConnected && !heading) return;
    focus.current = null;
    if (document.activeElement !== (previous.isConnected ? previous : document.body)) return;
    const item = registry?.rows.get(key);
    const row = registry ? item?.node : ref.current.querySelector<HTMLElement>(`[data-pin-row="${key}"]`);
    if (row) {
      row.querySelector("button")?.focus();
      if (heading && (registry ? item?.pinned : row.closest('[aria-label="Pinned"]'))) {
        const shortcut = registry ? row.querySelectorAll("button")[1] : row.querySelector<HTMLButtonElement>(".row-shortcuts button");
        shortcut?.focus();
      }
      return;
    }
    const hidden = groups.find(g => g.key === device)?.active.find(item => conversationKey(device, item.entry.id) === key);
    if (!hidden) return;
    const toggle = registry ? registry.headings.get(device)?.querySelector("button") : ref.current.querySelector<HTMLButtonElement>(`[data-device-toggle="${device}"]`);
    toggle?.focus();
    if (toggle && hidden.pinLocked) focus.current = { key, device, previous: toggle, heading: true };
  });

  function onPointerDownCapture(event: Down) {
    focus.current = null;
    const { pointerType: type, clientX: x, clientY: y } = event;
    pointer.current = { type, blocked: false };
    const button = (event.target as Element).closest("button");
    // Browsers can retarget a tap in the group gap to a nearby action.
    const adjusted = registry && type === "touch" && button?.closest("section") && !button.contains(document.elementFromPoint(x, y));
    if (!adjusted) {
      const last = guard.current;
      if (!last || last.type !== type || event.button !== 0) return;
      const { left, right, top, bottom } = last.rect;
      if (performance.now() > last.until || x < left || x >= right || y < top || y >= bottom) return clear();
      if (!button || rowOf(button, registry)?.key === last.row) return;
    }
    pointer.current.blocked = true;
    event.preventDefault();
    event.stopPropagation();
  }

  function onClickCapture(event: Press) {
    if (event.detail && pointer.current.blocked) {
      pointer.current.blocked = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const button = (event.target as Element).closest<HTMLButtonElement>(registry ? "button" : ".row-shortcuts button");
    if (!button || button.disabled || !event.detail) return;
    const row = rowOf(button, registry);
    if (!row || (registry && row.node.querySelector("button") === button)) return;
    focus.current = null;
    guard.current = {
      row: row.key, rect: button.getBoundingClientRect(), type: pointer.current.type,
      until: performance.now() + PIN_REPEAT_MS,
    };
  }

  function onFocusCapture(event: Pick<Event, "target">) {
    const previous = event.target as Element;
    const row = rowOf(previous, registry);
    if (row) focus.current = { key: row.key, device: row.device, previous, heading: false };
  }
  function onBlurCapture(event: Pick<Event, "target">) {
    if (focus.current?.previous === event.target) focus.current = null;
  }
  function onPointerLeave(event: Pick<PointerEvent, "pointerType">) {
    if (event.pointerType !== "touch") clear();
  }

  const pressed = useEffectEvent(onPointerDownCapture);
  const clicked = useEffectEvent(onClickCapture);
  const focused = useEffectEvent(onFocusCapture);
  useLayoutEffect(() => {
    const nav = ref.current;
    if (!registry || !nav) return;
    const controller = new window.AbortController();
    const options = { capture: true, signal: controller.signal };
    nav.addEventListener("pointerdown", (event) => pressed(event), options);
    nav.addEventListener("click", (event) => clicked(event), options);
    nav.addEventListener("scroll", clear, options);
    nav.addEventListener("pointerleave", onPointerLeave, { signal: controller.signal });
    nav.addEventListener("focusin", (event) => focused(event), options);
    nav.addEventListener("focusout", onBlurCapture, options);
    return () => controller.abort();
  }, [registry]);

  return { ref, onPointerDownCapture, onClickCapture, onScrollCapture: clear, onFocusCapture, onBlurCapture, onPointerLeave };
}

/** The new list registers its rows and computer headings without adding attributes to the parts. */
export function useProjectPins(groups: Groups) {
  const [registry] = useState<Registry>(() => ({ rows: new Map(), headings: new Map() }));
  const { ref } = useSidebarPin(groups, registry);
  const register = useCallback((row: SidebarRow, node: HTMLElement | null) => {
    const key = conversationKey(row.key, row.entry.id);
    if (node) registry.rows.set(key, { node, device: row.key, key, pinned: row.pinned });
    else registry.rows.delete(key);
  }, [registry]);
  const heading = (device: string) => (node: HTMLElement | null) => {
    if (node) registry.headings.set(device, node);
    else registry.headings.delete(device);
  };
  return { ref, register, heading };
}
