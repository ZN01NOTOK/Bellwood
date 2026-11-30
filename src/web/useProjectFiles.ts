// Invariant: every project-file React Query read and manual refresh orders through queryGenerationOf and guardedQueryFn.
import type { QueryClient } from "@tanstack/react-query";
import type { PmId, ProjectDirPage, ProjectFileSearchResponse, ProjectFolderId } from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import type { ErrorLike } from "./format.ts";
import { guardedQueryFn, queryGenerationOf } from "./query-client.ts";

export interface ProjectDirQueryState {
  data: ProjectDirPage | undefined;
  status: "loading" | "ready" | "error";
  isFetching: boolean;
  error: ErrorLike | null;
  refresh: () => void;
}

export interface ProjectFileSearchQueryState {
  data: ProjectFileSearchResponse | undefined;
  status: "idle" | "loading" | "ready" | "error";
  error: ErrorLike | null;
}

/**
 * Precondition: qc is the workbench QueryClient and deviceKey/pmId identify the PM whose folders or disk contents changed.
 * Postcondition: advances the shared monotonic QueryGeneration watermark and invalidates cached directory and search queries for that PM.
 */
export function invalidateProjectFiles(_qc: QueryClient, _deviceKey: DeviceKey, _pmId: PmId): Promise<void> {
  void queryGenerationOf;
  void guardedQueryFn;
  throw new Error("Not implemented");
}

/**
 * Precondition: rendered inside QueryClientProvider and DeviceScope.
 * Postcondition: fetches and caches a directory listing using guardedQueryFn with staleTime = PROJECT_FILES_STALE_MS, refetchOnMount = "always", and retry = false.
 */
export function useProjectDir(_input: {
  deviceKey: DeviceKey;
  pmId: PmId;
  folderId: ProjectFolderId | null;
  relPath: string;
  enabled: boolean;
}): ProjectDirQueryState {
  throw new Error("Not implemented");
}

/**
 * Precondition: rendered inside QueryClientProvider and DeviceScope.
 * Postcondition: debounces query by PROJECT_FILES_SEARCH_DEBOUNCE_MS and searches bound project folders through guardedQueryFn.
 */
export function useProjectFileSearch(_input: {
  deviceKey: DeviceKey;
  pmId: PmId;
  folderId: ProjectFolderId | null;
  query: string;
  enabled: boolean;
}): ProjectFileSearchQueryState {
  throw new Error("Not implemented");
}
