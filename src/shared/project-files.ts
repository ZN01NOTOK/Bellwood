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

export function normalizeProjectRelPath(rawPath: string): string | null {
  return rawPath === "" || !rawPath.split("/").some(isDisallowedProjectSegment) ? rawPath : null;
}

export function isDisallowedProjectSegment(segment: string): boolean {
  return !segment || /[\\/:\x00-\x1f]|[. ]$/u.test(segment) || /^\.git$/iu.test(segment) ||
    /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(segment);
}
