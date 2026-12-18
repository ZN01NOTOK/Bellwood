import { closeSync, fstatSync, lstatSync, mkdirSync, opendirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  LedgerRequestError,
  MEMORY_PM_TREE_MAX_BYTES,
  MEMORY_ROLE_TREE_MAX_BYTES,
  MEMORY_TREE_MAX_DEPTH,
  MEMORY_TREE_MAX_ITEMS,
  PM_MEMORY_INDEX_FILE,
  PM_MEMORY_MAX_DIR_SCAN,
  checkMemoryPathSegment,
  type MemoryOwner,
  type MemoryTreeItem,
} from "../../shared/index.ts";
import { pmMemoryDirPath, roleMemoryDirPath } from "../../shared/paths.ts";
import { normalizePathForComparison, openRegularFileNoFollowSync } from "../platform/index.ts";

export interface MemoryStoreRoots {
  readonly pmMemoryDir: string;
  readonly roleMemoryDir?: string;
}

export function isMissingError(err: unknown): boolean {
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

export function ownerTreeMaxBytes(owner: MemoryOwner): number {
  return owner.kind === "pm" ? MEMORY_PM_TREE_MAX_BYTES : MEMORY_ROLE_TREE_MAX_BYTES;
}

export function resolveSafeOwnerDir(
  roots: MemoryStoreRoots,
  owner: MemoryOwner,
  opts: { create: boolean },
): string | null {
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

export function resolveSafeParentDir(
  realOwnerDir: string,
  parentSegments: readonly string[],
  opts: { create: boolean },
): string | null {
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

export function openDirOrNull(dirPath: string) {
  try {
    return opendirSync(dirPath);
  } catch {
    return null;
  }
}

export function readNextEntryOrNull(dir: ReturnType<typeof opendirSync>) {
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

export function scanTreeInRealDir(realDir: string, startDepth = 1, listing?: { truncated: boolean }): MemoryTreeItem[] {
  let visited = 0;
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
        if (listing && scanned + 1 === PM_MEMORY_MAX_DIR_SCAN) listing.truncated = true;
        if (listing && ++visited > MEMORY_TREE_MAX_ITEMS) {
          listing.truncated = true;
          break;
        }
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
          } else if (listing) listing.truncated = true;
        } else if (st.isFile() && (!listing || st.nlink === 1)) {
          items.push({ path: rel, bytes: st.size, isDir: false, updatedAt: Math.trunc(st.mtimeMs) });
          remaining--;
          foundFile = true;
        }
        if (listing && remaining === 0) listing.truncated = true;
      }
    } finally {
      dir.closeSync();
    }
    return foundFile;
  };

  walk(realDir, "", startDepth);
  items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return items;
}

function fileIdentityKey(st: { dev: bigint; ino: bigint }): string | null {
  return st.ino !== 0n ? `${st.dev}:${st.ino}` : null;
}

export function readFileForSnapshot(path: string, maxBytes: number): { bytes: Buffer; fileId: string | null } | null {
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

export function isSameFileIdentity(path: string, expectedId: string | null): boolean {
  if (expectedId === null) return false;
  try {
    const st = lstatSync(path, { bigint: true });
    return !st.isSymbolicLink() && fileIdentityKey(st) === expectedId;
  } catch {
    return false;
  }
}

export function isSafeSubdir(canonicalPath: string): boolean {
  try {
    const st = lstatSync(canonicalPath);
    return (
      !st.isSymbolicLink() &&
      st.isDirectory() &&
      normalizePathForComparison(realpathSync.native(canonicalPath)) === normalizePathForComparison(canonicalPath)
    );
  } catch {
    return false;
  }
}
