import { lstat, opendir, realpath, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { LRUCache } from "lru-cache";
import {
  PROJECT_FILES_BINARY_SNIFF_BYTES, PROJECT_FILES_CACHE_MAX_DIRS, PROJECT_FILES_LIST_PAGE_SIZE,
  PROJECT_FILES_MAX_DIR_ENTRIES, PROJECT_FILES_MAX_INFLIGHT, PROJECT_FILES_MAX_STREAM_BYTES,
  PROJECT_FILES_SEARCH_MAX_RESULTS, PROJECT_FILES_SEARCH_MAX_SCAN, PROJECT_FILES_SEARCH_TIMEOUT_MS,
  normalizeProjectRelPath, isDisallowedProjectSegment, previewKindOf, sentFileMime, type ProjectFileEntry,
} from "../shared/index.ts";
import { openRegularFileNoFollow } from "./platform/index.ts";
import { isShareable, sensitivePathsOf } from "./sent-files.ts";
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
  maxUnrangedBytes: number;
  handle: FileHandle;
  release: () => void;
}

export interface ProjectFilesService {
  listDir(input: {
    pmId: PmId;
    folderId: ProjectFolderId;
    relPath: string;
    cursor?: string | null;
    signal?: AbortSignal;
  }): Promise<ProjectDirPage>;

  searchFiles(input: {
    pmId: PmId;
    folderId: ProjectFolderId | null;
    query: string;
    signal?: AbortSignal;
  }): Promise<ProjectFileSearchResponse>;

  openFile(input: {
    pmId: PmId;
    folderId: ProjectFolderId;
    relPath: string;
    signal?: AbortSignal;
  }): Promise<OpenedProjectFile>;

  resolveActionTarget(input: {
    pmId: PmId;
    folderId: ProjectFolderId;
    relPath: string;
    signal?: AbortSignal;
  }): Promise<{ realPath: string; name: string }>;

  close(): Promise<void>;
}

const invalid = () => new ProjectFilesError("invalid", 400, "Invalid file request");
const forbidden = () => new ProjectFilesError("forbidden", 403, "Access denied");
const missing = () => new ProjectFilesError("not_found", 404, "File or folder unavailable");

type Location = { pmId: PmId; folderId: ProjectFolderId; relPath: string; signal?: AbortSignal };
type Listing = { stamp: string; names: string[]; truncated: boolean };

export function createProjectFilesService(options: ProjectFilesServiceOptions): ProjectFilesService {
  const { dataHome, userHome, ledger } = options;
  const maxDir = options.maxDirEntries ?? PROJECT_FILES_MAX_DIR_ENTRIES;
  const pageSize = options.pageSize ?? PROJECT_FILES_LIST_PAGE_SIZE;
  const cache = new LRUCache<string, Listing>({ max: options.maxCacheDirs ?? PROJECT_FILES_CACHE_MAX_DIRS });
  const handles = new Set<FileHandle>();
  const pending = new Set<Promise<unknown>>();
  let closed = false;

  function check(signal?: AbortSignal) {
    if (closed || signal?.aborted) throw missing();
  }
  function folders(pmId: PmId, signal?: AbortSignal) {
    check(signal);
    return ledger.pmProjectFolders?.(pmId) ?? [];
  }
  function bound(loc: Location) {
    const folder = folders(loc.pmId, loc.signal).find(f => f.id === loc.folderId);
    if (!folder) throw missing();
    return folder.path;
  }
  async function resolve(loc: Location, root = bound(loc), sensitive = sensitivePathsOf(userHome)) {
    check(loc.signal);
    if (normalizeProjectRelPath(loc.relPath) === null) throw invalid();
    const [realRoot, path] = await Promise.all([realpath(root), realpath(join(root, loc.relPath))]);
    const rel = relative(realRoot, path).split(sep).join("/");
    if (normalizeProjectRelPath(rel) === null || !isShareable(path, { roots: [root], dataHome, dataExceptions: [], userHome }, sensitive)) throw forbidden();
    check(loc.signal);
    return path;
  }
  async function run<T>(work: () => Promise<T>) {
    check();
    if (pending.size + handles.size >= (options.maxInflight ?? PROJECT_FILES_MAX_INFLIGHT)) {
      throw new ProjectFilesError("busy", 429, "Too many file requests");
    }
    const op = work();
    pending.add(op);
    try { return await op; }
    catch (error) {
      if (error instanceof ProjectFilesError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw missing();
      throw forbidden();
    } finally { pending.delete(op); }
  }
  async function namesOf(loc: Location, root: string, sensitive: string[]): Promise<Listing> {
    const path = await resolve(loc, root, sensitive);
    const info = await stat(path, { bigint: true });
    if (!info.isDirectory()) throw missing();
    const stamp = [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join("/");
    const cached = cache.get(path);
    if (cached?.stamp === stamp) return cached;
    const names: string[] = [];
    let truncated = false;
    let scanned = 0;
    for await (const item of await opendir(path)) {
      check(loc.signal);
      if (++scanned > PROJECT_FILES_SEARCH_MAX_SCAN) { truncated = true; break; }
      if (isDisallowedProjectSegment(item.name)) continue;
      if (names.length >= maxDir) { truncated = true; break; }
      names.push(item.name);
    }
    if (await resolve(loc, root, sensitive) !== path) throw forbidden();
    const listing = { stamp, names, truncated };
    cache.set(path, listing);
    return listing;
  }
  async function entryOf(loc: Location, name: string, root: string, sensitive: string[]): Promise<ProjectFileEntry | null> {
    const relPath = loc.relPath ? loc.relPath + "/" + name : name;
    try {
      const path = await resolve({ ...loc, relPath }, root, sensitive);
      const info = await stat(path);
      if (info.isDirectory()) return { name, relPath, kind: "dir", size: null, mtimeMs: info.mtimeMs, mime: null, previewKind: null };
      if (!info.isFile()) return null;
      const mime = sentFileMime(name);
      return { name, relPath, kind: "file", size: info.size, mtimeMs: info.mtimeMs, mime, previewKind: previewKindOf(name, mime) };
    } catch { check(loc.signal); return null; }
  }
  async function* searchEntries(loc: Location, root: string, sensitive: string[], seen: Set<string>) {
    try {
      const path = await resolve(loc, root, sensitive);
      if (seen.has(path)) return;
      seen.add(path);
      yield* await opendir(path);
    } catch (error) {
      check(loc.signal);
      const code = (error as NodeJS.ErrnoException).code;
      if (!loc.relPath || !["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(code ?? "")) throw error;
    }
  }
  async function openFile(loc: Location): Promise<OpenedProjectFile> {
    const path = await resolve(loc);
    const handle = await openRegularFileNoFollow(path, { nonBlock: true });
    try {
      const info = await handle.stat();
      const current = await lstat(await resolve(loc));
      if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino) throw forbidden();
      const bytes = Buffer.alloc(Math.min(PROJECT_FILES_BINARY_SNIFF_BYTES, info.size));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      bound(loc);
      handles.add(handle);
      const name = basename(loc.relPath);
      return {
        name, relPath: loc.relPath, mime: sentFileMime(name), size: info.size, mtimeMs: info.mtimeMs,
        etag: '"' + [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join("-") + '"',
        isBinary: bytes.subarray(0, bytesRead).includes(0), handle, release: () => handles.delete(handle),
        maxUnrangedBytes: options.maxStreamBytes ?? PROJECT_FILES_MAX_STREAM_BYTES,
      };
    } catch (error) { await handle.close(); throw error; }
  }
  return {
    listDir: loc => run(async () => {
      const root = bound(loc);
      const sensitive = sensitivePathsOf(userHome);
      const { names, truncated } = await namesOf(loc, root, sensitive);
      const entries: ProjectFileEntry[] = [];
      for (const name of names) {
        const entry = await entryOf(loc, name, root, sensitive);
        if (entry) entries.push(entry);
      }
      bound(loc);
      entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
      const offset = Number(loc.cursor ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw invalid();
      return { pmId: loc.pmId, folderId: loc.folderId, relPath: loc.relPath, truncated,
        entries: entries.slice(offset, offset + pageSize), nextCursor: offset + pageSize < entries.length ? String(offset + pageSize) : null };
    }),
    searchFiles: input => run(async () => {
      const { query, pmId, folderId, signal } = input;
      const hits: ProjectFileSearchResponse["hits"] = [];
      const roots = folders(pmId, signal).filter(f => folderId === null || folderId === f.id);
      if (!roots.length) throw missing();
      const queue: Location[] = roots.map(f => ({ pmId, folderId: f.id, relPath: "", signal }));
      const sensitive = sensitivePathsOf(userHome);
      const seen = new Set<string>();
      const deadline = Date.now() + (options.searchTimeoutMs ?? PROJECT_FILES_SEARCH_TIMEOUT_MS);
      const needle = query.toLowerCase();
      let remaining = options.searchMaxScan ?? PROJECT_FILES_SEARCH_MAX_SCAN;
      let truncated = false;
      outer: for (const loc of queue) {
        check(signal);
        if (Date.now() > deadline) { truncated = true; break; }
        const root = bound(loc);
        for await (const item of searchEntries(loc, root, sensitive, seen)) {
          check(signal);
          if (--remaining < 0 || Date.now() > deadline) { truncated = true; break outer; }
          if (isDisallowedProjectSegment(item.name) || !(item.isDirectory() || item.name.toLowerCase().includes(needle))) continue;
          const entry = await entryOf(loc, item.name, root, sensitive);
          if (entry?.kind === "dir") queue.push({ ...loc, relPath: entry.relPath });
          else if (entry && entry.mime !== null && entry.size !== null && entry.previewKind !== null) {
            hits.push({ ...entry, size: entry.size, mime: entry.mime, previewKind: entry.previewKind, folderId: loc.folderId });
            if (hits.length >= (options.searchMaxResults ?? PROJECT_FILES_SEARCH_MAX_RESULTS)) { truncated = true; break outer; }
          }
        }
      }
      for (const loc of roots) bound({ ...input, folderId: loc.id, relPath: "" });
      return { query, pmId, folderId, hits, truncated };
    }),
    openFile: loc => run(() => openFile(loc)),
    resolveActionTarget: loc => run(async () => {
      const realPath = await resolve(loc);
      if (!(await stat(realPath)).isFile()) throw missing();
      bound(loc);
      return { realPath, name: basename(loc.relPath) };
    }),
    async close() {
      closed = true;
      await Promise.allSettled(pending);
      await Promise.all(Array.from(handles, h => h.close()));
      handles.clear();
      cache.clear();
    },
  };
}
