import { useEffect, useMemo, useState } from "react";
import {
  SHELL_CHAT_MIN_REM,
  SHELL_FRAME_PX,
  SHELL_GAP_PX,
  SHELL_LIST_REM,
  SHELL_PANEL_REM,
  SHELL_RAIL_REM,
} from "./limits.ts";
import { DEFAULT_UI_SCALE, subscribeUiScale, UI_SCALE_ROOT_PX, type UiScale } from "./ui-scale.ts";
import { MOBILE_SHELL_QUERY, useMediaQuery } from "./useMediaQuery.ts";

// jsdom does not apply styles.css, so its computed root size stays at the browser default whatever the scale.
const BROWSER_DEFAULT_PX = 16;

const safeRemPx = (remPx: number) => (remPx > 0 ? remPx : UI_SCALE_ROOT_PX[DEFAULT_UI_SCALE]);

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
function useRootRemPx(): number {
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
  return useMediaQuery(MOBILE_SHELL_QUERY);
}

/** Active desktop column arrangement used to compute the minimum non-overlapping viewport width. */
export type DesktopShellMode = "router" | "chat" | "chat-panel";

/** Resolved desktop viewport floor and conversation minimum for the active interface scale and mode. */
export interface DesktopShellFloor {
  minWidthPx: number;
  chatMinRem: number;
  remPx: number;
}

export function desktopMinWidthPx(remPx: number, mode: DesktopShellMode): number {
  const list = mode === "router" ? 0 : SHELL_LIST_REM.min;
  const panel = mode === "chat-panel" ? SHELL_PANEL_REM.min : 0;
  const gap = mode === "chat-panel" ? SHELL_GAP_PX : 0;
  return Math.ceil((SHELL_RAIL_REM + list + SHELL_CHAT_MIN_REM + panel) * safeRemPx(remPx) + SHELL_FRAME_PX + gap);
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

/**
 * Postcondition: returns the DPI-safe four-column native minimum window size aligned to a 4px grid
 * (`876x560` Compact, `960x560` Default, `1040x560` Large, `1120x560` XL), falling back to Default for non-positive remPx.
 */
export function nativeWindowMinSizePx(_remPx: number): NativeWindowMinSize {
  throw new Error("Not implemented");
}

/**
 * Postcondition: returns the minimum viewport width for AppRail + Conversation.min + WorkPanel.min side by side
 * (`690px` Compact, `754px` Default, `818px` Large, `882px` XL), falling back to Default for non-positive remPx.
 */
export function desktopChatPanelMinWidthPx(_remPx: number): number {
  throw new Error("Not implemented");
}

/**
 * Postcondition: classifies the desktop viewport into `"all-columns"` (>= 4-col floor), `"chat-panel"`
 * (>= chat+panel floor, auto-collapsing ProjectList when WorkPanel is open), or `"compact"` (< chat+panel floor).
 * Non-positive or non-finite viewport widths default safely to `"all-columns"`.
 */
export function desktopViewportFitOf(_viewportWidthPx: number, _remPx: number): DesktopViewportFit {
  throw new Error("Not implemented");
}

/**
 * Postcondition: maps `(fit, panelOpen)` to deterministic column and sheet flags so Conversation and WorkPanel stay
 * side by side (`"side"`) whenever viewport width >= chat+panel floor, and only switch `.shell-frame` to full-width
 * WorkPanel (`"sheet"`, `showChatColumn: false`) in `"compact"` with zero partial-overlay text slicing.
 */
export function desktopPanePresentationOf(_fit: DesktopViewportFit, _panelOpen: boolean): DesktopPanePresentation {
  throw new Error("Not implemented");
}

/**
 * Postcondition: observes `document.documentElement` via ResizeObserver and updates React state only when the discrete
 * DesktopViewportFit tier changes, causing zero re-renders for same-tier resizes or streaming updates.
 */
export function useDesktopViewportFit(_remPx: number): DesktopViewportFit {
  throw new Error("Not implemented");
}
