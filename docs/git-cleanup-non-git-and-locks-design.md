# Non-git project branch pruning and background git cleanup hardening

> Snapshot: 2026-11-30 (commit `6d986a16`)

## Plan review and decisions

### Files to review

- [git-cleanup-non-git-and-locks-design.md](git-cleanup-non-git-and-locks-design.md): Full architectural diagnosis, candidate comparisons across all five root causes, cache/bounds math, function-size discipline, cross-platform unification, and verification plan.
- [README.md](README.md): Adds this design document to the documentation index checked by `src/docs-guard.test.ts`.
- [git.ts](../src/daemon/git/git.ts) and [index.ts](../src/daemon/git/index.ts): Adds `"not_a_repo"` to `GitErrorKind`, adds `signal?: AbortSignal` to `GitOptions`, tags probe timeouts with `timedOut?: boolean`, and declares `backgroundGitOptions`, `runGitBackground`, and `isPlainNonGitDirectory` skeletons.
- [repo-lock.ts](../src/daemon/git/repo-lock.ts): Declares `RepoLock` and `createRepoLock` to serialize background git cleanup and inspection per normalized repository path without blocking distinct repositories.
- [merge-verdict-cache.ts](../src/daemon/git/merge-verdict-cache.ts): Declares `MergeVerdictCache` and `createMergeVerdictCache` to share per-round repository ref snapshots and bounded commit-keyed LRU merge verdicts across worktree and branch cleanup.
- [worktree-cleanup.ts](../src/daemon/worktree-cleanup.ts), [branch-cleanup.ts](../src/daemon/resources/branch-cleanup.ts), [decisions.ts](../src/daemon/resources/decisions.ts), and [daemon-wiring.ts](../src/daemon/resources/daemon-wiring.ts): Adds `incompleteProjectIds` and `branchDecisionProjectId`, adds `PruneMissingOptions.preserve` to `pruneMissing`, and wires optional shared `repoLock` and `mergeVerdicts` dependencies.
- [git.test.ts](../src/daemon/git/git.test.ts), [repo-lock.test.ts](../src/daemon/git/repo-lock.test.ts), [merge-verdict-cache.test.ts](../src/daemon/git/merge-verdict-cache.test.ts), [decisions.test.ts](../src/daemon/resources/decisions.test.ts), [branch-cleanup.test.ts](../src/daemon/resources/branch-cleanup.test.ts), [inspector.test.ts](../src/daemon/resources/inspector.test.ts), [daemon-wiring.test.ts](../src/daemon/resources/daemon-wiring.test.ts), [worktree-cleanup.test.ts](../src/daemon/worktree-cleanup.test.ts), [cleanup-coordination.test.ts](../src/daemon/resources/cleanup-coordination.test.ts), and [worktree-cleanup-timeouts.test.ts](../src/daemon/worktree-cleanup-timeouts.test.ts): 22 runnable acceptance tests covering every quoted defect, edge case, and matching `REVIEW.md` rule.

### Project Manager plan review

This plan maps every quoted defect sentence in Section 1 (both the original 2026-11-29 inspection findings and the 2026-11-30 production timeout findings) to runnable acceptance tests in Section 8, covers every verification category in `docs/plan-standard.md` (with one-sentence explanations for non-applicable categories), compares genuinely structurally distinct designs in Section 3, and enforces the `<= 250` lines per `.ts` function limit via dedicated cohesive modules (`repo-lock.ts`, `merge-verdict-cache.ts`).

### Decisions needed

None. This change fixes daemon-internal resource pruning, background git flag/timeout defaults, merge-verdict caching, and per-repository concurrency serialization without changing user-visible UI contracts, storage schemas, or external interfaces.

## For Workers and reviewers

### 1. User goal

Original task report (verbatim):

> 原始现场事实（2026-11-29 原始数据巡检 #1919 核实 main 50c038f1）：
> 1. src/daemon/resources/daemon-wiring.ts:50-60、src/daemon/resources/branch-cleanup.ts:169-182,272-298、src/daemon/resources/inspector.ts:470：存在非 git 项目目录时，scanRepo 执行 git for-each-ref 报错（26h 44 次 fatal: not a git repository）并返回 null，将全局 branchInfo.complete 置为 false，使 inspector.ts 跳过把 "git_branch" 加入 scannedKinds，导致全局陈旧 git_branch 保留决策永远无法被 decisions.pruneMissing 裁剪。
> 2. src/daemon/git/git.ts:267-295,440-451,745-748、src/daemon/worktree-cleanup.ts:141-270：后台 worktree 清理调用的 isBranchMergedToMain、isCommitMergedToMain 与 pruneWorktrees 未传入与 branches.ts 一致的防锁与禁后台维护参数，26h 内在活跃仓库中触发 3 次 30s GIT_TIMEOUT_MS 超时（git merge-base --is-ancestor、git worktree prune）。

Additional 2026-11-30 production root causes added to Task Graph #214 (verbatim):

> 1. `src/daemon/worktree-cleanup.ts:257-275` 子进程风暴与判定无缓存：`moveCandidatesToTrash` 在 `takeQuota()` 之前对 3 天保留期内全部未合并已结束 Worker 逐个无缓存重跑 `isBranchMergedToMain` 与 `isBranchSquashMergedToMain`，每轮重复拉起大量 `git for-each-ref`、`git log --no-merges --name-only`（`commitsTouchingAll`）、`git check-attr --stdin -z merge`（`differingPathsMergeSafely`）与 `git diff-tree --raw`（`rawDiffTree`）并在活跃仓库触发多处 30s 超时；反观 `src/daemon/resources/branch-cleanup.ts` 已按仓库单次解析主干目标提交并维护有界 `BRANCH_VERDICT_CACHE_MAX` 合并判定缓存。需在方案中从根因消除重复探测与无缓存全量重算。
> 2. 同仓库并发清理与扫描争用：`src/daemon/daemon.ts:677-678`、`src/daemon/resources/daemon-wiring.ts:168` 与 `src/daemon/resources/inspector.ts:438-444`（含手动触发清理链路）对同一仓库并发执行 `worktrees` 与 `branches` 的 git 扫描与清理，导致 `deleteLocalBranch`（`git update-ref -d`）与密集 git 读取争抢引用锁和磁盘 I/O 触发 30s 超时。需在方案中消除同仓库后台 git 清理与扫描的并发互撞。
> 3. 后台清理误用 5s 交互探活超时：`src/daemon/worktree-cleanup.ts:278` 调用 `probeWorktreeForRemoval`（以及 `worktree-cleanup.ts` 内其他默认回退 `GIT_PROBE_TIMEOUT_MS = 5000` 的 git 探测调用）在未显式传入 `options.git?.timeoutMs` 时沿用 5s 交互级超时，导致后台清理在高负载下跑 `git status --porcelain=v2` 满 5s 即被中止（同时保留调用方显式传入自定义 `timeoutMs` 的测试可注入性）。

Intended outcome: Plain non-git project directories never log branch-scan errors or block `resource_decisions` pruning for git repositories, and a failure on one repository protects only that repository's `git_branch` decisions instead of blocking pruning globally. Background git cleanup and inspection share one unified background git runner (`runGitBackground` + `backgroundGitOptions` defaulting to 30s `GIT_TIMEOUT_MS`), one bounded commit-keyed `MergeVerdictCache` with per-repo ref snapshots, and one per-repository FIFO `RepoLock` preventing concurrent same-repo contention, while deduplicating `pruneWorktrees`, containing per-round timeouts per repo, and aborting hanging git children immediately on shutdown.

### 2. Current state and history

#### Design history

- **Worktree cleanup foundation (`ce9f83be`, `600067d6`, `80ff956b`).** Initial worktree cleanup called bare `runGit(repoFolder, args, timeoutMs)` in `isBranchMergedToMain`, `isCommitMergedToMain`, `pinDetachedHead`, `moveWorktree`, and `pruneWorktrees`, ran per-candidate merge checks uncached inside `moveCandidatesToTrash`, and invoked `pruneWorktrees` inside the per-stage `.trash` loop.
- **Partial read-probe hardening (`5e2b5182`, `33745e95`).** Later patches added `GIT_READONLY_ARGS` (`core.fsmonitor=false`, `gc.auto=0`) and `GIT_READONLY_ENV` (`GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`) to `probeWorktreeForRemoval`, `resolveCommit`, `probeOrphanContent`, and `probeDiffNumstat`, while setting their default timeout to interactive `GIT_PROBE_TIMEOUT_MS` (`5_000` ms) designed for `probeWorkspace` (`hub worker start`). Background callers in `worktree-cleanup.ts`, `worktree-hold.ts`, and `branch-cleanup.ts` passed `git: undefined` in production and silently inherited the 5s interactive timeout.
- **Squash-merge and managed branch cleanup (`6eaa4f24`, `12815bc8`, `e8c1d396`, `e3da4c13`, `f5621209`).** `branch-cleanup.ts` added per-repo `resolveMainTargetCommits` + `listBranchesMergedInto` plus a private `LRUCache` (`BRANCH_VERDICT_CACHE_MAX`), and a global boolean `complete` assuming every active `project_folders` row is a git repo. Meanwhile `worktree-cleanup.ts` was left calling uncached `isBranchMergedToMain` + `isBranchSquashMergedToMain` + `resolveCommit` + `isCommitMergedToMain` for every unexpired candidate on every round.
- **Independent timers and parallel inspection (`12815bc8`, `daemon.ts:677-678`, `daemon-wiring.ts:168`, `inspector.ts:438-444`).** `daemon.ts` starts `startWorktreeCleanup` and `startDaemonResources` back-to-back with identical `WORKTREE_CLEANUP_INTERVAL_MS` (1h) intervals, and `inspector.ts:438-444` launches `worktrees.inspectHeldWorktrees()` and `branches.inspect()` concurrently inside `Promise.all` with zero per-repository coordination.
- **Resulting patch stack.** Five closely coupled symptoms trace to four missing shared boundaries: repository scan classification, a unified background git runner/options policy, a shared commit-keyed merge-verdict cache, and a per-repository async serializer.

#### Core concepts

- **Active project main folders.** Owned by SQLite (`projects` and `project_folders` where `is_main = 1 AND removed_at IS NULL AND status = 'active'`). Non-git folders are valid projects and may gain or lose `.git` at runtime.
- **Repository scan outcome (missing concept).** Distinct outcomes are `scanned` (readable git repo, including empty `git init`), `not_git_repo` (existing plain directory with no `.git` entry and git exit 128), and `failed` (missing/unmounted path, non-directory, corrupt `.git/`, broken gitfile or dangling symlink, permission/timeout/per-branch verdict failure).
- **Background git invocation & timeout policy (missing concept).** `backgroundGitOptions` defaults `timeoutMs` to `GIT_TIMEOUT_MS` (`30_000` ms) while preserving explicit caller overrides and composing `AbortSignal`s; `runGitBackground` uniformly injects `GIT_READONLY_ARGS` (including `-c maintenance.auto=false`), `GIT_READONLY_ENV`, `LC_ALL=C`, and `AbortSignal` cancellation rejecting with `AbortError`.
- **Shared commit-keyed merge-verdict cache (missing concept).** `MergeVerdictCache` (`src/daemon/git/merge-verdict-cache.ts`) owns per-round repository ref snapshots (`snapshotRepo`) and a single `LRUCache` (`BRANCH_VERDICT_CACHE_MAX`) shared by `WorktreeCleanup`, `WorktreeHoldDeps`, and `BranchCleanup`, eliminating both uncached per-candidate storms in `worktree-cleanup.ts` and duplicated cache logic in `branch-cleanup.ts`.
- **Per-repository background serializer (missing concept).** `RepoLock` (`src/daemon/git/repo-lock.ts`) owns FIFO mutual exclusion per normalized repository realpath across worktree cleanup, branch cleanup, resource inspection, and explicit discard, while allowing distinct repositories to run concurrently and aborting queued waiters immediately on shutdown.

#### Verified evidence

- `[Measured]` **Non-git directory vs corrupt `.git` stderr under real Git 2.54.0.** Plain dir and empty `.git/` both exit `128` with identical stderr `fatal: not a git repository (or any of the parent directories): .git`; broken `.git` gitfile exits `128` with `fatal: not a git repository: (null)`; empty `git init` exits `0` with `""`. Proves `isPlainNonGitDirectory` must combine `statSync(folder).isDirectory()`, `lstatSync(join(folder, ".git"))` failing with `ENOENT`, and git exit `128` + stderr match.
- `[Measured]` **Global pruning block & latent fail-open bug.** Code trace across `daemon-wiring.ts:50-60`, `branch-cleanup.ts:169-216,275-342`, and `inspector.ts:468-472` confirms non-git folders force `complete = false` globally, and `branch-cleanup.ts:211-216` catches per-branch `verdictFor` errors without marking the repo incomplete.
- `[Measured]` **Missing lock/maintenance flags and redundant `pruneWorktrees`.** Grep of `runGit(` in `src/daemon/git/` shows `isBranchMergedToMain`, `isCommitMergedToMain`, `pinDetachedHead`, `moveWorktree`, `pruneWorktrees`, `isRepoWithCommit`, `hasUncommittedChanges`, and `deleteLocalBranch` omit `core.fsmonitor=false`, `gc.auto=0`, `maintenance.auto=false`, and `GIT_OPTIONAL_LOCKS=0`. `emptyWorktreeTrash` (`worktree-cleanup.ts:131-148`) invokes `pruneWorktrees` once per `.trash` stage instead of once per repo.
- `[Measured]` **Subprocess storm & uncached re-evaluation in `worktree-cleanup.ts`.** Tracing `worktree-cleanup.ts:257-275` and `worktree-cleanup.test.ts:693` shows each unexpired unmerged candidate triggers at least 7 git subprocesses even when `main` has not moved (`for-each-ref` x3, `merge-base` x3, `rev-parse HEAD` x1), and when `main` has advanced each candidate triggers full `isBranchSquashMergedToMain` (`diff-tree`, `config --get-regexp`, `check-attr`, `merge-tree`, `log --no-merges --name-only`, `for-each-ref --contains`, `rev-list --first-parent`, `rawDiffTree`) on every round before `takeQuota()`.
- `[Measured]` **Same-repository concurrency overlap.** `daemon.ts:677-678` starts `startWorktreeCleanup` and `startDaemonResources` (`daemon-wiring.ts:168`, same `WORKTREE_CLEANUP_INTERVAL_MS` timer) with no shared lock; `inspector.ts:438-444` executes `deps.worktrees.inspectHeldWorktrees()` and `deps.branches.inspect()` concurrently inside `Promise.all`.
- `[Measured]` **5s interactive timeout leak into background cleanup.** `probeWorktreeForRemoval` (`git.ts:373`), `resolveCommit` (`git.ts:450`), `probeOrphanContent` (`git.ts:566`), and `countCommitsAheadOfMain` (`branches.ts:359`) all default to `GIT_PROBE_TIMEOUT_MS` (`5_000` ms). Neither `createWorktreeCleanup` nor `createBranchCleanup` supplies a default `timeoutMs: GIT_TIMEOUT_MS` (`30_000` ms) when `options.git?.timeoutMs` is omitted.
- `[Inferred]` **Production 30s and 5s timeout triggers.** Active repositories running concurrent Workers alongside uncached per-candidate squash-merge storms, overlapping worktree/branch timers, unguarded `deleteLocalBranch` / `worktree prune` ref locks, and 5s `git status` probe caps saturate disk I/O and ref/index locks, producing both 5s status aborts and 30s `merge-base`/`diff-tree`/`log`/`check-attr`/`worktree prune`/`update-ref` timeouts.

### 3. Reference designs and approach comparison

#### Reference designs

1. **Git background-process contract ([Git manual: `GIT_OPTIONAL_LOCKS`](https://git-scm.com/docs/git#Documentation/git.txt-codeGITOPTIONALLOCKScode), [`git-config`](https://git-scm.com/docs/git-config)).** Defines `GIT_OPTIONAL_LOCKS=0`, `-c gc.auto=0`, `-c maintenance.auto=false`, and `-c core.fsmonitor=false` so background housekeeping never contends on optional locks or spawns maintenance daemons.
2. **Visual Studio Code Git extension ([`extensions/git/src/git.ts`](https://github.com/microsoft/vscode/blob/main/extensions/git/src/git.ts), `extensions/git/src/repository.ts`).** Centralizes background git execution with `GIT_OPTIONAL_LOCKS=0`, serializes mutating/heavy operations per repository via a per-repository operation queue (`OperationKind` / `sequentialize`), distinguishes non-git folders from repository errors, and isolates per-folder failures.
3. **Jujutsu (`jj`) repository discovery ([`cli/src/cli_util.rs`](https://github.com/jj-vcs/jj/blob/main/cli/src/cli_util.rs)).** Uses typed discovery outcomes (found, absent, open/corrupt error) instead of collapsing absence and corruption into one `null`.

#### Candidate designs for Problem 1 (Non-git directories and decision pruning)

| Candidate | Architecture | Trade-offs |
| --- | --- | --- |
| **1A. Global boolean patch** | Check `existsSync(join(repoFolder, ".git"))` to skip non-git folders while keeping a global `complete: boolean`. | Breaks monorepo subdirectories, risks misclassifying corrupt `.git/`, and still lets one unmounted repo block pruning globally. |
| **1B. Persist `is_git` in SQLite** | Add `project_folders.is_git` migration column and filter in `daemon-wiring.ts`. | **Split ownership** duplicating live filesystem state into SQLite, goes stale on `git init`/removal, requires migration, and still blocks global pruning on single-repo failure. |
| **1C. Typed repo classification + per-project `incompleteProjectIds` + scoped `pruneMissing` (Recommended — day-one design)** | `isPlainNonGitDirectory` + `GitError("not_a_repo")`; `branch-cleanup.ts` tracks `scanned | not_git_repo | failed` (including per-branch verdict failures and multi-project shared folders), exposes `incompleteProjectIds` and `branchDecisionProjectId`; `decisions.pruneMissing` accepts `options.preserve`. | Fixes both non-git noise and global all-or-nothing pruning at their true boundaries, supports live `git init` and monorepo subdirectories, fails closed on corrupt `.git/` and malformed keys, zero migrations. |

#### Candidate designs for Problem 2 (Background git flags, trash prune dedupe, timeout containment, abort)

| Candidate | Architecture | Trade-offs |
| --- | --- | --- |
| **2A. Per-callsite flag patch** | Spread `GIT_READONLY_ARGS` / `GIT_READONLY_ENV` only on the three reported functions. | Leaves two invocation patterns, misses `maintenance.auto=false` and sibling helpers, keeps per-stage `pruneWorktrees` and cascading timeouts, and leaves `stop()` unable to abort hanging git children. |
| **2B. Unified `runGitBackground` + deduplicated `emptyWorktreeTrash` + per-round `timedOutRepos` + `AbortSignal` (Recommended — day-one design)** | Extend `GIT_READONLY_ARGS` with `-c maintenance.auto=false`, route all background git helpers through `runGitBackground` (rejecting with `AbortError` on signal abort), deduplicate `pruneWorktrees` per unique repo in `emptyWorktreeTrash`, and short-circuit remaining candidates/prune for a repo once it times out in the current round. | Permanent single policy for background git flags/env/abort, reduces `worktree prune` up to 10x per batch, caps busy-repo timeout impact to 1 per round without affecting sibling repos. |

#### Candidate designs for Problem 3 (Worktree subprocess storm and uncached merge verdicts)

| Candidate | Architecture | Trade-offs |
| --- | --- | --- |
| **3A. Cap candidates or add a separate private LRU in `worktree-cleanup.ts`** | Apply `takeQuota()` before merge checks or add a second ad-hoc `LRUCache` inside `worktree-cleanup.ts`. | Putting `takeQuota()` before merge checks regresses the existing invariant (`worktree-cleanup.test.ts:733`: 29 stuck unmerged candidates must not starve a freshly merged candidate). A second private cache violates **two ways to do one task** and duplicates `branch-cleanup.ts`'s logic. |
| **3B. Shared `MergeVerdictCache` (`src/daemon/git/merge-verdict-cache.ts`) with per-round `RepoMergeSnapshot` and linked-worktree HEAD fast path (Recommended — day-one design)** | Extract one bounded commit-keyed `MergeVerdictCache` (`LRUCache`, `max = BRANCH_VERDICT_CACHE_MAX`) shared by `WorktreeCleanup`, `WorktreeHoldDeps`, and `BranchCleanup`. Each round takes one `snapshotRepo` per repository (1 `for-each-ref` + 1 `for-each-ref --merged` per distinct target) and resolves linked-worktree `HEAD` from `<gitdir>/HEAD` against `snapshot.branchCommits` (falling back to `resolveCommit`), reusing cached squash-merge and commit-ancestry verdicts whenever `(repo, commit, targetsKey)` is unchanged. | Eliminates repeat subprocess storms (`O(1)` repo-level git calls on steady-state rounds regardless of candidate count), preserves the 29-stuck-candidate fairness invariant, shares cached verdicts between worktree and branch cleanup, invalidates immediately when `main` or a branch moves, and shrinks `createBranchCleanup` / keeps `createWorktreeCleanup` `<= 250` lines. |

#### Candidate designs for Problem 4 (Same-repository concurrent cleanup and scan contention)

| Candidate | Architecture | Trade-offs |
| --- | --- | --- |
| **4A. Stagger timers only** | Offset `daemon-wiring.ts:168` `setInterval` by 15–30 minutes relative to `startWorktreeCleanup`. | Does not stop `inspector.ts:438-444` (`Promise.all` of `inspectHeldWorktrees` and `branches.inspect`), manual **Refresh** / **Run cleanup** / **Discard**, or slow hourly runs from colliding on the same repository. |
| **4B. Global single mutex across all repositories** | Serialize every worktree and branch operation across all projects through one global lock. | Unnecessarily blocks healthy Repo B whenever busy Repo A is slow or timing out, undermining multi-repo isolation. |
| **4C. Per-repository FIFO `RepoLock` (`src/daemon/git/repo-lock.ts`) shared via `daemon.ts` (Recommended — day-one design)** | Keyed by `normalizePathForComparison(realpathLoose(repoFolder))`, shared across `startWorktreeCleanup`, `startDaemonResources` (`BranchCleanup`), `inspectHeldWorktrees`, and `discard*`. Serializes same-repo git operations FIFO, allows distinct repos to run concurrently, aborts queued waiters immediately on `AbortSignal`, and deletes idle map entries on drain. | Eliminates all same-repo overlap (timers, startup, `inspector.inspect`, `runCleanup`, `discard*`) with zero cross-repo head-of-line blocking, zero deadlocks (no nested locks), and bounded zero-idle memory. |

#### Candidate designs for Problem 5 (Background cleanup 5s interactive probe timeout)

| Candidate | Architecture | Trade-offs |
| --- | --- | --- |
| **5A. Raise `GIT_PROBE_TIMEOUT_MS` globally from 5s to 30s** | Change `GIT_PROBE_TIMEOUT_MS` in `src/shared/limits.ts` to `30_000`. | Breaks interactive latency budgets (`VENDOR_RECHECK_BUDGET_MS = HUB_REQUEST_TIMEOUT_MS - 2 * GIT_PROBE_TIMEOUT_MS - 1_000` in `limits.ts:228` becomes negative!) and stalls `hub worker start` for 30s on hung repos. |
| **5B. Shared `backgroundGitOptions(options, shutdownSignal)` defaulting `timeoutMs` to `GIT_TIMEOUT_MS` (Recommended — day-one design)** | Keep `GIT_PROBE_TIMEOUT_MS = 5_000` for interactive probes (`probeWorkspace`, `probeDiffNumstat`), while `createWorktreeCleanup`, `WorktreeHoldDeps`, and `createBranchCleanup` build their git options via `backgroundGitOptions(options.git, signal)`, defaulting `timeoutMs` to `GIT_TIMEOUT_MS` (`30_000` ms) when omitted and preserving any explicit caller `options.git.timeoutMs`. | Separates interactive 5s probes from 30s background cleanup cleanly at one shared boundary, preserves testability via custom `timeoutMs`, and composes shutdown `AbortSignal` uniformly. |

#### Design red-flag screening

- **Shallow module:** Avoided. `isPlainNonGitDirectory`, `runGitBackground`, `backgroundGitOptions`, `RepoLock`, `MergeVerdictCache`, and `branchDecisionProjectId` each hide non-trivial policy behind narrow interfaces.
- **Information leakage:** Avoided. `decisions.ts` never parses `<projectId>:<branch>`; `daemon-wiring.ts` never inspects `.git`; `worktree-cleanup.ts` and `branch-cleanup.ts` never hand-build cache keys or lock maps.
- **Temporal decomposition:** Avoided. Modules group by domain ownership: git execution (`git.ts`), repo serialization (`repo-lock.ts`), merge-verdict caching (`merge-verdict-cache.ts`), branch lifecycle (`branch-cleanup.ts`), worktree lifecycle (`worktree-cleanup.ts`), and decision storage (`decisions.ts`).
- **Pass-through method:** Avoided. Every exported helper adds real policy (defaults, abort handling, caching, serialization, or classification).
- **Split ownership:** Avoided. Live filesystem + git owns repo status; `MergeVerdictCache` is the sole owner of merge-verdict caching; `RepoLock` is the sole owner of per-repo serialization; `branchDecisionProjectId` is the sole owner of `<projectId>:<branch>` parsing.
- **Two ways to do one task:** Avoided. All background git calls move onto `runGitBackground`, all background options onto `backgroundGitOptions`, and both worktree and branch cleanup onto one shared `MergeVerdictCache` and `RepoLock`.
- **Importable internals:** Avoided. `timedOutRepos`, stage grouping in `emptyWorktreeTrash`, internal queue maps, and `RepoScanOutcome` remain module-private.
- **Hand-synced list:** Avoided. `GIT_READONLY_ARGS` (with `-c maintenance.auto=false`) and `GIT_READONLY_ENV` remain the single source of truth for `runGitBackground` and `workspace-files.ts`.
- **Function size discipline (`<= 250` lines per `.ts` function, `<= 1,000` lines per file):** Extracting `repo-lock.ts` and `merge-verdict-cache.ts` (and keeping helper functions module-level in `worktree-cleanup.ts` and `branch-cleanup.ts`) keeps `createBranchCleanup`, `createWorktreeCleanup`, and every other `.ts` function well under the 250-line `src/code-hygiene.test.ts` cap.

**Recommendation:** Adopt **1C + 2B + 3B + 4C + 5B**.

### 4. Performance and bounds

1. **Invalidation.**
   - `MergeVerdictCache` (`LRUCache`) keys every entry by immutable `(normalizedRepo, kind, commitSha, targetsKey)`. Any new commit on a branch, any update to `main`/`master`/`origin/main`/`origin/master`, or any worktree `HEAD` change produces a new key and misses immediately.
   - `RepoMergeSnapshot` is created fresh inside each `runOnce()` / `inspect()` round and discarded when the round ends, so branch/target ref pointers never go stale across rounds.
   - Failed or timed-out git calls throw before touching `MergeVerdictCache`, so failures are never cached.
   - `timedOutRepos` in `worktree-cleanup.ts` is a local `Set<string>` scoped to one `doRunOnce()` round and discarded when the round ends.
   - `RepoLock` deletes a repository's queue entry in `.finally()` as soon as the tail promise settles, retaining zero entries for idle repositories.
   - `incompleteProjectIds` is computed fresh on every `BranchCleanup.inspect()` / `runOnce()` call and never persisted.
   - `ResourceInspector` TTL cache (`RESOURCES_INSPECT_TTL_MS`) and invalidation rules stay unchanged.
2. **Upper bounds (one-month sizing: 300 finished Workers, 30,000 messages, 50,000 step logs).**
   - `MergeVerdictCache` uses `LRUCache` with `max = BRANCH_VERDICT_CACHE_MAX` (`2_000` in `src/shared/limits.ts`). 300 finished Workers across active repos contribute at most ~300 branch-verdict entries + ~300 detached-HEAD/commit entries + ~300 commits-ahead counts (stored inline on the branch entry or bounded in the same LRU) = <= 600 active entries, giving >3x headroom within `2_000`.
   - `RepoLock` map size is bounded by the number of repositories with an actively running or queued background operation (typically 1–5; 0 when idle).
   - `incompleteProjectIds` and `timedOutRepos` are bounded by the number of active projects (tens of entries).
   - `emptyWorktreeTrash` groups stages by normalized `repoFolder`, cutting `git worktree prune` subprocesses from `O(batchLimit)` (up to 10) to `O(unique repos)` (typically 1).
   - `MergeVerdictCache` cuts steady-state `worktree-cleanup.runOnce()` git subprocesses for $N$ unexpired unmerged candidates in one repository from $O(N \times 7\text{–}30)$ down to $O(1)$ (2 repo-level `for-each-ref` calls) with zero `merge-base`/`diff-tree`/`log`/`check-attr`/`merge-tree` calls when refs have not moved.
   - Per-round timeout short-circuiting caps worst-case timeout delay per busy repository to `1 * GIT_TIMEOUT_MS` per round.
   - New `src/shared/limits.ts` constants: **None**. Existing `GIT_TIMEOUT_MS` (`30_000` ms), `GIT_PROBE_TIMEOUT_MS` (`5_000` ms), `BRANCH_VERDICT_CACHE_MAX` (`2_000`), `WORKTREE_CLEANUP_BATCH_LIMIT` (`10`), `BRANCH_CLEANUP_BATCH_LIMIT` (`20`), and `RESOURCE_DECISIONS_MAX_ROWS` (`500`) already bound every path.
3. **Stable front-end references.** Unchanged; `ResourcesSnapshot` and `src/web/resources-model.ts` selectors are not modified.
4. **Measured verification.** `worktree-cleanup.test.ts` preserves the upper-bound call budget (`<= 7` calls for 1 fresh unmerged candidate) and adds `WT1`, `WT2`, and `WT4` proving `pruneWorktrees` deduplication (N stages -> 1 prune), timeout containment (1 timeout per busy repo per round), and steady-state cache hit efficiency (4 unmerged candidates -> 0 `merge-base`/`diff-tree`/`log`/`check-attr`/`merge-tree` calls and `<= 4` total git calls on round 2).

### 5. Cross-vendor and cross-platform unification

- **Cross-vendor (all 8 vendors in `src/shared/vendors.ts`: `claude`, `codex`, `gemini`, `agy`, `opencode`, `kimi`, `qwen`, `pi`).** All modules (`src/daemon/git/`, `src/daemon/worktree-cleanup.ts`, `src/daemon/resources/`, `src/daemon/daemon.ts` wiring) are completely vendor-agnostic. A future vendor only implements `src/vendors/<vendor>/driver.ts` and inherits all fixes automatically.
- **Cross-platform (`macOS`, `Windows`, `Linux`).**
  - `runGit` and `runGitBackground` route all three platforms through `resolveGitInvocation` (`-c core.longpaths=true`, `windowsHide: true`, `preferGitForWindowsMingw` on `win32`; `killSignal: "SIGKILL"` on POSIX).
  - `-c core.fsmonitor=false`, `-c gc.auto=0`, `-c maintenance.auto=false`, `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, and `LC_ALL=C` are native Git options across Apple Git, Linux Git, and Git for Windows.
  - `RepoLock`, `MergeVerdictCache`, `emptyWorktreeTrash`, and `timedOutRepos` normalize repository paths through `normalizePathForComparison(realpathLoose(folder))` from `src/daemon/platform/index.ts`, unifying macOS `/var` symlinks and Windows case-insensitive paths.
  - `AbortSignal` passes directly to Node's `execFile` and `RepoLock.run` so hanging or queued background operations terminate cleanly on POSIX and Windows alike.

### 6. Deletions

Delete these obsolete paths in the implementation PR so old and new logic never coexist:

- Remove ad-hoc `PROBE_ENV` / raw `runGit` background calls in `src/daemon/git/git.ts`, `src/daemon/git/branches.ts`, and `src/daemon/git/relay-carry.ts`, routing them through `runGitBackground` (keep `GIT_READONLY_ARGS` and `GIT_READONLY_ENV` exported for `src/daemon/workspace-files.ts`).
- Remove the private `verdicts = new LRUCache(...)` and duplicate `verdictFor` cache plumbing in `src/daemon/resources/branch-cleanup.ts` (replaced by shared `MergeVerdictCache`).
- Remove the uncached per-candidate `isBranchMergedToMain` + `isBranchSquashMergedToMain` + `isCommitMergedToMain` loop in `src/daemon/worktree-cleanup.ts:257-275` and `src/daemon/resources/worktree-hold.ts:75-85` (replaced by `MergeVerdictCache.snapshotRepo` + `resolveBranchVerdict` + `isCommitMerged`).
- Remove `scanRepo`'s `RepoScan | null` conflation in `src/daemon/resources/branch-cleanup.ts` (replaced by explicit `scanned | not_git_repo | failed` outcomes).
- Remove the all-or-nothing `if (branchInfo.complete) scannedKinds.add("git_branch")` gate in `src/daemon/resources/inspector.ts:470` (replaced by scoped preservation using `branchInfo.incompleteProjectIds` and `branchDecisionProjectId`, with fail-closed fallback when `complete === false` and `incompleteProjectIds` is empty).
- Remove per-stage `pruneWorktrees` invocation inside `emptyWorktreeTrash` in `src/daemon/worktree-cleanup.ts:141` (replaced by once-per-unique-repo pruning under `repoLock`).

### 7. Skeleton files

- `docs/git-cleanup-non-git-and-locks-design.md`: This design document.
- `docs/README.md`: Indexes `docs/git-cleanup-non-git-and-locks-design.md`.
- `src/daemon/git/git.ts`: Adds `"not_a_repo"` to `GitErrorKind`, `signal?: AbortSignal` to `GitOptions`, `timedOut?: boolean` to probe failure variants, exports `GitRun`, and declares `backgroundGitOptions`, `runGitBackground`, and `isPlainNonGitDirectory` skeletons.
- `src/daemon/git/repo-lock.ts`: Declares `RepoLock` and `createRepoLock` skeleton.
- `src/daemon/git/merge-verdict-cache.ts`: Declares `RepoMergeSnapshot`, `BranchMergeVerdict`, `MergeVerdictCache`, `MergeVerdictCacheOptions`, and `createMergeVerdictCache` skeleton.
- `src/daemon/git/index.ts`: Re-exports `backgroundGitOptions`, `isPlainNonGitDirectory`, `runGitBackground`, `createRepoLock`, `RepoLock`, `createMergeVerdictCache`, and `MergeVerdictCache`.
- `src/daemon/worktree-cleanup.ts`: Adds optional `repoLock` and `mergeVerdicts` to `WorktreeCleanupOptions`.
- `src/daemon/resources/branch-cleanup.ts`: Adds `incompleteProjectIds` to `BranchCleanupResult`, optional `repoLock` and `mergeVerdicts` to `BranchCleanupOptions`, and declares `branchDecisionProjectId` skeleton.
- `src/daemon/resources/decisions.ts`: Adds `PruneMissingOptions` and optional `options?: PruneMissingOptions` to `ResourceDecisionsStore.pruneMissing`.
- `src/daemon/resources/daemon-wiring.ts`: Adds optional `repoLock` and `mergeVerdicts` to `DaemonResourcesOptions`.
- `src/daemon/git/git.test.ts`, `src/daemon/git/repo-lock.test.ts`, `src/daemon/git/merge-verdict-cache.test.ts`, `src/daemon/resources/decisions.test.ts`, `src/daemon/resources/branch-cleanup.test.ts`, `src/daemon/resources/inspector.test.ts`, `src/daemon/resources/daemon-wiring.test.ts`, `src/daemon/worktree-cleanup.test.ts`, `src/daemon/resources/cleanup-coordination.test.ts`, `src/daemon/worktree-cleanup-timeouts.test.ts`: 22 runnable acceptance tests covering every requirement, edge case, and `REVIEW.md` rule.

### 8. Verification plan

#### Acceptance scenarios

Every quoted defect sentence and settled rule maps to at least one runnable acceptance scenario below.

1. **Coexisting non-git project and healthy git repo prune stale `git_branch` decisions with zero error logs (maps to Defect 1).**
   - *First:* Active Project 1 points at a real git repo (one live held unmerged `hub/*` branch kept by the user + one stale `git_branch` Keep decision); active Project 2 points at a real plain non-git directory.
   - *Next:* `BranchCleanup.inspect()`, `BranchCleanup.runOnce()`, and `ResourceInspector.inspect()` run via `startDaemonResources`.
   - *Expected:* `complete: true`, `incompleteProjectIds: []`, zero `"扫描受管分支失败"` logs, stale `git_branch` decisions pruned, live held branch decision preserved.
   - *Tests:* `branch-cleanup.test.ts` (B2), `inspector.test.ts` (I1), `daemon-wiring.test.ts` (W1).

2. **Partial scan failure isolates only the failed project while pruning healthy and non-git projects (maps to Defect 1 + fail-closed safety rule).**
   - *First:* Healthy Project 1, missing/corrupt/broken-gitfile Projects 2–4, plain non-git Project 5, archived Project 99 stale decision, and a malformed `git_branch` key without a numeric prefix.
   - *Next:* `BranchCleanup.inspect()`, `BranchCleanup.runOnce()`, and `ResourceInspector.inspect()` run.
   - *Expected:* `complete: false`, `incompleteProjectIds` lists only the failed projects, and `pruneMissing` preserves only incomplete projects and malformed keys while pruning healthy, non-git, and deleted projects (and fails closed when `complete: false` with empty `incompleteProjectIds`).
   - *Tests:* `decisions.test.ts` (D1), `branch-cleanup.test.ts` (B1, B4), `inspector.test.ts` (I2).

3. **Per-branch verdict failure fails closed for that project (maps to latent fail-open bug in `branch-cleanup.ts:211-216`).**
   - *First:* Readable git repo with an ended unmerged `hub/*` branch where `git diff-tree` fails during merge-verdict calculation.
   - *Next:* `BranchCleanup.inspect()` runs.
   - *Expected:* `complete: false` and `incompleteProjectIds` contains Project 1 so Keep decisions stay protected.
   - *Tests:* `branch-cleanup.test.ts` (B5).

4. **All background git cleanup commands pass consistent lock-avoidance and auto-maintenance-disable flags (maps to Defect 2).**
   - *First:* Real git repo with a spy `git` wrapper recording argv and env before delegating to real `git`.
   - *Next:* `runGitBackground`, `isBranchMergedToMain`, `isCommitMergedToMain`, `pinDetachedHead`, `moveWorktree`, `pruneWorktrees`, and `deleteLocalBranch` run.
   - *Expected:* Every invocation carries `-c core.fsmonitor=false`, `-c gc.auto=0`, `-c maintenance.auto=false`, `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, and `LC_ALL=C`.
   - *Tests:* `git.test.ts` (G1, G2, G3, G4).

5. **Deduplicated `pruneWorktrees`, per-round timeout containment, and retry recovery (maps to Defect 2).**
   - *First:* Multiple trashed worktrees in Repo A; separately, Repo A hangs past `timeoutMs` while Repo B is healthy.
   - *Next:* `WorktreeCleanup.runOnce()` executes.
   - *Expected:* Multiple trashed stages in Repo A call `git worktree prune` once (preserving `.repo` if prune fails); a timeout in Repo A short-circuits further Repo A work that round while still cleaning Repo B, and Repo A recovers on the next round.
   - *Tests:* `worktree-cleanup.test.ts` (WT1, WT2).

6. **Elimination of worktree-cleanup subprocess storm via shared bounded `MergeVerdictCache` (maps to 2026-11-30 Defect 1).**
   - *First:* Four ended unmerged worktrees sit in one repository within the 3-day retention window.
   - *Next:* `WorktreeCleanup.runOnce()` runs twice with unchanged refs, then one branch is squash-merged into `main` and `runOnce()` runs a third time.
   - *Expected:* Round 2 triggers zero `merge-base`, `diff-tree`, `log`, `check-attr`, or `merge-tree` calls (`<= 4` total git calls across all 4 candidates); Round 3 immediately invalidates via the new `targetsKey` and cleans the squash-merged worktree; `MergeVerdictCache` enforces `max` eviction and never caches failures.
   - *Tests:* `merge-verdict-cache.test.ts` (MV1), `worktree-cleanup.test.ts` (WT4).

7. **Same-repository serialization across worktree cleanup, branch cleanup, and resource inspection without blocking distinct repos (maps to 2026-11-30 Defect 2).**
   - *First:* `WorktreeCleanup`, `BranchCleanup`, and `ResourceInspector` share one `RepoLock` over Repo A and Repo B, with Repo A's first git command held on a test gate while recording max concurrency.
   - *Next:* `worktreeCleanup.runOnce()`, `branchCleanup.runOnce()`, and `inspector.inspect({ refresh: true })` run concurrently alongside a Repo B scan.
   - *Expected:* Max concurrent background git operations on Repo A is `1`, Repo B completes without waiting for Repo A, and aborting a queued waiter rejects immediately with `AbortError` without blocking later tasks.
   - *Tests:* `repo-lock.test.ts` (RL1), `cleanup-coordination.test.ts` (WT5).

8. **Background cleanup defaults probe timeouts to 30s `GIT_TIMEOUT_MS` instead of 5s `GIT_PROBE_TIMEOUT_MS` while preserving explicit caller overrides (maps to 2026-11-30 Defect 3).**
   - *First:* `createWorktreeCleanup` and `createBranchCleanup` run with no `git.timeoutMs` and then with explicit `git: { timeoutMs: 1_234 }`.
   - *Next:* `probeWorktreeForRemoval`, `resolveCommit`, `probeOrphanContent`, and `countCommitsAheadOfMain` execute against real git repositories.
   - *Expected:* Default runs pass `timeoutMs === GIT_TIMEOUT_MS` (`30_000`), explicit overrides pass `1_234`, and `backgroundGitOptions` composes caller + shutdown `AbortSignal`s.
   - *Tests:* `git.test.ts` (G5), `worktree-cleanup-timeouts.test.ts` (WT6).

9. **Category coverage checklist:**
   - **Two consecutive turns in the same conversation:** Not directly applicable because daemon git/branch cleanup runs outside agent conversations; instead, consecutive `inspect({ refresh: true })` and `runOnce()` rounds verify idempotent pruning, steady-state cache hits, and post-timeout recovery (`daemon-wiring.test.ts` W1, `worktree-cleanup.test.ts` WT2, WT4).
   - **Restart in the middle of the operation:** Calling `WorktreeCleanup.stop()` while a background git command hangs kills the child immediately via `AbortSignal`, leaves `.trash/<stage>/.repo` intact for the next daemon start, and queued `RepoLock` waiters abort immediately (`git.test.ts` G2, `repo-lock.test.ts` RL1, `worktree-cleanup.test.ts` WT3).
   - **State or configuration change while work waits in a queue:** A plain non-git folder initialized via `git init` between scans transitions cleanly to `scanned`, and a branch squash-merged onto `main` between cleanup rounds immediately invalidates `MergeVerdictCache` (`branch-cleanup.test.ts` B3, `merge-verdict-cache.test.ts` MV1, `worktree-cleanup.test.ts` WT4).
   - **Existing rules from `origin/main:REVIEW.md` matching changed paths:**
     - *Async work stops touching the ledger after shutdown starts* (`src/daemon/resources/**`, `src/daemon/daemon.ts`): `stop()` propagates `AbortSignal` through `backgroundGitOptions`, `RepoLock.run`, and `runGitBackground`, `scanRepo` rethrows aborts, and `inspector.close()` checks `assertOpen()` before `decisions.pruneMissing`.
     - *Restart recovery finishes what the last run left* (`src/daemon/daemon.ts`): `RepoLock` and `MergeVerdictCache` hold only volatile in-memory state (zero stale state across restarts), and `.trash/<stage>/.repo` persists until `pruneWorktrees` succeeds so interrupted runs finish cleanly after restart (`WT3`).
     - *Tests wait for events, not for time* (`**/*.test.ts`): Every abort, concurrency, and timeout test synchronizes on marker files via `vi.waitFor` with zero fixed sleeps and zero `Date.now()`/`performance.now()` duration assertions (`src/wall-clock-guard.test.ts`).
     - *Detached child processes and temp dirs stay inside the session boundary* (`src/daemon/git/branches.ts`, `src/daemon/git/relay-carry.ts`, `src/daemon/worktree-cleanup.ts`, `src/daemon/resources/**`): Failed scans and corrupt repos remain fail-closed; `runGitBackground` kills aborted child processes immediately; squash-merge verification safety is untouched.
     - *Planned acceptance scenarios cover every requirement and pass real tests* (`**`): Every quoted defect, settled rule, and applicable category maps to 22 runnable assertions recorded with a pre-implementation failing baseline.
     - *A result is matched to its request by an id both carry* (`src/daemon/**`): Branch decision preservation matches explicit integer `projectId` keys owned by `branchDecisionProjectId` rather than wall-clock timestamps or global booleans.
     - *A guard detects changes to the behavior it protects* (`**/*.test.ts`): All 22 acceptance tests fail against pre-implementation code/skeletons and pass only when the production fix lands.
   - **Reopening a closed view after cached data becomes stale:** Opening **Settings -> Resources**, refreshing after a kept branch is deleted while a non-git project exists, and reopening confirms the stale `git_branch` decision is pruned cleanly (`inspector.test.ts` I1, `daemon-wiring.test.ts` W1, plus isolated Playwright verification).
   - **Large data volume sized for one month of continuous use:** Bounded `MergeVerdictCache` (`max = BRANCH_VERDICT_CACHE_MAX = 2_000`) eliminates $O(N)$ subprocess storms across repeated rounds (`WT4`, `MV1`), `emptyWorktreeTrash` deduplicates `pruneWorktrees` (`WT1`), and `timedOutRepos` caps busy-repo timeouts to 1 per round (`WT2`).
   - **Malformed or dirty data:** Empty `.git/` dir, broken `.git` gitfile, dangling `.git` symlink, and malformed `git_branch` keys without `<numericProjectId>:` fail closed (`G1`, `G4`, `B1`, `B4`, `I2`).
   - **Cross-vendor coverage and prompt-cache preservation:** Covers all 8 registered vendors in `src/shared/vendors.ts` through shared vendor-agnostic daemon modules; touches zero session prompts, messages, tools, or MCP definitions, so prompt-cache `TokenUsage.cacheRead` is unaffected across all 8 vendors.
   - **Cross-platform coverage:** Runs real `git` tests across macOS (local), Linux, and Windows (4-shard cloud CI), verifying flags, `GIT_OPTIONAL_LOCKS=0`, `LC_ALL=C`, path normalization, `RepoLock`, `MergeVerdictCache`, and `AbortSignal` termination.
   - **Cross-entry-point and layout coverage:** Isolated web **Resources** panel verified on desktop (`1280x800`) and narrow (`390x844`) viewports with coexisting non-git and git projects; `hub` CLI, Feishu, and multi-computer mesh do not call `BranchCleanup` or `WorktreeCleanup` directly.

#### Real-environment and real-CLI verification

- **Web and local daemon flow (runs locally in real-environment review):** Start an isolated temporary Bellwood daemon with a fresh `AGENT_HUB_HOME`, create one active project pointing to a real plain non-git directory and one active project pointing to a real git repository with a stale `git_branch` Keep decision and a live held unmerged `hub/*` branch, run real `git` operations, open **Settings -> Resources** in Playwright on desktop (`1280x800`) and mobile (`390x844`), trigger refresh / **Run cleanup**, and capture a Playwright video or start-to-finish screenshot sequence alongside `daemon.log` proving zero `fatal: not a git repository` errors and accurate pruning of the stale `git_branch` decision.
- **Real vendor CLI scenarios:** Not applicable because this change modifies only daemon git and resource cleanup and does not alter vendor CLI drivers or launch arguments.
- **Prompt-cache preservation (hard gate):** Not triggered because this change does not touch session prompts, messages, tools, or MCP definitions.
- **Feishu, multi-computer mesh, and desktop app flows:** Not applicable because branch scanning, `resource_decisions` pruning, and worktree cleanup run purely inside the local daemon.

#### Commands and visual checks

- Targeted acceptance test run:
  ```sh
  pnpm exec vitest run src/daemon/git/git.test.ts src/daemon/git/repo-lock.test.ts src/daemon/git/merge-verdict-cache.test.ts src/daemon/resources/decisions.test.ts src/daemon/resources/branch-cleanup.test.ts src/daemon/resources/inspector.test.ts src/daemon/resources/daemon-wiring.test.ts src/daemon/worktree-cleanup.test.ts src/daemon/resources/cleanup-coordination.test.ts src/daemon/worktree-cleanup-timeouts.test.ts
  ```
- Local quality gates before final push (implementation step; never run `pnpm test:related` locally—leave full regression to the 4-shard cloud CI after push):
  ```sh
  pnpm lint && pnpm typecheck && pnpm exec vitest run src/daemon/git/git.test.ts src/daemon/git/repo-lock.test.ts src/daemon/git/merge-verdict-cache.test.ts src/daemon/resources/decisions.test.ts src/daemon/resources/branch-cleanup.test.ts src/daemon/resources/inspector.test.ts src/daemon/resources/daemon-wiring.test.ts src/daemon/worktree-cleanup.test.ts src/daemon/resources/cleanup-coordination.test.ts src/daemon/worktree-cleanup-timeouts.test.ts src/docs-guard.test.ts src/code-hygiene.test.ts src/wall-clock-guard.test.ts && pnpm verify
  ```
- Cloud full regression gate after push: 4-shard cloud CI workflow checks on the PR (`node scripts/wait-checks.ts <PR>`).
- Real-environment review evidence: isolated daemon `daemon.log` excerpt showing zero `fatal: not a git repository` lines + Playwright start-to-finish screenshot sequence or MP4 video of **Settings -> Resources** at desktop (`1280x800`) and narrow (`390x844`) widths.
