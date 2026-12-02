import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { LRUCache } from "lru-cache";
import {
  MAX_REMOTE_OAUTH_BRIDGE_INVALIDATIONS,
  MAX_REMOTE_OAUTH_BRIDGES,
  PEER_CLIENT_SCOPE_HEADER,
  PEER_PROXY_HEADERS_TIMEOUT_MS,
  PROVIDER_AUTH_FLOW_TIMEOUT_MS,
  type AgentVendor,
  type ProviderAuthFlowSnapshot,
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
  bridgeKeyOf,
  createBoundedWatermarkMap,
  destroyBridgeEntry,
  extractSingleItem,
  extractStatusList,
  is2xx,
  isFlowRetired,
  isPeerTrusted,
  isPlane1Invalidated,
  isPlane1Live,
  isReadStale,
  isSessionActive,
  isStartStale,
  isTerminalFlowPhase,
  markFlowRetired,
  parseEligibleTarget,
  retireAndCloseBridgeSync,
  runSerialized,
  sameTarget,
  toBridgeOperation,
  withSerializedKey,
  type ActiveBridge,
  type BridgeState,
  type RemoteOAuthBridgeContext,
  type RemoteOAuthBridgeOptions,
  type RemoteOAuthForwardSubmit,
  type RemoteOAuthLoopbackBridge,
  type TrackedForward,
} from "./oauth-loopback-state.ts";

export { listenLoopbackHost } from "./oauth-loopback-http.ts";
export {
  parseProviderProxyRoute,
  parseRequestFlowId,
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
    isPlane1Invalidated(state, entry.boundSeq, entry.sessionId, entry.deviceId)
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
    flowId: entry.flowId,
    startSeq: entry.startSeq,
    controller: forwardController,
    promise: Promise.resolve(),
  };
  tracked.promise = (async () => {
    try {
      if (
        forwardController.signal.aborted ||
        !isSessionActive(state, entry.sessionId) ||
        isPlane1Invalidated(state, entry.boundSeq, entry.sessionId, entry.deviceId)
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

async function applyMatchingTerminalFlow(
  state: BridgeState,
  key: string,
  existing: ActiveBridge | undefined,
  flow: ProviderAuthFlowSnapshot | null,
): Promise<boolean> {
  if (flow === null || flow.ownedByOtherClient || !isTerminalFlowPhase(flow.phase)) return false;
  markFlowRetired(state, key, flow.flowId, flow.expiresAt);
  if (existing !== undefined && existing.flowId === flow.flowId) {
    await destroyBridgeEntry(state, existing, true);
    return true;
  }
  return false;
}

async function bindBridgeForFlow(params: {
  state: BridgeState;
  ctx: RemoteOAuthBridgeContext;
  key: string;
  vendor: AgentVendor;
  flow: ProviderAuthFlowSnapshot;
  target: VerifiedLoopbackTarget;
  remainingMs: number;
  startSeq: number;
  existing: ActiveBridge | undefined;
  isStillAllowed: () => boolean;
  onCommit: () => number;
  commitOnSkip: boolean;
}): Promise<void> {
  const { state, ctx, key, vendor, flow, target, remainingMs, startSeq, existing, isStillAllowed, onCommit, commitOnSkip } =
    params;
  if (existing !== undefined) {
    await destroyBridgeEntry(state, existing, existing.flowId !== flow.flowId);
  }
  if (!isStillAllowed()) return;

  if (state.bridges.size + state.bindingPorts.size >= state.maxBridges || state.bindingPorts.has(target.port)) {
    if (commitOnSkip) onCommit();
    return;
  }
  for (const other of state.bridges.values()) {
    if (other.target.port === target.port) {
      if (commitOnSkip) onCommit();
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
    if (commitOnSkip && isStillAllowed()) onCommit();
    return;
  }

  const allowed = isStillAllowed();
  if (!allowed || state.bridges.size >= state.maxBridges) {
    await Promise.all(servers.map((s) => closeServer(s, true)));
    if (allowed && commitOnSkip) onCommit();
    return;
  }

  const boundSeq = onCommit();
  const localExpiresAt = state.now() + remainingMs;
  const timer = setTimeout(() => {
    if (entryRef !== null) void destroyBridgeEntry(state, entryRef, true);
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
    startSeq,
    boundSeq,
    servers,
    timer,
    consumed: false,
  };
  entryRef = entry;
  state.bridges.set(key, entry);
}

async function applyVendorReset(
  state: BridgeState,
  key: string,
  opSeq: number,
  existing: ActiveBridge | undefined,
): Promise<void> {
  state.vendorResetSeq.record(key, opSeq);
  abortForwardsMatching(state, (fwd) => fwd.key === key && fwd.startSeq < opSeq);
  if (existing !== undefined && existing.startSeq < opSeq) {
    // Only retire when startSeq > 0 so an unknown-origin read-bound bridge can still rebind if a concurrent newer start finishes last.
    await destroyBridgeEntry(state, existing, existing.startSeq > 0);
  }
  if (opSeq >= state.latestStartSeq.ownSeq(key)) {
    state.vendorReadCutoffSeq.record(key, ++state.epochSeq);
  }
}

async function handleStartOp(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  vendor: AgentVendor,
  opSeq: number,
  status: number,
  body: unknown,
): Promise<void> {
  if (!is2xx(status)) return;
  const item = extractSingleItem(vendor, body);
  if (item === null) return;
  const key = bridgeKeyOf(ctx.deviceId, vendor, ctx.clientScope);

  await withSerializedKey(state, ctx, key, opSeq, async (existing) => {
    const flow = item.authFlow;
    if (isStartStale(state, opSeq, key)) {
      await applyMatchingTerminalFlow(state, key, existing, flow);
      return;
    }

    const commitStart = (): number => {
      state.latestStartSeq.record(key, opSeq);
      const commitSeq = ++state.epochSeq;
      state.vendorReadCutoffSeq.record(key, commitSeq);
      return commitSeq;
    };

    if (flow === null || flow.ownedByOtherClient) {
      if (existing !== undefined) await destroyBridgeEntry(state, existing, true);
      commitStart();
      return;
    }

    const flowAlreadyRetired = isFlowRetired(state, key, flow.flowId);
    if (flow.phase === "starting") {
      if (existing !== undefined && existing.flowId !== flow.flowId && !flowAlreadyRetired) {
        await destroyBridgeEntry(state, existing, true);
      }
      commitStart();
      return;
    }

    if (isTerminalFlowPhase(flow.phase)) {
      markFlowRetired(state, key, flow.flowId, flow.expiresAt);
      if (existing !== undefined && (existing.flowId === flow.flowId || !flowAlreadyRetired)) {
        await destroyBridgeEntry(state, existing, true);
      }
      commitStart();
      return;
    }

    if (flow.phase !== "waiting_browser") {
      const retireIncoming = flow.phase === "waiting_device_code";
      if (retireIncoming) markFlowRetired(state, key, flow.flowId, flow.expiresAt);
      if (existing !== undefined) {
        if (existing.flowId === flow.flowId) await destroyBridgeEntry(state, existing, retireIncoming);
        else if (!flowAlreadyRetired) await destroyBridgeEntry(state, existing, true);
      }
      commitStart();
      return;
    }

    if (flowAlreadyRetired) {
      if (existing !== undefined && existing.flowId === flow.flowId) await destroyBridgeEntry(state, existing, true);
      commitStart();
      return;
    }

    const target = parseEligibleTarget(flow, state.options.selfPort?.());
    if (target === null) {
      if (existing !== undefined) await destroyBridgeEntry(state, existing, true);
      commitStart();
      return;
    }

    const remainingMs = Math.min(flow.expiresAt - state.now(), PROVIDER_AUTH_FLOW_TIMEOUT_MS);
    if (remainingMs <= 0) {
      markFlowRetired(state, key, flow.flowId, flow.expiresAt);
      if (existing !== undefined && existing.flowId === flow.flowId) await destroyBridgeEntry(state, existing, true);
      commitStart();
      return;
    }

    if (existing !== undefined && existing.flowId === flow.flowId && sameTarget(existing.target, target)) {
      existing.startSeq = Math.max(existing.startSeq, opSeq);
      commitStart();
      return;
    }

    await bindBridgeForFlow({
      state,
      ctx,
      key,
      vendor,
      flow,
      target,
      remainingMs,
      startSeq: opSeq,
      existing,
      isStillAllowed: () =>
        isPlane1Live(state, opSeq, ctx) &&
        !isStartStale(state, opSeq, key) &&
        !isFlowRetired(state, key, flow.flowId),
      onCommit: commitStart,
      commitOnSkip: true,
    });
  });
}

async function handleSubmitOp(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  vendor: AgentVendor,
  opSeq: number,
  status: number,
  body: unknown,
  requestFlowId: string | undefined,
): Promise<void> {
  if (!is2xx(status)) return;
  const item = extractSingleItem(vendor, body);
  if (item === null && requestFlowId === undefined) return;
  const key = bridgeKeyOf(ctx.deviceId, vendor, ctx.clientScope);

  await withSerializedKey(state, ctx, key, opSeq, async (existing) => {
    const flow = item?.authFlow ?? null;
    if (flow !== null && !flow.ownedByOtherClient) {
      if (requestFlowId !== undefined && flow.flowId !== requestFlowId) {
        await applyMatchingTerminalFlow(state, key, existing, flow);
        return;
      }
      if (isTerminalFlowPhase(flow.phase) || flow.phase === "verifying" || flow.phase === "waiting_device_code") {
        markFlowRetired(state, key, flow.flowId, flow.expiresAt);
        if (existing !== undefined && existing.flowId === flow.flowId) {
          await destroyBridgeEntry(state, existing, true);
        }
      }
      return;
    }
    if (requestFlowId !== undefined) {
      markFlowRetired(state, key, requestFlowId, state.now() + PROVIDER_AUTH_FLOW_TIMEOUT_MS);
      if (existing !== undefined && existing.flowId === requestFlowId) {
        await destroyBridgeEntry(state, existing, true);
      }
    }
  });
}

async function handleCancelOp(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  vendor: AgentVendor,
  opSeq: number,
  status: number,
  body: unknown,
  requestFlowId: string | undefined,
): Promise<void> {
  const key = bridgeKeyOf(ctx.deviceId, vendor, ctx.clientScope);
  const item = extractSingleItem(vendor, body);
  const effectiveFlowId =
    requestFlowId ?? (is2xx(status) && item?.authFlow && !item.authFlow.ownedByOtherClient ? item.authFlow.flowId : undefined);

  if (effectiveFlowId !== undefined) {
    if (!is2xx(status) && status !== 404) return;
    await withSerializedKey(state, ctx, key, opSeq, async (existing) => {
      if (is2xx(status)) {
        const expiresAt =
          item?.authFlow?.flowId === effectiveFlowId
            ? item.authFlow.expiresAt
            : existing?.flowId === effectiveFlowId
              ? existing.expiresAt
              : state.now() + PROVIDER_AUTH_FLOW_TIMEOUT_MS;
        markFlowRetired(state, key, effectiveFlowId, expiresAt);
        abortForwardsMatching(state, (fwd) => fwd.key === key && fwd.flowId === effectiveFlowId);
        if (existing !== undefined && existing.flowId === effectiveFlowId) {
          await destroyBridgeEntry(state, existing, true);
        }
        return;
      }
      if (existing !== undefined && existing.flowId === effectiveFlowId) {
        abortForwardsMatching(state, (fwd) => fwd.key === key && fwd.flowId === effectiveFlowId);
        await destroyBridgeEntry(state, existing, true);
      }
    });
    return;
  }

  if (!is2xx(status)) return;
  await withSerializedKey(state, ctx, key, opSeq, async (existing) => {
    await applyVendorReset(state, key, opSeq, existing);
  });
}

async function handleVendorResetOp(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  vendor: AgentVendor,
  opSeq: number,
  status: number,
): Promise<void> {
  if (!is2xx(status)) return;
  const key = bridgeKeyOf(ctx.deviceId, vendor, ctx.clientScope);
  await withSerializedKey(state, ctx, key, opSeq, async (existing) => {
    await applyVendorReset(state, key, opSeq, existing);
  });
}

async function handleReadItem(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  item: ProviderStatusItem,
  opSeq: number,
): Promise<void> {
  const key = bridgeKeyOf(ctx.deviceId, item.vendor, ctx.clientScope);

  await withSerializedKey(state, ctx, key, opSeq, async (existing) => {
    const flow = item.authFlow;
    if (isReadStale(state, opSeq, key, existing)) {
      await applyMatchingTerminalFlow(state, key, existing, flow);
      return;
    }

    const destroyExisting = async (entry: ActiveBridge, retire: boolean) => {
      await destroyBridgeEntry(state, entry, retire);
      state.vendorReadCutoffSeq.record(key, opSeq);
    };

    if (flow === null || flow.ownedByOtherClient) {
      if (existing !== undefined) await destroyExisting(existing, true);
      return;
    }

    if (flow.phase === "starting") return;

    if (isTerminalFlowPhase(flow.phase)) {
      markFlowRetired(state, key, flow.flowId, flow.expiresAt);
      if (existing !== undefined && existing.flowId === flow.flowId) {
        await destroyExisting(existing, true);
      }
      return;
    }

    if (isFlowRetired(state, key, flow.flowId)) {
      if (existing !== undefined && existing.flowId === flow.flowId) {
        await destroyExisting(existing, true);
      }
      return;
    }

    if (flow.phase !== "waiting_browser") {
      const retireIncoming = flow.phase === "waiting_device_code";
      if (retireIncoming) markFlowRetired(state, key, flow.flowId, flow.expiresAt);
      if (existing !== undefined) {
        await destroyExisting(existing, existing.flowId === flow.flowId ? retireIncoming : true);
      }
      return;
    }

    const remainingMs = Math.min(flow.expiresAt - state.now(), PROVIDER_AUTH_FLOW_TIMEOUT_MS);
    if (remainingMs <= 0) {
      markFlowRetired(state, key, flow.flowId, flow.expiresAt);
      if (existing !== undefined && existing.flowId === flow.flowId) {
        await destroyExisting(existing, true);
      }
      return;
    }

    const target = parseEligibleTarget(flow, state.options.selfPort?.());
    if (target === null) {
      if (existing !== undefined) await destroyExisting(existing, true);
      return;
    }

    if (existing !== undefined && existing.flowId === flow.flowId && sameTarget(existing.target, target)) {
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
      startSeq: state.latestStartSeq.ownSeq(key),
      existing,
      isStillAllowed: () =>
        isPlane1Live(state, opSeq, ctx) &&
        !isReadStale(state, opSeq, key, state.bridges.get(key)) &&
        !isFlowRetired(state, key, flow.flowId),
      onCommit: () => {
        const boundSeq = ++state.epochSeq;
        state.vendorReadCutoffSeq.record(key, boundSeq);
        return boundSeq;
      },
      commitOnSkip: false,
    });
  });
}

async function handleReadOp(
  state: BridgeState,
  ctx: RemoteOAuthBridgeContext,
  opSeq: number,
  status: number,
  body: unknown,
): Promise<void> {
  if (!is2xx(status)) return;
  const items = extractStatusList(body);
  if (items === null) return;
  const seenVendors = new Set<AgentVendor>();
  for (const item of items) {
    seenVendors.add(item.vendor);
    await handleReadItem(state, ctx, item, opSeq);
  }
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
          isPlane1Invalidated(state, opSeq, ctx.sessionId, ctx.deviceId) ||
          isReadStale(state, opSeq, entry.key, entry)
        ) {
          return;
        }
        if (state.bridges.get(entry.key) === entry) {
          await destroyBridgeEntry(state, entry, true);
          state.vendorReadCutoffSeq.record(entry.key, opSeq);
        }
      }),
    ),
  );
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
    sessionInvalidations: createBoundedWatermarkMap(maxInvalidations),
    deviceInvalidations: createBoundedWatermarkMap(maxInvalidations),
    latestStartSeq: createBoundedWatermarkMap(maxInvalidations),
    vendorResetSeq: createBoundedWatermarkMap(maxInvalidations),
    vendorReadCutoffSeq: createBoundedWatermarkMap(maxInvalidations),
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

    async syncFromProviderResponse(ctx, route, body, token, meta) {
      if (state.closed) return;
      const opSeq = token?.seq ?? ++state.epochSeq;
      if (isPlane1Invalidated(state, opSeq, ctx.sessionId, ctx.deviceId)) return;
      const operation = toBridgeOperation(route, opSeq, meta);
      switch (operation.op) {
        case "start":
          await handleStartOp(state, ctx, operation.vendor, operation.opSeq, operation.status, body);
          break;
        case "submit":
          await handleSubmitOp(
            state,
            ctx,
            operation.vendor,
            operation.opSeq,
            operation.status,
            body,
            operation.requestFlowId,
          );
          break;
        case "cancel":
          await handleCancelOp(
            state,
            ctx,
            operation.vendor,
            operation.opSeq,
            operation.status,
            body,
            operation.requestFlowId,
          );
          break;
        case "vendor_reset":
          await handleVendorResetOp(state, ctx, operation.vendor, operation.opSeq, operation.status);
          break;
        case "read":
          await handleReadOp(state, ctx, operation.opSeq, operation.status, body);
          break;
      }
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
      state.latestStartSeq.clear();
      state.vendorResetSeq.clear();
      state.vendorReadCutoffSeq.clear();
      state.bindingPorts.clear();
      state.closingServers.clear();
    },

    activeCount() {
      return state.bridges.size;
    },
  };
}
