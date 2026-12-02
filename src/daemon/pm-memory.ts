import { randomBytes } from "node:crypto";
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  LedgerRequestError,
  MAX_PERSONA_BYTES,
  PM_MEMORY_INDEX_FILE,
  PM_MEMORY_MAX_DEPTH,
  PM_MEMORY_MAX_DIR_SCAN,
  PM_MEMORY_MAX_SUBFILES,
  PM_MEMORY_MAX_SUBFILE_BYTES,
  PM_MEMORY_MAX_TOTAL_BYTES,
  PM_MEMORY_SNAPSHOT_MAX_ENTRIES,
  checkPmMemoryFileName,
  isSecretFileName,
  utf8Bytes,
  type PmId,
  type PmMemoryFileDetail,
  type PmMemoryFileSummary,
  type PmMemoryFilesList,
} from "../shared/index.ts";
import { pmMemoryDirPath } from "../shared/paths.ts";
import {
  normalizePathForComparison,
  openRegularFileNoFollowSync,
  renameSyncWithWindowsRetry,
} from "./platform/index.ts";

function isMissingError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

function resolveSafePmDir(pmMemoryDir: string, pmId: PmId, opts: { create: boolean }): string | null {
  try {
    const rootStat = lstatSync(pmMemoryDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new LedgerRequestError("invalid", "PM memory root directory is invalid");
    }
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (!isMissingError(err)) throw err;
    if (!opts.create) return null;
    mkdirSync(pmMemoryDir, { recursive: true, mode: 0o700 });
  }

  const realRoot = realpathSync.native(pmMemoryDir);
  const targetDir = pmMemoryDirPath(realRoot, pmId);
  try {
    const dirStat = lstatSync(targetDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new LedgerRequestError("invalid", "PM memory directory cannot be a symlink");
    }
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (!isMissingError(err)) throw err;
    if (!opts.create) return null;
    mkdirSync(targetDir, { mode: 0o700 });
  }

  const realDir = realpathSync.native(targetDir);
  if (normalizePathForComparison(realDir) !== normalizePathForComparison(targetDir)) {
    throw new LedgerRequestError("invalid", "PM memory directory escaped root");
  }
  return realDir;
}

export function ensurePmMemoryDir(pmMemoryDir: string, pmId: PmId): string {
  return resolveSafePmDir(pmMemoryDir, pmId, { create: true })!;
}

function assertValidSubfileName(name: string): void {
  const err = checkPmMemoryFileName(name);
  if (err !== null || basename(name) !== name) {
    throw new LedgerRequestError("invalid", err ?? "Invalid memory file name");
  }
}

function readRegularFileNoFollow(target: string, maxBytes: number): { text: string; mtimeMs: number } | { oversize: true } {
  const fd = openRegularFileNoFollowSync(target);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new LedgerRequestError("invalid", "Memory file cannot be a symlink");
    if (st.size > maxBytes) return { oversize: true };
    const text = readFileSync(fd, "utf8");
    if (utf8Bytes(text) > maxBytes) return { oversize: true };
    return { text, mtimeMs: st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

function atomicWriteRegularFile(realDir: string, fileName: string, content: string): void {
  const target = join(realDir, fileName);
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new LedgerRequestError("invalid", "Memory file cannot be a symlink");
    }
    if (normalizePathForComparison(realpathSync.native(target)) !== normalizePathForComparison(target)) {
      throw new LedgerRequestError("invalid", "Memory file escaped PM memory directory");
    }
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (!isMissingError(err)) throw err;
  }

  const tmp = join(realDir, `.pm-mem-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    // Re-check before rename in case the target became a symlink in the meantime.
    try {
      const stAfter = lstatSync(target);
      if (stAfter.isSymbolicLink() || !stAfter.isFile()) {
        throw new LedgerRequestError("invalid", "Memory file cannot be a symlink");
      }
    } catch (err) {
      if (err instanceof LedgerRequestError) throw err;
      if (!isMissingError(err)) throw err;
    }
    renameSyncWithWindowsRetry(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export type PmMemoryIndexRead = { text: string } | { oversize: true };

export function readPmMemoryIndex(pmMemoryDir: string, pmId: PmId): PmMemoryIndexRead | null {
  let realDir: string | null;
  try {
    realDir = resolveSafePmDir(pmMemoryDir, pmId, { create: false });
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

export function quarantinePmMemoryIndex(pmMemoryDir: string, pmId: PmId, at: number): string | null {
  try {
    const realDir = resolveSafePmDir(pmMemoryDir, pmId, { create: false });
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

export function writePmMemoryIndex(pmMemoryDir: string, pmId: PmId, content: string): boolean {
  try {
    const realDir = resolveSafePmDir(pmMemoryDir, pmId, { create: true })!;
    atomicWriteRegularFile(realDir, PM_MEMORY_INDEX_FILE, content);
    return true;
  } catch {
    return false;
  }
}

function* scanMemoryDir(realDir: string) {
  const dir = opendirSync(realDir);
  try {
    for (let scanned = 0; scanned < PM_MEMORY_MAX_DIR_SCAN; scanned++) {
      const entry = dir.readSync();
      if (entry === null) break;
      yield entry;
    }
  } finally {
    dir.closeSync();
  }
}

function scanSubfilesInRealDir(realDir: string): PmMemoryFilesList {
  const files: PmMemoryFileSummary[] = [];
  for (const entry of scanMemoryDir(realDir)) collectSubfile(realDir, entry.name, files);
  files.sort((a, b) => a.name.localeCompare(b.name));
  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
  return { files, totalBytes };
}

function collectSubfile(realDir: string, name: string, files: PmMemoryFileSummary[]): void {
  if (checkPmMemoryFileName(name) !== null) return;
  const full = join(realDir, name);
  try {
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) return;
    if (normalizePathForComparison(realpathSync.native(full)) !== normalizePathForComparison(full)) return;
    files.push({ name, bytes: st.size, updatedAt: Math.trunc(st.mtimeMs) });
  } catch {
  }
}

export function countPmMemoryFiles(pmMemoryDir: string, pmId: PmId): number | null {
  try {
    const realDir = resolveSafePmDir(pmMemoryDir, pmId, { create: false });
    if (realDir === null) return 0;
    let count = 0;
    for (const entry of scanMemoryDir(realDir)) {
      if (entry.isFile() && checkPmMemoryFileName(entry.name) === null) count++;
    }
    return count;
  } catch {
    return null;
  }
}

function fileIdentityKey(st: { dev: bigint; ino: bigint }): string | null {
  return st.ino !== 0n ? `${st.dev}:${st.ino}` : null;
}

function readFileForSnapshot(path: string, maxBytes: number): { bytes: Buffer; fileId: string | null } | null {
  try {
    const fd = openRegularFileNoFollowSync(path);
    try {
      const st = fstatSync(fd, { bigint: true });
      // Reject hard links (nlink > 1) so files outside the PM memory boundary cannot leak into a snapshot.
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

/** Replaces `target` with a copy of the PM memory tree for a seat that may only read it; symlinks, hard links, secret files, unreadable dirs, and anything past the depth, entry, or byte caps are skipped. */
export function snapshotPmMemoryDir(pmMemoryDir: string, pmId: PmId, target: string): void {
  prepareSnapshotTarget(target);
  const realDir = resolveSafePmDir(pmMemoryDir, pmId, { create: false });
  if (realDir === null) return;
  let budget = PM_MEMORY_MAX_TOTAL_BYTES;
  let remainingEntries = PM_MEMORY_SNAPSHOT_MAX_ENTRIES;
  let indexCopied = false;
  let indexFileId: string | null = null;
  const indexRead = readFileForSnapshot(join(realDir, PM_MEMORY_INDEX_FILE), budget);
  if (indexRead !== null && remainingEntries > 0) {
    if (writeExclusiveOrSkip(join(target, PM_MEMORY_INDEX_FILE), indexRead.bytes)) {
      budget -= indexRead.bytes.length;
      remainingEntries--;
      indexCopied = true;
      indexFileId = indexRead.fileId;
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
        if (entry.isDirectory() && depth < PM_MEMORY_MAX_DEPTH && isSafeSubdir(source)) {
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

export function listPmMemoryFiles(pmMemoryDir: string, pmId: PmId): PmMemoryFilesList {
  const realDir = resolveSafePmDir(pmMemoryDir, pmId, { create: false });
  if (realDir === null) return { files: [], totalBytes: 0 };
  return scanSubfilesInRealDir(realDir);
}

export function readPmMemoryFile(pmMemoryDir: string, pmId: PmId, name: string): PmMemoryFileDetail {
  assertValidSubfileName(name);
  const realDir = resolveSafePmDir(pmMemoryDir, pmId, { create: false });
  if (realDir === null) {
    throw new LedgerRequestError("not_found", `Memory file not found: ${name}`);
  }
  const target = join(realDir, name);
  let mtimeMs = 0;
  let content = "";
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new LedgerRequestError("invalid", "Memory file cannot be a symlink");
    }
    if (normalizePathForComparison(realpathSync.native(target)) !== normalizePathForComparison(target)) {
      throw new LedgerRequestError("invalid", "Memory file escaped PM memory directory");
    }
    const read = readRegularFileNoFollow(target, PM_MEMORY_MAX_TOTAL_BYTES);
    if ("oversize" in read) {
      throw new LedgerRequestError("invalid", "Memory file exceeds maximum readable size");
    }
    content = read.text;
    mtimeMs = Math.trunc(read.mtimeMs);
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (isMissingError(err)) throw new LedgerRequestError("not_found", `Memory file not found: ${name}`);
    if ((err as NodeJS.ErrnoException)?.code === "ELOOP") {
      throw new LedgerRequestError("invalid", "Memory file cannot be a symlink");
    }
    throw err;
  }
  return {
    name,
    content,
    bytes: utf8Bytes(content),
    updatedAt: mtimeMs,
  };
}

export function writePmMemoryFile(
  pmMemoryDir: string,
  pmId: PmId,
  name: string,
  content: string,
): { file: PmMemoryFileDetail; totalBytes: number } {
  assertValidSubfileName(name);
  const bytes = utf8Bytes(content);
  if (bytes > PM_MEMORY_MAX_SUBFILE_BYTES) {
    throw new LedgerRequestError("invalid", "Memory file must be 64 KB or smaller");
  }

  const realDir = resolveSafePmDir(pmMemoryDir, pmId, { create: true })!;
  const current = scanSubfilesInRealDir(realDir);
  const existing = current.files.find((f) => f.name === name);
  if (!existing && current.files.length >= PM_MEMORY_MAX_SUBFILES) {
    throw new LedgerRequestError("conflict", `At most ${PM_MEMORY_MAX_SUBFILES} memory files per PM`);
  }
  const nextTotalBytes = current.totalBytes - (existing?.bytes ?? 0) + bytes;
  if (nextTotalBytes > PM_MEMORY_MAX_TOTAL_BYTES) {
    throw new LedgerRequestError("invalid", "Total memory files exceed the 1 MB limit");
  }

  atomicWriteRegularFile(realDir, name, content);
  const st = statSync(join(realDir, name));
  return {
    file: {
      name,
      content,
      bytes,
      updatedAt: Math.trunc(st.mtimeMs),
    },
    totalBytes: nextTotalBytes,
  };
}

export function deletePmMemoryFile(pmMemoryDir: string, pmId: PmId, name: string): void {
  assertValidSubfileName(name);
  const realDir = resolveSafePmDir(pmMemoryDir, pmId, { create: false });
  if (realDir === null) {
    throw new LedgerRequestError("not_found", `Memory file not found: ${name}`);
  }
  const target = join(realDir, name);
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new LedgerRequestError("invalid", "Memory file cannot be a symlink");
    }
    if (normalizePathForComparison(realpathSync.native(target)) !== normalizePathForComparison(target)) {
      throw new LedgerRequestError("invalid", "Memory file escaped PM memory directory");
    }
  } catch (err) {
    if (err instanceof LedgerRequestError) throw err;
    if (isMissingError(err)) throw new LedgerRequestError("not_found", `Memory file not found: ${name}`);
    throw err;
  }
  unlinkSync(target);
}
