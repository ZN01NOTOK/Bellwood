import { renderHook, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAutoReloader } from "./auto-reload.ts";
import { fitsStart, startShell } from "./desktop-start.ts";
import { installPreloadRecovery, loadedOrReloading } from "./preload-recovery.ts";
import { useMobileShell } from "./shell-layout.ts";
import { MOBILE_SHELL_QUERY } from "./useMediaQuery.ts";

const KEY = "agent-hub.desktopProgress.v1";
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
  delete document.documentElement.dataset.startShell;
});

describe("startShell", () => {
  it.each([null, "new", "legacy", "1"])("ignores a retired preference of %s even when storage is blocked", (stored) => {
    touchWindow(390, 420, false);
    if (stored) sessionStorage.setItem(KEY, stored);
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("denied"); });
    startShell();
    expect(read).not.toHaveBeenCalled();
    expect(mark()).toBe("desktop");
  });

  it.each([
    ["a keyboard on a tablet", [1280, 800], [[1280, 420], [1280, 800]], false],
    ["a split view", [1280, 800], [[599, 800], [480, 800], [800, 800]], false],
    ["a fold that closes", [900, 840], [[380, 840], [900, 840]], false],
    ["a fold that opens", [380, 840], [[900, 840], [380, 840]], true],
    ["a phone that turns", [390, 844], [[844, 390], [390, 844]], true],
  ] as const)("keeps the shell through %s with the new desktop", (_, [width, height], sizes, mobile) => {
    const resize = touchWindow(width, height);
    startShell();
    const { result } = renderHook(() => useMobileShell());
    expect([result.current, mark()]).toEqual([mobile, mobile ? "mobile" : "desktop"]);
    for (const [nextWidth, nextHeight] of sizes) {
      resize(nextWidth, nextHeight);
      expect(result.current).toBe(mobile);
    }
  });

  it("decides again from the size of the next load", () => {
    const resize = touchWindow(380, 840);
    startShell();
    resize(900, 840);
    expect(mark()).toBe("mobile");
    startShell();
    expect(mark()).toBe("desktop");
  });
});

describe("automatic loads", () => {
  const start = (width: number, height: number) => {
    const resize = touchWindow(width, height);
    startShell();
    return resize;
  };

  it("wait while a load would open the other shell", () => {
    vi.useFakeTimers();
    const resize = start(1280, 800);
    const reload = vi.fn();
    const reloader = createAutoReloader({ isStreaming: () => false, reload, saveDrafts: () => true, recheckMs: 100 });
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
