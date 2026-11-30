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
export type DesktopShellMode = "router" | "router-panel" | "chat" | "chat-panel";

/** Resolved desktop viewport floor and conversation minimum for the active interface scale and mode. */
export interface DesktopShellFloor {
  minWidthPx: number;
  chatMinRem: number;
  remPx: number;
}

export function desktopMinWidthPx(remPx: number, mode: DesktopShellMode): number {
  const list = mode.startsWith("router") ? 0 : SHELL_LIST_REM.min;
  const panel = mode.endsWith("-panel") ? SHELL_PANEL_REM.min : 0;
  const gap = mode.endsWith("-panel") ? SHELL_GAP_PX : 0;
  return Math.ceil((SHELL_RAIL_REM + list + SHELL_CHAT_MIN_REM + panel) * safeRemPx(remPx) + SHELL_FRAME_PX + gap);
}

export function useDesktopShellFloor(mode: DesktopShellMode): DesktopShellFloor {
  const remPx = useRootRemPx();
  return useMemo(() => ({ minWidthPx: desktopMinWidthPx(remPx, mode), chatMinRem: SHELL_CHAT_MIN_REM, remPx }), [mode, remPx]);
}
