import { useLayoutEffect, useRef, type RefObject } from "react";
import { restingTop } from "./scroll-ends.ts";

/** Kept by the owner of a view and written in place, so that scrolling draws nothing. */
export interface ScrollPosition {
  top: number;
  left: number;
}

/** How one opened file is read. Its owner keeps it, and the view writes into it in place. */
export interface FileReading {
  readonly position: ScrollPosition;
  /** The text of the file scrolls apart from the way it reads. */
  sourcePosition?: ScrollPosition;
  /** Markdown shows its source. */
  isSource?: boolean;
}

/** Puts a view back where it was, and keeps the position up to date after that. Content still on its way can leave the view too short, so it tries again when `content` changes or a picture arrives, until the reader moves. */
export function useKeptScroll(viewRef: RefObject<HTMLElement | null>, position: ScrollPosition, content: unknown): void {
  const isPlacing = useRef(false);
  const place = useRef(() => {});
  useLayoutEffect(() => {
    isPlacing.current = position.top > 0 || position.left > 0;
    place.current = () => {
      const view = viewRef.current;
      if (!view || !isPlacing.current) return;
      view.scrollTop = position.top;
      view.scrollLeft = position.left;
      if (Math.abs(view.scrollTop - position.top) <= 1) isPlacing.current = false;
    };
  }, [viewRef, position]);
  useLayoutEffect(() => place.current(), [content, position]);
  // Before the next frame, so that a view that gives way to another cannot write down that it became short.
  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const onScroll = () => {
      if (isPlacing.current) return;
      position.top = restingTop(view);
      position.left = view.scrollLeft;
    };
    const onMove = () => {
      isPlacing.current = false;
    };
    const onLoad = () => place.current();
    view.addEventListener("scroll", onScroll, { passive: true });
    view.addEventListener("wheel", onMove, { passive: true });
    view.addEventListener("pointerdown", onMove);
    view.addEventListener("keydown", onMove);
    view.addEventListener("load", onLoad, true);
    return () => {
      view.removeEventListener("scroll", onScroll);
      view.removeEventListener("wheel", onMove);
      view.removeEventListener("pointerdown", onMove);
      view.removeEventListener("keydown", onMove);
      view.removeEventListener("load", onLoad, true);
    };
  }, [viewRef, position]);
}

const isFocusLost = () => document.activeElement === null || document.activeElement === document.body;

/** Moves the keyboard to a control only when the one it was on has gone. */
export function takeLostFocus(control: HTMLElement | null | undefined): void {
  if (control && isFocusLost()) control.focus({ preventScroll: true });
}

/** A page that replaces what was pressed takes the keyboard to its first header button. */
export function usePanelFocus(bodyRef: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    takeLostFocus(bodyRef.current?.closest("section")?.querySelector<HTMLElement>("header button"));
  }, [bodyRef]);
}
