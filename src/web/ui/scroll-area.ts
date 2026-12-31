import { useCallback } from "react";
import type * as React from "react";
import { UI_TARGET } from "../../shared/ui-target.ts";
import { restingTop, scrollRange } from "../scroll-ends.ts";
import { readRootRemPx } from "../shell-layout.ts";

/** list has the margins of a list of rows, and projects is the one in the left column. */
export type ScrollPlace = "" | "list" | "projects" | "chat";

const FADES: Record<ScrollPlace, readonly ("top" | "bottom")[]> = { "": [], list: [], projects: ["top", "bottom"], chat: ["top"] };

/** Tells target.css how wide the scroll bar is, and how far the content goes on past each edge that fades, from 0 to 1 length of the fade. */
function watchArea(area: HTMLElement, place: ScrollPlace): () => void {
  const fades = FADES[place];
  if (typeof ResizeObserver === "undefined") return () => {};
  const written = new Map<string, string>();
  const write = (name: string, value: string) => {
    if (written.get(name) === value) return;
    written.set(name, value);
    area.style.setProperty(name, value);
  };
  const mark = () => {
    write("--bar", `${area.offsetWidth - area.clientWidth}px`);
    if (fades.length === 0) return;
    const length = UI_TARGET.rhythmRem.scroll.fade * readRootRemPx();
    const top = restingTop(area);
    const hidden = { top, bottom: scrollRange(area) - top };
    for (const edge of fades) write(`--more-${edge}`, String(Math.round(Math.min(hidden[edge] / length, 1) * 100) / 100));
  };
  const sizes = new ResizeObserver(mark);
  const watchParts = () => {
    sizes.disconnect();
    for (const element of [area, ...area.children]) sizes.observe(element);
  };
  watchParts();
  // The area keeps its own size when what is in it is replaced.
  const parts = new MutationObserver(watchParts);
  parts.observe(area, { childList: true });
  if (fades.length > 0) area.addEventListener("scroll", mark, { passive: true });
  return () => {
    sizes.disconnect();
    parts.disconnect();
    area.removeEventListener("scroll", mark);
    for (const name of written.keys()) area.style.removeProperty(name);
  };
}

/** Hands the element on to the ref of the caller, and returns what takes it back. */
function giveRef<T>(ref: React.Ref<T> | undefined, node: T): () => void {
  if (typeof ref === "function") {
    const leave = ref(node);
    return typeof leave === "function" ? leave : () => ref(null);
  }
  if (!ref) return () => {};
  ref.current = node;
  return () => {
    ref.current = null;
  };
}

/** The ref of every element that scrolls. Its bar shows only while it moves. */
export function useScrollArea<T extends HTMLElement>(ref?: React.Ref<T>, place: ScrollPlace = ""): React.RefCallback<T> {
  return useCallback((node: T | null) => {
    if (!node) return;
    node.dataset.scrolls = place;
    const stop = watchArea(node, place);
    const leave = giveRef(ref, node);
    return () => {
      stop();
      delete node.dataset.scrolls;
      leave();
    };
  }, [ref, place]);
}
