import { closeSync, fstatSync, lstatSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { GIT_PROBE_TIMEOUT_MS, MAX_PATH_BYTES, MAX_WORKSPACE_FILES } from "../../shared/limits.ts";
import { workerWorktreePath } from "../../shared/paths.ts";
import { isPathStrictlyInside, openRegularFileNoFollowSync } from "../platform/index.ts";
import type { Db } from "../store/index.ts";
import { runGitBackground, type AddWorktreeResult } from "./git.ts";
import type { RepoLock } from "./repo-lock.ts";
import { operationState, worktreeStatus, type ReadGit } from "./worktree-status.ts";

interface Owner { workerId: number; pmId: number; projectId: number }
interface Inspection {
  db: Db;
  worktreesDir: string;
  extraWorktreeRoots?: () => readonly string[];
  repoLock: RepoLock;
  signal?: AbortSignal;
}
interface Candidate extends Owner {
  path: string;
  repo: string;
  branch: string;
  base: string;
  origin: number;
}
export type WorktreeIdentity = ReturnType<typeof diskState>["identity"];
interface Registration { workerId: number; revision: number; identity: WorktreeIdentity }
export type WorktreeSnapshot = Registration & {
  branch: string;
  head: string;
  index: string;
  status: Awaited<ReturnType<typeof worktreeStatus>>;
};
type Request =
  | { kind: "create"; added: AddWorktreeResult }
  | ({ revision: number; readRegistration: () => Registration | null } &
    ({ kind: "freeze" } | { kind: "recheck"; snapshot: WorktreeSnapshot }));
type Failure = "platform" | "registration" | "identity" | "status" | "changed";
export type WorktreeCheck =
  | { state: "unknown"; reason: Failure }
  | { state: "captured"; identity: WorktreeIdentity }
  | { state: "verified"; snapshot: WorktreeSnapshot };

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

function requireMatch(valid: boolean): asserts valid {
  if (!valid) throw new Error("Inconsistent worktree");
}

function candidate({ db }: Inspection, { workerId, projectId, pmId }: Owner, request: Request) {
  const row = db.get<Omit<Candidate, "origin" | "base"> & { base: string | null; status: string; updated_at: number }>(
    `SELECT w.id workerId, w.pm_id pmId, w.project_id projectId, w.worktree_path path, f.path repo,
            w.branch, w.base_commit base, w.status, w.updated_at
       FROM workers w JOIN projects p ON p.id=w.project_id AND p.pm_id=w.pm_id
       JOIN project_folders f ON f.project_id=p.id AND f.is_main=1 AND f.removed_at IS NULL
      WHERE w.id=? AND w.project_id=? AND w.pm_id=? AND w.kind='task' AND w.workspace='worktree'
        AND w.readonly=0 AND w.review_json IS NULL AND w.branch<>'' AND w.worktree_path<>''
        AND NOT EXISTS (SELECT 1 FROM project_folders x WHERE x.path=w.worktree_path AND x.removed_at IS NULL)`,
    workerId, projectId, pmId,
  );
  requireMatch(!!row);
  if (request.kind === "create") {
    const { created, baseCommit } = request.added;
    requireMatch(created === true && row.status === "open" && row.base === null && oid.test(baseCommit));
    return { ...row, base: baseCommit, origin: workerId, expected: null };
  }
  const current = request.readRegistration();
  requireMatch(!!current?.identity && current.workerId === workerId && current.revision === request.revision);
  requireMatch(Number.isSafeInteger(current.revision) && current.revision > 0 && !!row.base && oid.test(row.base));
  const expected = structuredClone(current.identity);
  requireMatch(Number.isSafeInteger(expected.origin) && expected.origin > 0);
  return { ...row, base: row.base, origin: expected.origin, expected, revision: current.revision };
}

function identity(path: string, file = false) {
  const info = lstatSync(path, { bigint: true });
  requireMatch(file ? info.isFile() && info.nlink === 1n : info.isDirectory());
  requireMatch(info.ino !== 0n && info.birthtimeNs > 0n && realpathSync.native(path) === path);
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

function pointer(path: string) {
  identity(path, true);
  const fd = openRegularFileNoFollowSync(path, { nonBlock: true });
  try {
    const size = fstatSync(fd).size;
    requireMatch(size > 0 && size <= MAX_PATH_BYTES);
    const buffer = Buffer.alloc(size + 1);
    requireMatch(readSync(fd, buffer) === size);
    const text = buffer.toString("utf8", 0, size).replace(/\r?\n$/u, "");
    requireMatch(!/[\r\n\0\uFFFD]/u.test(text));
    return text;
  } finally {
    closeSync(fd);
  }
}

function diskState(deps: Inspection, row: Candidate) {
  const { repo, path, origin, projectId, pmId, base } = row;
  const roots = [deps.worktreesDir, ...(deps.extraWorktreeRoots?.() ?? [])];
  const root = roots.find(r => workerWorktreePath(r, projectId, origin) === path);
  requireMatch(!!root && isAbsolute(root) && isPathStrictlyInside(root, path));
  identity(root);
  identity(dirname(path));
  requireMatch(isAbsolute(repo) && path !== repo);
  const common = join(repo, ".git");
  const repoId = identity(repo), commonId = identity(common), treeId = identity(path);
  const dotGit = join(path, ".git");
  const link = pointer(dotGit);
  requireMatch(link.startsWith("gitdir: "));
  const admin = link.slice("gitdir: ".length);
  requireMatch(normalize(admin) === admin && dirname(admin) === join(common, "worktrees"));
  identity(dirname(admin));
  const adminId = identity(admin);
  requireMatch(pointer(join(admin, "gitdir")) === dotGit);
  requireMatch(pointer(join(admin, "commondir")) === "../..");
  requireMatch(pointer(join(admin, "HEAD")) === "ref: refs/heads/" + row.branch);
  const index = join(admin, "index");
  const indexId = identity(index, true);
  const info = lstatSync(index, { bigint: true });
  return {
    identity: { version: 1, origin, projectId, pmId, base, repo, common, path, admin, repoId, commonId, treeId, adminId, linkId: identity(dotGit, true) },
    index: [indexId, info.size, info.mtimeNs, info.ctimeNs].join(":"),
    operations: operationState(admin),
  };
}

async function gitIdentity(git: ReadGit, row: Candidate, disk: WorktreeIdentity) {
  const args = ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--absolute-git-dir"];
  const { path, repo, common, admin } = disk;
  requireMatch(await git(repo, args) === [repo, common, common, ""].join("\n"));
  const tree = (await git(path, [...args, "HEAD^{commit}", row.base + "^{commit}"])).split("\n", 7);
  const head = tree[3]!;
  requireMatch(oid.test(head) && isDeepStrictEqual(tree, [path, common, admin, head, row.base, ""]));
  const list = await git(repo, ["worktree", "list", "--porcelain", "-z"]);
  const blocks = list.split("\0\0", MAX_WORKSPACE_FILES + 1);
  requireMatch(blocks.length <= MAX_WORKSPACE_FILES && blocks.at(-1) === "");
  const branch = "branch refs/heads/" + row.branch;
  const registered = blocks.filter(block => block.startsWith("worktree " + path + "\0") || block.split("\0", 3)[2] === branch);
  requireMatch(registered.length === 1 && registered[0] === ["worktree " + path, "HEAD " + head, branch].join("\0"));
  return head;
}

// Only a fresh add can establish provenance before setup and onWorktreeCreated.
export async function inspectManagedWorktree(deps: Inspection, owner: Owner, request: Request): Promise<WorktreeCheck> {
  if (process.platform !== "linux") return { state: "unknown", reason: "platform" };
  let reason: Failure = "registration";
  try {
    deps.signal?.throwIfAborted();
    const row = candidate(deps, owner, request);
    const timeout = AbortSignal.timeout(GIT_PROBE_TIMEOUT_MS);
    const signal = deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout;
    const git: ReadGit = async (folder, args) => {
      const run = await runGitBackground(folder, args, { signal, isolated: true, timeoutMs: GIT_PROBE_TIMEOUT_MS });
      requireMatch(!run.code && !run.stderr && !run.stdout.includes("\uFFFD"));
      return run.stdout;
    };
    return await deps.repoLock.run(row.repo, async (): Promise<WorktreeCheck> => {
      reason = "changed";
      requireMatch(isDeepStrictEqual(row, candidate(deps, owner, request)));
      reason = "identity";
      const disk = diskState(deps, row);
      const { identity, index, operations } = disk;
      requireMatch(request.kind === "create" || isDeepStrictEqual(row.expected, identity));
      const head = await gitIdentity(git, row, identity);
      let result: WorktreeCheck;
      if (request.kind === "create") {
        requireMatch(head === row.base);
        result = { state: "captured", identity };
      } else {
        reason = "status";
        const status = () => worktreeStatus(git, identity, row.branch, head, operations, signal);
        const snapshot = { workerId: row.workerId, revision: request.revision, identity, branch: row.branch, head, index, status: await status() };
        reason = "changed";
        if (request.kind === "recheck") requireMatch(isDeepStrictEqual(snapshot, request.snapshot));
        requireMatch(isDeepStrictEqual(snapshot.status, await status()));
        result = { state: "verified", snapshot };
      }
      reason = "changed";
      requireMatch(await gitIdentity(git, row, identity) === head);
      signal.throwIfAborted();
      requireMatch(isDeepStrictEqual(row, candidate(deps, owner, request)) && isDeepStrictEqual(disk, diskState(deps, row)));
      return result;
    }, signal);
  } catch {
    return { state: "unknown", reason };
  }
}
