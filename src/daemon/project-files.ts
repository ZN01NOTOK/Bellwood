import type { FileHandle } from "node:fs/promises";
import type {
  PmId,
  ProjectDirPage,
  ProjectFileErrorReason,
  ProjectFileSearchResponse,
  ProjectFolder,
  ProjectFolderId,
  PreviewKind,
} from "../shared/index.ts";

// Invariant: every filesystem read stays strictly inside a PM's active bound project_folders, never enters dataHome, .git, or sensitive OS/home directories, and releases open handle slots on close or abort.

export class ProjectFilesError extends Error {
  readonly reason: ProjectFileErrorReason;
  readonly statusCode: number;

  constructor(reason: ProjectFileErrorReason, statusCode: number, message: string) {
    super(message);
    this.name = "ProjectFilesError";
    this.reason = reason;
    this.statusCode = statusCode;
  }
}

export interface ProjectFilesOptions {
  /** Reads active bound project folders for a PM (removed_at IS NULL), or null if the PM does not exist. */
  foldersForPm: (pmId: PmId) => readonly ProjectFolder[] | null;
  /** Bellwood data directory root that must never be listed or read through project file browsing. */
  dataHome: string;
  /** User home directory used to expand sensitive credential and vendor paths. */
  userHome: string;
  /** Platform override for cross-platform path boundary tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Maximum concurrent open file handles across requests; defaults to PROJECT_FILES_MAX_INFLIGHT. */
  maxInflight?: number;
}

export interface OpenedProjectFile {
  folderId: ProjectFolderId;
  relPath: string;
  name: string;
  size: number;
  mtimeMs: number;
  etag: string;
  mime: string;
  previewKind: PreviewKind;
  isBinary: boolean;
  handle: FileHandle;
  /** Releases the underlying FileHandle and its bounded I/O slot; safe to call more than once. */
  close: () => Promise<void>;
}

export interface ResolvedProjectActionTarget {
  folderId: ProjectFolderId;
  relPath: string;
  realPath: string;
  name: string;
}

export interface ProjectFilesService {
  /**
   * Precondition: pmId is a positive integer; optional relPath is a relative path within the selected bound folder.
   * Postcondition: returns one sorted page (directories first, then files) capped at PROJECT_FILES_MAX_DIR_ENTRIES, omitting .git, dataHome, sensitive paths, and escaping symlinks.
   * Throws ProjectFilesError on missing PM, detached folder, invalid path, escaping symlink, non-directory target, or unreadable permissions.
   */
  listDir(
    pmId: PmId,
    options?: {
      folderId?: ProjectFolderId;
      relPath?: string;
      cursor?: string;
      limit?: number;
      signal?: AbortSignal;
    },
  ): Promise<ProjectDirPage>;

  /**
   * Precondition: pmId is a positive integer; query is a search string truncated to MAX_FILE_QUERY_CHARS.
   * Postcondition: scans at most PROJECT_FILES_SEARCH_MAX_SCAN entries within PROJECT_FILES_SEARCH_TIMEOUT_MS and returns up to PROJECT_FILES_SEARCH_MAX_RESULTS scored matches strictly inside bound folders.
   */
  searchFiles(
    pmId: PmId,
    options: {
      folderId?: ProjectFolderId;
      query: string;
      signal?: AbortSignal;
    },
  ): Promise<ProjectFileSearchResponse>;

  /**
   * Precondition: pmId and folderId are positive integers; relPath names a regular file inside that active bound folder.
   * Postcondition: opens the file with openRegularFileNoFollow and TOCTOU realpath/stat verification, sniffs up to PROJECT_FILES_BINARY_SNIFF_BYTES for binary content, and holds one I/O slot until close() runs.
   * Throws ProjectFilesError(not_allowed/invalid_path/not_found/not_file/busy/unreadable) without leaking host absolute paths.
   */
  openFile(
    pmId: PmId,
    options: {
      folderId: ProjectFolderId;
      relPath: string;
      signal?: AbortSignal;
    },
  ): Promise<OpenedProjectFile>;

  /**
   * Precondition: pmId and folderId are positive integers; relPath names a file inside that active bound folder.
   * Postcondition: verifies the target stays inside the bound folder and outside dataHome and sensitive paths, returning its resolved realPath for local desktop actions.
   */
  resolveActionTarget(
    pmId: PmId,
    options: {
      folderId: ProjectFolderId;
      relPath: string;
      signal?: AbortSignal;
    },
  ): Promise<ResolvedProjectActionTarget>;

  /**
   * Postcondition: aborts in-flight work, closes every tracked file handle, clears the stat-validated directory cache, and resolves once all handles are closed.
   */
  close(): Promise<void>;
}

/**
 * Precondition: options provides a live foldersForPm callback plus non-empty dataHome and userHome paths.
 * Postcondition: returns a bounded, symlink-safe ProjectFilesService with stat-keyed directory caching and I/O slot tracking.
 */
export function createProjectFilesService(_options: ProjectFilesOptions): ProjectFilesService {
  throw new Error("Not implemented");
}
