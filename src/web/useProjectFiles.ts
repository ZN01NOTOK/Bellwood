import { useQueries, useQuery, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import pLimit from "p-limit";
import { useCallback, useEffect, useState } from "react";
import { PROJECT_FILES_CACHE_MAX_DIRS, PROJECT_FILES_MAX_DIR_ENTRIES, type PmId, type ProjectDirPage, type ProjectFolderId } from "../shared/index.ts";
import { ApiError, type HubClient } from "./client.ts";
import { useClient } from "./device-scope.tsx";
import type { DeviceKey } from "./devices.ts";
import { PROJECT_FILES_READS_MAX, PROJECT_FILES_SEARCH_DEBOUNCE_MS, PROJECT_FILES_STALE_MS } from "./limits.ts";
import { projectFilesGenId } from "./project-files-model.ts";
import { guardedQueryFn, queryGenerationOf, releaseQueryGeneration, useHubQueryClient } from "./query-client.ts";
import { endsAccess, retainedRead } from "./read-cache.ts";
import { useDeviceReturn } from "./use-device-return.ts";

const opts = { staleTime: PROJECT_FILES_STALE_MS, gcTime: 0, refetchOnMount: "always", retry: false } as const;

const observed = new WeakSet<QueryClient>();

function boundDirectoryCache(qc: QueryClient) {
  const cache = qc.getQueryCache();
  if (!observed.has(qc)) {
    observed.add(qc);
    cache.subscribe(event => {
      const [group, device, pm] = event.query.queryKey;
      if (event.type === "removed" && group === "project-files" && typeof device === "string" && typeof pm === "number" &&
          !cache.find({ queryKey: [group, device, pm], exact: false })) {
        releaseQueryGeneration(qc, projectFilesGenId(device, pm));
      }
    });
  }
  const idle = cache.findAll({ queryKey: ["project-files"], type: "inactive" })
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
  for (const query of idle.slice(PROJECT_FILES_CACHE_MAX_DIRS - 1)) cache.remove(query);
}

export async function invalidateProjectFiles(qc: QueryClient, deviceKey: DeviceKey, pmId: PmId): Promise<void> {
  const state = queryGenerationOf(qc, projectFilesGenId(deviceKey, pmId));
  state.latest = state.gen = Math.max(state.latest, state.gen) + 1;
  const filter = { queryKey: ["project-files", deviceKey, pmId] };
  await qc.cancelQueries(filter);
  qc.removeQueries({ ...filter, type: "inactive" });
  await qc.invalidateQueries(filter);
}

interface Location {
  deviceKey: DeviceKey;
  pmId: PmId;
  folderId: ProjectFolderId | null;
  enabled: boolean;
}

type DirKey = readonly ["project-files", DeviceKey, PmId, "dir", ProjectFolderId | null, string];

const dirKeyOf = (deviceKey: DeviceKey, pmId: PmId, folderId: ProjectFolderId | null, relPath: string): DirKey =>
  ["project-files", deviceKey, pmId, "dir", folderId, relPath];

function readDir(qc: QueryClient, client: HubClient, key: DirKey, signal: AbortSignal): Promise<ProjectDirPage> {
  const [, deviceKey, pmId, , folderId, relPath] = key;
  return guardedQueryFn(qc, projectFilesGenId(deviceKey, pmId), key, async () => {
    boundDirectoryCache(qc);
    const first = await client.projectDir(pmId, folderId!, relPath, null, signal);
    if (!first.nextCursor) return first;
    const entries = [...first.entries];
    let page: ProjectDirPage = first;
    while (page.nextCursor && entries.length < PROJECT_FILES_MAX_DIR_ENTRIES) {
      page = await client.projectDir(pmId, folderId!, relPath, page.nextCursor, signal);
      if (!page.entries.length) break;
      entries.push(...page.entries);
    }
    return { ...first, entries: entries.slice(0, PROJECT_FILES_MAX_DIR_ENTRIES), nextCursor: null };
  })();
}

export function useProjectDir({ deviceKey, pmId, folderId, relPath, enabled }: Location & { relPath: string }) {
  const client = useClient();
  const qc = useHubQueryClient();
  const key = dirKeyOf(deviceKey, pmId, folderId, relPath);
  return useQuery({
    ...opts, gcTime: PROJECT_FILES_STALE_MS, queryKey: key, enabled: enabled && folderId !== null,
    queryFn: ({ signal }) => readDir(qc, client, key, signal),
  }, qc);
}

export interface ProjectLayerPlace {
  readonly folderId: ProjectFolderId;
  readonly relPath: string;
}

export interface ProjectLayer {
  /** What was read last. A failed check keeps it, unless the folder is gone or may not be read any more. */
  readonly page: ProjectDirPage | undefined;
  /** The last answer was a failure and there is nothing to show. It stays so while the folder is read again. */
  readonly failed: boolean;
  readonly reading: boolean;
}

const inTurn = pLimit(PROJECT_FILES_READS_MAX);
const isGone = (error: unknown) => error instanceof ApiError && error.status === 404;

const layersOf = (results: readonly UseQueryResult<ProjectDirPage>[]): readonly ProjectLayer[] =>
  results.map(({ data, error, errorUpdateCount, isFetching }) => {
    const page = endsAccess(error) || isGone(error) ? undefined : data;
    return { page, failed: errorUpdateCount > 0 && page === undefined, reading: isFetching };
  });

/** Every open folder of the file tree, in the order asked for. Each is read again when it opens, when the reader comes back to the window and when the computer is back. */
export function useProjectLayers({ deviceKey, pmId, places }: { deviceKey: DeviceKey; pmId: PmId; places: readonly ProjectLayerPlace[] }) {
  const client = useClient();
  const qc = useHubQueryClient();
  const layers = useQueries({
    queries: places.map(({ folderId, relPath }) => {
      const key = dirKeyOf(deviceKey, pmId, folderId, relPath);
      return {
        ...opts, ...retainedRead<ProjectDirPage>({ isEmpty: (page) => page.entries.length === 0 }), queryKey: key,
        queryFn: ({ signal }: { signal: AbortSignal }) => inTurn(() => readDir(qc, client, key, signal)),
      };
    }),
    combine: layersOf,
  }, qc);
  const refresh = useCallback(() => {
    // An answer that is still on its way may have left before the change that the reader comes back for.
    void qc.refetchQueries({ queryKey: ["project-files", deviceKey, pmId], type: "active" });
  }, [qc, deviceKey, pmId]);
  const retry = useCallback(({ folderId, relPath }: ProjectLayerPlace) => {
    void qc.refetchQueries({ queryKey: dirKeyOf(deviceKey, pmId, folderId, relPath), exact: true }, { cancelRefetch: false });
  }, [qc, deviceKey, pmId]);
  useWindowReturn(refresh);
  useDeviceReturn(deviceKey, refresh);
  return { layers, refresh, retry };
}

function useWindowReturn(run: () => void) {
  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState === "visible") run();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [run]);
}

export function useProjectFileSearch({ deviceKey, pmId, folderId, query, enabled }: Location & { query: string }) {
  const [debounced, setDebounced] = useState(query);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query), PROJECT_FILES_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);
  const qc = useHubQueryClient();
  const client = useClient();
  const key = ["project-files", deviceKey, pmId, "search", folderId, debounced];
  return useQuery({
    ...opts, queryKey: key, enabled: enabled && !!debounced && query === debounced,
    queryFn: ({ signal }) => guardedQueryFn(qc, projectFilesGenId(deviceKey, pmId), key, () => client.searchProjectFiles(pmId, folderId, debounced, signal))(),
  }, qc);
}
