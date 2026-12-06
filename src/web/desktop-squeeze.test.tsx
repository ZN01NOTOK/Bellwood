import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { PointerEventsCheckLevel, userEvent } from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import {
  DESKTOP_WINDOW_MIN_PX,
  SHELL_CHAT_MIN_REM,
  SHELL_FRAME_PX,
  SHELL_GAP_PX,
  SHELL_LIST_REM,
  SHELL_PANEL_REM,
  SHELL_RAIL_REM,
} from "./limits.ts";
import { PANE_WIDTHS_KEY, readPaneWidths, usePaneWidths } from "./pane-widths.ts";
import {
  desktopMinWidthPx,
  useDesktopShellFloor,
  useMobileShell,
  type DesktopShellMode,
} from "./shell-layout.ts";
import {
  FakeApi,
  installFakeWebSocket,
  makeConvSnapshot,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  makeWorkerConversation,
  makeWorkerLine,
} from "./test-utils.ts";
import { computePaneLayout } from "./ui/resizable.tsx";
import { applyUiScale, DEFAULT_UI_SCALE, saveUiScale, UI_SCALE_KEY, UI_SCALE_ROOT_PX, UI_SCALES } from "./ui-scale.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";

function stubMediaViewport(initial: { width: number; height: number; coarse: boolean }) {
  const view = { ...initial };
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      if (query === MOBILE_SHELL_QUERY) return view.coarse && Math.min(view.width, view.height) < 600;
      const max = /^\(max-width: (\d+)px\)$/.exec(query);
      if (max !== null) return view.width <= Number(max[1]);
      return false;
    },
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  }));
  const resize = (width: number, height = view.height, coarse = view.coarse) => {
    view.width = width;
    view.height = height;
    view.coarse = coarse;
    act(() => listeners.forEach((cb) => cb()));
  };
  return { resize };
}

function installShellResizeObserver(initialWidth: number) {
  let width = initialWidth;
  const observers = new Map<ResizeObserver, { cb: ResizeObserverCallback; targets: Set<Element> }>();
  class MockResizeObserver implements ResizeObserver {
    private readonly targets = new Set<Element>();
    constructor(cb: ResizeObserverCallback) { observers.set(this, { cb, targets: this.targets }); }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { observers.delete(this); }
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const separator = this.hasAttribute("data-separator");
    const w = separator ? 4 : this.dataset.shell === "desktop" || this.dataset.group !== undefined ? width : 320;
    const left = separator ? width / 2 : 0;
    return { width: w, height: 742, top: 0, left, right: left + w, bottom: 742, x: left, y: 0, toJSON: () => ({}) };
  });
  return (nextWidth: number) => {
    width = nextWidth;
    act(() => {
      for (const [observer, { cb, targets }] of [...observers]) {
        const entries = [...targets].map(target => {
          const rect = target.getBoundingClientRect();
          const size = [{ inlineSize: rect.width, blockSize: rect.height }];
          return { target, contentRect: rect, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size };
        });
        if (entries.length) cb(entries, observer);
      }
    });
  };
}

function bootDesktopWorkbench(widthPx: number, hash = "#/c/1") {
  vi.stubGlobal("innerWidth", widthPx);
  history.replaceState(null, "", `/${hash}`);
  const viewport = stubMediaViewport({ width: widthPx, height: 742, coarse: false });
  const resizeShell = installShellResizeObserver(widthPx);
  const api = new FakeApi(
    makeSnapshot({
      pms: [makePm({ id: 1, name: "小林" }), makePm({ id: 2, name: "增长平台manager" })],
      projects: [
        makeProject({ id: 10, name: "agent-hub", pmId: 1, conversationId: 1 }),
        makeProject({ id: 11, name: "growth", pmId: 2, conversationId: 2 }),
      ],
      sessions: [
        makeSession({ sessionId: 1, conversationId: 1, pmId: 1 }),
        makeSession({ sessionId: 3, conversationId: 30, status: "running", activity: "working" }),
      ],
      conversations: [
        makeConvSnapshot([makeWorkerLine({ id: 10 })], { conversation: { id: 1, pmId: 1, projectId: 10, title: "小林" } }),
        makeConvSnapshot([], { conversation: { id: 2, pmId: 2, projectId: 11, title: "增长平台manager" } }),
        makeConvSnapshot([], { conversation: makeWorkerConversation({ id: 30, title: "修 X" }) }),
      ],
    }),
  );
  api.install();
  installFakeWebSocket();
  const rendered = render(<App />);
  return { api, viewport, resizeShell, rendered };
}

afterEach(() => {
  localStorage.clear();
  document.documentElement.style.fontSize = "";
  delete document.documentElement.dataset.uiScale;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("desktop side-by-side squeeze acceptance (new and changed behavior)", () => {
  it("uses compact column minimums and balanced default work panel width in src/web/limits.ts", () => {
    expect(SHELL_LIST_REM).toEqual({ min: 11.5, default: 16.5, max: 25 });
    expect(SHELL_CHAT_MIN_REM).toBe(20);
    expect(SHELL_PANEL_REM).toEqual({ min: 18, default: 28, max: 50 });
  });

  it("computes exact desktopMinWidthPx across all four interface scales and four shell modes, with safe fallback for non-positive remPx", () => {
    const expected: Record<DesktopShellMode, readonly [number, number, number, number]> = {
      router: [398, 435, 472, 509],
      "router-panel": [690, 754, 818, 882],
      chat: [582, 636, 690, 744],
      "chat-panel": [874, 955, 1036, 1117],
    };
    for (const mode of ["router", "router-panel", "chat", "chat-panel"] as const) {
      UI_SCALES.forEach((scale, index) => {
        expect(desktopMinWidthPx(UI_SCALE_ROOT_PX[scale], mode), `${mode}/${scale}`).toBe(expected[mode][index]);
      });
      expect(desktopMinWidthPx(0, mode)).toBe(desktopMinWidthPx(UI_SCALE_ROOT_PX[DEFAULT_UI_SCALE], mode));
      expect(desktopMinWidthPx(-10, mode)).toBe(desktopMinWidthPx(UI_SCALE_ROOT_PX[DEFAULT_UI_SCALE], mode));
    }
  });

  it("returns stable DesktopShellFloor references from useDesktopShellFloor and updates when interface scale or mode changes", () => {
    applyUiScale("md");
    const { result, rerender } = renderHook(({ mode }) => useDesktopShellFloor(mode), {
      initialProps: { mode: "chat-panel" as DesktopShellMode },
    });
    const initial = result.current;
    expect(initial).toEqual({ minWidthPx: 955, chatMinRem: 20, remPx: 17.5 });

    rerender({ mode: "chat-panel" });
    expect(result.current).toBe(initial);

    rerender({ mode: "chat" });
    expect(result.current).toEqual({ minWidthPx: 636, chatMinRem: 20, remPx: 17.5 });

    act(() => saveUiScale("xl"));
    expect(result.current).toEqual({ minWidthPx: 744, chatMinRem: 20, remPx: 20.5 });

    rerender({ mode: "chat-panel" });
    expect(result.current).toEqual({ minWidthPx: 1117, chatMinRem: 20, remPx: 20.5 });

    act(() => saveUiScale("sm"));
    expect(result.current).toEqual({ minWidthPx: 874, chatMinRem: 20, remPx: 16 });
  });

  it("uses the shared contract for both native default window sizes", () => {
    const contract = JSON.parse(readFileSync("apps/desktop/contract.json", "utf8"));
    expect({ width: contract.windowMinWidth, height: contract.windowMinHeight }).toEqual(DESKTOP_WINDOW_MIN_PX);
  });

  it("keeps desktop pointer windows in desktop shell at every narrow width and interface scale without switching to phone layout", () => {
    const { resize } = stubMediaViewport({ width: 1280, height: 800, coarse: false });
    const { result } = renderHook(() => useMobileShell());
    for (const scale of UI_SCALES) {
      act(() => saveUiScale(scale));
      for (const width of [1280, 960, 700, 600, 480, 375]) {
        resize(width);
        expect(result.current, `${scale} at ${width}px`).toBe(false);
      }
    }
  });

  it("keeps conversation visible side by side with WorkPanel at 1084px and 960px without stack overlay", async () => {
    localStorage.setItem("agent-hub.rightRail", "closed");
    const user = userEvent.setup();
    const { resizeShell } = bootDesktopWorkbench(1084);
    await screen.findByRole("button", { name: /Show work panel/ });
    const main = await screen.findByRole("main");
    expect(main).toBeVisible();

    await user.click(screen.getByRole("button", { name: /Show work panel/ }));
    const panel = await screen.findByRole("complementary", { name: "Work panel" });
    expect(panel).toHaveAttribute("data-layout", "side");
    expect(screen.getByRole("main")).toBe(main);
    expect(screen.getByRole("main")).toBeVisible();

    resizeShell(960);
    expect(screen.getByRole("complementary", { name: "Work panel" })).toHaveAttribute("data-layout", "side");
    expect(screen.getByRole("main")).toBeVisible();
  });

  it("supports two consecutive turns in the visible conversation while WorkPanel stays open side by side at 960px", async () => {
    const user = userEvent.setup();
    const { api } = bootDesktopWorkbench(960);
    const panel = await screen.findByRole("complementary", { name: "Work panel" });
    expect(panel).toHaveAttribute("data-layout", "side");

    const main = screen.getByRole("main");
    const composer = within(main).getByRole("textbox", { name: "Message" });
    await user.type(composer, "First squeezed turn{Enter}");
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(1));

    await user.type(composer, "Second squeezed turn{Enter}");
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(2));
    expect(screen.getByRole("complementary", { name: "Work panel" })).toHaveAttribute("data-layout", "side");
    expect(screen.getByRole("main")).toBeVisible();
  });

  it("clips the full-width work panel at its rounded shell and allows it to shrink vertically", async () => {
    bootDesktopWorkbench(640);
    const panel = await screen.findByRole("complementary", { name: "Work panel" });
    expect(panel).toHaveAttribute("data-layout", "sheet");
    expect(panel.closest(".shell-sheet")).toHaveClass("min-h-0", "overflow-hidden");
  });

  it("clips project list contents to the rounded drawer boundary", async () => {
    const user = userEvent.setup();
    bootDesktopWorkbench(839);
    await user.click(await screen.findByRole("button", { name: "Show project list" }));
    const drawer = await screen.findByRole("dialog", { name: "Project list" });
    expect(drawer).toHaveClass("shell-group");
  });

  it("dims the inlaid workspace behind the raised drawer without dimming the rail or top bar, keeps window drag live, and restores list-button focus after dismissal", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    bootDesktopWorkbench(839);
    const toggle = await screen.findByRole("button", { name: "Show project list" });
    await user.click(toggle);
    const drawer = await screen.findByRole("dialog", { name: "Project list" });
    const overlay = document.querySelector('[data-slot="dialog-overlay"]')!;
    expect(overlay).toHaveClass("inset-x-0", "top-[var(--topbar-height)]", "bottom-0", "bg-transparent", "drawer-scrim");
    expect(overlay).not.toHaveClass("bg-[rgb(28_25_23_/_0.3)]");
    expect(drawer).toHaveClass("top-[var(--topbar-height)]", "bottom-[var(--frame-inset)]", "shadow-[var(--shadow-dialog)]");
    expect(drawer).not.toHaveClass("top-[calc(var(--topbar-height)+var(--frame-inset))]");
    await user.click(document.querySelector<HTMLElement>(".shell-topbar")!);
    expect(screen.getByRole("dialog", { name: "Project list" })).toBeVisible();
    const search = within(drawer).getByRole("searchbox", { name: "Search conversations" });
    await user.type(search, "growth");
    expect(drawer).toBeVisible();
    expect(search).toHaveValue("growth");
    await user.click(within(drawer).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(toggle).toHaveFocus());
    await user.click(toggle);
    await user.click(document.querySelector<HTMLElement>('[data-slot="dialog-overlay"]')!);
    await waitFor(() => expect(toggle).toHaveFocus());
  });

  it("lets a press on the top-bar Router input dismiss the project drawer and receive typing", async () => {
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    bootDesktopWorkbench(839);
    const input = await screen.findByRole("textbox", { name: "Message Router" });
    await user.click(await screen.findByRole("button", { name: "Show project list" }));
    expect(await screen.findByRole("dialog", { name: "Project list" })).toBeVisible();
    await user.click(input);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Project list" })).toBeNull());
    await waitFor(() => expect(input).toHaveFocus());
    await user.keyboard("status");
    expect(input).toHaveValue("status");
  });

  it("tolerates subpixel rounding shortfalls in computePaneLayout instead of aborting layout", () => {
    const layout = computePaneLayout(
      [
        { id: "list", defaultRem: 16.5, minRem: 11.5, maxRem: 25 },
        { id: "chat", minRem: 20 },
        { id: "panel", defaultRem: 28, minRem: 18, maxRem: 50 },
      ],
      49.5 * 17.5 - 0.5,
      17.5,
    );
    expect(layout).not.toBeNull();
    const totalPct = Object.values(layout!).reduce((sum, value) => sum + value, 0);
    expect(totalPct).toBeCloseTo(100, 4);
  });

  it("declares container-responsive WorkPanel header spacing in src/web/styles.css so narrow 18rem tabs never clip", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    expect(css).toMatch(/\.work-panel\s*\{[^}]*container(?:-type)?:/);
    expect(css).toMatch(/@container\s+work-panel\s*\(max-width:/);
  });
});

describe("desktop side-by-side squeeze regression (unchanged rules)", () => {
  it("still activates the mobile shell for real touch phones in portrait and landscape, and keeps wide touch tablets on desktop", () => {
    const { resize } = stubMediaViewport({ width: 390, height: 844, coarse: true });
    const { result } = renderHook(() => useMobileShell());
    expect(result.current).toBe(true);

    resize(844, 390, true);
    expect(result.current).toBe(true);

    resize(1024, 768, true);
    expect(result.current).toBe(false);
  });

  it("keeps unchanged rail, frame, gap, and upper pane limits intact", () => {
    expect(SHELL_RAIL_REM).toBe(4.5);
    expect(SHELL_FRAME_PX).toBe(6);
    expect(SHELL_GAP_PX).toBe(4);
    expect(SHELL_LIST_REM.default).toBe(16.5);
    expect(SHELL_LIST_REM.max).toBe(25);
    expect(SHELL_PANEL_REM.max).toBe(50);
  });

  it("handles corrupt, legacy, and throwing pane-width storage safely and preserves stable store references", () => {
    expect(() => readPaneWidths({ getItem: () => "{not-json" })).not.toThrow();
    expect(() => readPaneWidths({ getItem: () => JSON.stringify([1, 2]) })).not.toThrow();
    expect(() =>
      readPaneWidths({
        getItem: () => {
          throw new DOMException("blocked");
        },
      }),
    ).not.toThrow();

    localStorage.removeItem(PANE_WIDTHS_KEY);
    localStorage.setItem(UI_SCALE_KEY, "invalid-scale");
    const { result, rerender } = renderHook(() => usePaneWidths((s) => s.widths));
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
