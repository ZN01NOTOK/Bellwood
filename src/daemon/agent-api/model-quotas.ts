import type { QuotaResponse } from "../../shared/api.ts";
import type { HubVendorQuota } from "../../shared/hub.ts";
import { HUB_MODELS_QUOTA_WAIT_MS, HUB_MODELS_REFRESH_QUOTA_WAIT_MS } from "../../shared/limits.ts";
import { AGENT_VENDORS, type AgentVendor } from "../../shared/vendors.ts";
import { mergeVendorQuota, type ObservedQuotaStore } from "../quota/observed-quota.ts";
import type { ProviderQuota } from "../quota/provider-quota.ts";
import { unlessAborted } from "../sent-files.ts";

export interface AgentApiQuotaOptions {
  observed: ObservedQuotaStore;
  getSnapshot: ProviderQuota["getSnapshot"];
  now?: () => number;
}

export async function prepareModelQuotas(
  quota: AgentApiQuotaOptions | undefined,
  vendor: AgentVendor | undefined,
  refresh: boolean,
  signal: AbortSignal,
): Promise<Partial<Record<AgentVendor, HubVendorQuota>> | undefined> {
  if (quota === undefined) return undefined;
  const timeoutMs = refresh ? HUB_MODELS_REFRESH_QUOTA_WAIT_MS : HUB_MODELS_QUOTA_WAIT_MS;
  const vendors = vendor === undefined ? AGENT_VENDORS : [vendor];
  const snap = await unlessAborted(
    quota.getSnapshot({ ...(vendor ? { vendor } : {}), ...(refresh ? { refresh: true } : {}), timeoutMs }).catch(() => null),
    signal,
    () => null,
  );
  const fetched: QuotaResponse | null = snap?.response ?? null;
  const probedAt: Partial<Record<AgentVendor, number>> = snap?.probedAt ?? {};
  const at = (quota.now ?? Date.now)();
  if (fetched !== null) {
    for (const v of vendors) {
      const startedAt = probedAt[v];
      if (startedAt !== undefined) quota.observed.reconcileFetched(v, fetched, startedAt, at);
    }
  }
  const observed = quota.observed.snapshot(at);
  return Object.fromEntries(vendors.flatMap((v) => {
    const startedAt = probedAt[v];
    const current = fetched !== null && startedAt !== undefined ? quota.observed.currentFetched(v, fetched, startedAt, at) : null;
    const entry = mergeVendorQuota(v, observed[v] ?? null, current, at, startedAt);
    return entry === undefined ? [] : [[v, entry]];
  }));
}
