import { existsSync, lstatSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rename } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { WorkerId } from "../shared/domain.ts";
import type { HeldWorktreeResource } from "../shared/resources.ts";
import {
  LOG_PREFIX,
  WORKTREE_CLEANUP_BATCH_LIMIT,
  WORKTREE_CLEANUP_INTERVAL_MS,
  WORKTREE_RETENTION_MS,
} from "../shared/index.ts";
import {
  inspectWorktreeLink,
  createMergeVerdictCache,
  createRepoLock,
  backgroundGitOptions,
  GitError,
  moveWorktree,
  pinDetachedHead,
  probeOrphanContent,
  probeWorktreeForRemoval,
  pruneWorktrees,
  realpathLoose,
  resolveCommit,
  type GitOptions,
  type MergeVerdictCache,
  type RepoLock,
} from "./git/index.ts";
import { normalizedRepo } from "./git/repo-lock.ts";
import { roundSnapshots, type RepoMergeSnapshot } from "./git/merge-verdict-cache.ts";
import type { EndedWorktreeCandidate } from "./ledger/index.ts";
import {
  formatWin32LockHolders,
  isCrossPlatformAbsolutePath,
  isPathStrictlyInside,
  queryWin32WhoLocks,
  removeTreeWithRetry,
} from "./platform/index.ts";
import { discardWorktreeFor, inspectHeldWorktreesFor } from "./resources/worktree-hold.ts";

const TRASH_DIR = ".trash";
const TRASH_REPO_FILE = ".repo";
const OUT_OF_QUOTA = Symbol("out-of-quota");

export interface WorktreeCleanupLedger {
  listEndedWorktreeWorkers(): EndedWorktreeCandidate[];
  isWorkerCleanable(workerId: WorkerId): boolean;
}

export interface WorktreeCleanupOptions {
  ledger: WorktreeCleanupLedger;
  worktreesDir: string;
  extraWorktreeRoots?: () => readonly string[];
  log: (line: string) => void;
  now?: () => number;
  retentionMs?: number;
  batchLimit?: number;
  intervalMs?: number;
  git?: GitOptions;
  repoLock?: RepoLock;
  mergeVerdicts?: MergeVerdictCache;
}

export interface WorktreeCleanup {
  /** Concurrent callers share the round's result, including its rejection. */
  runOnce(): Promise<WorkerId[]>;
  /**
   * Precondition: none.
   * Postcondition: returns ended worktrees currently held by safety rules with structured reasons, sample paths, and disk bytes without deleting them.
   */
  inspectHeldWorktrees(): Promise<HeldWorktreeResource[]>;
  /**
   * Precondition: workerId belongs to an ended Worker whose worktree is strictly inside managed worktree roots and not active.
   * Postcondition: moves the worktree to .trash, removes it, prunes git metadata, optionally deletes its branch, and returns freed bytes.
   */
  discardWorktree(workerId: WorkerId, options?: { deleteBranch?: boolean }): Promise<{ removedBytes: number }>;
  stop(): Promise<void>;
}

export function isUnderWorktreesDir(worktreePath: string, worktreesDir: string | readonly string[]): boolean {
  if (!isCrossPlatformAbsolutePath(worktreePath)) return false;
  const roots = typeof worktreesDir === "string" ? [worktreesDir] : worktreesDir;
  if (roots.length === 0) return false;
  const resolvedTarget = resolve(worktreePath);
  const matchingRoots = roots.filter((root) => isPathStrictlyInside(resolve(root), resolvedTarget));
  if (matchingRoots.length === 0) return false;
  try {
    const stat = lstatSync(worktreePath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const realTarget = realpathLoose(worktreePath);
  return matchingRoots.some((root) => isPathStrictlyInside(realpathLoose(root), realTarget));
}

function rotateFromCursor(eligible: EndedWorktreeCandidate[], cursor: number): EndedWorktreeCandidate[] {
  const startIdx = eligible.findIndex((c) => c.workerId > cursor);
  const offset = startIdx === -1 ? 0 : startIdx;
  return [...eligible.slice(offset), ...eligible.slice(0, offset)];
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** On Windows a failed move usually means a process holds the directory, so report who. */
function win32LockSuffix(path: string): string {
  if (process.platform !== "win32") return "";
  const holders = formatWin32LockHolders(queryWin32WhoLocks(path));
  return holders === "" ? "" : `（占用进程：${holders}）`;
}

async function moveCandidateToTrash(
  candidate: EndedWorktreeCandidate,
  linked: boolean,
  roots: readonly string[],
  git?: GitOptions,
): Promise<void> {
  const root = roots.find((r) => isPathStrictlyInside(resolve(r), resolve(candidate.worktreePath)));
  if (root === undefined) throw new Error("不在任何 worktree 根目录下");
  const trash = join(root, TRASH_DIR);
  await mkdir(trash, { recursive: true });
  if (!isUnderWorktreesDir(trash, [root])) throw new Error(`${trash} 不是根目录下的真目录`);
  const stage = mkdtempSync(join(trash, `${candidate.workerId}-`));
  writeFileSync(join(stage, TRASH_REPO_FILE), candidate.repoFolder);
  if (linked) await moveWorktree(candidate.repoFolder, candidate.worktreePath, stage, git);
  else await rename(candidate.worktreePath, join(stage, basename(candidate.worktreePath)));
}

/** Delete the repo path file last so an interrupted run still knows which repo to prune. */
async function emptyWorktreeTrash(
  roots: readonly string[],
  repoLock: RepoLock,
  git: GitOptions,
  log: (line: string) => void,
  timedOutRepos: Set<string>,
): Promise<void> {
  const groups = new Map<string, { folder: string; stages: string[] }>();
  const { signal } = git;
  const report = (stage: string, error: unknown) => {
    if (!signal?.aborted) log(`${LOG_PREFIX} 删除待删的 worktree 目录失败，下轮再删（${stage}）：${errorText(error)}`);
  };
  for (const root of new Set(roots)) {
    const trash = join(root, TRASH_DIR);
    if (!isUnderWorktreesDir(trash, [root])) continue;
    for (const name of await readdir(trash).catch(() => [])) {
      if (signal?.aborted) return;
      const stage = join(trash, name);
      try {
        const repoFile = join(stage, TRASH_REPO_FILE);
        if (!lstatSync(stage).isDirectory() || !existsSync(repoFile)) {
          await removeTreeWithRetry(stage, { signal });
          continue;
        }
        const folder = readFileSync(repoFile, "utf8");
        const key = normalizedRepo(folder);
        const group = groups.get(key);
        if (group) group.stages.push(stage);
        else groups.set(key, { folder, stages: [stage] });
      } catch (error) {
        report(stage, error);
      }
    }
  }
  for (const [key, { folder, stages }] of groups) {
    if (timedOutRepos.has(key) || signal?.aborted) continue;
    try {
      await repoLock.run(folder, async () => {
        const emptied: string[] = [];
        for (const stage of stages) {
          if (!isUnderWorktreesDir(stage, roots)) continue;
          try {
            for (const entry of await readdir(stage)) {
              if (entry !== TRASH_REPO_FILE) await removeTreeWithRetry(join(stage, entry), { signal });
            }
            emptied.push(stage);
          } catch (error) { report(stage, error); }
        }
        if (emptied.length && folder && statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
          await pruneWorktrees(folder, git);
        }
        for (const stage of emptied) await removeTreeWithRetry(stage, { signal });
      }, signal);
    } catch (error) {
      report(folder, error);
    }
  }
}

async function linkedHead(path: string, snapshot: RepoMergeSnapshot, git: GitOptions): Promise<string | null> {
  try {
    const gitFile = join(path, ".git");
    const pointer = lstatSync(gitFile).isFile() && /^gitdir: (.+)$/.exec(readFileSync(gitFile, "utf8").trim());
    if (pointer) {
      const headPath = resolve(path, pointer[1]!, "HEAD");
      const head = lstatSync(headPath).isFile() ? readFileSync(headPath, "utf8").trim() : "";
      if (/^[a-f0-9]{40,64}$/.test(head)) return head;
      const branch = /^ref: refs\/heads\/(.+)$/.exec(head);
      const tip = branch && snapshot.branchCommits.get(branch[1]!);
      if (tip) return tip;
    }
  } catch { /* Git also supports a directory at .git. */ }
  return resolveCommit(path, "HEAD", git);
}

function rethrowAbortOrTimeout(error: unknown, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (error instanceof GitError && error.kind === "timeout") throw error;
}

async function cleanReview(candidate: Extract<EndedWorktreeCandidate, { review: true }>, roots: readonly string[], git: GitOptions, log: (line: string) => void): Promise<boolean> {
  const tag = `worker #${candidate.workerId}，${candidate.worktreePath}`;
  try {
    await moveCandidateToTrash(candidate, inspectWorktreeLink(candidate.worktreePath) !== "orphan", roots, git);
  } catch (error) {
    rethrowAbortOrTimeout(error, git.signal);
    log(`${LOG_PREFIX} 清理审查目录失败（${tag}）：${errorText(error)}${win32LockSuffix(candidate.worktreePath)}`);
    return false;
  }
  log(`${LOG_PREFIX} 已清理审查目录：${tag}`);
  return true;
}

export function createWorktreeCleanup(options: WorktreeCleanupOptions): WorktreeCleanup {
  const {
    ledger,
    worktreesDir,
    extraWorktreeRoots,
    log,
    now = () => Date.now(),
    retentionMs = WORKTREE_RETENTION_MS,
    batchLimit = WORKTREE_CLEANUP_BATCH_LIMIT,
    repoLock = createRepoLock(),
    mergeVerdicts = createMergeVerdictCache(),
  } = options;

  const currentRoots = (): string[] => [worktreesDir, ...(extraWorktreeRoots?.() ?? [])];
  const stopController = new AbortController();

  const git = backgroundGitOptions(options.git, stopController.signal);
  let cursor = 0;
  let running: Promise<WorkerId[]> | null = null;
  let stopped = false;
  const loggedHoldReason = new Map<WorkerId, string>();

  const logHoldOnce = (workerId: WorkerId, reason: string, line: string): void => {
    if (loggedHoldReason.get(workerId) === reason) return;
    loggedHoldReason.set(workerId, reason);
    log(line);
  };

  const moveToTrash = (candidate: EndedWorktreeCandidate, linked: boolean) =>
    moveCandidateToTrash(candidate, linked, currentRoots(), git);

  const emptyTrash = (timedOut = new Set<string>()) => emptyWorktreeTrash(currentRoots(), repoLock, git, log, timedOut);

  const cleanOrphan = async (candidate: Extract<EndedWorktreeCandidate, { review: false }>, snapshotFor: ReturnType<typeof roundSnapshots>): Promise<boolean> => {
    const tag = `worker #${candidate.workerId}，${candidate.worktreePath}`;
    const expired = now() - candidate.endedAt >= retentionMs;
    let tip: string | null;
    try {
      tip = await resolveCommit(candidate.repoFolder, `refs/heads/${candidate.branch}`, git);
      if (!expired && tip !== null) {
        const snapshot = await snapshotFor(candidate.repoFolder);
        const merged = await mergeVerdicts.isCommitMerged(snapshot, tip, git) ||
          (snapshot.branchCommits.get(candidate.branch) === tip && (await mergeVerdicts.resolveBranchVerdict(snapshot, candidate.branch, candidate.baseCommit, git)).merged);
        if (!merged) return false;
      }
    } catch (error) {
      rethrowAbortOrTimeout(error, git.signal);
      log(`${LOG_PREFIX} 清理孤儿 worktree 目录：检查分支合并状态失败（${tag}）：${errorText(error)}`);
      return false;
    }
    const content = await probeOrphanContent(candidate.repoFolder, candidate.worktreePath, tip, {
      ...git,
      baseCommit: candidate.baseCommit,
    });
    if (content.kind !== "ok") {
      if (content.timedOut) throw new GitError("timeout", content.error);
      logHoldOnce(candidate.workerId, "orphan_probe_failed", `${LOG_PREFIX} 清理孤儿 worktree 目录：检查内容失败（${tag}）：${content.error}`);
      return false;
    }
    if (content.hasContent) {
      logHoldOnce(candidate.workerId, "orphan_has_content", `${LOG_PREFIX} 清理孤儿 worktree 目录：目录里有没被忽略的文件，已交由资源面板处理（${tag}）`);
      return false;
    }
    // Re-check right before acting in case the Worker restarted.
    if (stopped || !isUnderWorktreesDir(candidate.worktreePath, currentRoots()) || !ledger.isWorkerCleanable(candidate.workerId)) return false;
    try {
      await moveToTrash(candidate, false);
    } catch (error) {
      rethrowAbortOrTimeout(error, git.signal);
      log(`${LOG_PREFIX} 清理孤儿 worktree 目录失败（${tag}）：${errorText(error)}`);
      return false;
    }
    loggedHoldReason.delete(candidate.workerId);
    log(`${LOG_PREFIX} 已清理孤儿 worktree 目录：worker #${candidate.workerId}（${candidate.worktreePath}）`);
    return true;
  };

  const doRunOnce = async (): Promise<WorkerId[]> => {
    if (stopped) return [];
    const timedOut = new Set<string>();
    const cleaned = await moveCandidatesToTrash(timedOut);
    await emptyTrash(timedOut);
    return cleaned;
  };

  const processCandidate = async (
    candidate: EndedWorktreeCandidate,
    takeQuota: () => boolean,
    snapshotFor: ReturnType<typeof roundSnapshots>,
  ): Promise<WorkerId | null | typeof OUT_OF_QUOTA> => {
    if (!isUnderWorktreesDir(candidate.worktreePath, currentRoots()) || !ledger.isWorkerCleanable(candidate.workerId)) return null;

    if (candidate.review) return (await cleanReview(candidate, currentRoots(), git, log)) ? candidate.workerId : null;

    if (inspectWorktreeLink(candidate.worktreePath) === "orphan") {
      if (!takeQuota()) return OUT_OF_QUOTA;
      return (await cleanOrphan(candidate, snapshotFor)) ? candidate.workerId : null;
    }

    const expired = now() - candidate.endedAt >= retentionMs;
    let branchSquashMerged = false;
    if (!expired) {
      let merged: boolean;
      try {
        const snapshot = await snapshotFor(candidate.repoFolder);
        const verdict = await mergeVerdicts.resolveBranchVerdict(snapshot, candidate.branch, candidate.baseCommit, git);
        branchSquashMerged = verdict.squashMerged;
        merged = verdict.merged;
        if (!merged) {
          const head = await linkedHead(candidate.worktreePath, snapshot, git);
          merged = head !== null && await mergeVerdicts.isCommitMerged(snapshot, head, git);
        }
      } catch (error) {
        rethrowAbortOrTimeout(error, git.signal);
        log(`${LOG_PREFIX} 清理 worktree：检查分支合并状态失败（worker #${candidate.workerId}）：${errorText(error)}`);
        return null;
      }
      if (!merged) return null;
    }
    if (!takeQuota()) return OUT_OF_QUOTA;

    // Never delete with uncommitted changes or an unfinished rebase, merge, cherry-pick or bisect, even after the PR merged.
    const probe = await probeWorktreeForRemoval(candidate.worktreePath, git);
    if (probe.kind !== "ok") {
      if (probe.timedOut) throw new GitError("timeout", probe.error);
      logHoldOnce(candidate.workerId, "probe_failed", `${LOG_PREFIX} 清理 worktree：检查状态失败（worker #${candidate.workerId}，${candidate.worktreePath}）：${probe.error}`);
      return null;
    }
    if (!probe.isRepoWithCommit || probe.hasContent || probe.inProgress || probe.head === null) return null;

    // Before the retention period ends, HEAD itself must be on main (or the squash-merged branch tip) in case the worktree switched to unmerged work.
    let pinned: string | null = null;
    if (!expired || !probe.onBranch) {
      try {
        const snapshot = await snapshotFor(candidate.repoFolder);
        const headMerged =
          (await mergeVerdicts.isCommitMerged(snapshot, probe.head, git)) ||
          (branchSquashMerged && probe.onBranch && probe.head === snapshot.branchCommits.get(candidate.branch));
        if (!headMerged) {
          if (!expired) return null;
          if (!probe.onBranch) {
            pinned = await pinDetachedHead(candidate.repoFolder, probe.head, String(candidate.workerId), git);
          }
        }
      } catch (error) {
        rethrowAbortOrTimeout(error, git.signal);
        log(`${LOG_PREFIX} 清理 worktree：保全 detached HEAD 失败（worker #${candidate.workerId}）：${errorText(error)}`);
        return null;
      }
    }

    if (stopped || !isUnderWorktreesDir(candidate.worktreePath, currentRoots()) || !ledger.isWorkerCleanable(candidate.workerId)) return null;

    try {
      await moveToTrash(candidate, true);
    } catch (error) {
      rethrowAbortOrTimeout(error, git.signal);
      log(`${LOG_PREFIX} 清理 worktree 失败（worker #${candidate.workerId}，${candidate.worktreePath}）：${errorText(error)}${win32LockSuffix(candidate.worktreePath)}`);
      return null;
    }
    loggedHoldReason.delete(candidate.workerId);
    log(
      `${LOG_PREFIX} 已自动清理 worktree：worker #${candidate.workerId}（${candidate.worktreePath}${pinned === null ? "" : `，detached HEAD 已保底到分支 ${pinned}`}）`,
    );
    return candidate.workerId;
  };

  const moveCandidatesToTrash = async (timedOut: Set<string>): Promise<WorkerId[]> => {
    let all: EndedWorktreeCandidate[];
    try {
      all = ledger.listEndedWorktreeWorkers();
    } catch (error) {
      log(`${LOG_PREFIX} 清理 worktree：读取候选失败：${errorText(error)}`);
      return [];
    }
    const roots = currentRoots();
    const eligible = all.filter((c) => isUnderWorktreesDir(c.worktreePath, roots) && ledger.isWorkerCleanable(c.workerId));
    if (eligible.length === 0) {
      cursor = 0;
      return [];
    }

    const cleaned: WorkerId[] = [];
    let quotaLeft = batchLimit;
    const takeQuota = (): boolean => quotaLeft-- > 0;

    const snapshotFor = roundSnapshots(mergeVerdicts, git);
    for (const candidate of rotateFromCursor(eligible, cursor)) {
      if (stopped) return cleaned;
      const key = normalizedRepo(candidate.repoFolder);
      if (timedOut.has(key)) continue;
      let outcome;
      try {
        outcome = await repoLock.run(candidate.repoFolder, () => processCandidate(candidate, takeQuota, snapshotFor), git.signal);
      } catch (error) {
        if (git.signal?.aborted) return cleaned;
        if (!(error instanceof GitError && error.kind === "timeout")) throw error;
        timedOut.add(key);
        log(`${LOG_PREFIX} 清理 worktree 超时（${candidate.repoFolder}）：${error.message}`);
        continue;
      }
      if (outcome === OUT_OF_QUOTA) return cleaned;
      cursor = candidate.workerId;
      if (outcome !== null) cleaned.push(outcome);
    }
    cursor = 0;
    return cleaned;
  };

  const runOnce = (): Promise<WorkerId[]> => {
    if (running !== null) return running;
    const task = doRunOnce().finally(() => {
      running = null;
    });
    running = task;
    return task;
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    stopController.abort();
    if (running !== null) {
      await running.catch(() => {});
    }
  };

  const holdDeps = {
    repoLock,
    mergeVerdicts,
    listEndedWorktreeWorkers: () => ledger.listEndedWorktreeWorkers(),
    isWorkerCleanable: (workerId: WorkerId) => ledger.isWorkerCleanable(workerId),
    isManagedPath: (worktreePath: string) => isUnderWorktreesDir(worktreePath, currentRoots()),
    moveToTrash,
    emptyTrash,
    now,
    retentionMs,
    git,
  };

  return {
    runOnce,
    inspectHeldWorktrees: () => inspectHeldWorktreesFor(holdDeps),
    discardWorktree: (workerId, opts) => discardWorktreeFor(workerId, holdDeps, opts),
    stop,
  };
}

/** Scheduled failures are reported through log so later intervals can run. */
export function startWorktreeCleanup(options: WorktreeCleanupOptions): WorktreeCleanup {
  const intervalMs = options.intervalMs ?? WORKTREE_CLEANUP_INTERVAL_MS;
  const cleanup = createWorktreeCleanup(options);
  let scheduledRoundPending = false;
  const runScheduled = (): void => {
    if (scheduledRoundPending) return;
    scheduledRoundPending = true;
    void cleanup.runOnce().finally(() => {
      scheduledRoundPending = false;
    }).catch((error: unknown) => {
      options.log(`${LOG_PREFIX} 后台清理 worktree 失败：${errorText(error)}`);
    });
  };
  runScheduled();
  const timer = setInterval(runScheduled, intervalMs);
  timer.unref?.();
  return {
    runOnce: () => cleanup.runOnce(),
    inspectHeldWorktrees: () => cleanup.inspectHeldWorktrees(),
    discardWorktree: (workerId, opts) => cleanup.discardWorktree(workerId, opts),
    stop: async () => {
      clearInterval(timer);
      await cleanup.stop();
    },
  };
}
