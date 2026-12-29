import { useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { UI_TARGET } from "../../shared/ui-target.ts";
import { TAB_RELEASE_DISTANCE, TAB_RELEASE_MS } from "../limits.ts";

export interface TabItem {
  key: string;
  identity?: string;
  title: string;
  mark?: ReactNode;
  waiting?: boolean | undefined;
}

export const motion = () => typeof Element.prototype.animate === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
const duration = UI_TARGET.motionMs.turn;

export function labels(items: readonly TabItem[], width: number) {
  const names = items.map(({ title }) => title.replace(/ G\d+$/, ""));
  return items.map(({ title, key }, i) => {
    const name = names[i]!;
    if (!key.startsWith("g:")) return { name: title };
    const number = title.slice(name.length + 1);
    const room = width - 70;
    const estimate = (s: string) => Array.from(s).reduce((sum, letter) => sum + (/[^\x00-\x7f]/.test(letter) ? 13 : 7), 0);
    if (names.indexOf(name) !== names.lastIndexOf(name) && estimate(title) > room) return { name: number + " " + name };
    if (estimate(name) > room) {
      let shared = 0;
      for (const other of names) {
        if (other === name) continue;
        let n = 0;
        while (n < name.length && name[n] === other[n]) n++;
        if (n < name.length) shared = Math.max(shared, n);
      }
      if (shared > 2) return { name: "…" + name.slice(shared).trimStart() };
    }
    return { name, number: estimate(title) <= room ? number : undefined };
  });
}

export function useSlots(items: readonly TabItem[], selected: string) {
  const bar = useRef<HTMLDivElement>(null);
  const [previous, remember] = useState(items);
  const [width, resize] = useState(0);
  const state = useRef({ count: 0, width: 0, available: 0, frozen: false, tail: "", scroll: 0 });
  const invalid = width === -1;
  const order = items.map(item => item.identity ?? item.key).join("/");
  const slots = [...items];
  const live = new Set(items.map(item => item.key));
  previous.forEach((item, index) => {
    if (!live.has(item.key) && !items.some(next => item.identity && next.identity === item.identity)) slots.splice(index, 0, item);
  });
  const retain = useEffectEvent(() => {
    if (slots.length === items.length || !motion()) return remember(items);
    const timer = setTimeout(() => remember(items), duration);
    return () => clearTimeout(timer);
  });
  useLayoutEffect(() => retain(), [order]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const root = bar.current!;
    const observer = new ResizeObserver(([size]) => {
      const available = Math.round(size?.contentRect.width ?? 0);
      if (!available || available === state.current.available) return;
      state.current.available = 0;
      root.getAnimations?.({ subtree: true }).forEach(a => a.cancel());
      resize(-1);
    });
    observer.observe(root.querySelector(".t-tabs-track")!);
    return () => observer.disconnect();
  }, []);

  const layout = useEffectEvent(() => {
    const root = bar.current!;
    const strip = root.querySelector<HTMLElement>(".t-tabs-scroll")!;
    const track = strip.parentElement!;
    const last = state.current;
    const count = items.length - Number(items[0]?.key === "work");
    const resizeOnly = !last.available;
    const index = items.findIndex(t => t.key === selected) - (items.length - count);
    const available = track.clientWidth;
    if (!available) return;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const minimum = window.matchMedia?.("(pointer: coarse)").matches ? 7 : 6;
    const capacity = Math.max(1, Math.floor(available / (minimum * rem)));
    const closing = count < last.count && last.available === available && root.matches(":hover");
    const growing = count > last.count;
    const lock = closing || (last.frozen && !growing && available === last.available);
    const normal = Math.min(Math.round(rem * 16), Math.floor(available / Math.max(1, Math.min(capacity, count))));
    const tail = closing && last.tail !== items.at(-1)?.key && (count + 1) * last.width <= available;
    const slot = lock && !tail ? last.width : tail && count ? Math.floor((count + 1) * last.width / count) : normal;
    // The track paints corners clipped by the scrollport, next to the visible tabs only.
    const tabs = strip.querySelectorAll(".t-tab:not([inert])");
    const edges = (scroll: number, width: number, view: number) => {
      strip.querySelector("[data-first]")?.removeAttribute("data-first");
      strip.querySelector("[data-last]")?.removeAttribute("data-last");
      const first = Math.round(scroll / width);
      if (Math.abs(scroll - first * width) >= 1) return;
      tabs[first]?.setAttribute("data-first", "");
      tabs[first + Math.round(view / width) - 1]?.setAttribute("data-last", "");
    };
    const place = (width: number, frozen: boolean) => {
      const shown = Math.max(1, Math.floor(available / width));
      const view = Math.min(available, width * shown);
      const offset = Math.round(last.scroll / width);
      // Keep the close target still only while the newly selected tab stays in view.
      const start = index < 0 ? offset : Math.min(index, Math.max(offset, index - shown + 1));
      const left = (frozen ? start : Math.min(start, Math.max(0, count - shown))) * width;
      if (resizeOnly) root.setAttribute("data-sizing", "");
      strip.toggleAttribute("data-overflow", count > shown || left > 0);
      strip.style.width = view + "px";
      strip.style.setProperty("--slot", width + "px");
      strip.style.setProperty("--tail", Math.max(0, left + view - count * width) + "px");
      strip.scrollLeft = left;
      edges(left, width, view);
      root.removeAttribute("data-sizing");
      resize(width);
      Object.assign(last, { tail: items.at(-1)?.key, available, count, width, frozen, scroll: left });
      return left;
    };
    const left = place(slot, lock);
    const release = () => { if (last.frozen) place(normal, false); };
    const move = (event: PointerEvent) => {
      if (last.frozen && event.clientY > root.getBoundingClientRect().bottom + TAB_RELEASE_DISTANCE) release();
    };
    const timer = lock ? setTimeout(release, TAB_RELEASE_MS) : undefined;
    if (lock) document.addEventListener("pointermove", move);
    const scroll = () => {
      last.scroll = strip.scrollLeft;
      edges(last.scroll, last.width, strip.clientWidth);
    };
    strip.addEventListener("scroll", scroll);
    const settle = () => { if (!lock) strip.scrollLeft = left; };
    if (growing) strip.addEventListener("transitionend", settle, { once: true });
    return () => {
      strip.removeEventListener("transitionend", settle);
      clearTimeout(timer);
      document.removeEventListener("pointermove", move);
      strip.removeEventListener("scroll", scroll);
    };
  });
  useLayoutEffect(() => layout(), [order, selected, invalid]);
  return { bar, slots, width, live };
}
