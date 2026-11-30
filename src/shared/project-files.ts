import type { ProjectFolder } from "./domain.ts";
import type { FileAction, PreviewKind } from "./preview.ts";

// Invariant: all project file wire paths use normalized POSIX '/' relative segments with no leading slash, '..' segment, NUL byte, or drive/ADS colon syntax.

export type ProjectFolderId = ProjectFolder["id"];

export type ProjectFileEntryKind = "dir" | "file";

export interface ProjectFileEntry {
  name: string;
  relPath: string;
  kind: ProjectFileEntryKind;
  size: number | null;
  mtimeMs: number | null;
  mime: string | null;
  previewKind: PreviewKind | null;
}

export interface ProjectDirPage {
  folderId: ProjectFolderId | null;
  folderName: string | null;
  path: string;
  entries: ProjectFileEntry[];
  total: number;
  truncated: boolean;
  nextCursor: string | null;
}

export interface ProjectFileSearchHit {
  folderId: ProjectFolderId;
  folderName: string;
  name: string;
  relPath: string;
  kind: ProjectFileEntryKind;
  size: number | null;
  mime: string | null;
  previewKind: PreviewKind | null;
}

export interface ProjectFileSearchResponse {
  query: string;
  entries: ProjectFileSearchHit[];
  truncated: boolean;
}

export interface ProjectFileActionRequest {
  folderId: ProjectFolderId;
  path: string;
  action: FileAction;
}

export type ProjectFileErrorReason =
  | "invalid_path"
  | "not_allowed"
  | "not_found"
  | "not_file"
  | "not_directory"
  | "too_large"
  | "unreadable"
  | "busy";

/**
 * Precondition: _rawPath is a relative path string supplied by a client or route query (empty string means folder root).
 * Postcondition: returns a clean POSIX relative path with no leading/trailing slashes or '.' segments, or null if _rawPath contains NUL bytes, '..' traversal, leading '/' or '\\', or unsafe Windows colon syntax.
 */
export function normalizeProjectRelPath(_rawPath: string): string | null {
  throw new Error("Not implemented");
}

/**
 * Precondition: _relPath is a normalized POSIX relative path returned by normalizeProjectRelPath.
 * Postcondition: returns the parent relative path, or null when _relPath is already the folder root ("").
 */
export function parentProjectRelPath(_relPath: string): string | null {
  throw new Error("Not implemented");
}

/**
 * Precondition: _segment is a single directory or filename segment without path separators.
 * Postcondition: returns true when the segment must never be listed or traversed (such as '.git' or Windows reserved device basenames).
 */
export function isBlockedProjectSegment(_segment: string): boolean {
  throw new Error("Not implemented");
}
