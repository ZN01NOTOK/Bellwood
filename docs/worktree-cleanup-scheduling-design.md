# Keep the daemon running after a scheduled worktree cleanup fails
> Snapshot: 2026-12-01 (commit `688d7258`)

## Plan review and decisions

- [Cleanup scheduler](../src/daemon/worktree-cleanup.ts) gives startup and the interval one callback and documents the explicit caller's contract.
- [Cleanup tests](../src/daemon/worktree-cleanup.test.ts) exercise the scheduler against a temporary SQLite ledger and registered Git worktrees.
- PM review should check the two process exits in section 2, the error ownership in section 3, and the red and green controls in section 8. Decisions needed: None.

## 1. User goal

> 零点审查复盘发现 worktree-cleanup.ts 的启动与定时回调直接丢弃 runOnce() 返回的 Promise。验证工作树清理失败时守护进程的行为，在后台调度边界处理错误，保留显式调用者的失败语义、停止和清理范围。用隔离临时工作树，先取得失败基线。独立修复、验证并交付。只使用 Astra high。

The daemon should report a failed automatic cleanup round and keep serving until the next scheduled attempt. An explicit caller must still receive the original failure. User stories: None. This changes daemon availability during a maintenance failure and adds no user interaction.

## 2. Current state and history

- [Measured] The initial scheduler in `ce9f83be` already discarded the startup and interval promises. Commit `159eda51` added cancellation, timeout containment and recovery for trash stages. Its [design](git-cleanup-non-git-and-locks-design.md) describes those protections. At the snapshot, `src/daemon/worktree-cleanup.ts:389` handles candidate-list failures locally, while the eligibility read at line 398 and unexpected lock or candidate errors at line 418 can still reject the round.
- [Measured] The cleanup object owns a single in-flight promise and clears it in `finally`. Stop aborts Git and waits for that promise. The wrapper owns the unreferenced timer. Both discarded calls are in this wrapper (`src/daemon/worktree-cleanup.ts:431–446,469–485`). The daemon installs it and awaits its stop (`src/daemon/daemon.ts:676,259`). The resource inspector awaits the public result (`src/daemon/resources/inspector.ts:585`).
- [Measured] Two Node 24.21.0 processes ran the real daemon entry with separate temporary data homes, missing vendor executables, random ports and registered throwaway Git worktrees. A test adapter passed a throwing extra-root provider to the production scheduler. In the startup case it failed on entry. In the interval case the startup scan succeeded and the provider failed after readiness on a shortened 20 ms interval. Both wrote the injected error and `unhandledRejection` to their own `state/logs/daemon.log` and exited 1. Startup exited before readiness. The ready daemon logged a bounded graceful shutdown first. Both worktrees survived. This matches `src/daemon/entry.ts:99–105,135–150`.
- [Inferred] The process-wide handler is doing its job for unexpected failures. Only the scheduler knows which calls have no caller to receive a rejection. The existing branch scheduler makes a similar distinction in `src/daemon/resources/daemon-wiring.ts:102–110,164–172`.

## 3. Reference designs and approach comparison

Spring wraps repeated tasks in an error handler so later executions can proceed. node-cron exposes an execution failure to a listener with the underlying error. Both put failure reporting at invocation time. [Spring TaskUtils](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/scheduling/support/TaskUtils.html), [node-cron execution events](https://nodecron.com/event-listening.html)

| Error owner | Effect |
| --- | --- |
| Scheduled callback (recommended, also the design from scratch) | Attach a rejection handler to the scheduled invocation, write a worktree cleanup diagnostic through `options.log` using the existing error formatter, and leave the interval armed. Explicit callers still await the original promise. |
| Shared `runOnce` body | Turning an error into an empty list misreports an incomplete scan as a successful explicit cleanup. Logging and rethrowing still requires a handler at the scheduler. |
| Process handler | At that boundary Node reports a reason and promise. Classifying maintenance errors there would couple the daemon's fatal policy to one task. |

Use the same private `() => void` callback at startup and on each tick. `WorktreeCleanup.runOnce(): Promise<WorkerId[]>` remains the only round implementation and owns single-flight state. This requires no scheduler dependency, public option, second timer or data model. Stop continues to clear the interval and drain the round.

## 4. Performance and bounds

None. Failure handling adds a diagnostic on a failed automatic round. The existing interval, batch limit, retention, cursor and caches stay with the cleaner. While a scheduled round is pending, later ticks can share its existing error handler. This bounds pending handlers and yields one diagnostic per failed round.

## 5. Cross-vendor and cross-platform unification

Every vendor reaches this scheduler through `src/daemon/daemon.ts`. A new vendor needs no cleanup implementation. The Node timer and promise run on macOS, Windows and Linux. Git cancellation and directory removal continue through the existing Git and platform helpers.

## 6. Deletions

Replace the two discarded call sites inside `startWorktreeCleanup` with the shared callback. No migration, prompt or separate retry path is needed.

## 7. Skeleton files

The [scheduler](../src/daemon/worktree-cleanup.ts) retains the public signatures and routes both automatic calls through the compiling callback. Its planning body preserves the failure for measurement. The [tests](../src/daemon/worktree-cleanup.test.ts) cover failure, recovery, explicit rejection and stop. The [documentation index](README.md) links this plan.

## 8. Verification plan

| Scenario | First / Next / User sees | Runnable coverage |
| --- | --- | --- |
| Startup or timer rejection | **First** create an eligible worktree in a temporary repo and make one eligibility read fail. **Next** start the scheduler, or let startup finish before advancing the interval. In the interval case, advance a second tick while the failure is pending. **User sees** one worktree diagnostic containing the cause, with the worktree still present. The next scheduled scan removes the eligible worktree and keeps its branch. | Both cases of `reports rejection at %s and cleans on the next tick` |
| Explicit callers and stop | **First** join a manual round twice and observe the original rejection, then join a failing timer round. **Next** stop the scheduler and advance a tick. **User sees** the same error on explicit calls, zero timers after stop and no further root reads. | `propagates the shared rejection to explicit callers and cancels the interval on stop` |
| In-flight stop and cleanup scope | **First** hold a Git operation open during cleanup. **Next** stop it and create a fresh cleaner. **User sees** recoverable trash and an intact branch. Active or dirty worktrees and paths outside the managed roots remain protected. | Existing `WT3`, dirty-worktree, active-worker and outside-root tests in the same suite |

**Baseline.** Before the skeleton, the full cleanup suite reported 2 failed, 39 passed and 2 unhandled rejections. Only the startup and interval cases failed, each receiving no cleanup diagnostic. The explicit-call and stop control passed. Reproduce the final plan baseline with `pnpm exec vitest run src/daemon/worktree-cleanup.test.ts`. Implementation must turn only the two failures green and remove both unhandled errors. Run `pnpm lint`, `pnpm typecheck`, `pnpm test:related` and `pnpm verify` before pushing.

**Real-environment review.** Capture the full terminal sequence for each trigger, from temporary Git worktree creation through daemon readiness, injected failure, diagnostic, successful next round and normal shutdown. Use an isolated Node process with the same startup or post-readiness injection as section 2, failing only once. Pair this with the full cleanup suite's temporary-worktree, explicit rejection, stop and recovery checks. Record the baseline and final process exit codes. The scheduler has no UI entry point.

**Review rules on the base branch.** The tests advance only the interval and yield to Node's next turn for rejection delivery. The unchanged cleanup suite checks path containment, dirty files, Git abort and trash recovery. The two failing cases are negative controls for the new acceptance assertions. Section 8 maps the plan to runnable cases. Callers join the same promise, so request/result correlation uses its identity and needs no new request ID.

**Other scenario categories.** The next tick after a transient failure covers a state change between scans, and WT3 covers interrupted cleanup. There are no conversation turns, vendor calls, prompt-cache inputs or abnormal CLI events in this path. No stored format or migration changes, and existing trash recovery covers partially removed directories. Month-scale volume leaves scheduling policy unchanged because it operates once per round. No view, cached response, CLI, mesh or Feishu contract changes. The same tests can run on all three operating systems without platform-specific assertions.
