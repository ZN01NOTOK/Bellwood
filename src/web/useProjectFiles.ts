import { useQuery, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { PROJECT_FILES_CACHE_MAX_DIRS, PROJECT_FILES_MAX_DIR_ENTRIES, type PmId, type ProjectDirPage, type ProjectFolderId } from "../shared/index.ts";
import { useClient } from "./device-scope.tsx";
import type { DeviceKey } from "./devices.ts";
import { PROJECT_FILES_SEARCH_DEBOUNCE_MS, PROJECT_FILES_STALE_MS } from "./limits.ts";
import { projectFilesGenId } from "./project-files-model.ts";
import { guardedQueryFn, queryGenerationOf, releaseQueryGeneration, useHubQueryClient } from "./query-client.ts";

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

export function useProjectDir({ deviceKey, pmId, folderId, relPath, enabled }: Location & { relPath: string }) {
  const client = useClient();
  const qc = useHubQueryClient();
  const key = ["project-files", deviceKey, pmId, "dir", folderId, relPath];
  return useQuery({
    ...opts, gcTime: PROJECT_FILES_STALE_MS, queryKey: key, enabled: enabled && folderId !== null,
    queryFn: ({ signal }) => guardedQueryFn(qc, projectFilesGenId(deviceKey, pmId), key, async () => {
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
    })(),
  }, qc);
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
