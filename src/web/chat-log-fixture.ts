import { act } from "@testing-library/react";
import { vi } from "vitest";

export const VIEW_PX = 400;
export const layout = { rowPx: 100 };
export const heightOf = (el: Element) => (el.hasAttribute("data-index") ? layout.rowPx : 0);
const tops = new WeakMap<Element, number>();
export const isLog = (el: Element) => el.getAttribute("role") === "log";
export const listOf = (log: Element) => log.querySelector<HTMLElement>(".nc-rows")!;
export const rowTop = (row: HTMLElement) => Number.parseFloat(/translate(?:Y|3d)\((?:0(?:px)?, )?([\d.]+)px/.exec(row.style.transform)?.[1] ?? "0");

/** Reports a size soon after it is asked for, as the browser does. */
class Sizes implements ResizeObserver {
  callback: ResizeObserverCallback;
  constructor(callback: ResizeObserverCallback) { this.callback = callback; }
  observe(target: Element) {
    const report = () => this.callback([{ target, borderBoxSize: [{ blockSize: (target as HTMLElement).offsetHeight, inlineSize: 680 }] } as unknown as ResizeObserverEntry], this);
    queueMicrotask(report);
  }
  unobserve() {}
  disconnect() {}
}

export function mockChatLayout() {
  layout.rowPx = 100;
  vi.stubGlobal("ResizeObserver", Sizes);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return isLog(this) ? VIEW_PX : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return isLog(this) ? VIEW_PX : heightOf(this); });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) { return isLog(this) ? Number.parseFloat(listOf(this).style.height || "0") : 0; });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) { return Math.max(0, Math.min(tops.get(this) ?? 0, this.scrollHeight - this.clientHeight)); });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
    tops.set(this, Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)));
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.matches(".nc-pictures .t-image")) return paragraphRect(this.closest("p")!, 20);
    const row = this.closest<HTMLElement>("[data-index]");
    const top = row ? rowTop(row) - row.closest('[role="log"]')!.scrollTop : 0;
    return DOMRect.fromRect({ y: top, width: 680, height: row ? layout.rowPx : VIEW_PX });
  });
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.top !== undefined) this.scrollTop = options.top;
    queueMicrotask(() => act(() => void this.dispatchEvent(new Event("scroll"))));
  } as Element["scrollTo"];
}

export function paragraphRect(p: Element, width: number) {
  const index = [...p.parentElement!.children].indexOf(p);
  return DOMRect.fromRect({ y: p.getBoundingClientRect().top + 24 * index, width, height: 20 });
}
