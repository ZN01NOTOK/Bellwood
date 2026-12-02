import type { Server } from "node:http";
import { LRUCache } from "lru-cache";
import {
  isAgentVendor,
  PROVIDER_AUTH_FLOW_TIMEOUT_MS,
  type AgentVendor,
  type ProviderAuthFlowSnapshot,
  type ProviderStatusItem,
} from "../../shared/index.ts";
import { parseLoopbackCallbackTarget } from "../../vendors/_common/setup/loopback-callback.ts";
import { closeServer, type RemoteOAuthListenHost, type VerifiedLoopbackTarget } from "./oauth-loopback-http.ts";
import type { ProxyTarget } from "./proxy.ts";
import type { Peers } from "./service.ts";

const MIN_UNPRIVILEGED_PORT = 1024;
const MAX_PORT = 65535;
const MAX_FLOW_ID_CHARS = 128;
const RETIRED_FLOW_MIN_TTL_MS = 30_000;
const AUTH_ACTION_PATTERN = /^\/api\/providers\/([^/]+)\/auth\/(start|submit|cancel|api-key|logout)$/;

type ProviderProxyAction = "start" | "submit" | "cancel" | "api-key" | "logout";

type ProviderProxyRoute =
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
  readonly requestFlowId?: string;
}

export interface RemoteOAuthBridgeOptions {
  peers: Pick<Peers, "target">;
  selfPort?: () => number | undefined;
  isSessionActive?: (sessionId: string) => boolean;
  maxBridges?: number;
  maxInvalidations?: number;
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

type BridgeOperation =
  | { readonly op: "start"; readonly vendor: AgentVendor; readonly opSeq: number; readonly status: number }
  | {
      readonly op: "submit";
      readonly vendor: AgentVendor;
      readonly opSeq: number;
      readonly status: number;
      readonly requestFlowId?: string;
    }
  | {
      readonly op: "cancel";
      readonly vendor: AgentVendor;
      readonly opSeq: number;
      readonly status: number;
      readonly requestFlowId?: string;
    }
  | { readonly op: "vendor_reset"; readonly vendor: AgentVendor; readonly opSeq: number; readonly status: number }
  | { readonly op: "read"; readonly opSeq: number; readonly status: number };

export interface ActiveBridge {
  readonly key: string;
  readonly deviceId: string;
  readonly vendor: AgentVendor;
  readonly clientScope: string;
  readonly sessionId: string;
  readonly flowId: string;
  readonly target: VerifiedLoopbackTarget;
  readonly expiresAt: number;
  startSeq: number;
  readonly boundSeq: number;
  readonly servers: Server[];
  readonly timer: NodeJS.Timeout;
  consumed: boolean;
}

export interface TrackedForward {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly key: string;
  readonly flowId: string;
  readonly startSeq: number;
  readonly controller: AbortController;
  promise: Promise<void>;
}

interface BoundedWatermarkMap {
  record(key: string, seq: number): void;
  isNewerThan(key: string, tokenSeq: number): boolean;
  ownSeq(key: string): number;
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
  readonly retiredFlows: LRUCache<string, number>;
  readonly inFlightByKey: Map<string, Promise<void>>;
  readonly inFlightMeta: Map<string, { deviceId: string; sessionId: string; count: number }>;
  epochSeq: number;
  globalInvalidatedAt: number;
  readonly sessionInvalidations: BoundedWatermarkMap;
  readonly deviceInvalidations: BoundedWatermarkMap;
  readonly latestStartSeq: BoundedWatermarkMap;
  readonly vendorResetSeq: BoundedWatermarkMap;
  readonly vendorReadCutoffSeq: BoundedWatermarkMap;
  readonly bindingPorts: Set<number>;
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

export function parseRequestFlowId(body: unknown): string | undefined {
  if (!isRecord(body) || typeof body.flowId !== "string") return undefined;
  const flowId = body.flowId.trim();
  if (flowId === "" || flowId.length > MAX_FLOW_ID_CHARS) return undefined;
  return flowId;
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

export function is2xx(status: number): boolean {
  return status >= 200 && status < 300;
}

export function toBridgeOperation(route: ProviderProxyRoute, opSeq: number, meta?: RemoteOAuthSyncMeta): BridgeOperation {
  const status = meta?.status ?? 200;
  if (route.kind === "status_list") return { op: "read", opSeq, status };
  const { vendor, action } = route;
  if (action === "start") return { op: "start", vendor, opSeq, status };
  if (action === "submit") {
    return {
      op: "submit",
      vendor,
      opSeq,
      status,
      ...(meta?.requestFlowId !== undefined ? { requestFlowId: meta.requestFlowId } : {}),
    };
  }
  if (action === "cancel") {
    return {
      op: "cancel",
      vendor,
      opSeq,
      status,
      ...(meta?.requestFlowId !== undefined ? { requestFlowId: meta.requestFlowId } : {}),
    };
  }
  return { op: "vendor_reset", vendor, opSeq, status };
}

export function bridgeKeyOf(deviceId: string, vendor: AgentVendor, clientScope: string): string {
  return `${deviceId}:${vendor}:${clientScope}`;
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
    ownSeq(key) {
      return entries.peek(key) ?? 0;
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

export function isTerminalFlowPhase(phase: ProviderAuthFlowSnapshot["phase"]): boolean {
  return phase === "succeeded" || phase === "failed" || phase === "cancelled" || phase === "expired";
}

export function isStartStale(state: BridgeState, opSeq: number, key: string): boolean {
  return state.latestStartSeq.isNewerThan(key, opSeq) || state.vendorResetSeq.isNewerThan(key, opSeq);
}

export function isReadStale(
  state: BridgeState,
  opSeq: number,
  key: string,
  existing: ActiveBridge | undefined,
): boolean {
  return (
    (existing !== undefined && existing.boundSeq > opSeq) ||
    state.latestStartSeq.isNewerThan(key, opSeq) ||
    state.vendorResetSeq.isNewerThan(key, opSeq) ||
    state.vendorReadCutoffSeq.isNewerThan(key, opSeq)
  );
}

function pruneRetiredFlows(state: BridgeState): void {
  const t = state.now();
  for (const [k, exp] of state.retiredFlows.entries()) {
    if (t >= exp) state.retiredFlows.delete(k);
  }
}

export function markFlowRetired(state: BridgeState, key: string, flowId: string, expiresAt: number): void {
  pruneRetiredFlows(state);
  const fk = flowKeyOf(key, flowId);
  const current = state.now();
  const boundedExpiry = Math.min(Math.max(expiresAt, current + RETIRED_FLOW_MIN_TTL_MS), current + PROVIDER_AUTH_FLOW_TIMEOUT_MS);
  state.retiredFlows.set(fk, boundedExpiry);
}

export function isFlowRetired(state: BridgeState, key: string, flowId: string): boolean {
  const fk = flowKeyOf(key, flowId);
  const exp = state.retiredFlows.peek(fk);
  if (exp === undefined) return false;
  if (state.now() >= exp) {
    state.retiredFlows.delete(fk);
    return false;
  }
  return true;
}

export function retireAndCloseBridgeSync(state: BridgeState, entry: ActiveBridge): void {
  if (entry.consumed) return;
  entry.consumed = true;
  if (state.bridges.get(entry.key) === entry) state.bridges.delete(entry.key);
  clearTimeout(entry.timer);
  markFlowRetired(state, entry.key, entry.flowId, entry.expiresAt);
  for (const s of entry.servers) {
    if (s.listening) {
      state.closingServers.add(s);
      s.once("close", () => state.closingServers.delete(s));
      s.close();
    }
    s.closeIdleConnections?.();
  }
}

export function abortForwardsMatching(
  state: BridgeState,
  predicate: (fwd: Pick<TrackedForward, "deviceId" | "sessionId" | "key" | "flowId" | "startSeq">) => boolean,
): void {
  for (const fwd of state.inFlightForwards) {
    if (predicate(fwd)) fwd.controller.abort();
  }
}

export async function destroyBridgeEntry(state: BridgeState, entry: ActiveBridge, retire: boolean): Promise<void> {
  if (state.bridges.get(entry.key) === entry) state.bridges.delete(entry.key);
  clearTimeout(entry.timer);
  if (retire) markFlowRetired(state, entry.key, entry.flowId, entry.expiresAt);
  entry.consumed = true;
  await Promise.all(entry.servers.map((s) => closeServer(s, true)));
}

async function pruneExpiredBridges(state: BridgeState): Promise<void> {
  const t = state.now();
  const expired = [...state.bridges.values()].filter((entry) => t >= entry.expiresAt);
  await Promise.all(expired.map((entry) => destroyBridgeEntry(state, entry, true)));
}

export function runSerialized(state: BridgeState, key: string, task: () => Promise<void>): Promise<void> {
  const prev = state.inFlightByKey.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tracked = next.finally(() => {
    if (state.inFlightByKey.get(key) === tracked) state.inFlightByKey.delete(key);
  });
  state.inFlightByKey.set(key, tracked);
  return tracked;
}

export async function withSerializedKey(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  key: string,
  opSeq: number,
  task: (existing: ActiveBridge | undefined) => Promise<void>,
): Promise<void> {
  const prevMeta = state.inFlightMeta.get(key);
  state.inFlightMeta.set(key, {
    deviceId: ctx.deviceId,
    sessionId: ctx.sessionId,
    count: (prevMeta?.count ?? 0) + 1,
  });

  try {
    await runSerialized(state, key, async () => {
      if (isPlane1Invalidated(state, opSeq, ctx.sessionId, ctx.deviceId)) return;
      await pruneExpiredBridges(state);
      if (isPlane1Invalidated(state, opSeq, ctx.sessionId, ctx.deviceId)) return;

      const existing = state.bridges.get(key);
      if (!isSessionActive(state, ctx.sessionId) || !isPeerTrusted(state, ctx.deviceId)) {
        if (existing !== undefined) await destroyBridgeEntry(state, existing, true);
        return;
      }
      await task(existing);
    });
  } finally {
    const cur = state.inFlightMeta.get(key);
    if (cur !== undefined) {
      if (cur.count <= 1) state.inFlightMeta.delete(key);
      else cur.count -= 1;
    }
  }
}
