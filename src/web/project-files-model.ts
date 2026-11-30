import { LRUCache } from "lru-cache";
import { API_PATHS, PROJECT_FILES_CACHE_MAX_DIRS, type PmId, type ProjectDirPage, type ProjectFileEntry, type ProjectFolderId } from "../shared/index.ts";
import type { PreviewFile } from "./components/FilePreview.tsx";
import type { DeviceKey } from "./devices.ts";
import { formatBytes } from "./upload.ts";

interface BreadcrumbSegment {
  label: string;
  relPath: string;
  isCurrent: boolean;
}

export interface ProjectFileRow {
  key: string;
  entry: ProjectFileEntry;
  sizeLabel: string | null;
}

const breadcrumbs = new LRUCache<string, readonly BreadcrumbSegment[]>({ max: PROJECT_FILES_CACHE_MAX_DIRS });
const rows = new WeakMap<ProjectDirPage, readonly ProjectFileRow[]>();
const previews = new WeakMap<ProjectFileEntry, { pmId: PmId; folderId: ProjectFolderId; urlOf: (p: string) => string; file: PreviewFile }>();

export function breadcrumbSegmentsOf(folderName: string, relPath: string): readonly BreadcrumbSegment[] {
  const key = folderName + "\0" + relPath;
  const cached = breadcrumbs.get(key);
  if (cached) return cached;
  const parts = relPath ? relPath.split("/") : [];
  const result = [folderName, ...parts].map((label, i) => ({ label, relPath: parts.slice(0, i).join("/"), isCurrent: i === parts.length }));
  breadcrumbs.set(key, result);
  return result;
}

export function projectFileRowsOf(page: ProjectDirPage): readonly ProjectFileRow[] {
  const cached = rows.get(page);
  if (cached) return cached;
  const result = page.entries.map(entry => ({ key: entry.relPath, entry, sizeLabel: entry.size === null ? null : formatBytes(entry.size) }));
  rows.set(page, result);
  return result;
}

export function projectFilePreviewOf(pmId: PmId, folderId: ProjectFolderId, entry: ProjectFileEntry, urlOf: (path: string) => string): PreviewFile {
  const cached = previews.get(entry);
  if (cached && cached.pmId === pmId && cached.folderId === folderId && cached.urlOf === urlOf) return cached.file;
  const file: PreviewFile = { name: entry.name, size: entry.size, mime: entry.mime ?? "application/octet-stream",
    url: urlOf(API_PATHS.pmFilesContent(pmId, folderId, entry.relPath)), target: { kind: "project", pmId, folderId, relPath: entry.relPath } };
  previews.set(entry, { pmId, folderId, urlOf, file });
  return file;
}

export const projectFilesGenId = (deviceKey: DeviceKey, pmId: PmId) => `project-files/${deviceKey}/${pmId}`;
