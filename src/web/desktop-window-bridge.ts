import { useEffect, useEffectEvent, useRef } from "react";
import { postDesktopWindowMinSize } from "./client.ts";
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

export function detectDesktopShellHost(doc = document as Pick<Document, "documentElement">): DesktopShellHost {
  const { desktopShell, macosApp } = doc.documentElement.dataset;
  if (desktopShell === "windows" || desktopShell === "macos") return desktopShell;
  return macosApp === "true" ? "macos" : "browser";
}

export async function syncNativeWindowMinSize(
  size: NativeWindowMinSize,
  { host = detectDesktopShellHost(), transport }: { host?: DesktopShellHost; transport?: DesktopWindowMinSizeTransport } = {},
): Promise<DesktopWindowMinSizeBridgeResult> {
  try {
    if (host === "windows") {
      const result = await (transport?.postWindowsMinSize ?? postDesktopWindowMinSize)(size);
      return { host, sent: true, applied: result.applied };
    }
    if (host === "macos") {
      const handler = window.webkit?.messageHandlers?.windowMinSize;
      if (transport?.postMacosMessage) transport.postMacosMessage(size);
      else if (handler) handler.postMessage(size);
      else return { host, sent: false, applied: false };
      return { host, sent: true, applied: true };
    }
  } catch {
    return { host, sent: true, applied: false };
  }
  return { host, sent: false, applied: false };
}

export function useNativeWindowMinSizeSync(
  { width, height }: NativeWindowMinSize,
  { enabled = true, host = detectDesktopShellHost(), transport }: { enabled?: boolean; host?: DesktopShellHost; transport?: DesktopWindowMinSizeTransport } = {},
): void {
  const pending = useRef<Promise<unknown> | null>(null);
  const send = useEffectEvent(() => syncNativeWindowMinSize({ width, height }, { host, transport }));
  useEffect(() => {
    if (!enabled || host === "browser") return;
    let current = true;
    // Serialize host mutations so a slower request cannot overwrite a newer floor.
    const previous = pending.current;
    const request = previous ? previous.then(() => current ? send() : undefined) : send();
    pending.current = request;
    void request.finally(() => { if (pending.current === request) pending.current = null; });
    return () => { current = false; };
  }, [width, height, enabled, host]);
}
