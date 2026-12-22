import type { QueryClient } from "@tanstack/react-query";
import { LRUCache } from "lru-cache";
import type {
  AgentVendor,
  ProviderAuthFlowPhase,
  ProviderAuthMethodDescriptor,
  ProviderAuthTarget,
  ProviderStatusItem,
  ProvidersStatusResponse,
} from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import { PROVIDER_AUTH_FLOW_TRACK_MAX } from "./limits.ts";
import { advanceQueryGeneration, guardedQueryFn, onResetQueryClient, queryClient } from "./query-client.ts";
import { readDevice, scopeCovers, type ReadScope } from "./read-scope.ts";

export function isProviderAuthFlowActive(phase: ProviderAuthFlowPhase): boolean {
  return (
    phase === "starting" ||
    phase === "waiting_browser" ||
    phase === "waiting_device_code" ||
    phase === "verifying"
  );
}

export const PROVIDERS_QUERY_KEY = (deviceKey: string) => ["providers", deviceKey] as const;
export const providerGenerationId = (deviceKey: DeviceKey) => `providers:${deviceKey}`;

export function hasActiveProviderWork(status: ProvidersStatusResponse | null | undefined): boolean {
  if (!status) return false;
  if (status.gitJob?.phase === "running") return true;
  return status.providers.some(
    (item) => item.job?.phase === "running" || (item.authFlow !== null && isProviderAuthFlowActive(item.authFlow.phase)),
  );
}

export function extractProviderAuthTargets(
  methods: readonly ProviderAuthMethodDescriptor[],
): readonly ProviderAuthTarget[] | null {
  for (const method of methods) {
    if (method.kind === "api_key" && method.targets && method.targets.length > 0) {
      return method.targets;
    }
  }
  return null;
}

export function defaultProviderAuthTargetId(
  targets: readonly ProviderAuthTarget[] | null,
): string | undefined {
  if (!targets || targets.length === 0) return undefined;
  return (targets.find((target) => !target.configured) ?? targets[0])?.id;
}

export function visibleAuthMethodsForTarget(
  methods: readonly ProviderAuthMethodDescriptor[],
  targetId: string | undefined,
): readonly ProviderAuthMethodDescriptor[] {
  return methods.filter(
    (method) =>
      method.kind === "api_key" ||
      method.targetIds === undefined ||
      (targetId !== undefined && method.targetIds.includes(targetId)),
  );
}

export function defaultProviderAuthMethodId(
  methods: readonly ProviderAuthMethodDescriptor[],
  isRemoteTarget: boolean,
): string | null {
  if (methods.length === 0) return null;
  const first = methods[0]!;
  if (isRemoteTarget && first.kind === "browser_oauth" && first.preferDeviceCodeWhenRemote) {
    const deviceCode = methods.find((m) => m.kind === "device_code");
    if (deviceCode) return deviceCode.id;
  }
  return first.id;
}

interface ProviderAuthFlowTracker {
  cancelled: LRUCache<string, true>;
  autoOpened: LRUCache<string, true>;
  cleaning: LRUCache<string, Promise<boolean>>;
  starts: LRUCache<string, Promise<boolean>>;
}

const trackers = new WeakMap<QueryClient, ProviderAuthFlowTracker>();

onResetQueryClient(() => {
  trackers.delete(queryClient);
});

const startKeyOf = (deviceKey: DeviceKey, vendor: AgentVendor) => `${deviceKey}\0${vendor}`;
const flowKeyOf = (deviceKey: DeviceKey, vendor: AgentVendor, flowId: string) => `${startKeyOf(deviceKey, vendor)}\0${flowId}`;

function trackerOf(qc: QueryClient): ProviderAuthFlowTracker {
  let tracker = trackers.get(qc);
  if (tracker === undefined) {
    tracker = {
      cancelled: new LRUCache<string, true>({ max: PROVIDER_AUTH_FLOW_TRACK_MAX }),
      autoOpened: new LRUCache<string, true>({ max: PROVIDER_AUTH_FLOW_TRACK_MAX }),
      cleaning: new LRUCache({ max: PROVIDER_AUTH_FLOW_TRACK_MAX }),
      starts: new LRUCache({ max: PROVIDER_AUTH_FLOW_TRACK_MAX }),
    };
    trackers.set(qc, tracker);
  }
  return tracker;
}

export function forgetAuthFlows(qc: QueryClient, scope: ReadScope): void {
  const tracker = trackers.get(qc);
  if (tracker === undefined) return;
  for (const flows of [tracker.cancelled, tracker.autoOpened, tracker.cleaning, tracker.starts]) {
    for (const key of [...flows.keys()]) if (scopeCovers(scope, { device: readDevice(key.slice(0, key.indexOf("\0"))) })) flows.delete(key);
  }
}

export interface AuthStartOwner {
  active: () => boolean;
  claim: (flowId: string, current?: ProviderStatusItem) => void;
}

function providerRow(qc: QueryClient, deviceKey: DeviceKey, vendor: AgentVendor) {
  return qc.getQueryData<ProvidersStatusResponse>(PROVIDERS_QUERY_KEY(deviceKey))?.providers.find((p) => p.vendor === vendor);
}

async function blocksQueuedStart(qc: QueryClient, deviceKey: DeviceKey, result: ProviderStatusItem) {
  const { vendor, authFlow: flow } = result;
  const row = providerRow(qc, deviceKey, vendor);
  if (row && staleAuthRevision(row, result)) return !!row.authFlow && isProviderAuthFlowActive(row.authFlow.phase);
  if (flow?.phase !== "verifying" || isProviderAuthFlowCancelled(qc, deviceKey, vendor, flow.flowId)) return false;
  if (row?.authRevision && result.authRevision) return true;
  if (row?.authFlow?.flowId === flow.flowId) return isProviderAuthFlowActive(row.authFlow.phase);
  // A legacy snapshot cannot order a different flow or an empty row against this verification.
  advanceQueryGeneration(qc, providerGenerationId(deviceKey));
  await qc.invalidateQueries({ queryKey: PROVIDERS_QUERY_KEY(deviceKey) }, { throwOnError: true });
  const latest = providerRow(qc, deviceKey, vendor);
  return !latest || (latest.authFlow !== null && isProviderAuthFlowActive(latest.authFlow.phase));
}

// Concurrent starts can finish inspection in reverse order and abort the newer choice.
export async function queueAuthStart(
  qc: QueryClient, deviceKey: DeviceKey, vendor: AgentVendor,
  owner: AuthStartOwner,
  start: (source?: ProviderStatusItem) => Promise<ProviderStatusItem>,
  cleanup: (vendor: AgentVendor, id: string) => Promise<boolean>,
) {
  const { starts, cleaning } = trackerOf(qc);
  const key = startKeyOf(deviceKey, vendor);
  const current = () => providerRow(qc, deviceKey, vendor);
  const previous = starts.get(key);
  let blocked = false;
  let release!: (blocked: boolean) => void;
  const settled = new Promise<boolean>((resolve) => { release = resolve; });
  starts.set(key, settled);
  try {
    if (previous) blocked = await previous;
    const prior = current()?.authFlow;
    const pendingCleanup = prior && cleaning.get(flowKeyOf(deviceKey, vendor, prior.flowId));
    if (pendingCleanup) blocked ||= await pendingCleanup;
    const source = current();
    if (blocked || starts.get(key) !== settled || !owner.active() || source?.authFlow?.phase === "verifying") return;
    const result = await start(source);
    const flow = result.authFlow;
    if (!flow || flow.ownedByOtherClient || isProviderAuthFlowCancelled(qc, deviceKey, vendor, flow.flowId)) return;
    if (owner.active()) owner.claim(flow.flowId, current());
    else if (flow.phase === "verifying") blocked = await blocksQueuedStart(qc, deviceKey, result).catch(() => true);
    else if (isProviderAuthFlowActive(flow.phase)) blocked = await cleanup(vendor, flow.flowId);
  } finally {
    release(blocked);
    if (starts.get(key) === settled) starts.delete(key);
  }
}

export async function cleanupAuthFlow(
  qc: QueryClient, deviceKey: DeviceKey, vendor: AgentVendor, flowId: string,
  request: () => Promise<ProviderStatusItem>,
) {
  const tracker = trackerOf(qc);
  const key = flowKeyOf(deviceKey, vendor, flowId);
  const pending = tracker.cleaning.get(key);
  if (pending) return pending;
  tracker.autoOpened.set(key, true);
  const cleanup = request().then((result) => {
    const flow = result.authFlow;
    if (result.vendor !== vendor || (flow && (flow.flowId !== flowId || flow.ownedByOtherClient))) return true;
    if (!flow || flow.phase === "cancelled") {
      tracker.cancelled.set(key, true);
    }
    return blocksQueuedStart(qc, deviceKey, result);
  }).catch(() => true);
  tracker.cleaning.set(key, cleanup);
  try {
    return await cleanup;
  } finally {
    tracker.cleaning.delete(key);
  }
}

export function markProviderAuthFlowCancelled(qc: QueryClient, deviceKey: DeviceKey, vendor: AgentVendor, flowId: string): void {
  trackerOf(qc).cancelled.set(flowKeyOf(deviceKey, vendor, flowId), true);
}

export function isProviderAuthFlowCancelled(qc: QueryClient, deviceKey: DeviceKey, vendor: AgentVendor, flowId: string): boolean {
  return trackerOf(qc).cancelled.has(flowKeyOf(deviceKey, vendor, flowId));
}

export function claimProviderAuthFlowAutoOpen(qc: QueryClient, deviceKey: DeviceKey, vendor: AgentVendor, flowId: string): boolean {
  const tracker = trackerOf(qc);
  const key = flowKeyOf(deviceKey, vendor, flowId);
  if (tracker.cancelled.has(key) || tracker.autoOpened.has(key)) return false;
  tracker.autoOpened.set(key, true);
  return true;
}

export function stripCancelledAuthFlowItem(qc: QueryClient, deviceKey: DeviceKey, item: ProviderStatusItem): ProviderStatusItem {
  if (
    item.authFlow !== null &&
    isProviderAuthFlowActive(item.authFlow.phase) &&
    isProviderAuthFlowCancelled(qc, deviceKey, item.vendor, item.authFlow.flowId)
  ) {
    return { ...item, authFlow: null };
  }
  return item;
}

export function providerStatusQuery(
  qc: QueryClient,
  deviceKey: DeviceKey,
  fetch: () => Promise<ProvidersStatusResponse>,
) {
  const key = PROVIDERS_QUERY_KEY(deviceKey);
  return guardedQueryFn(qc, providerGenerationId(deviceKey), key, async () => {
    const status = await fetch();
    const cached = qc.getQueryData<ProvidersStatusResponse>(key);
    const providers = status.providers.map((item) => {
      const existing = cached?.providers.find((p) => p.vendor === item.vendor);
      return existing && staleAuthRevision(existing, item) ? existing : stripCancelledAuthFlowItem(qc, deviceKey, item);
    });
    return { ...status, providers };
  });
}

export function clearCancelledAuthFlow(
  prev: ProvidersStatusResponse | undefined,
  vendor: AgentVendor,
  flowId: string,
): ProvidersStatusResponse | undefined {
  if (prev === undefined) return undefined;
  let changed = false;
  const providers = prev.providers.map((existing) => {
    if (existing.vendor !== vendor || existing.authFlow?.flowId !== flowId) return existing;
    changed = true;
    return { ...existing, authFlow: null };
  });
  return changed ? { ...prev, providers } : prev;
}

export function staleAuthRevision(existing: ProviderStatusItem, incoming: ProviderStatusItem) {
  const prev = existing.authRevision;
  const next = incoming.authRevision;
  return prev && next && (next.epoch < prev.epoch ||
    (next.epoch === prev.epoch && (next.instance !== prev.instance || next.seq < prev.seq)));
}

export function mergeAuthStart(
  qc: QueryClient, deviceKey: DeviceKey, source: ProviderStatusItem | undefined,
  existing: ProviderStatusItem, incoming: ProviderStatusItem, active: boolean,
) {
  const flow = incoming.authFlow;
  if (!flow || isProviderAuthFlowCancelled(qc, deviceKey, incoming.vendor, flow.flowId)) return null;
  if (!active && flow.phase !== "verifying" && isProviderAuthFlowActive(flow.phase)) return null;
  if (source === existing || (existing.authRevision && incoming.authRevision)) return incoming;
  if (existing.authFlow?.flowId === flow.flowId) return existing;
  void qc.invalidateQueries({ queryKey: PROVIDERS_QUERY_KEY(deviceKey) });
  return null;
}

export function mergeAuthFlowResult(existing: ProviderStatusItem, incoming: ProviderStatusItem, flowId: string) {
  if (incoming.authFlow && incoming.authFlow.flowId !== flowId) return null;
  const current = existing.authFlow;
  return current?.flowId === flowId && isProviderAuthFlowActive(current.phase) ? incoming : null;
}

export function mergeAuthCancel(existing: ProviderStatusItem, incoming: ProviderStatusItem, flowId: string) {
  const flow = incoming.authFlow;
  if (existing.authRevision && incoming.authRevision && flow?.flowId === flowId && flow.phase === "verifying" && !flow.ownedByOtherClient) return incoming;
  return mergeAuthFlowResult(existing, incoming, flowId);
}
