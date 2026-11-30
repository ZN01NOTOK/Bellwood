// Invariant: ordinary browsers never issue native window-resize calls; older macOS and Windows hosts degrade without throwing.
import type { DesktopWindowMinSizeRequest, DesktopWindowMinSizeResponse } from "../shared/index.ts";
import type { NativeWindowMinSize } from "./shell-layout.ts";

/** Detected native shell host owning the OS window minimum size. */
export type DesktopShellHost = "macos" | "windows" | "browser";

/** Observable outcome of syncing the active scale's minimum window size to the host shell. */
export interface DesktopWindowMinSizeBridgeResult {
  readonly host: DesktopShellHost;
  readonly sent: boolean;
  readonly applied: boolean;
}

/** Injectable transport overrides for deterministic bridge testing without mocking globals. */
export interface DesktopWindowMinSizeTransport {
  readonly postMacosMessage?: (payload: DesktopWindowMinSizeRequest) => void;
  readonly postWindowsMinSize?: (payload: DesktopWindowMinSizeRequest) => Promise<DesktopWindowMinSizeResponse>;
}

/**
 * Postcondition: identifies `"macos"` or `"windows"` from `documentElement.dataset.desktopShell` (with legacy
 * `data-macos-app="true"` fallback), or `"browser"` when running in an external web browser.
 */
export function detectDesktopShellHost(_doc?: Pick<Document, "documentElement">): DesktopShellHost {
  throw new Error("Not implemented");
}

/**
 * Precondition: size contains positive finite logical dimensions.
 * Postcondition: sends the minimum size to macOS WKWebView or local Windows daemon bridge, returns `{ sent: false, applied: false }`
 * in browsers or on older hosts lacking support, and never throws on bridge failure.
 */
export async function syncNativeWindowMinSize(
  _size: NativeWindowMinSize,
  _options?: { host?: DesktopShellHost; transport?: DesktopWindowMinSizeTransport },
): Promise<DesktopWindowMinSizeBridgeResult> {
  throw new Error("Not implemented");
}

/**
 * Postcondition: synchronizes native window minSize whenever width or height changes, deduplicating repeated sizes
 * and ignoring stale async responses from superseded scale transitions.
 */
export function useNativeWindowMinSizeSync(
  _size: NativeWindowMinSize,
  _options?: { enabled?: boolean; host?: DesktopShellHost; transport?: DesktopWindowMinSizeTransport },
): void {
  throw new Error("Not implemented");
}
