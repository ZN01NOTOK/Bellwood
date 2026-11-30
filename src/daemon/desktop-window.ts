// Invariant: relays minimum-window-size updates only over loopback 127.0.0.1 with Bearer auth and strict dimension bounds; older hosts returning 404 degrade cleanly.
import type { DesktopWindowMinSizeRequest, DesktopWindowMinSizeResponse } from "../shared/index.ts";

export interface DesktopWindowBridge {
  /** Applies a validated minimum window size on the local native host without throwing on older hosts. */
  setMinSize(size: DesktopWindowMinSizeRequest): Promise<DesktopWindowMinSizeResponse>;
}

export interface DesktopWindowBridgeOptions {
  readonly dialogUrl: string;
  readonly bridgeToken: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

/**
 * Postcondition: derives `http://127.0.0.1:<port>/window-min-size` from a validated loopback dialog bridge URL,
 * or returns null for non-loopback, non-HTTP, portless, or malformed URLs.
 */
export function deriveWindowMinSizeBridgeUrl(_dialogUrl: string): string | null {
  throw new Error("Not implemented");
}

/**
 * Postcondition: returns rounded integer dimensions clamped to DESKTOP_WINDOW_MIN_WIDTH_BOUNDS_PX and
 * DESKTOP_WINDOW_MIN_HEIGHT_BOUNDS_PX, or null when either coordinate is non-finite or non-positive.
 */
export function clampDesktopWindowMinSize(_input: DesktopWindowMinSizeRequest): DesktopWindowMinSizeRequest | null {
  throw new Error("Not implemented");
}

/**
 * Postcondition: creates a loopback HTTP bridge client targeting the Windows desktop host's `/window-min-size` route,
 * rejecting redirects and treating HTTP 404 from older hosts as `{ applied: false }`.
 */
export function createDesktopWindowBridge(_options: DesktopWindowBridgeOptions): DesktopWindowBridge {
  throw new Error("Not implemented");
}

/**
 * Postcondition: returns a bridge placeholder for non-Windows hosts; `setMinSize` resolves `{ applied: false }` once implemented.
 */
export function createNoopDesktopWindowBridge(): DesktopWindowBridge {
  return {
    async setMinSize(_size: DesktopWindowMinSizeRequest): Promise<DesktopWindowMinSizeResponse> {
      throw new Error("Not implemented");
    },
  };
}
