import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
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
  PM_MEMORY_HASH_CACHE_MAX,
  PM_MEMORY_INDEX_FILE,
  auditMemory,
  checkMemoryFilePath,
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
import {
  isPathStrictlyInside,
  normalizePathForComparison,
  openRegularFileNoFollowSync,
  renameSyncWithWindowsRetry,
} from "../platform/index.ts";
import {
  isMissingError,
  memoryOwnerDirPath,
  ownerTreeMaxBytes,
  readFileForSnapshot,
  resolveSafeOwnerDir,
  resolveSafeParentDir,
  scanTreeInRealDir,
  type MemoryStoreRoots,
} from "./fs-helpers.ts";
import {
  materializeMemorySnapshot,
  readPinnedMemorySnapshot,
  ROLE_SNAPSHOT_REVISION_FILE,
  type MaterializeSnapshotOptions,
} from "./snapshot.ts";

export {
  memoryOwnerDirPath,
  materializeMemorySnapshot,
  readPinnedMemorySnapshot,
  ROLE_SNAPSHOT_REVISION_FILE,
  type MaterializeSnapshotOptions,
  type MemoryStoreRoots,
};

function contentHash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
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

export interface MemoryFileHash {
  readonly sha256: string;
  readonly bytes: number;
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
  hashFile(owner: MemoryOwner, relPath: string): MemoryFileHash | null;
  materializeSnapshot(owner: MemoryOwner, target: string, options?: MaterializeSnapshotOptions): void;
}

function assertValidFilePath(relPath: string, options?: { readonly ownerKind?: MemoryOwner["kind"] }): string[] {
  const err = checkMemoryFilePath(relPath, options);
  if (err !== null) throw new LedgerRequestError("invalid", err);
  return relPath.split("/");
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
  const segments = assertValidFilePath(relPath, { ownerKind: owner.kind });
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

export function hashMemoryFile(
  roots: MemoryStoreRoots,
  owner: MemoryOwner,
  relPath: string,
): MemoryFileHash | null {
  if (checkMemoryFilePath(relPath) !== null) return null;
  let realDir: string | null;
  try {
    realDir = resolveSafeOwnerDir(roots, owner, { create: false });
  } catch {
    return null;
  }
  if (realDir === null) return null;
  const segments = relPath.split("/");
  let parentDir: string | null;
  try {
    parentDir = resolveSafeParentDir(realDir, segments.slice(0, -1), { create: false });
  } catch {
    return null;
  }
  if (parentDir === null) return null;
  const target = join(parentDir, segments.at(-1)!);
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const realTarget = realpathSync.native(target);
    if (normalizePathForComparison(realTarget) !== normalizePathForComparison(target)) return null;
    if (!isPathStrictlyInside(realDir, realTarget)) return null;
  } catch {
    return null;
  }
  const read = readFileForSnapshot(target, MEMORY_FILE_MAX_BYTES);
  if (read === null) return null;
  return {
    sha256: createHash("sha256").update(read.bytes).digest("hex"),
    bytes: read.bytes.length,
  };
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
    hashFile: (owner, relPath) => hashMemoryFile(roots, owner, relPath),
    materializeSnapshot: (owner, target, options) => materializeMemorySnapshot(roots, owner, target, options),
  };
}
