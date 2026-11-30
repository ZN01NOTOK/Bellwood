# Non-git project branch pruning and background git cleanup hardening

> Snapshot: 2026-11-30 (commit `6d986a16`)

## Plan review and decisions

### Files to review

- [git-cleanup-non-git-and-locks-design.md](git-cleanup-non-git-and-locks-design.md): Full architectural diagnosis, design comparison, bounds check, cross-platform unification, and verification plan for non-git branch scan handling and background git cleanup contention.
- [README.md](README.md): Adds this design document to the documentation index checked by `src/docs-guard.test.ts`.
- [git.ts](../src/daemon/git/git.ts) and [index.ts](../src/daemon/git/index.ts): Adds `"not_a_repo"` to `GitErrorKind`, adds `signal?: AbortSignal` to `GitOptions`, and declares the `runGitBackground` and `isPlainNonGitDirectory` contracts.
- [branch-cleanup.ts](../src/daemon/resources/branch-cleanup.ts): Adds `incompleteProjectIds` to `BranchCleanupResult` and declares the `branchDecisionProjectId` contract as the single owner of the `<projectId>:<branch>` key format.
- [decisions.ts](../src/daemon/resources/decisions.ts): Adds `PruneMissingOptions.preserve` to `ResourceDecisionsStore.pruneMissing` so partial scans preserve only decisions for incomplete scopes.
- [git.test.ts](../src/daemon/git/git.test.ts), [decisions.test.ts](../src/daemon/resources/decisions.test.ts), [branch-cleanup.test.ts](../src/daemon/resources/branch-cleanup.test.ts), [inspector.test.ts](../src/daemon/resources/inspector.test.ts), [daemon-wiring.test.ts](../src/daemon/resources/daemon-wiring.test.ts), and [worktree-cleanup.test.ts](../src/daemon/worktree-cleanup.test.ts): Runnable acceptance tests covering every requirement, edge case, and `REVIEW.md` rule.

### Project Manager plan review

This plan maps every quoted defect sentence in Section 1 to runnable acceptance tests in Section 8, covers all verification categories in `docs/plan-standard.md` (with explicit one-sentence explanations for categories that do not apply), and compares structurally distinct designs in Section 3.

### Decisions needed

None. This change fixes daemon-internal resource pruning and background git invocation defects without altering user-visible UI contracts, storage schemas, or external interfaces.

## For Workers and reviewers

### 1. User goal

Original task report (verbatim):

> 原始现场事实（2026-11-29 原始数据巡检 #1919 核实 main 50c038f1）：
> 1. src/daemon/resources/daemon-wiring.ts:50-60、src/daemon/resources/branch-cleanup.ts:169-182,272-298、src/daemon/resources/inspector.ts:470：存在非 git 项目目录时，scanRepo 执行 git for-each-ref 报错（26h 44 次 fatal: not a git repository）并返回 null，将全局 branchInfo.complete 置为 false，使 inspector.ts 跳过把 "git_branch" 加入 scannedKinds，导致全局陈旧 git_branch 保留决策永远无法被 decisions.pruneMissing 裁剪。
> 2. src/daemon/git/git.ts:267-295,440-451,745-748、src/daemon/worktree-cleanup.ts:141-270：后台 worktree 清理调用的 isBranchMergedToMain、isCommitMergedToMain 与 pruneWorktrees 未传入与 branches.ts 一致的防锁与禁后台维护参数，26h 内在活跃仓库中触发 3 次 30s GIT_TIMEOUT_MS 超时（git merge-base --is-ancestor、git worktree prune）。

Intended outcome: Plain non-git project directories never log branch-scan errors or block `resource_decisions` pruning for git repositories, and a failure on one repository protects only that repository's `git_branch` decisions instead of blocking pruning globally. Every background git cleanup command disables fsmonitor, auto-gc, auto-maintenance, and optional locks through one shared runner, deduplicates worktree pruning per repository, avoids cascading timeouts on a busy repository, and aborts promptly when the daemon stops.

### 2. Current state and history

#### Design history

- **Worktree cleanup foundation (`ce9f83be`, `600067d6`, `80ff956b`).** The initial worktree cleaner added `isBranchMergedToMain`, `isCommitMergedToMain`, `pinDetachedHead`, `moveWorktree`, and `pruneWorktrees` in `src/daemon/git/git.ts` using bare `runGit(repoFolder, args, timeoutMs)` calls. At that time `git.ts` assumed background cleanup ran in quiet repositories and did not disable `core.fsmonitor`, `gc.auto`, `maintenance.auto`, or optional locks.
- **Partial hardening in read probes (`5e2b5182`, `33745e95`).** Later patches introduced `GIT_READONLY_ARGS` (`-c core.fsmonitor=false -c gc.auto=0`) and `GIT_READONLY_ENV` (`GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`) for `probeWorktreeForRemoval`, `resolveCommit`, `probeOrphanContent`, and `probeDiffNumstat`. Existing helpers `isBranchMergedToMain`, `isCommitMergedToMain`, `pinDetachedHead`, `moveWorktree`, `pruneWorktrees`, `isRepoWithCommit`, and `hasUncommittedChanges` were never updated.
- **Managed branch cleanup and decision pruning (`6eaa4f24`, `12815bc8`, `e8c1d396`, `e3da4c13`, `f5621209`).** `src/daemon/git/branches.ts` and `src/daemon/git/relay-carry.ts` manually spread `GIT_READONLY_ARGS` and `{ ...GIT_READONLY_ENV, LC_ALL: "C" }` on read calls (still omitting `maintenance.auto=false`, and omitting background flags on `deleteLocalBranch`). Commit `12815bc8` added a single global boolean `complete` on `BranchCleanupResult` so a failed repository scan would not prune `git_branch` Keep decisions. That premise assumed every active row in `project_folders` is a git repository and treated all repositories as one indivisible scan unit.
- **Resulting patch stack.** Two independent patches accumulated on top of incomplete abstractions: callers must remember to pass lock-avoidance flags at every `runGit` call site (leaving half of `git.ts` unprotected), and `scanRepo` collapses both non-git directories and per-repo failures into `null` and a global `complete = false`.

#### Core concepts

- **Active project main folders.** Owned by SQLite (`projects` and `project_folders` where `is_main = 1 AND removed_at IS NULL AND status = 'active'`). `createBranchLedgerAdapter.listActiveProjectRepos()` in `src/daemon/resources/daemon-wiring.ts:50-60` reads these rows synchronously. Non-git project folders are valid first-class projects in Bellwood, and a folder can gain or lose `.git` on disk at any time.
- **Repository scan outcome (missing concept).** Today `scanRepo` returns `RepoScan | null`. Three distinct states actually exist:
  1. `scanned`: a readable git repository (including an empty `git init` repository with zero commits), optionally with a `partialFailure` flag if a per-branch `verdictFor` call threw.
  2. `not_git_repo`: an existing directory with no `.git` entry where `git` exits `128` with repository discovery failure. It has zero git branches, emits zero error logs, and is a complete scan.
  3. `failed`: a missing or unmounted directory, a non-directory path, a corrupt `.git/` directory, a broken `.git` gitfile or dangling symlink, a permission failure, a missing `git` binary, or a git timeout. Its branches are unknown, so Keep decisions for that project must stay untouched.
- **User Keep decisions.** Owned by `src/daemon/resources/decisions.ts` in SQLite `resource_decisions`. Each `git_branch` row uses `targetKey = "${projectId}:${branch}"`, a format owned by `src/daemon/resources/branch-cleanup.ts:219`.
- **Background git invocation policy (missing concept).** Today callers choose ad hoc between bare `runGit(...)` and manually assembling `[...GIT_READONLY_ARGS, ...]` plus `{ ...GIT_READONLY_ENV, LC_ALL: "C" }`. One shared `runGitBackground` helper should own lock avoidance, fsmonitor disable, auto-gc and auto-maintenance disable, `LC_ALL=C`, and `AbortSignal` cancellation.

#### Verified evidence

- `[Measured]` **Non-git directory vs corrupt `.git` stderr under real Git 2.54.0.** Ran a Node probe against local `git version 2.54.0 (Apple Git-157)` with `LC_ALL=C` and `GIT_OPTIONAL_LOCKS=0`:
  - Plain directory (no `.git`): exit `128`, stderr `fatal: not a git repository (or any of the parent directories): .git`.
  - Corrupt `.git/` directory (empty `.git/` inside the project folder): exit `128`, stderr `fatal: not a git repository (or any of the parent directories): .git` (identical to a plain directory).
  - Broken `.git` file (`gitdir: /nonexistent/path/to/gitdir`): exit `128`, stderr `fatal: not a git repository: (null)`.
  - Empty `git init` repository (zero commits): exit `0`, stdout `""`.
  This proves checking stderr alone cannot distinguish a plain non-git folder from a corrupted `.git/` folder; `isPlainNonGitDirectory` must also verify `statSync(folder).isDirectory()` and `lstatSync(join(folder, ".git"))` failing with `ENOENT`.
- `[Measured]` **Global pruning block chain.** Code trace across `src/daemon/resources/daemon-wiring.ts:50-60`, `src/daemon/resources/branch-cleanup.ts:169-182,265-300`, and `src/daemon/resources/inspector.ts:468-472` confirms: `listActiveProjectRepos` returns all active projects including non-git folders; `scanRepo` catches `listLocalBranches`'s `GitError("git_failed", ...)` and logs `"扫描受管分支失败"` then returns `null`; `inspect()` sets `complete = false`; `inspector.ts:470` skips adding `"git_branch"` to `scannedKinds`, preventing `decisions.pruneMissing` from ever deleting any stale `git_branch` decision across all projects.
- `[Measured]` **Latent fail-open bug on branch verdict errors.** In `src/daemon/resources/branch-cleanup.ts:200-206`, if `verdictFor` throws on one branch (for example on a git timeout), `scanRepo` logs and continues without marking the repository incomplete, leaving `complete = true` and allowing `pruneMissing` to drop a Keep decision for that branch.
- `[Measured]` **Missing lock and maintenance flags across background git commands.** Grep of every `runGit(` call in `src/daemon/git/` shows `isBranchMergedToMain` (`src/daemon/git/git.ts:267-290`), `isCommitMergedToMain` (`src/daemon/git/git.ts:442-446`), `pinDetachedHead` (`src/daemon/git/git.ts:456-464`), `moveWorktree` (`src/daemon/git/git.ts:741`), `pruneWorktrees` (`src/daemon/git/git.ts:746`), `isRepoWithCommit` (`src/daemon/git/git.ts:136`), `hasUncommittedChanges` (`src/daemon/git/git.ts:144`), and `deleteLocalBranch` (`src/daemon/git/branches.ts:469-472`) omit `core.fsmonitor=false`, `gc.auto=0`, `maintenance.auto=false`, and (except `hasUncommittedChanges`'s `--no-optional-locks`) `GIT_OPTIONAL_LOCKS=0`. Real Git 2.54.0 verified that `for-each-ref`, `merge-base --is-ancestor`, `worktree move`, `worktree prune`, `branch`, and `update-ref -d` all succeed with `-c core.fsmonitor=false -c gc.auto=0 -c maintenance.auto=false` and `GIT_OPTIONAL_LOCKS=0`.
- `[Measured]` **Redundant `pruneWorktrees` calls and cascading timeouts in `worktree-cleanup.ts`.** `emptyWorktreeTrash` (`src/daemon/worktree-cleanup.ts:122-149`) calls `pruneWorktrees(repoFolder, git)` inside the per-stage loop once per trashed worktree instead of once per unique repository. `moveCandidatesToTrash` (`src/daemon/worktree-cleanup.ts:338-344`) continues invoking git on every remaining candidate in the same repository after a `GitError("timeout")`, and `runGit` (`src/daemon/git/git.ts:86-126`) accepts no `AbortSignal`, so `cleanup.stop()` waits up to `GIT_TIMEOUT_MS` (30s) when a git command hangs.
- `[Inferred]` **Production timeout cause.** In an active repository with concurrent Workers committing and switching worktrees, background `for-each-ref`, `merge-base --is-ancestor`, and repeated per-stage `worktree prune` calls without `GIT_OPTIONAL_LOCKS=0`, `core.fsmonitor=false`, `gc.auto=0`, and `maintenance.auto=false` contend on fsmonitor, index/ref locks, or auto-maintenance, reaching the 30s `GIT_TIMEOUT_MS` cap and cascading across queued candidates.

### 3. Reference designs and approach comparison

#### Reference designs

1. **Git background-process environment and config contract ([Git manual: `GIT_OPTIONAL_LOCKS` and `git-maintenance`](https://git-scm.com/docs/git#Documentation/git.txt-codeGITOPTIONALLOCKScode), [`git-config`](https://git-scm.com/docs/git-config)).** Git defines `GIT_OPTIONAL_LOCKS=0` specifically for background tools (IDE status pollers, prompt helpers, cleaners) so optional lock operations never contend with foreground user commands. Git also provides `-c gc.auto=0`, `-c maintenance.auto=false`, and `-c core.fsmonitor=false` to keep background probes and housekeeping commands from spawning maintenance jobs or fsmonitor daemons.
2. **Visual Studio Code Git extension ([`extensions/git/src/git.ts`](https://github.com/microsoft/vscode/blob/main/extensions/git/src/git.ts)).** VS Code centralizes background git execution through one wrapper that sets `GIT_OPTIONAL_LOCKS=0` for background operations, distinguishes "not a git repository" from real repository errors during folder discovery, and isolates per-repository scan errors so one failing workspace folder never disables status updates or cleanup in healthy sibling repositories.
3. **Jujutsu (`jj`) workspace and repo discovery ([`cli/src/cli_util.rs`](https://github.com/jj-vcs/jj/blob/main/cli/src/cli_util.rs)).** Separates repository discovery outcomes into distinct typed results (found repository, no repository present, and repository open or corruption error) instead of collapsing absence and corruption into one `Option::None` or generic error.

#### Candidate designs for Problem 1 (Non-git directories and decision pruning)

| Candidate | Architecture | Trade-offs |
| --- | --- | --- |
| **1A. Global boolean patch** | Check `existsSync(join(repoFolder, ".git"))` in `daemon-wiring.ts` or `branch-cleanup.ts` to skip non-git folders while keeping a single global `complete: boolean`. | Breaks valid monorepo subdirectories (no local `.git`), hides corrupt `.git/` checks or leaks filesystem I/O into the ledger adapter, and still lets one unmounted repository block `git_branch` pruning across every healthy repository globally. |
| **1B. Persist `is_git` in SQLite `project_folders`** | Add a migration column `project_folders.is_git`, populate it on project creation, and filter `WHERE f.is_git = 1` in `daemon-wiring.ts`. | Duplicates live filesystem state into SQLite (**split ownership**), goes stale whenever a user runs `git init` or removes `.git`, adds migration complexity, and still blocks global pruning when any git repo fails to scan. |
| **1C. Typed repo classification + per-project scan completeness and scoped pruning (Recommended — day-one design)** | `isPlainNonGitDirectory` in `git.ts` lets `listLocalBranches` throw `GitError("not_a_repo")`; `branch-cleanup.ts` classifies each repo as `scanned`, `not_git_repo`, or `failed` (also marking per-branch verdict errors as partial failure and recording every active project ID sharing a failed folder), returns `complete` plus `incompleteProjectIds`, and owns `branchDecisionProjectId(targetKey)`. `decisions.pruneMissing` accepts optional `preserve` so `inspector.ts` prunes all healthy repos and non-git projects while preserving only incomplete projects (and failing closed when `complete === false` with an empty `incompleteProjectIds`). | Fixes both the non-git false error and the global all-or-nothing pruning flaw at their true boundaries, handles corrupt `.git/` and broken gitfiles safely, supports monorepo subdirectories and live `git init`, and requires zero schema migrations. |

#### Candidate designs for Problem 2 (Background git flags and timeout boundaries)

| Candidate | Architecture | Trade-offs |
| --- | --- | --- |
| **2A. Per-callsite flag patch** | Add `[...GIT_READONLY_ARGS]` and `GIT_READONLY_ENV` only to `isBranchMergedToMain`, `isCommitMergedToMain`, and `pruneWorktrees`. | Leaves two ways to invoke background git (`runGit` vs manual spreads), omits `maintenance.auto=false` and sibling background commands (`pinDetachedHead`, `moveWorktree`, `deleteLocalBranch`), keeps redundant per-stage `pruneWorktrees` calls, still cascades 30s timeouts across candidates in a busy repo, and still stalls `stop()` on hanging git children. |
| **2B. Unified `runGitBackground` runner + per-round repo timeout backoff + deduplicated trash prune + `AbortSignal` cancellation (Recommended — day-one design)** | Extend `GIT_READONLY_ARGS` with `-c maintenance.auto=false`, introduce `runGitBackground` in `git.ts` as the single background runner (injecting `GIT_READONLY_ARGS`, `GIT_READONLY_ENV`, `LC_ALL=C`, and `signal` cancellation that rejects with `AbortError` instead of `GitError("timeout")`), route all background cleanup and probe functions through it (propagating `AbortError` and tagging probe timeouts via `timedOut`), deduplicate `pruneWorktrees` to once per unique repository in `emptyWorktreeTrash`, and track `timedOutRepos` within each `worktree-cleanup` round so one timed-out repo does not cascade timeouts across remaining candidates. | Eliminates flag drift permanently across all background git commands, cuts `pruneWorktrees` calls up to 10x per batch, caps timeout impact per busy repo to one timeout per round while keeping other repos healthy, and makes daemon `stop()` cancel hanging git children immediately. |

#### Design red-flag screening

- **Shallow module:** Avoided. `isPlainNonGitDirectory`, `runGitBackground`, and `branchDecisionProjectId` hide non-trivial policy (stderr + `lstat` `.git` distinction, uniform background flags + abort handling, `<projectId>:<branch>` parsing) behind narrow signatures, while `WorktreeCleanup` adds no new public methods.
- **Information leakage:** Avoided. `decisions.ts` never parses `<projectId>:<branch>`; `branch-cleanup.ts` owns that encoding via `branchDecisionProjectId`. `daemon-wiring.ts` never inspects `.git`; `git.ts` owns non-git detection via `isPlainNonGitDirectory`.
- **Temporal decomposition:** Avoided. Repo classification stays in `git.ts`, branch policy in `branch-cleanup.ts`, decision storage in `decisions.ts`, and worktree lifecycle in `worktree-cleanup.ts`.
- **Pass-through method:** Avoided. `runGitBackground` adds policy (background args, env, locale, abort signal); no thin wrappers are introduced.
- **Split ownership:** Avoided. Live filesystem + git remains the sole owner of whether a folder is a git repo (unlike Candidate 1B).
- **Two ways to do one task:** Avoided. Background git callers move onto `runGitBackground` instead of hand-assembling `GIT_READONLY_ARGS` and `GIT_READONLY_ENV` at each call site.
- **Importable internals:** Avoided. Per-round `timedOutRepos`, stage grouping in `emptyWorktreeTrash`, and internal `RepoScanOutcome` remain unexported inside their modules.
- **Hand-synced list:** Avoided. `GIT_READONLY_ARGS` (including `-c maintenance.auto=false`) and `GIT_READONLY_ENV` remain the single source of truth used by both `runGitBackground` and `workspace-files.ts`.

**Recommendation:** Adopt **Candidate 1C + Candidate 2B**. Both fix the root causes directly without schema migrations or architectural churn.

### 4. Performance and bounds

1. **Invalidation.**
   - `verdicts` LRU in `branch-cleanup.ts` stays keyed by `(normalizedRepo, branchCommit, targetsKey)` and requires no extra invalidation.
   - `timedOutRepos` in `worktree-cleanup.ts` is a local `Set<string>` created inside each `doRunOnce()` call and discarded when the round ends, so transient repo timeouts are never cached across rounds.
   - `incompleteProjectIds` is computed fresh on every `BranchCleanup.inspect()` and `runOnce()` call and never persisted.
   - `ResourceInspector` TTL cache (`RESOURCES_INSPECT_TTL_MS`) and invalidation rules stay unchanged.
2. **Upper bounds.**
   - `incompleteProjectIds` is bounded by the number of active projects (tens of integers).
   - `timedOutRepos` is bounded by the number of distinct active repositories touched in one `runOnce()` pass.
   - `emptyWorktreeTrash` groups stages by normalized `repoFolder`, reducing `git worktree prune` subprocesses from `O(batchLimit)` (up to 10) to `O(unique repos)` (typically 1) per batch.
   - Per-round timeout short-circuiting caps worst-case timeout delay per busy repository in one `runOnce()` round from `O(candidates * GIT_TIMEOUT_MS)` down to `1 * GIT_TIMEOUT_MS`.
   - New `src/shared/limits.ts` constants: **None**. Existing `GIT_TIMEOUT_MS` (`30_000` ms), `GIT_PROBE_TIMEOUT_MS` (`5_000` ms), `WORKTREE_CLEANUP_BATCH_LIMIT` (`10`), `BRANCH_CLEANUP_BATCH_LIMIT` (`20`), `BRANCH_VERDICT_CACHE_MAX` (`2_000`), and `RESOURCE_DECISIONS_MAX_ROWS` (`500`) already bound every path for one month of continuous use (300 finished Workers, 30,000 messages, 50,000 step logs).
3. **Stable front-end references.** Unchanged; `ResourcesSnapshot` and `src/web/resources-model.ts` selectors are not modified.
4. **Measured verification.** Existing git call-budget test (`src/daemon/worktree-cleanup.test.ts:693`) continues to verify `countCalls() === 7` for a single unmerged candidate, and new acceptance tests verify `pruneWorktrees` deduplication (N trashed worktrees in one repo -> 1 `git worktree prune` call) and per-round timeout containment (multiple candidates in one busy repo -> 1 timeout call).

### 5. Cross-vendor and cross-platform unification

- **Cross-vendor (all 8 vendors in `src/shared/vendors.ts`: `claude`, `codex`, `gemini`, `agy`, `opencode`, `kimi`, `qwen`, `pi`).** Worktree cleanup, managed branch cleanup, resource inspection, and git command execution live entirely in vendor-agnostic daemon modules (`src/daemon/git/`, `src/daemon/worktree-cleanup.ts`, `src/daemon/resources/`). Zero vendor names or vendor-specific branches exist in these modules. A future vendor only implements `src/vendors/<vendor>/driver.ts` and inherits all worktree and branch cleanup fixes automatically.
- **Cross-platform (`macOS`, `Windows`, `Linux`).**
  - `runGit` and `runGitBackground` in `src/daemon/git/git.ts` route all three platforms through `resolveGitInvocation` (`-c core.longpaths=true`, `windowsHide: true`, and `preferGitForWindowsMingw` on `win32`; `killSignal: "SIGKILL"` on POSIX).
  - `-c core.fsmonitor=false`, `-c gc.auto=0`, `-c maintenance.auto=false`, `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, and `LC_ALL=C` are native Git options supported across Apple Git, Linux Git, and Git for Windows.
  - Repository deduplication and timeout tracking normalize paths through `normalizePathForComparison(realpathLoose(folder))` from `src/daemon/platform/index.ts`, handling macOS `/var` symlinks and Windows case-insensitive paths uniformly.
  - `AbortSignal` passes directly to Node's `execFile` so hanging git children terminate cleanly on POSIX and Windows alike.

### 6. Deletions

Delete these obsolete paths in the implementation PR so old and new behavior never coexist:

- Remove ad-hoc `PROBE_ENV` / raw `runGit` background calls in `src/daemon/git/git.ts` (`isRepoWithCommit`, `hasUncommittedChanges`, `isBranchMergedToMain`, `probeWorktreeForRemoval`, `hasOperationInProgress`, `resolveCommit`, `isCommitMergedToMain`, `pinDetachedHead`, `hasCheckoutRemnant`, `probeOrphanContent`, `moveWorktree`, `pruneWorktrees`, `probeDiffNumstat`), `src/daemon/git/branches.ts`, and `src/daemon/git/relay-carry.ts`, routing them through `runGitBackground` (keep `GIT_READONLY_ARGS` and `GIT_READONLY_ENV` exported because `src/daemon/workspace-files.ts` uses them with `spawn`).
- Remove `scanRepo`'s `RepoScan | null` conflation in `src/daemon/resources/branch-cleanup.ts` (replaced by explicit `scanned | not_git_repo | failed` outcomes).
- Remove the all-or-nothing `if (branchInfo.complete) scannedKinds.add("git_branch")` gate in `src/daemon/resources/inspector.ts:470` (replaced by scoped preservation using `branchInfo.incompleteProjectIds` and `branchDecisionProjectId`, with fail-closed fallback when `complete === false` and `incompleteProjectIds` is empty).
- Remove per-stage `pruneWorktrees` invocation inside `emptyWorktreeTrash` in `src/daemon/worktree-cleanup.ts:141` (replaced by once-per-unique-repo pruning after deleting stage worktree contents and before removing stage directories).

### 7. Skeleton files

- `docs/git-cleanup-non-git-and-locks-design.md`: This design document.
- `docs/README.md`: Indexes `docs/git-cleanup-non-git-and-locks-design.md`.
- `src/daemon/git/git.ts`: Adds `"not_a_repo"` to `GitErrorKind`, adds `signal?: AbortSignal` to `GitOptions`, exports `GitRun`, and declares `runGitBackground` and `isPlainNonGitDirectory` skeletons.
- `src/daemon/git/index.ts`: Re-exports `isPlainNonGitDirectory` and `runGitBackground`.
- `src/daemon/resources/branch-cleanup.ts`: Adds `incompleteProjectIds` to `BranchCleanupResult` and `BranchCleanup.inspect()`, and declares the `branchDecisionProjectId` skeleton.
- `src/daemon/resources/decisions.ts`: Adds `PruneMissingOptions` and the optional `options?: PruneMissingOptions` parameter to `ResourceDecisionsStore.pruneMissing`.
- `src/daemon/git/git.test.ts`: Adds runnable acceptance tests for `isPlainNonGitDirectory`, `runGitBackground` flags and abort handling, `listLocalBranches` `"not_a_repo"` vs `"git_failed"`, and background flags on `isBranchMergedToMain`, `isCommitMergedToMain`, `pinDetachedHead`, `moveWorktree`, `pruneWorktrees`, and `deleteLocalBranch`.
- `src/daemon/resources/decisions.test.ts`: Adds runnable acceptance test for `pruneMissing` scoped preservation via `options.preserve`.
- `src/daemon/resources/branch-cleanup.test.ts`: Adds runnable acceptance tests for `branchDecisionProjectId`, non-git directory coexistence, live `git init` transition, corrupt `.git` / broken gitfile / missing directory isolation, and per-branch verdict failure completeness.
- `src/daemon/resources/inspector.test.ts`: Updates mock `BranchCleanup` objects with `incompleteProjectIds` and adds runnable acceptance tests for pruning with coexisting non-git projects and partial-failure per-project preservation.
- `src/daemon/resources/daemon-wiring.test.ts`: Adds an end-to-end SQLite + real git + real non-git directory acceptance test through `startDaemonResources`.
- `src/daemon/worktree-cleanup.test.ts`: Adds runnable acceptance tests for `emptyWorktreeTrash` `pruneWorktrees` deduplication, per-round repo timeout short-circuiting without blocking sibling repos, and `stop()` aborting hanging git commands promptly.

### 8. Verification plan

#### Acceptance scenarios

Every quoted user requirement and settled rule maps to at least one runnable acceptance scenario below.

1. **Coexisting non-git project and healthy git repo prune stale `git_branch` decisions with zero error logs (maps to Defect 1).**
   - *First:* A Bellwood daemon has active Project 1 pointing at a real git repository (with one live held unmerged `hub/*` branch kept by the user and one stale `git_branch` Keep decision whose branch was deleted) and active Project 2 pointing at a real plain non-git directory.
   - *Next:* `BranchCleanup.inspect()`, `BranchCleanup.runOnce()`, and `ResourceInspector.inspect()` run via `startDaemonResources`.
   - *Expected:* `BranchCleanup` returns `complete: true` and `incompleteProjectIds: []` with zero `"扫描受管分支失败"` logs; `resource_decisions` drops Project 1's stale `git_branch` decision and preserves its live held branch decision.
   - *Tests:* `branch-cleanup.test.ts` (B2), `inspector.test.ts` (I1), `daemon-wiring.test.ts` (W1).

2. **Partial scan failure isolates only the failed project while pruning healthy and non-git projects (maps to Defect 1 + fail-closed safety rule).**
   - *First:* Active Project 1 is a healthy git repo with a stale Keep decision, active Project 2 points at an unmounted/missing path (or corrupt `.git/` directory) with a Keep decision, active Project 3 is a plain non-git directory with a legacy stale Keep decision, and `resource_decisions` also holds a stale decision for archived/deleted Project 99 and a malformed `git_branch` key without a numeric prefix.
   - *Next:* `ResourceInspector.inspect()` runs.
   - *Expected:* `BranchCleanup` returns `complete: false` and `incompleteProjectIds: [2]`; `decisions.pruneMissing` deletes Project 1's, Project 3's, and Project 99's stale decisions while preserving Project 2's Keep decision and the malformed key.
   - *Tests:* `decisions.test.ts` (D1), `branch-cleanup.test.ts` (B1, B4), `inspector.test.ts` (I2).

3. **Per-branch verdict failure fails closed for that project (maps to latent fail-open bug uncovered in `branch-cleanup.ts:200-206`).**
   - *First:* Active Project 1 is a readable git repo with a kept unmerged `hub/*` branch, and git fails when computing that branch's merge verdict.
   - *Next:* `BranchCleanup.inspect()` runs.
   - *Expected:* `inspect()` returns `complete: false` and includes Project 1 in `incompleteProjectIds`, so Project 1's Keep decisions are preserved.
   - *Tests:* `branch-cleanup.test.ts` (B5).

4. **All background git cleanup commands pass consistent lock-avoidance and auto-maintenance-disable flags (maps to Defect 2).**
   - *First:* A real git repository has a managed branch, detached commit, and linked worktree, with a spy `git` wrapper in `PATH` recording every invocation's argv and environment before delegating to real `git`.
   - *Next:* `isBranchMergedToMain`, `isCommitMergedToMain`, `pinDetachedHead`, `moveWorktree`, `pruneWorktrees`, and `deleteLocalBranch` run.
   - *Expected:* Every invocation passes `-c core.fsmonitor=false`, `-c gc.auto=0`, `-c maintenance.auto=false` in argv and `GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, `LC_ALL=C` in env.
   - *Tests:* `git.test.ts` (G2, G3).

5. **Deduplicated `pruneWorktrees`, per-round timeout containment, and retry recovery (maps to Defect 2 + large-volume category).**
   - *First:* Multiple ended worktrees exist in Repo A and Repo B; in one case multiple stages from Repo A sit in `.trash`, and in another case git hangs past `timeoutMs` only for Repo A.
   - *Next:* `WorktreeCleanup.runOnce()` executes.
   - *Expected:* Multiple trashed stages for Repo A invoke `git worktree prune` only once (and preserve `.repo` stages if prune fails); when Repo A times out on its first candidate, `runOnce()` stops sending background git commands to Repo A for the rest of that round, still cleans Repo B in the same round, and cleans Repo A cleanly on the next round once git responds.
   - *Tests:* `worktree-cleanup.test.ts` (WT1, WT2).

6. **Category coverage checklist:**
   - **Two consecutive turns in the same conversation:** Not directly applicable because daemon git/branch cleanup runs outside agent conversations and never alters conversation turns; instead, consecutive `inspect({ refresh: true })` and `runOnce()` rounds verify idempotent pruning and post-timeout recovery (`daemon-wiring.test.ts` W1, `worktree-cleanup.test.ts` WT2).
   - **Restart in the middle of the operation:** Calling `WorktreeCleanup.stop()` while a background git command is hanging aborts and kills the git child immediately without waiting for `timeoutMs` and leaves `.trash/<stage>/.repo` intact so the next daemon start finishes pruning (`git.test.ts` G2, `worktree-cleanup.test.ts` WT3).
   - **State or configuration change while work waits in a queue:** A plain non-git project directory initialized via `git init` between two scans transitions cleanly to `scanned` without restart and reports its branches (`branch-cleanup.test.ts` B3).
   - **Existing rules from `origin/main:REVIEW.md` matching changed paths:**
     - *Async work stops touching the ledger after shutdown starts* (`src/daemon/resources/**`): `stop()` propagates `AbortSignal` into `runGitBackground`, `scanRepo` rethrows aborts instead of catching and touching the ledger, and `inspector.close()` checks `assertOpen()` before `decisions.pruneMissing`.
     - *Tests wait for events, not for time* (`**/*.test.ts`): Abort and timeout tests synchronize on marker files via `vi.waitFor` with zero fixed sleeps and zero wall-clock duration assertions (`src/wall-clock-guard.test.ts`).
     - *Detached child processes and temp dirs stay inside the session boundary* (`src/daemon/git/branches.ts`, `src/daemon/worktree-cleanup.ts`, `src/daemon/resources/**`): Failed scans (including missing dirs, corrupt `.git/`, broken gitfiles, and per-branch verdict errors) remain fail-closed and never prune Keep decisions; `runGitBackground` kills aborted child processes directly and never weakens merge verification.
     - *Planned acceptance scenarios cover every requirement and pass real tests* (`**`): Every quoted defect, settled rule, and applicable category has runnable assertions recorded with a pre-implementation failing baseline.
     - *A result is matched to its request by an id both carry* (`src/daemon/**`): Branch decision preservation matches explicit integer `projectId` keys owned by `branchDecisionProjectId` rather than wall-clock timestamps or global booleans.
     - *A guard detects changes to the behavior it protects* (`**/*.test.ts`): Every new acceptance test fails against the pre-implementation code/skeleton and passes only when the real production fix lands (verified in the baseline log).
   - **Reopening a closed view after cached data becomes stale:** Opening **Settings -> Resources**, refreshing after a kept branch is deleted while a non-git project exists, and reopening verifies the stale `git_branch` decision is pruned and no phantom kept item or error remains (`inspector.test.ts` I1, `daemon-wiring.test.ts` W1, plus isolated Playwright verification).
   - **Large data volume sized for one month of continuous use:** Batch cleanup of multiple trashed worktrees in one repo deduplicates `pruneWorktrees` to one call, and a busy repo with multiple ended candidates hits at most one timeout per round (`worktree-cleanup.test.ts` WT1, WT2); existing one-month bounds (`RESOURCE_DECISIONS_MAX_ROWS`, `BRANCH_VERDICT_CACHE_MAX`, `BRANCH_CLEANUP_BATCH_LIMIT`, `WORKTREE_CLEANUP_BATCH_LIMIT`) remain enforced.
   - **Malformed or dirty data:** Corrupt `.git/` directory (empty `.git/`), broken `.git` gitfile pointing to a missing path, dangling `.git` symlink, and malformed `resource_decisions` `git_branch` `targetKey` without `<numericProjectId>:` all fail closed without pruning Keep decisions (`git.test.ts` G1, G4; `branch-cleanup.test.ts` B1, B4; `inspector.test.ts` I2).
   - **Cross-vendor coverage and prompt-cache preservation:** Covers all 8 registered vendors in `src/shared/vendors.ts` through shared vendor-agnostic daemon modules. This change touches zero session prompts, messages, tools, or MCP definitions, so prompt-cache `TokenUsage.cacheRead` is unaffected across all 8 vendors.
   - **Cross-platform coverage:** Runs real `git` tests across macOS (local), Linux, and Windows (cloud CI), verifying `runGitBackground` flags, `GIT_OPTIONAL_LOCKS=0`, `LC_ALL=C`, path normalization, and `AbortSignal` termination on all three platforms.
   - **Cross-entry-point and layout coverage:** Isolated web **Resources** panel verified on wide desktop (`1280x800`) and narrow (`390x844`) viewports with a coexisting non-git project and git project; `hub` CLI, Feishu, and multi-computer mesh do not call `BranchCleanup` or `WorktreeCleanup` directly and are unaffected.

#### Real-environment and real-CLI verification

- **Web and local daemon flow (runs locally in real-environment review):** Start an isolated temporary Bellwood daemon with a fresh `AGENT_HUB_HOME`, create one active project pointing to a real plain non-git directory and one active project pointing to a real git repository with a stale `git_branch` Keep decision and a live held unmerged `hub/*` branch, run real `git` operations, open **Settings -> Resources** in Playwright on desktop (`1280x800`) and mobile (`390x844`), trigger refresh / **Run cleanup**, and capture a Playwright video or start-to-finish screenshot sequence alongside `daemon.log` proving zero `fatal: not a git repository` errors and accurate pruning of the stale `git_branch` decision.
- **Real vendor CLI scenarios:** Not applicable because this change modifies only daemon git and resource cleanup and does not alter vendor CLI drivers or launch arguments.
- **Prompt-cache preservation (hard gate):** Not triggered because this change does not touch session prompts, messages, tools, or MCP definitions.
- **Feishu, multi-computer mesh, and desktop app flows:** Not applicable because branch scanning, `resource_decisions` pruning, and worktree cleanup run purely inside the local daemon.

#### Commands and visual checks

- Targeted acceptance test run:
  ```sh
  pnpm exec vitest run src/daemon/git/git.test.ts src/daemon/resources/decisions.test.ts src/daemon/resources/branch-cleanup.test.ts src/daemon/resources/inspector.test.ts src/daemon/resources/daemon-wiring.test.ts src/daemon/worktree-cleanup.test.ts
  ```
- Local quality gates before final push (implementation step; never run `pnpm test:related` locally—leave full regression to the 4-shard cloud CI after push):
  ```sh
  pnpm lint && pnpm typecheck && pnpm exec vitest run src/daemon/git/git.test.ts src/daemon/resources/decisions.test.ts src/daemon/resources/branch-cleanup.test.ts src/daemon/resources/inspector.test.ts src/daemon/resources/daemon-wiring.test.ts src/daemon/worktree-cleanup.test.ts src/docs-guard.test.ts src/code-hygiene.test.ts src/wall-clock-guard.test.ts && pnpm verify
  ```
- Cloud full regression gate after push: 4-shard cloud CI workflow checks on the PR (`node scripts/wait-checks.ts <PR>`).
- Real-environment review evidence: isolated daemon `daemon.log` excerpt showing zero `fatal: not a git repository` lines + Playwright start-to-finish screenshot sequence or MP4 video of **Settings -> Resources** at desktop (`1280x800`) and narrow (`390x844`) widths.
