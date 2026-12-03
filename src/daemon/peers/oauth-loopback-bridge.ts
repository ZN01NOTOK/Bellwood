import type { IncomingMessage, ServerResponse } from "node:http";
import { LRUCache } from "lru-cache";
import {
  MAX_REMOTE_OAUTH_BRIDGE_FORWARDED_FLOWS,
  MAX_REMOTE_OAUTH_BRIDGE_INSTANCES,
  MAX_REMOTE_OAUTH_BRIDGE_INVALIDATIONS,
  MAX_REMOTE_OAUTH_BRIDGES,
  PEER_CLIENT_SCOPE_HEADER,
  PEER_PROXY_HEADERS_TIMEOUT_MS,
  PROVIDER_AUTH_FLOW_TIMEOUT_MS,
  type AgentVendor,
  type ProviderAuthFlowSnapshot,
  type ProviderAuthRevision,
  type ProviderStatusItem,
} from "../../shared/index.ts";
import { agentFetch } from "../mesh/agent-fetch.ts";
import {
  bindLoopbackServers,
  closeServer,
  inspectIncomingRequest,
  listenLoopbackHost,
  renderCallbackHtml,
  sendBridgeResponse,
  type VerifiedLoopbackTarget,
} from "./oauth-loopback-http.ts";
import {
  abortForwardsMatching,
  acceptAuthRevision,
  bridgeKeyOf,
  closeBridgeSync,
  createBoundedWatermarkMap,
  destroyBridgeEntry,
  extractSingleItem,
  extractStatusList,
  instanceKeyOf,
  is2xx,
  isFlowForwarded,
  isPeerTrusted,
  isPlane1Invalidated,
  isPlane1Live,
  isRevisionStillCurrent,
  isSameInstance,
  isSessionActive,
  isStaleInstance,
  parseAuthRevision,
  parseEligibleTarget,
  pruneExpiredBridges,
  sameTarget,
  type ActiveBridge,
  type ActiveInstance,
  type BridgeState,
  type RemoteOAuthBridgeContext,
  type RemoteOAuthBridgeOptions,
  type RemoteOAuthForwardSubmit,
  type RemoteOAuthLoopbackBridge,
  type StoredRevision,
  type TrackedBind,
  type TrackedForward,
} from "./oauth-loopback-state.ts";

export { listenLoopbackHost } from "./oauth-loopback-http.ts";
export {
  parseProviderProxyRoute,
  type RemoteOAuthBridgeOptions,
  type RemoteOAuthLoopbackBridge,
} from "./oauth-loopback-state.ts";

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

function handleCallbackRequest(
  state: BridgeState,
  entry: ActiveBridge,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  if (
    entry.consumed ||
    !isSessionActive(state, entry.sessionId) ||
    isPlane1Invalidated(state, entry.boundTokenSeq, entry.sessionId, entry.deviceId)
  ) {
    closeBridgeSync(state, entry, false);
    sendBridgeResponse(res, 410, "text/plain; charset=utf-8", "Sign-in session is no longer active.");
    return;
  }
  if (state.options.peers.target(entry.deviceId) === null) {
    closeBridgeSync(state, entry, false);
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

  // Consume synchronously and record flowId as forwarded before any await so retries or polls cannot rebind or double-forward.
  closeBridgeSync(state, entry, true);

  const forwardController = new AbortController();
  const tracked: TrackedForward = {
    deviceId: entry.deviceId,
    sessionId: entry.sessionId,
    key: entry.key,
    flowId: entry.flowId,
    revision: entry.revision,
    controller: forwardController,
    promise: Promise.resolve(),
  };
  tracked.promise = (async () => {
    try {
      if (
        forwardController.signal.aborted ||
        !isSessionActive(state, entry.sessionId) ||
        isPlane1Invalidated(state, entry.boundTokenSeq, entry.sessionId, entry.deviceId)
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

function isForwardSuperseded(
  fwd: Pick<TrackedForward, "flowId" | "revision">,
  flow: ProviderAuthFlowSnapshot | null,
  incoming: ProviderAuthRevision,
): boolean {
  if (fwd.revision !== null && isSameInstance(fwd.revision, incoming) && incoming.seq <= fwd.revision.seq) {
    return false;
  }
  if (flow === null || flow.ownedByOtherClient || flow.flowId !== fwd.flowId) return true;
  return flow.phase === "cancelled" || flow.phase === "expired";
}

async function bindBridgeForFlow(params: {
  state: BridgeState;
  ctx: RemoteOAuthBridgeContext;
  key: string;
  vendor: AgentVendor;
  flow: ProviderAuthFlowSnapshot;
  target: VerifiedLoopbackTarget;
  remainingMs: number;
  tokenSeq: number;
  revision: ProviderAuthRevision | null;
}): Promise<void> {
  const { state, ctx, key, vendor, flow, target, remainingMs, tokenSeq, revision } = params;
  const isStillAllowed = (): boolean =>
    isPlane1Live(state, tokenSeq, ctx) &&
    !isFlowForwarded(state, key, flow.flowId) &&
    (revision === null || isRevisionStillCurrent(state, ctx.deviceId, key, revision));

  const existingBefore = state.bridges.get(key);
  if (existingBefore !== undefined) {
    if (existingBefore.flowId === flow.flowId && sameTarget(existingBefore.target, target)) {
      if (revision !== null) existingBefore.revision = revision;
      return;
    }
    await destroyBridgeEntry(state, existingBefore);
  }
  if (!isStillAllowed()) return;

  for (;;) {
    while (state.inFlightByPort.has(target.port)) {
      await state.inFlightByPort.get(target.port)!.catch(() => undefined);
      if (!isStillAllowed()) return;
      const existingAfterWait = state.bridges.get(key);
      if (
        existingAfterWait !== undefined &&
        existingAfterWait.flowId === flow.flowId &&
        sameTarget(existingAfterWait.target, target)
      ) {
        if (revision !== null) existingAfterWait.revision = revision;
        return;
      }
    }
    const portHolder = [...state.bridges.values()].find((other) => other.target.port === target.port);
    if (portHolder === undefined) break;
    const supersededSibling =
      portHolder.deviceId === ctx.deviceId &&
      portHolder.vendor === vendor &&
      portHolder.flowId !== flow.flowId &&
      revision !== null &&
      portHolder.revision !== null &&
      isSameInstance(portHolder.revision, revision) &&
      revision.seq > portHolder.revision.seq;
    if (!supersededSibling) return;
    abortForwardsMatching(state, (fwd) => fwd.key === portHolder.key && fwd.flowId === portHolder.flowId);
    await destroyBridgeEntry(state, portHolder);
    if (!isStillAllowed()) return;
  }
  if (state.bridges.size + state.inFlightBinds.size >= state.maxBridges) return;

  let releasePort!: () => void;
  const portGate = new Promise<void>((resolve) => {
    releasePort = resolve;
  });
  state.inFlightByPort.set(target.port, portGate);

  let releaseBind!: () => void;
  const bindDone = new Promise<void>((resolve) => {
    releaseBind = resolve;
  });
  const trackedBind: TrackedBind = {
    key,
    deviceId: ctx.deviceId,
    sessionId: ctx.sessionId,
    port: target.port,
    promise: bindDone,
  };
  state.inFlightBinds.add(trackedBind);

  let entryRef: ActiveBridge | null = null;
  try {
    const servers = await bindLoopbackServers(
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
    if (servers === null) return;

    const currentAtKey = state.bridges.get(key);
    const sameAlreadyBound =
      currentAtKey !== undefined &&
      currentAtKey.flowId === flow.flowId &&
      sameTarget(currentAtKey.target, target);
    const effectiveCount = currentAtKey !== undefined ? state.bridges.size - 1 : state.bridges.size;
    if (!isStillAllowed() || sameAlreadyBound || effectiveCount >= state.maxBridges) {
      await Promise.all(servers.map((s) => closeServer(s, true)));
      return;
    }
    if (currentAtKey !== undefined) {
      await destroyBridgeEntry(state, currentAtKey);
      if (!isStillAllowed() || state.bridges.size >= state.maxBridges) {
        await Promise.all(servers.map((s) => closeServer(s, true)));
        return;
      }
    }

    const boundTokenSeq = ++state.localEpoch;
    const localExpiresAt = state.now() + remainingMs;
    const timer = setTimeout(() => {
      if (entryRef !== null) void destroyBridgeEntry(state, entryRef);
    }, remainingMs);
    timer.unref();

    const entry: ActiveBridge = {
      key,
      deviceId: ctx.deviceId,
      vendor,
      clientScope: ctx.clientScope,
      sessionId: ctx.sessionId,
      flowId: flow.flowId,
      target,
      expiresAt: localExpiresAt,
      boundTokenSeq,
      revision,
      servers,
      timer,
      consumed: false,
    };
    entryRef = entry;
    state.bridges.set(key, entry);
  } finally {
    state.inFlightBinds.delete(trackedBind);
    if (state.inFlightByPort.get(target.port) === portGate) {
      state.inFlightByPort.delete(target.port);
    }
    releasePort();
    releaseBind();
  }
}

async function reconcileLegacyItem(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  key: string,
  item: ProviderStatusItem,
  tokenSeq: number,
): Promise<void> {
  const existing = state.bridges.get(key);
  const flow = item.authFlow;
  if (flow === null || flow.ownedByOtherClient) {
    if (existing !== undefined) await destroyBridgeEntry(state, existing);
    return;
  }
  if (flow.phase === "waiting_browser") {
    if (isFlowForwarded(state, key, flow.flowId)) return;
    const target = parseEligibleTarget(flow, state.options.selfPort?.());
    const remainingMs = Math.min(flow.expiresAt - state.now(), PROVIDER_AUTH_FLOW_TIMEOUT_MS);
    if (target === null || remainingMs <= 0) {
      if (existing !== undefined && existing.flowId === flow.flowId) await destroyBridgeEntry(state, existing);
      return;
    }
    if (existing !== undefined && existing.flowId === flow.flowId && sameTarget(existing.target, target)) return;
    await bindBridgeForFlow({
      state,
      ctx,
      key,
      vendor: item.vendor,
      flow,
      target,
      remainingMs,
      tokenSeq,
      revision: null,
    });
    return;
  }
  if (existing !== undefined && existing.flowId === flow.flowId && flow.phase !== "starting") {
    await destroyBridgeEntry(state, existing);
  }
}

async function reconcileProviderItem(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  item: ProviderStatusItem,
  tokenSeq: number,
): Promise<void> {
  const key = bridgeKeyOf(ctx.deviceId, item.vendor, ctx.clientScope);
  if (isPlane1Invalidated(state, tokenSeq, ctx.sessionId, ctx.deviceId)) return;
  await pruneExpiredBridges(state);
  if (isPlane1Invalidated(state, tokenSeq, ctx.sessionId, ctx.deviceId)) return;

  if (!isSessionActive(state, ctx.sessionId) || !isPeerTrusted(state, ctx.deviceId)) {
    const existing = state.bridges.get(key);
    if (existing !== undefined) await destroyBridgeEntry(state, existing);
    return;
  }

  const incoming = parseAuthRevision(item.authRevision);
  if (incoming === null) {
    await reconcileLegacyItem(state, ctx, key, item, tokenSeq);
    return;
  }

  const decision = acceptAuthRevision(state, ctx.deviceId, key, incoming);
  if (decision.kind === "drop") return;

  if (decision.supersededPriorInstance) {
    abortForwardsMatching(
      state,
      (fwd) =>
        fwd.deviceId === ctx.deviceId &&
        fwd.revision !== null &&
        isStaleInstance(fwd.revision, incoming),
    );
    const staleBridges = [...state.bridges.values()].filter(
      (entry) =>
        entry.deviceId === ctx.deviceId &&
        entry.revision !== null &&
        isStaleInstance(entry.revision, incoming),
    );
    await Promise.all(staleBridges.map((entry) => destroyBridgeEntry(state, entry)));
    if (!isPlane1Live(state, tokenSeq, ctx) || !isRevisionStillCurrent(state, ctx.deviceId, key, incoming)) return;
  }

  const flow = item.authFlow;
  abortForwardsMatching(state, (fwd) => fwd.key === key && isForwardSuperseded(fwd, flow, incoming));

  if (flow !== null && !flow.ownedByOtherClient && flow.phase === "waiting_browser") {
    if (!isFlowForwarded(state, key, flow.flowId)) {
      const target = parseEligibleTarget(flow, state.options.selfPort?.());
      const remainingMs = Math.min(flow.expiresAt - state.now(), PROVIDER_AUTH_FLOW_TIMEOUT_MS);
      if (target !== null && remainingMs > 0) {
        const existing = state.bridges.get(key);
        if (existing !== undefined && existing.flowId === flow.flowId && sameTarget(existing.target, target)) {
          existing.revision = incoming;
          return;
        }
        await bindBridgeForFlow({
          state,
          ctx,
          key,
          vendor: item.vendor,
          flow,
          target,
          remainingMs,
          tokenSeq,
          revision: incoming,
        });
        return;
      }
    }
  }

  const existing = state.bridges.get(key);
  if (existing !== undefined && isRevisionStillCurrent(state, ctx.deviceId, key, incoming)) {
    await destroyBridgeEntry(state, existing);
  }
}

async function reconcileStatusList(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  items: readonly ProviderStatusItem[],
  tokenSeq: number,
): Promise<void> {
  const seenVendors = new Set<AgentVendor>();
  const maxSeqByInstance = new Map<string, number>();
  for (const item of items) {
    seenVendors.add(item.vendor);
    const rev = parseAuthRevision(item.authRevision);
    await reconcileProviderItem(state, ctx, item, tokenSeq);
    if (rev !== null) {
      const active = state.activeInstanceByDevice.get(ctx.deviceId);
      if (active === undefined || isSameInstance(active, rev)) {
        const instKey = `${rev.epoch}:${rev.instance}`;
        const prev = maxSeqByInstance.get(instKey) ?? -1;
        if (rev.seq > prev) maxSeqByInstance.set(instKey, rev.seq);
      }
    }
  }
  if (isPlane1Invalidated(state, tokenSeq, ctx.sessionId, ctx.deviceId)) return;
  const missing = [...state.bridges.values()].filter(
    (entry) =>
      entry.deviceId === ctx.deviceId &&
      entry.clientScope === ctx.clientScope &&
      !seenVendors.has(entry.vendor),
  );
  await Promise.all(
    missing.map(async (entry) => {
      if (state.bridges.get(entry.key) !== entry) return;
      if (entry.revision === null) {
        if (tokenSeq >= entry.boundTokenSeq) await destroyBridgeEntry(state, entry);
        return;
      }
      const active = state.activeInstanceByDevice.get(ctx.deviceId);
      const listSeq = maxSeqByInstance.get(`${entry.revision.epoch}:${entry.revision.instance}`);
      if (
        (active !== undefined && !isSameInstance(active, entry.revision)) ||
        (listSeq !== undefined && listSeq >= entry.revision.seq) ||
        (items.length === 0 && tokenSeq >= entry.boundTokenSeq)
      ) {
        await destroyBridgeEntry(state, entry);
      }
    }),
  );
}

async function releaseMatching(
  state: BridgeState,
  predicate: (meta: { deviceId: string; sessionId: string }) => boolean,
): Promise<void> {
  const bridges = [...state.bridges.values()].filter((entry) => predicate(entry));
  const binds = [...state.inFlightBinds].filter((bind) => predicate(bind));
  await Promise.all([
    ...bridges.map((entry) => destroyBridgeEntry(state, entry)),
    ...binds.map((bind) => bind.promise.catch(() => undefined)),
  ]);
  const leftover = [...state.bridges.values()].filter((entry) => predicate(entry));
  if (leftover.length > 0) {
    await Promise.all(leftover.map((entry) => destroyBridgeEntry(state, entry)));
  }
}

async function releaseDevice(state: BridgeState, deviceId: string): Promise<void> {
  state.deviceInvalidations.record(deviceId, ++state.localEpoch);
  abortForwardsMatching(state, (fwd) => fwd.deviceId === deviceId);
  await releaseMatching(state, (meta) => meta.deviceId === deviceId);
}

export function createRemoteOAuthLoopbackBridge(options: RemoteOAuthBridgeOptions): RemoteOAuthLoopbackBridge {
  const maxBridges = options.maxBridges ?? MAX_REMOTE_OAUTH_BRIDGES;
  const maxInvalidations = options.maxInvalidations ?? MAX_REMOTE_OAUTH_BRIDGE_INVALIDATIONS;
  const maxInstances = options.maxInstances ?? MAX_REMOTE_OAUTH_BRIDGE_INSTANCES;
  const maxForwardedFlows = options.maxForwardedFlows ?? MAX_REMOTE_OAUTH_BRIDGE_FORWARDED_FLOWS;

  const activeInstanceByDevice = new LRUCache<string, ActiveInstance>({ max: maxInvalidations });
  const evictedFloorByInstance = new LRUCache<string, number>({ max: maxInstances });
  const lastAppliedRevision = new LRUCache<string, StoredRevision>({
    max: maxInvalidations,
    dispose: (rev, _key, reason) => {
      // Advance a per-instance fail-closed floor on eviction so older revisions cannot replay past capacity.
      if (reason !== "evict") return;
      const active = activeInstanceByDevice.peek(rev.deviceId);
      if (active !== undefined && !isSameInstance(active, rev)) return;
      const ik = instanceKeyOf(rev.deviceId, rev.epoch, rev.instance);
      const prev = evictedFloorByInstance.get(ik) ?? 0;
      if (rev.seq > prev) evictedFloorByInstance.set(ik, rev.seq);
    },
  });

  const state: BridgeState = {
    options,
    maxBridges,
    forwardTimeoutMs: options.forwardTimeoutMs ?? PEER_PROXY_HEADERS_TIMEOUT_MS,
    now: options.now ?? Date.now,
    forwardSubmit: options.forwardSubmit ?? defaultForwardSubmit,
    listenHost: options.listenHost ?? listenLoopbackHost,
    bridges: new Map(),
    forwardedFlows: new LRUCache<string, number>({ max: maxForwardedFlows }),
    lastAppliedRevision,
    evictedFloorByInstance,
    activeInstanceByDevice,
    localEpoch: 0,
    globalInvalidatedAt: 0,
    sessionInvalidations: createBoundedWatermarkMap(maxInvalidations),
    deviceInvalidations: createBoundedWatermarkMap(maxInvalidations),
    inFlightBinds: new Set(),
    inFlightByPort: new Map(),
    inFlightForwards: new Set(),
    closingServers: new Set(),
    closingController: new AbortController(),
    closed: false,
  };

  return {
    beginSync() {
      return { seq: ++state.localEpoch };
    },

    async syncFromProviderResponse(ctx, route, body, token, meta) {
      if (state.closed) return;
      const status = meta?.status ?? 200;
      if (!is2xx(status)) return;
      const tokenSeq = token?.seq ?? ++state.localEpoch;
      if (isPlane1Invalidated(state, tokenSeq, ctx.sessionId, ctx.deviceId)) return;

      if (route.kind === "status_list") {
        const items = extractStatusList(body);
        if (items === null) return;
        await reconcileStatusList(state, ctx, items, tokenSeq);
        return;
      }

      const item = extractSingleItem(route.vendor, body);
      if (item === null) return;
      await reconcileProviderItem(state, ctx, item, tokenSeq);
    },

    async releaseForSession(sessionId) {
      const seq = ++state.localEpoch;
      if (sessionId === undefined) state.globalInvalidatedAt = seq;
      else state.sessionInvalidations.record(sessionId, seq);
      abortForwardsMatching(state, (fwd) => sessionId === undefined || fwd.sessionId === sessionId);
      await releaseMatching(state, (meta) => sessionId === undefined || meta.sessionId === sessionId);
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
      for (const bind of state.inFlightBinds) {
        if (!isPeerTrusted(state, bind.deviceId)) untrusted.add(bind.deviceId);
      }
      for (const fwd of state.inFlightForwards) {
        if (!isPeerTrusted(state, fwd.deviceId)) untrusted.add(fwd.deviceId);
      }
      await Promise.all([...untrusted].map((deviceId) => releaseDevice(state, deviceId)));
    },

    async close() {
      state.closed = true;
      state.globalInvalidatedAt = ++state.localEpoch;
      state.closingController.abort();
      abortForwardsMatching(state, () => true);
      await Promise.all([
        ...[...state.inFlightBinds].map((bind) => bind.promise.catch(() => undefined)),
        ...[...state.inFlightByPort.values()].map((p) => p.catch(() => undefined)),
        ...[...state.inFlightForwards].map((fwd) => fwd.promise.catch(() => undefined)),
      ]);
      const remaining = [...state.bridges.values()];
      await Promise.all([
        ...remaining.map((entry) => destroyBridgeEntry(state, entry)),
        ...[...state.closingServers].map((s) => closeServer(s, true)),
      ]);
      state.bridges.clear();
      state.forwardedFlows.clear();
      state.lastAppliedRevision.clear();
      state.evictedFloorByInstance.clear();
      state.activeInstanceByDevice.clear();
      state.sessionInvalidations.clear();
      state.deviceInvalidations.clear();
      state.inFlightBinds.clear();
      state.inFlightByPort.clear();
      state.closingServers.clear();
    },

    activeCount() {
      return state.bridges.size;
    },
  };
}
