import { act, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { createRef } from "react";
import remarkGfm from "remark-gfm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { remarkChartBlocks } from "../charts/remark-chart-blocks.ts";
import { TargetCodeBlock, TargetCommandLine } from "../components/CodeBlock.tsx";
import { TargetMessageBox, TargetSendButton } from "../components/Composer.tsx";
import { messagePlugins } from "../markdown-files.ts";
import { REPORT_PLUGINS } from "../report-prose.ts";
import { TargetTextarea } from "./input.tsx";
import { TargetChart } from "./chart.tsx";
import { TargetProse, type ProseFence } from "./prose.tsx";

const PLUGINS = [remarkGfm, remarkChartBlocks];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("prose", () => {
  it("keeps the structure of a document", () => {
    render(<TargetProse remarkPlugins={PLUGINS} text={"# Plan\n\n## Why\n\n- one\n- two\n\n| Case | Before |\n| --- | --- |\n| Twice | 2 |\n\n```ts\nconst a = 1;\n```"} />);
    expect(screen.getByRole("heading", { level: 1, name: "Plan" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Why" })).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(within(screen.getByRole("table")).getAllByRole("columnheader")).toHaveLength(2);
    expect(document.querySelector("pre > code")).toHaveTextContent("const a = 1;");
  });

  it("opens an address in a new tab, an owned link in the app, and leaves only the words of an unsafe one", async () => {
    const open = vi.fn();
    const { container } = render(<TargetProse text={"[Docs](https://example.com) [plan.md](/files/plan.md) [bad](javascript:alert(1))"} opens={({ url }) => (url.startsWith("/files/") ? open : undefined)} />);
    expect([...container.querySelectorAll(".t-link")]).toEqual([screen.getByRole("link", { name: "Docs" }), screen.getByRole("button", { name: "plan.md" })]);
    expect(screen.getByRole("link", { name: "Docs" })).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByRole("link", { name: "Docs" })).toHaveAttribute("target", "_blank");
    await userEvent.click(screen.getByRole("button", { name: "plan.md" }));
    expect(open).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("link", { name: "bad" })).not.toBeInTheDocument();
    expect(screen.getByText(/bad/)).toBeInTheDocument();
  });

  it.each([["a message or a file", messagePlugins([], (path) => path)], ["a report", REPORT_PLUGINS]])("ends a bare address in %s at full-width punctuation", (_name, plugins) => {
    const text = "See https://github.com/a/b/pull/838，then hub/88、https://x.com/1。Done";
    const { container } = render(<TargetProse text={text} remarkPlugins={plugins} />);
    for (const link of screen.getAllByRole("link")) expect(link).toHaveClass("t-link");
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["https://github.com/a/b/pull/838", "https://x.com/1"]);
    expect(container.querySelector("p")).toHaveTextContent(text);
  });

  it("puts no HTML from the text into the page", () => {
    const { container } = render(<TargetProse text={'<img src=x onerror="alert(1)"> <b>hi</b>'} />);
    expect(container.querySelector("img, b")).toBeNull();
  });

  it("hands over a fenced block once it is closed, and keeps what was drawn while the text grows", () => {
    const seen: ProseFence[] = [];
    const fence = (block: ProseFence) => {
      seen.push(block);
      return block.closed ? <output>{block.language}</output> : null;
    };
    const { rerender } = render(<TargetProse remarkPlugins={PLUGINS} fence={fence} text={"```mermaid\nflowchart TD"} />);
    expect(seen.at(-1)).toEqual({ language: "mermaid", code: "flowchart TD", closed: false });
    expect(document.querySelector("pre")).toHaveTextContent("flowchart TD");
    rerender(<TargetProse remarkPlugins={PLUGINS} fence={fence} text={"```mermaid\nflowchart TD\n```"} />);
    const drawn = screen.getByText("mermaid");
    rerender(<TargetProse remarkPlugins={PLUGINS} fence={fence} text={"```mermaid\nflowchart TD\n```\n\nMore"} />);
    expect(screen.getByText("mermaid")).toBe(drawn);
  });
});

describe("a chart", () => {
  const SVG = '<svg viewBox="0 0 700 200" onload="alert(1)"><script>alert(1)</script><style>@import url(https://evil.test/a.css);</style><rect width="9" height="9" fill="url(https://evil.test/b)"/></svg>';
  const chart = (props: Partial<React.ComponentProps<typeof TargetChart>> = {}) => <TargetChart id="a" title="Requests" state="ready" svg={SVG} fontSize={14} onSource={() => {}} {...props} />;

  it("cleans every drawing before it goes into the page", () => {
    render(chart());
    const host = document.querySelector(".t-chart-host")!;
    expect(host.querySelector("rect")).not.toBeNull();
    expect(host.innerHTML).not.toMatch(/script|onload|evil\.test/);
  });

  it("leaves what an engine drew itself, and starts empty for another drawing", () => {
    let host: HTMLDivElement | null = null;
    const ref = (element: HTMLDivElement | null) => {
      if (element) host = element;
    };
    const { rerender } = render(chart({ state: "loading", svg: null, hostRef: ref }));
    const first = host!;
    first.innerHTML = "<svg><text>live</text></svg>";
    rerender(chart({ hostRef: ref }));
    expect(first).toHaveTextContent("live");
    rerender(chart({ id: "b", hostRef: ref }));
    expect(host).not.toBe(first);
    expect(document.querySelector(".t-chart-host rect")).not.toBeNull();
  });

  it("shows its title once: the one that the engine drew goes, and a node of that name stays", () => {
    const box = vi.fn(() => new DOMRect(0, 60, 100, 100));
    Object.defineProperty(SVGElement.prototype, "getBBox", { configurable: true, value: box });
    const drawn = '<svg viewBox="0 0 200 200"><g><g class="node"><text class="label">Requests</text></g></g><text class="flowchartTitleText">Req<tspan>uests</tspan></text></svg>';
    const shown = () => [...document.querySelectorAll(".t-chart-host text")].filter((text) => text.getAttribute("display") !== "none").map((text) => text.getAttribute("class"));
    try {
      const { rerender } = render(chart({ svg: drawn }));
      expect(screen.getByText("Requests", { selector: ".t-chart-title" })).toBeInTheDocument();
      expect(shown()).toEqual(["label"]);
      rerender(chart({ id: "b", title: "Something else", svg: drawn }));
      expect(shown()).toEqual(["label", "flowchartTitleText"]);
    } finally {
      delete (SVGElement.prototype as { getBBox?: unknown }).getBBox;
    }
  });

  it("says in one sentence that it could not draw, with a way to the source", async () => {
    const source = vi.fn();
    render(chart({ state: "failed", onSource: source, onZoom: () => {} }));
    expect(screen.getByText("Couldn’t draw this chart")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Zoom in" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "View source" }));
    expect(source).toHaveBeenCalledTimes(1);
  });
});

it("copies code as it is, and says so when it could not", async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, "writeText");
  render(<TargetCodeBlock code={"a\n  b"} name="retry.ts" language="ts" />);
  expect(screen.getByText("retry.ts")).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Copy" }));
  expect(write).toHaveBeenCalledExactlyOnceWith("a\n  b");
  expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
});

it("fills a page with a whole file, and leaves its name and Copy to the header", () => {
  const code = Array.from({ length: 10_000 }, (_, i) => `\t${i + 1}  <b>&amp;</b>`).join("\n");
  const body = createRef<HTMLDivElement>();
  render(<TargetCodeBlock place="page" code={code} name="callbacks.log" language="log" bodyRef={body} />);
  const page = screen.getByRole("group", { name: "callbacks.log" });
  expect(body.current).toBe(page);
  expect(page).toHaveAttribute("tabindex", "0");
  expect(page.querySelector("code")!.childNodes).toHaveLength(1);
  expect(page.querySelector("code")!.textContent).toBe(code);
  expect(screen.queryByText("callbacks.log")).not.toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  expect(document.querySelector(".t-code")).toBeNull();
});

it("follows Markdown to its source and back, and keeps the card in a message", () => {
  const text = "# Plan\n\n```ts\nconst a = 1;\n```\n";
  const view = (source: boolean) => source ? <TargetCodeBlock place="page" code={text} name="plan.md" /> : <TargetProse text={text} />;
  const { rerender } = render(view(false));
  expect(document.querySelector(".t-prose .t-code .t-code-body")).toHaveTextContent("const a = 1;");
  expect(document.querySelector(".t-code-page")).toBeNull();
  rerender(view(true));
  expect(document.querySelector(".t-code-page code")!.textContent).toBe(text);
  expect(screen.queryByRole("heading")).not.toBeInTheDocument();
  rerender(view(false));
  expect(screen.getByRole("heading", { name: "Plan" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
});

it.each(["code", "command"])("keeps keyboard focus for a retry when copying %s fails", async (kind) => {
  const user = userEvent.setup();
  const text = "  run task ".repeat(20);
  const write = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("denied"));
  const fallback = vi.fn(() => {
    document.querySelector("textarea")!.focus();
    return false;
  });
  Object.defineProperty(document, "execCommand", { configurable: true, value: fallback });
  try {
    render(kind === "code" ? <TargetCodeBlock code={text} /> : <TargetCommandLine command={text} />);
    const button = screen.getByRole("button", { name: "Copy" });
    button.focus();
    await user.keyboard("{Enter}");
    expect(fallback).toHaveBeenCalledExactlyOnceWith("copy");
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t copy");
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(text);
    expect(button).toHaveAccessibleName("Copied");
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    Reflect.deleteProperty(document, "execCommand");
  }
});

it("sends once, keeps the focus while it changes, and stops the work with the same button", async () => {
  const run = vi.fn();
  const box = (props: Partial<React.ComponentProps<typeof TargetSendButton>>) => (
    <TargetMessageBox editor={<TargetTextarea aria-label="Message" />} actions={<TargetSendButton onClick={run} {...props} />} />
  );
  const { rerender } = render(box({ disabled: true }));
  const send = screen.getByRole("button", { name: "Send" });
  await userEvent.click(send);
  expect(run).not.toHaveBeenCalled();
  rerender(box({}));
  await userEvent.click(send);
  rerender(box({ busy: true }));
  await userEvent.click(send);
  expect(run).toHaveBeenCalledTimes(1);
  expect(send).toHaveFocus();
  expect(send).toHaveAccessibleName("Sending");
  await act(async () => rerender(box({ mode: "stop" })));
  await userEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(run).toHaveBeenCalledTimes(2);
  expect(send).toHaveFocus();
});
