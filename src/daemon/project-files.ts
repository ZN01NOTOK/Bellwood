// Invariant: read-only project file operations stay strictly inside active bound project folders, excluding dataHome, .git, sensitive paths, and escaping symlinks.
import type { FileHandle } from "node:fs/promises";
import type {
  Ledger,
  PmId,
  ProjectDirPage,
  ProjectFileErrorCode,
  ProjectFileSearchResponse,
  ProjectFolderId,
} from "../shared/index.ts";

export class ProjectFilesError extends Error {
  readonly code: ProjectFileErrorCode;
  readonly statusCode: number;

  constructor(code: ProjectFileErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = "ProjectFilesError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ProjectFilesServiceOptions {
  ledger: Ledger;
  dataHome: string;
  userHome: string;
  maxDirEntries?: number;
  pageSize?: number;
  maxInflight?: number;
  maxCacheDirs?: number;
  maxStreamBytes?: number;
  searchMaxScan?: number;
  searchMaxResults?: number;
  searchTimeoutMs?: number;
}

export interface OpenedProjectFile {
  name: string;
  relPath: string;
  mime: string;
  size: number;
  mtimeMs: number;
  etag: string;
  isBinary: boolean;
  handle: FileHandle;
  release: () => void;
}

export interface ProjectFilesService {
  /**
   * Precondition: pmId and folderId name an active bound folder for that PM, and relPath is a POSIX path ("" for root).
   * Postcondition: returns a stat-validated, folders-first directory page omitting .git, dataHome, and escaping symlinks; throws ProjectFilesError on disallowed or missing targets.
   */
  listDir(input: {
    pmId: PmId;
    folderId: ProjectFolderId;
    relPath: string;
    cursor?: string | null;
    signal?: AbortSignal;
  }): Promise<ProjectDirPage>;

  /**
   * Precondition: pmId names a PM with bound project folders and query is the filename filter string.
   * Postcondition: returns up to PROJECT_FILES_SEARCH_MAX_RESULTS safe regular-file hits bounded by scan and time caps.
   */
  searchFiles(input: {
    pmId: PmId;
    folderId: ProjectFolderId | null;
    query: string;
    signal?: AbortSignal;
  }): Promise<ProjectFileSearchResponse>;

  /**
   * Precondition: pmId, folderId, and relPath identify a regular file inside an active bound project folder.
   * Postcondition: opens the file via openRegularFileNoFollow with post-open TOCTOU verification and binary sniffing; caller must close handle and invoke release().
   */
  openFile(input: {
    pmId: PmId;
    folderId: ProjectFolderId;
    relPath: string;
    signal?: AbortSignal;
  }): Promise<OpenedProjectFile>;

  /**
   * Precondition: pmId, folderId, and relPath identify a safe existing entry inside an active bound project folder.
   * Postcondition: returns the verified real host path for local desktop reveal/open actions without exposing it over HTTP responses.
   */
  resolveActionTarget(input: {
    pmId: PmId;
    folderId: ProjectFolderId;
    relPath: string;
    signal?: AbortSignal;
  }): Promise<{ realPath: string; name: string }>;

  /**
   * Postcondition: aborts in-flight reads, closes every tracked FileHandle, and clears cached directory listings before daemon shutdown closes SQLite.
   */
  close(): Promise<void>;
}

/**
 * Precondition: options provides a live Ledger, dataHome, and userHome boundary.
 * Postcondition: constructs a bounded, abort-aware ProjectFilesService enforcing read-only bound-folder isolation.
 */
export function createProjectFilesService(_options: ProjectFilesServiceOptions): ProjectFilesService {
  throw new Error("Not implemented");
}
