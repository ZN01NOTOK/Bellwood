import { useEffect, useEffectEvent, useLayoutEffect, useState, type RefObject } from "react";
import { readDropped } from "./upload.ts";

interface DropZone {
  show: (over: boolean) => void;
  drop: (data: DataTransfer) => void;
}

const zones = new WeakMap<EventTarget, DropZone>();

/** An unclaimed file drop can open the file in a new tab, even outside a conversation. */
export function useDesktopFileDrops() {
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let internal = false;
    let active: DropZone | undefined;
    const highlight = (zone?: DropZone) => {
      if (zone === active) return;
      active?.show(false);
      active = zone;
      active?.show(true);
    };
    const clear = () => highlight();
    const finish = () => {
      internal = false;
      clear();
    };
    const drag = (event: DragEvent) => {
      const data = event.dataTransfer;
      if (internal || event.defaultPrevented || !data?.types.includes("Files")) {
        if (event.type === "drop") finish();
        else clear();
        return;
      }
      event.preventDefault();
      // The previous message may have been removed without firing dragleave.
      const target = event.composedPath().find(node => zones.has(node));
      const zone = target && zones.get(target);
      if (event.type === "drop") {
        clear();
        zone?.drop(data);
      } else {
        data.dropEffect = zone ? "copy" : "none";
        highlight(zone);
      }
    };
    window.addEventListener("dragstart", event => { internal = !event.defaultPrevented; }, { signal });
    window.addEventListener("dragend", finish, { signal, capture: true });
    window.addEventListener("dragenter", drag, { signal });
    window.addEventListener("dragover", drag, { signal });
    window.addEventListener("drop", drag, { signal });
    window.addEventListener("dragleave", event => { if (!event.relatedTarget) clear(); }, { signal });
    window.addEventListener("keydown", event => { if (event.key === "Escape") clear(); }, { signal });
    // A cancelled native drag can resume pointer events without a final dragleave.
    window.addEventListener("pointermove", finish, { signal });
    window.addEventListener("blur", clear, { signal });
    document.addEventListener("visibilitychange", clear, { signal });
    return () => controller.abort();
  }, []);
}

/** Register the whole conversation only while its editor accepts files. */
export function useFileDrop(zone: RefObject<HTMLElement | null>, deliver: Parameters<typeof readDropped>[1] | null): boolean {
  const [isOver, setOver] = useState(false);
  const takesFiles = deliver !== null;
  const drop = useEffectEvent((data: DataTransfer) => {
    if (deliver) readDropped(data, deliver);
  });
  useEffect(() => {
    const target = zone.current;
    if (!target || !takesFiles) return;
    zones.set(target, { show: setOver, drop });
    return () => {
      zones.delete(target);
      setOver(false);
    };
  }, [zone, takesFiles]);
  return takesFiles && isOver;
}
