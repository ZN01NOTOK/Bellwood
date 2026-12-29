import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DesktopWindowMinSizeRequest, DesktopWindowMinSizeResponse, RateLimitWindow } from "../shared/index.ts";
import { App } from "./App.tsx";
import * as Editor from "./next/chat/box/InputEditor.tsx";
import * as Conversation from "./next/chat/ProjectChat.tsx";
import * as List from "./next/workbench/left/ProjectRow.tsx";
import * as Work from "./next/workbench/work/WorkPage.tsx";
import { postDesktopWindowMinSize } from "./client.ts";
import {
  detectDesktopShellHost,
  syncNativeWindowMinSize,
  useNativeWindowMinSizeSync,
} from "./desktop-window-bridge.ts";
import { DESKTOP_WINDOW_DPI_MARGIN_PX, DESKTOP_WINDOW_MIN_PX } from "./limits.ts";
import { PANE_WIDTHS_KEY, readPaneWidths, usePaneWidths } from "./pane-widths.ts";
import {
  desktopChatPanelMinWidthPx,
  desktopMinWidthPx,
  desktopPanePresentationOf,
  desktopViewportFitOf,
  nativeWindowMinSizePx,
  useDesktopViewportFit,
  useMobileShell,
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

function installViewportResizeObserver(initialWidth: number, initialHeight = 801) {
  let width = initialWidth;
  let height = initialHeight;
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  const observers = new Map<ResizeObserver, { cb: ResizeObserverCallback; targets: Set<Element> }>();
  class MockResizeObserver implements ResizeObserver {
    private readonly targets = new Set<Element>();
    constructor(cb: ResizeObserverCallback) {
      observers.set(this, { cb, targets: this.targets });
    }
    observe(target: Element) {
      this.targets.add(target);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      observers.delete(this);
    }
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const separator = this.hasAttribute("data-separator");
    const isViewportTarget = this === document.documentElement || this.dataset.group !== undefined;
    const w = separator ? 4 : isViewportTarget ? width : 320;
    const left = separator ? width / 2 : 0;
    return { width: w, height, top: 0, left, right: left + w, bottom: height, x: left, y: 0, toJSON: () => ({}) };
  });
  return (nextWidth: number, nextHeight = height) => {
    width = nextWidth;
    height = nextHeight;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
    Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
    act(() => {
      for (const [observer, { cb, targets }] of [...observers]) {
        const entries = [...targets].map((target) => {
          const rect = target.getBoundingClientRect();
          const size = [{ inlineSize: rect.width, blockSize: rect.height }];
          return { target, contentRect: rect, borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size };
        });
        if (entries.length > 0) cb(entries, observer);
      }
      window.dispatchEvent(new Event("resize"));
    });
  };
}

function bootWorkbench(widthPx: number, hash = "#/c/1", options?: { quota?: RateLimitWindow }) {
  history.replaceState(null, "", `/${hash}`);
  const viewport = stubMediaViewport({ width: widthPx, height: 801, coarse: false });
  const resizeViewport = installViewportResizeObserver(widthPx, 801);
  const api = new FakeApi(
    makeSnapshot({
      server: { platform: "darwin", folderPicker: true, fileActions: true, ...(options?.quota ? { currentQuota: true } : {}) },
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
  if (options?.quota) {
    const win = options.quota;
    api.quota = () => ({ status: 200, body: { groups: [{ vendor: "codex", id: "codex", windows: { five_hour: win } }] } });
  }
  api.install();
  installFakeWebSocket();
  const rendered = render(<App />);
  return { api, viewport, resizeViewport, rendered };
}

afterEach(() => {
  localStorage.clear();
  document.documentElement.style.fontSize = "";
  delete document.documentElement.dataset.uiScale;
  delete document.documentElement.dataset.desktopShell;
  delete document.documentElement.dataset.macosApp;
  delete window.webkit;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("desktop zero-clip floor and dynamic native minSize acceptance (new and changed behavior)", () => {
  it("S1: computes DPI-safe 4px-aligned nativeWindowMinSizePx across all four interface scales with safe fallback for malformed remPx", () => {
    const expected = [724, 796, 872, 944] as const;
    UI_SCALES.forEach((scale, index) => {
      const remPx = UI_SCALE_ROOT_PX[scale];
      const size = nativeWindowMinSizePx(remPx);
      expect(size, scale).toEqual({ width: expected[index], height: DESKTOP_WINDOW_MIN_PX.height });
      expect(size.width % 4, `${scale} 4px DPI grid`).toBe(0);
      expect(size.width, `${scale} >= 4-col floor + margin`).toBeGreaterThanOrEqual(
        desktopMinWidthPx(remPx, "chat-panel") + DESKTOP_WINDOW_DPI_MARGIN_PX,
      );
    });
    expect(nativeWindowMinSizePx(0)).toEqual(nativeWindowMinSizePx(UI_SCALE_ROOT_PX[DEFAULT_UI_SCALE]));
    expect(nativeWindowMinSizePx(-16)).toEqual(nativeWindowMinSizePx(UI_SCALE_ROOT_PX[DEFAULT_UI_SCALE]));
    expect(nativeWindowMinSizePx(Number.NaN)).toEqual(nativeWindowMinSizePx(UI_SCALE_ROOT_PX[DEFAULT_UI_SCALE]));
  });

  it("S2: computes desktopChatPanelMinWidthPx and classifies desktopViewportFitOf and desktopPanePresentationOf across all four scales", () => {
    const matrix: readonly [keyof typeof UI_SCALE_ROOT_PX, number, number][] = [
      ["sm", 552, 719],
      ["md", 609, 793],
      ["lg", 666, 868],
      ["xl", 723, 942],
    ];
    for (const [scale, chatPanel, fourCol] of matrix) {
      const remPx = UI_SCALE_ROOT_PX[scale];
      expect(desktopChatPanelMinWidthPx(remPx), `${scale} chat+panel floor`).toBe(chatPanel);
      expect(desktopViewportFitOf(fourCol, remPx), `${scale} at fourCol`).toBe("all-columns");
      expect(desktopViewportFitOf(fourCol - 1, remPx), `${scale} below fourCol`).toBe("chat-panel");
      expect(desktopViewportFitOf(chatPanel, remPx), `${scale} at chatPanel`).toBe("chat-panel");
      expect(desktopViewportFitOf(chatPanel - 1, remPx), `${scale} below chatPanel`).toBe("compact");
      const withWork = (width: number) => desktopPanePresentationOf(desktopViewportFitOf(width, remPx), true);
      expect(withWork(fourCol), scale).toEqual({ showListColumn: true, showChatColumn: true });
      expect(withWork(fourCol - 1), scale).toEqual({ showListColumn: false, showChatColumn: true });
      expect(withWork(chatPanel), scale).toEqual({ showListColumn: false, showChatColumn: true });
      expect(withWork(chatPanel - 1), scale).toEqual({ showListColumn: false, showChatColumn: false });
    }
    expect(desktopChatPanelMinWidthPx(0)).toBe(609);
    expect(desktopViewportFitOf(740, UI_SCALE_ROOT_PX.md)).toBe("chat-panel");
    expect(desktopViewportFitOf(960, UI_SCALE_ROOT_PX.lg)).toBe("all-columns");
    expect(desktopViewportFitOf(920, UI_SCALE_ROOT_PX.xl)).toBe("chat-panel");
    expect(desktopViewportFitOf(580, UI_SCALE_ROOT_PX.md)).toBe("compact");
    expect(desktopViewportFitOf(480, UI_SCALE_ROOT_PX.md)).toBe("compact");
    expect(desktopViewportFitOf(0, UI_SCALE_ROOT_PX.md)).toBe("all-columns");
    expect(desktopViewportFitOf(Number.NaN, UI_SCALE_ROOT_PX.md)).toBe("all-columns");
  });

  it("S3: at 740px Default shows ProjectList when panel is closed, auto-collapses ProjectList on opening WorkPanel to keep Chat and WorkPanel side by side with zero occlusion", async () => {
    applyUiScale("md");
    localStorage.setItem("agent-hub.rightRail", "closed");
    const user = userEvent.setup();
    const { rendered, resizeViewport } = bootWorkbench(740);

    const desktopShell = await waitFor(() => {
      const el = rendered.container.querySelector<HTMLElement>('[data-area="workbench"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(desktopShell.parentElement).not.toHaveClass("desktop-viewport");
    expect(desktopShell.style.minWidth).toBe("");
    expect(rendered.container.querySelector('[data-shell="mobile"]')).toBeNull();

    // Panel closed at 740px: ProjectList + Conversation fit without collapsing anything.
    expect(await screen.findByRole("navigation", { name: "Projects" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Open projects/ })).toBeNull();

    // Opening WorkPanel at 740px auto-collapses ProjectList so Conversation and WorkPanel stay side by side.
    await user.click(await screen.findByRole("button", { name: "Show side panel" }));
    await screen.findByRole("region", { name: "Work" });
    expect(screen.getByRole("separator", { name: "Resize side panel" })).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Message" }).closest("[inert]")).toBeNull();
    expect(screen.getByRole("main")).toBeVisible();
    expect(rendered.container.querySelector('[data-panel][id="list"]')).toBeNull();
    const listToggle = await screen.findByRole("button", { name: /Open projects/ });
    expect(listToggle).toBeVisible();
    expect(screen.getByRole("tab", { name: "Work", selected: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Hide side panel" })).toBeVisible();
    expect(desktopShell.style.minWidth).toBe("");

    // Clicking Open projects opens the left drawer on demand and Escape dismisses it.
    await user.click(listToggle);
    expect(await screen.findByRole("navigation", { name: "Projects" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("navigation", { name: "Projects" })).toBeNull();

    const composer = screen.getByRole("textbox", { name: "Message" });
    resizeViewport(793);
    expect(screen.getByRole("navigation", { name: "Projects" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Open projects" })).toBeNull();
    resizeViewport(792);
    expect(screen.queryByRole("navigation", { name: "Projects" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open projects" })).toBeVisible();
    resizeViewport(608);
    expect(composer.closest("[inert]")).toBeInTheDocument();
    expect(screen.queryByRole("separator", { name: "Resize side panel" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Open projects" }));
    expect(await screen.findByRole("navigation", { name: "Projects" })).toBeVisible();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("navigation", { name: "Projects" })).toBeNull();
    resizeViewport(609);
    expect(composer.closest("[inert]")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Message" })).toBe(composer);
    expect(screen.getByRole("separator", { name: "Resize side panel" })).toBeVisible();

    // Closing WorkPanel restores ProjectList side by side automatically.
    await user.click(screen.getByRole("button", { name: "Hide side panel" }));
    expect(screen.queryByRole("region", { name: "Work" })).toBeNull();
    expect(await screen.findByRole("navigation", { name: "Projects" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Open projects/ })).toBeNull();
  });

  it("S4: below 609px Default (580px and 480px) folds ProjectList, opens WorkPanel as a full pane with zero sliced chat text, preserves drafts, and sends two consecutive turns", async () => {
    applyUiScale("md");
    localStorage.setItem("agent-hub.rightRail", "closed");
    const user = userEvent.setup();
    const { api, resizeViewport, rendered } = bootWorkbench(1440);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());
    const main = await screen.findByRole("main");
    const composer = await within(main).findByRole("textbox", { name: "Message" });
    await user.type(composer, "Draft kept across resize");

    resizeViewport(740);
    expect(rendered.container.querySelector('[data-area="workbench"]')).not.toBeNull();
    expect(composer).toHaveValue("Draft kept across resize");

    resizeViewport(580);
    expect(rendered.container.querySelector('[data-area="workbench"]')).not.toBeNull();
    expect(rendered.container.querySelector('[data-shell="mobile"]')).toBeNull();
    expect(rendered.container.querySelector('[data-panel][id="list"]')).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Show side panel" }));
    const sheetPanel = await screen.findByRole("region", { name: "Work" });
    expect(sheetPanel.closest("[inert]")).toBeNull();
    expect(screen.queryByRole("separator", { name: "Resize side panel" })).toBeNull();
    expect(composer.closest("[inert]")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Work", selected: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Hide side panel" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Hide side panel" }));
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveValue("Draft kept across resize");

    resizeViewport(480);
    expect(rendered.container.querySelector('[data-area="workbench"]')).not.toBeNull();
    expect(rendered.container.querySelector('[data-shell="mobile"]')).toBeNull();
    const toggleList = await screen.findByRole("button", { name: /Open projects/ });
    await user.click(toggleList);
    expect(await screen.findByRole("navigation", { name: "Projects" })).toBeVisible();
    await user.keyboard("{Escape}");

    expect(composer).toHaveValue("Draft kept across resize");
    await user.clear(composer);
    await user.type(composer, "Turn one in compact desktop{Enter}");
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(1));
    await user.type(composer, "Turn two in compact desktop{Enter}");
    await waitFor(() => expect(api.callsTo("POST", /^\/api\/conversations\/1\/messages$/)).toHaveLength(2));

    resizeViewport(1440);
    expect(screen.getByRole("navigation", { name: "Projects" })).toBeVisible();
  });

  it("S5: ResizeObserver produces zero React re-renders for same-tier resizes and zero child re-renders during continuous drags", async () => {
    applyUiScale("md");
    const resizeViewport = installViewportResizeObserver(1440, 801);
    let hookRenders = 0;
    const { result } = renderHook(() => {
      hookRenders += 1;
      return useDesktopViewportFit(UI_SCALE_ROOT_PX.md);
    });
    expect(result.current).toBe("all-columns");
    const baselineHookRenders = hookRenders;

    for (let w = 1420; w >= 960; w -= 24) {
      resizeViewport(w);
    }
    expect(result.current).toBe("all-columns");
    expect(hookRenders).toBe(baselineHookRenders);

    resizeViewport(740);
    expect(result.current).toBe("chat-panel");
    expect(hookRenders).toBe(baselineHookRenders + 1);

    for (let w = 780; w >= 700; w -= 20) {
      resizeViewport(w);
    }
    expect(result.current).toBe("chat-panel");
    expect(hookRenders).toBe(baselineHookRenders + 1);

    resizeViewport(580);
    expect(result.current).toBe("compact");
    expect(hookRenders).toBe(baselineHookRenders + 2);

    for (let w = 600; w >= 480; w -= 20) {
      resizeViewport(w);
    }
    expect(result.current).toBe("compact");
    expect(hookRenders).toBe(baselineHookRenders + 2);

    type MemoTarget = { type: (...args: unknown[]) => unknown };
    const composerSpy = vi.spyOn(Editor, "InputEditor");
    const convSpy = vi.spyOn(Conversation, "ProjectChat");
    const listSpy = vi.spyOn(List.ProjectRow as unknown as MemoTarget, "type");
    const activeSpy = vi.spyOn(Work.WorkPage as unknown as MemoTarget, "type");

    const { resizeViewport: resizeApp } = bootWorkbench(1440);
    await screen.findByRole("region", { name: "Work" });
    for (const spy of [composerSpy, convSpy, listSpy, activeSpy]) expect(spy).toHaveBeenCalled();
    composerSpy.mockClear();
    convSpy.mockClear();
    listSpy.mockClear();
    activeSpy.mockClear();

    for (let w = 1400; w >= 1000; w -= 50) {
      resizeApp(w);
    }
    expect(composerSpy).toHaveBeenCalledTimes(0);
    expect(convSpy).toHaveBeenCalledTimes(0);
    expect(listSpy).toHaveBeenCalledTimes(0);
    expect(activeSpy).toHaveBeenCalledTimes(0);
  });

  it("S6: detects macOS, Windows, and browser hosts, syncs per-scale minSize on scale changes, and degrades cleanly on older hosts", async () => {
    expect(detectDesktopShellHost(document)).toBe("browser");
    document.documentElement.dataset.macosApp = "true";
    expect(detectDesktopShellHost(document)).toBe("macos");
    document.documentElement.dataset.desktopShell = "windows";
    expect(detectDesktopShellHost(document)).toBe("windows");

    const browserMac = vi.fn();
    const browserWin = vi.fn<(_: DesktopWindowMinSizeRequest) => Promise<DesktopWindowMinSizeResponse>>();
    const browserRes = await syncNativeWindowMinSize(
      { width: 960, height: 560 },
      { host: "browser", transport: { postMacosMessage: browserMac, postWindowsMinSize: browserWin } },
    );
    expect(browserRes).toEqual({ host: "browser", sent: false, applied: false });
    expect(browserMac).not.toHaveBeenCalled();
    expect(browserWin).not.toHaveBeenCalled();

    // Older macOS host without windowMinSize handler degrades cleanly without throwing.
    delete window.webkit;
    const legacyMacRes = await syncNativeWindowMinSize({ width: 1040, height: 560 }, { host: "macos" });
    expect(legacyMacRes).toEqual({ host: "macos", sent: false, applied: false });

    // Current macOS host posts via webkit.messageHandlers.windowMinSize.
    const postMacos = vi.fn();
    window.webkit = { messageHandlers: { windowMinSize: { postMessage: postMacos } } };
    const macRes = await syncNativeWindowMinSize({ width: 1040, height: 560 }, { host: "macos" });
    expect(macRes).toEqual({ host: "macos", sent: true, applied: true });
    expect(postMacos).toHaveBeenCalledWith({ width: 1040, height: 560 });

    // Windows host relays through daemon and tolerates older host returning applied: false or rejection.
    const winOk = vi.fn(async (req: DesktopWindowMinSizeRequest): Promise<DesktopWindowMinSizeResponse> => ({
      applied: true,
      width: req.width,
      height: req.height,
    }));
    expect(await syncNativeWindowMinSize({ width: 1120, height: 560 }, { host: "windows", transport: { postWindowsMinSize: winOk } })).toEqual({
      host: "windows",
      sent: true,
      applied: true,
    });
    const winLegacy = vi.fn(async (req: DesktopWindowMinSizeRequest): Promise<DesktopWindowMinSizeResponse> => ({
      applied: false,
      width: req.width,
      height: req.height,
    }));
    expect(await syncNativeWindowMinSize({ width: 1120, height: 560 }, { host: "windows", transport: { postWindowsMinSize: winLegacy } })).toEqual({
      host: "windows",
      sent: true,
      applied: false,
    });

    // Hook deduplicates repeated sizes and updates automatically across scale transitions.
    saveUiScale("md");
    const hookPosts: DesktopWindowMinSizeRequest[] = [];
    const { rerender } = renderHook(
      ({ width, height }) =>
        useNativeWindowMinSizeSync(
          { width, height },
          { host: "macos", transport: { postMacosMessage: (payload) => hookPosts.push(payload), postWindowsMinSize: postDesktopWindowMinSize } },
        ),
      { initialProps: { width: 960, height: 560 } },
    );
    await waitFor(() => expect(hookPosts).toEqual([{ width: 960, height: 560 }]));
    rerender({ width: 960, height: 560 });
    expect(hookPosts).toHaveLength(1);
    rerender({ width: 1040, height: 560 });
    await waitFor(() => expect(hookPosts).toEqual([{ width: 960, height: 560 }, { width: 1040, height: 560 }]));
    rerender({ width: 1120, height: 560 });
    await waitFor(() => expect(hookPosts).toHaveLength(3));
    expect(hookPosts[2]).toEqual({ width: 1120, height: 560 });
  });

  it("S7: structural guard verifies .desktop-viewport is deleted and macOS, Windows, and contract.json implement dynamic windowMinSize safely", () => {
    const css = readFileSync("src/web/styles.css", "utf8");
    const swift = readFileSync("apps/macos/MainWindowController.swift", "utf8");
    const rustLib = readFileSync("apps/windows/crates/fusa-desktop/src/lib.rs", "utf8");
    const rustBridge = readFileSync("apps/windows/crates/fusa-desktop/src/dialog_bridge.rs", "utf8");
    const contract = JSON.parse(readFileSync("apps/desktop/contract.json", "utf8")) as Record<string, unknown>;

    expect(css).not.toMatch(/\.desktop-viewport\s*\{/);
    expect(swift).toContain('name: "windowMinSize"');
    expect(swift).toContain('dataset.desktopShell = "macos"');
    expect(swift).toContain("isMainFrame");
    expect(swift).toContain("expandedWindowFrame");
    expect(rustLib).toContain('dataset.desktopShell = "windows"');
    expect(rustBridge).toContain("POST /window-min-size ");
    expect(contract.windowMinWidth).toBe(DESKTOP_WINDOW_MIN_PX.width);
    expect(contract.windowMinHeight).toBe(DESKTOP_WINDOW_MIN_PX.height);
  });
});

describe("desktop zero-clip floor regression (unchanged rules)", () => {
  it("R1: keeps touch phones on MobileWorkbench with bottom TabBar and wide touch tablets on desktop", () => {
    const { resize } = stubMediaViewport({ width: 390, height: 844, coarse: true });
    const { result } = renderHook(() => useMobileShell());
    expect(result.current).toBe(true);

    resize(844, 390, true);
    expect(result.current).toBe(true);

    resize(1024, 768, true);
    expect(result.current).toBe(true);
    expect(renderHook(() => useMobileShell()).result.current).toBe(false);
  });

  it("R2: opens Usage from Projects at desktop minimum width without throwing", async () => {
    const user = userEvent.setup();
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    bootWorkbench(960, "#/c/1", { quota: { utilization: 0.42, resetsAt, status: "allowed" } });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.last.open());

    const rail = await screen.findByRole("navigation", { name: "Projects" });
    const usageButton = await within(rail).findByRole("button", { name: /usage/i });
    await user.click(usageButton);
    expect(await screen.findByRole("progressbar", { name: /^Used in 5 hours/ })).toHaveAttribute("aria-valuenow", "42");
  });

  it("R3: tolerates corrupt or throwing localStorage for pane widths and ui scale and returns stable store references", () => {
    expect(() => readPaneWidths({ getItem: () => "{corrupt" })).not.toThrow();
    expect(() => readPaneWidths({ getItem: () => "[]" })).not.toThrow();
    expect(() =>
      readPaneWidths({
        getItem: () => {
          throw new DOMException("blocked");
        },
      }),
    ).not.toThrow();

    localStorage.removeItem(PANE_WIDTHS_KEY);
    localStorage.setItem(UI_SCALE_KEY, "invalid");
    const { result, rerender } = renderHook(() => usePaneWidths((s) => s.widths));
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);
  });
});
