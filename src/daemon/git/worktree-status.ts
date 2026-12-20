import { createHash } from "node:crypto";
import { lstatSync, opendirSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { MAX_WORKSPACE_FILES } from "../../shared/limits.ts";
import { IN_PROGRESS_GIT_PATHS, parsePorcelainV2Path } from "./git.ts";

export type ReadGit = (folder: string, args: string[]) => Promise<string>;

export function parseWorktreeStatus(raw: string, branch: string, head: string) {
  if (!raw.endsWith("\0")) throw new Error("Incomplete status");
  const entries = raw.slice(0, -1).split("\0", MAX_WORKSPACE_FILES + 1);
  if (entries.length > MAX_WORKSPACE_FILES) throw new Error("Too many status records");
  if (entries[0] !== "# branch.oid " + head || entries[1] !== "# branch.head " + branch) throw new Error("Changed HEAD");
  let staged = 0, unstaged = 0, untracked = 0, ignored = 0, conflicts = 0;
  const paths: string[] = [];
  for (let i = 2; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.startsWith("# branch.")) continue;
    const path = entry.startsWith("! ") ? entry.slice(2) : parsePorcelainV2Path(entry, true);
    if (!path || path.startsWith("/") || path.split("/").includes("..")) throw new Error("Unexpected status path");
    paths.push(path);
    if (entry.startsWith("? ")) { untracked++; continue; }
    if (entry.startsWith("! ")) { ignored++; continue; }
    if (!/^[12u] [ADMRCTU.]{2} N\.\.\. /u.test(entry)) throw new Error("Unexpected status record");
    if (entry[0] === "u") { conflicts++; continue; }
    if (entry[2] !== ".") staged++;
    if (entry[3] !== ".") unstaged++;
    if (entry[0] === "2" && !entries[++i]) throw new Error("Missing rename source");
  }
  return { paths, staged, unstaged, untracked, ignored, conflicts };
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
  const raw = await git(path, ["status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind",
    "--untracked-files=all", "--ignored=traditional", "--ignore-submodules=none"]);
  const { paths, ...counts } = parseWorktreeStatus(raw, branch, head);
  // Porcelain alone cannot distinguish successive edits to an already dirty file.
  const digest = createHash("sha256").update(index).update(raw).update(JSON.stringify(operations));
  for (const name of paths) {
    signal.throwIfAborted();
    const info = await lstat(join(path, name), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    digest.update(info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":") + "\0" : "-\0");
  }
  return {
    ...counts, inProgress: operations.length > 0 || counts.conflicts > 0,
    operations: operations.map(op => op.name), digest: digest.digest("hex"),
  };
}
