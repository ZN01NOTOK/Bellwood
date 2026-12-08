import { readBoundedJson } from "../../relay/lease-checkpoint.ts";
import { API_PATHS, type DeviceId } from "../../shared/api.ts";
import type { PmId } from "../../shared/domain.ts";
import type { FeishuChatId } from "../../shared/feishu.ts";
import {
  FEISHU_CONTROL_RETRY_MS,
  FEISHU_FORWARD_TIMEOUT_MS,
  FEISHU_INBOUND_CHECKPOINT_PLAINTEXT_MAX_BYTES,
  FEISHU_PEER_SYNC_RETRIES,
} from "../../shared/limits.ts";
import type { CenterLease, Mesh } from "../mesh/index.ts";
import { feishuPeerAppSyncSchema, type FeishuPeerAppSync } from "./account-bot.ts";
import { parseFeishuInboundStateSnapshot, type FeishuInboundPeerPort } from "./inbound-checkpoint.ts";
import type { FeishuService } from "./service.ts";

export function createFeishuLease(mesh: Mesh, device: DeviceId, service: () => FeishuService | undefined): {
  lease: CenterLease;
  unsubscribe: () => void;
} {
  const inAccountMode = () => {
    const state = mesh.status().state;
    return state === "signed_in" || state === "awaiting_approval";
  };
  const accountLease = mesh.lease("feishu", {
    eligible: () => service()?.eligibleForLease() ?? false,
    connect: () => { void service()?.syncLeaseConnection(); },
    disconnect: async () => {
      if (inAccountMode()) await service()?.syncLeaseConnection();
    },
  });
  const holding = () => !inAccountMode() || accountLease.holding();
  const holder = () => holding() ? device : accountLease.holder();
  let previous = holding();
  const listeners = new Set<(holder: DeviceId | null) => void>();
  const notify = () => {
    const current = holding();
    if (current === previous) return;
    previous = current;
    for (const listener of listeners) listener(holder());
  };
  const refresh = () => {
    accountLease.refresh();
    notify();
  };
  const offs = [accountLease.onChange(notify), mesh.onChange(refresh)];
  return {
    lease: {
      holding,
      holder,
      epoch: () => inAccountMode() ? accountLease.epoch?.() ?? null : null,
      refresh,
      onChange(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      close: () => accountLease.close(),
    },
    unsubscribe: () => { for (const off of offs) off(); },
  };
}

export function createFeishuPeerCheckpointPort(mesh: Mesh): FeishuInboundPeerPort {
  const path = API_PATHS.peerFeishuInboundState;
  return {
    onlinePeers: () => mesh.status().state === "signed_in"
      ? mesh.trust.list().filter(({ id }) => id !== mesh.selfId && mesh.isOnline(id)).map(({ id }) => id)
      : [],
    async fetchPeerState(id, signal) {
      const res = await mesh.request(id, path, signal === undefined ? {} : { signal });
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        return { kind: res.status === 404 ? "unsupported" : "unavailable" };
      }
      const data = await readBoundedJson(res, FEISHU_INBOUND_CHECKPOINT_PLAINTEXT_MAX_BYTES + 64);
      if (typeof data !== "object" || data === null || !("state" in data)) return { kind: "unavailable" };
      if (data.state === null) return { kind: "ok", state: null };
      const state = parseFeishuInboundStateSnapshot(data.state);
      return state === null ? { kind: "unavailable" } : { kind: "ok", state };
    },
    async pushPeerState(id, state, signal) {
      const res = await mesh.request(id, path, {
        method: "PUT", body: JSON.stringify(state), ...(signal === undefined ? {} : { signal }),
      });
      void res.body?.cancel().catch(() => {});
      return { kind: res.status === 204 ? "ok" : res.status === 404 ? "unsupported" : "unavailable" };
    },
  };
}

export interface FeishuPeerSyncOptions {
  mesh: Pick<Mesh, "selfId" | "status" | "isOnline" | "request"> & { trust: Pick<Mesh["trust"], "list" | "get"> };
  feishu: () => Pick<FeishuService, "exportPeerApp" | "applyPeerApp" | "localPmChats"> | undefined;
  signal: AbortSignal;
  log: (line: string) => void;
  timeoutMs?: number;
  retryDelayMs?: (attempt: number) => number;
}

export interface FeishuPeerSync {
  pushApp(sync: FeishuPeerAppSync): Promise<void>;
  pullApp(): Promise<void>;
  pushChats(chats: { chatId: FeishuChatId; pmId: PmId }[]): void;
  onPeerOnline(peerId: DeviceId): void;
  close(): Promise<void>;
}

function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal.addEventListener("abort", finish, { once: true });
  });
}

function configuredScore(item: Extract<FeishuPeerAppSync, { kind: "configured" }>): number {
  return (item.ownerOpenId !== null ? 2 : 0) + (item.routerChatId !== null ? 1 : 0);
}

function isFresherPeerApp(candidate: FeishuPeerAppSync, current: FeishuPeerAppSync): boolean {
  if (candidate.updatedAt !== current.updatedAt) return candidate.updatedAt > current.updatedAt;
  if (candidate.kind === "disconnected" && current.kind !== "disconnected") return true;
  if (candidate.kind === "configured" && current.kind === "configured" && candidate.appId === current.appId) {
    return configuredScore(candidate) > configuredScore(current);
  }
  return false;
}

function pickFresherPeerApp(list: readonly FeishuPeerAppSync[]): FeishuPeerAppSync | null {
  let best: FeishuPeerAppSync | null = null;
  for (const item of list) {
    if (best === null || isFresherPeerApp(item, best)) best = item;
  }
  return best;
}

export function createFeishuPeerSync(options: FeishuPeerSyncOptions): FeishuPeerSync {
  const { mesh, feishu, log } = options;
  const timeoutMs = options.timeoutMs ?? FEISHU_FORWARD_TIMEOUT_MS;
  const delayFor = options.retryDelayMs ?? ((attempt: number) => FEISHU_CONTROL_RETRY_MS * attempt);
  const stopController = new AbortController();
  const lifeSignal = AbortSignal.any([options.signal, stopController.signal]);
  const inflight = new Set<Promise<void>>();
  const peerAppControllers = new Map<DeviceId, AbortController>();
  const peerChatControllers = new Map<DeviceId, AbortController>();
  let pullController: AbortController | null = null;

  const track = (task: Promise<void>): Promise<void> => {
    inflight.add(task);
    void task.finally(() => inflight.delete(task));
    return task;
  };

  const onlineTrustedPeers = (): DeviceId[] =>
    !lifeSignal.aborted && mesh.status().state === "signed_in"
      ? mesh.trust.list().filter(({ id }) => id !== mesh.selfId && mesh.isOnline(id)).map(({ id }) => id)
      : [];

  const canReach = (peerId: DeviceId): boolean =>
    !lifeSignal.aborted && mesh.status().state === "signed_in" && mesh.isOnline(peerId) && mesh.trust.get(peerId) !== undefined;

  const replaceController = (map: Map<DeviceId, AbortController>, peerId: DeviceId): { controller: AbortController; signal: AbortSignal } => {
    map.get(peerId)?.abort();
    const controller = new AbortController();
    map.set(peerId, controller);
    return { controller, signal: AbortSignal.any([lifeSignal, controller.signal]) };
  };

  const clearController = (map: Map<DeviceId, AbortController>, peerId: DeviceId, controller: AbortController) => {
    if (map.get(peerId) === controller) map.delete(peerId);
  };

  const logPeerError = (peerId: DeviceId, error: unknown) => {
    if (lifeSignal.aborted) return;
    log(`飞书跨机同步给 ${peerId} 没成：${error instanceof Error ? error.message : String(error)}`);
  };

  const sendAppOnce = async (peerId: DeviceId, sync: FeishuPeerAppSync, signal: AbortSignal): Promise<void> => {
    if (signal.aborted || !canReach(peerId)) return;
    const res = await mesh.request(peerId, API_PATHS.peerFeishuApp, {
      method: "PUT",
      body: JSON.stringify(sync),
      timeoutMs,
      signal,
    });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error(`PUT app HTTP ${res.status}`);
  };

  const sendChatsOnce = async (peerId: DeviceId, chats: { chatId: FeishuChatId; pmId: PmId }[], signal: AbortSignal): Promise<void> => {
    if (signal.aborted || !canReach(peerId) || chats.length === 0) return;
    const res = await mesh.request(peerId, API_PATHS.peerFeishuChats, {
      method: "POST",
      body: JSON.stringify({ chats }),
      timeoutMs,
      signal,
    });
    await res.body?.cancel().catch(() => {});
    if (!res.ok) throw new Error(`POST chats HTTP ${res.status}`);
  };

  const fetchAppOnce = async (peerId: DeviceId, signal: AbortSignal): Promise<FeishuPeerAppSync | null> => {
    if (signal.aborted || !canReach(peerId)) return null;
    const res = await mesh.request(peerId, API_PATHS.peerFeishuApp, { timeoutMs, signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status >= 500) throw new Error(`GET app HTTP ${res.status}`);
      return null;
    }
    const raw = (await res.json()) as { app?: unknown };
    if (signal.aborted) return null;
    const parsed = feishuPeerAppSyncSchema.safeParse(raw?.app);
    return parsed.success ? parsed.data : null;
  };

  const scheduleRetries = (
    map: Map<DeviceId, AbortController>,
    peerId: DeviceId,
    controller: AbortController,
    signal: AbortSignal,
    initialError: unknown,
    run: () => Promise<void>,
  ) => {
    void track((async () => {
      let lastError = initialError;
      try {
        for (let attempt = 1; attempt <= FEISHU_PEER_SYNC_RETRIES; attempt++) {
          if (signal.aborted || !canReach(peerId)) break;
          await waitForRetry(delayFor(attempt), signal);
          if (signal.aborted || !canReach(peerId)) return;
          try {
            await run();
            return;
          } catch (error) {
            lastError = error;
          }
        }
        if (!signal.aborted) logPeerError(peerId, lastError);
      } finally {
        clearController(map, peerId, controller);
      }
    })());
  };

  const runPeerTask = (
    map: Map<DeviceId, AbortController>,
    peerId: DeviceId,
    run: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> => {
    if (!canReach(peerId)) return Promise.resolve();
    const { controller, signal } = replaceController(map, peerId);
    return track((async () => {
      try {
        await run(signal);
        clearController(map, peerId, controller);
      } catch (error) {
        if (signal.aborted) {
          clearController(map, peerId, controller);
          return;
        }
        scheduleRetries(map, peerId, controller, signal, error, () => run(signal));
      }
    })());
  };

  const applyFetchedApp = async (peerId: DeviceId, signal: AbortSignal, skipWhenConfigured: boolean): Promise<void> => {
    const synced = await fetchAppOnce(peerId, signal);
    if (synced === null || signal.aborted) return;
    const svc = feishu();
    if (svc === undefined || signal.aborted) return;
    if (skipWhenConfigured && svc.exportPeerApp()?.kind === "configured") return;
    await svc.applyPeerApp(synced);
  };

  const pushAppToPeer = (peerId: DeviceId, sync: FeishuPeerAppSync): Promise<void> =>
    runPeerTask(peerAppControllers, peerId, (signal) => sendAppOnce(peerId, sync, signal));

  const pushChatsToPeer = (peerId: DeviceId, chats: { chatId: FeishuChatId; pmId: PmId }[]): void => {
    if (chats.length === 0) return;
    void runPeerTask(peerChatControllers, peerId, (signal) => sendChatsOnce(peerId, chats, signal));
  };

  const pullAppFromPeer = (peerId: DeviceId): void => {
    void runPeerTask(peerAppControllers, peerId, (signal) => applyFetchedApp(peerId, signal, false));
  };

  const reconcileTombstoneWithPeer = (peerId: DeviceId, sync: FeishuPeerAppSync): void => {
    void runPeerTask(peerAppControllers, peerId, async (signal) => {
      await sendAppOnce(peerId, sync, signal);
      if (signal.aborted) return;
      await applyFetchedApp(peerId, signal, true);
    });
  };

  return {
    async pushApp(sync) {
      pullController?.abort();
      pullController = null;
      const peers = onlineTrustedPeers();
      if (peers.length === 0) return;
      await Promise.allSettled(peers.map((peerId) => pushAppToPeer(peerId, sync)));
    },
    async pullApp() {
      const peers = onlineTrustedPeers();
      if (peers.length === 0) return;
      pullController?.abort();
      const controller = new AbortController();
      pullController = controller;
      const pullSignal = AbortSignal.any([lifeSignal, controller.signal]);
      await track((async () => {
        try {
          const results = await Promise.allSettled(peers.map((peerId) => fetchAppOnce(peerId, pullSignal)));
          if (pullSignal.aborted) return;
          const found: FeishuPeerAppSync[] = [];
          for (let i = 0; i < results.length; i++) {
            const item = results[i]!;
            if (item.status === "fulfilled") {
              if (item.value !== null) found.push(item.value);
            } else {
              logPeerError(peers[i]!, item.reason);
            }
          }
          const chosen = pickFresherPeerApp(found);
          if (chosen === null || pullSignal.aborted) return;
          const svc = feishu();
          if (svc === undefined || pullSignal.aborted || svc.exportPeerApp()?.kind === "configured") return;
          await svc.applyPeerApp(chosen);
        } finally {
          if (pullController === controller) pullController = null;
        }
      })());
    },
    pushChats(chats) {
      if (chats.length === 0) return;
      for (const peerId of onlineTrustedPeers()) pushChatsToPeer(peerId, chats);
    },
    onPeerOnline(peerId) {
      if (!canReach(peerId)) return;
      const svc = feishu();
      if (svc === undefined) return;
      const app = svc.exportPeerApp();
      if (app?.kind === "configured") void pushAppToPeer(peerId, app);
      else if (app?.kind === "disconnected") reconcileTombstoneWithPeer(peerId, app);
      else pullAppFromPeer(peerId);
      const chats = svc.localPmChats();
      if (chats.length > 0) pushChatsToPeer(peerId, chats);
    },
    async close() {
      stopController.abort();
      pullController?.abort();
      pullController = null;
      for (const controller of peerAppControllers.values()) controller.abort();
      peerAppControllers.clear();
      for (const controller of peerChatControllers.values()) controller.abort();
      peerChatControllers.clear();
      await Promise.allSettled([...inflight]);
    },
  };
}
