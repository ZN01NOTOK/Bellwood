import { registerReview } from "./review-registration.ts";
import { observedGit } from "./observed-git.ts";
import type { BoundLaunch } from "../worker-exit.ts";
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { WorkspaceProbe } from "../../shared/ledger.ts";
import { GIT_MAX_BUFFER_BYTES, GIT_PROBE_TIMEOUT_MS, GIT_TIMEOUT_MS, RESOURCES_SAMPLE_PATHS_MAX, WORKTREE_INSPECTION_MAX_BYTES } from "../../shared/limits.ts";
import { findExecutable } from "../../shared/paths.ts";
import { firstEnvKey, normalizePathForComparison, renameWithWindowsRetry, resolveSpawn } from "../platform/index.ts";

/** A repo's core.fsmonitor can point at a script that git runs while reading the index, so untrusted repos are listed with it disabled and without optional locks. */
export const GIT_READONLY_ARGS: readonly string[] = ["-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];
export const GIT_READONLY_ENV: Readonly<Record<string, string>> = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };

export interface GitOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AddWorktreeOptions extends GitOptions {
  freshReview?: boolean;
  launch?: BoundLaunch;
  repoFolder: string;
  worktreePath: string;
  branch: string | null;
  base?: string;
  prepareDir?: (worktreePath: string) => Promise<void> | void;
}

export interface AddWorktreeResult {
  created: boolean;
  baseCommit: string;
  reviewIdentity?: string;
}

export type GitErrorKind =
  | "git_missing"
  | "timeout"
  | "git_failed"
  | "not_a_repo"
  | "branch_taken"
  | "path_taken";

export class GitError extends Error {
  readonly kind: GitErrorKind;
  constructor(kind: GitErrorKind, message: string) {
    super(message);
    this.name = "GitError";
    this.kind = kind;
  }
}

export interface GitRun {
  code: number;
  stdout: string;
  stderr: string;
}

function preferGitForWindowsMingw(foundPath: string): string {
  const match = /^(.*)[\\/]cmd[\\/]git\.exe$/i.exec(foundPath);
  if (!match) return foundPath;
  const mingwCandidate = join(match[1]!, "mingw64", "bin", "git.exe");
  return existsSync(mingwCandidate) ? mingwCandidate : foundPath;
}

function resolveGitInvocation(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { file: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (process.platform !== "win32") {
    return { file: "git", args: [...args] };
  }
  const pathKey = firstEnvKey(env, "PATH");
  const envPath = pathKey ? env[pathKey] : undefined;
  const pathExtKey = firstEnvKey(env, "PATHEXT");
  const pathExt = pathExtKey ? env[pathExtKey] : undefined;
  const found = findExecutable("git", envPath, [], { platform: "win32", pathExt });
  if (found === null) {
    return { file: "git", args: [...args] };
  }
  const upgraded = preferGitForWindowsMingw(found);
  const spawned = resolveSpawn({ program: upgraded, args, env }, "win32");
  return {
    file: spawned.file,
    args: spawned.args,
    windowsVerbatimArguments: spawned.options.windowsVerbatimArguments,
  };
}

/** Non-zero exits are returned for the caller to judge; only a missing git binary or a timeout throws. */
export function runGit(
  folder: string,
  args: string[],
  timeoutMs: number,
  extraEnv: Record<string, string> = {},
  stdin?: string,
  signal?: AbortSignal,
  isolated = false,
  launch?: BoundLaunch,
): Promise<GitRun> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const prefixArgs =
      process.platform === "win32"
        ? ["-c", "core.longpaths=true", "-C", folder]
        : ["-C", folder];
    const fullEnv: NodeJS.ProcessEnv = { ...process.env };
    if (isolated) {
      for (const key of Object.keys(fullEnv)) if (/^GIT_/iu.test(key)) delete fullEnv[key];
      Object.assign(fullEnv, {
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull, GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "", GIT_NO_REPLACE_OBJECTS: "1",
      });
    }
    Object.assign(fullEnv, { GIT_TERMINAL_PROMPT: "0" }, extraEnv);
    const invocation = resolveGitInvocation([...prefixArgs, ...args], fullEnv);
    if (launch) return resolvePromise(observedGit(launch, invocation.file, invocation.args, fullEnv, timeoutMs,
      isolated ? WORKTREE_INSPECTION_MAX_BYTES : GIT_MAX_BUFFER_BYTES, stdin, signal));
    const child = execFile(
      invocation.file,
      invocation.args,
      {
        timeout: timeoutMs,
        signal,
        ...(process.platform === "win32"
          ? { windowsHide: true, windowsVerbatimArguments: invocation.windowsVerbatimArguments }
          : { killSignal: "SIGKILL" as const }),
        maxBuffer: isolated ? WORKTREE_INSPECTION_MAX_BYTES : GIT_MAX_BUFFER_BYTES,
        encoding: "utf8",
        env: fullEnv,
      },
      (error, stdout, stderr) => {
        if (!error) return resolvePromise({ code: 0, stdout, stderr });
        const err = error as NodeJS.ErrnoException & { killed?: boolean };
        if (err.name === "AbortError") {
          // A cancelled checkout may still be writing when execFile reports the abort.
          const reason = signal?.aborted && err.code === "ABORT_ERR" ? signal.reason : err;
          if (isolated && child.pid && child.exitCode === null && child.signalCode === null) child.once("close", () => reject(reason));
          else reject(reason);
          return;
        }
        if (err.killed) return reject(new GitError("timeout", `git 超过 ${Math.round(timeoutMs / 1000)} 秒没有结束，已中止（git ${args.join(" ")}）。`));
        if (err.code === "ENOENT") return reject(new GitError("git_missing", "找不到 git 程序，请先安装 git，并确认它在 PATH 里。"));
        if (typeof err.code === "number") return resolvePromise({ code: err.code, stdout, stderr });
        reject(new GitError("git_failed", `git 没能运行：${err.message}`));
      },
    );
    if (stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdin);
    }
  });
}

export function failedGit(what: string, run: GitRun): GitError {
  const detail = run.stderr.trim() || run.stdout.trim() || `退出码 ${run.code}`;
  return new GitError("git_failed", `${what} 失败：${detail}`);
}

/**
 * Precondition: optional caller GitOptions and optional daemon/runner shutdown AbortSignal.
 * Postcondition: returns GitOptions with timeoutMs defaulting to GIT_TIMEOUT_MS (preserving any explicit caller timeoutMs) and signal combining caller and shutdown signals so either aborts in-flight background git commands.
 */
export function backgroundGitOptions(options?: GitOptions, shutdownSignal?: AbortSignal): GitOptions {
  const signal = options?.signal && shutdownSignal ? AbortSignal.any([options.signal, shutdownSignal]) : options?.signal ?? shutdownSignal;
  return { timeoutMs: options?.timeoutMs ?? GIT_TIMEOUT_MS, signal };
}

/**
 * Precondition: folder is a path passed to git -C and args are git subcommand arguments.
 * Postcondition: runs git with background lock-avoidance and auto-maintenance-disabled args (core.fsmonitor=false, gc.auto=0, maintenance.auto=false) and env (GIT_OPTIONAL_LOCKS=0, GIT_TERMINAL_PROMPT=0, LC_ALL=C); when options.signal is already aborted or aborts mid-flight, kills the child process immediately and rejects with an AbortError rather than GitError("timeout").
 */
export function runGitBackground(
  folder: string,
  args: readonly string[],
  options: GitOptions & { extraEnv?: Readonly<Record<string, string>>; stdin?: string; isolated?: boolean } = {},
): Promise<GitRun> {
  return runGit(folder, [...GIT_READONLY_ARGS, ...args], options.timeoutMs ?? GIT_TIMEOUT_MS, { ...options.extraEnv, ...GIT_READONLY_ENV, LC_ALL: "C" }, options.stdin, options.signal, options.isolated);
}

/**
 * Precondition: folder is a filesystem path and run came from a git invocation executed with LC_ALL=C.
 * Postcondition: returns true only when folder exists as a directory, has no .git entry (file, directory, or symlink), and git exited 128 reporting repository discovery failure; missing folders, corrupt .git directories, and broken .git files return false.
 */
export function isPlainNonGitDirectory(folder: string, run: Pick<GitRun, "code" | "stderr">): boolean {
  if (run.code !== 128 || !/^fatal: not a git repository\b/m.test(run.stderr)) return false;
  try {
    return statSync(folder).isDirectory() && lstatSync(join(folder, ".git"), { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

const failed = failedGit;

export async function isRepoWithCommit(folder: string, options: GitOptions & { metadataOnly?: boolean } = {}): Promise<boolean> {
  const args = ["rev-parse", "--verify", "--quiet", "HEAD"];
  const run = options.metadataOnly
    ? await runGitBackground(folder, args, { ...options, isolated: true })
    : await runGit(folder, args, options.timeoutMs ?? GIT_TIMEOUT_MS, { LC_ALL: "C" });
  if (run.code === 0) return true;
  if (run.code === 1 && run.stderr.trim() === "") return false;
  if (options.metadataOnly ? isPlainNonGitDirectory(folder, run) : run.code === 128 && /not a git repository/i.test(run.stderr)) return false;
  throw failed("git rev-parse", run);
}

export async function hasUncommittedChanges(folder: string, options: GitOptions & { launch?: BoundLaunch } = {}): Promise<boolean> {
  const run = await runGit(folder, ["--no-optional-locks", "status", "--porcelain"], options.timeoutMs ?? GIT_TIMEOUT_MS,
    undefined, undefined, options.signal, false, options.launch);
  if (run.code !== 0) throw failed("git status", run);
  return run.stdout.trim().length > 0;
}

export async function probeWorkspace(folder: string, options: GitOptions & { metadataOnly?: boolean } = {}): Promise<WorkspaceProbe> {
  const timeoutMs = options.timeoutMs ?? GIT_PROBE_TIMEOUT_MS;
  try {
    const isRepo = await isRepoWithCommit(folder, { ...options, timeoutMs });
    const dirty = !isRepo ? false : options.metadataOnly ? null : await hasUncommittedChanges(folder, { timeoutMs });
    return { kind: "ok", isRepoWithCommit: isRepo, hasUncommittedChanges: dirty };
  } catch (error) {
    return { kind: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}

/** git locks a worktree with this reason during add (builtin/worktree.c); if it is still locked, a previous add was killed and left a partial checkout. add runs with LC_ALL=C so the text is not translated. */
const INITIALIZING_LOCK = "initializing";

export async function rejectReviewFilters(folder: string, signal?: AbortSignal) {
  const run = await runGitBackground(folder, ["config", "--name-only", "--get-regexp", "^filter\\..*\\.(smudge|process|clean)$"],
    { isolated: true, timeoutMs: GIT_PROBE_TIMEOUT_MS, signal });
  if (run.code === 1 && !run.stdout && !run.stderr) return;
  throw new GitError("git_failed", "独立审查无法安全运行仓库配置的 Git filter（包括本地 LFS 过滤器），已停止检出或核对");
}

export async function addWorktree(options: AddWorktreeOptions): Promise<AddWorktreeResult> {
  const { repoFolder, worktreePath, branch, base = "HEAD" } = options;
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const git = (args: string[], env?: Record<string, string>) =>
    runGit(repoFolder, args, timeoutMs, env, undefined, options.launch || options.freshReview ? options.signal : undefined, !!options.freshReview, options.launch);

  const baseRun = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}^{commit}`]);
  if (baseRun.code !== 0) throw new GitError("git_failed", `${repoFolder} 里找不到基准“${base}”（要是仓库里的一个提交）。`);
  const baseCommit = baseRun.stdout.trim();

  const listRun = await git(["-c", "core.quotePath=false", "worktree", "list", "--porcelain"]);
  if (listRun.code !== 0) throw failed("git worktree list", listRun);
  let existing = findWorktree(parseWorktreeList(listRun.stdout), worktreePath);
  if (options.freshReview && (existing || lstatSync(worktreePath, { throwIfNoEntry: false }))) {
    throw new GitError("path_taken", "审查目录已存在，无法确认归属");
  }
  if (options.freshReview) {
    return registerReview(options, baseCommit, async (cwd, args, signal) => {
      const run = await runGit(cwd, [...GIT_READONLY_ARGS, "-c", `core.hooksPath=${devNull}`, ...args],
        timeoutMs, { LC_ALL: "C" }, undefined, signal, true);
      if (run.code !== 0) throw failed("git " + args[0], run);
      return run.stdout;
    }, rejectReviewFilters);
  }
  if (existing && options.launch) throw new GitError("path_taken", "无法确认原工作树已停稳。");
  if (existing?.locked === INITIALIZING_LOCK) {
    // A locked worktree needs two -f flags to be removed.
    const removeRun = await git(["worktree", "remove", "-f", "-f", existing.path]);
    if (removeRun.code !== 0) throw failed("git worktree remove（清掉没建完的 worktree）", removeRun);
    if (branch !== null && existing.branch === `refs/heads/${branch}`) {
      const deleteRun = await git(["branch", "-D", branch]);
      if (deleteRun.code !== 0) throw failed("git branch -D（清掉没建完的 worktree 的分支）", deleteRun);
    }
    existing = undefined;
  }
  if (existing) {
    const want = branch === null ? null : `refs/heads/${branch}`;
    if (existing.branch !== want) {
      const now = existing.branch ? existing.branch.replace(/^refs\/heads\//, "") : "（没有分支）";
      throw new GitError("path_taken", `${worktreePath} 已经是分支 ${now} 的 worktree，不是 ${branch ?? "detached"}。`);
    }
    if (branch === null) {
      const head = await resolveCommit(existing.path, "HEAD", { timeoutMs });
      return { created: false, baseCommit: head ?? baseCommit };
    }
    const mergeBase = await git(["merge-base", `refs/heads/${branch}`, baseCommit]);
    return { created: false, baseCommit: mergeBase.code === 0 ? mergeBase.stdout.trim() : baseCommit };
  }

  if (branch !== null) {
    const branchRun = await git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    if (branchRun.code === 0) throw new GitError("branch_taken", `分支 ${branch} 已经存在（可能是别的 Worker 占着），没法再建。`);
  }

  if (options.launch && !options.launch.valid()) throw new GitError("git_failed", "工作树启动已取消。");
  await options.prepareDir?.(worktreePath);

  const checkout = branch === null ? ["--detach", worktreePath, baseCommit] : ["-b", branch, worktreePath, baseCommit];
  const addRun = await git(["worktree", "add", ...checkout], { LC_ALL: "C" });
  if (addRun.code !== 0) throw failed("git worktree add", addRun);
  return { created: true, baseCommit };
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  locked: string | null;
}

export function parseWorktreeList(output: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  for (const block of output.replace(/\r\n/g, "\n").split(/\n\s*\n/)) {
    let path: string | null = null;
    let branch: string | null = null;
    let locked: string | null = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
      else if (line.startsWith("branch ")) branch = line.slice("branch ".length);
      else if (line === "locked" || line.startsWith("locked ")) locked = line.slice("locked".length).trim();
    }
    if (path !== null) entries.push({ path, branch, locked });
  }
  return entries;
}

/** git records real paths (macOS /var is /private/var), so both sides are compared after realpath. */
function findWorktree(entries: WorktreeEntry[], worktreePath: string): WorktreeEntry | undefined {
  const target = normalizePathForComparison(realpathLoose(worktreePath));
  return entries.find((entry) => normalizePathForComparison(realpathLoose(entry.path)) === target);
}

/** realpath of a path that does not exist yet resolves its nearest existing parent. */
export function realpathLoose(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(realpathLoose(parent), basename(absolute));
  }
}

export const MAIN_TARGET_REFS = [
  "refs/remotes/origin/main",
  "refs/heads/main",
  "refs/remotes/origin/master",
  "refs/heads/master",
] as const;

export async function isBranchMergedToMain(
  repoFolder: string,
  branch: string,
  baseCommit: string | null,
  options: GitOptions = {},
): Promise<boolean> {
  if (baseCommit === null) return false;
  const branchRef = `refs/heads/${branch}`;
  const refsRun = await runGitBackground(repoFolder, ["for-each-ref", "--format=%(refname) %(objectname)", branchRef, ...MAIN_TARGET_REFS], options);
  if (refsRun.code !== 0) throw failed("git for-each-ref", refsRun);

  let branchCommit: string | null = null;
  const targetCommits = new Set<string>();
  for (const line of refsRun.stdout.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const space = trimmed.lastIndexOf(" ");
    if (space <= 0) continue;
    const ref = trimmed.slice(0, space);
    const sha = trimmed.slice(space + 1);
    if (ref === branchRef) branchCommit = sha;
    else targetCommits.add(sha);
  }
  if (branchCommit === null || branchCommit === baseCommit) return false;

  return isCommitMergedIntoTargets(repoFolder, branchCommit, targetCommits, options);
}

export type WorktreeRemovalProbe =
  | {
      kind: "ok";
      isRepoWithCommit: boolean;
      hasContent: boolean;
      onBranch: boolean;
      head: string | null;
      /** Mid-operation states leave HEAD and the work tree inconsistent, so the directory is never deleted. */
      inProgress: boolean;
      uncommittedCount: number;
      untrackedCount: number;
      samplePaths: string[];
    }
  | { kind: "failed"; error: string; timedOut?: boolean };

const MISSING_TRACKED_FILE = "1 .D N... ";

export const IN_PROGRESS_GIT_PATHS = [
  "rebase-merge",
  "rebase-apply",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "sequencer",
  "BISECT_LOG",
] as const;

export function parsePorcelainV2Path(line: string, nulTerminated = false): string | null {
  if (line.startsWith("? ")) return line.slice(2) || null;
  if (line.startsWith("1 ")) return parsePorcelainV2OrdinaryPath(line);
  if (line.startsWith("2 ")) {
    const tab = nulTerminated ? -1 : line.indexOf("\t");
    const head = tab === -1 ? line : line.slice(0, tab);
    let pos = 0;
    for (let i = 0; i < 9; i++) {
      pos = head.indexOf(" ", pos);
      if (pos === -1) return null;
      pos++;
    }
    return pos < head.length ? head.slice(pos) : null;
  }
  if (line.startsWith("u ")) {
    let pos = 0;
    for (let i = 0; i < 10; i++) {
      pos = line.indexOf(" ", pos);
      if (pos === -1) return null;
      pos++;
    }
    return pos < line.length ? line.slice(pos) : null;
  }
  return null;
}

export async function probeWorktreeForRemoval(worktreePath: string, options: GitOptions = {}): Promise<WorktreeRemovalProbe> {
  options = { ...options, timeoutMs: options.timeoutMs ?? GIT_PROBE_TIMEOUT_MS };
  try {
    const run = await runGitBackground(worktreePath, ["-c", "core.quotePath=false", "status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=none"], options);
    if (run.code === 128 && /not a git repository/i.test(run.stderr)) {
      return {
        kind: "ok",
        isRepoWithCommit: false,
        hasContent: true,
        onBranch: false,
        head: null,
        inProgress: false,
        uncommittedCount: 0,
        untrackedCount: 0,
        samplePaths: [],
      };
    }
    if (run.code !== 0) throw failed("git status", run);
    let hasCommit = true;
    let onBranch = false;
    let hasContent = false;
    let head: string | null = null;
    let uncommittedCount = 0;
    let untrackedCount = 0;
    const samplePaths: string[] = [];
    for (const line of run.stdout.split("\n")) {
      if (line === "") continue;
      if (line === "# branch.oid (initial)") hasCommit = false;
      else if (line.startsWith("# branch.oid ")) head = line.slice("# branch.oid ".length);
      else if (line.startsWith("# branch.head ")) onBranch = line !== "# branch.head (detached)";
      else if (!line.startsWith("# ") && !line.startsWith(MISSING_TRACKED_FILE)) {
        hasContent = true;
        if (line.startsWith("? ")) untrackedCount++;
        else uncommittedCount++;
        if (samplePaths.length < RESOURCES_SAMPLE_PATHS_MAX) {
          const p = parsePorcelainV2Path(line);
          if (p !== null && !samplePaths.includes(p)) samplePaths.push(p);
        }
      }
    }
    const inProgress = await hasOperationInProgress(worktreePath, options);
    return {
      kind: "ok",
      isRepoWithCommit: hasCommit,
      hasContent,
      onBranch,
      head: hasCommit ? head : null,
      inProgress,
      uncommittedCount,
      untrackedCount,
      samplePaths,
    };
  } catch (error) {
    options.signal?.throwIfAborted();
    return { kind: "failed", ...(error instanceof GitError && error.kind === "timeout" ? { timedOut: true } : {}), error: error instanceof Error ? error.message : String(error) };
  }
}

async function hasOperationInProgress(worktreePath: string, options: GitOptions): Promise<boolean> {
  const args = ["rev-parse", "--path-format=absolute"];
  for (const name of IN_PROGRESS_GIT_PATHS) args.push("--git-path", name);
  const run = await runGitBackground(worktreePath, args, options);
  if (run.code !== 0) throw failed("git rev-parse --git-path", run);
  return run.stdout
    .split("\n")
    .map((line) => line.trim())
    .some((path) => path !== "" && existsSync(path));
}

export async function resolveCommit(folder: string, ref: string, options: GitOptions = {}): Promise<string | null> {
  if (ref.trim() === "" || ref.startsWith("-")) return null;
  const run = await runGitBackground(folder, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { ...options, timeoutMs: options.timeoutMs ?? GIT_PROBE_TIMEOUT_MS });
  if (run.code === 0) {
    const sha = run.stdout.trim();
    return sha === "" ? null : sha;
  }
  if ((run.code === 1 || run.code === 128) && run.stderr.trim() === "") return null;
  if (run.code === 128 && /not a git repository/i.test(run.stderr)) return null;
  throw failed("git rev-parse", run);
}

export async function isCommitMergedToMain(repoFolder: string, commit: string, options: GitOptions = {}): Promise<boolean> {
  const refsRun = await runGitBackground(repoFolder, ["for-each-ref", "--format=%(objectname)", ...MAIN_TARGET_REFS], options);
  if (refsRun.code !== 0) throw failed("git for-each-ref", refsRun);
  const targets = new Set(refsRun.stdout.split("\n").map((line) => line.trim()).filter(Boolean));
  return isCommitMergedIntoTargets(repoFolder, commit, targets, options);
}

export async function isCommitMergedIntoTargets(repoFolder: string, commit: string, targets: Iterable<string>, options?: GitOptions): Promise<boolean> {
  for (const target of targets) {
    if (target === commit) return true;
    const ancRun = await runGitBackground(repoFolder, ["merge-base", "--is-ancestor", commit, target], options);
    if (ancRun.code === 0) return true;
    if (ancRun.code !== 1) throw failed("git merge-base --is-ancestor", ancRun);
  }
  return false;
}

/** Commits on a detached HEAD would vanish with the worktree, so unreachable ones get a branch first. */
export async function pinDetachedHead(repoFolder: string, head: string, label: string, options: GitOptions = {}): Promise<string | null> {
  const containing = await runGitBackground(repoFolder, ["for-each-ref", "--contains", head, "--count=1", "--format=%(refname)", "refs/heads", ...MAIN_TARGET_REFS], options);
  if (containing.code !== 0) throw failed("git for-each-ref --contains", containing);
  if (containing.stdout.trim() !== "") return null;
  const name = `hub/detached-${label}-${head.slice(0, 8)}`;
  const created = await runGitBackground(repoFolder, ["branch", "--", name, head], options);
  if (created.code !== 0) {
    // A previous run created the branch and then failed later; the branch already on this commit counts as success.
    if ((await resolveCommit(repoFolder, `refs/heads/${name}`, options)) !== head) throw failed("git branch", created);
  }
  return name;
}

export type WorktreeLink = "linked" | "orphan";

/** Checks only the filesystem because git refuses to run once .git is gone. */
export function inspectWorktreeLink(worktreePath: string): WorktreeLink {
  const dotGit = join(worktreePath, ".git");
  let stat;
  try {
    stat = lstatSync(dotGit);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "orphan" : "linked";
  }
  if (!stat.isFile()) return "linked";
  let text: string;
  try {
    text = readFileSync(dotGit, "utf8");
  } catch {
    return "linked";
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (match === null) return "linked";
  const target = isAbsolute(match[1]!) ? match[1]! : resolve(worktreePath, match[1]!);
  return existsSync(join(target, "HEAD")) ? "linked" : "orphan";
}

export type OrphanContentProbe = { kind: "ok"; hasContent: boolean; samplePaths?: string[]; dirtyCount?: number } | { kind: "failed"; error: string; timedOut?: boolean };

export interface ProbeOrphanOptions extends GitOptions {
  /** After the branch is deleted and main moves on, untouched files in an orphan dir still match the base commit, so it is included to avoid false positives. */
  baseCommit?: string | null;
  includeSamples?: boolean;
}

const ORPHAN_PATHSPEC_CHUNK = 500;
const ORPHAN_HISTORY_COMMIT_LIMIT = 16;

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

async function hasCheckoutRemnant(repoFolder: string, dir: string, commits: readonly string[], options: GitOptions): Promise<boolean> {
  for (const commit of commits) {
    const run = await runGitBackground(repoFolder, ["ls-tree", "-z", "--name-only", commit], options);
    if (run.code !== 0) throw failed("git ls-tree", run);
    if (run.stdout.split("\0").some((name) => name !== "" && lstatExists(join(dir, name)))) return true;
  }
  return false;
}

function parsePorcelainV2OrdinaryPath(record: string): string | null {
  let pos = 0;
  for (let i = 0; i < 8; i++) {
    pos = record.indexOf(" ", pos);
    if (pos === -1) return null;
    pos++;
  }
  return pos < record.length ? record.slice(pos) : null;
}

export async function gitCommonDir(repoFolder: string, options: GitOptions): Promise<string> {
  const common = await runGitBackground(repoFolder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], options);
  if (common.code !== 0) throw failed("git rev-parse --git-common-dir", common);
  return common.stdout.replace(/\r?\n$/, "");
}

export async function probeOrphanContent(
  repoFolder: string,
  orphanPath: string,
  ref: string | null,
  options: ProbeOrphanOptions = {},
): Promise<OrphanContentProbe> {
  options = { ...options, timeoutMs: options.timeoutMs ?? GIT_PROBE_TIMEOUT_MS };
  let tmp: string | null = null;
  try {
    const gitDir = await gitCommonDir(repoFolder, options);

    const commits: string[] = [];
    const seenCommits = new Set<string>();
    const addCommit = (sha: string | null) => {
      if (sha !== null && sha !== "" && !seenCommits.has(sha)) {
        seenCommits.add(sha);
        commits.push(sha);
      }
    };

    if (ref !== null) {
      const resolvedRef = await resolveCommit(repoFolder, ref, options);
      if (resolvedRef === null) throw new GitError("git_failed", `git read-tree 失败：找不到基准引用 ${ref}`);
      addCommit(resolvedRef);
    }

    const mainRefsRun = await runGitBackground(repoFolder, ["for-each-ref", "--format=%(objectname)", ...MAIN_TARGET_REFS], options);
    if (mainRefsRun.code !== 0) throw failed("git for-each-ref", mainRefsRun);
    const mainCommits: string[] = [];
    for (const line of mainRefsRun.stdout.split("\n")) {
      const sha = line.trim();
      if (sha !== "" && !mainCommits.includes(sha)) mainCommits.push(sha);
    }
    const repoHead = await resolveCommit(repoFolder, "HEAD", options);
    if (repoHead !== null && !mainCommits.includes(repoHead)) mainCommits.push(repoHead);
    for (const sha of mainCommits) addCommit(sha);

    const resolvedBase = options.baseCommit ? await resolveCommit(repoFolder, options.baseCommit, options) : null;
    addCommit(resolvedBase);

    if (commits.length > 0 && !(await hasCheckoutRemnant(repoFolder, orphanPath, commits, options))) {
      return { kind: "ok", hasContent: false };
    }

    tmp = await mkdtemp(join(tmpdir(), "agent-hub-orphan-"));
    const env = { GIT_DIR: gitDir, GIT_WORK_TREE: orphanPath, GIT_INDEX_FILE: join(tmp, "index") };

    const checkAgainst = async (commit: string | null, filterPaths: string[] | null): Promise<{ unknownFormat: boolean; paths: string[] }> => {
      if (commit !== null) {
        const read = await runGitBackground(orphanPath, ["read-tree", commit], { ...options, extraEnv: env });
        if (read.code !== 0) throw failed("git read-tree", read);
        const lsIgnores = await runGitBackground(orphanPath, ["ls-files", "-z", "--", ".gitignore", ":(glob)**/.gitignore"], { ...options, extraEnv: env });
        if (lsIgnores.code !== 0) throw failed("git ls-files", lsIgnores);
        const missingIgnores = lsIgnores.stdout
          .split("\0")
          .filter((relPath) => relPath !== "" && !lstatExists(join(orphanPath, relPath)));
        if (missingIgnores.length > 0) {
          const skip = await runGitBackground(orphanPath, ["update-index", "--skip-worktree", "-z", "--stdin"], { ...options, extraEnv: env, stdin: `${missingIgnores.join("\0")}\0` });
          if (skip.code !== 0) throw failed("git update-index", skip);
        }
      }

      const chunks: Array<string[] | null> = [];
      if (filterPaths === null) {
        chunks.push(null);
      } else {
        for (let i = 0; i < filterPaths.length; i += ORPHAN_PATHSPEC_CHUNK) {
          chunks.push(filterPaths.slice(i, i + ORPHAN_PATHSPEC_CHUNK));
        }
      }

      const remaining: string[] = [];
      const seenPaths = new Set<string>();
      for (const chunk of chunks) {
        const status = await runGitBackground(orphanPath, [
            ...(chunk === null ? [] : ["--literal-pathspecs"]),
            "status",
            "--porcelain=v2",
            "-z",
            "--no-renames",
            "--untracked-files=normal",
            "--ignore-submodules=none",
            ...(chunk === null ? [] : ["--", ...chunk]),
          ], { ...options, extraEnv: env });
        if (status.code !== 0) throw failed("git status", status);
        for (const record of status.stdout.split("\0")) {
          if (record === "" || record === "? .git") continue;
          if (record.startsWith("? ")) {
            const p = record.slice(2);
            if (!seenPaths.has(p)) {
              seenPaths.add(p);
              remaining.push(p);
            }
            continue;
          }
          // Tracked files only compare the work tree against the index (second XY character).
          if (record.startsWith("1 ")) {
            if (record[3] === "." || record[3] === "D") continue;
            const p = parsePorcelainV2OrdinaryPath(record);
            if (p === null) return { unknownFormat: true, paths: [] };
            if (!seenPaths.has(p)) {
              seenPaths.add(p);
              remaining.push(p);
            }
            continue;
          }
          return { unknownFormat: true, paths: [] };
        }
      }
      return { unknownFormat: false, paths: remaining };
    };

    const ok = (hasContent: boolean, paths: string[] = []): OrphanContentProbe =>
      options.includeSamples
        ? { kind: "ok", hasContent, samplePaths: paths.slice(0, RESOURCES_SAMPLE_PATHS_MAX), dirtyCount: hasContent ? Math.max(1, paths.length) : 0 }
        : { kind: "ok", hasContent };

    if (commits.length === 0) {
      const res = await checkAgainst(null, null);
      return ok(res.unknownFormat || res.paths.length > 0, res.paths);
    }

    let suspectPaths: string[] | null = null;
    for (const commit of commits) {
      const res = await checkAgainst(commit, suspectPaths);
      if (res.unknownFormat) return ok(true);
      suspectPaths = res.paths;
      if (suspectPaths.length === 0) return ok(false);
    }

    if (
      suspectPaths !== null &&
      suspectPaths.length > 0 &&
      resolvedBase !== null &&
      mainCommits.length > 0 &&
      suspectPaths.length <= ORPHAN_PATHSPEC_CHUNK
    ) {
      const revRun = await runGitBackground(repoFolder, [
          "--literal-pathspecs",
          "rev-list",
          `--max-count=${ORPHAN_HISTORY_COMMIT_LIMIT}`,
          `^${resolvedBase}`,
          ...mainCommits,
          "--",
          ...suspectPaths,
        ], options);
      if (revRun.code === 0) {
        for (const rawSha of revRun.stdout.split("\n")) {
          const sha = rawSha.trim();
          if (sha === "" || seenCommits.has(sha)) continue;
          seenCommits.add(sha);
          const res = await checkAgainst(sha, suspectPaths);
          if (res.unknownFormat) return ok(true);
          suspectPaths = res.paths;
          if (suspectPaths.length === 0) return ok(false);
        }
      }
    }

    return ok(true, suspectPaths ?? []);
  } catch (error) {
    options.signal?.throwIfAborted();
    return { kind: "failed", ...(error instanceof GitError && error.kind === "timeout" ? { timedOut: true } : {}), error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (tmp !== null) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

const LOCKED_MOVE_ERROR = /cannot move a locked working tree/i;
const SUBMODULE_MOVE_ERROR = /working trees containing submodules cannot be moved or removed/i;

async function inspectRegisteredWorktree(repoFolder: string, worktreePath: string, options: GitOptions): Promise<WorktreeEntry | undefined> {
  const listRun = await runGitBackground(repoFolder, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"], options);
  if (listRun.code !== 0) return undefined;
  return findWorktree(parseWorktreeList(listRun.stdout), worktreePath);
}

export async function moveWorktree(repoFolder: string, worktreePath: string, intoDir: string, options: GitOptions = {}): Promise<void> {
  let run = await runGitBackground(repoFolder, ["worktree", "move", worktreePath, intoDir], options);
  if (run.code === 0) return;

  if (LOCKED_MOVE_ERROR.test(run.stderr)) {
    const entry = await inspectRegisteredWorktree(repoFolder, worktreePath, options);
    if (entry?.locked === INITIALIZING_LOCK) {
      const unlock = await runGitBackground(repoFolder, ["worktree", "unlock", entry.path], options);
      if (unlock.code !== 0) throw failed("git worktree unlock", unlock);
      run = await runGitBackground(repoFolder, ["worktree", "move", worktreePath, intoDir], options);
      if (run.code === 0) return;
    }
  }

  if (SUBMODULE_MOVE_ERROR.test(run.stderr)) {
    const entry = await inspectRegisteredWorktree(repoFolder, worktreePath, options);
    if (entry === undefined || (entry.locked !== null && entry.locked !== INITIALIZING_LOCK)) {
      throw failed("git worktree move", run);
    }
    if (entry.locked === INITIALIZING_LOCK) {
      const unlock = await runGitBackground(repoFolder, ["worktree", "unlock", entry.path], options);
      if (unlock.code !== 0) throw failed("git worktree unlock", unlock);
    }
    options.signal?.throwIfAborted();
    // git worktree move refuses worktrees with initialized submodules; moving the directory lets subsequent prune drop the registration.
    await renameWithWindowsRetry(worktreePath, join(intoDir, basename(worktreePath)));
    return;
  }

  throw failed("git worktree move", run);
}

export async function pruneWorktrees(repoFolder: string, options: GitOptions = {}): Promise<void> {
  const run = await runGitBackground(repoFolder, ["worktree", "prune"], options);
  if (run.code !== 0 && !isPlainNonGitDirectory(repoFolder, run)) throw failed("git worktree prune", run);
}

export interface DiffFileStat {
  file: string;
  /** git prints "-" for binary files. */
  added: number | null;
  deleted: number | null;
}

export function parseDiffNumstatZ(stdout: string): DiffFileStat[] {
  const out: DiffFileStat[] = [];
  for (const record of stdout.split("\0")) {
    if (record === "") continue;
    const firstTab = record.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = record.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const rawAdd = record.slice(0, firstTab);
    const rawDel = record.slice(firstTab + 1, secondTab);
    const file = record.slice(secondTab + 1);
    if (file === "") continue;
    const added = rawAdd === "-" ? null : Number.parseInt(rawAdd, 10);
    const deleted = rawDel === "-" ? null : Number.parseInt(rawDel, 10);
    out.push({
      file,
      added: added !== null && Number.isFinite(added) ? added : null,
      deleted: deleted !== null && Number.isFinite(deleted) ? deleted : null,
    });
  }
  return out;
}

const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;

export async function isAncestorCommit(
  repoFolder: string,
  ancestor: string,
  descendant: string,
  options: GitOptions = {},
): Promise<boolean> {
  const a = ancestor.trim();
  const d = descendant.trim();
  if (!HEX_SHA_RE.test(a) || !HEX_SHA_RE.test(d)) return false;
  try {
    const run = await runGitBackground(repoFolder, ["merge-base", "--is-ancestor", a, d], {
      ...options,
      timeoutMs: options.timeoutMs ?? GIT_PROBE_TIMEOUT_MS,
    });
    return run.code === 0;
  } catch {
    return false;
  }
}

export async function probeUncommittedCount(worktreePath: string, options: GitOptions = {}): Promise<number> {
  if (options.signal?.aborted || worktreePath.trim() === "" || !existsSync(worktreePath)) return 0;
  try {
    const run = await runGitBackground(worktreePath, ["status", "--porcelain"], {
      ...options,
      timeoutMs: options.timeoutMs ?? GIT_PROBE_TIMEOUT_MS,
    });
    if (run.code !== 0) return 0;
    return run.stdout.split(/\r?\n/).filter((line) => line.length > 0).length;
  } catch {
    return 0;
  }
}

export async function probeDiffNumstat(
  repoFolder: string,
  branch: string,
  options: GitOptions & { baseCommit?: string | null; range?: { readonly from: string; readonly to: string } } = {},
): Promise<DiffFileStat[] | null> {
  options = { ...options, timeoutMs: options.timeoutMs ?? GIT_PROBE_TIMEOUT_MS };
  const ranges: string[] = [];
  if (options.range !== undefined) {
    const from = options.range.from.trim();
    const to = options.range.to.trim();
    if (!HEX_SHA_RE.test(from) || !HEX_SHA_RE.test(to)) return null;
    ranges.push(`${from}..${to}`);
  } else {
    const trimmed = branch.trim();
    if (trimmed === "" || trimmed.startsWith("-")) return null;
    ranges.push(`HEAD...${trimmed}`);
    if (options.baseCommit && HEX_SHA_RE.test(options.baseCommit)) {
      ranges.push(`${options.baseCommit}...${trimmed}`);
    }
  }
  for (const range of ranges) {
    try {
      const run = await runGitBackground(repoFolder, ["-c", "core.quotepath=false", "diff", "--numstat", "--no-renames", "-z", range, "--"], options);
      if (run.code === 0) return parseDiffNumstatZ(run.stdout);
    } catch {
      return null;
    }
  }
  return null;
}

export interface LocalBranchInfo {
  readonly name: string;
  readonly commit: string;
  readonly checkedOutPath: string | null;
}


