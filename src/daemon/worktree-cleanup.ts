import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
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
  renameWithWindowsRetry,
} from "./platform/index.ts";
import { graphWorktreeCheck, graphWorktreeOffline, type GraphWorktree } from "./resources/graph-worktrees.ts";
import { discardWorktreeFor, inspectHeldWorktreesFor } from "./resources/worktree-hold.ts";

const TRASH_DIR = ".trash";
const TRASH_REPO_FILE = ".repo";
const OUT_OF_QUOTA = Symbol("out-of-quota");

export interface WorktreeCleanupLedger {
  readonly branchOwners: import("./resources/branch-cleanup.ts").BranchCleanupLedger;
  listEndedWorktreeWorkers(): EndedWorktreeCandidate[];
  listGraphWorktrees(): GraphWorktree[];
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
   * Postcondition: schedules a coalesced background pass for cleanable review worktrees without waiting for the periodic interval; errors are logged and never reject.
   */
  scheduleReviewCleanup(): void;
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

function rotateFromCursor<T extends EndedWorktreeCandidate>(eligible: T[], cursor: number): T[] {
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
  try {
    if (linked) await moveWorktree(candidate.repoFolder, candidate.worktreePath, stage, git);
    else await renameWithWindowsRetry(candidate.worktreePath, join(stage, basename(candidate.worktreePath)));
  } catch (error) {
    // Only remove stage when nothing moved into it; partial moves keep .repo so the next round prunes git metadata.
    try {
      const entries = readdirSync(stage);
      if (entries.every((entry) => entry === TRASH_REPO_FILE)) await removeTreeWithRetry(stage, { signal: git?.signal });
    } catch {}
    throw error;
  }
}

/** Delete the repo path file last so an interrupted run still knows which repo to prune. */
async function emptyWorktreeTrash(
  roots: readonly string[],
  repoLock: RepoLock,
  git: GitOptions,
  log: (line: string) => void,
  timedOutRepos: Set<string>,
  pruneBlocked: (repoFolder: string) => boolean,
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
          if (pruneBlocked(folder)) return;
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

interface CleanupRuntime {
  /** Reads the ledger and the disk each time, so it is also the last check before a directory moves. */
  readonly mayRemove: (candidate: EndedWorktreeCandidate) => boolean;
  readonly currentRoots: () => string[];
  readonly log: (line: string) => void;
  readonly now: () => number;
  readonly retentionMs: number;
  readonly repoLock: RepoLock;
  readonly mergeVerdicts: MergeVerdictCache;
  readonly git: GitOptions;
  readonly isStopped: () => boolean;
  readonly logHoldOnce: (workerId: WorkerId, reason: string, line: string) => void;
  readonly clearHoldReason: (workerId: WorkerId) => void;
  readonly moveToTrash: (candidate: EndedWorktreeCandidate, linked: boolean) => Promise<void>;
}

async function cleanOrphanCandidate(
  rt: CleanupRuntime,
  candidate: Extract<EndedWorktreeCandidate, { review: false }>,
  snapshotFor: ReturnType<typeof roundSnapshots>,
): Promise<boolean> {
  const tag = `worker #${candidate.workerId}，${candidate.worktreePath}`;
  const expired = rt.now() - candidate.endedAt >= rt.retentionMs;
  let tip: string | null;
  try {
    tip = await resolveCommit(candidate.repoFolder, `refs/heads/${candidate.branch}`, rt.git);
    if (!expired && tip !== null) {
      const snapshot = await snapshotFor(candidate.repoFolder);
      const merged = await rt.mergeVerdicts.isCommitMerged(snapshot, tip, rt.git) ||
        (snapshot.branchCommits.get(candidate.branch) === tip && (await rt.mergeVerdicts.resolveBranchVerdict(snapshot, candidate.branch, candidate.baseCommit, rt.git)).merged);
      if (!merged) return false;
    }
  } catch (error) {
    rethrowAbortOrTimeout(error, rt.git.signal);
    rt.log(`${LOG_PREFIX} 清理孤儿 worktree 目录：检查分支合并状态失败（${tag}）：${errorText(error)}`);
    return false;
  }
  const content = await probeOrphanContent(candidate.repoFolder, candidate.worktreePath, tip, {
    ...rt.git,
    baseCommit: candidate.baseCommit,
  });
  if (content.kind !== "ok") {
    if (content.timedOut) throw new GitError("timeout", content.error);
    rt.logHoldOnce(candidate.workerId, "orphan_probe_failed", `${LOG_PREFIX} 清理孤儿 worktree 目录：检查内容失败（${tag}）：${content.error}`);
    return false;
  }
  if (content.hasContent) {
    rt.logHoldOnce(candidate.workerId, "orphan_has_content", `${LOG_PREFIX} 清理孤儿 worktree 目录：目录里有没被忽略的文件，已交由资源面板处理（${tag}）`);
    return false;
  }
  // Re-check right before acting in case the Worker restarted.
  if (!rt.mayRemove(candidate)) return false;
  try {
    await rt.moveToTrash(candidate, false);
  } catch (error) {
    rethrowAbortOrTimeout(error, rt.git.signal);
    rt.log(`${LOG_PREFIX} 清理孤儿 worktree 目录失败（${tag}）：${errorText(error)}`);
    return false;
  }
  rt.clearHoldReason(candidate.workerId);
  rt.log(`${LOG_PREFIX} 已清理孤儿 worktree 目录：worker #${candidate.workerId}（${candidate.worktreePath}）`);
  return true;
}

async function processBranchCandidate(
  rt: CleanupRuntime,
  candidate: Extract<EndedWorktreeCandidate, { review: false }>,
  takeQuota: () => boolean,
  snapshotFor: ReturnType<typeof roundSnapshots>,
): Promise<WorkerId | null | typeof OUT_OF_QUOTA> {
  if (!rt.mayRemove(candidate)) return null;

  if (inspectWorktreeLink(candidate.worktreePath) === "orphan") {
    if (!takeQuota()) return OUT_OF_QUOTA;
    return (await cleanOrphanCandidate(rt, candidate, snapshotFor)) ? candidate.workerId : null;
  }

  const expired = rt.now() - candidate.endedAt >= rt.retentionMs;
  let branchSquashMerged = false;
  if (!expired) {
    let merged: boolean;
    try {
      const snapshot = await snapshotFor(candidate.repoFolder);
      const verdict = await rt.mergeVerdicts.resolveBranchVerdict(snapshot, candidate.branch, candidate.baseCommit, rt.git);
      branchSquashMerged = verdict.squashMerged;
      merged = verdict.merged;
      if (!merged) {
        const head = await linkedHead(candidate.worktreePath, snapshot, rt.git);
        merged = head !== null && await rt.mergeVerdicts.isCommitMerged(snapshot, head, rt.git);
      }
    } catch (error) {
      rethrowAbortOrTimeout(error, rt.git.signal);
      rt.log(`${LOG_PREFIX} 清理 worktree：检查分支合并状态失败（worker #${candidate.workerId}）：${errorText(error)}`);
      return null;
    }
    if (!merged) return null;
  }
  if (!takeQuota()) return OUT_OF_QUOTA;

  // Never delete with uncommitted changes or an unfinished rebase, merge, cherry-pick or bisect, even after the PR merged.
  const probe = await probeWorktreeForRemoval(candidate.worktreePath, rt.git);
  if (probe.kind !== "ok") {
    if (probe.timedOut) throw new GitError("timeout", probe.error);
    rt.logHoldOnce(candidate.workerId, "probe_failed", `${LOG_PREFIX} 清理 worktree：检查状态失败（worker #${candidate.workerId}，${candidate.worktreePath}）：${probe.error}`);
    return null;
  }
  if (!probe.isRepoWithCommit || probe.hasContent || probe.inProgress || probe.head === null) return null;

  // Before the retention period ends, HEAD itself must be on main (or the squash-merged branch tip) in case the worktree switched to unmerged work.
  let pinned: string | null = null;
  if (!expired || !probe.onBranch) {
    try {
      const snapshot = await snapshotFor(candidate.repoFolder);
      const headMerged =
        (await rt.mergeVerdicts.isCommitMerged(snapshot, probe.head, rt.git)) ||
        (branchSquashMerged && probe.onBranch && probe.head === snapshot.branchCommits.get(candidate.branch));
      if (!headMerged) {
        if (!expired) return null;
        if (!probe.onBranch) {
          pinned = await pinDetachedHead(candidate.repoFolder, probe.head, String(candidate.workerId), rt.git);
        }
      }
    } catch (error) {
      rethrowAbortOrTimeout(error, rt.git.signal);
      rt.log(`${LOG_PREFIX} 清理 worktree：保全 detached HEAD 失败（worker #${candidate.workerId}）：${errorText(error)}`);
      return null;
    }
  }

  if (!rt.mayRemove(candidate)) return null;

  try {
    await rt.moveToTrash(candidate, true);
  } catch (error) {
    rethrowAbortOrTimeout(error, rt.git.signal);
    rt.log(`${LOG_PREFIX} 清理 worktree 失败（worker #${candidate.workerId}，${candidate.worktreePath}）：${errorText(error)}${win32LockSuffix(candidate.worktreePath)}`);
    return null;
  }
  rt.clearHoldReason(candidate.workerId);
  rt.log(
    `${LOG_PREFIX} 已自动清理 worktree：worker #${candidate.workerId}（${candidate.worktreePath}${pinned === null ? "" : `，detached HEAD 已保底到分支 ${pinned}`}）`,
  );
  return candidate.workerId;
}

async function moveReviewsToTrash(
  rt: CleanupRuntime,
  candidates: readonly Extract<EndedWorktreeCandidate, { review: true }>[],
  timedOut: Set<string>,
): Promise<WorkerId[]> {
  const cleaned: WorkerId[] = [];
  for (const candidate of candidates) {
    if (rt.isStopped()) return cleaned;
    const key = normalizedRepo(candidate.repoFolder);
    if (timedOut.has(key)) continue;
    let removed = false;
    try {
      removed = await rt.repoLock.run(
        candidate.repoFolder,
        async () => {
          if (!rt.mayRemove(candidate)) return false;
          return cleanReview(candidate, rt.currentRoots(), rt.git, rt.log);
        },
        rt.git.signal,
      );
    } catch (error) {
      if (rt.git.signal?.aborted) return cleaned;
      if (!(error instanceof GitError && error.kind === "timeout")) throw error;
      timedOut.add(key);
      rt.log(`${LOG_PREFIX} 清理 worktree 超时（${candidate.repoFolder}）：${error.message}`);
      continue;
    }
    if (removed) cleaned.push(candidate.workerId);
  }
  return cleaned;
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
  let fullRun: Promise<WorkerId[]> | null = null;
  let reviewDrain: Promise<void> | null = null;
  let reviewQueued = false;
  let stopped = false;
  const loggedHoldReason = new Map<WorkerId, string>();

  const moveToTrash = (candidate: EndedWorktreeCandidate, linked: boolean) =>
    moveCandidateToTrash(candidate, linked, currentRoots(), git);

  const pruneBlocked = (repoFolder: string) => graphWorktreeOffline(ledger.listGraphWorktrees(), repoFolder, currentRoots());
  const emptyTrash = (timedOut = new Set<string>()) => emptyWorktreeTrash(currentRoots(), repoLock, git, log, timedOut, pruneBlocked);

  let usedByGraph = graphWorktreeCheck(() => ledger.listGraphWorktrees());
  const mayRemove = ({ workerId, worktreePath }: EndedWorktreeCandidate): boolean =>
    !stopped && isUnderWorktreesDir(worktreePath, currentRoots()) && ledger.isWorkerCleanable(workerId) && !usedByGraph(worktreePath);

  const rt: CleanupRuntime = {
    mayRemove,
    currentRoots,
    log,
    now,
    retentionMs,
    repoLock,
    mergeVerdicts,
    git,
    isStopped: () => stopped,
    logHoldOnce: (workerId, reason, line) => {
      if (loggedHoldReason.get(workerId) === reason) return;
      loggedHoldReason.set(workerId, reason);
      log(line);
    },
    clearHoldReason: (workerId) => {
      loggedHoldReason.delete(workerId);
    },
    moveToTrash,
  };

  const listRemovable = (): EndedWorktreeCandidate[] | null => {
    // Paths are resolved again each round because a link or mount can change between rounds.
    usedByGraph = graphWorktreeCheck(() => ledger.listGraphWorktrees());
    try {
      return ledger.listEndedWorktreeWorkers().filter(mayRemove);
    } catch (error) {
      log(`${LOG_PREFIX} 清理 worktree：读取候选失败：${errorText(error)}`);
      return null;
    }
  };

  const moveCandidatesToTrash = async (timedOut: Set<string>): Promise<WorkerId[]> => {
    const eligible = listRemovable();
    if (eligible === null || stopped) return [];
    if (eligible.length === 0) {
      cursor = 0;
      return [];
    }

    // Clean review directories before quota-limited branch worktrees so held branches cannot starve them.
    const reviewCandidates = eligible.filter((c): c is Extract<EndedWorktreeCandidate, { review: true }> => c.review);
    const branchCandidates = eligible.filter((c): c is Extract<EndedWorktreeCandidate, { review: false }> => !c.review);
    const cleaned = await moveReviewsToTrash(rt, reviewCandidates, timedOut);
    if (stopped || branchCandidates.length === 0) {
      if (branchCandidates.length === 0) cursor = 0;
      return cleaned;
    }

    let quotaLeft = batchLimit;
    const takeQuota = (): boolean => quotaLeft-- > 0;
    const snapshotFor = roundSnapshots(mergeVerdicts, git);
    for (const candidate of rotateFromCursor(branchCandidates, cursor)) {
      if (stopped) return cleaned;
      const key = normalizedRepo(candidate.repoFolder);
      if (timedOut.has(key)) continue;
      let outcome;
      try {
        outcome = await repoLock.run(candidate.repoFolder, () => processBranchCandidate(rt, candidate, takeQuota, snapshotFor), git.signal);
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

  const doRunOnce = async (): Promise<WorkerId[]> => {
    if (stopped) return [];
    const timedOut = new Set<string>();
    const cleaned = await moveCandidatesToTrash(timedOut);
    await emptyTrash(timedOut);
    return cleaned;
  };

  const doCleanReviewsOnce = async (): Promise<void> => {
    if (stopped) return;
    const removable = listRemovable();
    if (removable === null || stopped) return;
    const reviewCandidates = removable.filter((c): c is Extract<EndedWorktreeCandidate, { review: true }> => c.review);
    if (reviewCandidates.length === 0) return;
    const timedOut = new Set<string>();
    await moveReviewsToTrash(rt, reviewCandidates, timedOut);
    if (!stopped) await emptyTrash(timedOut);
  };

  const yieldToMacrotask = (): Promise<void> =>
    new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));

  const startReviewDrain = (): void => {
    if (stopped || reviewDrain !== null || fullRun !== null || !reviewQueued) return;
    const task = (async () => {
      while (reviewQueued && !stopped && fullRun === null) {
        // Yield on every iteration so ActionExecutor marks worktree.create done and same-tick endings coalesce into one prune.
        await yieldToMacrotask();
        if (stopped || fullRun !== null || !reviewQueued) break;
        reviewQueued = false;
        await doCleanReviewsOnce();
      }
    })()
      .catch((error: unknown) => {
        if (!stopped && !stopController.signal.aborted) {
          log(`${LOG_PREFIX} 清理审查目录失败：${errorText(error)}`);
        }
      })
      .finally(() => {
        reviewDrain = null;
        if (reviewQueued && !stopped && fullRun === null) startReviewDrain();
      });
    reviewDrain = task;
  };

  const scheduleReviewCleanup = (): void => {
    if (stopped) return;
    reviewQueued = true;
    startReviewDrain();
  };

  const runOnce = (): Promise<WorkerId[]> => {
    if (fullRun !== null) return fullRun;
    const task = (async () => {
      if (reviewDrain !== null) await reviewDrain;
      if (stopped) return [];
      if (reviewQueued) {
        await yieldToMacrotask();
        if (stopped) return [];
      }
      reviewQueued = false;
      return await doRunOnce();
    })().finally(() => {
      fullRun = null;
      if (reviewQueued && !stopped) startReviewDrain();
    });
    fullRun = task;
    return task;
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    reviewQueued = false;
    stopController.abort();
    while (fullRun !== null || reviewDrain !== null) {
      if (fullRun !== null) await fullRun.catch(() => {});
      if (reviewDrain !== null) await reviewDrain.catch(() => {});
    }
  };

  const holdDeps = {
    branchOwners: ledger.branchOwners,
    repoLock,
    mergeVerdicts,
    listEndedWorktreeWorkers: () => ledger.listEndedWorktreeWorkers(),
    listGraphWorktrees: () => ledger.listGraphWorktrees(),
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
    scheduleReviewCleanup,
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
    scheduleReviewCleanup: () => cleanup.scheduleReviewCleanup(),
    inspectHeldWorktrees: () => cleanup.inspectHeldWorktrees(),
    discardWorktree: (workerId, opts) => cleanup.discardWorktree(workerId, opts),
    stop: async () => {
      clearInterval(timer);
      await cleanup.stop();
    },
  };
}
