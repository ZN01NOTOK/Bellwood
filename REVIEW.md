# Review rules

These rules tell the Worker giving an [independent verdict](docs/review-and-merge.md#independent-verdict) where to look and what to run, after the general checklist in `src/shared/review.ts` that applies to every PR. A rule here applies only when the PR changes a path that its `Trigger:` names.

## Read this file from main

Reviewers read the copy on `main`, never the copy on the branch under review:

```sh
git fetch origin main
git show origin/main:REVIEW.md    # without an origin remote: git show main:REVIEW.md
```

A PR that edits `REVIEW.md` cannot change the rules it is reviewed against. If `main` has no `REVIEW.md`, skip this layer.

## Before you review

Run both checks before grading any diff or issuing a verdict:

1. **Match the PR head and confirm a clean working tree.** Compare `git rev-parse HEAD` against the PR head commit and check `git status`. If `HEAD` does not match the PR head, or the working tree has unrelated edits or untracked artifacts, stop right away. Report a problem (status "有问题") and state that the branch is `not reviewable` or `unable to review`, naming the commit mismatch or dirty paths so the Project Manager can fix the checkout. Never issue `PASS` or `FAIL` on a mismatched or dirty checkout.
2. **Wait for cloud CI when a PR exists.** If the branch has a PR, run `node scripts/wait-checks.ts <PR>` (never `gh pr checks --watch`, and do not rely on `gh pr checks` alone) before issuing a verdict. If no PR exists yet, run `pnpm test:related` locally instead.

## Match rules by path

1. List the changed files with `git diff --name-only origin/main...HEAD`.
2. A rule applies when at least one changed file matches one of its `Trigger:` patterns. `*` matches inside one path segment, including dotfiles. `**` matches any number of directories, including hidden directories at any nesting depth.
3. For each rule that applies, do what its `Check:` line says. Skip the rest. If no rule applies, skip this layer.
4. In the hand-off, list the rules that applied.

## Grade every finding

Start each finding in the report's "问题" field with one tag:

- `[Important]`: either a defect the diff adds, or a same-root-cause variant of the defect the PR set out to fix left unfixed, shown by a run (a failing test, a reproduction script, or command output); or a violation the diff adds of a written rule in `AGENTS.md`, `docs/`, or this file, naming the rule and the changed line. Only an `[Important]` finding can make the verdict `FAIL`.
- `[Nit]`: anything else found by reading, such as naming, style, structure, or a risk no run has shown. Note it in the report's "问题" field and judge `PASS`, never `FAIL`.
- `[Pre-existing]`: the problem is already on `main`, this PR did not add it, and fixing it is not part of the PR's goal. Note it in the report's "问题" field and judge `PASS`, never `FAIL`.

## Add or remove a rule

Use the [per-fix, second-occurrence and nightly maintenance policy](docs/review-and-merge.md#updating-tests-and-reviewmd). Each rule lists its changed paths under `Trigger:`, the decision a reviewer must make under `Check:`, and the incidents under `Seen in:`.

## Paths that require a review stamp

Before a PR that changes any path below can merge into `main`, its head commit needs a `bellwood/review` status of `success`. After the independent verdict on that head is `PASS`, the Project Manager posts the status with `node scripts/post-review-stamp.ts <PR> --sha <HEAD_SHA> [--account <login>]`. Branch protection requires this status. `.github/workflows/review-stamp.yml` reads this list from `main` and posts `bellwood/review` as `success` itself when a PR touches none of these paths. A new head needs a new stamp. The gate carries it when the head is the clean merge of the previous stamped head and `main` and the PR patch has the same changes. Otherwise, when the patch id still matches the verdict SHA ([a verdict covers a patch](docs/review-and-merge.md#independent-verdict)), the Project Manager posts the stamp on the new head without a new verdict. Patterns match like `Trigger:` patterns.

- Sandboxes and write scopes: `src/daemon/driver/write-scope.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/driver/secret-scan.ts`, `src/daemon/driver/kernel-readonly.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/driver/sandbox-runtime.ts`, `src/daemon/driver/npx-cache.ts`, `src/daemon/driver/npx-launch.ts`, `src/daemon/driver/npm-config.ts`, `src/daemon/driver/npm-cache-query.ts`, `src/daemon/launch.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/router/sandbox.ts`, `src/daemon/watches/**`, `src/vendors/*/readonly*.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/*/settings.ts`, `src/shared/write-scope.ts`, `src/shared/readonly-policy.ts`, `src/shared/secret-paths.ts`, `src/daemon/platform/**`, `apps/windows/crates/fusa-win-helper/**`, `scripts/linux-sandbox-setup.sh`
- Vendor launch arguments: `src/vendors/*/protocol.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/launch.ts`, `src/vendors/*/spec.ts`, `src/vendors/*/capabilities.ts`, `src/vendors/_common/acp/**`
- Ledger storage and schema: `src/daemon/store/**`, `migrations/**`
- Device trust, relay, and Feishu: `src/daemon/mesh/**`, `src/relay/**`, `src/daemon/feishu/**`
- Review mechanism and its gate: `src/shared/review.ts`, `REVIEW.md`, `.github/**`, `scripts/review-stamp-gate.ts`, `scripts/post-review-stamp.ts`, `scripts/pr-body-sync.ts`, `scripts/migration-claims.ts`, `scripts/wait-checks.ts`
- Release and packaging: `scripts/stage-*.ts`, `scripts/build-*.sh`, `scripts/release*.ts`

## Rules

### Worker sandboxes keep the data directory out of reach

Trigger: `src/daemon/driver/write-scope.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/driver/secret-scan.ts`, `src/daemon/driver/kernel-readonly.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/driver/sandbox-runtime.ts`, `src/daemon/driver/npx-cache.ts`, `src/daemon/driver/npx-launch.ts`, `src/daemon/driver/npm-config.ts`, `src/daemon/driver/npm-cache-query.ts`, `src/daemon/launch.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/router/sandbox.ts`, `src/daemon/watches/**`, `src/vendors/*/launch.ts`, `src/vendors/*/readonly*.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/*/settings.ts`, `src/shared/write-scope.ts`, `src/shared/readonly-policy.ts`, `src/shared/secret-paths.ts`, `src/daemon/platform/**`, `apps/windows/crates/fusa-win-helper/**`, `scripts/linux-sandbox-setup.sh`

Check: Normal and read-only Workers still cannot read `state/` (tokens, keys, the database, memory, logs, backups, other sessions' launch directories), `~/.npmrc`, or `run/admin.sock`, on macOS, Linux `bwrap`, and Windows alike. Keep `dataDirDenied` static (never split `state/` into per-launch sibling listings that miss sessions or backups created later). Expand `~/` and match Windows env var names case-insensitively on overridden vendor config paths, and reject symlinks, hardlinks (`nlink > 1`), and `secretGlobs` when snapshotting read-only files outside `state/`. If the deny list cannot be built, or if MXC is unavailable for an outer read-only sandbox on Windows, the launch fails closed (`osSandboxed: false`) instead of running degraded or without the deny list, and callers forward `baseEnv` to sandbox preparation. Read-only probes and Workers keep package caches and logs inside the session temp directory while resolving the same npm installation as native `npx` on PATH. Run `src/shared/write-scope.test.ts`, and keep Linux `bwrap` or Windows cloud jobs green.

Seen in: `c2806c41`/`18936aa8`, `c6eb1731`/`638516a7`, #497, #539, #560, #573, #576, #588

### Vendor launch arguments never widen the permission tier

Trigger: `src/vendors/*/protocol.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/launch.ts`, `src/vendors/*/spec.ts`, `src/vendors/*/capabilities.ts`

Check: No per-call or RPC argument (for example codex `sandbox` or `sandboxPolicy`, an approval mode, an extra writable directory) overrides the permission profile chosen for a read-only or normal Worker. Launch arguments stay in `src/vendors/<vendor>/`.

Seen in: #108, #369

### Read-only Workers never reach a write-capable MCP tool

Trigger: `src/vendors/*/driver.ts`, `src/vendors/*/spec.ts`, `src/vendors/_common/acp/**`, `src/shared/readonly-policy.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/*/readonly*.ts`, `src/vendors/*/protocol.ts`, `src/daemon/driver/mcp-*.ts`

Check: Trace each changed MCP entry point to the decision for the original server and tool in `evaluateReadonlyMcpTool`, its compiled hook plan, or a launch configuration that disables MCP. Check that user and project overrides, plugin sources, OAuth credentials and subagent delegation cannot bypass the Worker policy. Require a test or a real CLI run showing that a write-capable tool never executes through each changed entry point.

Seen in: `bdb85632`, `c067de52`/`2a421897`, `717eeb06`, #501, #539

### Async work stops touching the ledger after shutdown starts

Trigger: `src/daemon/agent-api/**`, `src/daemon/sent-files.ts`, `src/daemon/ledger/**`, `src/daemon/feishu/**`, `src/daemon/provider-manager/**`, `src/daemon/quota/**`, `src/daemon/resources/**`, `src/daemon/worktree-cleanup.ts`, `src/daemon/terminal/**`, `src/daemon/daemon.ts`

Check: After each `await` in a handler, refresh hook, or background job, the code checks `signal.aborted` (or the closing flag) before calling the ledger or database. `close()` or `stop()` cancels in-flight work (including `onBeforeRefresh` / `onRefresh` hooks) and returns a promise that `daemon.ts` awaits before the database closes; a `void` background run has a `.catch` that logs. Retry or backoff waits listen to the same abort signal (such as `setTimeout` from `node:timers/promises` with `{ signal }`). A slot for an open file or upload counts from open until the handle closes.

Seen in: `c69b3b94`, `d23209c2`/`796273fe`, `e5b55fa6`, `2bdf6ff9`/`3ecff0d4`, `ba599181`/`12815bc8`, `3d3bac89`, `d4e3c6b2`, #584

### Restart recovery finishes what the last run left

Trigger: `src/daemon/daemon.ts`, `src/daemon/ledger/ledger.ts`, `src/daemon/ledger/sessions.ts`, `src/daemon/ledger/turn-completions.ts`, `src/daemon/ledger/workers/**`, `src/daemon/ledger/schedules.ts`, `src/daemon/session-tmp.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/process-ledger.ts`, `src/daemon/quota/**`, `src/daemon/store/session-store.ts`, `src/daemon/terminal/**`

Check: Anything the next daemon run needs to finish, deduplicate, or clean up this run's work (a pending receipt, a background wait, an active client-id dedupe window, a process tag nonce, a temp-dir prefix) is persisted or derived from the data directory, never minted fresh on each start. Startup recovery settles every pending record, not one batch or page, before timers, schedules, or new sessions start. Recovery does not re-enqueue dependent work (such as `session.send`) while a prerequisite prep action (such as `worktree.create` or `worktree.sync`) is unfinished, and replaying a prep action after a mid-step crash is idempotent. A test restarts the daemon mid-operation and shows the work completes, preserves its active dedupe window, or reaps its leftovers. For partial quota updates, compare active windows and deadlines before and after reopening the same database.

Seen in: `e9b9ec23`, `6883b2f4`, `12815bc8`, #491, #519, #549

### Database transactions stay synchronous

Trigger: `src/daemon/store/**`, `src/daemon/ledger/**`, `src/daemon/sent-files.ts`

Check: A `db.transaction` callback runs no child process, file I/O, or network I/O (copy files and probe git outside the transaction). Trace code that catches an inner transaction error with the inner writes rolled back.

Seen in: #34, #369

### Caches key on identity, have a limit, and retry failures soon

Trigger: `src/daemon/commands-catalog.ts`, `src/daemon/driver/model-catalog.ts`, `src/daemon/skill-files.ts`, `src/daemon/ledger/loaded-skills.ts`, `src/daemon/platform/win32/**`, `src/daemon/quota/**`, `src/shared/paths.ts`, `src/shared/limits.ts`, `src/web/*-model.ts`

Check: Trace each cache key to the identity of its source, including replacement during an in-flight read. Check the size limit and whether a failed or empty lookup uses the short retry backoff. Apply the [cache bounds](AGENTS.md#caches-and-state-bounds) to new entries.

Seen in: `43d70fad`, `18e2fa2b`/`7df95c32`, `8023745a`/`edcac7bb`, `50ac3399`

### Growing data has a cap in limits.ts

Trigger: `src/daemon/ledger/**`, `src/daemon/feishu/**`, `src/daemon/peers/**`, `src/daemon/side-chat-memory.ts`, `src/daemon/ui-server/**`, `src/daemon/*checker*.ts`, `src/shared/snapshot.ts`, `src/shared/limits.ts`, `src/web/limits.ts`, `test/mock-llm/server.ts`, `src/daemon/store/migrate.ts`, `src/daemon/store/maintenance.ts`

Check: Trace each growing queue, collection, snapshot, response, and command output to its limit and one-month workload in [AGENTS.md](AGENTS.md#caches-and-state-bounds). Bound entry counts alongside byte caps so zero-byte files or empty records cannot bypass a byte limit. Check compression for large responses and cancellation at the streaming byte cap even when `Content-Length` is absent. Keep web-only caps in `src/web/limits.ts` and shared caps in `src/shared/limits.ts`.

Seen in: `2bdf6ff9`, `eb0386bd`, `4ba0f65d`, `50b3d57a`, #508, #523, #573

### Front-end selectors return stable references

Trigger: `src/web/App.tsx`, `src/web/selectors.ts`, `src/web/shell-model.ts`, `src/web/device-hub.ts`, `src/web/**/use*.ts`, `src/web/**/use*.tsx`

Check: With unchanged inputs, follow references from selectors and JSX slots through pane wrappers to memoized children. Check that a background Worker pulse leaves unrelated components idle and that changed inputs invalidate the cached result.

Seen in: `43d70fad`, `473db164`, `0fc0e181`, `f52e5e95`, `9dd20f40`, #541

### Stale in-flight requests never overwrite newer state or navigation

Trigger: `src/web/**`, `src/daemon/actions/**`, `src/daemon/handlers.ts`, `src/daemon/mesh/**`, `src/daemon/peers/**`

Check: Trace web query cache writes through `queryGenerationOf` or `guardedQueryFn`, verifying that refresh, save, invalidation, and retry advance or validate the same generation even when stale data returns. For async UI continuations (scroll jumps, `onClose`/`onDone`, `window.open`, focus restore), recheck that the target item, device, tab, and surface are still active before mutating UI or triggering side effects, and cancel orphaned flows on leave or unmount. On the daemon and peer proxies, claim the invalidation or generation token *before* awaiting upstream calls, recheck session, peer, target liveness, and `flowId` before committing or tearing down state, never let a stale or rejected (4xx/5xx) action tear down a newer flow, and serialize actions or protocol handlers that share a target.

Seen in: `2c3ff071`, `c58bac01`/`73e911b0`, `755269d9`, `9f2269fa`, `c8241fe9`, #410, #491, #551, #592, #593

### Interface changes come with a real-browser render

Trigger: `src/web/App.tsx`, `src/web/components/**`, `src/web/ui/**`, `src/web/styles.css`, `src/web/mobile/**`, `src/web/stick-scroll.ts`, `src/web/useStickToBottom.ts`, `src/web/useVirtualRows.ts`, `src/web/useMediaQuery.ts`

Check: Inspect the changed screen at wide and narrow widths and across font scales (`Default` and `XL`) against the [UI standard](docs/ui-standard.md) in a real-browser render of the isolated instance ([verify on the real surface](docs/review-and-merge.md#verify-on-the-real-surface)). Verify that dynamic labels, long unbreakable filenames or versions (`overflow-wrap: anywhere` or `min-w-0 truncate`), counts, dialogs, narrow-header grids (`minmax(0, 1fr)`), split-pane thresholds at `XL` scale, and hit targets do not clip or overlap even without horizontal overflow, that focus indicators stay visible, and that mounting an async panel or closing a drawer does not steal focus from another active input. For scroll-follow or virtual-list changes, check initial send, small upward scroll or key navigation, jump targets, and window resize on both Chromium and WebKit.

Seen in: `0fc0e181`, `a55ca6f0`, #382, #469, `59358e6e`, #541, #549, #551, #552, #554, #590, #593

### A rewrite keeps what the old code guaranteed

Trigger: `src/web/**`

Check: When a PR replaces, moves, or rebuilds a component, hook, or layout path, every guarantee of the old version survives or the PR body names it as intentionally dropped: fallbacks for unknown values (such as an unknown vendor), read-only and archived states, unsaved-draft guards across every navigation surface (including persistent top bars), return-target and preview navigation across route changes, existing actions (such as a diff view), scroll-follow contracts, and the performance limits its guards enforced. Trace affected assertions in sibling suites when a contract changes. Replace deleted tests and guards with equivalent coverage for every retained guarantee. Bringing back a technique that a guard banned comes with before and after numbers showing that the regression the guard blocked does not return.

Seen in: `9dd20f40`, #436, #546, #550, #551, #552, #554, #556, #590, #594

### Feishu operations route through transport.ts and settle error and replay state

Trigger: `src/daemon/feishu/**`

Check: Route new Feishu operations through the transport interface. For inbound replay, trace cursor advancement through successful handling, including retries and handoff. Verify that every transient-error path (including stream-card opening, finalization, and inbound drain) settles or clears its error state once delivery recovers without swallowing a newer error.

Seen in: `f294936b`/`a4d5ca8d`, `5a2a2f03`, #411, #583

### Child processes are tracked and gone before cleanup

Trigger: `src/daemon/driver/**`, `src/daemon/git/gh.ts`, `src/daemon/git/git.ts`, `src/daemon/handover/**`, `src/daemon/open-file.ts`, `src/daemon/pick-folder.ts`, `src/daemon/platform/**`, `src/daemon/setup/**`, `src/daemon/provider-manager/**`, `src/daemon/terminal/**`, `src/vendors/_common/setup/**`, `src/daemon/process-ledger.ts`, `test/e2e/harness.ts`, `test/spawn-guard.ts`, `test/smoke/**`, `src/daemon/self-reload.ts`, `scripts/test-related.ts`

Check: New long-lived child processes inside allowlisted raw-spawn modules or PTY drivers go through `trackChild` or `processLedger.track` (or exit with the daemon), so a crash leaves nothing behind after the next start. A `close()` that aborts child processes (such as version or credential probes) passes an `AbortSignal` and waits for each child to emit `close` before resolving. Tests stop the daemon and wait for it and its children to exit before deleting temporary `AGENT_HUB_HOME`, never hiding `ENOTEMPTY` behind `rmSync` retries. Check cancellation and immediate retry while a child is still running.

Seen in: `6af05c80`, `4b557b03`, `601cb7cb`, #509, #517, #584

### Tests wait for events, not for time

Trigger: `**/*.test.ts`, `**/*.test.tsx`, `test/**`

Check: Wait for an observable event or advance fake timers instead of sleeping on real time. Pin dates used in formatting or comparisons. Trace timing helpers to what they measure and check that each timeout leaves twice the slowest observed CI runtime, use the observable cause of a slowdown for performance assertions, and verify platform skips distinguish a permission refusal from a missing prerequisite.

Seen in: `12633961`, `d82bae28`, #397, `d5b74cfd`, `0164074a`, #536

### Persisted fields have a reader and dual retention bounds

Trigger: `migrations/**`, `src/daemon/ledger/**`, `src/daemon/feishu/store.ts`, `src/daemon/file-cleanup.ts`, `src/shared/resource-registry.ts`

Check: Every newly persisted column, JSON field, or artifact directory has a live production reader (no write-only blobs such as raw tool inputs or consumed handover preambles). Every growing table or directory has both age and count or byte caps in `src/shared/limits.ts`, and retention tests seed realistic production volumes and message distributions.

Seen in: `01ec18ad`, `9c3254de`, #541

### Detached child processes and temp dirs stay inside the session boundary

Trigger: `src/daemon/launch.ts`, `src/daemon/handlers.ts`, `src/daemon/setup/**`, `src/daemon/driver/**`, `src/daemon/terminal/**`, `src/daemon/git/branches.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/session-tmp.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/watches/**`, `src/daemon/worktree-cleanup.ts`, `src/daemon/resources/**`, `scripts/**`, `src/daemon/git/relay-carry.ts`

Check: Trace each detached descendant to its session tag, private temp directory and, on Windows, its kill-on-close job. Recovery must distinguish data directories across restarts. Reap only verified session-owned objects, recheck identity at deletion, and distinguish an absent repository from a failed scan when settling cleanup decisions. For git cleanup, verify merge evidence survives reverts and custom merge drivers without executing repository code. Surface failures and retained dirty worktrees to the user.

Seen in: `600067d6`, `60e0ab75`, `ac55c10f`, `ba599181`/`ea9ff72f`, `ba599181`/`12815bc8`, `e3da4c13`, #497, #523, #536, #549

### Launch fingerprints stay stable across unrelated sessions and background edits

Trigger: `src/daemon/launch.ts`, `src/daemon/router/sandbox.ts`, `src/daemon/driver/base-driver.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/side-chat-memory.ts`, `src/shared/launch.ts`, `src/shared/readonly-policy.ts`

Check: Verify that every input hashed into `launchFingerprint` (prompt prefix, settings, skills, `readonlyPolicy`, `dataDirDenied`) depends only on this session's own configuration, never on sibling sessions, directory listings under `state/`, or routine background edits (such as memory or external plugin updates) that would kill and relaunch live sessions on the next `deliverNext`.

Seen in: #434, #573

### Text shipped to agents holds in any project

Trigger: `src/daemon/prompt.ts`, `src/daemon/router/prompt.ts`, `src/daemon/project-catalog/prompt.ts`, `src/daemon/handover/**`, `src/daemon/ledger/**`, `src/shared/review.ts`, `src/shared/task-graph-skill.ts`, `src/shared/worker.ts`, `src/hub/**`, `src/vendors/*/spec.ts`, `src/vendors/*/handover.ts`, `src/vendors/*/driver.ts`

Check: Read changed agent-facing instructions as a user of another toolchain, shell, or project with no git or CI. Check that each prerequisite is explicit and examples leave other supported workflows possible. Keep unconditional Bellwood development rules in the repository instructions.

Seen in: `2ede7cc6`, `7eaeea84`, #402

### A result is matched to its request by an id both carry

Trigger: `src/web/**`, `src/daemon/**`

Check: Code that decides whether a request, retry, or round has finished, or which request or round an event, row, or snapshot belongs to, matches an id or monotonic sequence that the request or writer carries and every result echoes: the HTTP reply, change events, and snapshots. It never infers the answer from timestamps such as `updatedAt`, from change `seq`, from display or error text equality (where distinct failures share the same message), from versions or counters the page assigns itself, or from whether the reply or the event arrived first. A request the user can repeat carries a client-generated id that the daemon accepts once and rejects on repeat across retries, close, and daemon restarts while its window is active. Tests cover the result arriving before the HTTP reply, after it, and through a resync that returns unchanged data. Ordering guards on cache writes and in-flight continuations follow "Stale in-flight requests never overwrite newer state or navigation" instead.

Seen in: #449, #453, #514, #549, #581, #583

### PM-owned queues and background jobs handle archive, unarchive, and owner teardown

Trigger: `src/daemon/ledger/persona.ts`, `src/daemon/ledger/schedules.ts`, `src/daemon/ledger/task-graphs/**`, `src/daemon/ledger/workers/**`, `src/daemon/ledger/pm-*.ts`

Check: Every ledger-backed queue, schedule, or background runner owned by a PM, task graph, or Worker excludes archived PMs from selection, ordering, and wakeups. When `archivePm` aborts in-flight background work, it leaves a clean resumable state (such as restoring `next_run_at`) so `unarchivePm` does not leave the item stuck. When a parent task graph finishes or cancels or a Worker ends, child background work bound to it closes in the same transaction instead of continuing to poll or hold quota. Tests cover archiving while active or queued, unarchiving afterward, and finishing or cancelling the owning graph or Worker.

Seen in: `59358e6e`, #497

### Ledger state invariants hold across every transition and reader path

Trigger: `src/daemon/ledger/**`, `src/shared/pm-agenda.ts`, `src/daemon/first-run-pm.ts`, `src/daemon/agent-api/server.ts`

Check: When a PR adds or tightens a ledger state rule (such as slot admission, `notStarted` message queueing, watch suppression, memory reconciliation, or seat-kind gating between `side_chat` and task `worker`), list every sibling transition and reader path over that state and verify none bypasses it. Prefer one shared helper, predicate, or SQLite trigger over duplicating the condition across callers (such as auto-dispatch vs resume, sandbox approval, decision, or `worker send`; `onWorktreeCreated` vs `worktreeSyncedIn`; `launch-context.ts` vs `workers/queries.ts`; or `pmAgendaOf` SQL ordering vs `agendaLinesOf` and `isPmAgendaItemOpen`).

Seen in: `59358e6e`, #491, #497, #494, #502, #509, #541, #573

### Later events never overwrite an earlier stop, failure, or source classification

Trigger: `src/daemon/ledger/workers/**`, `src/daemon/ledger/loaded-skills.ts`, `src/daemon/quota/**`, `src/vendors/_common/acp/**`, `src/vendors/*/driver.ts`, `src/vendors/*/protocol.ts`

Check: Trace state that records why a turn stopped or failed, where a persisted entry originated, or which quota/auth errors remain active on a bucket across trailing and interleaved events (a tool completion between or after text chunks of the same message, `max_tokens`, shutdown or crash after a user stop, or a later model read of a user-sourced item). Verify that a later event never clears or overwrites an earlier classification before settlement, while a newer bucket transition clears only the state it supersedes (for example a fresh quota or rate-limit clears an older `auth_failed` on the same bucket, whereas short-window recovery preserves a still-active long-window rejection).

Seen in: #480, #505, #519, #561, #579

### Vendor drivers and test doubles match the real CLI contract

Trigger: `src/vendors/**`, `test/eval/**`, `test/blind-walkthrough/**`

Check: Verify that launch arguments, capability and effort values, wire payloads, session or transcript directory layouts, resume error-fallback whitelists, and error shapes match each targeted vendor's real CLI implementation (using shared helpers such as `checklistLaunchArgs` and `checkEffort` parameterized by vendor instead of assuming one vendor's format). Prove vendor behavior on the real CLI per [verify on the real surface](docs/review-and-merge.md#verify-on-the-real-surface).

Seen in: #386, #501, #504, #537, #572, #576, #584

### A guard detects changes to the behavior it protects

Trigger: `**/*.test.ts`, `**/*.test.tsx`, `scripts/**`

Check: When a PR changes a guard, verify a negative control in a fixture or a temporary copy of the guarded input. For example, remove the actual copy step from a packaging script or remove the index from the actual query. A matching comment, a second copy of the query, a keyword elsewhere in the document, a regex crossing `}` block boundaries (parse balanced blocks or AST instead), filesystem iteration order, or asserting only after a catch-all `settle()`/`runControl` pass must not make the guard pass. Retiring a manual review rule requires a negative control showing automated tests fail when the guarded default or behavior breaks. For checks over a growing release or evidence history, also try appending a valid record.

Seen in: #400, #486, #500, #515, #517, #521, #522, #554, #562, #573, #577, #583

### A passing verification result identifies the check that ran

Trigger: `scripts/verification-matrix*.ts`, `test/eval/**`, `test/blind-walkthrough/**`, `test/mock-llm/**`, `test/windows/**`, `.github/workflows/**`

Check: When a PR changes how verification results are scored or published, trace a passing result back to the completed scenario or job step on the claimed platform and commit. Exercise a missing or skipped check with the surrounding job still green. When a gate publishes a verdict or returns an exit status, verify that the missing evidence reaches that final output.

Seen in: #504, #506, #508, #521, #560

### Instance settings reach the process that uses them

Trigger: `docs/linux.md`, `README*.md`, `test/blind-walkthrough/**`

Check: When an instruction changes how an instance receives its settings, follow the documented command or harness launcher through the service manager or desktop launcher to the process that reads the setting. For multi-instance instructions, run the example against a second instance and verify which data directory and vendor configuration the receiving process uses.

Seen in: #504, #515
