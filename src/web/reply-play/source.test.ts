import { render } from "@testing-library/react";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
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
  const prose = (text: string) => createElement(TargetProse, { text, remarkPlugins: replyPlugins([], (url) => url) });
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
