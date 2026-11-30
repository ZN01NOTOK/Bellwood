import type {
  PmId,
  ProjectDirPage,
  ProjectFileEntry,
  ProjectFolder,
  ProjectFolderId,
} from "../shared/index.ts";
import type { DeviceKey } from "./devices.ts";
import type { PreviewFile } from "./components/FilePreview.tsx";

// Invariant: derived directory rows, breadcrumbs, and preview descriptors return stable references for identical inputs via WeakMap caches so memoized panels avoid redundant re-renders.

export interface ProjectFileBreadcrumb {
  label: string;
  relPath: string;
  isCurrent: boolean;
}

export interface ProjectFileRow {
  entry: ProjectFileEntry;
  sizeLabel: string | null;
}

export interface ProjectFilesSelection {
  folderId: ProjectFolderId;
  dirPath: string;
  filePath: string | null;
}

/**
 * Precondition: folders is the PM's active ProjectFolder list.
 * Postcondition: returns true only when at least one active project folder is attached so the optional conversation-header entry stays hidden otherwise.
 */
export function canBrowseProjectFiles(_folders: readonly ProjectFolder[]): boolean {
  throw new Error("Not implemented");
}

/**
 * Precondition: folderName is the display name of the selected bound folder; relPath is a normalized POSIX relative path.
 * Postcondition: returns ordered clickable breadcrumb segments starting at the folder root and ending at relPath with isCurrent=true on the last segment.
 */
export function breadcrumbSegmentsOf(_folderName: string, _relPath: string): readonly ProjectFileBreadcrumb[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: page is a ProjectDirPage returned by the daemon.
 * Postcondition: returns a cached stable array of ProjectFileRow items (same array reference for the same page object) with compact tabular size strings and directories ordered before files.
 */
export function projectFileRowsOf(_page: ProjectDirPage): readonly ProjectFileRow[] {
  throw new Error("Not implemented");
}

/**
 * Precondition: entry is a file entry (kind === "file") within folderId; buildUrl maps API paths through the active DeviceScope client.
 * Postcondition: returns a PreviewFile compatible with both FileViewerBody and the modal FilePreview dialog.
 */
export function projectFilePreviewOf(
  _pmId: PmId,
  _folderId: ProjectFolderId,
  _entry: ProjectFileEntry,
  _buildUrl: (path: string) => string,
): PreviewFile {
  throw new Error("Not implemented");
}

/**
 * Precondition: deviceKey identifies the local or remote Mesh computer; pmId is the owning PM id.
 * Postcondition: returns the canonical queryGenerationOf key used to guard project-file React Query writes against stale in-flight responses.
 */
export function projectFilesGenId(_deviceKey: DeviceKey, _pmId: PmId): string {
  throw new Error("Not implemented");
}

/**
 * Precondition: bytes is a non-negative integer byte count or null.
 * Postcondition: returns a compact English size label (B, KB, MB, GB) with no middle-dot separators, or null when bytes is null.
 */
export function formatProjectFileSize(_bytes: number | null): string | null {
  throw new Error("Not implemented");
}
