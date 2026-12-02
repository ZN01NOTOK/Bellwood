import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { LRUCache } from "lru-cache";
import {
  isAgentVendor,
  MAX_REMOTE_OAUTH_BRIDGE_INVALIDATIONS,
  MAX_REMOTE_OAUTH_BRIDGES,
  PEER_CLIENT_SCOPE_HEADER,
  PEER_PROXY_HEADERS_TIMEOUT_MS,
  PROVIDER_AUTH_FLOW_TIMEOUT_MS,
  type AgentVendor,
  type ProviderAuthFlowSnapshot,
  type ProviderStatusItem,
} from "../../shared/index.ts";
import { parseLoopbackCallbackTarget } from "../../vendors/_common/setup/loopback-callback.ts";
import { agentFetch } from "../mesh/agent-fetch.ts";
import {
  bindLoopbackServers,
  closeServer,
  inspectIncomingRequest,
  listenLoopbackHost,
  renderCallbackHtml,
  sendBridgeResponse,
  type RemoteOAuthListenHost,
  type VerifiedLoopbackTarget,
} from "./oauth-loopback-http.ts";
import type { ProxyTarget } from "./proxy.ts";
import type { Peers } from "./service.ts";

export { listenLoopbackHost, type RemoteOAuthListenHost } from "./oauth-loopback-http.ts";

const MIN_UNPRIVILEGED_PORT = 1024;
const MAX_PORT = 65535;
const RETIRED_FLOW_MIN_TTL_MS = 30_000;
const AUTH_ACTION_PATTERN = /^\/api\/providers\/([^/]+)\/auth\/(start|submit|cancel|api-key|logout)$/;

export type ProviderProxyAction = "start" | "submit" | "cancel" | "api-key" | "logout";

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

export interface RemoteOAuthSyncToken {
  readonly seq: number;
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
  beginVendorStart(deviceId: string, vendor: AgentVendor, clientScope: string): RemoteOAuthSyncToken;
  syncFromProviderResponse(
    ctx: RemoteOAuthBridgeContext,
    route: ProviderProxyRoute,
    body: unknown,
    token?: RemoteOAuthSyncToken,
  ): Promise<void>;
  releaseForVendor(deviceId: string, vendor: AgentVendor, clientScope: string): Promise<void>;
  releaseForSession(sessionId?: string): Promise<void>;
  releaseForDevice(deviceId: string): Promise<void>;
  pruneUntrustedDevices(): Promise<void>;
  close(): Promise<void>;
  activeCount(): number;
}

interface ActiveBridge {
  readonly key: string;
  readonly deviceId: string;
  readonly vendor: AgentVendor;
  readonly clientScope: string;
  readonly sessionId: string;
  readonly flowId: string;
  readonly target: VerifiedLoopbackTarget;
  readonly expiresAt: number;
  readonly boundSeq: number;
  readonly servers: Server[];
  readonly timer: NodeJS.Timeout;
  consumed: boolean;
}

interface TrackedForward {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly key: string;
  readonly controller: AbortController;
  promise: Promise<void>;
}

interface BoundedInvalidationMap {
  record(key: string, seq: number): void;
  invalidatedAfter(key: string, tokenSeq: number): boolean;
  clear(): void;
}

interface BridgeState {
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
  readonly sessionInvalidations: BoundedInvalidationMap;
  readonly deviceInvalidations: BoundedInvalidationMap;
  readonly vendorInvalidations: BoundedInvalidationMap;
  readonly vendorWriteSeq: BoundedInvalidationMap;
  readonly vendorReadCutoffSeq: BoundedInvalidationMap;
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

const defaultForwardSubmit: RemoteOAuthForwardSubmit = async (target, vendor, clientScope, body, signal) => {
  const res = await agentFetch(target.agent, `/api/providers/${encodeURIComponent(vendor)}/auth/submit`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      [PEER_CLIENT_SCOPE_HEADER]: clientScope,
    },
    body: JSON.stringify(body),
    signal,
  });
  await res.body?.cancel();
  return { ok: res.ok, status: res.status };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asProviderStatusItem(value: unknown): ProviderStatusItem | null {
  if (!isRecord(value) || !isAgentVendor(value.vendor)) return null;
  return value as unknown as ProviderStatusItem;
}

function extractItems(route: ProviderProxyRoute, body: unknown): ProviderStatusItem[] | null {
  if (route.kind === "status_list") {
    if (!isRecord(body) || !Array.isArray(body.providers)) return null;
    const items: ProviderStatusItem[] = [];
    for (const entry of body.providers) {
      const item = asProviderStatusItem(entry);
      if (item !== null) items.push(item);
    }
    return items;
  }
  const single = asProviderStatusItem(body);
  return single === null || single.vendor !== route.vendor ? null : [single];
}

function bridgeKeyOf(deviceId: string, vendor: AgentVendor, clientScope: string): string {
  return `${deviceId}:${vendor}:${clientScope}`;
}

function flowKeyOf(key: string, flowId: string): string {
  return `${key}:${flowId}`;
}

function parseEligibleTarget(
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

function sameTarget(a: VerifiedLoopbackTarget, b: VerifiedLoopbackTarget): boolean {
  return (
    a.hostname === b.hostname &&
    a.port === b.port &&
    a.pathname === b.pathname &&
    a.expectedState === b.expectedState
  );
}

function createBoundedInvalidationMap(max: number): BoundedInvalidationMap {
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
    invalidatedAfter(key, tokenSeq) {
      return Math.max(entries.peek(key) ?? 0, evictedFloor) > tokenSeq;
    },
    clear() {
      entries.clear();
      evictedFloor = 0;
    },
  };
}

function isTokenInvalidated(
  state: BridgeState,
  tokenSeq: number,
  sessionId: string,
  deviceId: string,
  key: string,
): boolean {
  return (
    state.globalInvalidatedAt > tokenSeq ||
    state.sessionInvalidations.invalidatedAfter(sessionId, tokenSeq) ||
    state.deviceInvalidations.invalidatedAfter(deviceId, tokenSeq) ||
    state.vendorInvalidations.invalidatedAfter(key, tokenSeq)
  );
}

function isSessionActive(state: BridgeState, sessionId: string): boolean {
  return state.options.isSessionActive === undefined ? true : state.options.isSessionActive(sessionId);
}

function isPeerTrusted(state: BridgeState, deviceId: string): boolean {
  return state.options.peers.target(deviceId) !== null;
}

function isTerminalFlowPhase(phase: ProviderAuthFlowSnapshot["phase"]): boolean {
  return phase === "succeeded" || phase === "failed" || phase === "cancelled" || phase === "expired";
}

function isSyncStale(
  state: BridgeState,
  tokenSeq: number,
  routeKind: ProviderProxyRoute["kind"],
  key: string,
): boolean {
  if (state.vendorWriteSeq.invalidatedAfter(key, tokenSeq)) return true;
  return routeKind === "status_list" && state.vendorReadCutoffSeq.invalidatedAfter(key, tokenSeq);
}

function recordAuthActionCommit(state: BridgeState, key: string, tokenSeq: number): number {
  state.vendorWriteSeq.record(key, tokenSeq);
  const commitSeq = ++state.epochSeq;
  state.vendorReadCutoffSeq.record(key, commitSeq);
  return commitSeq;
}

function recordReadBindCommit(state: BridgeState, key: string): number {
  const commitSeq = ++state.epochSeq;
  state.vendorReadCutoffSeq.record(key, commitSeq);
  return commitSeq;
}

function isSyncAllowed(
  state: BridgeState,
  tokenSeq: number,
  routeKind: ProviderProxyRoute["kind"],
  ctx: RemoteOAuthBridgeContext,
  key: string,
): boolean {
  return (
    !state.closed &&
    !isTokenInvalidated(state, tokenSeq, ctx.sessionId, ctx.deviceId, key) &&
    !isSyncStale(state, tokenSeq, routeKind, key) &&
    isSessionActive(state, ctx.sessionId) &&
    isPeerTrusted(state, ctx.deviceId)
  );
}

function pruneRetiredFlows(state: BridgeState): void {
  const t = state.now();
  for (const [k, exp] of state.retiredFlows.entries()) {
    if (t >= exp) state.retiredFlows.delete(k);
  }
}

function markFlowRetired(state: BridgeState, key: string, flowId: string, expiresAt: number): void {
  pruneRetiredFlows(state);
  const fk = flowKeyOf(key, flowId);
  const current = state.now();
  const boundedExpiry = Math.min(Math.max(expiresAt, current + RETIRED_FLOW_MIN_TTL_MS), current + PROVIDER_AUTH_FLOW_TIMEOUT_MS);
  state.retiredFlows.set(fk, boundedExpiry);
}

function isFlowRetired(state: BridgeState, key: string, flowId: string): boolean {
  const fk = flowKeyOf(key, flowId);
  const exp = state.retiredFlows.peek(fk);
  if (exp === undefined) return false;
  if (state.now() >= exp) {
    state.retiredFlows.delete(fk);
    return false;
  }
  return true;
}

function retireAndCloseBridgeSync(state: BridgeState, entry: ActiveBridge): void {
  if (entry.consumed) return;
  entry.consumed = true;
  if (state.bridges.get(entry.key) === entry) state.bridges.delete(entry.key);
  clearTimeout(entry.timer);
  markFlowRetired(state, entry.key, entry.flowId, entry.expiresAt);
  for (const s of entry.servers) {
    state.closingServers.add(s);
    s.once("close", () => state.closingServers.delete(s));
    s.close();
    s.closeIdleConnections?.();
  }
}

function abortForwardsMatching(
  state: BridgeState,
  predicate: (fwd: Pick<TrackedForward, "deviceId" | "sessionId" | "key">) => boolean,
): void {
  for (const fwd of state.inFlightForwards) {
    if (predicate(fwd)) fwd.controller.abort();
  }
}

async function destroyBridgeEntry(state: BridgeState, entry: ActiveBridge, retire: boolean): Promise<void> {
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

function runSerialized(state: BridgeState, key: string, task: () => Promise<void>): Promise<void> {
  const prev = state.inFlightByKey.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tracked = next.finally(() => {
    if (state.inFlightByKey.get(key) === tracked) state.inFlightByKey.delete(key);
  });
  state.inFlightByKey.set(key, tracked);
  return tracked;
}

function handleCallbackRequest(
  state: BridgeState,
  entry: ActiveBridge,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  if (
    entry.consumed ||
    state.closed ||
    !isSessionActive(state, entry.sessionId) ||
    isTokenInvalidated(state, entry.boundSeq, entry.sessionId, entry.deviceId, entry.key)
  ) {
    retireAndCloseBridgeSync(state, entry);
    sendBridgeResponse(res, 410, "text/plain; charset=utf-8", "Sign-in session is no longer active.");
    return;
  }
  if (state.options.peers.target(entry.deviceId) === null) {
    retireAndCloseBridgeSync(state, entry);
    sendBridgeResponse(res, 502, "text/html; charset=utf-8", renderCallbackHtml(false));
    return;
  }
  const check = inspectIncomingRequest(req, entry.target);
  if (check.kind === "favicon") {
    sendBridgeResponse(res, 204, null);
    return;
  }
  if (check.kind === "reject") {
    sendBridgeResponse(res, check.status, "text/plain; charset=utf-8", "Invalid sign-in callback.", check.extraHeaders);
    return;
  }

  // Consume synchronously before any await so concurrent retries cannot double-forward.
  retireAndCloseBridgeSync(state, entry);

  const forwardController = new AbortController();
  const tracked: TrackedForward = {
    deviceId: entry.deviceId,
    sessionId: entry.sessionId,
    key: entry.key,
    controller: forwardController,
    promise: Promise.resolve(),
  };
  tracked.promise = (async () => {
    try {
      if (
        state.closed ||
        forwardController.signal.aborted ||
        !isSessionActive(state, entry.sessionId) ||
        isTokenInvalidated(state, entry.boundSeq, entry.sessionId, entry.deviceId, entry.key)
      ) {
        sendBridgeResponse(res, 410, "text/html; charset=utf-8", renderCallbackHtml(false));
        return;
      }
      const peerTarget = state.options.peers.target(entry.deviceId);
      if (peerTarget === null) {
        sendBridgeResponse(res, 502, "text/html; charset=utf-8", renderCallbackHtml(false));
        return;
      }
      const signal = AbortSignal.any([
        state.closingController.signal,
        forwardController.signal,
        AbortSignal.timeout(state.forwardTimeoutMs),
      ]);
      const result = await state.forwardSubmit(
        peerTarget,
        entry.vendor,
        entry.clientScope,
        { flowId: entry.flowId, input: check.callbackUrl },
        signal,
      );
      if (result.ok) {
        sendBridgeResponse(res, 200, "text/html; charset=utf-8", renderCallbackHtml(true));
      } else {
        const status = result.status >= 400 && result.status < 500 ? 400 : 502;
        sendBridgeResponse(res, status, "text/html; charset=utf-8", renderCallbackHtml(false));
      }
    } catch {
      sendBridgeResponse(res, 502, "text/html; charset=utf-8", renderCallbackHtml(false));
    } finally {
      for (const s of entry.servers) s.closeIdleConnections?.();
    }
  })().finally(() => {
    state.inFlightForwards.delete(tracked);
  });
  state.inFlightForwards.add(tracked);
}

async function reconcileBridgeItem(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  route: ProviderProxyRoute,
  item: ProviderStatusItem,
  tokenSeq: number,
): Promise<void> {
  const key = bridgeKeyOf(ctx.deviceId, item.vendor, ctx.clientScope);
  const prevMeta = state.inFlightMeta.get(key);
  state.inFlightMeta.set(key, {
    deviceId: ctx.deviceId,
    sessionId: ctx.sessionId,
    count: (prevMeta?.count ?? 0) + 1,
  });

  try {
    await runSerialized(state, key, async () => {
      if (state.closed || isTokenInvalidated(state, tokenSeq, ctx.sessionId, ctx.deviceId, key)) return;
      await pruneExpiredBridges(state);
      if (state.closed || isTokenInvalidated(state, tokenSeq, ctx.sessionId, ctx.deviceId, key)) return;

      const existing = state.bridges.get(key);
      if (!isSessionActive(state, ctx.sessionId) || !isPeerTrusted(state, ctx.deviceId)) {
        if (existing !== undefined) await destroyBridgeEntry(state, existing, true);
        return;
      }

      const flow = item.authFlow;
      if (isSyncStale(state, tokenSeq, route.kind, key)) {
        // Terminal phases are absorbing per flowId, so a matching flow can still close even out of order.
        if (flow !== null && !flow.ownedByOtherClient && isTerminalFlowPhase(flow.phase)) {
          markFlowRetired(state, key, flow.flowId, flow.expiresAt);
          if (existing !== undefined && existing.flowId === flow.flowId) {
            await destroyBridgeEntry(state, existing, true);
          }
        }
        return;
      }

      const isAuthAction = route.kind === "auth_action";
      const commitIfAction = () => {
        if (isAuthAction) recordAuthActionCommit(state, key, tokenSeq);
      };
      const destroyExisting = async (entry: ActiveBridge, retire: boolean) => {
        await destroyBridgeEntry(state, entry, retire);
        if (!isAuthAction) state.vendorReadCutoffSeq.record(key, tokenSeq);
      };

      if (flow === null || flow.ownedByOtherClient) {
        if (existing !== undefined) await destroyExisting(existing, true);
        commitIfAction();
        return;
      }

      const flowAlreadyRetired = isFlowRetired(state, key, flow.flowId);

      if (flow.phase === "starting") {
        if (existing !== undefined && existing.flowId !== flow.flowId && !flowAlreadyRetired) {
          await destroyExisting(existing, true);
        }
        commitIfAction();
        return;
      }

      if (isTerminalFlowPhase(flow.phase)) {
        markFlowRetired(state, key, flow.flowId, flow.expiresAt);
        if (existing !== undefined && (existing.flowId === flow.flowId || !flowAlreadyRetired)) {
          await destroyExisting(existing, true);
        }
        commitIfAction();
        return;
      }

      if (flow.phase !== "waiting_browser") {
        const retireIncoming = flow.phase === "waiting_device_code" || (isAuthAction && route.action === "submit");
        if (retireIncoming) markFlowRetired(state, key, flow.flowId, flow.expiresAt);
        if (existing !== undefined) {
          if (existing.flowId === flow.flowId) await destroyExisting(existing, retireIncoming);
          else if (!flowAlreadyRetired) await destroyExisting(existing, true);
        }
        commitIfAction();
        return;
      }

      if (flowAlreadyRetired) {
        if (existing !== undefined && existing.flowId === flow.flowId) await destroyExisting(existing, true);
        commitIfAction();
        return;
      }

      const target = parseEligibleTarget(flow, state.options.selfPort?.());
      if (target === null) {
        if (existing !== undefined) await destroyExisting(existing, true);
        commitIfAction();
        return;
      }

      const remainingMs = Math.min(flow.expiresAt - state.now(), PROVIDER_AUTH_FLOW_TIMEOUT_MS);
      if (remainingMs <= 0) {
        markFlowRetired(state, key, flow.flowId, flow.expiresAt);
        if (existing !== undefined && existing.flowId === flow.flowId) await destroyExisting(existing, true);
        commitIfAction();
        return;
      }

      if (existing !== undefined && existing.flowId === flow.flowId && sameTarget(existing.target, target)) {
        commitIfAction();
        return;
      }
      if (existing !== undefined) {
        await destroyBridgeEntry(state, existing, true);
      }

      if (!isSyncAllowed(state, tokenSeq, route.kind, ctx, key) || isFlowRetired(state, key, flow.flowId)) return;
      if (state.bridges.size + state.bindingPorts.size >= state.maxBridges || state.bindingPorts.has(target.port)) {
        commitIfAction();
        return;
      }
      for (const other of state.bridges.values()) {
        if (other.target.port === target.port) {
          commitIfAction();
          return;
        }
      }

      state.bindingPorts.add(target.port);
      let entryRef: ActiveBridge | null = null;
      let servers: Server[] | null;
      try {
        servers = await bindLoopbackServers(
          target,
          (req, res) => {
            if (entryRef === null) {
              sendBridgeResponse(res, 503, "text/plain; charset=utf-8", "Sign-in bridge is initializing.");
              return;
            }
            handleCallbackRequest(state, entryRef, req, res);
          },
          state.listenHost,
        );
      } finally {
        state.bindingPorts.delete(target.port);
      }
      if (servers === null) {
        if (isSyncAllowed(state, tokenSeq, route.kind, ctx, key)) commitIfAction();
        return;
      }

      const syncStillAllowed = isSyncAllowed(state, tokenSeq, route.kind, ctx, key);
      if (!syncStillAllowed || isFlowRetired(state, key, flow.flowId) || state.bridges.size >= state.maxBridges) {
        await Promise.all(servers.map((s) => closeServer(s, true)));
        if (syncStillAllowed) commitIfAction();
        return;
      }

      const commitSeq = isAuthAction
        ? recordAuthActionCommit(state, key, tokenSeq)
        : recordReadBindCommit(state, key);
      const localExpiresAt = state.now() + remainingMs;
      const timer = setTimeout(() => {
        if (entryRef !== null) void destroyBridgeEntry(state, entryRef, true);
      }, remainingMs);
      timer.unref();

      const entry: ActiveBridge = {
        key,
        deviceId: ctx.deviceId,
        vendor: item.vendor,
        clientScope: ctx.clientScope,
        sessionId: ctx.sessionId,
        flowId: flow.flowId,
        target,
        expiresAt: localExpiresAt,
        boundSeq: commitSeq,
        servers,
        timer,
        consumed: false,
      };
      entryRef = entry;
      state.bridges.set(key, entry);
    });
  } finally {
    const cur = state.inFlightMeta.get(key);
    if (cur !== undefined) {
      if (cur.count <= 1) state.inFlightMeta.delete(key);
      else cur.count -= 1;
    }
  }
}

async function releaseKeysMatching(
  state: BridgeState,
  predicate: (meta: { deviceId: string; sessionId: string }) => boolean,
): Promise<void> {
  const keys = new Set<string>();
  for (const [key, entry] of state.bridges) {
    if (predicate({ deviceId: entry.deviceId, sessionId: entry.sessionId })) keys.add(key);
  }
  for (const [key, meta] of state.inFlightMeta) {
    if (predicate(meta)) keys.add(key);
  }
  await Promise.all(
    [...keys].map((key) =>
      runSerialized(state, key, async () => {
        const entry = state.bridges.get(key);
        if (entry !== undefined) await destroyBridgeEntry(state, entry, true);
      }),
    ),
  );
}

async function releaseDevice(state: BridgeState, deviceId: string): Promise<void> {
  state.deviceInvalidations.record(deviceId, ++state.epochSeq);
  abortForwardsMatching(state, (fwd) => fwd.deviceId === deviceId);
  await releaseKeysMatching(state, (meta) => meta.deviceId === deviceId);
}

export function createRemoteOAuthLoopbackBridge(options: RemoteOAuthBridgeOptions): RemoteOAuthLoopbackBridge {
  const maxBridges = options.maxBridges ?? MAX_REMOTE_OAUTH_BRIDGES;
  const maxInvalidations = options.maxInvalidations ?? MAX_REMOTE_OAUTH_BRIDGE_INVALIDATIONS;
  const maxRetiredFlows = Math.max(MAX_REMOTE_OAUTH_BRIDGES * 8, maxBridges * 8);
  const state: BridgeState = {
    options,
    maxBridges,
    forwardTimeoutMs: options.forwardTimeoutMs ?? PEER_PROXY_HEADERS_TIMEOUT_MS,
    now: options.now ?? Date.now,
    forwardSubmit: options.forwardSubmit ?? defaultForwardSubmit,
    listenHost: options.listenHost ?? listenLoopbackHost,
    bridges: new Map(),
    retiredFlows: new LRUCache<string, number>({ max: maxRetiredFlows }),
    inFlightByKey: new Map(),
    inFlightMeta: new Map(),
    epochSeq: 0,
    globalInvalidatedAt: 0,
    sessionInvalidations: createBoundedInvalidationMap(maxInvalidations),
    deviceInvalidations: createBoundedInvalidationMap(maxInvalidations),
    vendorInvalidations: createBoundedInvalidationMap(maxInvalidations),
    vendorWriteSeq: createBoundedInvalidationMap(maxInvalidations),
    vendorReadCutoffSeq: createBoundedInvalidationMap(maxInvalidations),
    bindingPorts: new Set(),
    inFlightForwards: new Set(),
    closingServers: new Set(),
    closingController: new AbortController(),
    closed: false,
  };

  return {
    beginSync() {
      return { seq: ++state.epochSeq };
    },

    beginVendorStart(deviceId, vendor, clientScope) {
      const key = bridgeKeyOf(deviceId, vendor, clientScope);
      const seq = ++state.epochSeq;
      state.vendorWriteSeq.record(key, seq);
      return { seq };
    },

    async syncFromProviderResponse(ctx, route, body, token) {
      if (state.closed) return;
      const tokenSeq = token?.seq ?? ++state.epochSeq;
      if (
        state.globalInvalidatedAt > tokenSeq ||
        state.sessionInvalidations.invalidatedAfter(ctx.sessionId, tokenSeq) ||
        state.deviceInvalidations.invalidatedAfter(ctx.deviceId, tokenSeq)
      ) {
        return;
      }
      const items = extractItems(route, body);
      if (items === null) return;
      const seenVendors = new Set<AgentVendor>();
      for (const item of items) {
        seenVendors.add(item.vendor);
        await reconcileBridgeItem(state, ctx, route, item, tokenSeq);
      }
      if (route.kind === "status_list") {
        const missing = [...state.bridges.values()].filter(
          (entry) =>
            entry.deviceId === ctx.deviceId &&
            entry.clientScope === ctx.clientScope &&
            !seenVendors.has(entry.vendor),
        );
        await Promise.all(
          missing.map((entry) =>
            runSerialized(state, entry.key, async () => {
              if (
                state.closed ||
                isTokenInvalidated(state, tokenSeq, ctx.sessionId, ctx.deviceId, entry.key) ||
                isSyncStale(state, tokenSeq, "status_list", entry.key)
              ) {
                return;
              }
              if (state.bridges.get(entry.key) === entry) {
                await destroyBridgeEntry(state, entry, true);
                state.vendorReadCutoffSeq.record(entry.key, tokenSeq);
              }
            }),
          ),
        );
      }
    },

    async releaseForVendor(deviceId, vendor, clientScope) {
      const key = bridgeKeyOf(deviceId, vendor, clientScope);
      state.vendorInvalidations.record(key, ++state.epochSeq);
      abortForwardsMatching(state, (fwd) => fwd.key === key);
      await runSerialized(state, key, async () => {
        const entry = state.bridges.get(key);
        if (entry !== undefined) await destroyBridgeEntry(state, entry, true);
      });
    },

    async releaseForSession(sessionId) {
      const seq = ++state.epochSeq;
      if (sessionId === undefined) state.globalInvalidatedAt = seq;
      else state.sessionInvalidations.record(sessionId, seq);
      abortForwardsMatching(state, (fwd) => sessionId === undefined || fwd.sessionId === sessionId);
      await releaseKeysMatching(state, (meta) => sessionId === undefined || meta.sessionId === sessionId);
    },

    async releaseForDevice(deviceId) {
      await releaseDevice(state, deviceId);
    },

    async pruneUntrustedDevices() {
      if (state.closed) return;
      const untrusted = new Set<string>();
      for (const entry of state.bridges.values()) {
        if (!isPeerTrusted(state, entry.deviceId)) untrusted.add(entry.deviceId);
      }
      for (const meta of state.inFlightMeta.values()) {
        if (!isPeerTrusted(state, meta.deviceId)) untrusted.add(meta.deviceId);
      }
      for (const fwd of state.inFlightForwards) {
        if (!isPeerTrusted(state, fwd.deviceId)) untrusted.add(fwd.deviceId);
      }
      await Promise.all([...untrusted].map((deviceId) => releaseDevice(state, deviceId)));
    },

    async close() {
      state.closed = true;
      state.globalInvalidatedAt = ++state.epochSeq;
      state.closingController.abort();
      abortForwardsMatching(state, () => true);
      await Promise.all([
        ...[...state.inFlightByKey.values()].map((p) => p.catch(() => undefined)),
        ...[...state.inFlightForwards].map((fwd) => fwd.promise.catch(() => undefined)),
      ]);
      const remaining = [...state.bridges.values()];
      await Promise.all([
        ...remaining.map((entry) => destroyBridgeEntry(state, entry, false)),
        ...[...state.closingServers].map((s) => closeServer(s, true)),
      ]);
      state.bridges.clear();
      state.retiredFlows.clear();
      state.inFlightMeta.clear();
      state.sessionInvalidations.clear();
      state.deviceInvalidations.clear();
      state.vendorInvalidations.clear();
      state.vendorWriteSeq.clear();
      state.vendorReadCutoffSeq.clear();
      state.bindingPorts.clear();
      state.closingServers.clear();
    },

    activeCount() {
      return state.bridges.size;
    },
  };
}
