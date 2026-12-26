import { act, fireEvent, render } from "@testing-library/react";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import { IMAGE_RETRY_DELAYS_MS } from "../limits.ts";
import { replyPlugins } from "../next/chat/messages/files.ts";
import { TargetProse } from "../ui/prose.tsx";
import { pointOf, shapeOf } from "./lines.ts";
import { Run } from "./run.ts";

const label = "a-long-reference";
const references = `[A][${label}] `.repeat(4);
const kept = "same ".repeat(6);
const fresh = "same ".repeat(3);
const plain = "x".repeat(32);
const encoded = "&amp;".repeat(32);
const chinese = "重复".repeat(8);
const mixed = "重复&#x1f642;\\*".repeat(8);
const decoded = "重复🙂*".repeat(8);
const prose = (text: string) => createElement(TargetProse, { text, remarkPlugins: replyPlugins([], (url) => url) });

it.each([
  { name: "plain", old: plain, add: fresh, shown: plain },
  { name: "decoded suffix", old: plain, add: encoded, shown: plain },
  { name: "decoded in a tight list", old: "- " + plain, add: encoded, shown: plain },
  { name: "decoded after a break", old: "before\n" + encoded, add: fresh, shown: "before\n" + "&".repeat(32) },
  { name: "decoded prefix", old: encoded, add: fresh, shown: "&".repeat(32) },
  { name: "escaped prefix", old: "\\*".repeat(32), add: fresh, shown: "*".repeat(32) },
  { name: "mixed decoded text", old: mixed, add: encoded, shown: decoded, left: 34.5 },
  { name: "shorter links", old: references, add: fresh, shown: "A ".repeat(4), resolve: true },
  { name: "quoted links", old: references, add: fresh, shown: "A ".repeat(4), quote: true, resolve: true },
  { name: "partial links", old: references, add: fresh, shown: "A ".repeat(4), left: 7.5, resolve: true },
  { name: "unresolved links", old: references, add: fresh, shown: references, left: 7.5, quote: true, resolve: false },
  { name: "decoded after links", old: references + mixed, add: chinese, shown: "A ".repeat(4) + decoded, left: 36.5, resolve: true },
  { name: "wider decoded text", old: references + mixed, add: encoded, shown: "A ".repeat(4) + decoded, left: 33.5, resolve: true, scale: 2 },
  { name: "decoded before links", old: mixed + references + chinese, add: encoded, shown: decoded + "A ".repeat(4) + chinese, left: 12.5, resolve: true },
])("keeps the reveal edge and fade trail through $name", ({ quote, old, add, shown, left = 0, resolve, scale = 1 }) => {
  const prefix = (quote ? "> " : "") + old + kept;
  const definition = resolve === undefined ? "" : "\n\n[" + (resolve ? label : "other") + "]: https://example.org";
  const message = prefix + add + definition;
  const run = new Run(null, 0);
  run.put([prefix], false);
  const view = render(prose(prefix));
  let width = 1;
  const createRange = document.createRange.bind(document);
  const spy = vi.spyOn(document, "createRange").mockImplementation(() => {
    const range = createRange();
    const rect = () => {
      const before = createRange();
      before.selectNodeContents(view.container);
      before.setEnd(range.startContainer, range.startOffset);
      return DOMRect.fromRect({ x: before.toString().length * width, width: range.toString().length * width, height: 10 });
    };
    return Object.assign(range, { getClientRects: () => [rect()], getBoundingClientRect: rect });
  });
  try {
    run.measured([shapeOf(view.container, 1)]);
    run.skip();
    run.head -= left;
    const end = run.head;
    run.trail = [{ s: end - 13, t: 0 }, { s: end - 5, t: 1 }];
    run.put([message], true);
    width = scale;
    view.rerender(prose(message));
    run.measured([shapeOf(view.container, 1)]);
    const boundary = shown.length + kept.trimEnd().length - left;
    const line = run.shapes[0]!.lines[0]!;
    const x = (s: number) => pointOf(line, s) - line.stretches[0]!.x0;
    expect(x(run.head)).toBeCloseTo(boundary * scale);
    expect(x(run.trail[0]!.s)).toBeCloseTo((boundary - 13) * scale);
    expect(x(run.trail[1]!.s)).toBeCloseTo((boundary - 5) * scale);
    expect(run.ready).toBe((view.container.textContent.trim().length - boundary) * scale);
  } finally {
    spy.mockRestore();
    view.unmount();
  }
});

const signature = "x".repeat(300);

it.each([
  { name: "long second URL", first: "", second: signature },
  { name: "long first URL", first: signature, second: "" },
  { name: "equal URL lengths", first: "", second: "" },
])("keeps the first picture visible when the row forms with $name", ({ first, second }) => {
  const prefix = `![A](https://example.org/a.png?s=${first})`;
  const message = prefix + `\n![B](https://example.org/b.png?s=${second})`;
  const view = render(prose(prefix));
  const run = new Run(null, 0);
  const measure = (width: number) => {
    view.container.querySelectorAll(".t-image").forEach((frame, i) => {
      const x = (width + 8) * i;
      frame.getBoundingClientRect = () => new DOMRect(x, 0, width, width);
      frame.querySelector("img")!.getBoundingClientRect = () => new DOMRect(x + 1, 1, width - 2, width - 2);
    });
    run.measured([shapeOf(view.container, 16)]);
  };
  run.put([prefix], false);
  measure(200);
  run.skip();
  run.put([message], true);
  view.rerender(prose(message));
  expect(view.container.querySelectorAll(".nc-pictures img")).toHaveLength(2);
  measure(72);
  expect(pointOf(run.shapes[0]!.lines[0]!, run.head)).toBe(72);
  expect(run.ready).toBe(5);
  view.unmount();
});

it("measures the same picture while waiting, showing the retry button and loading again", async () => {
  const picture = "![A](https://example.org/a.png)";
  vi.useFakeTimers();
  const view = render(prose(picture + " and more"));
  const check = () => {
    const frame = view.container.querySelector<HTMLElement>(".t-image")!;
    frame.getBoundingClientRect = () => new DOMRect(0, 0, 200, 128);
    expect(shapeOf(view.container, 16).sections[0]).toMatchObject({ start: 0, end: picture.length, s0: 0, s1: 12.5 });
  };
  try {
    for (const delay of IMAGE_RETRY_DELAYS_MS) {
      fireEvent.error(view.container.querySelector("img")!);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(view.container.querySelector("img")).toBeNull();
      check();
      await act(() => vi.advanceTimersByTimeAsync(delay));
    }
    fireEvent.error(view.container.querySelector("img")!);
    await act(() => vi.advanceTimersByTimeAsync(0));
    check();
    fireEvent.click(view.getByRole("button", { name: /Try again/ }));
    check();
    fireEvent.load(view.container.querySelector("img")!);
    check();
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

it("keeps separate source ranges on image fallback text and links", () => {
  const picture = "![A]()";
  const link = "[Guide](https://example.org)";
  const text = picture + " " + link;
  const view = render(prose(text));
  expect(view.getByText("A")).toHaveAttribute("data-source", `0:${picture.length}`);
  expect(view.getByRole("link")).toHaveAttribute("data-source", `${picture.length + 1}:${text.length}`);
  view.unmount();
});
