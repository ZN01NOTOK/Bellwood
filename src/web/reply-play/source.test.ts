import { render } from "@testing-library/react";
import { createElement } from "react";
import { expect, it, vi } from "vitest";
import { replyPlugins } from "../next/chat/messages/files.ts";
import { TargetProse } from "../ui/prose.tsx";
import { shapeOf } from "./lines.ts";
import { Run } from "./run.ts";

const label = "a-long-reference";
const references = `[A][${label}] `.repeat(4);
const kept = "same ".repeat(6);
const fresh = "same ".repeat(3);

it.each([
  { quote: false, left: 0, resolve: true },
  { quote: true, left: 0, resolve: true },
  { quote: false, left: 7.5, resolve: true },
  { quote: true, left: 7.5, resolve: false },
])("follows the same repeated words through reflow (%j)", ({ quote, left, resolve }) => {
  const prefix = (quote ? "> " : "") + references + kept;
  const message = prefix + fresh + "\n\n[" + (resolve ? label : "other") + "]: https://example.org";
  const prose = (text: string) => createElement(TargetProse, { text, remarkPlugins: replyPlugins([], (url) => url) });
  const run = new Run(null, 0);
  run.put([prefix], false);
  const view = render(prose(prefix));
  const createRange = document.createRange.bind(document);
  const spy = vi.spyOn(document, "createRange").mockImplementation(() => {
    const range = createRange();
    const rect = () => {
      const before = createRange();
      before.selectNodeContents(view.container);
      before.setEnd(range.startContainer, range.startOffset);
      return DOMRect.fromRect({ x: before.toString().length, width: range.toString().length, height: 10 });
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
    view.rerender(prose(message));
    run.measured([shapeOf(view.container, 1)]);
    const boundary = (resolve ? "A ".repeat(4) : references).length + kept.trimEnd().length - left;
    expect(run.head).toBe(boundary);
    expect(run.trail.map(({ s }) => s)).toEqual([boundary - 13, boundary - 5]);
    expect(run.ready).toBe(fresh.length + left);
  } finally {
    spy.mockRestore();
    view.unmount();
  }
});
