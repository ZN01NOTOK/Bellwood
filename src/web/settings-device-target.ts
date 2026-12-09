import { useMemo, useState } from "react";
import { createClient, localClient, type HubClient } from "./client.ts";
import { LOCAL_DEVICE, type DeviceKey, type DeviceView } from "./devices.ts";

export interface SettingsDeviceTarget {
  /** Two or more reachable computers, local first; empty hides the Computer row. */
  readonly selectableComputers: readonly DeviceView[];
  readonly deviceKey: DeviceKey;
  readonly device: DeviceView | null;
  readonly client: HubClient;
  readonly selectDevice: (key: DeviceKey) => void;
}

const NO_COMPUTERS: readonly DeviceView[] = [];
const selectableCache = new WeakMap<readonly DeviceView[], readonly DeviceView[]>();

export function settingsClientOf(key: DeviceKey): HubClient {
  return key === LOCAL_DEVICE ? localClient : createClient(key);
}

export function settingsComputerLabel(device: Pick<DeviceView, "key" | "info">): string {
  return device.key === LOCAL_DEVICE ? "This computer" : device.info.name;
}

export function selectableSettingsComputers(devices: readonly DeviceView[] | null | undefined): readonly DeviceView[] {
  if (!devices || devices.length < 2) return NO_COMPUTERS;
  const hit = selectableCache.get(devices);
  if (hit !== undefined) return hit;
  const local = devices.filter((d) => d.key === LOCAL_DEVICE);
  const online = devices.filter((d) => d.key !== LOCAL_DEVICE && d.status === "online");
  const result = local.length + online.length >= 2 ? [...local, ...online] : NO_COMPUTERS;
  selectableCache.set(devices, result);
  return result;
}

/** Settings never follow the computer picked in the sidebar: the target starts at `initialDeviceKey` and falls back to this computer whenever it is not reachable. */
export function useSettingsDeviceTarget(devices: readonly DeviceView[] | null | undefined, initialDeviceKey: DeviceKey = LOCAL_DEVICE): SettingsDeviceTarget {
  const selectableComputers = selectableSettingsComputers(devices);
  const [picked, setPicked] = useState<DeviceKey>(initialDeviceKey);
  const [seed, setSeed] = useState<DeviceKey>(initialDeviceKey);
  if (seed !== initialDeviceKey) {
    setSeed(initialDeviceKey);
    setPicked(initialDeviceKey);
  }
  const deviceKey = selectableComputers.some((d) => d.key === picked) ? picked : LOCAL_DEVICE;
  const device = devices?.find((d) => d.key === deviceKey) ?? null;
  const client = useMemo(() => settingsClientOf(deviceKey), [deviceKey]);
  return useMemo(
    () => ({ selectableComputers, deviceKey, device, client, selectDevice: setPicked }),
    [selectableComputers, deviceKey, device, client],
  );
}
