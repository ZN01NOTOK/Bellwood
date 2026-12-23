import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import type { DeviceInfo } from "../shared/index.ts";
import { createAutoReloader, installAutoReloadListeners, type AutoReloadEnv, type AutoReloader } from "./auto-reload.ts";
import { ApiError, createClient, fetchDevices, localClient, type HubClient } from "./client.ts";
import { reconnectDelay } from "./connection.ts";
import { DeviceHub } from "./device-hub.ts";
import { LOCAL_DEVICE, deviceStatus, isDeviceWritable, placeholderSelf, sameDeviceInfo, sameFingerprint, type DeviceKey, type DeviceRead, type DeviceView } from "./devices.ts";
import { queryClient, useHubQueryClient } from "./query-client.ts";
import { manageReads } from "./read-cache.ts";
import { bindSelfDevice, onReadScopeRemoved, revokeReadScopes } from "./read-scope.ts";
import type { ReadsStore } from "./read-view.ts";
import { parseRoute } from "./route.ts";
import type { WaitingSource } from "./use-waiting.ts";
import { deviceWaitingOf, type DeviceWaiting } from "./waiting-cards.ts";
import { WaitingBudget } from "./waiting-reader.ts";

export interface DevicesSnapshot {
  devices: readonly DeviceView[];
  selfId: string | null;
  managed: boolean;
  listed: boolean;
  listFailed: boolean;
  /** What each listed computer allows right now, always of the same moment as `devices`. */
  reads: ReadonlyMap<DeviceKey, DeviceRead>;
  /** Waiting cards of each listed computer, also of the same moment, so two screens cannot show different numbers. */
  waiting: ReadonlyMap<DeviceKey, DeviceWaiting>;
}

export class DevicesStore {
  private readonly hubs = new Map<DeviceKey, DeviceHub>();
  private infos: readonly DeviceInfo[] | null = null;
  private prevDevices: readonly DeviceView[] = [];
  private prevReads: ReadonlyMap<DeviceKey, DeviceRead> = new Map();
  private prevWaiting: ReadonlyMap<DeviceKey, DeviceWaiting> = new Map();
  private readonly waitingBudget = new WaitingBudget();
  private managed = false;
  readonly store: StoreApi<DevicesSnapshot>;
  readonly reads: ReadsStore = {
    getState: () => this.store.getState().reads,
    getInitialState: () => this.store.getInitialState().reads,
    subscribe: (listener) => this.store.subscribe((next, prev) => {
      if (next.reads !== prev.reads) listener(next.reads, prev.reads);
    }),
    live: {
      getState: () => this.store.getState(),
      getInitialState: () => this.store.getInitialState(),
      subscribe: (listener) => this.store.subscribe(listener),
      ensureConversation: (device, id) => this.hubs.get(device)?.ensureConversation(id),
    },
  };
  readonly waiting: WaitingSource = {
    getState: () => this.store.getState(),
    getInitialState: () => this.store.getInitialState(),
    subscribe: (listener) => this.store.subscribe(listener),
    hub: (key) => this.hubs.get(key) ?? null,
  };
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
        this.waitingBudget,
      ),
    );
    if (routed !== undefined && routed !== LOCAL_DEVICE) this.addRemote(routed);
    this.store = createStore<DevicesSnapshot>(() => this.build());
  }

  private add(hub: DeviceHub): DeviceHub {
    this.hubs.set(hub.key, hub);
    return hub;
  }

  private addRemote(key: DeviceKey): DeviceHub {
    const hub = this.add(new DeviceHub(key, this.clientFor(key), this.changed, this.qc, undefined, undefined, undefined, this.waitingBudget));
    hub.proxyConfirms = () => this.hub(LOCAL_DEVICE).state.server.confirmsUpstream === true;
    return hub;
  }

  /** Takes computers out in one step. They stop reporting first, so nobody sees a list with only some of them gone. */
  private remove(keys: readonly DeviceKey[]): void {
    const gone = keys.map((key) => this.hubs.get(key)!);
    for (const key of keys) {
      this.hubs.delete(key);
      this.fingerprints.delete(key);
    }
    for (const hub of gone) hub.dispose();
  }

  private readsOf(devices: readonly DeviceView[]): ReadonlyMap<DeviceKey, DeviceRead> {
    const before = this.prevReads;
    const next = new Map<DeviceKey, DeviceRead>();
    for (const { key, status, state, lastOnlineAt } of devices) {
      const writable = isDeviceWritable(status, state);
      const old = before.get(key);
      const same = old?.status === status && old.writable === writable && (status === "online" || old.lastOnlineAt === lastOnlineAt);
      next.set(key, same ? old : { status, lastOnlineAt, writable });
    }
    if (next.size !== before.size || [...next].some(([key, read]) => before.get(key) !== read)) this.prevReads = next;
    return this.prevReads;
  }

  private waitingOf(devices: readonly DeviceView[]): ReadonlyMap<DeviceKey, DeviceWaiting> {
    const next = new Map(devices.map(({ key, state }) => [key, deviceWaitingOf(state, key)]));
    if (next.size !== this.prevWaiting.size || [...next].some(([key, waiting]) => this.prevWaiting.get(key) !== waiting)) this.prevWaiting = next;
    return this.prevWaiting;
  }

  subscribe = (listener: (state: DevicesSnapshot, prevState: DevicesSnapshot) => void): (() => void) => this.store.subscribe(listener);

  getSnapshot = (): DevicesSnapshot => this.store.getState();

  private changed = (): void => {
    this.store.setState(this.build(), true);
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
      // Every upstream frame moves lastOnlineAt, which nothing reads while the device is online.
      const sameContact = status === "online" || prev?.lastOnlineAt === lastOnlineAt;
      if (prev !== undefined && prev.info === info && prev.state === hub.state && prev.status === status && sameContact) return [prev];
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
      reads: this.readsOf(devices),
      waiting: this.waitingOf(devices),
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
      this.remove([...this.hubs.keys()].filter((key) => key !== LOCAL_DEVICE));
      this.infos = this.infos?.filter((info) => info.self) ?? null;
      this.changed();
      if (scope.kind === "account") void this.refresh();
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

  setDevices(infos: readonly DeviceInfo[]): void {
    bindSelfDevice(infos.find((d) => d.self)?.id ?? null);
    const prevById = new Map((this.infos ?? []).map((d) => [d.id, d]));
    const listed = new Map(infos.filter((d) => !d.self).map((d) => [d.id, d.fingerprint]));
    const gone = [...this.hubs.keys()].filter((key) => key !== LOCAL_DEVICE && !(listed.has(key) && sameFingerprint(this.fingerprints.get(key), listed.get(key))));
    const added = new Set<DeviceHub>();
    revokeReadScopes(gone.map((device) => ({ kind: "device", device })), () => {
      this.infos = infos.map((next) => {
        const prev = prevById.get(next.id);
        return prev !== undefined && sameDeviceInfo(prev, next) ? prev : next;
      });
      this.remove(gone);
      for (const [key, fingerprint] of listed) if (fingerprint !== null) this.fingerprints.set(key, fingerprint);
      for (const key of listed.keys()) if (!this.hubs.has(key)) added.add(this.addRemote(key));
      this.changed();
    });
    if (!this.running) return;
    // Only now: a computer paired again under the same id must not take the end of its earlier pairing for its own.
    for (const hub of added) hub.start();
    for (const { id, self, online } of infos) {
      const hub = this.hubs.get(id);
      if (self || hub === undefined || added.has(hub) || !online) continue;
      const { phase } = hub.state;
      // A listed computer that refused us is asked once per list, since the list is where a new pairing shows up.
      if (phase === "unauthorized") void hub.reload();
      else if (!(prevById.get(id)?.online ?? phase !== "error")) hub.wake();
    }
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
  return { ...snapshot, hub, refresh: store.refresh, reads: store.reads, waitingSource: store.waiting };
}
