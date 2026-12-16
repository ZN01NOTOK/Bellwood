import { queryOptions, useQuery, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { isAgentVendor, QUOTA_FRESH_TTL_MS, vendorSpec, type QuotaResponse } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { QUOTA_REFRESHING_POLL_MS } from "./limits.ts";
import { refreshDeviceModels } from "./models.tsx";
import { fetchedQuotaUsage, type QuotaVendor } from "./selectors.ts";
import { useRerenderAt } from "./useRerenderAt.ts";

export interface QuotaVendorStatusView {
  name: string;
  loading: boolean;
}

const NO_QUOTA: QuotaVendor[] = [];
const NO_STATUSES: QuotaVendorStatusView[] = [];
const quotaKey = (client: HubClient) => ["quota", client.device ?? ""] as const;

function quotaView(data: QuotaResponse | undefined, asOf: number, current: boolean) {
  if (!data) return { rows: NO_QUOTA, statuses: NO_STATUSES };
  const blocks = fetchedQuotaUsage(data, asOf, current);
  if (!current || !data.vendors) return { rows: blocks, statuses: NO_STATUSES };
  const statuses: QuotaVendorStatusView[] = [];
  const rows: QuotaVendor[] = [];
  for (const { vendor, fetchedAt, refreshing, checkingCredentials, lastAttempt } of data.vendors) {
    if (!isAgentVendor(vendor) || lastAttempt?.outcome === "unavailable") continue;
    if (lastAttempt?.outcome === "failed" && !refreshing) continue;
    const name = vendorSpec(vendor).quota?.name;
    if (!name) continue;
    const fresh = (!refreshing || checkingCredentials) && fetchedAt != null && fetchedAt + QUOTA_FRESH_TTL_MS > asOf && lastAttempt?.outcome !== "failed";
    const visible = fresh ? blocks.filter((block) => block.name === name) : [];
    statuses.push({ name, loading: !visible.length });
    rows.push(...visible);
  }
  return { rows, statuses };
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

export function useFetchedQuota(
  qc: QueryClient,
  client: HubClient,
  { enabled, current, preload = false }: { enabled: boolean; current: boolean; preload?: boolean },
) {
  const options = useMemo(() => fetchedQuotaOptions(client, current), [client, current]);
  // With nothing cached, the refresh on open is the first read, so the query itself only polls.
  const cached = qc.getQueryData(options.queryKey) !== undefined;
  const { data, isFetching, isError } = useQuery({
    ...options,
    enabled: preload || (enabled && cached),
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: ({ state }) => state.status !== "error" && isRefreshing(state.data) ? QUOTA_REFRESHING_POLL_MS : false,
  }, qc);
  const deadlines = useMemo(() => [
    ...data?.groups.flatMap((g) => Object.values(g.windows).map((w) => w.resetsAt * 1000)) ?? [],
    ...data?.vendors?.flatMap((v) => v.fetchedAt == null ? [] : [v.fetchedAt + QUOTA_FRESH_TTL_MS]) ?? [],
  ], [data]);
  const now = useRerenderAt(deadlines);
  const asOf = deadlines.reduce((last, t) => t <= now ? Math.max(last, t) : last, 0);
  const expired = current && data?.vendors && asOf > 0 ? asOf : 0;
  const previous = useRef({ expired, data, enabled });
  useEffect(() => {
    const due = previous.current.enabled && previous.current.data === data && expired > previous.current.expired;
    previous.current = { expired, data, enabled };
    if (enabled && due) refreshOnOpen(qc, client, options);
  }, [enabled, data, expired, qc, client, options]);
  useEffect(() => {
    if (enabled) refreshOnOpen(qc, client, options);
  }, [enabled, qc, client, options]);
  const answer = current && isError ? undefined : data;
  const { rows, statuses } = useMemo(() => quotaView(answer, asOf, current), [answer, asOf, current]);
  const loading = answer === undefined && isFetching;
  return useMemo(() => ({ rows, statuses, loading }), [rows, statuses, loading]);
}
