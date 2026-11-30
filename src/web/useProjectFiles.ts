import type { QueryClient } from "@tanstack/react-query";
import type {
  PmId,
  ProjectDirPage,
  ProjectFileSearchResponse,
  ProjectFolderId,
} from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";

// Invariant: all project-file directory and search queries coordinate refreshes and folders.updated invalidations through queryGenerationOf and guardedQueryFn so stale in-flight fetches never overwrite newer state.

export interface ProjectDirQueryState {
  data: ProjectDirPage | undefined;
  error: unknown;
  isLoading: boolean;
  isFetching: boolean;
  refresh: () => void;
}

export interface ProjectFileSearchQueryState {
  data: ProjectFileSearchResponse | undefined;
  error: unknown;
  isLoading: boolean;
  isFetching: boolean;
  refresh: () => void;
}

/**
 * Precondition: called inside DeviceScope and QueryClientProvider; enabled is false when the Files panel is closed.
 * Postcondition: fetches one bound directory page using guardedQueryFn, refetches on mount when reopened so stale listings refresh, and exposes manual refresh advancing the shared generation counter.
 */
export function useProjectDir(_input: {
  pmId: PmId;
  folderId: ProjectFolderId | null;
  relPath: string;
  enabled: boolean;
}): ProjectDirQueryState {
  throw new Error("Not implemented");
}

/**
 * Precondition: called inside DeviceScope and QueryClientProvider; query is debounced by PROJECT_FILES_SEARCH_DEBOUNCE_MS before fetching.
 * Postcondition: runs bounded filename search within the bound folder when query is non-empty and enabled is true.
 */
export function useProjectFileSearch(_input: {
  pmId: PmId;
  folderId: ProjectFolderId | null;
  query: string;
  enabled: boolean;
}): ProjectFileSearchQueryState {
  throw new Error("Not implemented");
}

/**
 * Precondition: qc is the active QueryClient; deviceKey and pmId identify the PM whose folders or files changed.
 * Postcondition: advances the monotonic QueryGeneration watermark and invalidates all directory and search queries for that PM.
 */
export function invalidateProjectFiles(_qc: QueryClient, _deviceKey: DeviceKey, _pmId: PmId): Promise<void> {
  throw new Error("Not implemented");
}
