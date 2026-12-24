import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { SETTLE_MS } from "./limits.ts";

export interface ListHold {
  /** Nobody is about to press anything in the list, so it may move. */
  readonly isFree: boolean;
  /** A mouse rests in the list, so nothing in it may move. */
  readonly isStill: boolean;
  /** The part under the pointer, or with the focus, by its id without the prefix. */
  readonly at: string | null;
}

const isTouchOnly = () => typeof matchMedia === "function" && matchMedia("(hover: none)").matches;

/** Whether someone is about to press something in a list. A finger never leaves a list, so after a touch it stays held. */
export function useListHold(list: RefObject<HTMLElement | null>, prefix: string): ListHold {
  const [hold, setHold] = useState<ListHold>(() => ({ isFree: !isTouchOnly(), isStill: false, at: null }));
  useEffect(() => {
    let mode: "mouse" | "keys" | "touch" = isTouchOnly() ? "touch" : "mouse";
    let under: Element | null = null;
    const read = () => {
      const target = mode === "keys" ? document.activeElement : under;
      const isIn = target !== null && (list.current?.contains(target) ?? false);
      const at = isIn ? (target.closest(`[id^="${prefix}"]`)?.id.slice(prefix.length) ?? null) : null;
      const next: ListHold = { isFree: mode !== "touch" && !isIn, isStill: mode === "mouse" && isIn, at };
      setHold((old) => (old.isFree === next.isFree && old.isStill === next.isStill && old.at === next.at ? old : next));
    };
    const onPointer = (event: PointerEvent) => {
      mode = event.pointerType === "touch" ? "touch" : "mouse";
      under = event.target instanceof Element ? event.target : null;
      read();
    };
    const onKey = () => {
      mode = "keys";
      read();
    };
    const onFocus = () => {
      if (mode === "keys") read();
    };
    const onLeave = () => {
      if (mode !== "mouse") return;
      under = null;
      read();
    };
    const quiet = { capture: true, passive: true };
    document.addEventListener("pointerdown", onPointer, quiet);
    document.addEventListener("pointermove", onPointer, quiet);
    // A list that scrolls under a resting mouse sends no move.
    document.addEventListener("pointerover", onPointer, quiet);
    document.addEventListener("keydown", onKey, quiet);
    document.addEventListener("focusin", onFocus, quiet);
    document.documentElement.addEventListener("pointerleave", onLeave);
    return () => {
      document.removeEventListener("pointerdown", onPointer, quiet);
      document.removeEventListener("pointermove", onPointer, quiet);
      document.removeEventListener("pointerover", onPointer, quiet);
      document.removeEventListener("keydown", onKey, quiet);
      document.removeEventListener("focusin", onFocus, quiet);
      document.documentElement.removeEventListener("pointerleave", onLeave);
    };
  }, [list, prefix]);
  return hold;
}

/** Ignores a press in the list that began within half a second of a move that nobody asked for, such as a new line above it. */
export function useSettledPress(list: RefObject<HTMLElement | null>, scroll: RefObject<HTMLElement | null>, content: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const view = scroll.current;
    if (!view || !content.current) return;
    let movedAt = Number.NEGATIVE_INFINITY;
    let isEarly = false;
    const observer = new ResizeObserver(() => {
      movedAt = performance.now();
    });
    observer.observe(view);
    observer.observe(content.current);
    const isIn = ({ target }: Event) => target instanceof Node && (list.current?.contains(target) ?? false);
    const onDown = (event: PointerEvent) => {
      isEarly = isIn(event) && event.timeStamp - movedAt < SETTLE_MS;
    };
    const onClick = (event: MouseEvent) => {
      if (!isEarly || event.detail === 0 || !isIn(event)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    view.addEventListener("pointerdown", onDown, true);
    view.addEventListener("click", onClick, true);
    return () => {
      observer.disconnect();
      view.removeEventListener("pointerdown", onDown, true);
      view.removeEventListener("click", onClick, true);
    };
  }, [list, scroll, content]);
}

/** Keeps a part as tall as it has been until the list is free again, so that what is below it stays where it is. */
export function useKeptHeight(isFree: boolean): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box || isFree) return;
    let tallest = 0;
    const keep = () => {
      const { height } = box.getBoundingClientRect();
      if (height <= tallest) return;
      tallest = height;
      box.style.minHeight = `${height}px`;
    };
    keep();
    const observer = new ResizeObserver(keep);
    observer.observe(box);
    return () => {
      observer.disconnect();
      box.style.minHeight = "";
    };
  }, [isFree]);
  return ref;
}

/** The last value from before the list stood still. */
export function useWhileFree<T>(value: T, isStill: boolean): T {
  const [kept, setKept] = useState(value);
  if (!isStill && kept !== value) setKept(value);
  return isStill ? kept : value;
}
