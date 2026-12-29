import { SCROLL_ROUNDING_PX } from "./limits.ts";

type View = Pick<Element, "scrollTop" | "scrollHeight" | "clientHeight">;

export const scrollRange = (view: Pick<View, "scrollHeight" | "clientHeight">): number => Math.max(0, view.scrollHeight - view.clientHeight);

/** The desktop log extends behind the composer by its bottom padding. */
export const readableHeight = (log: HTMLElement): number => log.clientHeight - (parseFloat(getComputedStyle(log).paddingBottom) || 0);

/** WebKit reports positions past both ends while a view bounces. This is the one where it comes to rest. */
export const restingTop = (view: View): number => Math.max(0, Math.min(view.scrollTop, scrollRange(view)));

export const isBouncing = (view: View): boolean => view.scrollTop < 0 || view.scrollTop > scrollRange(view) + SCROLL_ROUNDING_PX;

/** Runs what writes the scroll position now, or after the bounce that the write would break off. */
export function whenSettled(view: Element, write: () => void): void {
  if (!isBouncing(view)) return write();
  const onScroll = () => {
    if (isBouncing(view)) return;
    view.removeEventListener("scroll", onScroll);
    write();
  };
  view.addEventListener("scroll", onScroll, { passive: true });
}
