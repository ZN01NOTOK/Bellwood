import { LRUCache } from "lru-cache";
import { z } from "zod";
import { readBoundedJson } from "../../relay/lease-checkpoint.ts";
import { API_PATHS, isDeviceId, type DeviceId } from "../../shared/api.ts";
import {
  FEISHU_CONTROL_RETRY_MS,
  FEISHU_FORWARD_TIMEOUT_MS,
  FEISHU_INBOUND_PEER_UNSUPPORTED_TTL_MS,
  FEISHU_PEER_SYNC_RETRIES,
  MESH_MAX_DEVICES_PER_ACCOUNT,
  PM_CAPABILITY_OVERRIDES_MAX,
  ROUTER_CONFIG_SYNC_MAX_BYTES,
  ROUTER_CONFIG_SYNC_PEER_ONLINE_DELAY_MS,
  ROUTER_SYNC_REV_MAX,
} from "../../shared/limits.ts";
import { isValidCapabilityKey } from "../../shared/pm-capabilities.ts";
import type { RouterConfigSyncPayload } from "../../shared/router.ts";
import { AGENT_VENDORS } from "../../shared/vendors.ts";
import type { Mesh } from "../mesh/index.ts";

const capabilityBaseSchema = z.enum(["all", "none"]);

function checkCausalStamp(stamp: { rev: number; writer: string }, ctx: z.RefinementCtx): void {
  if (stamp.rev === 0) {
    if (stamp.writer !== "") {
      ctx.addIssue({ code: "custom", path: ["writer"], message: "writer must be empty when rev is 0" });
    }
    return;
  }
  if (!isDeviceId(stamp.writer)) {
    ctx.addIssue({ code: "custom", path: ["writer"], message: "writer must be a valid DeviceId when rev > 0" });
  }
}

const routerSettingsSyncSchema = z
  .strictObject({
    rev: z.number().int().min(0).max(ROUTER_SYNC_REV_MAX),
    writer: z.string().max(64),
    vendor: z.enum(AGENT_VENDORS).nullable(),
    model: z.string().max(256).nullable(),
    effort: z.string().max(64).nullable(),
  })
  .superRefine((value, ctx) => {
    checkCausalStamp(value, ctx);
    if (value.vendor === null && (value.model !== null || value.effort !== null)) {
      ctx.addIssue({ code: "custom", path: ["vendor"], message: "model and effort must be null when vendor is null" });
    }
  });

const routerCapabilitiesSyncSchema = z
  .strictObject({
    rev: z.number().int().min(0).max(ROUTER_SYNC_REV_MAX),
    writer: z.string().max(64),
    policy: z.strictObject({
      base: z.strictObject({
        skill: capabilityBaseSchema,
        mcp: capabilityBaseSchema,
        connector: capabilityBaseSchema,
      }),
      overrides: z.record(z.string(), z.boolean()),
    }),
  })
  .superRefine((value, ctx) => {
    checkCausalStamp(value, ctx);
    const keys = Object.keys(value.policy.overrides);
    if (keys.length > PM_CAPABILITY_OVERRIDES_MAX) {
      ctx.addIssue({
        code: "custom",
        path: ["policy", "overrides"],
        message: `too many capability overrides (max ${PM_CAPABILITY_OVERRIDES_MAX})`,
      });
    }
    for (const key of keys) {
      if (!isValidCapabilityKey(key)) {
        ctx.addIssue({ code: "custom", path: ["policy", "overrides", key], message: `invalid capability key: ${key}` });
        break;
      }
    }
  });

export const routerConfigSyncPayloadSchema: z.ZodType<RouterConfigSyncPayload> = z.strictObject({
  settings: routerSettingsSyncSchema,
  capabilities: routerCapabilitiesSyncSchema,
});

export interface RouterConfigSyncOptions {
  mesh: Pick<Mesh, "selfId" | "status" | "isOnline" | "request"> & { trust: Pick<Mesh["trust"], "list" | "get"> };
  exportConfig: () => RouterConfigSyncPayload;
  applyRemoteConfig: (remote: RouterConfigSyncPayload) => { config: RouterConfigSyncPayload };
  signal: AbortSignal;
  log: (line: string) => void;
  timeoutMs?: number;
  retryDelayMs?: (attempt: number) => number;
  peerOnlineDelayMs?: number;
}

export interface RouterConfigSync {
  onLocalConfigChanged(): void;
  onPeerOnline(peerId: DeviceId): void;
  onTrustChanged(): void;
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

export function createRouterConfigSync(options: RouterConfigSyncOptions): RouterConfigSync {
  const { mesh, exportConfig, applyRemoteConfig, log } = options;
  const timeoutMs = options.timeoutMs ?? FEISHU_FORWARD_TIMEOUT_MS;
  const delayFor = options.retryDelayMs ?? ((attempt: number) => FEISHU_CONTROL_RETRY_MS * attempt);
  const peerOnlineDelayMs = options.peerOnlineDelayMs ?? ROUTER_CONFIG_SYNC_PEER_ONLINE_DELAY_MS;
  const stopController = new AbortController();
  const lifeSignal = AbortSignal.any([options.signal, stopController.signal]);
  const inflight = new Set<Promise<void>>();
  const peerControllers = new Map<DeviceId, AbortController>();
  const unsupported = new LRUCache<DeviceId, true>({
    max: MESH_MAX_DEVICES_PER_ACCOUNT,
    ttl: FEISHU_INBOUND_PEER_UNSUPPORTED_TTL_MS,
  });

  const track = (task: Promise<void>): Promise<void> => {
    inflight.add(task);
    void task.finally(() => inflight.delete(task));
    return task;
  };

  const canReach = (peerId: DeviceId): boolean =>
    !lifeSignal.aborted &&
    mesh.status().state === "signed_in" &&
    mesh.isOnline(peerId) &&
    mesh.trust.get(peerId) !== undefined;

  const onlineTrustedPeers = (): DeviceId[] =>
    !lifeSignal.aborted && mesh.status().state === "signed_in"
      ? mesh.trust.list().filter(({ id }) => id !== mesh.selfId && mesh.isOnline(id)).map(({ id }) => id)
      : [];

  const clearController = (peerId: DeviceId, controller: AbortController) => {
    if (peerControllers.get(peerId) === controller) peerControllers.delete(peerId);
  };

  const syncOnce = async (peerId: DeviceId, signal: AbortSignal): Promise<void> => {
    if (signal.aborted || !canReach(peerId) || unsupported.has(peerId)) return;
    const payload = exportConfig();
    const res = await mesh.request(peerId, API_PATHS.peerRouterConfig, {
      method: "PUT",
      body: JSON.stringify(payload),
      timeoutMs,
      signal,
    });
    if (signal.aborted) {
      await res.body?.cancel().catch(() => {});
      return;
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      unsupported.set(peerId, true);
      return;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if (res.status >= 500 || res.status === 408 || res.status === 429) {
        throw new Error(`PUT router config HTTP ${res.status}`);
      }
      return;
    }
    const raw = await readBoundedJson(res, ROUTER_CONFIG_SYNC_MAX_BYTES);
    // Check abort after awaiting the response stream before touching SQLite during shutdown or device revocation.
    if (signal.aborted || !canReach(peerId)) return;
    const config = typeof raw === "object" && raw !== null && "config" in raw ? (raw as { config: unknown }).config : undefined;
    const parsed = routerConfigSyncPayloadSchema.safeParse(config);
    if (!parsed.success) return;
    applyRemoteConfig(parsed.data);
  };

  const syncPeer = (peerId: DeviceId, delayMs = 0): void => {
    if (!canReach(peerId) || unsupported.has(peerId)) return;
    peerControllers.get(peerId)?.abort();
    const controller = new AbortController();
    peerControllers.set(peerId, controller);
    const signal = AbortSignal.any([lifeSignal, controller.signal]);
    void track(
      (async () => {
        try {
          if (delayMs > 0) await waitForRetry(delayMs, signal);
          await syncOnce(peerId, signal);
        } catch (initialError) {
          if (signal.aborted) return;
          let lastError: unknown = initialError;
          for (let attempt = 1; attempt <= FEISHU_PEER_SYNC_RETRIES; attempt++) {
            if (signal.aborted || !canReach(peerId) || unsupported.has(peerId)) return;
            await waitForRetry(delayFor(attempt), signal);
            if (signal.aborted || !canReach(peerId) || unsupported.has(peerId)) return;
            try {
              await syncOnce(peerId, signal);
              return;
            } catch (error) {
              lastError = error;
            }
          }
          if (!signal.aborted) {
            log(`总助配置跨机同步给 ${peerId} 没成：${lastError instanceof Error ? lastError.message : String(lastError)}`);
          }
        } finally {
          clearController(peerId, controller);
        }
      })(),
    );
  };

  return {
    onLocalConfigChanged() {
      for (const peerId of onlineTrustedPeers()) syncPeer(peerId);
    },
    onPeerOnline(peerId) {
      unsupported.delete(peerId);
      // Presence reports a peer online before its LAN candidates; dialing now would pin the keep-alive link to the relay.
      syncPeer(peerId, peerOnlineDelayMs);
    },
    onTrustChanged() {
      for (const [peerId, controller] of peerControllers) {
        if (mesh.trust.get(peerId) === undefined) {
          controller.abort();
          peerControllers.delete(peerId);
        }
      }
      for (const peerId of [...unsupported.keys()]) {
        if (mesh.trust.get(peerId) === undefined) unsupported.delete(peerId);
      }
    },
    async close() {
      stopController.abort();
      for (const controller of peerControllers.values()) controller.abort();
      peerControllers.clear();
      unsupported.clear();
      await Promise.allSettled([...inflight]);
    },
  };
}
