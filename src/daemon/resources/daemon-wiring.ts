// Invariant: wires daemon-level resource cleanup and inspection outside daemon.ts so startup and shutdown stay bounded and testable.
import { WORKTREE_CLEANUP_INTERVAL_MS } from "../../shared/limits.ts";
import { LOG_PREFIX } from "../../shared/names.ts";
import type { HubPaths } from "../../shared/paths.ts";
import { runRetentionRound } from "../db-retention.ts";
import type { FeishuOfflineInbox } from "../feishu/account-bot.ts";
import type { FeishuStore } from "../feishu/store.ts";
import { cleanupManagedFiles, setupLogPolicy } from "../file-cleanup.ts";
import type { MergeVerdictCache, RepoLock } from "../git/index.ts";
import type { SqliteLedger } from "../ledger/index.ts";
import type { ProcessLedger } from "../process-ledger.ts";
import { activeResourceSessions, type DaemonSessionScope } from "../session-tmp.ts";
import type { Db } from "../store/index.ts";
import type { WorktreeCleanup } from "../worktree-cleanup.ts";
import { createBranchCleanup } from "./branch-cleanup.ts";
import { createResourceDecisionsStore } from "./decisions.ts";
import { createResourceInspector, reapEndedSessionProcesses, type ProcessResourcePort, type ResourceInspector } from "./inspector.ts";
import type { SessionProcessReaper } from "./session-processes.ts";

export interface DaemonResourcesOptions {
  readonly db: Db;
  readonly paths: HubPaths;
  readonly ledger: SqliteLedger;
  readonly worktrees: WorktreeCleanup;
  readonly sessionScope: DaemonSessionScope;
  readonly sessionProcesses: SessionProcessReaper;
  readonly runningTriggerIds: () => ReadonlySet<number>;
  readonly processLedger: ProcessLedger;
  readonly feishuPosts: Pick<FeishuStore, "prunePosts">;
  readonly feishuOfflineInbox: Pick<FeishuOfflineInbox, "expire">;
  readonly uploadsDir: string;
  readonly sentFilesDir: string;
  readonly extraWorktreeRoots: () => readonly string[];
  readonly repoLock?: RepoLock;
  readonly mergeVerdicts?: MergeVerdictCache;
  readonly log: (line: string) => void;
}

export interface DaemonResourcesHandle {
  readonly inspector: ResourceInspector;
  /** Resolves once background runs have stopped touching the ledger, so the caller can close the database afterwards. */
  stop(): Promise<void>;
}

export function startDaemonResources(options: DaemonResourcesOptions): DaemonResourcesHandle {
  const { db, paths, ledger, worktrees, sessionScope, sessionProcesses, processLedger, feishuPosts, feishuOfflineInbox, uploadsDir, sentFilesDir, extraWorktreeRoots, log } = options;
  let stopped = false;
  const stopController = new AbortController();
  const background = new Set<Promise<void>>();
  const track = (label: string, run: () => Promise<unknown>) => {
    const task: Promise<void> = run()
      .then(() => undefined)
      .catch((error: unknown) => {
        if (!stopController.signal.aborted) log(`${LOG_PREFIX} ${label}出错：${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => background.delete(task));
    background.add(task);
    return task;
  };

  const activeSessionIds = () => activeResourceSessions(db);

  const decisions = createResourceDecisionsStore(db);
  const branches = createBranchCleanup({ repoLock: options.repoLock, mergeVerdicts: options.mergeVerdicts, ledger: ledger.branchOwners, log, signal: stopController.signal });

  const processes: ProcessResourcePort = {
    get trackedCount() {
      return processLedger.size;
    },
    listLeakedTaggedProcesses: () => sessionProcesses.listEnded(activeSessionIds(), options.runningTriggerIds()),
    reapTaggedProcess: (pid, tag) => sessionProcesses.reapOne(pid, tag),
  };

  const inspector = createResourceInspector({
    db,
    paths,
    extraWorktreeRoots,
    decisions,
    worktrees,
    branches,
    sessionTmp: sessionScope.tmp,
    sideChatMemory: sessionScope.sideChatMemory,
    processes,
    runDbRetention: async () => {
      const round = await runRetentionRound({
        ledger,
        db,
        feishuPosts,
        feishuOfflineInbox,
        log,
        isStopped: () => stopped,
      });
      return { rows: round.rows, pages: round.pages };
    },
    runFileCleanup: async () => {
      const stats = cleanupManagedFiles(
        {
          uploadsDir,
          sentFilesDir,
          setupLogsDir: paths.setupLogsDir,
          setupLogPolicy: setupLogPolicy(db),
        },
        log,
      );
      return { removedFiles: stats.removedFiles };
    },
    activeSessionIds,
  });

  let branchRun: Promise<void> | null = null;
  const runBranches = () => {
    if (stopped || branchRun !== null) return;
    branchRun = track("自动清理已合并分支", () => branches.runOnce()).finally(() => {
      branchRun = null;
    });
  };
  const timer = setInterval(runBranches, WORKTREE_CLEANUP_INTERVAL_MS);
  timer.unref?.();
  // Sessions that ended while the daemon was down never got their session.end reap.
  void track("回收已收工会话留下的进程", async () => {
    const kept = new Set(decisions.list().map((row) => `${row.kind}:${row.targetKey}`));
    const reaped = await reapEndedSessionProcesses(processes, kept, activeSessionIds(), stopController.signal);
    if (reaped > 0) log(`${LOG_PREFIX} 回收了 ${reaped} 个已收工会话留下的进程`);
  });

  return {
    inspector,
    async stop() {
      stopped = true;
      clearInterval(timer);
      stopController.abort();
      inspector.close();
      await Promise.all([...background]);
    },
  };
}
