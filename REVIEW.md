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

Before a PR that changes any path below can merge into `main`, branch protection requires a `bellwood/review` status of `success` on its head commit. `.github/workflows/review-stamp.yml` reads this list from `main` and posts `success` itself when a PR touches none of these paths. A new head needs a new stamp. The gate carries a prior stamp when the head is the clean merge of the previous stamped head and `main` with the same PR patch. On a merge queue commit, the gate posts `success` only when every PR the commit contains has a `success` on its head. Otherwise, follow [the review stamp policy](docs/review-and-merge.md#merging-and-post-merge) and [a verdict covers a patch](docs/review-and-merge.md#independent-verdict). Patterns match like `Trigger:` patterns.

- Sandboxes and write scopes: `src/daemon/driver/write-scope.ts`, `src/daemon/driver/win32-sandbox.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/driver/secret-scan.ts`, `src/daemon/driver/kernel-readonly.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/driver/sandbox-runtime.ts`, `src/daemon/driver/npx-cache.ts`, `src/daemon/driver/npx-launch.ts`, `src/daemon/driver/npm-config.ts`, `src/daemon/driver/npm-cache-query.ts`, `src/daemon/driver/pm-memory-dirs.ts`, `src/daemon/launch.ts`, `src/daemon/ledger/workers/sandbox.ts`, `src/daemon/memory/env-store.ts`, `src/daemon/memory/snapshot.ts`, `src/daemon/memory/fs-helpers.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/router/sandbox.ts`, `src/daemon/watches/**`, `src/vendors/*/readonly*.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/agy/gemini-dir.ts`, `src/vendors/*/settings.ts`, `src/shared/write-scope.ts`, `src/shared/readonly-policy.ts`, `src/shared/secret-paths.ts`, `src/shared/memory-env.ts`, `src/daemon/platform/**`, `apps/windows/crates/fusa-win-helper/**`, `scripts/linux-sandbox-setup.sh`
- Vendor launch arguments: `src/vendors/*/protocol.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/launch.ts`, `src/vendors/*/spec.ts`, `src/vendors/*/capabilities.ts`, `src/vendors/_common/acp/**`
- Ledger storage and schema: `src/daemon/store/**`, `migrations/**`
- Device trust, relay, and Feishu: `src/daemon/mesh/**`, `src/relay/**`, `src/daemon/feishu/**`, `src/daemon/proxy.ts`
- Review mechanism and its gate: `src/shared/review.ts`, `REVIEW.md`, `.github/**`, `scripts/review-stamp-gate.ts`, `scripts/post-review-stamp.ts`, `scripts/pr-body-sync.ts`, `scripts/migration-claims.ts`, `scripts/wait-checks.ts`
- Release and packaging: `scripts/stage-*.ts`, `scripts/build-*.sh`, `scripts/release*.ts`

## Rules

### Worker sandboxes keep writes and normal Worker reads out of the data directory

Trigger: `src/daemon/driver/write-scope.ts`, `src/daemon/driver/win32-sandbox.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/driver/secret-scan.ts`, `src/daemon/driver/kernel-readonly.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/driver/sandbox-runtime.ts`, `src/daemon/driver/npx-cache.ts`, `src/daemon/driver/npx-launch.ts`, `src/daemon/driver/npm-config.ts`, `src/daemon/driver/npm-cache-query.ts`, `src/daemon/driver/pm-memory-dirs.ts`, `src/daemon/launch.ts`, `src/daemon/ledger/workers/sandbox.ts`, `src/daemon/memory/env-store.ts`, `src/daemon/memory/snapshot.ts`, `src/daemon/memory/fs-helpers.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/watches/**`, `src/vendors/*/launch.ts`, `src/vendors/*/readonly*.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/agy/gemini-dir.ts`, `src/vendors/kimi/driver.ts`, `src/vendors/*/settings.ts`, `src/shared/write-scope.ts`, `src/shared/readonly-policy.ts`, `src/shared/secret-paths.ts`, `src/shared/memory-env.ts`, `src/daemon/platform/**`, `apps/windows/crates/fusa-win-helper/**`, `scripts/linux-sandbox-setup.sh`

Check: Normal Workers cannot read `state/` or `~/.npmrc` or connect to `run/admin.sock` on macOS, Linux `bwrap`, or Windows; read-only Workers read what the PM reads but write only to their temp dir and vendor runtime paths, never `dataDir`, worktrees, or the memory snapshot root. Resolve symlinks, missing tails, and dangling links before `scopeAllowsWrite` or `extraReadable` checks so links to `state/` cannot enter writable prompts or carve exceptions out of `state/`. Expand `~/` and match Windows env var names case-insensitively on overridden config paths; when snapshotting read-only files outside `state/`, stage into a fresh `mkdtempSync` directory (`O_CREAT|O_EXCL`, never a fixed path with `rmSync`) and reject symlinks, hardlinks (`nlink > 1`), and `secretGlobs`. Fail closed (`osSandboxed: false`) when the deny list cannot be built; keep `hub watch` and `mcp-probe` strictly MXC-only on Windows (with `mcp-probe` keeping regular Worker read isolation via `workerReadBoundary`), and when read-only Workers or `side_chat` use `win32_fusa_fallback`, enforce `--worker readonly` (never `allowWin32WorkerWorktreeAcl`) with vendor-level write-tool/MCP denial. Forward `baseEnv` to sandbox preparation, align sandbox prompt boundary text with actual OS vs `vendor_native` enforcement and effective writable `addDirs`, and keep read-only package caches and logs inside the session temp dir while resolving the same npm installation as native `npx` on PATH. Run `src/shared/write-scope.test.ts` and keep Linux `bwrap` and Windows CI green.

Seen in: `c2806c41`/`18936aa8`, `c6eb1731`/`638516a7`, #497, #539, #560, #573, #576, #588, #602, #626, #657

### Vendor launch arguments never widen the permission tier

Trigger: `src/vendors/*/protocol.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/launch.ts`, `src/vendors/*/spec.ts`, `src/vendors/*/capabilities.ts`, `src/vendors/_common/acp/**`

Check: No per-call or RPC argument (for example codex `sandbox` or `sandboxPolicy`, an approval mode, an extra writable directory) overrides the permission profile chosen for a read-only or normal Worker. Derive `launchArgs` and `launchEnv` from the finalized sandbox/readonly mode rather than a pre-wrap probe that can flip before spawn.

Seen in: #108, #369, #626

### Read-only Workers never reach a write-capable MCP tool

Trigger: `src/vendors/*/driver.ts`, `src/vendors/*/spec.ts`, `src/vendors/_common/acp/**`, `src/shared/readonly-policy.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/agy/gemini-dir.ts`, `src/vendors/*/readonly*.ts`, `src/vendors/*/protocol.ts`, `src/daemon/driver/mcp-*.ts`

Check: Trace each changed MCP entry point to the decision for the original server and tool in `evaluateReadonlyMcpTool`, its compiled hook plan, or a launch configuration that disables MCP. Check that user and project overrides, plugin sources, OAuth credentials and subagent delegation cannot bypass the Worker policy. Require a test or a real CLI run showing that a write-capable tool never executes through each changed entry point.

Seen in: `bdb85632`, `c067de52`/`2a421897`, `717eeb06`, #501, #539, #626

### Async work stops touching the ledger after shutdown starts

Trigger: `src/daemon/agent-api/**`, `src/daemon/handlers.ts`, `src/daemon/sent-files.ts`, `src/daemon/ledger/**`, `src/daemon/feishu/**`, `src/daemon/provider-manager/**`, `src/daemon/quota/**`, `src/daemon/resources/**`, `src/daemon/worktree-cleanup.ts`, `src/daemon/terminal/**`, `src/daemon/daemon.ts`

Check: After each `await` in a handler, refresh hook, or background job, the code checks `signal.aborted` (or the closing flag) before calling the ledger or database. `close()` or `stop()` cancels in-flight work (including `onBeforeRefresh` / `onRefresh` hooks) and returns a promise that `daemon.ts` awaits before the database closes; a `void` background run has a `.catch` that logs. Retry or backoff waits listen to the same abort signal (such as `setTimeout` from `node:timers/promises` with `{ signal }`). A slot for an open file or upload counts from open until the handle closes.

Seen in: `c69b3b94`, `d23209c2`/`796273fe`, `e5b55fa6`, `2bdf6ff9`/`3ecff0d4`, `ba599181`/`12815bc8`, `3d3bac89`, `d4e3c6b2`, #584, #640, #643

### Restart recovery finishes what the last run left

Trigger: `src/daemon/daemon.ts`, `src/daemon/ledger/ledger.ts`, `src/daemon/ledger/sessions.ts`, `src/daemon/ledger/turn-completions.ts`, `src/daemon/ledger/workers/**`, `src/daemon/ledger/schedules.ts`, `src/daemon/session-tmp.ts`, `src/daemon/session-tmp-paths.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/process-ledger.ts`, `src/daemon/quota/**`, `src/daemon/store/session-store.ts`, `src/daemon/terminal/**`

Check: Persist or derive from the data directory everything the next run needs to finish, deduplicate, or reap this run's work (receipts, waits, active client-id dedupe windows, tag nonces, temp-dir prefixes), never minting it fresh on startup. Settle every pending record (including stranded queued/in-flight messages on ended Workers), not a single batch, before starting timers, schedules, or sessions. Do not re-enqueue dependent work (such as `session.send`) while prep actions (`worktree.create`, `worktree.sync`) remain unfinished, and keep prep replay idempotent. Test restarting mid-operation, and for partial quota updates compare active windows and deadlines across a database reopen.

Seen in: `e9b9ec23`, `6883b2f4`, `12815bc8`, #491, #519, #549, #600

### Database transactions stay synchronous

Trigger: `src/daemon/store/**`, `src/daemon/ledger/**`

Check: Trace code that catches an inner transaction error with the inner writes rolled back (`src/daemon/resources/registry.test.ts` guards async transaction callbacks, direct sync file/process I/O outside `p.after.push`, and network or child-process imports in `store/` and `ledger/`).

Seen in: #34, #369

### Caches key on identity, have a limit, and retry failures soon

Trigger: `src/daemon/commands-catalog.ts`, `src/daemon/driver/model-catalog.ts`, `src/daemon/memory/env-store.ts`, `src/daemon/skill-files.ts`, `src/daemon/ledger/loaded-skills.ts`, `src/daemon/platform/win32/**`, `src/daemon/quota/**`, `src/shared/paths.ts`, `src/web/*-model.ts`

Check: Trace each cache key to the identity of its source, including replacement during an in-flight read. Check the size limit and whether a failed or empty lookup uses the short retry backoff. Apply the [cache bounds](AGENTS.md#caches-and-state-bounds) to new entries.

Seen in: `43d70fad`, `18e2fa2b`/`7df95c32`, `8023745a`/`edcac7bb`, `50ac3399`

### Growing data has a cap in limits.ts

Trigger: `src/daemon/ledger/**`, `src/daemon/feishu/**`, `src/daemon/memory/snapshot.ts`, `src/daemon/peers/**`, `src/daemon/proxy.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/terminal/**`, `src/daemon/ui-server/**`, `src/daemon/*checker*.ts`, `src/shared/snapshot.ts`, `src/shared/limits.ts`, `src/web/limits.ts`, `test/mock-llm/server.ts`, `src/daemon/store/migrate.ts`, `src/daemon/store/maintenance.ts`

Check: Trace each growing queue, collection, snapshot, response, and command output to its limit and one-month workload in [AGENTS.md](AGENTS.md#caches-and-state-bounds). Bound entry counts alongside byte caps so zero-byte files or empty records cannot bypass a byte limit, and enforce compression and streaming byte-cap cancellation even when `Content-Length` is absent, tearing down decoded streams bidirectionally (`stream.pipeline`, never one-way `.pipe()` into a decoder) so disconnects, `AbortSignal`, and `body.cancel()` never hang. Remove listeners on long-lived objects (such as session exit promises) when repeatable waits settle early, and use an unsubscribable listener set instead of `.then()` on a long-lived pending promise (`src/daemon/resources/registry.test.ts` guards paired `AbortSignal` `abort` listener removal).

Seen in: `2bdf6ff9`, `eb0386bd`, `4ba0f65d`, `50b3d57a`, #409, #508, #523, #573, #615, #651

### Front-end selectors return stable references

Trigger: `src/web/App.tsx`, `src/web/selectors.ts`, `src/web/device-hub.ts`, `src/web/*-model.ts`, `src/web/**/use*.ts`, `src/web/**/use*.tsx`

Check: With unchanged inputs, follow references from selectors, memoized pane props (never raw fleet lists that churn on background pulses), and JSX slots through pane wrappers to memoized children. Check that a background Worker pulse leaves unrelated components idle and that changed inputs invalidate the cached result.

Seen in: `43d70fad`, `473db164`, `0fc0e181`, `f52e5e95`, `9dd20f40`, #541, #648

### Stale in-flight requests never overwrite newer state or navigation

Trigger: `src/web/**`, `src/daemon/actions/**`, `src/daemon/feishu/**`, `src/daemon/handlers.ts`, `src/daemon/mesh/**`, `src/daemon/peers/**`, `src/daemon/worktree-cleanup.ts`

Check: Verify that every web query refresh, invalidation, retry, and `save`, `.setQueryData`, or `.setQueriesData` path claims its generation ticket before awaiting writes and advances or validates the matching `queryGenerationOf` key (using prefix advancement when `gcTime: 0` can evict keys), including multi-cache writes and conditional branches. `src/web/query-write-guard.test.ts` enforces only that each non-legacy cache-writing scope advances a generation, not key matching, pre-await claims, or invalidation paths. In async UI callbacks and continuations (mutation `onSuccess`/`onError`, bind-code/auth replies, scroll jumps, `onClose`/`onDone`, `window.open`, focus restore), recheck component liveness, active target (`device`, `hostKey`, `projectId`, `roleId`, `owner`), and a monotonic sheet/open instance id rather than just entity keys after close-and-reopen, and cancel orphaned flows or pending navigations on leave, unmount, or `<Activity mode="hidden">` effect cleanup. On daemons, Feishu sync, and peer proxies, claim generation or invalidation tokens before awaiting upstream calls, advance cutoff watermarks even when no bridge is currently bound, check terminal phase before retiring from response fallbacks, recheck session/peer/tombstone/flow liveness after every `await` before committing or tearing down state, and serialize handlers sharing a target.

Seen in: `2c3ff071`, `c58bac01`/`73e911b0`, `755269d9`, `9f2269fa`, `c8241fe9`, #410, #491, #551, #592, #593, #594, #600, #605, #643, #648

### Interface changes come with a real-browser render

Trigger: `src/web/App.tsx`, `src/web/components/**`, `src/web/ui/**`, `src/web/styles.css`, `src/web/mobile/**`, `src/web/stick-scroll.ts`, `src/web/useStickToBottom.ts`, `src/web/useVirtualRows.ts`, `src/web/useMediaQuery.ts`

Check: Inspect the changed screen at wide and narrow widths and at `Default` and `XL` font scales against `src/shared/ui-tokens.ts`, `src/shared/ui-rules.ts`, and the [UI standard](docs/ui-standard.md) in a real-browser render of an isolated instance ([verify on the real surface](docs/review-and-merge.md#verify-on-the-real-surface)). Check that dynamic labels, multi-digit IDs, unbreakable names or versions, narrow-header grids (`minmax(0, 1fr)`), dialog titles next to action toolbars, `XL` split-pane thresholds, and scrolled pages under floating or sticky controls never clip, overlap, or hijack clicks (`elementFromPoint`), that truncated headings or labels carry a `title` attribute, and that badges, concentric radii (`embedded` controls), focus outlines, and overlays stay inside fixed shell boundaries without visual slicing or hit-target splitting. Verify interactive `:hover`/`:active` states and computed radii render (watch for Tailwind v4 `@layer utilities` overriding `@layer components` and later CSS rules overriding earlier control classes), destructive or submit controls stay outside a card or toggle's primary click center, focus rings stay visible, async mounts or drawer closes do not steal focus, and disclosure states reset per `src/shared/ui-rules.ts`. For scroll-follow, virtual-list, or single-scroll changes, verify initial send, small upward scroll or key navigation, input focus not resetting scroll, jump targets, and resize on Chromium and WebKit.

Seen in: `0fc0e181`, `a55ca6f0`, #382, #469, `59358e6e`, #541, #549, #551, #552, #554, #556, #590, #593, #594, #608, #614, #635, #647, #649, #664

### A rewrite keeps what the old code guaranteed

Trigger: `src/web/**`

Check: When replacing, moving, or restyling a component, hook, CSS rule, or layout path, keep every guarantee of the old version or name it as intentionally dropped in the PR body: every sibling or secondary host sharing a restyled component or CSS class (such as expanded dialogs and non-settings drawers), unknown-value fallbacks, read-only/archived/error-recovery states, closed-surface background subscriptions (such as cached quota retention), device-scope boundaries, unsaved-draft guards on every navigation surface (including persistent top bars), cached local target revalidation on reopen or retry, breakpoint DOM and state preservation, return-target and preview navigation, pointer-capture and double-click event delivery in real browsers, scroll-follow contracts, and guarded performance limits. Sync `src/shared/ui-tokens.ts`, `src/shared/ui-rules.ts`, sibling tests, and deleted guards for any changed contract. Restoring a banned technique requires before-and-after measurements proving no regression.

Seen in: `9dd20f40`, #436, #546, #550, #551, #552, #554, #556, #590, #593, #594, #611, #624, #631, #635, #646, #648, #649, #664

### Feishu replay and transient-error paths settle cleanly

Trigger: `src/daemon/feishu/**`

Check: For inbound replay, trace cursor advancement through successful handling, including retries and handoff. Verify that every transient-error path (including stream-card opening, finalization, and inbound drain) settles or clears its error state once delivery recovers without swallowing a newer error (`src/daemon/resources/registry.test.ts` confines `@larksuiteoapi/node-sdk` to `sdk.ts` and `./sdk.ts` imports to `context.ts`).

Seen in: `f294936b`/`a4d5ca8d`, `5a2a2f03`, #411, #583

### Child processes are tracked and gone before cleanup

Trigger: `src/daemon/driver/**`, `src/daemon/git/gh.ts`, `src/daemon/git/git.ts`, `src/daemon/handover/**`, `src/daemon/open-file.ts`, `src/daemon/pick-folder.ts`, `src/daemon/platform/**`, `src/daemon/setup/**`, `src/daemon/provider-manager/**`, `src/daemon/terminal/**`, `src/vendors/_common/setup/**`, `src/daemon/process-ledger.ts`, `test/e2e/harness.ts`, `test/spawn-guard.ts`, `test/smoke/**`, `src/daemon/self-reload.ts`, `scripts/test-related.ts`

Check: Inside allowlisted raw-spawn modules or PTY drivers, verify new long-lived child processes go through `trackChild` or `processLedger.track` (or exit with the daemon). A `close()` that aborts child processes (such as version or credential probes) passes an `AbortSignal` and waits for each child to emit `close` before resolving. Tests stop the daemon and wait for it and its children to exit before deleting temporary `AGENT_HUB_HOME` (`src/wall-clock-guard.test.ts` forbids `maxRetries` on `rm`/`rmSync`). Check cancellation and immediate retry while a child is still running.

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

Trigger: `src/daemon/launch.ts`, `src/daemon/handlers.ts`, `src/daemon/setup/**`, `src/daemon/driver/**`, `src/daemon/terminal/**`, `src/daemon/git/branches.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/platform/win32/fs-safe.ts`, `src/daemon/session-tmp.ts`, `src/daemon/session-tmp-paths.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/watches/**`, `src/daemon/worktree-cleanup.ts`, `src/daemon/resources/**`, `scripts/**`, `src/daemon/git/relay-carry.ts`

Check: Trace each detached descendant to its session tag, private temp dir, and Windows kill-on-close job. Recovery must distinguish data directories across restarts. Reap only verified session-owned targets: strip POSIX trailing slashes before `lstatSync` (trailing `/` follows symlinks), avoid cross-function `existsSync` pre-checks that skip dangling symlinks past symlink guards (`src/daemon/resources/registry.test.ts` guards same-scope `existsSync`-gated `lstatSync`), recheck identity at deletion, and distinguish an absent repo from a failed scan. For git cleanup, verify merge evidence survives reverts and custom merge drivers without running repo code, and surface failures or dirty worktrees to the user.

Seen in: `600067d6`, `60e0ab75`, `ac55c10f`, `ba599181`/`ea9ff72f`, `ba599181`/`12815bc8`, `e3da4c13`, #497, #523, #536, #549, #598, #600

### Launch fingerprints stay stable across unrelated sessions and background edits

Trigger: `src/daemon/launch.ts`, `src/daemon/driver/base-driver.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/side-chat-memory.ts`, `src/shared/launch.ts`, `src/shared/readonly-policy.ts`

Check: Verify that every input hashed into `launchFingerprint` (prompt prefix, settings, skills, `readonlyPolicy` including its `workerReadBoundary`) depends only on this session's own configuration, never on sibling sessions, directory listings under `state/`, or routine background edits (such as memory or external plugin updates) that would kill and relaunch live sessions on the next `deliverNext`.

Seen in: #434, #573, #602

### Text shipped to agents holds in any project

Trigger: `src/daemon/prompt.ts`, `src/daemon/router/prompt.ts`, `src/daemon/project-catalog/prompt.ts`, `src/daemon/handover/**`, `src/daemon/ledger/**`, `src/shared/hub-manual.ts`, `src/shared/review.ts`, `src/shared/orchestration-skill.ts`, `src/shared/task-graph-skill.ts`, `src/shared/worker.ts`, `src/hub/**`, `src/vendors/*/spec.ts`, `src/vendors/*/handover.ts`, `src/vendors/*/driver.ts`

Check: Read changed agent-facing instructions as a user of another toolchain, shell, or project with no git or CI. Check that each prerequisite is explicit and examples leave other supported workflows possible. Keep unconditional Bellwood development rules in the repository instructions.

Seen in: `2ede7cc6`, `7eaeea84`, #402

### A result is matched to its request by an id both carry

Trigger: `src/web/**`, `src/daemon/**`

Check: Match request, retry, restart-epoch, and round outcomes by an id or monotonic causal sequence carried by the request or writer and echoed by every HTTP reply, event, and snapshot. Never infer recency or ownership from timestamps (`updatedAt`, especially when inflated by a receiver's wall clock or allowed to move backward), change `seq`, display/error text equality, unordered random IDs across restarts, client-local counters, or arrival order. Repeatable requests carry a client-generated id rejected on repeat across retries, close, and restarts while active. Test arrival before reply, after reply, and unchanged resync. Ordering of cache writes and UI continuations follows "Stale in-flight requests never overwrite newer state or navigation".

Seen in: #449, #453, #514, #549, #581, #583, #592, #640, #643

### PM-owned queues and background jobs handle archive, unarchive, and owner teardown

Trigger: `src/daemon/ledger/persona.ts`, `src/daemon/ledger/schedules.ts`, `src/daemon/ledger/memory-audit-loop.ts`, `src/daemon/ledger/task-graphs/**`, `src/daemon/ledger/workers/**`, `src/daemon/ledger/pm-*.ts`

Check: Every ledger-backed queue, schedule, or background runner owned by a PM, task graph, or Worker excludes archived PMs from selection, ordering, and wakeups. When `archivePm` aborts in-flight background work, leave a resumable state (such as restoring `next_run_at`) so `unarchivePm` does not stall. When a parent task graph finishes or cancels or a Worker ends, close bound background work in the same transaction. Test archiving while active or queued, unarchiving afterward, and owner teardown.

Seen in: `59358e6e`, #497

### Ledger state invariants hold across every transition and reader path

Trigger: `src/daemon/ledger/**`, `src/daemon/handlers.ts`, `src/daemon/router/single-turn.ts`, `src/shared/pm-agenda.ts`, `src/daemon/first-run-pm.ts`, `src/daemon/agent-api/server.ts`, `test/eval/facts.ts`

Check: When adding or tightening a ledger state rule (slot admission, pre-start message queueing, watch suppression, steer cancellation/failure handoff, cleanup readiness, agent text sanitization, or `side_chat` vs task `worker` gating), list every sibling transition, error/early-return exit, direct `driver.onEvent` consumer (such as `router/single-turn.ts`), and reader path over that state (including eval idle-check SQL) and verify none bypasses it. Share one helper, predicate, or SQLite trigger instead of duplicating conditions across callers.

Seen in: `59358e6e`, #491, #497, #494, #502, #509, #541, #573, #600, #601, #607, #652

### Later events never overwrite an earlier stop, failure, or source classification

Trigger: `src/daemon/ledger/ledger.ts`, `src/daemon/ledger/turns.ts`, `src/daemon/ledger/workers/**`, `src/daemon/ledger/loaded-skills.ts`, `src/daemon/driver/base-driver.ts`, `src/daemon/driver/stop-coordination.ts`, `src/daemon/quota/**`, `src/vendors/_common/acp/**`, `src/vendors/*/driver.ts`, `src/vendors/*/protocol.ts`

Check: Trace stop/failure causes, persisted item provenance, steer-cancel notes, handshake aborts (`st.ended`, shutdown, or stop during retry backoff never falling through to ready/`session.started`), soft-close (`idle`/`auth_refresh`) escalation to `interrupt`/`shutdown` `SIGINT` both before and during vendor-started turns, early user-stop attribution across `message.delivered`..`message.processing`/`turn.started`, and per-bucket quota/auth state across trailing and interleaved events (tool completions between text chunks, `max_tokens`, trailing driver events on already-ended Workers, shutdown/crash or manual Stop after a steer or user stop, or later reads of user-sourced items). Verify later events never clear or resurrect superseded state before settlement, while newer bucket transitions clear only what they supersede (fresh quota/rate-limit clears older `auth_failed`, while short-window recovery preserves an active long-window rejection).

Seen in: #480, #505, #519, #561, #579, #600, #607, #616, #658

### Vendor drivers and test doubles match the real CLI contract

Trigger: `src/vendors/**`, `test/eval/**`, `test/blind-walkthrough/**`, `test/fixtures/**`

Check: Verify that launch arguments, capability and effort values, split or effort-baked stored model IDs (such as `${model}-${effort}` when `configOptions` is empty), wire payloads (including tool and background signals), session or transcript directory layouts, resume error-fallback whitelists, error shapes, and test doubles match each targeted vendor's real CLI implementation (using shared vendor-parameterized helpers such as `checklistLaunchArgs` and `checkEffort`). Prove vendor behavior on the real CLI per [verify on the real surface](docs/review-and-merge.md#verify-on-the-real-surface).

Seen in: #386, #501, #504, #537, #572, #576, #584, #613, #616, #626

### Task-graph branch, commit, and worktree provenance stay paired

Trigger: `src/daemon/ledger/task-graphs/workspace.ts`, `src/daemon/ledger/task-graphs/upstream.ts`, `src/daemon/ledger/task-graphs/worker-hooks.ts`, `src/daemon/ledger/workers/worktree.ts`, `src/daemon/ledger/workers/branch-sync.ts`, `src/daemon/git/branch-tip.ts`, `src/daemon/git/handoff-nav.ts`

Check: Whenever a step overrides `step.base`, carries a cross-branch `artifact.branch`, or fans in multiple upstream steps (including `fix -> review(base) -> fix` and serial reviews), verify that `branch`, `worktreePath`, `baseCommit`, and delivered or verified `commit` all belong to the same branch. Clear upstream `worktreePath`, `baseCommit`, and `recordedHead` on branch override or mismatch instead of mixing fields across branches, and test remote force-rewind and multi-upstream overrides rather than assuming local ancestry wins.

Seen in: #491, #520, #640

### A guard detects changes to the behavior it protects

Trigger: `**/*.test.ts`, `**/*.test.tsx`, `scripts/**`, `test/**`, `REVIEW.md`

Check: When changing a guard or regression test, run an isolated negative control on a fixture or temporary copy of the guarded input (removing the copy step, index, or inspected branch) so each branch fails on its own rather than being masked by a sibling branch, `settle()`, `runControl`, or a fallback. Use decreasing per-file count caps for legacy waivers, never file-level allowlists that hide new violations, and verify budget and geometry fixtures fill real `limits.ts` caps with realistic inputs rather than hardcoding attributes (such as `title`) that the production component omits. `test/ast-guard.test.ts` forbids only inline wrapper checks in `oxc-parser` guards; verify AST guards unwrap every inspected expression, argument, option, and member read via `test/ast-guard.ts` (including `TSInstantiationExpression`), keep early-return ordering sound, and cover destructured/default `params`, nested callbacks, conditional/aliased options (`AssignmentExpression`, `export const`, `Object.assign`, `.apply`), import/`ns.default` aliases, comments, duplicated queries, and filesystem order. For CSS/TSX guards, parse CSS with `test/css-guard.ts` balanced blocks (never `{...}` regexes) and check Tailwind arbitrary values, modifiers, `_` space escapes, inline styles, and tight selector allowlists. Retiring a manual review rule requires a negative control proving automated tests catch every failure mode it guarded; for growing evidence histories, also test appending a valid record.

Seen in: #400, #486, #500, #515, #517, #521, #522, #554, #562, #573, #577, #583, #592, #596, #599, #601, #609, #612, #620, #622, #626, #629, #636, #649, #654, #664, #665

### A passing verification result identifies the check that ran

Trigger: `scripts/verification-matrix*.ts`, `test/eval/**`, `test/blind-walkthrough/**`, `test/mock-llm/**`, `test/windows/**`, `.github/workflows/**`

Check: When a PR changes how verification results are scored or published, trace a passing result back to the completed scenario or job step on the claimed platform and commit. Exercise a missing or skipped check with the surrounding job still green. When a gate publishes a verdict or returns an exit status, verify that the missing evidence reaches that final output.

Seen in: #504, #506, #508, #521, #560

### Instance settings reach the process that uses them

Trigger: `docs/linux.md`, `README*.md`, `test/blind-walkthrough/**`

Check: When an instruction changes how an instance receives its settings, follow the documented command or harness launcher through the service manager or desktop launcher to the process that reads the setting. For multi-instance instructions, run the example against a second instance and verify which data directory and vendor configuration the receiving process uses.

Seen in: #504, #515

### Security and policy docs stay consistent across English, Chinese, and sibling manuals

Trigger: `SECURITY.md`, `README*.md`, `docs/write-scope.md`, `docs/ui-standard.md`, `docs/ledger-database.md`

Check: When changing a permission boundary, sandbox mode, or documented behavior, audit every matching English and Chinese paragraph in the changed file and sibling manuals (`SECURITY.md`, `README*.md`, `docs/`) so superseded restrictions or behaviors are deleted rather than left contradicting the updated section.

Seen in: #515, #593, #657
