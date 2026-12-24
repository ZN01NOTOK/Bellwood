import { queryOptions, useQuery, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isAgentVendor, vendorSpec, type QuotaResponse } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { QUOTA_REFRESHING_POLL_MS } from "./limits.ts";
import { refreshDeviceModels } from "./models.tsx";
import { fetchedQuotaUsage, type QuotaVendor } from "./selectors.ts";
import { useRerenderAt } from "./useRerenderAt.ts";

/** loading: the last reading, if any, while a probe runs; failed: the last probe failed, so its older reading is gone. */
export interface QuotaVendorStatusView {
  name: string;
  phase: "fresh" | "loading" | "failed";
}

const NO_QUOTA: QuotaVendor[] = [];
const NO_STATUSES: QuotaVendorStatusView[] = [];
const quotaKey = (client: HubClient) => ["quota", client.device ?? ""] as const;

interface QuotaView {
  rows: QuotaVendor[];
  statuses: QuotaVendorStatusView[];
  loading: boolean;
}

/**
 * Postcondition: rows holds no reading whose last probe or read failed, and statuses names only vendors with usage to show
 * or expect. pending means this open's refresh request has no reply yet; readFailed means the last read of the daemon failed.
 */
function quotaView(data: QuotaResponse | undefined, blocks: QuotaVendor[], pending: boolean, readFailed: boolean): QuotaView {
  if (data?.vendors === undefined) {
    const rows = readFailed ? NO_QUOTA : blocks;
    const names = pending ? [...new Set(rows.map((row) => row.name))] : [];
    return { rows, statuses: names.length ? names.map((name) => ({ name, phase: "loading" })) : NO_STATUSES, loading: pending };
  }
  const view: QuotaView = { rows: [], statuses: [], loading: false };
  for (const { vendor, fetchedAt, refreshing, lastAttempt } of data.vendors) {
    const name = isAgentVendor(vendor) ? vendorSpec(vendor).quota?.name : undefined;
    const outcome = lastAttempt?.outcome;
    if (name === undefined || outcome === "unavailable") continue;
    const loading = pending || (refreshing && !readFailed);
    view.loading ||= loading;
    const failed = outcome === "failed" || readFailed;
    if (failed && fetchedAt === null) continue;
    const rows = failed ? NO_QUOTA : blocks.filter((block) => block.name === name);
    if (!loading && !failed && rows.length === 0) continue;
    view.rows.push(...rows);
    view.statuses.push({ name, phase: loading ? "loading" : failed ? "failed" : "fresh" });
  }
  return view;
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

function refreshOnOpen(qc: QueryClient, client: HubClient, options: ReturnType<typeof fetchedQuotaOptions>): Promise<unknown> {
  const refresh = () => qc.fetchQuery({ ...options, queryFn: ({ signal }) => client.fetchQuota(signal, { refresh: true }), staleTime: 0 }).catch(() => undefined);
  const query = qc.getQueryCache().find<QuotaResponse>({ queryKey: options.queryKey, exact: true });
  // A read still in flight would otherwise absorb this fetch and the daemon would never hear the refresh.
  const inFlight = query?.state.fetchStatus === "fetching" ? query.promise : undefined;
  return inFlight === undefined ? refresh() : inFlight.catch(() => undefined).then(refresh);
}

/**
 * Postcondition: each transition to enabled (the user opened Usage) asks the daemon for one probe per vendor, and statuses
 * say loading from that render on. The snapshot is re-read every QUOTA_REFRESHING_POLL_MS until no vendor reports
 * refreshing, also after enabled turns false; nothing polls otherwise. refresh asks again while enabled.
 */
export function useFetchedQuota(
  qc: QueryClient,
  client: HubClient,
  { enabled, current, preload = false }: { enabled: boolean; current: boolean; preload?: boolean },
) {
  const options = useMemo(() => fetchedQuotaOptions(client, current), [client, current]);
  // With nothing cached, the refresh on open is the first read, so the query itself only polls.
  const cached = qc.getQueryData(options.queryKey) !== undefined;
  const { data, isError } = useQuery({
    ...options,
    enabled: preload || (enabled && cached),
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: ({ state }) => isRefreshing(state.data) && (enabled || state.status !== "error") ? QUOTA_REFRESHING_POLL_MS : false,
  }, qc);
  const [replied, setReplied] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setAttempt((n) => n + 1), []);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void refreshOnOpen(qc, client, options).then(() => { if (live) setReplied(true); });
    return () => {
      live = false;
      setReplied(false);
    };
  }, [enabled, attempt, qc, client, options]);
  const resets = useMemo(() => data?.groups.flatMap((g) => Object.values(g.windows).map((w) => w.resetsAt * 1000)) ?? [], [data]);
  const now = useRerenderAt(resets);
  const asOf = resets.reduce((last, t) => t <= now ? Math.max(last, t) : last, 0);
  const blocks = useMemo(() => data?.groups.length ? fetchedQuotaUsage(data, asOf, current) : NO_QUOTA, [data, asOf, current]);
  const pending = enabled && !replied;
  return useMemo(() => ({ ...quotaView(data, blocks, pending, isError), readFailed: isError, refresh }), [data, blocks, pending, isError, refresh]);
}
