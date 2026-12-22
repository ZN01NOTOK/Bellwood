import { createContext, useContext, useMemo, useState } from "react";
import type { FallbackChoice } from "../shared/index.ts";
import { createClient, localClient, type HubClient } from "./client.ts";
import { LOCAL_DEVICE, isReadOnly, type DeviceKey, type DeviceView } from "./devices.ts";

/** What Settings needs from a computer; omitting its live state keeps background pulses from re-rendering Settings. */
export type SettingsComputer = Pick<DeviceView, "key" | "info" | "status"> & { fallback?: FallbackChoice };

export interface SettingsDeviceTarget {
  /** This computer plus every remote one not offline, when that makes two or more; empty hides the Computer row. */
  readonly selectableComputers: readonly SettingsComputer[];
  readonly deviceKey: DeviceKey;
  readonly device: SettingsComputer | null;
  readonly client: HubClient;
  readonly selectDevice: (key: DeviceKey) => void;
}

const SettingsDeviceTargetContext = createContext<SettingsDeviceTarget | null>(null);

export const SettingsDeviceTargetProvider = SettingsDeviceTargetContext.Provider;

const NO_COMPUTERS: readonly SettingsComputer[] = [];
const selectableCache = new WeakMap<readonly SettingsComputer[], readonly SettingsComputer[]>();

export function settingsClientOf(key: DeviceKey): HubClient {
  return key === LOCAL_DEVICE ? localClient : createClient(key);
}

export function settingsComputerLabel(device: Pick<DeviceView, "key" | "info">): string {
  return device.key === LOCAL_DEVICE ? "This computer" : device.info.name;
}

export function selectableSettingsComputers(devices: readonly SettingsComputer[] | null | undefined): readonly SettingsComputer[] {
  if (!devices || devices.length < 2) return NO_COMPUTERS;
  const hit = selectableCache.get(devices);
  if (hit !== undefined) return hit;
  const local = devices.filter((d) => d.key === LOCAL_DEVICE);
  // A reconnecting computer stays picked so a brief link drop does not move an open page to this computer.
  const reachable = devices.filter((d) => d.key !== LOCAL_DEVICE && !isReadOnly(d.status));
  const result = local.length + reachable.length >= 2 ? [...local, ...reachable] : NO_COMPUTERS;
  selectableCache.set(devices, result);
  return result;
}

/** Shares the open Settings sheet's Computer selection when inside SettingsDeviceTargetProvider, or holds local state standalone. */
export function useSettingsDeviceTarget(devices: readonly SettingsComputer[] | null | undefined, initialDeviceKey: DeviceKey = LOCAL_DEVICE, { hold = false }: { hold?: boolean } = {}): SettingsDeviceTarget {
  const shared = useContext(SettingsDeviceTargetContext);
  const selectableComputers = selectableSettingsComputers(devices);
  const [picked, setPicked] = useState<DeviceKey>(initialDeviceKey);
  const [seed, setSeed] = useState<DeviceKey>(initialDeviceKey);
  if (shared === null && seed !== initialDeviceKey) {
    setSeed(initialDeviceKey);
    setPicked(initialDeviceKey);
  }
  // Holding keeps an offline computer's page open for reading; only its removal sends the page back to this computer.
  const deviceKey = (hold ? devices : selectableComputers)?.some((d) => d.key === picked) ? picked : LOCAL_DEVICE;
  const device = devices?.find((d) => d.key === deviceKey) ?? null;
  const client = useMemo(() => settingsClientOf(deviceKey), [deviceKey]);
  const localTarget = useMemo(
    () => ({ selectableComputers, deviceKey, device, client, selectDevice: setPicked }),
    [selectableComputers, deviceKey, device, client],
  );
  return shared ?? localTarget;
}
