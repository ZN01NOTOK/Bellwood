import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import {
  DESKTOP_WINDOW_MIN_PX,
  SHELL_CHAT_MIN_REM,
  SHELL_GAP_PX,
  SHELL_LIST_REM,
  SHELL_PANEL_REM,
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
  FakeWebSocket,
  installFakeWebSocket,
  makeConvSnapshot,
  makePm,
  makeProject,
  makeSession,
  makeSnapshot,
  makeWorkerConversation,
  makeWorkerLine,
} from "./test-utils.ts";
import { computePaneLayout } from "./ui/panes.tsx";
import { applyUiScale, DEFAULT_UI_SCALE, saveUiScale, UI_SCALE_KEY, UI_SCALE_ROOT_PX, UI_SCALES } from "./ui-scale.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";

beforeAll(async () => { await import("./next/index.tsx"); });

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
    const w = separator ? 4 : this === document.documentElement || this.dataset.group !== undefined ? width : 320;
    const left = separator ? width / 2 : 0;
    return { width: w, height: 742, top: 0, left, right: left + w, bottom: 742, x: left, y: 0, toJSON: () => ({}) };
  });
  return (nextWidth: number) => {
    width = nextWidth;
    vi.stubGlobal("innerWidth", width);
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
    expect(SHELL_LIST_REM).toEqual({ min: 11.5, default: 16.25, max: 25 });
    expect(SHELL_CHAT_MIN_REM).toBe(20);
    expect(SHELL_PANEL_REM).toEqual({ min: 18, default: 25, max: 50 });
  });

  it("computes exact desktopMinWidthPx across all four interface scales and four shell modes, with safe fallback for non-positive remPx", () => {
    const expected: Record<DesktopShellMode, readonly [number, number, number, number]> = {
      router: [457, 504, 552, 599],
      "router-panel": [719, 793, 868, 942],
      chat: [457, 504, 552, 599],
      "chat-panel": [719, 793, 868, 942],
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
    expect(initial).toEqual({ minWidthPx: 793, chatMinRem: 20, remPx: 16 });

    rerender({ mode: "chat-panel" });
    expect(result.current).toBe(initial);

    rerender({ mode: "chat" });
    expect(result.current).toEqual({ minWidthPx: 504, chatMinRem: 20, remPx: 16 });

    act(() => saveUiScale("xl"));
    expect(result.current).toEqual({ minWidthPx: 599, chatMinRem: 20, remPx: 19 });

    rerender({ mode: "chat-panel" });
    expect(result.current).toEqual({ minWidthPx: 942, chatMinRem: 20, remPx: 19 });

    act(() => saveUiScale("sm"));
    expect(result.current).toEqual({ minWidthPx: 719, chatMinRem: 20, remPx: 14.5 });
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

  it("keeps chat and Work side by side at 1084px and 960px", async () => {
    localStorage.setItem("agent-hub.rightRail", "closed");
    const { resizeShell } = bootDesktopWorkbench(1084);
    const composer = await screen.findByRole("textbox", { name: "Message" });
    await userEvent.click(screen.getByRole("button", { name: "Show side panel" }));
    const panel = await screen.findByRole("region", { name: "Work" });
    for (const width of [1084, 960]) {
      resizeShell(width);
      expect(panel).toBeVisible();
      expect(screen.getByRole("separator", { name: "Resize side panel" })).toBeVisible();
      expect(composer).toBeVisible();
      expect(composer.closest("[inert]")).toBeNull();
    }
  });

  it("supports two consecutive turns while Work stays open at 960px", async () => {
    const user = userEvent.setup();
    const { api } = bootDesktopWorkbench(960);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());
    const panel = await screen.findByRole("region", { name: "Work" });
    const composer = screen.getByRole("textbox", { name: "Message" });
    await user.type(composer, "First squeezed turn{Enter}");
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(1));
    await user.type(composer, "Second squeezed turn{Enter}");
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(2));
    expect(panel).toBeVisible();
    expect(screen.getByRole("separator", { name: "Resize side panel" })).toBeVisible();
    expect(composer).toBeVisible();
  });

  it("keeps Work in its own pane with the compact chat inert", async () => {
    bootDesktopWorkbench(580);
    const panel = await screen.findByRole("region", { name: "Work" });
    expect(panel.closest("[data-panel]")).toHaveAttribute("id", "panel");
    expect(panel.closest("[inert]")).toBeNull();
    expect(document.querySelector("#chat [inert]")).toBeInTheDocument();
    expect(screen.queryByRole("separator", { name: "Resize side panel" })).toBeNull();
  });

  it("opens Projects over Work and restores focus after Escape and an outside press", async () => {
    const user = userEvent.setup();
    bootDesktopWorkbench(700);
    const toggle = await screen.findByRole("button", { name: "Open projects" });
    for (const close of ["Escape", "outside"]) {
      await user.click(toggle);
      const projects = await screen.findByRole("dialog", { name: "Projects" });
      expect(within(projects).getByRole("navigation", { name: "Projects" })).toBeVisible();
      expect(within(projects).getByRole("button", { name: "增长平台manager" })).toBeVisible();
      if (close === "Escape") await user.keyboard("{Escape}");
      else await user.click(document.body);
      await waitFor(() => expect(toggle).toHaveFocus());
      expect(projects).not.toBeInTheDocument();
    }
  });

  it("opens Projects from Router at compact widths", async () => {
    bootDesktopWorkbench(480, "#/router");
    await userEvent.click(await screen.findByRole("button", { name: "Open projects" }));
    expect(await screen.findByRole("dialog", { name: "Projects" })).toBeVisible();
  });

  it("tolerates subpixel rounding shortfalls in computePaneLayout instead of aborting layout", () => {
    const layout = computePaneLayout(
      [
        { id: "list", defaultRem: 16.25, minRem: 11.5, maxRem: 25 },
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

});

describe("desktop side-by-side squeeze regression (unchanged rules)", () => {
  it("still activates the mobile shell for real touch phones in portrait and landscape, and keeps wide touch tablets on desktop", () => {
    const { resize } = stubMediaViewport({ width: 390, height: 844, coarse: true });
    const { result } = renderHook(() => useMobileShell());
    expect(result.current).toBe(true);

    resize(844, 390, true);
    expect(result.current).toBe(true);

    resize(1024, 768, true);
    expect(result.current).toBe(true);
    expect(renderHook(() => useMobileShell()).result.current).toBe(false);
  });

  it("keeps a hairline divider and bounded pane widths", () => {
    expect(SHELL_GAP_PX).toBe(1);
    expect(SHELL_LIST_REM.default).toBe(16.25);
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
