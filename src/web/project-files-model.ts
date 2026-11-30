// Invariant: derived project-file view models memoize in WeakMaps keyed on input objects so child memo boundaries stay intact.
import type { PmId, ProjectDirPage, ProjectFileEntry, ProjectFolderId } from "../shared/index.ts";
import type { PreviewFile } from "./components/FilePreview.tsx";
import type { DeviceKey } from "./devices.ts";

export interface BreadcrumbSegment {
  label: string;
  relPath: string;
  isCurrent: boolean;
}

export interface ProjectFileRow {
  key: string;
  entry: ProjectFileEntry;
  sizeLabel: string | null;
}

/**
 * Precondition: folderName is the bound folder display name and relPath is a canonical POSIX relative path ("" for root).
 * Postcondition: returns ordered clickable breadcrumb segments from folder root to relPath, memoized for stable references.
 */
export function breadcrumbSegmentsOf(_folderName: string, _relPath: string): readonly BreadcrumbSegment[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: page is a ProjectDirPage returned by the daemon.
 * Postcondition: returns folders-first rows with formatted sizes; repeated calls with the same page reference return the identical array reference.
 */
export function projectFileRowsOf(_page: ProjectDirPage): readonly ProjectFileRow[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: entry is a regular file entry under folderId for pmId, and urlOf resolves a device-scoped API URL.
 * Postcondition: returns a PreviewFile pointing at API_PATHS.pmFilesContent with a project FileActionTarget, stable per entry reference.
 */
export function projectFilePreviewOf(
  _pmId: PmId,
  _folderId: ProjectFolderId,
  _entry: ProjectFileEntry,
  _urlOf: (path: string) => string,
): PreviewFile {
  throw new Error("Not implemented");
}

/**
 * Postcondition: returns the monotonic queryGenerationOf key scoping project-file cache invalidations for one (deviceKey, pmId).
 */
export function projectFilesGenId(_deviceKey: DeviceKey, _pmId: PmId): string {
  throw new Error("Not implemented");
}
