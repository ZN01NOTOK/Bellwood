import type { Server } from "node:http";
import { LRUCache } from "lru-cache";
import {
  isAgentVendor,
  PROVIDER_AUTH_FLOW_TIMEOUT_MS,
  type AgentVendor,
  type ProviderAuthFlowSnapshot,
  type ProviderAuthRevision,
  type ProviderStatusItem,
} from "../../shared/index.ts";
import { parseLoopbackCallbackTarget } from "../../vendors/_common/setup/loopback-callback.ts";
import { closeServer, type RemoteOAuthListenHost, type VerifiedLoopbackTarget } from "./oauth-loopback-http.ts";
import type { ProxyTarget } from "./proxy.ts";
import type { Peers } from "./service.ts";

const MIN_UNPRIVILEGED_PORT = 1024;
const MAX_PORT = 65535;
const MAX_INSTANCE_ID_CHARS = 128;
const FORWARDED_FLOW_MIN_TTL_MS = 30_000;
const AUTH_ACTION_PATTERN = /^\/api\/providers\/([^/]+)\/auth\/(start|submit|cancel|api-key|logout)$/;

type ProviderProxyAction = "start" | "submit" | "cancel" | "api-key" | "logout";

export type ProviderProxyRoute =
  | { readonly kind: "status_list" }
  | { readonly kind: "auth_action"; readonly vendor: AgentVendor; readonly action: ProviderProxyAction };

export interface RemoteOAuthBridgeContext {
  readonly deviceId: string;
  readonly clientScope: string;
  readonly sessionId: string;
}

export type RemoteOAuthForwardSubmit = (
  target: ProxyTarget,
  vendor: AgentVendor,
  clientScope: string,
  body: { flowId: string; input: string },
  signal: AbortSignal,
) => Promise<{ ok: boolean; status: number }>;

interface RemoteOAuthSyncToken {
  readonly seq: number;
}

interface RemoteOAuthSyncMeta {
  readonly status?: number;
}

export interface RemoteOAuthBridgeOptions {
  peers: Pick<Peers, "target">;
  selfPort?: () => number | undefined;
  isSessionActive?: (sessionId: string) => boolean;
  maxBridges?: number;
  maxInvalidations?: number;
  maxInstances?: number;
  maxForwardedFlows?: number;
  forwardTimeoutMs?: number;
  now?: () => number;
  forwardSubmit?: RemoteOAuthForwardSubmit;
  listenHost?: RemoteOAuthListenHost;
}

export interface RemoteOAuthLoopbackBridge {
  beginSync(): RemoteOAuthSyncToken;
  syncFromProviderResponse(
    ctx: RemoteOAuthBridgeContext,
    route: ProviderProxyRoute,
    body: unknown,
    token?: RemoteOAuthSyncToken,
    meta?: RemoteOAuthSyncMeta,
  ): Promise<void>;
  releaseForSession(sessionId?: string): Promise<void>;
  releaseForDevice(deviceId: string): Promise<void>;
  pruneUntrustedDevices(): Promise<void>;
  close(): Promise<void>;
  activeCount(): number;
}

export interface ActiveBridge {
  readonly key: string;
  readonly deviceId: string;
  readonly vendor: AgentVendor;
  readonly clientScope: string;
  readonly sessionId: string;
  readonly flowId: string;
  readonly target: VerifiedLoopbackTarget;
  readonly expiresAt: number;
  readonly boundTokenSeq: number;
  revision: ProviderAuthRevision | null;
  readonly servers: Server[];
  readonly timer: NodeJS.Timeout;
  consumed: boolean;
}

export interface TrackedForward {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly key: string;
  readonly flowId: string;
  readonly revision: ProviderAuthRevision | null;
  readonly controller: AbortController;
  promise: Promise<void>;
}

export interface TrackedBind {
  readonly key: string;
  readonly deviceId: string;
  readonly sessionId: string;
  readonly port: number;
  readonly promise: Promise<void>;
}

export interface StoredRevision extends ProviderAuthRevision {
  readonly deviceId: string;
}

export interface ActiveInstance {
  readonly epoch: number;
  readonly instance: string;
}

interface BoundedWatermarkMap {
  record(key: string, seq: number): void;
  isNewerThan(key: string, tokenSeq: number): boolean;
  clear(): void;
}

export interface BridgeState {
  readonly options: RemoteOAuthBridgeOptions;
  readonly maxBridges: number;
  readonly forwardTimeoutMs: number;
  readonly now: () => number;
  readonly forwardSubmit: RemoteOAuthForwardSubmit;
  readonly listenHost: RemoteOAuthListenHost;
  readonly bridges: Map<string, ActiveBridge>;
  readonly forwardedFlows: LRUCache<string, number>;
  readonly lastAppliedRevision: LRUCache<string, StoredRevision>;
  readonly evictedFloorByInstance: LRUCache<string, number>;
  readonly activeInstanceByDevice: LRUCache<string, ActiveInstance>;
  localEpoch: number;
  globalInvalidatedAt: number;
  readonly sessionInvalidations: BoundedWatermarkMap;
  readonly deviceInvalidations: BoundedWatermarkMap;
  readonly inFlightBinds: Set<TrackedBind>;
  readonly inFlightByPort: Map<number, Promise<void>>;
  readonly inFlightForwards: Set<TrackedForward>;
  readonly closingServers: Set<Server>;
  readonly closingController: AbortController;
  closed: boolean;
}

export function parseProviderProxyRoute(method: string, rest: string): ProviderProxyRoute | null {
  const upperMethod = method.toUpperCase();
  const pathname = rest.split("?", 1)[0] ?? "";
  if (upperMethod === "GET" && pathname === "/api/providers") {
    return { kind: "status_list" };
  }
  if (upperMethod !== "POST") return null;
  const match = AUTH_ACTION_PATTERN.exec(pathname);
  if (match === null) return null;
  const vendor = match[1]!;
  if (!isAgentVendor(vendor)) return null;
  return { kind: "auth_action", vendor, action: match[2]! as ProviderProxyAction };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asProviderStatusItem(value: unknown): ProviderStatusItem | null {
  if (!isRecord(value) || !isAgentVendor(value.vendor)) return null;
  return value as unknown as ProviderStatusItem;
}

export function extractSingleItem(vendor: AgentVendor, body: unknown): ProviderStatusItem | null {
  const single = asProviderStatusItem(body);
  return single === null || single.vendor !== vendor ? null : single;
}

export function extractStatusList(body: unknown): ProviderStatusItem[] | null {
  if (!isRecord(body) || !Array.isArray(body.providers)) return null;
  const items: ProviderStatusItem[] = [];
  for (const entry of body.providers) {
    const item = asProviderStatusItem(entry);
    if (item !== null) items.push(item);
  }
  return items;
}

export function parseAuthRevision(raw: unknown): ProviderAuthRevision | null {
  if (!isRecord(raw) || typeof raw.instance !== "string") return null;
  if (typeof raw.epoch !== "number" || !Number.isSafeInteger(raw.epoch) || raw.epoch <= 0) return null;
  const instance = raw.instance.trim();
  if (instance === "" || instance.length > MAX_INSTANCE_ID_CHARS) return null;
  if (typeof raw.seq !== "number" || !Number.isSafeInteger(raw.seq) || raw.seq < 0) return null;
  return { epoch: raw.epoch, instance, seq: raw.seq };
}

export function is2xx(status: number): boolean {
  return status >= 200 && status < 300;
}

export function bridgeKeyOf(deviceId: string, vendor: AgentVendor, clientScope: string): string {
  return `${deviceId}:${vendor}:${clientScope}`;
}

export function instanceKeyOf(deviceId: string, epoch: number, instance: string): string {
  return `${deviceId}:${epoch}:${instance}`;
}

function flowKeyOf(key: string, flowId: string): string {
  return `${key}:${flowId}`;
}

export function parseEligibleTarget(
  flow: ProviderAuthFlowSnapshot,
  selfPort: number | undefined,
): VerifiedLoopbackTarget | null {
  if (flow.ownedByOtherClient || flow.phase !== "waiting_browser" || !flow.authorizeUrl) return null;
  const target = parseLoopbackCallbackTarget(flow.authorizeUrl);
  if (target === null || target.expectedState === null) return null;
  if (target.port < MIN_UNPRIVILEGED_PORT || target.port > MAX_PORT) return null;
  if (selfPort !== undefined && target.port === selfPort) return null;
  return { ...target, expectedState: target.expectedState };
}

export function sameTarget(a: VerifiedLoopbackTarget, b: VerifiedLoopbackTarget): boolean {
  return (
    a.hostname === b.hostname &&
    a.port === b.port &&
    a.pathname === b.pathname &&
    a.expectedState === b.expectedState
  );
}

export function createBoundedWatermarkMap(max: number): BoundedWatermarkMap {
  let evictedFloor = 0;
  const entries = new LRUCache<string, number>({
    max,
    dispose: (seq, _key, reason) => {
      // Advance a fail-closed watermark on eviction so older in-flight tokens never survive past capacity.
      if (reason === "evict" && seq > evictedFloor) evictedFloor = seq;
    },
  });
  return {
    record(key, seq) {
      const prev = entries.peek(key) ?? 0;
      entries.set(key, Math.max(prev, seq));
    },
    isNewerThan(key, tokenSeq) {
      return Math.max(entries.peek(key) ?? 0, evictedFloor) > tokenSeq;
    },
    clear() {
      entries.clear();
      evictedFloor = 0;
    },
  };
}

export function isSessionActive(state: BridgeState, sessionId: string): boolean {
  return state.options.isSessionActive === undefined ? true : state.options.isSessionActive(sessionId);
}

export function isPeerTrusted(state: BridgeState, deviceId: string): boolean {
  return state.options.peers.target(deviceId) !== null;
}

export function isPlane1Invalidated(state: BridgeState, seq: number, sessionId: string, deviceId: string): boolean {
  return (
    state.closed ||
    state.globalInvalidatedAt > seq ||
    state.sessionInvalidations.isNewerThan(sessionId, seq) ||
    state.deviceInvalidations.isNewerThan(deviceId, seq)
  );
}

export function isPlane1Live(state: BridgeState, seq: number, ctx: RemoteOAuthBridgeContext): boolean {
  return (
    !isPlane1Invalidated(state, seq, ctx.sessionId, ctx.deviceId) &&
    isSessionActive(state, ctx.sessionId) &&
    isPeerTrusted(state, ctx.deviceId)
  );
}

export function isSameInstance(
  a: Pick<ProviderAuthRevision, "epoch" | "instance">,
  b: Pick<ProviderAuthRevision, "epoch" | "instance">,
): boolean {
  return a.epoch === b.epoch && a.instance === b.instance;
}

export function isStaleInstance(
  candidate: Pick<ProviderAuthRevision, "epoch" | "instance">,
  reference: Pick<ProviderAuthRevision, "epoch" | "instance">,
): boolean {
  return candidate.epoch < reference.epoch || (candidate.epoch === reference.epoch && candidate.instance !== reference.instance);
}

function pruneSupersededDeviceState(state: BridgeState, deviceId: string, incoming: ProviderAuthRevision): void {
  const keepFloorKey = instanceKeyOf(deviceId, incoming.epoch, incoming.instance);
  const devicePrefix = `${deviceId}:`;
  for (const floorKey of [...state.evictedFloorByInstance.keys()]) {
    if (floorKey.startsWith(devicePrefix) && floorKey !== keepFloorKey) {
      state.evictedFloorByInstance.delete(floorKey);
    }
  }
  for (const [revKey, stored] of [...state.lastAppliedRevision.entries()]) {
    if (stored.deviceId === deviceId && !isSameInstance(stored, incoming)) {
      state.lastAppliedRevision.delete(revKey);
    }
  }
}

export type RevisionDecision =
  | { readonly kind: "drop" }
  | { readonly kind: "accept"; readonly supersededPriorInstance: boolean };

export function acceptAuthRevision(
  state: BridgeState,
  deviceId: string,
  key: string,
  incoming: ProviderAuthRevision,
): RevisionDecision {
  const active = state.activeInstanceByDevice.get(deviceId);
  if (active !== undefined && isStaleInstance(incoming, active)) {
    return { kind: "drop" };
  }

  const prev = state.lastAppliedRevision.get(key);
  if (prev !== undefined && isStaleInstance(incoming, prev)) {
    return { kind: "drop" };
  }
  const prevSameInstance = prev !== undefined && isSameInstance(prev, incoming);
  const floor = state.evictedFloorByInstance.get(instanceKeyOf(deviceId, incoming.epoch, incoming.instance)) ?? 0;
  const minSeq = prevSameInstance ? Math.max(prev.seq, floor) : floor;
  if (incoming.seq < minSeq) {
    return { kind: "drop" };
  }

  const supersededPriorInstance = active !== undefined && !isSameInstance(active, incoming);
  if (active === undefined || supersededPriorInstance) {
    pruneSupersededDeviceState(state, deviceId, incoming);
  }
  state.activeInstanceByDevice.set(deviceId, {
    epoch: incoming.epoch,
    instance: incoming.instance,
  });
  state.lastAppliedRevision.set(key, {
    deviceId,
    epoch: incoming.epoch,
    instance: incoming.instance,
    seq: incoming.seq,
  });
  return { kind: "accept", supersededPriorInstance };
}

export function isRevisionStillCurrent(
  state: BridgeState,
  deviceId: string,
  key: string,
  rev: ProviderAuthRevision,
): boolean {
  const active = state.activeInstanceByDevice.get(deviceId);
  if (active !== undefined && !isSameInstance(active, rev)) return false;
  const current = state.lastAppliedRevision.get(key);
  if (current !== undefined) {
    if (!isSameInstance(current, rev)) return false;
    if (current.seq > rev.seq) return false;
  }
  const floor = state.evictedFloorByInstance.get(instanceKeyOf(deviceId, rev.epoch, rev.instance)) ?? 0;
  return rev.seq >= floor;
}

function pruneForwardedFlows(state: BridgeState): void {
  const t = state.now();
  for (const [k, exp] of state.forwardedFlows.entries()) {
    if (t >= exp) state.forwardedFlows.delete(k);
  }
}

export function markFlowForwarded(state: BridgeState, key: string, flowId: string, expiresAt: number): void {
  pruneForwardedFlows(state);
  const fk = flowKeyOf(key, flowId);
  const current = state.now();
  const boundedExpiry = Math.min(
    Math.max(expiresAt, current + FORWARDED_FLOW_MIN_TTL_MS),
    current + PROVIDER_AUTH_FLOW_TIMEOUT_MS,
  );
  state.forwardedFlows.set(fk, boundedExpiry);
}

export function isFlowForwarded(state: BridgeState, key: string, flowId: string): boolean {
  const fk = flowKeyOf(key, flowId);
  const exp = state.forwardedFlows.peek(fk);
  if (exp === undefined) return false;
  if (state.now() >= exp) {
    state.forwardedFlows.delete(fk);
    return false;
  }
  return true;
}

function trackPortClose(state: BridgeState, port: number, done: Promise<void>): void {
  const prev = state.inFlightByPort.get(port);
  const tracked = (prev ? prev.catch(() => undefined) : Promise.resolve())
    .then(() => done)
    .finally(() => {
      if (state.inFlightByPort.get(port) === tracked) state.inFlightByPort.delete(port);
    });
  state.inFlightByPort.set(port, tracked);
}

export function closeBridgeSync(state: BridgeState, entry: ActiveBridge, markForwarded: boolean): void {
  if (entry.consumed) return;
  entry.consumed = true;
  if (state.bridges.get(entry.key) === entry) state.bridges.delete(entry.key);
  clearTimeout(entry.timer);
  if (markForwarded) markFlowForwarded(state, entry.key, entry.flowId, entry.expiresAt);
  const closePromises: Promise<void>[] = [];
  for (const s of entry.servers) {
    if (s.listening) {
      state.closingServers.add(s);
      closePromises.push(
        new Promise<void>((resolve) => {
          s.once("close", () => {
            state.closingServers.delete(s);
            resolve();
          });
          s.close();
        }),
      );
    }
    s.closeIdleConnections?.();
  }
  if (closePromises.length > 0) {
    trackPortClose(state, entry.target.port, Promise.all(closePromises).then(() => undefined));
  }
}

export function abortForwardsMatching(
  state: BridgeState,
  predicate: (fwd: Pick<TrackedForward, "deviceId" | "sessionId" | "key" | "flowId" | "revision">) => boolean,
): void {
  for (const fwd of state.inFlightForwards) {
    if (predicate(fwd)) fwd.controller.abort();
  }
}

export async function destroyBridgeEntry(state: BridgeState, entry: ActiveBridge): Promise<void> {
  if (state.bridges.get(entry.key) === entry) state.bridges.delete(entry.key);
  clearTimeout(entry.timer);
  entry.consumed = true;
  const closeTask = Promise.all(entry.servers.map((s) => closeServer(s, true))).then(() => undefined);
  trackPortClose(state, entry.target.port, closeTask);
  await closeTask;
}

export async function pruneExpiredBridges(state: BridgeState): Promise<void> {
  const t = state.now();
  const expired = [...state.bridges.values()].filter((entry) => t >= entry.expiresAt);
  if (expired.length === 0) return;
  await Promise.all(expired.map((entry) => destroyBridgeEntry(state, entry)));
}
