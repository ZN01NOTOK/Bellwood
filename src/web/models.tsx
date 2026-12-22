import { type QueryClient, useQuery } from "@tanstack/react-query";
import { createContext, useContext, type ReactNode } from "react";
import {
  AGENT_VENDORS,
  AVAILABILITY_LABELS,
  bundledModelCatalog,
  completeModelCatalog,
  isSelectable,
  pickableVendorCatalogs,
  REFRESH_UNUSABLE,
  type AgentVendor,
  type ModelCatalog,
  type ModelsResponse,
} from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { sendForRead } from "./data-view.ts";
import { useClient } from "./device-scope.tsx";
import { MODEL_CATALOG_PROBING_POLL_MS } from "./limits.ts";
import { useHubQueryClient } from "./query-client.ts";

export const MODEL_CATALOG_REVALIDATE_MS = 5_000;

const CatalogEnabledContext = createContext(false);

const catalogKey = (client: HubClient) => client.device ?? "";
export const modelsQueryKey = (key: string) => ["models", key] as const;
const refreshUnusableQueryKey = (key: string) => ["models", key, REFRESH_UNUSABLE] as const;

export function isCatalogLoading(catalog: ModelCatalog): boolean {
  return catalog.probing === true && catalog.source !== "vendor";
}

function hasProbingCatalog(catalogs: readonly ModelCatalog[] | undefined): boolean {
  return catalogs?.some((c) => c.probing === true) === true;
}

function parseCatalogs(res: ModelsResponse): ModelCatalog[] {
  return Array.isArray(res?.catalogs) ? res.catalogs.map(completeModelCatalog) : [];
}

async function fetchCatalogs(client: HubClient): Promise<ModelCatalog[]> {
  return parseCatalogs(await client.fetchModels());
}

function revalidateCatalogs(qc: QueryClient, client: HubClient): void {
  const key = catalogKey(client);
  if (qc.isFetching({ queryKey: modelsQueryKey(key) }) > 0) return;
  void qc.prefetchQuery({
    queryKey: modelsQueryKey(key),
    queryFn: () => fetchCatalogs(client),
    staleTime: MODEL_CATALOG_REVALIDATE_MS,
  });
}

function refreshUnusableCatalogs(qc: QueryClient, client: HubClient): void {
  const key = catalogKey(client);
  const state = qc.getQueryState(modelsQueryKey(key));
  if (!state?.dataUpdatedAt || qc.isFetching({ queryKey: modelsQueryKey(key) }) > 0) return;
  void qc
    .fetchQuery({
      queryKey: refreshUnusableQueryKey(key),
      queryFn: () =>
        sendForRead(
          qc,
          { queryKey: modelsQueryKey(key) },
          async () => parseCatalogs(await client.fetchModels({ refresh: REFRESH_UNUSABLE })),
          (list) => qc.setQueryData(modelsQueryKey(key), list),
          { rereads: true },
        ),
      staleTime: 0,
    })
    .catch(() => {});
}

export function refreshDeviceModels(qc: QueryClient, client: HubClient): void {
  const key = catalogKey(client);
  void qc
    .fetchQuery({
      queryKey: modelsQueryKey(key),
      queryFn: async () => parseCatalogs(await client.fetchModels()),
      staleTime: 0,
    })
    .catch(() => {});
}

export function ModelCatalogProvider({ children }: { children: ReactNode; now?: () => number }) {
  return <CatalogEnabledContext.Provider value={true}>{children}</CatalogEnabledContext.Provider>;
}

const BUNDLED: readonly ModelCatalog[] = AGENT_VENDORS.map((v) => bundledModelCatalog(v));
const LOADING_BUNDLED: readonly ModelCatalog[] = BUNDLED.map((c) => ({ ...c, probing: true }));

export function useServerModelCatalogs({
  enabled = true,
  client: explicitClient,
}: {
  enabled?: boolean;
  client?: HubClient;
} = {}): readonly ModelCatalog[] | undefined {
  const contextClient = useClient();
  const client = explicitClient ?? contextClient;
  const qc = useHubQueryClient();
  const key = catalogKey(client);
  const { data } = useQuery(
    {
      queryKey: modelsQueryKey(key),
      queryFn: () => fetchCatalogs(client),
      staleTime: MODEL_CATALOG_REVALIDATE_MS,
      enabled,
      refetchInterval: ({ state }) => (enabled && hasProbingCatalog(state.data) ? MODEL_CATALOG_PROBING_POLL_MS : false),
    },
    qc,
  );
  return data;
}

export function useModelCatalogs(active = true): readonly ModelCatalog[] {
  const enabled = useContext(CatalogEnabledContext) && active;
  const client = useClient();
  const qc = useHubQueryClient();
  const key = catalogKey(client);
  const { data: catalogs, isError } = useQuery(
    {
      queryKey: modelsQueryKey(key),
      queryFn: () => fetchCatalogs(client),
      staleTime: MODEL_CATALOG_REVALIDATE_MS,
      enabled,
      refetchInterval: ({ state }) => (enabled && hasProbingCatalog(state.data) ? MODEL_CATALOG_PROBING_POLL_MS : false),
    },
    qc,
  );
  if (catalogs?.length) return catalogs;
  return enabled && !isError ? LOADING_BUNDLED : BUNDLED;
}

export function useModelCatalog(vendor: AgentVendor): ModelCatalog {
  return useModelCatalogs().find((c) => c.vendor === vendor) ?? bundledModelCatalog(vendor);
}

export function useRevalidateModels(): () => void {
  const enabled = useContext(CatalogEnabledContext);
  const client = useClient();
  const qc = useHubQueryClient();
  return () => {
    if (enabled) revalidateCatalogs(qc, client);
  };
}

export function vendorOptionLabel(catalog: ModelCatalog): string {
  const status = AVAILABILITY_LABELS[catalog.availability];
  return status === null ? catalog.label : `${catalog.label} (${status})`;
}

export function useRefreshModelCatalogs(): () => void {
  const enabled = useContext(CatalogEnabledContext);
  const client = useClient();
  const qc = useHubQueryClient();
  const catalogs = useModelCatalogs();
  const anyUnusable = catalogs.some((c) => !isSelectable(c.availability));
  return () => {
    if (!enabled) return;
    if (anyUnusable) refreshUnusableCatalogs(qc, client);
    else revalidateCatalogs(qc, client);
  };
}

export const ADD_PROVIDER_LABEL = "Add provider…";
export const ADD_PROVIDER_VALUE = "__bellwood_add_provider__";

export function useVendorChoices(current: AgentVendor): { options: readonly ModelCatalog[]; refreshUnusable: () => void } {
  const catalogs = useModelCatalogs();
  const refreshUnusable = useRefreshModelCatalogs();
  return {
    options: pickableVendorCatalogs(catalogs, current),
    refreshUnusable,
  };
}
