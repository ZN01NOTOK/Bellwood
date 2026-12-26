import { act, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computePaneLayout, TargetPane, TargetPaneGroup, TargetPaneHandle } from "./panes.tsx";

function mockHorizontalLayout(groupWidth = 1400, rootPx = 16) {
  document.documentElement.style.fontSize = `${rootPx}px`;
  let currentGroupWidth = groupWidth;
  const observers = new Map<ResizeObserver, { callback: ResizeObserverCallback; targets: Set<Element> }>();
  class MockResizeObserver implements ResizeObserver {
    private targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) {
      observers.set(this, { callback, targets: this.targets });
    }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { observers.delete(this); }
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  const widths = new WeakMap<HTMLElement, number>();
  const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.group !== undefined) return Math.round(currentGroupWidth);
    if (this.dataset.separator !== undefined) return 0;
    if (this.dataset.panel !== undefined) {
      const explicit = widths.get(this);
      if (explicit !== undefined) return explicit;
      const group = this.parentElement;
      const panels = [...(group?.querySelectorAll<HTMLElement>(":scope > [data-panel]") ?? [this])];
      const available = currentGroupWidth;
      const grows = panels.map((p) => Number.parseFloat(p.style.flexGrow || "0"));
      const totalGrow = grows.reduce((sum, g) => sum + (g > 0 ? g : 0), 0);
      const mine = Number.parseFloat(this.style.flexGrow || "0");
      if (totalGrow > 0 && grows.every((g) => g > 0)) {
        return (mine / totalGrow) * available;
      }
      if (this.id === "panel") return 440;
      if (this.id === "chat") return currentGroupWidth - 264 - (panels.length === 3 ? 440 : 0);
      return 264;
    }
    return offsetDesc?.get?.call(this) ?? 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
    let x = 0;
    let sib = this.previousElementSibling as HTMLElement | null;
    while (sib) {
      x += sib.offsetWidth;
      sib = sib.previousElementSibling as HTMLElement | null;
    }
    return x;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(800);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const el = this as HTMLElement;
    const width = el.dataset.group !== undefined ? currentGroupWidth : el.offsetWidth || currentGroupWidth;
    const left = el.offsetLeft;
    return { width, height: 800, top: 0, left, right: left + width, bottom: 800, x: left, y: 0, toJSON: () => ({}) };
  });
  return {
    setPanelWidth: (el: HTMLElement, px: number) => widths.set(el, px),
    resizeGroup: (group: HTMLElement, px: number) => {
      currentGroupWidth = px;
      act(() => {
        for (const [observer, { callback, targets }] of [...observers]) {
          if (!targets.has(group)) continue;
          callback([{
            target: group,
            contentRect: group.getBoundingClientRect(),
            borderBoxSize: [{ inlineSize: px, blockSize: 800 }],
            contentBoxSize: [{ inlineSize: px, blockSize: 800 }],
            devicePixelContentBoxSize: [{ inlineSize: px, blockSize: 800 }],
          }], observer);
        }
      });
    },
  };
}

describe("TargetPaneHandle", () => {
  afterEach(() => {
    document.documentElement.style.fontSize = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders a separator with the given accessible name and its pane's min, max, and current values", () => {
    mockHorizontalLayout(1200);
    render(
      <TargetPaneGroup id="test-aria">
        <TargetPane id="list" defaultRem={16.5} minRem={13.75} maxRem={25}>
          <div>list</div>
        </TargetPane>
        <TargetPaneHandle line={false} label="Resize project list" onReset={vi.fn()} />
        <TargetPane id="chat" minRem={30}>
          <div>chat</div>
        </TargetPane>
      </TargetPaneGroup>,
    );
    const sep = screen.getByRole("separator", { name: "Resize project list" });
    expect(sep).toHaveAttribute("aria-orientation", "vertical");
    expect(sep).toHaveAttribute("aria-valuemin");
    expect(sep).toHaveAttribute("aria-valuemax");
    expect(sep).toHaveAttribute("aria-valuenow");
    expect(Number(sep.getAttribute("aria-valuemax"))).toBeGreaterThan(Number(sep.getAttribute("aria-valuemin")));
  });

  it("calls onReset on double-click and leaves the library's own reset unused", () => {
    mockHorizontalLayout(1200);
    const onReset = vi.fn();
    const onCommit = vi.fn();
    const { container } = render(
      <TargetPaneGroup id="test-dbl">
        <TargetPane id="list" defaultRem={20} minRem={13.75} maxRem={25} onCommit={onCommit}>
          <div>list</div>
        </TargetPane>
        <TargetPaneHandle line={false} label="Resize project list" onReset={onReset} />
        <TargetPane id="chat" minRem={30}>
          <div>chat</div>
        </TargetPane>
      </TargetPaneGroup>,
    );
    const sep = screen.getByRole("separator", { name: "Resize project list" });
    fireEvent.focus(sep);
    fireEvent.keyDown(sep, { key: "ArrowRight" });
    const afterDrag = container.querySelector<HTMLElement>("[data-panel]")!.style.flexGrow;
    onCommit.mockClear();

    const dbl = new MouseEvent("dblclick", { bubbles: true, cancelable: true });
    sep.dispatchEvent(dbl);
    expect(dbl.defaultPrevented).toBe(true);
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(container.querySelector<HTMLElement>("[data-panel]")!.style.flexGrow).toBe(afterDrag);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("uses a hairline for pointer feedback and a distinct keyboard focus line", () => {
    mockHorizontalLayout();
    render(
      <TargetPaneGroup id="test-focus">
        <TargetPane id="list" defaultRem={16.5} minRem={13.75} maxRem={25}>
          <div>list</div>
        </TargetPane>
        <TargetPaneHandle line={false} label="Resize project list" onReset={vi.fn()} />
        <TargetPane id="chat" minRem={30}>
          <div>chat</div>
        </TargetPane>
      </TargetPaneGroup>,
    );
    const sep = screen.getByRole("separator", { name: "Resize project list" });
    expect(sep).toBeEmptyDOMElement();
    expect(sep).toHaveAttribute("data-separator", "inactive");

    fireEvent.focus(sep);
    expect(sep).toHaveAttribute("data-separator", "focus");
    const css = readFileSync("src/web/ui/target.css", "utf8");
    expect(css).toContain('.t-pane-handle:is([data-separator="hover"], [data-separator="active"]) { background: var(--t-edge);');
    expect(css).toContain(".t-pane-handle:focus-visible { outline: 1px solid var(--t-ink);");
  });

  it("places a hairline on the panel handle and leaves the project joint flush", () => {
    mockHorizontalLayout();
    render(
      <TargetPaneGroup id="test-seams">
        <TargetPane id="list" defaultRem={16.5} minRem={13.75} maxRem={25}>
          <div>list</div>
        </TargetPane>
        <TargetPaneHandle line={false} label="Resize project list" onReset={vi.fn()} />
        <TargetPane id="chat" minRem={30}>
          <div>chat</div>
        </TargetPane>
        <TargetPaneHandle label="Resize side panel" onReset={vi.fn()} />
        <TargetPane id="panel" defaultRem={27.5} minRem={22.5} maxRem={45}>
          <div>panel</div>
        </TargetPane>
      </TargetPaneGroup>,
    );
    expect(screen.getByRole("separator", { name: "Resize project list" })).not.toHaveAttribute("data-line");
    expect(screen.getByRole("separator", { name: "Resize side panel" })).toHaveAttribute("data-line");
    const css = readFileSync("src/web/ui/target.css", "utf8");
    expect(css).toMatch(/\.t-pane-handle \{[^}]*width: 1px;[^}]*margin-right: -1px;/);
    expect(css).toContain(".t-pane-handle[data-line] { background: var(--t-hairline);");
    expect(css).toContain(".t-pane-handle::after { content: \"\"; position: absolute; inset: 0 -0.25rem; }");
  });
});

describe("TargetPane", () => {
  afterEach(() => {
    document.documentElement.style.fontSize = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("calls onCommit once with the rem width when a keyboard resize ends", () => {
    mockHorizontalLayout(1400);
    const onCommitList = vi.fn();
    const onCommitPanel = vi.fn();
    render(
      <TargetPaneGroup id="test-commit">
        <TargetPane id="list" defaultRem={16.5} minRem={13.75} maxRem={25} onCommit={onCommitList}>
          <div>list</div>
        </TargetPane>
        <TargetPaneHandle line={false} label="List seam" onReset={vi.fn()} />
        <TargetPane id="chat" minRem={30}>
          <div>chat</div>
        </TargetPane>
        <TargetPaneHandle label="Panel seam" onReset={vi.fn()} />
        <TargetPane id="panel" defaultRem={27.5} minRem={22.5} maxRem={45} onCommit={onCommitPanel}>
          <div>panel</div>
        </TargetPane>
      </TargetPaneGroup>,
    );
    onCommitList.mockClear();
    onCommitPanel.mockClear();

    const listSep = screen.getByRole("separator", { name: "List seam" });
    expect(Number(listSep.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(15);
    fireEvent.focus(listSep);
    fireEvent.keyDown(listSep, { key: "ArrowRight" });
    expect(onCommitList).toHaveBeenCalledTimes(1);
    const committedRem = onCommitList.mock.calls[0]![0];
    expect(committedRem, `valuenow=${listSep.getAttribute("aria-valuenow")} commits=${JSON.stringify(onCommitList.mock.calls)}`).toBeGreaterThan(16.5);
    expect(committedRem).toBeLessThanOrEqual(25);
    expect(onCommitPanel).not.toHaveBeenCalled();
  });

  it("does not call onCommit for a layout change that the user did not make", () => {
    mockHorizontalLayout(1200);
    const onCommit = vi.fn();
    const { rerender } = render(
      <TargetPaneGroup id="test-nonuser">
        <TargetPane id="list" defaultRem={20} minRem={13.75} maxRem={25} onCommit={onCommit}>
          <div>list</div>
        </TargetPane>
        <TargetPaneHandle line={false} label="List seam" onReset={vi.fn()} />
        <TargetPane id="chat" minRem={30}>
          <div>chat</div>
        </TargetPane>
      </TargetPaneGroup>,
    );
    expect(onCommit).not.toHaveBeenCalled();

    rerender(
      <TargetPaneGroup id="test-nonuser">
        <TargetPane id="list" defaultRem={16.5} minRem={13.75} maxRem={25} onCommit={onCommit}>
          <div>list</div>
        </TargetPane>
        <TargetPaneHandle line={false} label="List seam" onReset={vi.fn()} />
        <TargetPane id="chat" minRem={30}>
          <div>chat</div>
        </TargetPane>
      </TargetPaneGroup>,
    );
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("restores saved widths after squeezing all three panes at the desktop minimum", () => {
    const rootPx = 17.5;
    const layout = mockHorizontalLayout(1715.25, rootPx);
    const onCommitList = vi.fn();
    const onCommitPanel = vi.fn();
    const { container } = render(
      <TargetPaneGroup id="test-squeeze">
        <TargetPane id="list" defaultRem={16.5} minRem={11.5} maxRem={25} onCommit={onCommitList}>list</TargetPane>
        <TargetPaneHandle line={false} label="Resize project list" onReset={vi.fn()} />
        <TargetPane id="chat" minRem={20}>chat</TargetPane>
        <TargetPaneHandle label="Resize side panel" onReset={vi.fn()} />
        <TargetPane id="panel" defaultRem={49.99} minRem={18} maxRem={50} onCommit={onCommitPanel}>panel</TargetPane>
      </TargetPaneGroup>,
    );
    const group = container.querySelector<HTMLElement>("[data-group]")!;
    const widthOf = (id: string) => group.querySelector<HTMLElement>(`[data-panel][id="${id}"]`)!.offsetWidth;
    expect(widthOf("list")).toBeCloseTo(16.5 * rootPx, 0);
    expect(widthOf("panel")).toBeCloseTo(49.99 * rootPx, 0);

    layout.resizeGroup(group, 875.25);
    expect(widthOf("chat")).toBeCloseTo(20 * rootPx, 0);
    expect(widthOf("panel")).toBeCloseTo(18 * rootPx, 0);
    layout.resizeGroup(group, 1715.25);
    expect([widthOf("list"), widthOf("panel")]).toEqual([
      expect.closeTo(16.5 * rootPx, 0),
      expect.closeTo(49.99 * rootPx, 0),
    ]);
    expect(onCommitList).not.toHaveBeenCalled();
    expect(onCommitPanel).not.toHaveBeenCalled();
  });

  it("keeps the PM column width continuous when opening and closing the side panel at 1400px", () => {
    const rootPx = 17.5;
    mockHorizontalLayout(1315.25, rootPx);
    const renderShell = (panelOpen: boolean) => (
      <TargetPaneGroup id="test-panel-toggle">
        <TargetPane id="list" defaultRem={16.5} minRem={13.75} maxRem={25}>
          <div>list</div>
        </TargetPane>
        <TargetPaneHandle line={false} label="Resize project list" onReset={vi.fn()} />
        <TargetPane id="chat" minRem={30}>
          <div>chat</div>
        </TargetPane>
        {panelOpen && <TargetPaneHandle label="Resize side panel" onReset={vi.fn()} />}
        {panelOpen && (
          <TargetPane id="panel" defaultRem={40} minRem={22.5} maxRem={50}>
            <div>panel</div>
          </TargetPane>
        )}
      </TargetPaneGroup>
    );
    const widthOf = (container: HTMLElement, id: string) => container.querySelector<HTMLElement>(`[data-panel][id="${id}"]`)!.offsetWidth;

    const { container, rerender } = render(renderShell(false));
    const beforeOpen = widthOf(container, "list");
    expect(beforeOpen).toBeCloseTo(16.5 * rootPx, 0);

    rerender(renderShell(true));
    const afterOpen = widthOf(container, "list");
    expect(Math.abs(afterOpen - beforeOpen)).toBeLessThanOrEqual(2);
    expect(widthOf(container, "chat")).toBeGreaterThanOrEqual(30 * rootPx - 1);
    expect(widthOf(container, "panel")).toBeGreaterThanOrEqual(22.5 * rootPx - 1);

    rerender(renderShell(false));
    const afterClose = widthOf(container, "list");
    expect(Math.abs(afterClose - afterOpen)).toBeLessThanOrEqual(2);
  });

});

describe("computePaneLayout", () => {
  it("reserves all minimums before allocating extra width from left to right", () => {
    const layout = computePaneLayout(
      [
        { id: "list", defaultRem: 16.5, minRem: 13.75, maxRem: 25 },
        { id: "chat", minRem: 30 },
        { id: "panel", defaultRem: 40, minRem: 22.5, maxRem: 50 },
      ],
      1311.25,
      17.5,
    );
    expect(layout).not.toBeNull();
    expect((layout!.list! / 100) * 1311.25).toBeCloseTo(288.75, 2);
    expect((layout!.chat! / 100) * 1311.25).toBeCloseTo(525, 2);
    expect((layout!.panel! / 100) * 1311.25).toBeCloseTo(497.5, 2);
  });

  it("returns null for non-positive dimensions or empty panes", () => {
    expect(computePaneLayout([], 1000, 17.5)).toBeNull();
    expect(computePaneLayout([{ id: "list" }], 0, 17.5)).toBeNull();
    expect(computePaneLayout([{ id: "list" }], 1000, 0)).toBeNull();
  });
});

describe("target panes", () => {
  afterEach(() => {
    document.documentElement.style.fontSize = "";
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("follow the same width rules: one commit for a keyboard resize, inside the limits, and the caller's reset on double-click", () => {
    mockHorizontalLayout(1400);
    const commit = vi.fn();
    const reset = vi.fn();
    render(
      <TargetPaneGroup id="target">
        <TargetPane id="chat" minRem={30}>chat</TargetPane>
        <TargetPaneHandle label="Resize panel" onReset={reset} />
        <TargetPane id="panel" defaultRem={23} minRem={20} maxRem={24} onCommit={commit}>panel</TargetPane>
      </TargetPaneGroup>,
    );
    const handle = screen.getByRole("separator", { name: "Resize panel" });
    fireEvent.focus(handle);
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(commit).toHaveBeenCalledTimes(1);
    const rem = commit.mock.calls[0]![0] as number;
    expect(rem).toBeGreaterThan(23);
    expect(rem).toBeLessThanOrEqual(24);
    fireEvent.doubleClick(handle);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("draw the list on the side surface and the others on the base", () => {
    mockHorizontalLayout(1400);
    const styles = document.head.appendChild(document.createElement("style"));
    const lines = readFileSync("src/web/ui/target.css", "utf8").split("\n").filter((line) => /\.t-pane \{/.test(line)).join("\n");
    // jsdom leaves out a background that is a variable.
    styles.textContent = lines.replaceAll("var(--t-side)", "rgb(1, 1, 1)").replaceAll("var(--t-base)", "rgb(2, 2, 2)");
    render(
      <TargetPaneGroup id="target">
        <TargetPane id="list" surface="side" minRem={13} maxRem={20}>list</TargetPane>
        <TargetPane id="chat" minRem={30}>chat</TargetPane>
      </TargetPaneGroup>,
    );
    const surfaceOf = (text: string) => getComputedStyle(screen.getByText(text).closest(".t-pane")!).backgroundColor;
    expect([surfaceOf("list"), surfaceOf("chat")]).toEqual(["rgb(1, 1, 1)", "rgb(2, 2, 2)"]);
    styles.remove();
  });
});
