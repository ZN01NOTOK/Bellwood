import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, type BigIntStats } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { WorkerId } from "../shared/domain.ts";
import type { HeldWorktreeResource } from "../shared/resources.ts";
import {
  LOG_PREFIX,
  LedgerRequestError,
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
  runGitBackground,
  probeWorktreeForRemoval,
  pruneWorktrees,
  resolveCommit,
  type GitOptions,
  type MergeVerdictCache,
  type RepoLock,
} from "./git/index.ts";
import { normalizedRepo } from "./git/repo-lock.ts";
import { failedGit } from "./git/git.ts";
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
import { discardWorktreeFor, inspectHeldWorktreesFor, sameCandidate, topLevelSample } from "./resources/worktree-hold.ts";

const TRASH_DIR = ".trash";
const TRASH_REPO_FILE = ".repo";
const OUT_OF_QUOTA = Symbol("out-of-quota");

export interface WorktreeCleanupLedger {
  readonly branchOwners: import("./resources/branch-cleanup.ts").BranchCleanupLedger;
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
  discardWorktree(workerId: WorkerId, options?: { targetKey?: string; deleteBranch?: boolean }): Promise<{ removedBytes: number }>;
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
    const realTarget = realpathSync.native(worktreePath);
    return matchingRoots.some((root) => isPathStrictlyInside(realpathSync.native(root), realTarget));
  } catch {
    return false;
  }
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

function candidateRoot(candidate: EndedWorktreeCandidate, roots: readonly string[]) {
  const root = roots.find((r) => isPathStrictlyInside(resolve(r), resolve(candidate.worktreePath)));
  if (root === undefined) throw new Error("不在任何 worktree 根目录下");
  return root;
}

function createTrashStage(candidate: EndedWorktreeCandidate, roots: readonly string[]) {
  const root = candidateRoot(candidate, roots);
  const trash = join(root, TRASH_DIR);
  mkdirSync(trash, { recursive: true });
  if (!isUnderWorktreesDir(trash, [root])) throw new Error(`${trash} 不是根目录下的真目录`);
  const stage = mkdtempSync(join(trash, `${candidate.workerId}-`));
  writeFileSync(join(stage, TRASH_REPO_FILE), candidate.repoFolder);
  return stage;
}

async function discardCandidate(
  candidate: EndedWorktreeCandidate, linked: boolean, expected: BigIntStats, roots: readonly string[], git: GitOptions,
): Promise<void> {
  // Restart sweeps everything in .trash, including incomplete stages. Verify outside it first.
  const pending = mkdtempSync(join(candidateRoot(candidate, roots), `.discard-${candidate.workerId}-`));
  const source = candidate.worktreePath;
  const moved = join(pending, basename(source));
  try {
    if (linked) await moveWorktree(candidate.repoFolder, source, pending, git);
    else renameSync(source, moved);
    const destination = join(createTrashStage(candidate, roots), "verified");
    const actual = lstatSync(moved, { bigint: true });
    // Rename changes ctime even when the directory contents are unchanged.
    if (!actual.isDirectory() || actual.dev !== expected.dev || actual.ino !== expected.ino ||
        actual.birthtimeNs !== expected.birthtimeNs || topLevelSample(pending, 2).length !== 1 ||
        (linked ? !lstatSync(join(moved, ".git")).isFile() : actual.mtimeNs !== expected.mtimeNs)) throw new Error("Workspace changed");
    renameSync(pending, destination);
  } catch (error) {
    try {
      rmdirSync(pending);
    } catch {
      throw new LedgerRequestError("conflict", `Could not verify deletion. Check files at ${pending} and refresh.`);
    }
    throw error;
  }
}

async function moveCandidateToTrash(
  candidate: EndedWorktreeCandidate, linked: boolean, roots: readonly string[], git: GitOptions,
): Promise<void> {
  const stage = createTrashStage(candidate, roots);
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
    await moveCandidateToTrash(candidate, await inspectWorktreeLink(candidate.worktreePath) !== "orphan", roots, git);
  } catch (error) {
    rethrowAbortOrTimeout(error, git.signal);
    log(`${LOG_PREFIX} 清理审查目录失败（${tag}）：${errorText(error)}${win32LockSuffix(candidate.worktreePath)}`);
    return false;
  }
  log(`${LOG_PREFIX} 已清理审查目录：${tag}`);
  return true;
}

interface CleanupRuntime {
  readonly ledger: WorktreeCleanupLedger;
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

async function stillEligible(rt: CleanupRuntime, candidate: EndedWorktreeCandidate, link: "linked" | "orphan") {
  if (await inspectWorktreeLink(candidate.worktreePath, candidate.repoFolder, rt.git) !== link) return false;
  return !rt.isStopped() && !rt.git.signal?.aborted && sameCandidate(candidate, rt.ledger.listEndedWorktreeWorkers()) &&
    rt.ledger.isWorkerCleanable(candidate.workerId) && isUnderWorktreesDir(candidate.worktreePath, rt.currentRoots());
}

async function cleanOrphanCandidate(
  rt: CleanupRuntime,
  candidate: Extract<EndedWorktreeCandidate, { review: false }>,
  snapshotFor: ReturnType<typeof roundSnapshots>,
): Promise<boolean> {
  const tag = `worker #${candidate.workerId}，${candidate.worktreePath}`;
  const expired = rt.now() - candidate.endedAt >= rt.retentionMs;
  try {
    if (topLevelSample(candidate.worktreePath, 1).length) {
      rt.logHoldOnce(candidate.workerId, "ENOTEMPTY", `${LOG_PREFIX} 保留失联 worktree（${tag}）：目录非空，请在 Resources 查看`);
      return false;
    }
    if (!expired) {
      const ref = "refs/heads/" + candidate.branch;
      const result = await runGitBackground(candidate.repoFolder, ["for-each-ref", "--format=%(refname) %(objectname)", ref], rt.git);
      if (result.code !== 0 || result.stderr.trim()) throw failedGit("git for-each-ref", result);
      if (result.stdout.trim()) {
        const [name, tip] = result.stdout.trim().split(" ");
        if (name !== ref || !tip || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tip)) return false;
        const snapshot = await snapshotFor(candidate.repoFolder);
        if (snapshot.branchCommits.get(candidate.branch) !== tip) return false;
        if (!await rt.mergeVerdicts.isCommitMerged(snapshot, tip, rt.git) &&
            !(await rt.mergeVerdicts.resolveBranchVerdict(snapshot, candidate.branch, candidate.baseCommit, rt.git)).merged) return false;
      }
    }
    if (!await stillEligible(rt, candidate, "orphan")) return false;
    rmdirSync(candidate.worktreePath);
  } catch (error) {
    rethrowAbortOrTimeout(error, rt.git.signal);
    const code = (error as NodeJS.ErrnoException).code;
    const reason = code === "ENOTEMPTY" || code === "EEXIST" ? "目录非空，请在 Resources 查看" : errorText(error);
    rt.logHoldOnce(candidate.workerId, code ?? "orphan_failed", `${LOG_PREFIX} 保留失联 worktree（${tag}）：${reason}`);
    return false;
  }
  try {
    createTrashStage(candidate, rt.currentRoots());
  } catch (error) {
    rt.log(`${LOG_PREFIX} 清理后写入 Git 登记清理标记失败（${tag}）：${errorText(error)}`);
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
  commonDirs: Map<string, string>,
): Promise<WorkerId | null | typeof OUT_OF_QUOTA> {
  if (rt.isStopped() || !isUnderWorktreesDir(candidate.worktreePath, rt.currentRoots()) || !rt.ledger.isWorkerCleanable(candidate.workerId)) return null;

  const link = await inspectWorktreeLink(candidate.worktreePath, candidate.repoFolder, rt.git, commonDirs);
  if (link === "unknown") {
    rt.logHoldOnce(candidate.workerId, "unknown", `${LOG_PREFIX} 无法确认 worktree 关联（worker #${candidate.workerId}）`);
    return null;
  }
  if (link === "orphan") {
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

  if (!await stillEligible(rt, candidate, "linked")) return null;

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
          if (rt.isStopped() || !isUnderWorktreesDir(candidate.worktreePath, rt.currentRoots()) || !rt.ledger.isWorkerCleanable(candidate.workerId)) {
            return false;
          }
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

  const emptyTrash = (timedOut = new Set<string>()) => emptyWorktreeTrash(currentRoots(), repoLock, git, log, timedOut);

  const rt: CleanupRuntime = {
    ledger,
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

  const listAllCandidates = (): EndedWorktreeCandidate[] | null => {
    try {
      return ledger.listEndedWorktreeWorkers();
    } catch (error) {
      log(`${LOG_PREFIX} 清理 worktree：读取候选失败：${errorText(error)}`);
      return null;
    }
  };

  const moveCandidatesToTrash = async (timedOut: Set<string>): Promise<WorkerId[]> => {
    const all = listAllCandidates();
    if (all === null || stopped) return [];
    const roots = currentRoots();
    const eligible = all.filter((c) => isUnderWorktreesDir(c.worktreePath, roots) && ledger.isWorkerCleanable(c.workerId));
    const ids = new Set(eligible.map((candidate) => candidate.workerId));
    for (const id of loggedHoldReason.keys()) if (!ids.has(id)) loggedHoldReason.delete(id);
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
    const commonDirs = new Map<string, string>();
    for (const candidate of rotateFromCursor(branchCandidates, cursor)) {
      if (stopped) return cleaned;
      const key = normalizedRepo(candidate.repoFolder);
      if (timedOut.has(key)) continue;
      let outcome;
      try {
        outcome = await repoLock.run(candidate.repoFolder, () => processBranchCandidate(rt, candidate, takeQuota, snapshotFor, commonDirs), git.signal);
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
    const all = listAllCandidates();
    if (all === null || stopped) return;
    const roots = currentRoots();
    const reviewCandidates = all.filter(
      (c): c is Extract<EndedWorktreeCandidate, { review: true }> =>
        c.review && isUnderWorktreesDir(c.worktreePath, roots) && ledger.isWorkerCleanable(c.workerId),
    );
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
    isWorkerCleanable: (workerId: WorkerId) => ledger.isWorkerCleanable(workerId),
    isManagedPath: (worktreePath: string) => isUnderWorktreesDir(worktreePath, currentRoots()),
    discard: (candidate: EndedWorktreeCandidate, linked: boolean, expected: BigIntStats) =>
      discardCandidate(candidate, linked, expected, currentRoots(), git),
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
