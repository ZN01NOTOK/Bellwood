import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import type { DeviceInfo } from "../shared/index.ts";
import { createAutoReloader, installAutoReloadListeners, type AutoReloadEnv, type AutoReloader } from "./auto-reload.ts";
import { ApiError, createClient, fetchDevices, localClient, type HubClient } from "./client.ts";
import { reconnectDelay } from "./connection.ts";
import { DeviceHub } from "./device-hub.ts";
import { LOCAL_DEVICE, deviceStatus, isDeviceWritable, placeholderSelf, sameDeviceInfo, type DeviceKey, type DeviceRead, type DeviceView } from "./devices.ts";
import { queryClient, useHubQueryClient } from "./query-client.ts";
import { manageReads } from "./read-cache.ts";
import { bindSelfDevice, onReadScopeRemoved, revokeReadScope } from "./read-scope.ts";
import { parseRoute } from "./route.ts";

export interface DevicesSnapshot {
  devices: readonly DeviceView[];
  selfId: string | null;
  managed: boolean;
  listed: boolean;
  listFailed: boolean;
}

export class DevicesStore {
  private readonly hubs = new Map<DeviceKey, DeviceHub>();
  private infos: readonly DeviceInfo[] | null = null;
  private prevDevices: readonly DeviceView[] = [];
  private managed = false;
  readonly store: StoreApi<DevicesSnapshot>;
  readonly reads: StoreApi<ReadonlyMap<DeviceKey, DeviceRead>> = createStore(() => new Map());
  private running = false;
  private listTimer: ReturnType<typeof setTimeout> | undefined;
  private listAttempt = 0;
  private listGen = 0;
  private listController: AbortController | null = null;
  private readonly fingerprints = new Map<DeviceKey, DeviceInfo["fingerprint"]>();
  private offReads: (() => void) | null = null;

  private readonly clientFor: (key: DeviceKey) => HubClient;
  private readonly autoReload: AutoReloader;
  private readonly qc: QueryClient;

  constructor(clientFor: (key: DeviceKey) => HubClient = defaultClientFor, routed?: DeviceKey, autoReloadEnv?: Partial<AutoReloadEnv>, qc: QueryClient = queryClient) {
    this.clientFor = clientFor;
    this.qc = qc;
    this.autoReload = createAutoReloader({
      isStreaming: () => [...this.hubs.values()].some((hub) => hub.streams.hasActiveDeltaStream() || hub.state.sessions.some((s) => s.streamingText != null)),
      ...autoReloadEnv,
    });
    const refreshIfRunning = () => {
      if (this.running) void this.refresh();
    };
    this.add(
      new DeviceHub(
        LOCAL_DEVICE,
        this.clientFor(LOCAL_DEVICE),
        this.changed,
        qc,
        refreshIfRunning,
        (bootId) => this.autoReload.observeBoot(bootId),
        refreshIfRunning,
      ),
    );
    if (routed !== undefined && routed !== LOCAL_DEVICE) {
      this.add(new DeviceHub(routed, this.clientFor(routed), this.changed, qc));
    }
    this.store = createStore<DevicesSnapshot>(() => this.build());
    this.updateReads();
  }

  private add(hub: DeviceHub): DeviceHub {
    this.hubs.set(hub.key, hub);
    hub.access.subscribe(this.updateReads);
    return hub;
  }

  private updateReads = (): void => {
    const before = this.reads.getState();
    const next = new Map<DeviceKey, DeviceRead>();
    for (const { key, status, state, lastOnlineAt } of this.prevDevices) {
      const { confirmed, recovering } = this.hubs.get(key)!.access.getState();
      const writable = isDeviceWritable(status, state) && confirmed && !recovering;
      const old = before.get(key);
      const same = old?.status === status && old.writable === writable && (status === "online" || old.lastOnlineAt === lastOnlineAt);
      next.set(key, same ? old : { status, lastOnlineAt, writable });
    }
    if (next.size !== before.size || [...next].some(([key, read]) => before.get(key) !== read)) this.reads.setState(next, true);
  };

  subscribe = (listener: (state: DevicesSnapshot, prevState: DevicesSnapshot) => void): (() => void) => this.store.subscribe(listener);

  getSnapshot = (): DevicesSnapshot => this.store.getState();

  private changed = (): void => {
    const next = this.build();
    this.updateReads();
    this.store.setState(next, true);
  };

  private build(): DevicesSnapshot {
    const now = Date.now();
    const local = this.hubs.get(LOCAL_DEVICE)!;
    const selfInfo = this.infos?.find((d) => d.self) ?? placeholderSelf(local.state.server.platform);
    const others = (this.infos ?? []).filter((d) => !d.self);
    const prevByKey = new Map(this.prevDevices.map((d) => [d.key, d]));
    const view = (key: DeviceKey, info: DeviceInfo): DeviceView[] => {
      const hub = this.hubs.get(key);
      if (!hub) return [];
      const status = deviceStatus(hub.state, hub.link, now);
      const lastOnlineAt = hub.link.lastOnlineAt;
      const prev = prevByKey.get(key);
      if (prev !== undefined && prev.info === info && prev.state === hub.state && prev.status === status && prev.lastOnlineAt === lastOnlineAt) {
        return [prev];
      }
      return [{ key, info, state: hub.state, status, lastOnlineAt }];
    };
    const nextDevices = [...view(LOCAL_DEVICE, selfInfo), ...others.flatMap((info) => view(info.id, info))];
    const devices =
      nextDevices.length === this.prevDevices.length && nextDevices.every((d, i) => d === this.prevDevices[i])
        ? this.prevDevices
        : nextDevices;
    this.prevDevices = devices;
    return {
      devices,
      selfId: this.infos?.find((d) => d.self)?.id ?? null,
      managed: this.managed,
      listed: this.infos !== null,
      listFailed: this.infos === null && this.listAttempt > 0,
    };
  }

  hub(key: DeviceKey): DeviceHub {
    return this.hubs.get(key) ?? this.hubs.get(LOCAL_DEVICE)!;
  }

  start(): void {
    this.running = true;
    this.offReads?.();
    const offCache = manageReads(this.qc);
    const offScope = onReadScopeRemoved((scope) => {
      if (scope.kind !== "session" && scope.kind !== "account") return;
      for (const key of [...this.hubs.keys()]) if (key !== LOCAL_DEVICE) this.drop(key);
      this.infos = this.infos?.filter((info) => info.self) ?? null;
      if (scope.kind === "account") void this.refresh();
      this.changed();
    });
    this.offReads = () => {
      offScope();
      offCache();
    };
    installAutoReloadListeners();
    for (const hub of this.hubs.values()) hub.start();
    void this.refresh();
  }

  dispose(): void {
    this.running = false;
    this.listGen++;
    this.listController?.abort();
    this.listController = null;
    clearTimeout(this.listTimer);
    this.autoReload.dispose();
    this.offReads?.();
    this.offReads = null;
    for (const hub of this.hubs.values()) hub.dispose();
  }

  refresh = async (): Promise<void> => {
    if (!this.running) return;
    clearTimeout(this.listTimer);
    this.listController?.abort();
    const controller = new AbortController();
    this.listController = controller;
    const gen = ++this.listGen;
    let infos: readonly DeviceInfo[];
    try {
      infos = (await fetchDevices(controller.signal)).devices;
    } catch (err) {
      if (!this.running || gen !== this.listGen) return;
      if (err instanceof ApiError && err.status === 404) {
        this.listAttempt = 0;
        this.managed = false;
        this.setDevices([]);
        return;
      }
      this.listTimer = setTimeout(() => void this.refresh(), reconnectDelay(this.listAttempt++));
      this.changed();
      return;
    } finally {
      if (this.listController === controller) this.listController = null;
    }
    if (!this.running || gen !== this.listGen) return;
    this.listAttempt = 0;
    this.managed = true;
    this.setDevices(infos);
  };

  private drop(key: DeviceKey): void {
    this.hubs.get(key)?.dispose();
    this.hubs.delete(key);
    this.fingerprints.delete(key);
  }

  setDevices(infos: readonly DeviceInfo[]): void {
    bindSelfDevice(infos.find((d) => d.self)?.id ?? null);
    const prevById = new Map((this.infos ?? []).map((d) => [d.id, d]));
    this.infos = infos.map((next) => {
      const prev = prevById.get(next.id);
      return prev !== undefined && sameDeviceInfo(prev, next) ? prev : next;
    });
    const listed = new Map(infos.filter((d) => !d.self).map((d) => [d.id, d.fingerprint]));
    for (const key of [...this.hubs.keys()]) {
      const known = this.fingerprints.get(key) ?? null;
      const next = listed.get(key) ?? null;
      if (key === LOCAL_DEVICE || (listed.has(key) && (known === null || next === null || known === next))) continue;
      this.drop(key);
      revokeReadScope({ kind: "device", device: key });
    }
    for (const [key, fingerprint] of listed) if (fingerprint !== null) this.fingerprints.set(key, fingerprint);
    for (const info of infos) {
      if (info.self) continue;
      const existing = this.hubs.get(info.id);
      if (existing !== undefined) {
        const { phase } = existing.state;
        // A listed computer that refused us is asked once per list, since the list is where a new pairing shows up.
        if (this.running && info.online && (phase === "unauthorized" || (phase === "error" && !prevById.get(info.id)?.online))) {
          void existing.reload();
        }
        continue;
      }
      const hub = this.add(new DeviceHub(info.id, this.clientFor(info.id), this.changed, this.qc));
      if (this.running) hub.start();
    }
    this.changed();
  }
}

function defaultClientFor(key: DeviceKey): HubClient {
  return key === LOCAL_DEVICE ? localClient : createClient(key);
}

export function useDevices() {
  const qc = useHubQueryClient();
  const [store] = useState(() => new DevicesStore(defaultClientFor, parseRoute(window.location.hash)?.device, undefined, qc));
  useEffect(() => {
    store.start();
    return () => store.dispose();
  }, [store]);
  const snapshot = useStore(store.store);
  // Stable reference so downstream useCallback consumers keep their memo.
  const hub = useCallback((key: DeviceKey) => store.hub(key), [store]);
  return { ...snapshot, hub, refresh: store.refresh, reads: store.reads };
}
