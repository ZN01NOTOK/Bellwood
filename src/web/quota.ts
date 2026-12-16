import { queryOptions, useQuery, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";
import { isAgentVendor, QUOTA_FRESH_TTL_MS, vendorSpec, type QuotaResponse, type VendorQuotaStatus } from "../shared/index.ts";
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

function freshUntil(data: QuotaResponse, fetchedAt: number, receivedAt: number) {
  return (data.snapshotAt === undefined ? receivedAt : fetchedAt) + QUOTA_FRESH_TTL_MS;
}

function unexpiredRows(data: QuotaResponse, { fetchedAt, refreshing, lastAttempt }: VendorQuotaStatus, rows: QuotaVendor[], asOf: number, receivedAt: number, awaiting: boolean) {
  const fresh = fetchedAt != null && freshUntil(data, fetchedAt, receivedAt) > asOf;
  // Daemons without snapshotAt also return readings that a probe is replacing or that the last one failed to renew.
  if (data.snapshotAt === undefined) return fresh && !refreshing && (lastAttempt === null || lastAttempt.outcome === "ok") ? rows : [];
  if (fresh) return rows;
  // A limit outlives its reading, so it stays until the pending answer confirms or drops it.
  return awaiting ? rows.map((row) => ({ ...row, windows: row.windows.filter((w) => w.percent >= 100) })).filter((row) => row.windows.length > 0) : [];
}

function quotaView(data: QuotaResponse | undefined, asOf: number, current: boolean, receivedAt: number, fetching: boolean) {
  if (!data) return { rows: NO_QUOTA, statuses: NO_STATUSES };
  const blocks = fetchedQuotaUsage(data, asOf, current);
  if (!current || !data.vendors) return { rows: blocks, statuses: NO_STATUSES };
  const statuses: QuotaVendorStatusView[] = [];
  const rows: QuotaVendor[] = [];
  for (const status of data.vendors) {
    const { vendor, refreshing, lastAttempt } = status;
    if (!isAgentVendor(vendor)) continue;
    const name = vendorSpec(vendor).quota?.name;
    if (!name) continue;
    const visible = unexpiredRows(data, status, blocks.filter((block) => block.name === name), asOf, receivedAt, fetching);
    if (!visible.length && (lastAttempt?.outcome === "unavailable" || (!refreshing && (!fetching || lastAttempt?.outcome === "failed")))) continue;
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
  const { data, dataUpdatedAt, isFetching, isError } = useQuery({
    ...options,
    enabled: preload || (enabled && cached),
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: ({ state }) => state.status !== "error" && isRefreshing(state.data) ? QUOTA_REFRESHING_POLL_MS : false,
  }, qc);
  const offset = (data?.snapshotAt ?? dataUpdatedAt) - dataUpdatedAt;
  const deadlines = useMemo(() => [
    ...data?.groups.flatMap((g) => Object.values(g.windows).map((w) => w.resetsAt * 1000)) ?? [],
    ...data?.vendors?.flatMap((v) => v.fetchedAt == null ? [] : [freshUntil(data, v.fetchedAt, dataUpdatedAt)]) ?? [],
  ].filter((t) => t > 0).map((t) => t - offset), [data, dataUpdatedAt, offset]);
  const now = useRerenderAt(deadlines);
  const asOf = deadlines.reduce((last, t) => t <= now ? Math.max(last, t) : last, 0);
  const expired = current && data?.vendors && asOf > dataUpdatedAt ? asOf : 0;
  const previous = useRef({ expired, enabled });
  useEffect(() => {
    const due = previous.current.enabled && expired > previous.current.expired;
    previous.current = { expired, enabled };
    if (enabled && due) refreshOnOpen(qc, client, options);
  }, [enabled, expired, qc, client, options]);
  useEffect(() => {
    if (enabled) refreshOnOpen(qc, client, options);
  }, [enabled, qc, client, options]);
  const answer = current && isError ? undefined : data;
  const pending = enabled && (isFetching || expired > 0);
  const { rows, statuses } = useMemo(() => quotaView(answer, asOf + offset, current, dataUpdatedAt, pending),
    [answer, asOf, offset, current, dataUpdatedAt, pending]);
  const loading = answer === undefined && isFetching;
  return useMemo(() => ({ rows, statuses, loading }), [rows, statuses, loading]);
}
