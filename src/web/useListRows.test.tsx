import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_UI_SCALE, saveUiScale } from "./ui-scale.ts";
import { UI_TARGET } from "../shared/ui-target.ts";
import { readRootRemPx } from "./shell-layout.ts";
import type { ScrollPosition } from "./use-kept-scroll.ts";
import { useListRows } from "./useListRows.ts";

const COUNT = 400;
const VIEW_PX = 600;
/** Rows are not measured while the list still moves. */
const SCROLL_END_MS = 200;
const names = Array.from({ length: COUNT }, (_, i) => `file ${i}`);
const keyOf = (index: number) => names[index]!;
const rowPx = () => UI_TARGET.rhythmRem.row.height * readRootRemPx();
const tops = new WeakMap<Element, number>();
const isList = (el: Element) => el.hasAttribute("data-testid");

/** Rows are measured as they appear, in whole pixels, and a scroll is only reported later, as in the browser. */
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return isList(this) ? VIEW_PX : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return isList(this) ? VIEW_PX : Math.round(rowPx()); });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) { return Number.parseFloat(this.querySelector("ul")?.style.height || "0"); });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) { return tops.get(this) ?? 0; });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
    tops.set(this, Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)));
  });
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    if (typeof options === "object" && options.top !== undefined) this.scrollTop = options.top;
  } as Element["scrollTo"];
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).scrollTo;
  localStorage.clear();
  act(() => saveUiScale(DEFAULT_UI_SCALE));
});

function List({ position }: { position: ScrollPosition }) {
  const { scrollRef, listRef, rowRef, rows } = useListRows({ count: COUNT, keyOf, position, focusKey: null });
  return <div ref={scrollRef} data-testid="list"><ul ref={listRef}>{rows.map(({ key, index }) => <li key={key} ref={rowRef(index)}>{names[index]}</li>)}</ul></div>;
}

const list = () => screen.getByTestId("list");
const firstRow = () => {
  const rows = [...list().querySelectorAll("li")].map((row) => ({ name: row.textContent, top: Number.parseFloat(/, ([\d.]+)px/.exec(row.style.transform)![1]!) - list().scrollTop }));
  return rows.find(({ top }) => top > -2);
};
const settle = () => act(async () => {
  fireEvent.scroll(list());
  await new Promise((resolve) => setTimeout(resolve, SCROLL_END_MS));
});

it("keeps the first row however often the text size changes", async () => {
  render(<List position={{ top: 0, left: 0 }} />);
  await settle();
  fireEvent.wheel(list());
  list().scrollTop = 206 * rowPx();
  await settle();
  expect(firstRow()?.name).toBe("file 206");
  for (const scale of ["xl", DEFAULT_UI_SCALE, "xl", DEFAULT_UI_SCALE] as const) {
    act(() => saveUiScale(scale));
    await settle();
    expect(firstRow()?.name).toBe("file 206");
    expect(Math.abs(firstRow()!.top)).toBeLessThan(2);
  }
});
