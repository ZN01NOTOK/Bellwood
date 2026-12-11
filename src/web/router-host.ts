import { useEffect, useMemo, useRef, useState } from "react";
import { isDeviceId, pickCenter, type AccountStatusView, type AgentVendor, type DeviceId } from "../shared/index.ts";
import { LOCAL_DEVICE, isReadOnly, type DeviceKey, type DeviceStatus, type DeviceView } from "./devices.ts";
import { ROUTER_HOST_FAILOVER_GRACE_MS } from "./limits.ts";
import { useAccount } from "./settings-model.ts";
import type { HubState } from "./state.ts";

// Primitives only: Settings receives this object and must stay still on the host's live event pulses.
export interface RouterHost {
  readonly key: DeviceKey;
  readonly deviceId: DeviceId | null;
  readonly name: string;
  readonly self: boolean;
  readonly multiDevice: boolean;
  readonly resolving: boolean;
  readonly ready: boolean;
  readonly status: DeviceStatus;
  readonly vendor: AgentVendor | null;
}

export function routerHostStateOf(host: RouterHost, devices: readonly DeviceView[]): HubState {
  const device = devices.find((d) => d.key === host.key) ?? devices.find((d) => d.key === LOCAL_DEVICE) ?? devices[0]!;
  return device.state;
}

export interface SelectRouterHostInput {
  readonly managed: boolean;
  readonly devices: readonly DeviceView[];
  readonly selfId: string | null;
  readonly account: AccountStatusView | null;
  readonly accountLoadError: unknown;
  readonly accountGraceExpired: boolean;
  readonly graceExpiredFor: DeviceId | null;
}

export interface SelectRouterHostResult {
  readonly host: RouterHost;
  /** True while waiting up to ROUTER_HOST_FAILOVER_GRACE_MS for the initial account status on a multi-device fleet. */
  readonly waitingForAccount: boolean;
  /** Non-null while holding a non-online preferred remote host during the ROUTER_HOST_FAILOVER_GRACE_MS debounce window. */
  readonly waitingGraceFor: DeviceId | null;
}

function deviceIdOf(raw: string | null | undefined): DeviceId | null {
  return typeof raw === "string" && isDeviceId(raw) ? raw : null;
}

function hostFromDevice(
  device: DeviceView,
  selfId: DeviceId | null,
  options: { multiDevice: boolean; resolving: boolean; ready: boolean },
): RouterHost {
  const self = device.key === LOCAL_DEVICE;
  return {
    key: device.key,
    deviceId: self ? selfId : deviceIdOf(device.info.id),
    name: device.info.name,
    self,
    multiDevice: options.multiDevice,
    resolving: options.resolving,
    ready: options.ready,
    status: device.status,
    vendor: device.state.router.settings.vendor,
  };
}

function pickHostId(account: Extract<AccountStatusView, { state: "signed_in" }>, candidates: ReadonlySet<DeviceId>): DeviceId | null {
  if (account.feishuHolder !== null && candidates.has(account.feishuHolder)) return account.feishuHolder;
  return pickCenter(account.centerPriority, candidates);
}

/**
 * Pure Router Host election shared across the workbench and unit tests.
 * Aligns with Feishu (`feishuHolder` -> `pickCenter(centerPriority)` -> `LOCAL_DEVICE`),
 * keeps single-device fleets at zero overhead, and caps slow/stalled remote peers to ROUTER_HOST_FAILOVER_GRACE_MS.
 */
export function selectRouterHost(input: SelectRouterHostInput): SelectRouterHostResult {
  const { managed, devices, account, accountLoadError, accountGraceExpired, graceExpiredFor } = input;
  const local = devices.find((d) => d.key === LOCAL_DEVICE) ?? devices[0]!;
  const selfId = deviceIdOf(input.selfId ?? local.info.id);
  const multiDevice = managed && devices.length > 1;

  if (!multiDevice) {
    return {
      host: hostFromDevice(local, selfId, {
        multiDevice: false,
        resolving: false,
        ready: local.state.phase === "ready",
      }),
      waitingForAccount: false,
      waitingGraceFor: null,
    };
  }

  const hasReachableRemote = devices.some((d) => d.key !== LOCAL_DEVICE && d.info.online && !isReadOnly(d.status));
  if (account === null && accountLoadError === null) {
    if (hasReachableRemote && !accountGraceExpired) {
      return {
        host: hostFromDevice(local, selfId, { multiDevice: true, resolving: true, ready: false }),
        waitingForAccount: true,
        waitingGraceFor: null,
      };
    }
    return {
      host: hostFromDevice(local, selfId, {
        multiDevice: true,
        resolving: false,
        ready: local.state.phase === "ready",
      }),
      waitingForAccount: false,
      waitingGraceFor: null,
    };
  }

  if (account?.state !== "signed_in") {
    return {
      host: hostFromDevice(local, selfId, {
        multiDevice: true,
        resolving: false,
        ready: local.state.phase === "ready",
      }),
      waitingForAccount: false,
      waitingGraceFor: null,
    };
  }

  const graceCandidates = new Set<DeviceId>();
  const onlineCandidates = new Set<DeviceId>();
  if (selfId !== null) {
    graceCandidates.add(selfId);
    onlineCandidates.add(selfId);
  }
  const byId = new Map<DeviceId, DeviceView>();
  for (const d of devices) {
    if (d.key === LOCAL_DEVICE) continue;
    const id = deviceIdOf(d.info.id);
    if (id === null) continue;
    byId.set(id, d);
    if (d.info.online && !isReadOnly(d.status)) graceCandidates.add(id);
    if (d.info.online && d.status === "online") onlineCandidates.add(id);
  }

  const preferredId = pickHostId(account, graceCandidates);
  const preferredDevice = preferredId !== null && preferredId !== selfId ? (byId.get(preferredId) ?? local) : local;

  if (preferredDevice.key !== LOCAL_DEVICE && preferredDevice.status !== "online") {
    const preferredDeviceId = deviceIdOf(preferredDevice.info.id);
    if (preferredDeviceId !== null && graceExpiredFor === preferredDeviceId) {
      const fallbackId = pickHostId(account, onlineCandidates);
      const fallbackDevice = fallbackId !== null && fallbackId !== selfId ? (byId.get(fallbackId) ?? local) : local;
      return {
        host: hostFromDevice(fallbackDevice, selfId, {
          multiDevice: true,
          resolving: false,
          ready: fallbackDevice.state.phase === "ready",
        }),
        waitingForAccount: false,
        waitingGraceFor: null,
      };
    }
    return {
      host: hostFromDevice(preferredDevice, selfId, {
        multiDevice: true,
        resolving: false,
        ready: preferredDevice.state.phase === "ready",
      }),
      waitingForAccount: false,
      waitingGraceFor: preferredDeviceId,
    };
  }

  return {
    host: hostFromDevice(preferredDevice, selfId, {
      multiDevice: true,
      resolving: false,
      ready: preferredDevice.state.phase === "ready",
    }),
    waitingForAccount: false,
    waitingGraceFor: null,
  };
}

function sameRouterHost(a: RouterHost, b: RouterHost): boolean {
  return (
    a.key === b.key &&
    a.deviceId === b.deviceId &&
    a.name === b.name &&
    a.self === b.self &&
    a.multiDevice === b.multiDevice &&
    a.resolving === b.resolving &&
    a.ready === b.ready &&
    a.status === b.status &&
    a.vendor === b.vendor
  );
}

export function useRouterHost(fleet: { readonly managed: boolean; readonly devices: readonly DeviceView[]; readonly selfId: string | null }): RouterHost {
  const multiDevice = fleet.managed && fleet.devices.length > 1;
  const account = useAccount({ enabled: multiDevice });
  const [accountGraceExpired, setAccountGraceExpired] = useState(false);
  const [graceExpiredFor, setGraceExpiredFor] = useState<DeviceId | null>(null);

  useEffect(() => {
    if (!multiDevice || account.status !== null || account.loadError !== null) {
      setAccountGraceExpired(false);
    }
  }, [multiDevice, account.status, account.loadError]);

  const expiredDeviceStatus =
    graceExpiredFor === null ? undefined : fleet.devices.find((d) => d.info.id === graceExpiredFor)?.status;
  useEffect(() => {
    if (graceExpiredFor !== null && (expiredDeviceStatus === "online" || expiredDeviceStatus === undefined)) {
      setGraceExpiredFor(null);
    }
  }, [graceExpiredFor, expiredDeviceStatus]);

  const selection = useMemo(
    () =>
      selectRouterHost({
        managed: fleet.managed,
        devices: fleet.devices,
        selfId: fleet.selfId,
        account: account.status,
        accountLoadError: account.loadError,
        accountGraceExpired,
        graceExpiredFor,
      }),
    [fleet.managed, fleet.devices, fleet.selfId, account.status, account.loadError, accountGraceExpired, graceExpiredFor],
  );

  useEffect(() => {
    if (!selection.waitingForAccount) return;
    const timer = setTimeout(() => setAccountGraceExpired(true), ROUTER_HOST_FAILOVER_GRACE_MS);
    return () => clearTimeout(timer);
  }, [selection.waitingForAccount]);

  useEffect(() => {
    const targetId = selection.waitingGraceFor;
    if (targetId === null) return;
    const timer = setTimeout(() => setGraceExpiredFor(targetId), ROUTER_HOST_FAILOVER_GRACE_MS);
    return () => clearTimeout(timer);
  }, [selection.waitingGraceFor]);

  const prevRef = useRef<RouterHost | null>(null);
  const stable = prevRef.current !== null && sameRouterHost(prevRef.current, selection.host) ? prevRef.current : selection.host;
  prevRef.current = stable;
  return stable;
}
