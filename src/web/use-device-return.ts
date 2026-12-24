import { useEffect, useEffectEvent, useRef } from "react";
import type { DeviceKey } from "./devices.ts";
import { useDeviceRead } from "./read-view.ts";

/** Runs once each time a computer that was away answers again. */
export function useDeviceReturn(device: DeviceKey | null, run: () => void): void {
  const isOnline = useDeviceRead(device).status === "online";
  const wasOnline = useRef(isOnline);
  const back = useEffectEvent(run);
  useEffect(() => {
    if (isOnline && !wasOnline.current) back();
    wasOnline.current = isOnline;
  }, [isOnline]);
}
