import { queryOptions, useQuery, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { vendorSpec, type AgentVendor, type QuotaResponse } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { QUOTA_REFRESHING_POLL_MS } from "./limits.ts";
import { refreshDeviceModels } from "./models.tsx";
import { fetchedQuotaUsage, type QuotaVendor } from "./selectors.ts";
import { useRerenderAt } from "./useRerenderAt.ts";

/** fresh: settled reading; refreshing: reading shown while a probe runs; stale: the last probe failed or answered nothing; loading: no reading yet and a probe runs or is due; none: no reading and the last probe got nothing. */
export type QuotaVendorPhase = "fresh" | "refreshing" | "stale" | "loading" | "none";

export interface QuotaVendorStatusView {
  vendor: AgentVendor;
  name: string;
  phase: QuotaVendorPhase;
  asOf: number | null;
}

const NO_QUOTA: QuotaVendor[] = [];
const NO_STATUSES: QuotaVendorStatusView[] = [];
const quotaKey = (client: HubClient) => ["quota", client.device ?? ""] as const;
const statusCache = new WeakMap<QuotaResponse, QuotaVendorStatusView[]>();

/** Postcondition: one view per vendor in response.vendors, in daemon order; the same array for the same response object. */
export function quotaVendorStatuses(response: QuotaResponse | undefined): QuotaVendorStatusView[] {
  if (response?.vendors === undefined || response.vendors.length === 0) return NO_STATUSES;
  const hit = statusCache.get(response);
  if (hit !== undefined) return hit;
  const views = response.vendors.map(({ vendor, fetchedAt, refreshing, lastAttempt }): QuotaVendorStatusView => {
    const spec = vendorSpec(vendor);
    const name = spec.quota?.name ?? spec.label;
    if (fetchedAt === null) return { vendor, name, phase: refreshing || lastAttempt === null ? "loading" : "none", asOf: null };
    if (refreshing) return { vendor, name, phase: "refreshing", asOf: fetchedAt };
    return { vendor, name, phase: lastAttempt !== null && lastAttempt.outcome !== "ok" ? "stale" : "fresh", asOf: fetchedAt };
  });
  statusCache.set(response, views);
  return views;
}

// A reading whose windows all reset since the daemon answered has nothing left to show until the next answer lands.
function withoutExpiredReadings(statuses: QuotaVendorStatusView[], rows: readonly QuotaVendor[]): QuotaVendorStatusView[] {
  if (!statuses.some((s) => s.asOf !== null && !rows.some((row) => row.name === s.name))) return statuses;
  return statuses.map((s) => s.asOf !== null && !rows.some((row) => row.name === s.name) ? { ...s, phase: "loading", asOf: null } : s);
}

const isRefreshing = (data: QuotaResponse | undefined) => data?.vendors?.some((v) => v.refreshing) === true;

function fetchedQuotaOptions(client: HubClient, current: boolean) {
  return queryOptions({
    queryKey: [...quotaKey(client), current],
    queryFn: ({ signal }) => client.fetchQuota(signal),
    staleTime: Infinity,
  });
}

export function refreshProviderData(qc: QueryClient, client: HubClient) {
  refreshDeviceModels(qc, client);
  void qc.refetchQueries({ queryKey: quotaKey(client) });
}

function refreshOnOpen(qc: QueryClient, client: HubClient, options: ReturnType<typeof fetchedQuotaOptions>) {
  const refresh = () => qc.fetchQuery({ ...options, queryFn: ({ signal }) => client.fetchQuota(signal, { refresh: true }), staleTime: 0 }).catch(() => undefined);
  const query = qc.getQueryCache().find<QuotaResponse>({ queryKey: options.queryKey, exact: true });
  // A read still in flight would otherwise absorb this fetch and the daemon would never hear the refresh.
  const inFlight = query?.state.fetchStatus === "fetching" ? query.promise : undefined;
  if (inFlight === undefined) void refresh();
  else void inFlight.catch(() => undefined).then(refresh);
}

/**
 * Postcondition: while enabled (the user is looking), each transition to enabled asks the daemon for one refresh and re-reads
 * its snapshot every QUOTA_REFRESHING_POLL_MS only while a vendor reports refreshing; nothing polls otherwise. A failed read
 * keeps the last answer, and loading is true only until the first answer arrives.
 */
export function useFetchedQuota(
  qc: QueryClient,
  client: HubClient,
  { enabled, current, preload = false }: { enabled: boolean; current: boolean; preload?: boolean },
) {
  const options = useMemo(() => fetchedQuotaOptions(client, current), [client, current]);
  // With nothing cached, the refresh on open is the first read, so the query itself only polls.
  const cached = qc.getQueryData(options.queryKey) !== undefined;
  const { data, isFetching } = useQuery({
    ...options,
    enabled: preload || (enabled && cached),
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: ({ state }) => enabled && isRefreshing(state.data) ? QUOTA_REFRESHING_POLL_MS : false,
  }, qc);
  useEffect(() => {
    if (enabled) refreshOnOpen(qc, client, options);
  }, [enabled, qc, client, options]);
  const resets = useMemo(() => data?.groups.flatMap((g) => Object.values(g.windows).map((w) => w.resetsAt * 1000)) ?? [], [data]);
  useRerenderAt(resets);
  const now = Date.now();
  const asOf = resets.reduce((last, t) => t <= now ? Math.max(last, t) : last, 0);
  const rows = useMemo(() => {
    if (!data?.groups.length) return NO_QUOTA;
    return fetchedQuotaUsage(data, asOf, current);
  }, [data, asOf, current]);
  const statuses = useMemo(() => withoutExpiredReadings(quotaVendorStatuses(data), rows), [data, rows]);
  const loading = data === undefined && isFetching;
  return useMemo(() => ({ rows, statuses, loading }), [rows, statuses, loading]);
}
