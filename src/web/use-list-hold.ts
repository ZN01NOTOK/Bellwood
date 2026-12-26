import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { SETTLE_MS } from "./limits.ts";

export interface ListHold {
  /** Nobody is about to press anything in the list, so it may move. */
  readonly isFree: boolean;
  /** A mouse rests in the list, so nothing in it may move. */
  readonly isStill: boolean;
  readonly holdReplies: boolean;
  /** The part under the pointer, or with the focus, by its id without the prefix. */
  readonly at: string | null;
}

const isTouchOnly = () => typeof matchMedia === "function" && matchMedia("(hover: none)").matches;

/** Whether someone is about to press something in a list. A finger never leaves a list, so after a touch it stays held. */
export function useListHold(list: RefObject<HTMLElement | null>, prefix: string): ListHold {
  const [hold, setHold] = useState<ListHold>(() => ({ isFree: !isTouchOnly(), isStill: false, holdReplies: false, at: null }));
  useEffect(() => {
    let mode: "mouse" | "keys" | "touch" = isTouchOnly() ? "touch" : "mouse";
    let under: Element | null = null;
    const touches = new Set<number>();
    let release: number | undefined;
    const read = () => {
      const target = mode === "keys" ? document.activeElement : under;
      const isIn = target !== null && (list.current?.contains(target) ?? false);
      const at = isIn ? (target.closest(`[id^="${prefix}"]`)?.id.slice(prefix.length) ?? null) : null;
      const holdReplies = touches.size > 0 || release !== undefined || (mode !== "touch" && isIn);
      const next: ListHold = { isFree: mode !== "touch" && !holdReplies, isStill: mode === "mouse" && isIn, holdReplies, at };
      setHold((old) => (old.isFree === next.isFree && old.isStill === next.isStill && old.holdReplies === holdReplies && old.at === next.at ? old : next));
    };
    const onPointer = (event: PointerEvent) => {
      mode = event.pointerType === "touch" ? "touch" : "mouse";
      under = event.target instanceof Element ? event.target : null;
      if (mode === "touch" && event.type === "pointerdown" && list.current?.contains(under)) touches.add(event.pointerId);
      read();
    };
    const onClick = () => {
      if (release === undefined) return;
      window.clearTimeout(release);
      release = undefined;
      read();
    };
    const onRelease = (event: PointerEvent) => {
      if (!touches.delete(event.pointerId)) return;
      // Touch browsers can hit-test again for the click after pointerup.
      if (event.type === "pointerup") {
        window.clearTimeout(release);
        release = window.setTimeout(onClick, SETTLE_MS);
      }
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
    const controller = new AbortController();
    const quiet = { capture: true, passive: true, signal: controller.signal };
    document.addEventListener("pointerdown", onPointer, quiet);
    document.addEventListener("pointerup", onRelease, quiet);
    document.addEventListener("pointercancel", onRelease, quiet);
    document.addEventListener("click", onClick, quiet);
    document.addEventListener("pointermove", onPointer, quiet);
    // A list that scrolls under a resting mouse sends no move.
    document.addEventListener("pointerover", onPointer, quiet);
    document.addEventListener("keydown", onKey, quiet);
    document.addEventListener("focusin", onFocus, quiet);
    document.addEventListener("focusout", onFocus, quiet);
    document.documentElement.addEventListener("pointerleave", onLeave, { signal: controller.signal });
    return () => {
      controller.abort();
      window.clearTimeout(release);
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
