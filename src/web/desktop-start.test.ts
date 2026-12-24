import { renderHook, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAutoReloader } from "./auto-reload.ts";
import { fitsStart, leaveNewDesktop, saveDesktopLook, startDesktop, useDesktopStart } from "./desktop-start.ts";
import { installPreloadRecovery, loadedOrReloading } from "./preload-recovery.ts";
import { useMobileShell } from "./shell-layout.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";

const KEY = "agent-hub.desktopProgress.v1";
const FRESH = useDesktopStart.getState();
const mark = () => document.documentElement.dataset.startShell;

/** A touch window that answers the real query from its size. */
function touchWindow(width: number, height: number, coarse = true) {
  const size = { width, height };
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return query === MOBILE_SHELL_QUERY && coarse && (size.width <= 599 || size.height <= 599); },
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  }));
  return (nextWidth: number, nextHeight: number) => act(() => {
    Object.assign(size, { width: nextWidth, height: nextHeight });
    listeners.forEach((cb) => cb());
  });
}

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useDesktopStart.setState(FRESH, true);
  delete document.documentElement.dataset.startShell;
});

describe("startDesktop", () => {
  it("offers nothing and reads nothing while no screen is finished", () => {
    touchWindow(1280, 800);
    sessionStorage.setItem(KEY, "new");
    const read = vi.spyOn(Storage.prototype, "getItem");
    startDesktop(0);
    expect(read).not.toHaveBeenCalled();
    expect(useDesktopStart.getState()).toEqual({ offered: false, look: "legacy", mobile: null });
    startDesktop(1);
    expect(read).toHaveBeenCalledWith(KEY);
  });

  it.each([[null, "legacy"], ["legacy", "legacy"], ["1", "legacy"], ["new", "new"]] as const)("reads the stored %s as %s", (stored, look) => {
    touchWindow(1280, 800);
    if (stored !== null) sessionStorage.setItem(KEY, stored);
    localStorage.setItem("agent-hub.newLook", "new");
    startDesktop(1);
    localStorage.removeItem("agent-hub.newLook");
    expect(useDesktopStart.getState()).toMatchObject({ offered: true, look });
  });

  it("follows the window with the current desktop, as before", () => {
    const resize = touchWindow(1280, 800);
    startDesktop(1);
    const { result } = renderHook(() => useMobileShell());
    expect([result.current, mark()]).toEqual([false, undefined]);
    resize(1280, 420);
    expect(result.current).toBe(true);
    resize(1280, 800);
    expect(result.current).toBe(false);
  });

  it.each([
    ["a keyboard on a tablet", [1280, 800], [[1280, 420], [1280, 800]], false],
    ["a split view", [1280, 800], [[599, 800], [480, 800], [800, 800]], false],
    ["a fold that closes", [900, 840], [[380, 840], [900, 840]], false],
    ["a fold that opens", [380, 840], [[900, 840], [380, 840]], true],
    ["a phone that turns", [390, 844], [[844, 390], [390, 844]], true],
  ] as const)("keeps the shell through %s with the new desktop", (_, [width, height], sizes, mobile) => {
    const resize = touchWindow(width, height);
    sessionStorage.setItem(KEY, "new");
    startDesktop(1);
    const { result } = renderHook(() => useMobileShell());
    expect([result.current, mark()]).toEqual([mobile, mobile ? "mobile" : "desktop"]);
    for (const [nextWidth, nextHeight] of sizes) {
      resize(nextWidth, nextHeight);
      expect(result.current).toBe(mobile);
    }
  });

  it("decides again from the size of the next load", () => {
    const resize = touchWindow(380, 840);
    sessionStorage.setItem(KEY, "new");
    startDesktop(1);
    resize(900, 840);
    expect(useDesktopStart.getState().mobile).toBe(true);
    startDesktop(1);
    expect(useDesktopStart.getState()).toEqual({ offered: true, look: "new", mobile: false });
  });

  it("never offers the switch to a page that opened on a phone, even once it is wide", () => {
    const resize = touchWindow(390, 844);
    startDesktop(1);
    resize(1280, 844);
    expect(useDesktopStart.getState().offered).toBe(false);
  });
});

describe("the choice", () => {
  it("is written, read back and removed", () => {
    expect(saveDesktopLook("new")).toBe(true);
    expect(sessionStorage.getItem(KEY)).toBe("new");
    expect(saveDesktopLook("legacy")).toBe(true);
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("reports storage that throws or forgets", () => {
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {});
    expect(saveDesktopLook("new")).toBe(false);
    write.mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    expect(saveDesktopLook("new")).toBe(false);
  });

  it("goes back in this window without storage", () => {
    touchWindow(1280, 800);
    sessionStorage.setItem(KEY, "new");
    startDesktop(1);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new DOMException("denied", "SecurityError"); });
    leaveNewDesktop();
    expect(useDesktopStart.getState()).toEqual({ offered: true, look: "legacy", mobile: null });
    expect(mark()).toBeUndefined();
  });
});

describe("automatic loads", () => {
  const start = (width: number, height: number) => {
    const resize = touchWindow(width, height);
    sessionStorage.setItem(KEY, "new");
    startDesktop(1);
    return resize;
  };

  it("wait while a load would open the other shell", () => {
    vi.useFakeTimers();
    const resize = start(1280, 800);
    const reload = vi.fn();
    const reloader = createAutoReloader({ isStreaming: () => false, reload, saveDrafts: () => {}, recheckMs: 100 });
    reloader.observeBoot("first");
    resize(1280, 420);
    expect(fitsStart()).toBe(false);
    reloader.observeBoot("second");
    vi.advanceTimersByTime(1000);
    expect(reload).not.toHaveBeenCalled();
    resize(1280, 800);
    vi.advanceTimersByTime(100);
    expect(reload).toHaveBeenCalledTimes(1);
    reloader.dispose();
  });

  it("leave a failed chunk to the page that asked for it, and recover it once the shell fits", () => {
    const resize = start(1280, 800);
    const target = new EventTarget();
    const reload = vi.fn();
    const stop = installPreloadRecovery({ target, storage: () => sessionStorage, reload, build: "/assets/index-A.js" });
    const fail = () => {
      const event = Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload: new TypeError("next-X.js") });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    resize(1280, 420);
    expect(fail()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    resize(1280, 800);
    expect(fail()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    stop();
  });

  it("keep a module waiting that the reload replaces", async () => {
    const settled = vi.fn();
    void Promise.resolve(loadedOrReloading(undefined)).then(settled, settled);
    await new Promise((resolve) => setTimeout(resolve));
    expect(settled).not.toHaveBeenCalled();
    expect(loadedOrReloading("module")).toBe("module");
  });
});
