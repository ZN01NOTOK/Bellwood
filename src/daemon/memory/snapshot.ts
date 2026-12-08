import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  LedgerRequestError,
  MAX_PERSONA_BYTES,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_SHARED_DIR,
  MEMORY_SHARED_REF_PREFIX,
  MEMORY_TREE_MAX_DEPTH,
  PM_MEMORY_INDEX_FILE,
  PM_MEMORY_MAX_DIR_SCAN,
  PM_MEMORY_SNAPSHOT_MAX_ENTRIES,
  checkSharedMemoryRefPath,
  extractSharedMemoryRefs,
  isSecretFileName,
  toNfc,
  type MemoryOwner,
  type PmId,
} from "../../shared/index.ts";
import { isPathStrictlyInside, normalizePathForComparison } from "../platform/index.ts";
import {
  isMissingError,
  isSafeSubdir,
  isSameFileIdentity,
  openDirOrNull,
  ownerTreeMaxBytes,
  readFileForSnapshot,
  readNextEntryOrNull,
  resolveSafeOwnerDir,
  resolveSafeParentDir,
  scanTreeInRealDir,
  type MemoryStoreRoots,
} from "./fs-helpers.ts";

export const ROLE_SNAPSHOT_REVISION_FILE = ".revision";

export interface MaterializeSnapshotOptions {
  readonly pinnedIndex?: {
    readonly text: string;
    readonly revision: number;
  };
  /** When set on a role snapshot, projects explicitly referenced shared:<relPath> files from this PM's shared/ dir. */
  readonly sharedFromPmId?: PmId;
}

interface SnapshotBudget {
  budget: number;
  remainingEntries: number;
}

function prepareSnapshotTarget(target: string): string {
  try {
    const st = lstatSync(target);
    if (!st.isSymbolicLink() && st.isDirectory()) {
      const realTarget = realpathSync.native(target);
      // Empty children in place so a locked (0o100) parent directory never needs write access to recreate target.
      for (const name of readdirSync(realTarget)) {
        rmSync(join(realTarget, name), { recursive: true, force: true });
      }
      return realTarget;
    }
  } catch (err) {
    if (!isMissingError(err)) throw err;
  }
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true, mode: 0o700 });
  const st = lstatSync(target);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new LedgerRequestError("invalid", "Snapshot target directory cannot be a symlink");
  }
  return realpathSync.native(target);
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

export function readPinnedMemorySnapshot(target: string, expectedRevision: number): { resident: string } | null {
  try {
    const dirSt = lstatSync(target);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return null;
    const realTarget = realpathSync.native(target);
    const revPath = join(realTarget, ROLE_SNAPSHOT_REVISION_FILE);
    const revSt = lstatSync(revPath);
    if (revSt.isSymbolicLink() || !revSt.isFile()) return null;
    if (readFileSync(revPath, "utf8").trim() !== String(expectedRevision)) return null;
    const memPath = join(realTarget, PM_MEMORY_INDEX_FILE);
    const memSt = lstatSync(memPath);
    if (memSt.isSymbolicLink() || !memSt.isFile() || memSt.size > MAX_PERSONA_BYTES) return null;
    return { resident: readFileSync(memPath, "utf8") };
  } catch {
    return null;
  }
}

function projectSharedFiles(
  roots: MemoryStoreRoots,
  pmId: PmId,
  residentText: string,
  realTarget: string,
  state: SnapshotBudget,
): void {
  if (!residentText.includes(MEMORY_SHARED_REF_PREFIX) || state.remainingEntries <= 0) return;

  let realPmDir: string | null;
  let realPmSharedDir: string | null;
  try {
    realPmDir = resolveSafeOwnerDir(roots, { kind: "pm", pmId }, { create: false });
    if (realPmDir === null) return;
    realPmSharedDir = resolveSafeParentDir(realPmDir, [MEMORY_SHARED_DIR], { create: false });
  } catch {
    return;
  }
  if (realPmSharedDir === null || !isPathStrictlyInside(realPmDir, realPmSharedDir)) return;

  const scanned = scanTreeInRealDir(realPmSharedDir, 2);
  const exactSet = new Set<string>();
  const nfcMap = new Map<string, string>();
  for (const item of scanned) {
    if (item.isDir) continue;
    exactSet.add(item.path);
    const nfc = toNfc(item.path);
    if (!nfcMap.has(nfc)) nfcMap.set(nfc, item.path);
  }
  const knownSharedPathsDesc = [...nfcMap.keys()].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  const refs = extractSharedMemoryRefs(residentText, knownSharedPathsDesc);
  if (refs.length === 0) return;

  const sharedRoot = join(realTarget, MEMORY_SHARED_DIR);
  let sharedRootCreated = false;
  const createdDirs = new Set<string>();

  for (const ref of refs) {
    if (state.remainingEntries <= 0) break;
    if (checkSharedMemoryRefPath(ref) !== null) continue;
    const diskRel = exactSet.has(ref) ? ref : nfcMap.get(ref);
    if (diskRel === undefined || checkSharedMemoryRefPath(diskRel) !== null) continue;

    const diskSegs = diskRel.split("/");
    let sourceParentDir: string | null;
    try {
      sourceParentDir = resolveSafeParentDir(realPmSharedDir, diskSegs.slice(0, -1), { create: false });
    } catch {
      continue;
    }
    if (sourceParentDir === null) continue;
    const sourcePath = join(sourceParentDir, diskSegs.at(-1)!);
    try {
      const st = lstatSync(sourcePath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const realSource = realpathSync.native(sourcePath);
      if (normalizePathForComparison(realSource) !== normalizePathForComparison(sourcePath)) continue;
      if (!isPathStrictlyInside(realPmSharedDir, realSource)) continue;
    } catch {
      continue;
    }

    const maxFileBytes = Math.min(state.budget, MEMORY_FILE_MAX_BYTES);
    const fileRead = readFileForSnapshot(sourcePath, maxFileBytes);
    if (fileRead === null) continue;

    const destSegs = ref.split("/");
    const subDir = destSegs.length > 1 ? destSegs.slice(0, -1).join("/") : null;
    const neededDirs = (sharedRootCreated ? 0 : 1) + (subDir !== null && !createdDirs.has(subDir) ? 1 : 0);
    if (state.remainingEntries < neededDirs + 1) continue;

    if (!sharedRootCreated) {
      mkdirSync(sharedRoot, { mode: 0o700 });
      sharedRootCreated = true;
      state.remainingEntries--;
    }
    if (!isSafeSubdir(sharedRoot)) return;

    let destParent = sharedRoot;
    if (subDir !== null) {
      destParent = join(sharedRoot, subDir);
      if (!createdDirs.has(subDir)) {
        try {
          mkdirSync(destParent, { mode: 0o700 });
          state.remainingEntries--;
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
        }
        if (!isSafeSubdir(destParent)) continue;
        createdDirs.add(subDir);
      } else if (!isSafeSubdir(destParent)) {
        continue;
      }
    }

    const dest = join(destParent, destSegs.at(-1)!);
    if (!writeExclusiveOrSkip(dest, fileRead.bytes)) continue;
    state.budget -= fileRead.bytes.length;
    state.remainingEntries--;
  }
}

/** Replaces `target` with a bounded copy of the owner's memory tree; symlinks, hard links, secret files, unreadable dirs, and anything past the depth, entry, or byte caps are skipped. */
export function materializeMemorySnapshot(
  roots: MemoryStoreRoots,
  owner: MemoryOwner,
  target: string,
  options?: MaterializeSnapshotOptions,
): void {
  const realTarget = prepareSnapshotTarget(target);
  const state: SnapshotBudget = {
    budget: ownerTreeMaxBytes(owner),
    remainingEntries: PM_MEMORY_SNAPSHOT_MAX_ENTRIES,
  };
  let indexCopied = false;
  let indexFileId: string | null = null;
  let residentText: string | null = null;
  if (options?.pinnedIndex !== undefined) {
    const pinnedBytes = Buffer.from(options.pinnedIndex.text, "utf8");
    writeFileSync(join(realTarget, PM_MEMORY_INDEX_FILE), pinnedBytes, { mode: 0o600 });
    state.budget = Math.max(0, state.budget - pinnedBytes.length);
    state.remainingEntries = Math.max(0, state.remainingEntries - 1);
    indexCopied = true;
    residentText = options.pinnedIndex.text;
  }

  const realDir = resolveSafeOwnerDir(roots, owner, { create: false });
  if (!indexCopied && realDir !== null) {
    const indexRead = readFileForSnapshot(join(realDir, PM_MEMORY_INDEX_FILE), state.budget);
    if (indexRead !== null && state.remainingEntries > 0) {
      if (writeExclusiveOrSkip(join(realTarget, PM_MEMORY_INDEX_FILE), indexRead.bytes)) {
        state.budget -= indexRead.bytes.length;
        state.remainingEntries--;
        indexCopied = true;
        indexFileId = indexRead.fileId;
        residentText = indexRead.bytes.toString("utf8");
      }
    }
  }

  const projectFromPm = owner.kind === "role" && options?.sharedFromPmId !== undefined;
  if (projectFromPm && residentText !== null) {
    projectSharedFiles(roots, options.sharedFromPmId!, residentText, realTarget, state);
  }

  if (realDir !== null) {
    const indexNameLower = PM_MEMORY_INDEX_FILE.toLowerCase();
    const copyDir = (from: string, to: string, depth: number, createDest: boolean) => {
      if (state.remainingEntries <= 0) return;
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
        state.remainingEntries--;
      }
      try {
        for (let scanned = 0; scanned < PM_MEMORY_MAX_DIR_SCAN && state.remainingEntries > 0; scanned++) {
          const entry = readNextEntryOrNull(dir);
          if (entry === null) break;
          if (projectFromPm && depth === 1 && entry.name.toLowerCase() === MEMORY_SHARED_DIR) continue;
          const source = join(from, entry.name);
          if (
            depth === 1 &&
            indexCopied &&
            (entry.name === PM_MEMORY_INDEX_FILE ||
              (entry.name.toLowerCase() === indexNameLower && isSameFileIdentity(source, indexFileId)))
          ) {
            continue;
          }
          if ((entry.name.startsWith(".pm-mem-") && entry.name.endsWith(".tmp")) || isSecretFileName(entry.name)) {
            continue;
          }
          const dest = join(to, entry.name);
          if (entry.isDirectory() && depth < MEMORY_TREE_MAX_DEPTH && isSafeSubdir(source)) {
            copyDir(source, dest, depth + 1, true);
          } else if (entry.isFile()) {
            const fileRead = readFileForSnapshot(source, state.budget);
            if (fileRead === null) continue;
            if (indexFileId !== null && fileRead.fileId === indexFileId) continue;
            if (!writeExclusiveOrSkip(dest, fileRead.bytes)) continue;
            state.remainingEntries--;
            state.budget -= fileRead.bytes.length;
          }
        }
      } finally {
        dir.closeSync();
      }
    };
    copyDir(realDir, realTarget, 1, false);
  }

  // Write .revision last as a commit sentinel so an interrupted build triggers a clean rebuild on resume.
  if (options?.pinnedIndex !== undefined) {
    writeFileSync(join(realTarget, ROLE_SNAPSHOT_REVISION_FILE), String(options.pinnedIndex.revision), {
      encoding: "utf8",
      mode: 0o600,
    });
  }
}
