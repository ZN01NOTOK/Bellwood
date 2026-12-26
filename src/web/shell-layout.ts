import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  DESKTOP_WINDOW_DPI_MARGIN_PX,
  DESKTOP_WINDOW_MIN_PX,
  PROVIDERS_SPLIT_MIN_REM,
  SHELL_CHAT_MIN_REM,
  SHELL_GAP_PX,
  SHELL_LIST_REM,
  SHELL_PANEL_REM,
} from "./limits.ts";
import { useDesktopStart } from "./desktop-start.ts";
import { DEFAULT_UI_SCALE, subscribeUiScale, UI_SCALE_ROOT_PX, type UiScale } from "./ui-scale.ts";
import { MOBILE_SHELL_QUERY, useMediaQuery } from "./useMediaQuery.ts";

// jsdom does not apply styles.css, so its computed root size stays at the browser default whatever the scale.
const BROWSER_DEFAULT_PX = 16;

const safeRemPx = (remPx: number) => (Number.isFinite(remPx) && remPx > 0 ? remPx : UI_SCALE_ROOT_PX[DEFAULT_UI_SCALE]);

export function readRootRemPx(): number {
  const fallback = UI_SCALE_ROOT_PX[DEFAULT_UI_SCALE];
  if (typeof document === "undefined") return fallback;
  const root = document.documentElement;
  const inline = Number.parseFloat(root.style.fontSize);
  if (Number.isFinite(inline) && inline > 0) return inline;
  const scale = root.dataset.uiScale;
  const mapped = scale !== undefined && scale in UI_SCALE_ROOT_PX ? UI_SCALE_ROOT_PX[scale as UiScale] : fallback;
  const computed = Number.parseFloat(getComputedStyle(root).fontSize);
  if (Number.isFinite(computed) && computed > 0 && (computed !== BROWSER_DEFAULT_PX || mapped === BROWSER_DEFAULT_PX)) return computed;
  return mapped;
}

/** Postcondition: returns the root font size in px, updated when the interface scale changes. */
export function useRootRemPx(): number {
  const [remPx, setRemPx] = useState<number>(() => readRootRemPx());
  useEffect(() => {
    const syncScale = () => setRemPx(readRootRemPx());
    syncScale();
    const unsub = subscribeUiScale(syncScale);
    const mo = new MutationObserver(syncScale);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ui-scale", "style"] });
    return () => {
      unsub();
      mo.disconnect();
    };
  }, []);
  return remPx;
}

export function useMobileShell(): boolean {
  const started = useDesktopStart((start) => start.mobile);
  const now = useMediaQuery(MOBILE_SHELL_QUERY);
  return started ?? now;
}

/** Active desktop column arrangement used to compute the minimum non-overlapping viewport width. */
export type DesktopShellMode = "router" | "router-panel" | "chat" | "chat-panel";

/** Resolved desktop viewport floor and conversation minimum for the active interface scale and mode. */
export interface DesktopShellFloor {
  minWidthPx: number;
  chatMinRem: number;
  remPx: number;
}

export function desktopMinWidthPx(remPx: number, mode: DesktopShellMode): number {
  const list = SHELL_LIST_REM.min;
  const panel = mode.endsWith("-panel") ? SHELL_PANEL_REM.min : 0;
  const gap = mode.endsWith("-panel") ? SHELL_GAP_PX : 0;
  return Math.ceil((list + SHELL_CHAT_MIN_REM + panel) * safeRemPx(remPx) + gap);
}

export function useDesktopShellFloor(mode: DesktopShellMode): DesktopShellFloor {
  const remPx = useRootRemPx();
  return useMemo(() => ({ minWidthPx: desktopMinWidthPx(remPx, mode), chatMinRem: SHELL_CHAT_MIN_REM, remPx }), [mode, remPx]);
}

/** Discrete desktop viewport fit tier preventing horizontal overflow without switching to the touch-phone shell. */
export type DesktopViewportFit = "all-columns" | "chat-panel" | "compact";

/** Resolved desktop column and sheet presentation for a given viewport fit tier and WorkPanel open state. */
export interface DesktopPanePresentation {
  readonly showListColumn: boolean;
  readonly showListToggle: boolean;
  readonly showChatColumn: boolean;
  readonly workPanelLayout: "side" | "sheet";
}

/** Native desktop minimum window size in logical pixels for the active interface scale. */
export interface NativeWindowMinSize {
  readonly width: number;
  readonly height: number;
}

export function nativeWindowMinSizePx(remPx: number): NativeWindowMinSize {
  const floor = desktopMinWidthPx(remPx, "chat-panel") + DESKTOP_WINDOW_DPI_MARGIN_PX;
  return { width: Math.ceil(floor / 4) * 4, height: DESKTOP_WINDOW_MIN_PX.height };
}

export function desktopChatPanelMinWidthPx(remPx: number): number {
  return Math.ceil((SHELL_CHAT_MIN_REM + SHELL_PANEL_REM.min) * safeRemPx(remPx) + SHELL_GAP_PX);
}

export function desktopViewportFitOf(width: number, remPx: number): DesktopViewportFit {
  if (!Number.isFinite(width) || width <= 0 || width >= desktopMinWidthPx(remPx, "chat-panel")) return "all-columns";
  return width >= desktopChatPanelMinWidthPx(remPx) ? "chat-panel" : "compact";
}

export function desktopPanePresentationOf(
  fit: DesktopViewportFit,
  panelOpen: boolean,
): DesktopPanePresentation {
  const showListColumn = fit === "all-columns" || (fit === "chat-panel" && !panelOpen);
  return {
    showListColumn,
    showListToggle: !showListColumn,
    showChatColumn: fit !== "compact" || !panelOpen,
    workPanelLayout: fit === "compact" ? "sheet" : "side",
  };
}

function observeViewport(listener: () => void) {
  if (typeof ResizeObserver === "undefined") {
    window.addEventListener("resize", listener);
    return () => window.removeEventListener("resize", listener);
  }
  const observer = new ResizeObserver(listener);
  observer.observe(document.documentElement);
  return () => observer.disconnect();
}

export function providersSheetFitsSplit(sheetWidthPx: number, remPx: number): boolean {
  if (!Number.isFinite(sheetWidthPx) || sheetWidthPx <= 0) return true;
  return sheetWidthPx >= PROVIDERS_SPLIT_MIN_REM * safeRemPx(remPx);
}

export function useDesktopViewportFit(remPx: number): DesktopViewportFit {
  const snapshot = useCallback(() => desktopViewportFitOf(document.documentElement.clientWidth || window.innerWidth, remPx), [remPx]);
  return useSyncExternalStore(observeViewport, snapshot);
}
