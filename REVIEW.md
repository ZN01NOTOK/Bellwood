# Review rules

The job of an [independent verdict](docs/review-and-merge.md#independent-verdict) is to read the change closely and find its defects. The rules here are reference for that reading: each one tells the reviewer what went wrong before in the kind of code its `Trigger:` points to. The general checklist in `src/shared/review.ts` applies to every PR.

## Reminders for every change

These two have no `Trigger:`, so the match script does not print them.

- **A guard detects changes to the behavior it protects.** Reintroduce the historical bug in a fixture and see each guarded branch fail on its own: guards passed because a sibling branch or a fallback caught the sample. Legacy waivers need shrinking per-file counts, since file-level allowlists hid new violations. Seen in: #400, #486, #500, #515, #517, #521, #522, #554, #562, #573, #577, #583, #592, #596, #599, #601, #609, #612, #620, #622, #626, #629, #636, #649, #654, #664, #665, #693, #694, #699, #704
- **Tests wait for events, not for time.** Wait for the event or drive fake timers, and keep each timeout at twice the slowest CI run seen. The mesh lease test ran on the real clock and failed on slow CI, and a Feishu retry test slept, which `src/wall-clock-guard.test.ts` does not catch. Seen in: `12633961`, `d82bae28`, #397, `d5b74cfd`, `0164074a`, #536

## Read this file from main

Reviewers read the copy on `main`, never the copy on the branch under review:

```sh
git fetch origin main
git show origin/main:REVIEW.md    # without an origin remote: git show main:REVIEW.md
```

A PR that edits `REVIEW.md` cannot change the rules it is reviewed against. If `main` has no `REVIEW.md`, skip this layer.

## Before you review

Before reading any diff, verify the checkout.

1. **Match the PR head and confirm a clean working tree.** Compare `git rev-parse HEAD` against the PR head commit and check `git status`. If `HEAD` does not match the PR head, or the working tree has unrelated edits or untracked artifacts, stop right away. Report a problem (status "有问题") and state that the branch is `not reviewable` or `unable to review`, naming the commit mismatch or dirty paths so the Project Manager can fix the checkout. Never issue `PASS` or `FAIL` on a mismatched or dirty checkout.
2. **Review while cloud CI runs.** Read the diff and [run the changed capabilities for real](docs/review-and-merge.md#verify-on-the-real-surface) without waiting for CI. Leave lint, typecheck, and the existing tests to CI. Before issuing a verdict, run `node scripts/wait-checks.ts <PR>` to [collect the CI results](docs/review-and-merge.md#cloud-checks-and-handoff) once. Only a branch without a PR, which has no cloud CI, needs a local `pnpm test:related`. Record red checks and merge conflicts as "Grade every finding" says.

## Match rules by path

1. Run `node scripts/match-review-rules.ts --git` to match the branch diff (`origin/main...HEAD`), staged and unstaged changes, and non-ignored untracked files against the base rules' `Trigger:` patterns. The base defaults to `origin/main`, falls back to `main`, and can be set with `--base <ref>`. Before editing, append planned paths after `--git`.
2. A rule applies when at least one changed file matches one of its `Trigger:` patterns. `*` matches inside one path segment, including dotfiles. `**` matches any number of directories, including hidden directories at any nesting depth.
3. Read the matched `Check:` lines before the diff and ask whether the change could repeat those failures. Some triggers cover a whole layer, so a matched rule may have nothing to do with the change. The rules are reference, not steps to complete or report on, and defects they do not mention count just as much. If no rule applies, only the [reminders for every change](#reminders-for-every-change) remain.

## Grade every finding

Report findings only, plus the real runs behind the verdict and anything left unverified. Do not list matched rules or checks that found nothing. Start each finding in "问题" with one tag. Only an `[Important]` finding can make the verdict `FAIL`. Report `[Nit]` and `[Pre-existing]` findings as notes on an otherwise passing verdict.

- `[Important]`: a defect the diff adds or an unfixed same-root-cause variant in a diff-touched function or its direct callers, proven by a run or by reading the code. A proof by reading must state the sequence that triggers the defect and its consequence. When you are unsure, run the smallest check that settles that one point and grade by the result. Also flag newly added guards, defensive code, or tests beyond what the PR needs, and any new violation of `AGENTS.md`, `docs/`, or this file, naming the rule and the changed line.
- `[Nit]`: anything else, such as naming, style, structure, or a risk that is still unproven. Include same-root-cause variants beyond the changed functions and their direct callers here or track them as follow-up.
- `[Pre-existing]`: the faulty line was already on `origin/main` and the fix falls outside the PR's goal. Exclude failures that depend on a line this diff adds.

Do not issue a product `FAIL` for red CI, merge conflicts, or unavailable-vendor prompt-cache waivers. Record them in "问题" for the PM at the merge gate. A measured `TokenUsage.cacheRead` regression [still fails the verdict](docs/review-and-merge.md#prompt-cache-preservation).

## Add or remove a rule

Follow [updating tests and `REVIEW.md`](docs/review-and-merge.md#updating-tests-and-reviewmd). `Trigger:` lists the changed paths that bring the rule up, and may cover a whole layer when the mechanism is spread across it. A reminder that would match almost every PR belongs in [reminders for every change](#reminders-for-every-change) instead. `Check:` says in one or two sentences what to look at and what went wrong, without repeating what a test or lint rule already enforces. `Seen in:` lists the incidents.

## Paths that require a review stamp

The gate reads these patterns from `main` using `Trigger:` semantics. A match rules out the [small change exception](docs/review-and-merge.md#small-change-exception). Automatic success on a complete path list with no matches does not establish eligibility.

Each head needs its own `bellwood/review` success. The gate carries an independent stamp only for a verified clean merge of the previously stamped head and `main` with the same complete patch. See [verdict reuse](docs/review-and-merge.md#independent-verdict) and [stamp and queue requirements](docs/review-and-merge.md#merging-and-post-merge).

- Sandboxes and write scopes: `src/daemon/driver/write-scope.ts`, `src/daemon/driver/win32-sandbox.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/driver/secret-scan.ts`, `src/daemon/driver/kernel-readonly.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/driver/sandbox-runtime.ts`, `src/daemon/driver/npx-cache.ts`, `src/daemon/driver/npx-launch.ts`, `src/daemon/driver/npm-config.ts`, `src/daemon/driver/npm-cache-query.ts`, `src/daemon/driver/pm-memory-dirs.ts`, `src/daemon/launch.ts`, `src/daemon/ledger/workers/sandbox.ts`, `src/daemon/memory/env-store.ts`, `src/daemon/memory/snapshot.ts`, `src/daemon/memory/fs-helpers.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/router/sandbox.ts`, `src/daemon/triggers/**`, `src/vendors/*/readonly*.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/agy/gemini-dir.ts`, `src/vendors/*/settings.ts`, `src/shared/write-scope.ts`, `src/shared/readonly-policy.ts`, `src/shared/secret-paths.ts`, `src/shared/memory-env.ts`, `src/daemon/platform/**`, `apps/windows/crates/fusa-win-helper/**`, `scripts/linux-sandbox-setup.sh`
- Vendor launch arguments: `src/vendors/*/protocol.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/launch.ts`, `src/vendors/*/spec.ts`, `src/vendors/*/capabilities.ts`, `src/vendors/_common/acp/**`
- Ledger storage and schema: `src/daemon/store/**`, `migrations/**`
- Device trust, relay, and Feishu: `src/daemon/mesh/**`, `src/relay/**`, `src/daemon/feishu/**`, `src/daemon/proxy.ts`
- Review mechanism and its gate: `src/shared/review.ts`, `REVIEW.md`, `.github/**`, `scripts/review-stamp-gate.ts`, `scripts/post-review-stamp.ts`, `scripts/pr-body-sync.ts`, `scripts/migration-claims.ts`, `scripts/wait-checks.ts`
- Release and packaging: `scripts/stage-*.ts`, `scripts/build-*.sh`, `scripts/release*.ts`

## Rules

### Worker sandboxes keep writes and normal Worker reads out of the data directory

Trigger: `src/daemon/driver/write-scope.ts`, `src/daemon/driver/win32-sandbox.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/driver/secret-scan.ts`, `src/daemon/driver/kernel-readonly.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/driver/sandbox-runtime.ts`, `src/daemon/driver/npx-cache.ts`, `src/daemon/driver/npx-launch.ts`, `src/daemon/driver/npm-config.ts`, `src/daemon/driver/npm-cache-query.ts`, `src/daemon/driver/pm-memory-dirs.ts`, `src/daemon/launch.ts`, `src/daemon/ledger/workers/sandbox.ts`, `src/daemon/memory/env-store.ts`, `src/daemon/memory/snapshot.ts`, `src/daemon/memory/fs-helpers.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/triggers/**`, `src/vendors/*/launch.ts`, `src/vendors/*/readonly*.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/agy/gemini-dir.ts`, `src/vendors/kimi/driver.ts`, `src/vendors/*/settings.ts`, `src/shared/write-scope.ts`, `src/shared/readonly-policy.ts`, `src/shared/secret-paths.ts`, `src/shared/memory-env.ts`, `src/daemon/platform/**`, `apps/windows/crates/fusa-win-helper/**`, `scripts/linux-sandbox-setup.sh`

Check: On every platform a normal Worker must not read `state/` or `~/.npmrc` or reach `run/admin.sock`, and a [read-only Worker](docs/write-scope.md#read-only-worker-isolation) must write only to session temp and vendor runtime paths; on Windows without MXC, `hub trigger` and stdio MCP probes must refuse to run, and an outer-sandboxed read-only Worker or side chat may run only under `fusa-run --worker readonly`, without `allowWin32WorkerWorktreeAcl`; memory snapshots outside `state/` must be created exclusively and copy no link or secret. Earlier holes: a deny list that failed to build still let the launch through, symlinks and missing path tails slipped past the scope checks, and sensitive files created after launch were not denied.

Seen in: `c2806c41`/`18936aa8`, `c6eb1731`/`638516a7`, #497, #539, #560, #573, #576, #588, #602, #626, #657

### Vendor launch arguments never widen the permission tier

Trigger: `src/vendors/*/protocol.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/launch.ts`, `src/vendors/*/spec.ts`, `src/vendors/*/capabilities.ts`, `src/vendors/_common/acp/**`

Check: No per-call or RPC argument (codex `sandbox` or `sandboxPolicy`, an approval mode, an extra writable directory) may override the permission profile chosen for the Worker. Arguments must come from the final sandbox mode, because a probe taken before wrapping could flip before spawn.

Seen in: #108, #369, #626

### Read-only Workers never reach a write-capable MCP tool

Trigger: `src/vendors/*/driver.ts`, `src/vendors/*/spec.ts`, `src/vendors/_common/acp/**`, `src/shared/readonly-policy.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/agy/gemini-dir.ts`, `src/vendors/*/readonly*.ts`, `src/vendors/*/protocol.ts`, `src/daemon/driver/mcp-*.ts`

Check: Every route to an MCP tool must end in `evaluateReadonlyMcpTool`, its compiled hook plan, or a launch configuration that disables MCP, with a test or a real CLI run showing that a write-capable tool never executes through each changed entry point. Look at the side routes first: user and project overrides, plugin sources, OAuth credentials, and subagents.

Seen in: `bdb85632`, `c067de52`/`2a421897`, `717eeb06`, #501, #539, #626

### Async work stops touching the ledger after shutdown starts

Trigger: `src/daemon/agent-api/**`, `src/daemon/handlers.ts`, `src/daemon/sent-files.ts`, `src/daemon/ledger/**`, `src/daemon/feishu/**`, `src/daemon/provider-manager/**`, `src/daemon/quota/**`, `src/daemon/resources/**`, `src/daemon/worktree-cleanup.ts`, `src/daemon/terminal/**`, `src/daemon/daemon.ts`

Check: After each `await`, the code must check the abort signal before it touches the ledger, and `close()` must cancel and then await in-flight work before the database closes. Agent API preparation, attachment copies, and retry waits kept running after `close()` and wrote late, and a cancelled file read gave up its slot while its handle was still open.

Seen in: `c69b3b94`, `d23209c2`/`796273fe`, `e5b55fa6`, `2bdf6ff9`/`3ecff0d4`, `ba599181`/`12815bc8`, `3d3bac89`, `d4e3c6b2`, #584, #640, #643

### Restart recovery finishes what the last run left

Trigger: `src/daemon/daemon.ts`, `src/daemon/ledger/ledger.ts`, `src/daemon/ledger/sessions.ts`, `src/daemon/ledger/turn-completions.ts`, `src/daemon/ledger/workers/**`, `src/daemon/ledger/trigger*.ts`, `src/daemon/triggers/**`, `src/daemon/session-tmp.ts`, `src/daemon/session-tmp-paths.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/process-ledger.ts`, `src/daemon/quota/**`, `src/daemon/store/session-store.ts`, `src/daemon/terminal/**`

Check: Ask what happens when the daemon dies in the middle of this operation: the next run needs its receipts, waits, dedupe ids, and tag nonces from disk, and must settle every pending record before timers and sessions start. Replayed receipts waited for a background process that was gone, messages stayed queued on ended Workers, and only one batch was settled.

Seen in: `e9b9ec23`, `6883b2f4`, `12815bc8`, #491, #519, #549, #600

### Caches key on identity, have a limit, and retry failures soon

Trigger: `src/daemon/commands-catalog.ts`, `src/daemon/driver/model-catalog.ts`, `src/daemon/memory/env-store.ts`, `src/daemon/skill-files.ts`, `src/daemon/ledger/loaded-skills.ts`, `src/daemon/platform/win32/**`, `src/daemon/quota/**`, `src/shared/paths.ts`, `src/web/*-model.ts`

Check: The key must follow the identity of the source, not just its path: a directory replaced during an in-flight ACL call was reported as done. A failed or empty lookup must use the short retry backoff, because degraded model catalogs and failed update checks stayed cached for hours ([cache bounds](AGENTS.md#caches-and-state-bounds)).

Seen in: `43d70fad`, `18e2fa2b`/`7df95c32`, `8023745a`/`edcac7bb`, `50ac3399`, #738

### Growing data has a cap in limits.ts

Trigger: `src/daemon/ledger/**`, `src/daemon/feishu/**`, `src/daemon/memory/snapshot.ts`, `src/daemon/peers/**`, `src/daemon/proxy.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/terminal/**`, `src/daemon/ui-server/**`, `src/daemon/*checker*.ts`, `src/shared/snapshot.ts`, `src/shared/limits.ts`, `src/web/limits.ts`, `test/mock-llm/server.ts`, `src/daemon/store/migrate.ts`, `src/daemon/store/maintenance.ts`

Check: In-memory queues, snapshots, and peer or download bodies need both a byte cap and an entry cap sized for the [one-month workload](AGENTS.md#caches-and-state-bounds). Response readers ran past the cap when `Content-Length` was missing, empty records escaped byte-only caps, and `.then()` on a promise that lives as long as the session leaked listeners.

Seen in: `2bdf6ff9`, `eb0386bd`, `4ba0f65d`, `50b3d57a`, #409, #508, #523, #573, #615, #651, #737

### Front-end selectors return stable references

Trigger: `src/web/App.tsx`, `src/web/selectors.ts`, `src/web/device-hub.ts`, `src/web/*-model.ts`, `src/web/**/use*.ts`, `src/web/**/use*.tsx`

Check: Follow the props of memoized panes back to their source: a background Worker pulse must not re-render an unrelated pane. Raw fleet lists, live `HubState` objects, and inline JSX slots passed through pane wrappers broke `memo` even though each selector was stable.

Seen in: `43d70fad`, `473db164`, `0fc0e181`, `f52e5e95`, `9dd20f40`, #541, #648, #688

### Stale in-flight requests never overwrite newer state or navigation

Trigger: `src/web/**`, `src/daemon/actions/**`, `src/daemon/feishu/**`, `src/daemon/handlers.ts`, `src/daemon/mesh/**`, `src/daemon/peers/**`, `src/daemon/worktree-cleanup.ts`

Check: After each `await`, the code must recheck that its sheet, flow, or target is still the live one before it writes, navigates, closes, or tears down, and a query cache write must advance the generation of the exact key it writes on every branch. A late reply closed a reopened sign-in sheet, a slow OAuth status read destroyed the active bridge, and two starts for one target ran at once instead of in order.

Seen in: `2c3ff071`, `c58bac01`/`73e911b0`, `755269d9`, `9f2269fa`, `c8241fe9`, #410, #491, #551, #592, #593, #594, #600, #605, #643, #648, #705

### Interface changes come with a real-browser render

Trigger: `src/web/App.tsx`, `src/web/components/**`, `src/web/ui/**`, `src/web/styles.css`, `src/web/mobile/**`, `src/web/stick-scroll.ts`, `src/web/useStickToBottom.ts`, `src/web/useVirtualRows.ts`, `src/web/useMediaQuery.ts`

Check: [Render the changed screen](docs/review-and-merge.md#verify-on-the-real-surface) narrow and wide at `Default` and `XL` with long unbreakable names: headers, toolbars, and right panels clipped or overlapped there, and sticky or floating controls covered click targets after scrolling. For scrolling and focus, try a small upward scroll while a reply streams, and close a drawer, because both lost the user's position.

Seen in: `0fc0e181`, `a55ca6f0`, #382, #469, `59358e6e`, #541, #549, #551, #552, #554, #556, #590, #593, #594, #608, #614, #635, #647, #649, #664, #689

### A rewrite keeps what the old code guaranteed

Trigger: `src/web/**`

Check: Several screens host these components, so check the ones the author did not mention (expanded dialogs, drawers, mobile). Rewrites dropped the unsaved-draft guard on one navigation route, return targets, read-only and archived states, and the fallback for unknown values; an intended removal belongs in the PR body.

Seen in: `9dd20f40`, #436, #546, #550, #551, #552, #554, #556, #590, #593, #594, #611, #624, #631, #635, #646, #648, #649, #664, #705, #738

### Feishu replay and transient-error paths settle cleanly

Trigger: `src/daemon/feishu/**`

Check: The catch-up cursor may advance only after a message is handled, because advancing it early lost messages on reconnect. Recovery must clear its own `lastError` without clearing a newer one, and a failed turn must leave its reason on the card.

Seen in: `f294936b`/`a4d5ca8d`, `5a2a2f03`, #411, #583

### Child processes are tracked and gone before cleanup

Trigger: `src/daemon/driver/**`, `src/daemon/git/gh.ts`, `src/daemon/git/git.ts`, `src/daemon/handover/**`, `src/daemon/open-file.ts`, `src/daemon/pick-folder.ts`, `src/daemon/platform/**`, `src/daemon/setup/**`, `src/daemon/provider-manager/**`, `src/daemon/terminal/**`, `src/vendors/_common/setup/**`, `src/daemon/process-ledger.ts`, `test/e2e/harness.ts`, `test/spawn-guard.ts`, `test/smoke/**`, `src/daemon/self-reload.ts`, `scripts/test-related.ts`

Check: Track PTYs, direct spawns, and probes or ensure they exit with the daemon, including when a retry immediately follows cancellation. During shutdown, abort and wait for `close` before deleting the child's resources: a child can exit with pipes still open, and a missing `close` needs a bounded wait that preserves ownership for later cleanup.

Seen in: `6af05c80`, `4b557b03`, `601cb7cb`, #509, #517, #584, #733, #737, #739

### Persisted fields have a reader and dual retention bounds

Trigger: `migrations/**`, `src/daemon/ledger/**`, `src/daemon/feishu/store.ts`, `src/daemon/file-cleanup.ts`, `src/shared/resource-registry.ts`

Check: Find the production reader of each new column, JSON field, or directory: raw tool inputs and used handover preambles were stored and never read. A growing table needs an age cap and a count or byte cap, while the registry test accepts just one.

Seen in: `01ec18ad`, `9c3254de`, #541, #737

### Detached child processes and temp dirs stay inside the session boundary

Trigger: `src/daemon/launch.ts`, `src/daemon/handlers.ts`, `src/daemon/setup/**`, `src/daemon/driver/**`, `src/daemon/terminal/**`, `src/daemon/git/branches.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/platform/win32/fs-safe.ts`, `src/daemon/session-tmp.ts`, `src/daemon/session-tmp-paths.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/triggers/**`, `src/daemon/worktree-cleanup.ts`, `src/daemon/resources/**`, `scripts/**`, `src/daemon/git/relay-carry.ts`

Check: Cleanup may delete or kill only what it has just proved this session owns, and may delete a branch only when its merge evidence survives reverts and later edits on `main`. A trailing `/` made `lstatSync` follow a symlink, an `existsSync` pre-check skipped dangling symlinks, another data directory's processes looked like leftovers, and a failed scan was read as "repository gone".

Seen in: `600067d6`, `60e0ab75`, `ac55c10f`, `ba599181`/`ea9ff72f`, `ba599181`/`12815bc8`, `e3da4c13`, #497, #523, #536, #549, #598, #600

### Launch fingerprints stay stable across unrelated sessions and background edits

Trigger: `src/daemon/launch.ts`, `src/daemon/driver/base-driver.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/side-chat-memory.ts`, `src/shared/launch.ts`, `src/shared/readonly-policy.ts`

Check: Every input hashed into `launchFingerprint` must depend only on this session's own configuration. Sibling sessions, `state/` directory listings, and memory or plugin edits made live sessions restart on their next message.

Seen in: #434, #573, #602

### Text shipped to agents holds in any project

Trigger: `src/daemon/prompt.ts`, `src/daemon/router/prompt.ts`, `src/daemon/project-catalog/prompt.ts`, `src/daemon/handover/**`, `src/daemon/ledger/**`, `src/shared/hub-manual.ts`, `src/shared/review.ts`, `src/shared/orchestration-skill.ts`, `src/shared/task-graph-skill.ts`, `src/shared/worker.ts`, `src/hub/**`, `src/vendors/*/spec.ts`, `src/vendors/*/handover.ts`, `src/vendors/*/driver.ts`

Check: Bellwood's own workflow steps and review rules leaked into the shipped prompts and skills, so read changed instructions as a user of another toolchain or of a project without git or CI. `src/prompt-portability.test.ts` catches known names and commands, not an unstated prerequisite.

Seen in: `2ede7cc6`, `7eaeea84`, #402

### A result is matched to its request by an id both carry

Trigger: `src/web/**`, `src/daemon/**`

Check: The request must carry an id or a monotonic sequence that every reply, event, and snapshot echoes; timestamps, equal text, and arrival order paired results with the wrong request. Try the result arriving before the reply, and the same id repeated after a restart.

Seen in: #449, #453, #514, #549, #581, #583, #592, #640, #643, #705

### PM-owned queues and background jobs handle archive, unarchive, and owner teardown

Trigger: `src/daemon/ledger/persona.ts`, `src/daemon/ledger/trigger*.ts`, `src/daemon/ledger/memory-audit-loop.ts`, `src/daemon/ledger/task-graphs/**`, `src/daemon/ledger/workers/**`, `src/daemon/ledger/pm-*.ts`

Check: Selection, ordering, and wakeups must skip archived PMs, and archiving in the middle of a run must leave state that unarchive can resume (such as a restored `next_fire_at`). When a task graph or Worker ends, its slots and triggers must close in the same transaction.

Seen in: `59358e6e`, #497, #737

### Ledger state invariants hold across every transition and reader path

Trigger: `src/daemon/ledger/**`, `src/daemon/handlers.ts`, `src/daemon/router/single-turn.ts`, `src/shared/pm-agenda.ts`, `src/daemon/first-run-pm.ts`, `src/daemon/agent-api/server.ts`, `test/eval/facts.ts`, `src/daemon/store/**`

Check: When a state rule changes, find the sibling path that skips it: an early return, an error exit, a side chat counted as a task Worker, the Router single-turn runner, and the eval idle query each did. A caller that catches a nested `db.transaction` failure must also still be right after the inner writes roll back.

Seen in: #34, #369, `59358e6e`, #491, #497, #494, #502, #509, #541, #573, #600, #601, #607, #652, #689

### Later events never overwrite an earlier stop, failure, or source classification

Trigger: `src/daemon/ledger/ledger.ts`, `src/daemon/ledger/turns.ts`, `src/daemon/ledger/workers/**`, `src/daemon/ledger/loaded-skills.ts`, `src/daemon/driver/base-driver.ts`, `src/daemon/driver/stop-coordination.ts`, `src/daemon/quota/**`, `src/vendors/_common/acp/**`, `src/vendors/*/driver.ts`, `src/vendors/*/protocol.ts`

Check: Follow the first stop or failure reason to settlement past trailing events, a process exit, and a steer. A system interrupt was reported as a user stop, a Stop during handshake retry still produced `session.started`, and a short-window quota recovery cleared a 7-day rejection.

Seen in: #480, #505, #519, #561, #579, #600, #607, #616, #658, #732, #738

### Vendor drivers and test doubles match the real CLI contract

Trigger: `src/vendors/**`, `test/eval/**`, `test/blind-walkthrough/**`, `test/fixtures/**`

Check: Compare the changed wire shape with the [real CLI](docs/review-and-merge.md#verify-on-the-real-surface), since a fake that shares the driver's mistake passes. Earlier mismatches: model ids with the effort baked in, resume errors missing from the fallback list, transcript directory layout, and background-task signals.

Seen in: #386, #501, #504, #537, #572, #576, #584, #613, #616, #626, #704, #738

### Task-graph branch, commit, and worktree provenance stay paired

Trigger: `src/daemon/ledger/task-graphs/workspace.ts`, `src/daemon/ledger/task-graphs/upstream.ts`, `src/daemon/ledger/task-graphs/worker-hooks.ts`, `src/daemon/ledger/workers/worktree.ts`, `src/daemon/ledger/workers/branch-sync.ts`, `src/daemon/git/branch-tip.ts`, `src/daemon/git/handoff-nav.ts`

Check: `branch`, `worktreePath`, `baseCommit`, and the delivered `commit` must all describe one branch when a step overrides `step.base`, carries `artifact.branch`, or fans in several upstreams. Reviewers got an old local commit and fixes landed on stale code because fields from two branches were mixed, or the local ref was trusted over the remote.

Seen in: #491, #520, #640

### A passing verification result identifies the check that ran

Trigger: `scripts/verification-matrix*.ts`, `test/eval/**`, `test/blind-walkthrough/**`, `test/mock-llm/**`, `test/windows/**`, `.github/workflows/**`

Check: Make one check missing or skipped while its job stays green, and see the final verdict or exit status turn red. Skipped scenarios and runs from another commit or platform counted as passes.

Seen in: #504, #506, #508, #521, #560, #736

### Security and policy docs stay consistent across English, Chinese, and sibling manuals

Trigger: `SECURITY.md`, `README*.md`, `docs/write-scope.md`, `docs/ui-standard.md`, `docs/ledger-database.md`

Check: When a permission boundary or documented behavior changes, look for the old statement in the other language and the sibling manuals. Superseded sandbox restrictions stayed in one file after another was updated.

Seen in: #515, #593, #657
