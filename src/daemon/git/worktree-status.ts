import { createHash } from "node:crypto";
import { lstatSync, opendirSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { devNull } from "node:os";
import { join } from "node:path";
import { MAX_WORKSPACE_FILES } from "../../shared/limits.ts";
import { IN_PROGRESS_GIT_PATHS, parsePorcelainV2Path } from "./git.ts";

export type ReadGit = (folder: string, args: string[]) => Promise<string>;
interface StatusPath { parts: string[]; directory: boolean; tracked: boolean }

function statusHeaders(entries: string[], branch: string, head: string) {
  let oidSeen = false, branchSeen = false, count = 0, length = 0;
  for (const entry of entries) {
    if (!entry.startsWith("# ")) break;
    const key = entry.split(" ", 2)[1];
    if (key === "branch.oid") {
      if (oidSeen || entry !== "# branch.oid " + head) throw new Error("Changed HEAD");
      oidSeen = true;
    }
    if (key === "branch.head") {
      if (branchSeen || entry !== "# branch.head " + branch) throw new Error("Changed branch");
      branchSeen = true;
    }
    count++;
    length += entry.length + 1;
  }
  if (!oidSeen || !branchSeen) throw new Error("Missing branch headers");
  return { count, length };
}

export function parseWorktreeStatus(raw: string, branch: string, head: string) {
  if (!raw.endsWith("\0")) throw new Error("Incomplete status");
  const entries = raw.slice(0, -1).split("\0", MAX_WORKSPACE_FILES + 1);
  if (entries.length > MAX_WORKSPACE_FILES) throw new Error("Too many status records");
  const headers = statusHeaders(entries, branch, head);
  let staged = 0, unstaged = 0, untracked = 0, ignored = 0, conflicts = 0;
  const paths: StatusPath[] = [];
  for (let i = headers.count; i < entries.length; i++) {
    const entry = entries[i]!;
    const path = entry.startsWith("! ") ? entry.slice(2) : parsePorcelainV2Path(entry, true);
    if (!path) throw new Error("Missing status path");
    // A trailing slash makes lstat follow a replacement symlink.
    const directory = path.endsWith("/");
    if (directory && !entry.startsWith("! ")) throw new Error("Aggregate status path");
    const parts = (directory ? path.slice(0, -1) : path).split("/");
    if (parts.some(part => !part || part === "." || part === "..")) throw new Error("Unexpected status path");
    paths.push({ parts, directory, tracked: entry[0] !== "!" && entry[0] !== "?" });
    if (entry.startsWith("? ")) { untracked++; continue; }
    if (entry.startsWith("! ")) { ignored++; continue; }
    if (!/^[12u] [ADMRCTU.]{2} N\.\.\. /u.test(entry)) throw new Error("Unexpected status record");
    if (entry[0] === "u") { conflicts++; continue; }
    if (entry[2] !== ".") staged++;
    if (entry[3] !== ".") unstaged++;
    if (entry[0] === "2") {
      const source = entries[++i];
      if (!source || source.endsWith("/")) throw new Error("Invalid rename source");
    }
  }
  return { records: raw.slice(headers.length), paths, staged, unstaged, untracked, ignored, conflicts };
}

export function operationState(admin: string) {
  if (["index.lock", "HEAD.lock"].some(name => lstatSync(join(admin, name), { throwIfNoEntry: false }))) {
    throw new Error("Checkout in progress");
  }
  return IN_PROGRESS_GIT_PATHS.flatMap(name => {
    const info = lstatSync(join(admin, name), { bigint: true, throwIfNoEntry: false });
    if (info?.isSymbolicLink()) throw new Error("Unexpected link");
    return info ? [{ name, stamp: [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join(":") }] : [];
  });
}

// Reading a split index refreshes sharedindex.* even with optional locks disabled.
function checkIndex(admin: string) {
  const dir = opendirSync(admin);
  try {
    for (let i = 0; i < MAX_WORKSPACE_FILES; i++) {
      const item = dir.readSync();
      if (!item) return;
      if (item.name.startsWith("sharedindex.")) throw new Error("Split index");
    }
    throw new Error("Oversized administration directory");
  } finally {
    dir.closeSync();
  }
}

function configStamp(common: string, admin: string) {
  return [join(common, "config"), join(admin, "config.worktree")].map(file => {
    const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (info && !info.isFile()) throw new Error("Unexpected configuration file");
    return info && [info.dev, info.ino, info.ctimeNs, info.mtimeNs].join(":");
  }).join("/");
}

async function pathStamp(root: string, { parts, directory, tracked }: StatusPath, signal: AbortSignal) {
  let path = root;
  for (let i = 0; i < parts.length; i++) {
    signal.throwIfAborted();
    path = join(path, parts[i]!);
    const info = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" || !tracked) throw error;
      return null;
    });
    if (!info) return "-";
    if (i < parts.length - 1) {
      if (!info.isDirectory()) throw new Error("Changed status directory");
      continue;
    }
    if (!tracked && info.isDirectory() !== directory) throw new Error("Changed status path type");
    return [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");
  }
  throw new Error("Missing status path");
}

export async function worktreeStatus(
  git: ReadGit, { path, common, admin }: { path: string; common: string; admin: string },
  branch: string, head: string, operations: ReturnType<typeof operationState>, signal: AbortSignal,
) {
  checkIndex(admin);
  // Even status can execute configured clean filters or recurse into independently configured submodules.
  const stamp = configStamp(common, admin);
  const keys = await git(path, ["config", "--no-includes", "--name-only", "--list", "-z"]);
  if (/(?:^|\0)(?:filter\.[^\0]*\.(?:clean|process)|include(?:if\.[^\0]*)?\.path)\0/iu.test(keys)) throw new Error("External config");
  const index = await git(path, ["ls-files", "--stage", "-z"]);
  if (/(?:^|\0)160000 /u.test(index)) throw new Error("Submodule");
  if (configStamp(common, admin) !== stamp) throw new Error("Configuration changed");
  // Use Git's default rename limit and prevent a configured order file from redirecting reads.
  const raw = await git(path, ["-c", "diff.orderFile=" + devNull, "-c", "status.renameLimit=-1",
    "status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind", "--no-show-stash", "--renames",
    "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"]);
  const { paths, records, ...counts } = parseWorktreeStatus(raw, branch, head);
  // Porcelain alone cannot distinguish successive edits to an already dirty file.
  const digest = createHash("sha256").update(index).update(records).update(JSON.stringify(operations));
  for (const entry of paths) digest.update(await pathStamp(path, entry, signal) + "\0");
  return {
    ...counts, inProgress: operations.length > 0 || counts.conflicts > 0,
    operations: operations.map(op => op.name), digest: digest.digest("hex"),
  };
}
