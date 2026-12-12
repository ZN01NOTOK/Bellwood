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
import { onResetQueryClient, queryClient } from "./query-client.ts";

export function isProviderAuthFlowActive(phase: ProviderAuthFlowPhase): boolean {
  return (
    phase === "starting" ||
    phase === "waiting_browser" ||
    phase === "waiting_device_code" ||
    phase === "verifying"
  );
}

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
  cleaning: LRUCache<string, true>;
}

const trackers = new WeakMap<QueryClient, ProviderAuthFlowTracker>();

onResetQueryClient(() => {
  trackers.delete(queryClient);
});

const flowKeyOf = (deviceKey: DeviceKey, vendor: AgentVendor, flowId: string) => `${deviceKey}\0${vendor}\0${flowId}`;

function trackerOf(qc: QueryClient): ProviderAuthFlowTracker {
  let tracker = trackers.get(qc);
  if (tracker === undefined) {
    tracker = {
      cancelled: new LRUCache<string, true>({ max: PROVIDER_AUTH_FLOW_TRACK_MAX }),
      autoOpened: new LRUCache<string, true>({ max: PROVIDER_AUTH_FLOW_TRACK_MAX }),
      cleaning: new LRUCache<string, true>({ max: PROVIDER_AUTH_FLOW_TRACK_MAX }),
    };
    trackers.set(qc, tracker);
  }
  return tracker;
}

export function isCleaningAuthFlow(qc: QueryClient, deviceKey: DeviceKey, vendor: AgentVendor, flowId: string): boolean {
  return trackerOf(qc).cleaning.has(flowKeyOf(deviceKey, vendor, flowId));
}

export async function cleanupAuthFlow(
  qc: QueryClient, deviceKey: DeviceKey, vendor: AgentVendor, flowId: string,
  request: () => Promise<ProviderStatusItem | null>,
) {
  const tracker = trackerOf(qc);
  const key = flowKeyOf(deviceKey, vendor, flowId);
  if (tracker.cleaning.has(key)) return;
  tracker.cleaning.set(key, true);
  tracker.autoOpened.set(key, true);
  try {
    const result = await request();
    if (result?.authFlow === null || (result?.authFlow?.flowId === flowId && result.authFlow.phase === "cancelled")) {
      tracker.cancelled.set(key, true);
    }
  } finally {
    tracker.cleaning.delete(key);
  }
}

export function markProviderAuthFlowCancelled(qc: QueryClient, deviceKey: DeviceKey, vendor: AgentVendor, flowId: string): void {
  trackerOf(qc).cancelled.set(flowKeyOf(deviceKey, vendor, flowId), true);
}

export function clearProviderAuthFlowTracking(qc: QueryClient, deviceKey: DeviceKey, vendor: AgentVendor, flowId: string): void {
  const tracker = trackerOf(qc);
  const key = flowKeyOf(deviceKey, vendor, flowId);
  tracker.cancelled.delete(key);
  tracker.autoOpened.delete(key);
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

export function stripCancelledAuthFlows(
  qc: QueryClient,
  deviceKey: DeviceKey,
  status: ProvidersStatusResponse,
): ProvidersStatusResponse {
  let changed = false;
  const providers = status.providers.map((item) => {
    const next = stripCancelledAuthFlowItem(qc, deviceKey, item);
    if (next !== item) changed = true;
    return next;
  });
  return changed ? { ...status, providers } : status;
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

export function mergeAuthFlowResult(
  existing: ProviderStatusItem,
  incoming: ProviderStatusItem,
  action: "start" | "cancel",
  expectedFlowId: string | undefined,
): ProviderStatusItem {
  const current = existing.authFlow;
  if (!current) return incoming;
  if (action === "cancel") return current.flowId === expectedFlowId && isProviderAuthFlowActive(current.phase) ? incoming : existing;
  if (current.flowId === expectedFlowId) return incoming;
  // Polling may already have seen verification or a replacement before start returns.
  return current.flowId === incoming.authFlow?.flowId && current.phase !== "verifying" && isProviderAuthFlowActive(current.phase)
    ? incoming : existing;
}
