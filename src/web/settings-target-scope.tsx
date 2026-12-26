import type { ReactNode } from "react";
import type { DeviceKey } from "./devices.ts";
import { SettingsDeviceTargetContext, useSettingsDeviceTarget, type SettingsComputer } from "./settings-device-target.ts";

export function SettingsTargetScope({ computers, device, hold = false, children }: {
  computers: readonly SettingsComputer[];
  device: DeviceKey;
  hold?: boolean;
  children: ReactNode;
}) {
  const target = useSettingsDeviceTarget(computers, device, { hold });
  return <SettingsDeviceTargetContext.Provider value={target}>{children}</SettingsDeviceTargetContext.Provider>;
}
