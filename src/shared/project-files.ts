// Invariant: project file APIs expose only folderId plus normalized POSIX relative paths, never raw host paths.
import type { PmId, ProjectFolderId } from "./domain.ts";
import type { PreviewKind } from "./preview.ts";

export type ProjectFileKind = "dir" | "file";

export type ProjectFileErrorCode = "invalid" | "not_found" | "forbidden" | "too_large" | "busy" | "unreadable";

export interface ProjectFileEntry {
  name: string;
  relPath: string;
  kind: ProjectFileKind;
  size: number | null;
  mtimeMs: number;
  mime: string | null;
  previewKind: PreviewKind | null;
}

export interface ProjectDirPage {
  pmId: PmId;
  folderId: ProjectFolderId;
  relPath: string;
  entries: ProjectFileEntry[];
  truncated: boolean;
  nextCursor: string | null;
}

export interface ProjectFileSearchHit {
  folderId: ProjectFolderId;
  relPath: string;
  name: string;
  size: number;
  mtimeMs: number;
  mime: string;
  previewKind: PreviewKind;
}

export interface ProjectFileSearchResponse {
  pmId: PmId;
  folderId: ProjectFolderId | null;
  query: string;
  hits: ProjectFileSearchHit[];
  truncated: boolean;
}

export interface ProjectFileActionRequest {
  folderId: ProjectFolderId;
  relPath: string;
}

/**
 * Precondition: rawPath is an untrusted client-supplied relative path for a bound project folder.
 * Postcondition: returns "" for folder root or a canonical POSIX relative path without leading/trailing slashes,
 * dot segments, NUL bytes, backslashes, or Windows ADS/device segments; returns null if invalid or disallowed.
 */
export function normalizeProjectRelPath(_rawPath: string): string | null {
  throw new Error("Not implemented");
}

/**
 * Precondition: segment is a single path segment (no slash separators).
 * Postcondition: returns true when segment is ".", "..", ".git", contains NUL or ":", or matches a Windows reserved device name.
 */
export function isDisallowedProjectSegment(_segment: string): boolean {
  throw new Error("Not implemented");
}
