import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { LRUCache } from "lru-cache";
import {
  LedgerRequestError,
  MAX_PERSONA_BYTES,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_MAX_FILES,
  MEMORY_PM_TREE_MAX_BYTES,
  MEMORY_ROLE_TREE_MAX_BYTES,
  MEMORY_TREE_MAX_DEPTH,
  MEMORY_TREE_MAX_ITEMS,
  PM_MEMORY_HASH_CACHE_MAX,
  PM_MEMORY_INDEX_FILE,
  PM_MEMORY_MAX_DIR_SCAN,
  PM_MEMORY_SNAPSHOT_MAX_ENTRIES,
  auditMemory,
  checkMemoryFilePath,
  checkMemoryPathSegment,
  isSecretFileName,
  localDayFromMs,
  memoryOwnerKey,
  utf8Bytes,
  type LocalDay,
  type MemoryFileDetail,
  type MemoryFinding,
  type MemoryOwner,
  type MemoryOwnerKey,
  type MemoryTreeItem,
} from "../../shared/index.ts";
import { LOG_PREFIX } from "../../shared/names.ts";
import { pmMemoryDirPath, roleMemoryDirPath } from "../../shared/paths.ts";
import {
  normalizePathForComparison,
  openRegularFileNoFollowSync,
  renameSyncWithWindowsRetry,
} from "../platform/index.ts";

function contentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export interface MemoryStoreRoots {
  readonly pmMemoryDir: string;
  readonly roleMemoryDir?: string;
}

export type MemoryIndexRead = { readonly text: string } | { readonly oversize: true };

export interface ReconcileMemoryIndexInput {
  readonly dbText: string;
  readonly fallbackHash?: string | null;
  readonly readOnly?: boolean;
  readonly nowMs: number;
  readonly today?: LocalDay;
  readonly includeTree?: boolean;
  readonly onDiskEdit: (diskText: string) => "committed" | "staged" | false;
}

export interface ReconcileMemoryIndexResult {
  readonly action: "recorded" | "rewritten" | null;
  readonly text: string;
  readonly findings: readonly MemoryFinding[];
  readonly quarantined?: string;
}

export interface WriteMemoryFileOptions {
  readonly createOnly?: boolean;
}

export interface MemoryStore {
  ownerDirPath(owner: MemoryOwner): string;
  ensureDir(owner: MemoryOwner): string;
  readIndex(owner: MemoryOwner): MemoryIndexRead | null;
  writeIndex(owner: MemoryOwner, content: string): boolean;
  quarantineIndex(owner: MemoryOwner, at: number): string | null;
  reconcileIndex(owner: MemoryOwner, input: ReconcileMemoryIndexInput): ReconcileMemoryIndexResult;
  forgetOwner(owner: MemoryOwner): void;
  removeOwnerDir(owner: MemoryOwner): void;
  tree(owner: MemoryOwner): MemoryTreeItem[];
  countFiles(owner: MemoryOwner): number | null;
  readFile(owner: MemoryOwner, relPath: string): MemoryFileDetail;
  writeFile(
    owner: MemoryOwner,
    relPath: string,
    content: string,
    options?: WriteMemoryFileOptions,
  ): { file: MemoryFileDetail; totalBytes: number };
  deleteFile(owner: MemoryOwner, relPath: string): void;
  materializeSnapshot(owner: MemoryOwner, target: string): void;
}

function isMissingError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

function ownerRootDir(roots: MemoryStoreRoots, owner: MemoryOwner): string {
  if (owner.kind === "pm") return roots.pmMemoryDir;
  return roots.roleMemoryDir ?? join(dirname(roots.pmMemoryDir), "role-memory");
}

function ownerIdOf(owner: MemoryOwner): number {
  const id = owner.kind === "pm" ? owner.pmId : owner.roleId;
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new LedgerRequestError("invalid", `Invalid ${owner.kind} memory owner id`);
  }
  return id;
}

export function memoryOwnerDirPath(roots: MemoryStoreRoots, owner: MemoryOwner): string {
  const root = ownerRootDir(roots, owner);
  const id = ownerIdOf(owner);
  return owner.kind === "pm" ? pmMemoryDirPath(root, id) : roleMemoryDirPath(root, id);
}

function ownerTreeMaxBytes(owner: MemoryOwner): number {
  return owner.kind === "pm" ? MEMORY_PM_TREE_MAX_BYTES : MEMORY_ROLE_TREE_MAX_BYTES;
}

function resolveSafeOwnerDir(roots: MemoryStoreRoots, owner: MemoryOwner, opts: { create: boolean }): string | null {
  const rootDir = ownerRootDir(roots, owner);
  const id = ownerIdOf(owner);
  try {
    const rootStat = lstatSync(rootDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new LedgerRequestError("invalid", "Memory root directory is invalid");
    }
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (!isMissingError(err)) throw err;
    if (!opts.create) return null;
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  }

  const realRoot = realpathSync.native(rootDir);
  const targetDir = owner.kind === "pm" ? pmMemoryDirPath(realRoot, id) : roleMemoryDirPath(realRoot, id);
  try {
    const dirStat = lstatSync(targetDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new LedgerRequestError("invalid", "Memory directory cannot be a symlink");
    }
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (!isMissingError(err)) throw err;
    if (!opts.create) return null;
    mkdirSync(targetDir, { mode: 0o700 });
  }

  const realDir = realpathSync.native(targetDir);
  if (normalizePathForComparison(realDir) !== normalizePathForComparison(targetDir)) {
    throw new LedgerRequestError("invalid", "Memory directory escaped root");
  }
  return realDir;
}

function assertValidFilePath(relPath: string): string[] {
  const err = checkMemoryFilePath(relPath);
  if (err !== null) throw new LedgerRequestError("invalid", err);
  return relPath.split("/");
}

function resolveSafeParentDir(realOwnerDir: string, parentSegments: readonly string[], opts: { create: boolean }): string | null {
  let current = realOwnerDir;
  for (let i = 0; i < parentSegments.length; i++) {
    const seg = parentSegments[i]!;
    const next = join(current, seg);
    try {
      const st = lstatSync(next);
      if (st.isSymbolicLink()) {
        throw new LedgerRequestError("invalid", "Memory subdirectory cannot be a symlink");
      }
      if (!st.isDirectory()) {
        if (!opts.create) return null;
        throw new LedgerRequestError("conflict", `A file already exists at ${parentSegments.slice(0, i + 1).join("/")}`);
      }
    } catch (err) {
      if (err instanceof LedgerRequestError) throw err;
      if (!isMissingError(err)) throw err;
      if (!opts.create) return null;
      mkdirSync(next, { mode: 0o700 });
    }
    const realNext = realpathSync.native(next);
    if (normalizePathForComparison(realNext) !== normalizePathForComparison(next)) {
      throw new LedgerRequestError("invalid", "Memory subdirectory escaped owner directory");
    }
    current = realNext;
  }
  return current;
}

function readRegularFileNoFollow(target: string, maxBytes: number): { text: string; mtimeMs: number } | { oversize: true } {
  const fd = openRegularFileNoFollowSync(target);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new LedgerRequestError("invalid", "Memory path is not a regular file");
    if (st.size > maxBytes) return { oversize: true };
    const text = readFileSync(fd, "utf8");
    if (utf8Bytes(text) > maxBytes) return { oversize: true };
    return { text, mtimeMs: st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

function assertWritableTarget(target: string, relPath: string, createOnly: boolean): void {
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) {
      throw new LedgerRequestError("invalid", "Memory file cannot be a symlink");
    }
    if (st.isDirectory()) {
      throw new LedgerRequestError("conflict", `A folder already exists at ${relPath}`);
    }
    if (!st.isFile()) {
      throw new LedgerRequestError("invalid", "Memory path is not a regular file");
    }
    if (createOnly) {
      throw new LedgerRequestError("conflict", `File already exists: ${relPath}`);
    }
    if (normalizePathForComparison(realpathSync.native(target)) !== normalizePathForComparison(target)) {
      throw new LedgerRequestError("invalid", "Memory file escaped memory directory");
    }
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (!isMissingError(err)) throw err;
  }
}

function atomicWriteRegularFile(
  realDir: string,
  fileName: string,
  content: string,
  options: { createOnly?: boolean; relPath?: string } = {},
): void {
  const relPath = options.relPath ?? fileName;
  const createOnly = options.createOnly === true;
  const target = join(realDir, fileName);
  assertWritableTarget(target, relPath, createOnly);

  if (createOnly) {
    // Exclusive create prevents overwriting a concurrently created file or case-folding sibling.
    try {
      writeFileSync(target, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        assertWritableTarget(target, relPath, true);
        throw new LedgerRequestError("conflict", `File already exists: ${relPath}`);
      }
      throw err;
    }
  }

  const tmp = join(realDir, `.pm-mem-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    // Re-check before rename in case the target became a symlink or folder in the meantime.
    assertWritableTarget(target, relPath, false);
    renameSyncWithWindowsRetry(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function openDirOrNull(dirPath: string) {
  try {
    return opendirSync(dirPath);
  } catch {
    return null;
  }
}

function readNextEntryOrNull(dir: ReturnType<typeof opendirSync>) {
  try {
    return dir.readSync();
  } catch {
    return null;
  }
}

function isSkippableEntryName(name: string, depth: number): boolean {
  if (name.includes("/") || checkMemoryPathSegment(name) !== null) return true;
  if (depth === 1 && name.toLowerCase() === PM_MEMORY_INDEX_FILE.toLowerCase()) return true;
  return false;
}

function scanTreeInRealDir(realDir: string): MemoryTreeItem[] {
  const items: MemoryTreeItem[] = [];
  let remaining = MEMORY_TREE_MAX_ITEMS;

  const walk = (dirPath: string, relPrefix: string, depth: number): boolean => {
    if (remaining <= 0) return false;
    const dir = openDirOrNull(dirPath);
    if (dir === null) return false;
    let foundFile = false;
    try {
      for (let scanned = 0; scanned < PM_MEMORY_MAX_DIR_SCAN && remaining > 0; scanned++) {
        const entry = readNextEntryOrNull(dir);
        if (entry === null) break;
        if (isSkippableEntryName(entry.name, depth)) continue;
        const full = join(dirPath, entry.name);
        let st;
        try {
          st = lstatSync(full);
          if (st.isSymbolicLink()) continue;
          if (normalizePathForComparison(realpathSync.native(full)) !== normalizePathForComparison(full)) continue;
        } catch {
          continue;
        }
        const rel = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
        if (st.isDirectory()) {
          if (depth < MEMORY_TREE_MAX_DEPTH) {
            const startIdx = items.length;
            items.push({ path: rel, bytes: 0, isDir: true, updatedAt: Math.trunc(st.mtimeMs) });
            remaining--;
            if (walk(full, rel, depth + 1)) {
              foundFile = true;
            } else {
              const removed = items.length - startIdx;
              items.length = startIdx;
              remaining += removed;
            }
          }
        } else if (st.isFile()) {
          items.push({ path: rel, bytes: st.size, isDir: false, updatedAt: Math.trunc(st.mtimeMs) });
          remaining--;
          foundFile = true;
        }
      }
    } finally {
      dir.closeSync();
    }
    return foundFile;
  };

  walk(realDir, "", 1);
  items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return items;
}

function fileIdentityKey(st: { dev: bigint; ino: bigint }): string | null {
  return st.ino !== 0n ? `${st.dev}:${st.ino}` : null;
}

function readFileForSnapshot(path: string, maxBytes: number): { bytes: Buffer; fileId: string | null } | null {
  try {
    const fd = openRegularFileNoFollowSync(path);
    try {
      const st = fstatSync(fd, { bigint: true });
      // Reject hard links (nlink > 1) so files outside the memory boundary cannot leak into a snapshot.
      if (!st.isFile() || st.nlink > 1n || st.size > BigInt(maxBytes)) return null;
      const buf = readFileSync(fd);
      return buf.length <= maxBytes ? { bytes: buf, fileId: fileIdentityKey(st) } : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function isSameFileIdentity(path: string, expectedId: string | null): boolean {
  if (expectedId === null) return false;
  try {
    const st = lstatSync(path, { bigint: true });
    return !st.isSymbolicLink() && fileIdentityKey(st) === expectedId;
  } catch {
    return false;
  }
}

function prepareSnapshotTarget(target: string): void {
  try {
    const st = lstatSync(target);
    if (!st.isSymbolicLink() && st.isDirectory()) {
      // Empty children in place so a locked (0o100) parent directory never needs write access to recreate target.
      for (const name of readdirSync(target)) {
        rmSync(join(target, name), { recursive: true, force: true });
      }
      return;
    }
  } catch (err) {
    if (!isMissingError(err)) throw err;
  }
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true, mode: 0o700 });
}

function writeExclusiveOrSkip(dest: string, bytes: Buffer): boolean {
  try {
    writeFileSync(dest, bytes, { mode: 0o600, flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return false;
    throw err;
  }
}

function isSafeSubdir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isDirectory() && normalizePathForComparison(realpathSync.native(path)) === normalizePathForComparison(path);
  } catch {
    return false;
  }
}

export function ensureMemoryDir(roots: MemoryStoreRoots, owner: MemoryOwner): string {
  return resolveSafeOwnerDir(roots, owner, { create: true })!;
}

export function readMemoryIndex(roots: MemoryStoreRoots, owner: MemoryOwner): MemoryIndexRead | null {
  let realDir: string | null;
  try {
    realDir = resolveSafeOwnerDir(roots, owner, { create: false });
  } catch {
    return null;
  }
  if (realDir === null) return null;
  const target = join(realDir, PM_MEMORY_INDEX_FILE);
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (normalizePathForComparison(realpathSync.native(target)) !== normalizePathForComparison(target)) return null;
    const read = readRegularFileNoFollow(target, MAX_PERSONA_BYTES);
    return "oversize" in read ? read : { text: read.text };
  } catch {
    return null;
  }
}

export function quarantineMemoryIndex(roots: MemoryStoreRoots, owner: MemoryOwner, at: number): string | null {
  try {
    const realDir = resolveSafeOwnerDir(roots, owner, { create: false });
    if (realDir === null) return null;
    const source = join(realDir, PM_MEMORY_INDEX_FILE);
    const st = lstatSync(source);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const name = attempt === 0 ? `MEMORY-overflow-${at}.md` : `MEMORY-overflow-${at}-${randomBytes(3).toString("hex")}.md`;
      const target = join(realDir, name);
      try {
        lstatSync(target);
        continue;
      } catch (err) {
        if (!isMissingError(err)) throw err;
      }
      renameSyncWithWindowsRetry(source, target);
      return name;
    }
    return null;
  } catch {
    return null;
  }
}

export function writeMemoryIndex(roots: MemoryStoreRoots, owner: MemoryOwner, content: string): boolean {
  try {
    const realDir = resolveSafeOwnerDir(roots, owner, { create: true })!;
    atomicWriteRegularFile(realDir, PM_MEMORY_INDEX_FILE, content);
    return true;
  } catch {
    return false;
  }
}

export function memoryTree(roots: MemoryStoreRoots, owner: MemoryOwner): MemoryTreeItem[] {
  const realDir = resolveSafeOwnerDir(roots, owner, { create: false });
  if (realDir === null) return [];
  return scanTreeInRealDir(realDir);
}

export function countMemoryFiles(roots: MemoryStoreRoots, owner: MemoryOwner): number | null {
  try {
    const realDir = resolveSafeOwnerDir(roots, owner, { create: false });
    if (realDir === null) return 0;
    return scanTreeInRealDir(realDir).filter((item) => !item.isDir).length;
  } catch {
    return null;
  }
}

export function readMemoryFile(roots: MemoryStoreRoots, owner: MemoryOwner, relPath: string): MemoryFileDetail {
  const segments = assertValidFilePath(relPath);
  const realDir = resolveSafeOwnerDir(roots, owner, { create: false });
  if (realDir === null) throw new LedgerRequestError("not_found", `Memory file not found: ${relPath}`);
  const parentDir = resolveSafeParentDir(realDir, segments.slice(0, -1), { create: false });
  if (parentDir === null) throw new LedgerRequestError("not_found", `Memory file not found: ${relPath}`);
  const target = join(parentDir, segments.at(-1)!);
  let mtimeMs = 0;
  let content = "";
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) {
      throw new LedgerRequestError("invalid", "Memory file cannot be a symlink");
    }
    if (st.isDirectory()) {
      throw new LedgerRequestError("invalid", `Memory path is a folder, not a file: ${relPath}`);
    }
    if (!st.isFile()) {
      throw new LedgerRequestError("invalid", "Memory path is not a regular file");
    }
    if (normalizePathForComparison(realpathSync.native(target)) !== normalizePathForComparison(target)) {
      throw new LedgerRequestError("invalid", "Memory file escaped memory directory");
    }
    const read = readRegularFileNoFollow(target, ownerTreeMaxBytes(owner));
    if ("oversize" in read) {
      throw new LedgerRequestError("invalid", "Memory file exceeds maximum readable size");
    }
    content = read.text;
    mtimeMs = Math.trunc(read.mtimeMs);
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (isMissingError(err)) throw new LedgerRequestError("not_found", `Memory file not found: ${relPath}`);
    if ((err as NodeJS.ErrnoException)?.code === "ELOOP") {
      throw new LedgerRequestError("invalid", "Memory file cannot be a symlink");
    }
    throw err;
  }
  return { path: relPath, content, bytes: utf8Bytes(content), updatedAt: mtimeMs };
}

export function writeMemoryFile(
  roots: MemoryStoreRoots,
  owner: MemoryOwner,
  relPath: string,
  content: string,
  options?: WriteMemoryFileOptions,
): { file: MemoryFileDetail; totalBytes: number } {
  const segments = assertValidFilePath(relPath);
  const bytes = utf8Bytes(content);
  if (bytes > MEMORY_FILE_MAX_BYTES) {
    throw new LedgerRequestError("invalid", "Memory file must be 64 KB or smaller");
  }

  const realDir = resolveSafeOwnerDir(roots, owner, { create: true })!;
  const allItems = scanTreeInRealDir(realDir);
  const files = allItems.filter((item) => !item.isDir);
  if (allItems.some((item) => item.isDir && item.path === relPath)) {
    throw new LedgerRequestError("conflict", `A folder already exists at ${relPath}`);
  }
  for (let i = 0; i < segments.length - 1; i++) {
    const prefix = segments.slice(0, i + 1).join("/");
    if (files.some((f) => f.path === prefix)) {
      throw new LedgerRequestError("conflict", `A file already exists at ${prefix}`);
    }
  }
  const existing = files.find((f) => f.path === relPath);
  if (options?.createOnly && existing !== undefined) {
    throw new LedgerRequestError("conflict", `File already exists: ${relPath}`);
  }
  if (!existing && files.length >= MEMORY_MAX_FILES) {
    throw new LedgerRequestError("conflict", `At most ${MEMORY_MAX_FILES} memory files per owner`);
  }
  const currentTotal = files.reduce((sum, f) => sum + f.bytes, 0);
  const maxTotal = ownerTreeMaxBytes(owner);
  const nextTotalBytes = currentTotal - (existing?.bytes ?? 0) + bytes;
  if (nextTotalBytes > maxTotal) {
    const capLabel = owner.kind === "pm" ? "1 MB" : "256 KB";
    throw new LedgerRequestError("invalid", `Total memory files exceed the ${capLabel} limit`);
  }

  const parentDir = resolveSafeParentDir(realDir, segments.slice(0, -1), { create: true })!;
  const fileName = segments.at(-1)!;
  atomicWriteRegularFile(parentDir, fileName, content, { createOnly: options?.createOnly === true, relPath });
  const st = statSync(join(parentDir, fileName));
  return {
    file: { path: relPath, content, bytes, updatedAt: Math.trunc(st.mtimeMs) },
    totalBytes: nextTotalBytes,
  };
}

export function deleteMemoryFile(roots: MemoryStoreRoots, owner: MemoryOwner, relPath: string): void {
  const segments = assertValidFilePath(relPath);
  const realDir = resolveSafeOwnerDir(roots, owner, { create: false });
  if (realDir === null) throw new LedgerRequestError("not_found", `Memory file not found: ${relPath}`);
  const parentDir = resolveSafeParentDir(realDir, segments.slice(0, -1), { create: false });
  if (parentDir === null) throw new LedgerRequestError("not_found", `Memory file not found: ${relPath}`);
  const target = join(parentDir, segments.at(-1)!);
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) {
      throw new LedgerRequestError("invalid", "Memory file cannot be a symlink");
    }
    if (st.isDirectory()) {
      throw new LedgerRequestError("invalid", `Memory path is a folder, not a file: ${relPath}`);
    }
    if (!st.isFile()) {
      throw new LedgerRequestError("invalid", "Memory path is not a regular file");
    }
    if (normalizePathForComparison(realpathSync.native(target)) !== normalizePathForComparison(target)) {
      throw new LedgerRequestError("invalid", "Memory file escaped memory directory");
    }
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (isMissingError(err)) throw new LedgerRequestError("not_found", `Memory file not found: ${relPath}`);
    throw err;
  }
  unlinkSync(target);
  let dir = parentDir;
  const realRootNorm = normalizePathForComparison(realDir);
  while (normalizePathForComparison(dir) !== realRootNorm) {
    try {
      rmdirSync(dir);
    } catch {
      break;
    }
    dir = dirname(dir);
  }
}

export const ROLE_SNAPSHOT_REVISION_FILE = ".revision";

export interface MaterializeSnapshotOptions {
  readonly pinnedIndex?: {
    readonly text: string;
    readonly revision: number;
  };
}

export function readPinnedMemorySnapshot(target: string, expectedRevision: number): { resident: string } | null {
  try {
    const dirSt = lstatSync(target);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return null;
    const revPath = join(target, ROLE_SNAPSHOT_REVISION_FILE);
    const revSt = lstatSync(revPath);
    if (revSt.isSymbolicLink() || !revSt.isFile()) return null;
    if (readFileSync(revPath, "utf8").trim() !== String(expectedRevision)) return null;
    const memPath = join(target, PM_MEMORY_INDEX_FILE);
    const memSt = lstatSync(memPath);
    if (memSt.isSymbolicLink() || !memSt.isFile() || memSt.size > MAX_PERSONA_BYTES) return null;
    return { resident: readFileSync(memPath, "utf8") };
  } catch {
    return null;
  }
}

/** Replaces `target` with a bounded copy of the owner's memory tree; symlinks, hard links, secret files, unreadable dirs, and anything past the depth, entry, or byte caps are skipped. */
export function materializeMemorySnapshot(
  roots: MemoryStoreRoots,
  owner: MemoryOwner,
  target: string,
  options?: MaterializeSnapshotOptions,
): void {
  prepareSnapshotTarget(target);
  let budget = ownerTreeMaxBytes(owner);
  let remainingEntries = PM_MEMORY_SNAPSHOT_MAX_ENTRIES;
  let indexCopied = false;
  let indexFileId: string | null = null;
  if (options?.pinnedIndex !== undefined) {
    const pinnedBytes = Buffer.from(options.pinnedIndex.text, "utf8");
    writeFileSync(join(target, PM_MEMORY_INDEX_FILE), pinnedBytes, { mode: 0o600 });
    writeFileSync(join(target, ROLE_SNAPSHOT_REVISION_FILE), String(options.pinnedIndex.revision), { encoding: "utf8", mode: 0o600 });
    budget = Math.max(0, budget - pinnedBytes.length);
    remainingEntries = Math.max(0, remainingEntries - 1);
    indexCopied = true;
  }
  const realDir = resolveSafeOwnerDir(roots, owner, { create: false });
  if (realDir === null) return;
  if (!indexCopied) {
    const indexRead = readFileForSnapshot(join(realDir, PM_MEMORY_INDEX_FILE), budget);
    if (indexRead !== null && remainingEntries > 0) {
      if (writeExclusiveOrSkip(join(target, PM_MEMORY_INDEX_FILE), indexRead.bytes)) {
        budget -= indexRead.bytes.length;
        remainingEntries--;
        indexCopied = true;
        indexFileId = indexRead.fileId;
      }
    }
  }
  const indexNameLower = PM_MEMORY_INDEX_FILE.toLowerCase();
  const copyDir = (from: string, to: string, depth: number, createDest: boolean) => {
    if (remainingEntries <= 0) return;
    const dir = openDirOrNull(from);
    if (dir === null) return;
    if (createDest) {
      try {
        mkdirSync(to, { mode: 0o700 });
      } catch (err) {
        dir.closeSync();
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST") return;
        throw err;
      }
      remainingEntries--;
    }
    try {
      for (let scanned = 0; scanned < PM_MEMORY_MAX_DIR_SCAN && remainingEntries > 0; scanned++) {
        const entry = readNextEntryOrNull(dir);
        if (entry === null) break;
        const source = join(from, entry.name);
        if (
          depth === 1 &&
          indexCopied &&
          (entry.name === PM_MEMORY_INDEX_FILE ||
            (entry.name.toLowerCase() === indexNameLower && isSameFileIdentity(source, indexFileId)))
        ) {
          continue;
        }
        if ((entry.name.startsWith(".pm-mem-") && entry.name.endsWith(".tmp")) || isSecretFileName(entry.name)) continue;
        const dest = join(to, entry.name);
        if (entry.isDirectory() && depth < MEMORY_TREE_MAX_DEPTH && isSafeSubdir(source)) {
          copyDir(source, dest, depth + 1, true);
        } else if (entry.isFile()) {
          const fileRead = readFileForSnapshot(source, budget);
          if (fileRead === null) continue;
          if (indexFileId !== null && fileRead.fileId === indexFileId) continue;
          if (!writeExclusiveOrSkip(dest, fileRead.bytes)) continue;
          remainingEntries--;
          budget -= fileRead.bytes.length;
        }
      }
    } finally {
      dir.closeSync();
    }
  };
  copyDir(realDir, target, 1, false);
}

export function createMemoryStore(roots: MemoryStoreRoots): MemoryStore {
  const knownIndexHash = new LRUCache<MemoryOwnerKey, string>({ max: PM_MEMORY_HASH_CACHE_MAX });

  const writeIndexTracked = (owner: MemoryOwner, content: string): boolean => {
    const ok = writeMemoryIndex(roots, owner, content);
    if (ok) knownIndexHash.set(memoryOwnerKey(owner), contentHash(content));
    return ok;
  };

  const auditResult = (
    owner: MemoryOwner,
    action: "recorded" | "rewritten" | null,
    text: string,
    input: Pick<ReconcileMemoryIndexInput, "nowMs" | "today" | "includeTree">,
    quarantined?: string,
  ): ReconcileMemoryIndexResult => {
    const today = input.today ?? localDayFromMs(input.nowMs);
    const tree = input.includeTree ? memoryTree(roots, owner) : null;
    const { findings } = auditMemory({ owner: owner.kind, resident: text, tree, today });
    return quarantined === undefined ? { action, text, findings } : { action, text, findings, quarantined };
  };

  return {
    ownerDirPath: (owner) => memoryOwnerDirPath(roots, owner),
    ensureDir: (owner) => ensureMemoryDir(roots, owner),
    readIndex: (owner) => readMemoryIndex(roots, owner),
    writeIndex: writeIndexTracked,
    quarantineIndex: (owner, at) => quarantineMemoryIndex(roots, owner, at),

    reconcileIndex(owner, input) {
      const key = memoryOwnerKey(owner);
      const { dbText, fallbackHash, readOnly = false, nowMs, onDiskEdit } = input;
      const disk = readMemoryIndex(roots, owner);
      if (disk === null) {
        if (dbText !== "") {
          writeIndexTracked(owner, dbText);
          return auditResult(owner, "rewritten", dbText, input);
        }
        return auditResult(owner, null, dbText, input);
      }
      if ("oversize" in disk) {
        // Oversized files must have been hand-edited, because our own writes never exceed MAX_PERSONA_BYTES.
        if (readOnly) return auditResult(owner, null, dbText, input);
        const kept = quarantineMemoryIndex(roots, owner, nowMs);
        if (kept === null) {
          console.error(`${LOG_PREFIX} MEMORY.md 超过 ${MAX_PERSONA_BYTES} 字节且挪不走，暂按数据库加载、不覆盖：${key}`);
          return auditResult(owner, null, dbText, input);
        }
        console.error(`${LOG_PREFIX} MEMORY.md 超过 ${MAX_PERSONA_BYTES} 字节，原文已挪到 ${kept}，按数据库重写：${key}`);
        writeIndexTracked(owner, dbText);
        return auditResult(owner, "rewritten", dbText, input, kept);
      }
      const diskText = disk.text;
      const hash = contentHash(diskText);
      if (diskText === dbText) {
        knownIndexHash.set(key, hash);
        return auditResult(owner, null, dbText, input);
      }
      const lastKnown = knownIndexHash.get(key);
      if (hash === lastKnown || (fallbackHash != null && hash === fallbackHash)) {
        writeIndexTracked(owner, dbText);
        return auditResult(owner, "rewritten", dbText, input);
      }
      if (readOnly) return auditResult(owner, null, dbText, input);
      const editStatus = onDiskEdit(diskText);
      if (editStatus === false) return auditResult(owner, null, dbText, input);
      // Only cache the hash once committed; staged writes update the cache in post-commit hooks so rollbacks do not lose hand edits.
      if (editStatus === "committed") knownIndexHash.set(key, hash);
      return auditResult(owner, "recorded", diskText, input);
    },

    forgetOwner(owner) {
      knownIndexHash.delete(memoryOwnerKey(owner));
    },

    removeOwnerDir(owner) {
      knownIndexHash.delete(memoryOwnerKey(owner));
      rmSync(memoryOwnerDirPath(roots, owner), { recursive: true, force: true });
    },

    tree: (owner) => memoryTree(roots, owner),
    countFiles: (owner) => countMemoryFiles(roots, owner),
    readFile: (owner, relPath) => readMemoryFile(roots, owner, relPath),
    writeFile: (owner, relPath, content, options) => writeMemoryFile(roots, owner, relPath, content, options),
    deleteFile: (owner, relPath) => deleteMemoryFile(roots, owner, relPath),
    materializeSnapshot: (owner, target) => materializeMemorySnapshot(roots, owner, target),
  };
}
