import { DESKTOP_WINDOW_BRIDGE_TIMEOUT_MS, DESKTOP_WINDOW_MIN_HEIGHT_BOUNDS_PX, DESKTOP_WINDOW_MIN_WIDTH_BOUNDS_PX } from "../shared/index.ts";
import { isAllowedLoopbackBridgeUrl } from "./pick-folder.ts";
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

export function deriveWindowMinSizeBridgeUrl(dialogUrl: string): string | null {
  return isAllowedLoopbackBridgeUrl(dialogUrl) ? new URL("/window-min-size", new URL(dialogUrl).origin).href : null;
}

export function clampDesktopWindowMinSize({ width, height }: DesktopWindowMinSizeRequest): DesktopWindowMinSizeRequest | null {
  if (![width, height].every((value) => Number.isFinite(value) && value > 0)) return null;
  const clamp = (value: number, bounds: { min: number; max: number }) => Math.min(bounds.max, Math.max(bounds.min, Math.round(value)));
  return { width: clamp(width, DESKTOP_WINDOW_MIN_WIDTH_BOUNDS_PX), height: clamp(height, DESKTOP_WINDOW_MIN_HEIGHT_BOUNDS_PX) };
}

export function createDesktopWindowBridge(options: DesktopWindowBridgeOptions): DesktopWindowBridge {
  const url = deriveWindowMinSizeBridgeUrl(options.dialogUrl);
  if (!url || !options.bridgeToken.trim()) return createNoopDesktopWindowBridge();
  return {
    async setMinSize(input) {
      const size = clampDesktopWindowMinSize(input);
      if (!size) return { ...input, applied: false };
      try {
        const response = await (options.fetchImpl ?? fetch)(url, {
          method: "POST",
          headers: { authorization: `Bearer ${options.bridgeToken}`, "content-type": "application/json" },
          body: JSON.stringify(size),
          redirect: "error",
          signal: AbortSignal.timeout(options.timeoutMs ?? DESKTOP_WINDOW_BRIDGE_TIMEOUT_MS),
        });
        if (response.ok) {
          const result = await response.json();
          if (result && typeof result === "object" &&
              "applied" in result && result.applied === true &&
              "width" in result && result.width === size.width &&
              "height" in result && result.height === size.height) {
            return { ...size, applied: true };
          }
        } else await response.body?.cancel();
      } catch {
        // Older hosts may close the connection without a response.
      }
      return { ...size, applied: false };
    },
  };
}

export function createNoopDesktopWindowBridge(): DesktopWindowBridge {
  return { async setMinSize(size) { return { ...size, applied: false }; } };
}
