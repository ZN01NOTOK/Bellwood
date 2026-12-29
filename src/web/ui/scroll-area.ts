import { useCallback } from "react";
import type * as React from "react";
import { UI_TARGET } from "../../shared/ui-target.ts";
import { restingTop, scrollRange } from "../scroll-ends.ts";
import { readRootRemPx } from "../shell-layout.ts";

/** Tells target.css how far the content goes on past each edge, from 0 to 1 length of the fade, and how wide the scroll bar is. */
function watchEdges(area: HTMLElement): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  const written = new Map<string, string>();
  const write = (name: string, value: string) => {
    if (written.get(name) === value) return;
    written.set(name, value);
    area.style.setProperty(name, value);
  };
  const mark = () => {
    const fade = UI_TARGET.rhythmRem.scroll.fade * readRootRemPx();
    const part = (hidden: number) => String(Math.round(Math.min(Math.max(hidden, 0) / fade, 1) * 100) / 100);
    const top = restingTop(area);
    const bottom = scrollRange(area) - top;
    const { scrollLeft, scrollWidth, clientWidth, offsetWidth } = area;
    write("--more-top", part(top));
    write("--more-bottom", part(bottom));
    write("--more-left", part(scrollLeft));
    write("--more-right", part(scrollWidth - clientWidth - scrollLeft));
    write("--bar", `${offsetWidth - clientWidth}px`);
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
  area.addEventListener("scroll", mark, { passive: true });
  area.addEventListener("input", mark, { passive: true });
  return () => {
    sizes.disconnect();
    parts.disconnect();
    area.removeEventListener("scroll", mark);
    area.removeEventListener("input", mark);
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

/**
 * The ref of every element that scrolls: its bar shows only while it moves, and its content fades where it goes on past an edge.
 * list also gives it the margins of a list of rows.
 */
export function useScrollArea<T extends HTMLElement>(ref?: React.Ref<T>, place: "list" | "" = ""): React.RefCallback<T> {
  return useCallback((node: T | null) => {
    if (!node) return;
    node.dataset.scrolls = place;
    const stop = watchEdges(node);
    const leave = giveRef(ref, node);
    return () => {
      stop();
      delete node.dataset.scrolls;
      leave();
    };
  }, [ref, place]);
}
