# Review rules

The job of an [independent verdict](docs/review-and-merge.md#independent-verdict) is to read the change closely and find its defects. The rules here are reference for that reading: each one tells the reviewer what went wrong before in the part of the code that its `Trigger:` covers. The general checklist in `src/shared/review.ts` applies to every PR.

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
3. Read the matched `Check:` lines before the diff and ask whether the change could repeat those failures. They are reference, not steps to complete or report on, and defects they do not mention count just as much. If no rule applies, skip this layer.

## Grade every finding

Report findings only, plus the real runs behind the verdict and anything left unverified. Do not list matched rules or checks that found nothing. Start each finding in "问题" with one tag. Only an `[Important]` finding can make the verdict `FAIL`. Report `[Nit]` and `[Pre-existing]` findings as notes on an otherwise passing verdict.

- `[Important]`: a defect the diff adds or an unfixed same-root-cause variant in a diff-touched function or its direct callers, proven by a run or by reading the code. A proof by reading must state the sequence that triggers the defect and its consequence. When you are unsure, run the smallest check that settles that one point and grade by the result. Also flag newly added guards, defensive code, or tests beyond what the PR needs, and any new violation of `AGENTS.md`, `docs/`, or this file, naming the rule and the changed line.
- `[Nit]`: anything else, such as naming, style, structure, or a risk that is still unproven. Include same-root-cause variants beyond the changed functions and their direct callers here or track them as follow-up.
- `[Pre-existing]`: the faulty line was already on `origin/main` and the fix falls outside the PR's goal. Exclude failures that depend on a line this diff adds.

Do not issue a product `FAIL` for red CI, merge conflicts, or unavailable-vendor prompt-cache waivers. Record them in "问题" for the PM at the merge gate. A measured `TokenUsage.cacheRead` regression [still fails the verdict](docs/review-and-merge.md#prompt-cache-preservation).

## Add or remove a rule

Follow [updating tests and `REVIEW.md`](docs/review-and-merge.md#updating-tests-and-reviewmd). `Trigger:` names the modules that carry the mechanism or boundary the rule is about, including siblings that have had no incident yet, but never a whole layer or every test. `Check:` says in one or two sentences what to look at and what went wrong, without repeating what a test or lint rule already enforces. `Seen in:` lists the incidents.

## Paths that require a review stamp

The gate reads these patterns from `main` using `Trigger:` semantics. A match rules out the [small change exception](docs/review-and-merge.md#small-change-exception). Automatic success on a complete path list with no matches does not establish eligibility.

Each head needs its own `bellwood/review` success. The gate carries an independent stamp only for a verified clean merge of the previously stamped head and `main` with the same complete patch. See [verdict reuse](docs/review-and-merge.md#independent-verdict) and [stamp and queue requirements](docs/review-and-merge.md#merging-and-post-merge).

- Sandboxes and write scopes: `src/daemon/driver/write-scope.ts`, `src/daemon/driver/win32-sandbox.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/driver/secret-scan.ts`, `src/daemon/driver/kernel-readonly.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/driver/sandbox-runtime.ts`, `src/daemon/driver/npx-cache.ts`, `src/daemon/driver/npx-launch.ts`, `src/daemon/driver/npm-config.ts`, `src/daemon/driver/npm-cache-query.ts`, `src/daemon/driver/pm-memory-dirs.ts`, `src/daemon/launch.ts`, `src/daemon/ledger/workers/sandbox.ts`, `src/daemon/memory/env-store.ts`, `src/daemon/memory/snapshot.ts`, `src/daemon/memory/fs-helpers.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/router/sandbox.ts`, `src/daemon/watches/**`, `src/vendors/*/readonly*.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/agy/gemini-dir.ts`, `src/vendors/*/settings.ts`, `src/shared/write-scope.ts`, `src/shared/readonly-policy.ts`, `src/shared/secret-paths.ts`, `src/shared/memory-env.ts`, `src/daemon/platform/**`, `apps/windows/crates/fusa-win-helper/**`, `scripts/linux-sandbox-setup.sh`
- Vendor launch arguments: `src/vendors/*/protocol.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/launch.ts`, `src/vendors/*/spec.ts`, `src/vendors/*/capabilities.ts`, `src/vendors/_common/acp/**`
- Ledger storage and schema: `src/daemon/store/**`, `migrations/**`
- Device trust, relay, and Feishu: `src/daemon/mesh/**`, `src/relay/**`, `src/daemon/feishu/**`, `src/daemon/proxy.ts`
- Review mechanism and its gate: `src/shared/review.ts`, `REVIEW.md`, `.github/**`, `scripts/review-stamp-gate.ts`, `scripts/post-review-stamp.ts`, `scripts/pr-body-sync.ts`, `scripts/migration-claims.ts`, `scripts/wait-checks.ts`
- Release and packaging: `scripts/stage-*.ts`, `scripts/build-*.sh`, `scripts/release*.ts`

## Rules

### Worker sandboxes keep writes and normal Worker reads out of the data directory

Trigger: `src/daemon/driver/write-scope.ts`, `src/daemon/driver/win32-sandbox.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/driver/secret-scan.ts`, `src/daemon/driver/kernel-readonly.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/driver/sandbox-runtime.ts`, `src/daemon/driver/npx-cache.ts`, `src/daemon/driver/npx-launch.ts`, `src/daemon/driver/npm-config.ts`, `src/daemon/driver/npm-cache-query.ts`, `src/daemon/driver/pm-memory-dirs.ts`, `src/daemon/launch.ts`, `src/daemon/ledger/workers/sandbox.ts`, `src/daemon/memory/env-store.ts`, `src/daemon/memory/snapshot.ts`, `src/daemon/memory/fs-helpers.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/watches/**`, `src/vendors/*/launch.ts`, `src/vendors/*/readonly*.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/agy/gemini-dir.ts`, `src/vendors/*/settings.ts`, `src/shared/write-scope.ts`, `src/shared/readonly-policy.ts`, `src/shared/secret-paths.ts`, `src/shared/memory-env.ts`, `src/daemon/platform/**`, `apps/windows/crates/fusa-win-helper/**`, `scripts/linux-sandbox-setup.sh`, `src/daemon/triggers/**`, `src/daemon/ledger/pm-watch-commands.ts`, `src/daemon/ledger/task-graphs/sandbox.ts`, `src/vendors/*/driver.ts`, `src/vendors/_common/acp/driver.ts`, `src/vendors/_common/acp/transport.ts`

Check: On every platform a normal Worker must not read `state/` or `~/.npmrc` or reach `run/admin.sock`, and a [read-only Worker](docs/write-scope.md#read-only-worker-isolation) must write only to session temp and vendor runtime paths; on Windows without MXC, `hub watch` and stdio MCP probes must refuse to run, and an outer-sandboxed read-only Worker or side chat may run only under `fusa-run --worker readonly`, without `allowWin32WorkerWorktreeAcl`; memory snapshots outside `state/` must be created exclusively and copy no link or secret. Earlier holes: a deny list that failed to build still let the launch through, symlinks and missing path tails slipped past the scope checks, and sensitive files created after launch were not denied.

Seen in: `c2806c41`/`18936aa8`, `c6eb1731`/`638516a7`, #497, #539, #560, #573, #576, #588, #602, #626, #657

### Vendor launch arguments never widen the permission tier

Trigger: `src/vendors/*/protocol.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/launch.ts`, `src/vendors/*/spec.ts`, `src/vendors/*/capabilities.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/_common/acp/driver.ts`, `src/vendors/_common/acp/handshake.ts`, `src/vendors/_common/acp/transport.ts`, `src/vendors/_common/acp/protocol.ts`, `src/vendors/*/handover.ts`, `src/vendors/*/settings.ts`, `src/vendors/*/readonly-settings.ts`, `src/vendors/codex/server-requests.ts`

Check: No per-call or RPC argument (codex `sandbox` or `sandboxPolicy`, an approval mode, an extra writable directory) may override the permission profile chosen for the Worker. Arguments must come from the final sandbox mode, because a probe taken before wrapping could flip before spawn.

Seen in: #108, #369, #626

### Read-only Workers never reach a write-capable MCP tool

Trigger: `src/shared/readonly-policy.ts`, `src/vendors/*/readonly*.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/agy/gemini-dir.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/protocol.ts`, `src/vendors/*/spec.ts`, `src/vendors/_common/acp/handshake.ts`, `src/vendors/_common/acp/protocol.ts`, `src/daemon/driver/mcp-*.ts`, `src/vendors/_common/acp/driver.ts`, `src/vendors/_common/acp/transport.ts`, `src/vendors/_common/acp/turn.ts`, `src/vendors/*/launch.ts`, `src/vendors/*/handover.ts`, `src/vendors/*/settings.ts`, `src/vendors/codex/server-requests.ts`, `src/vendors/codex/app-approval.ts`, `src/daemon/launch.ts`

Check: Every route to an MCP tool must end in `evaluateReadonlyMcpTool`, its compiled hook plan, or a launch configuration that disables MCP, with a test or a real CLI run showing that a write-capable tool never executes through each changed entry point. Look at the side routes first: user and project overrides, plugin sources, OAuth credentials, and subagents.

Seen in: `bdb85632`, `c067de52`/`2a421897`, `717eeb06`, #501, #539, #626

### Async work stops touching the ledger after shutdown starts

Trigger: `src/daemon/shutdown.ts`, `src/daemon/daemon.ts`, `src/daemon/handlers.ts`, `src/daemon/sent-files.ts`, `src/daemon/agent-api/server.ts`, `src/daemon/ledger/sent-files.ts`, `src/daemon/ledger/driver-events.ts`, `src/daemon/feishu/service.ts`, `src/daemon/feishu/connection.ts`, `src/daemon/feishu/mesh.ts`, `src/daemon/provider-manager/manager.ts`, `src/daemon/quota/provider-quota.ts`, `src/daemon/resources/daemon-wiring.ts`, `src/daemon/worktree-cleanup.ts`, `src/daemon/terminal/manager.ts`, `src/daemon/agent-api/terminal.ts`, `src/daemon/actions/executor.ts`, `src/daemon/commands-catalog.ts`, `src/daemon/db-retention.ts`, `src/daemon/first-run-pm.ts`, `src/daemon/worktree-placement.ts`, `src/daemon/driver/multi-driver.ts`, `src/daemon/ledger/ledger.ts`, `src/daemon/ledger/memory-audit-loop.ts`, `src/daemon/ledger/pm-agenda-reminders.ts`, `src/daemon/ledger/workers/branch-sync.ts`, `src/daemon/feishu/account-bot.ts`, `src/daemon/feishu/attachments.ts`, `src/daemon/feishu/card-actions.ts`, `src/daemon/feishu/chat-sync.ts`, `src/daemon/feishu/*-cards.ts`, `src/daemon/feishu/inbound-*.ts`, `src/daemon/feishu/lanes.ts`, `src/daemon/feishu/model-actions.ts`, `src/daemon/feishu/outbound.ts`, `src/daemon/feishu/replay.ts`, `src/daemon/feishu/setup-service.ts`, `src/daemon/feishu/stream.ts`, `src/daemon/handover/runner.ts`, `src/daemon/project-catalog/runner.ts`, `src/daemon/push/sender.ts`, `src/daemon/triggers/runner.ts`, `src/daemon/watches/runner.ts`, `src/daemon/router/dispatcher.ts`, `src/daemon/router/config-sync.ts`, `src/daemon/router/single-turn.ts`, `src/daemon/router/target-port.ts`, `src/daemon/provider-manager/credential-revision.ts`, `src/daemon/provider-manager/recipes.ts`, `src/daemon/resources/branch-cleanup.ts`, `src/daemon/resources/inspector.ts`, `src/daemon/resources/session-processes.ts`, `src/daemon/resources/worktree-hold.ts`, `src/daemon/terminal/service.ts`, `src/daemon/ui-server/file-stream.ts`, `src/daemon/ui-server/routes-router.ts`

Check: After each `await`, the code must check the abort signal before it touches the ledger, and `close()` must cancel and then await in-flight work before the database closes. Agent API preparation, attachment copies, and retry waits kept running after `close()` and wrote late, and a cancelled file read gave up its slot while its handle was still open.

Seen in: `c69b3b94`, `d23209c2`/`796273fe`, `e5b55fa6`, `2bdf6ff9`/`3ecff0d4`, `ba599181`/`12815bc8`, `3d3bac89`, `d4e3c6b2`, #584, #640, #643

### Restart recovery finishes what the last run left

Trigger: `src/daemon/ledger/workers/restart-recovery.ts`, `src/daemon/ledger/turn-completions.ts`, `src/daemon/ledger/turn-background-waits.ts`, `src/daemon/ledger/turn-resume.ts`, `src/daemon/ledger/workers/cleanup.ts`, `src/daemon/session-tmp.ts`, `src/daemon/session-tmp-paths.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/process-ledger.ts`, `src/daemon/quota/persisted-rate-limits.ts`, `src/daemon/store/session-store.ts`, `src/daemon/terminal/manager.ts`, `src/daemon/daemon.ts`, `src/daemon/self-reload.ts`, `src/daemon/actions/queue.ts`, `src/daemon/ledger/ledger.ts`, `src/daemon/ledger/sessions.ts`, `src/daemon/ledger/turns.ts`, `src/daemon/ledger/settle-turn.ts`, `src/daemon/ledger/app-approvals.ts`, `src/daemon/ledger/workers.ts`, `src/daemon/ledger/schedules.ts`, `src/daemon/ledger/handover.ts`, `src/daemon/ledger/router.ts`, `src/daemon/ledger/pm-watches.ts`, `src/daemon/ledger/pm-watch-commands.ts`, `src/daemon/ledger/memory-audit-loop.ts`, `src/daemon/ledger/workers/driver-events.ts`, `src/daemon/ledger/workers/worktree.ts`, `src/daemon/ledger/workers/timers.ts`, `src/daemon/terminal/service.ts`

Check: Ask what happens when the daemon dies in the middle of this operation: the next run needs its receipts, waits, dedupe ids, and tag nonces from disk, and must settle every pending record before timers and sessions start. Replayed receipts waited for a background process that was gone, messages stayed queued on ended Workers, and only one batch was settled.

Seen in: `e9b9ec23`, `6883b2f4`, `12815bc8`, #491, #519, #549, #600

### Caches key on identity, have a limit, and retry failures soon

Trigger: `src/daemon/commands-catalog.ts`, `src/daemon/driver/model-catalog.ts`, `src/daemon/driver/model-catalog-cache.ts`, `src/daemon/git/merge-verdict-cache.ts`, `src/daemon/skill-files.ts`, `src/daemon/ledger/loaded-skills.ts`, `src/daemon/platform/win32/acl.ts`, `src/daemon/quota/fetched-quota.ts`, `src/web/update-model.ts`, `src/daemon/driver/mcp-annotations.ts`, `src/daemon/driver/win32-sandbox.ts`, `src/daemon/feishu/account-bot.ts`, `src/daemon/feishu/avatars.ts`, `src/daemon/feishu/directory.ts`, `src/daemon/git/worktree-branch.ts`, `src/daemon/memory/env-store.ts`, `src/daemon/memory/store.ts`, `src/daemon/mesh/dialer.ts`, `src/daemon/platform/win32/windows-cmd-shim-resolution.ts`, `src/daemon/pm-capabilities/inventory.ts`, `src/daemon/project-files.ts`, `src/daemon/workspace-files.ts`, `src/daemon/provider-manager/credential-revision.ts`, `src/daemon/provider-manager/runtime-resolver.ts`, `src/daemon/provider-manager/secrets-store.ts`, `src/daemon/proxy.ts`, `src/daemon/quota/provider-quota.ts`, `src/daemon/quota/vendor-health.ts`, `src/daemon/router/target-port.ts`, `src/daemon/update-checker.ts`, `src/relay/guards.ts`, `src/shared/paths.ts`, `src/vendors/_common/setup/version-probe.ts`, `src/vendors/codex/catalog.ts`, `src/web/forward-reply.ts`

Check: The key must follow the identity of the source, not just its path: a directory replaced during an in-flight ACL call was reported as done. A failed or empty lookup must use the short retry backoff, because degraded model catalogs and failed update checks stayed cached for hours ([cache bounds](AGENTS.md#caches-and-state-bounds)).

Seen in: `43d70fad`, `18e2fa2b`/`7df95c32`, `8023745a`/`edcac7bb`, `50ac3399`

### Growing data has a cap in limits.ts

Trigger: `src/daemon/ledger/driver-events.ts`, `src/daemon/ledger/snapshot.ts`, `src/shared/snapshot.ts`, `src/daemon/memory/snapshot.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/feishu/inbound.ts`, `src/daemon/feishu/outbound.ts`, `src/daemon/feishu/lanes.ts`, `src/daemon/router/target-port.ts`, `src/daemon/peers/proxy.ts`, `src/daemon/proxy.ts`, `src/daemon/terminal/session.ts`, `src/daemon/update-checker.ts`, `src/daemon/store/backup-rotation.ts`, `src/daemon/sent-files.ts`, `src/daemon/ledger/sent-files.ts`, `src/daemon/uploads.ts`, `src/daemon/project-files.ts`, `src/daemon/admin/socket.ts`, `src/daemon/ui-server/file-stream.ts`, `src/daemon/ui-server/http.ts`, `src/daemon/ui-server/server.ts`, `src/daemon/ui-server/sessions.ts`, `src/daemon/ui-server/stored-files.ts`, `src/daemon/peers/routes.ts`, `src/daemon/peers/oauth-loopback-bridge.ts`, `src/daemon/feishu/api.ts`, `src/daemon/feishu/attachments.ts`, `src/daemon/feishu/context.ts`, `src/daemon/feishu/files.ts`, `src/daemon/feishu/inbound-checkpoint.ts`, `src/daemon/mesh/relay-client.ts`, `src/daemon/driver/base-driver.ts`, `src/daemon/driver/child-io.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/ledger/pm-context-snapshot.ts`, `src/daemon/ledger/router-digest-fit.ts`, `src/daemon/provider-manager/recipes.ts`, `src/daemon/router/config-sync.ts`, `src/daemon/router/dispatcher.ts`, `src/daemon/setup/setup.ts`, `src/daemon/triggers/launch.ts`, `src/daemon/watches/launch.ts`, `src/hub/transport.ts`, `src/relay/core.ts`, `src/relay/lease-checkpoint.ts`, `test/mock-llm/server.ts`

Check: In-memory queues, snapshots, and peer or download bodies need both a byte cap and an entry cap sized for the [one-month workload](AGENTS.md#caches-and-state-bounds). Response readers ran past the cap when `Content-Length` was missing, empty records escaped byte-only caps, and `.then()` on a promise that lives as long as the session leaked listeners.

Seen in: `2bdf6ff9`, `eb0386bd`, `4ba0f65d`, `50b3d57a`, #409, #508, #523, #573, #615, #651

### Front-end selectors return stable references

Trigger: `src/web/App.tsx`, `src/web/WorkbenchSurfaces.tsx`, `src/web/shell-surfaces.tsx`, `src/web/selectors.ts`, `src/web/*-selectors.ts`, `src/web/device-hub.ts`, `src/web/router-host.ts`, `src/web/*-model.ts`, `src/web/use*.ts`, `src/web/WorkbenchSettings.tsx`, `src/web/conversation-list.ts`, `src/web/deliverables-layout.ts`, `src/web/graph-flow.ts`, `src/web/project-list.ts`, `src/web/quota.ts`, `src/web/router-stream.ts`, `src/web/settings-device-target.ts`, `src/web/system-events.ts`, `src/web/turn-boundaries.ts`, `src/web/turn-progress.ts`, `src/web/vendor-sync-view.ts`, `src/web/worker-pick.ts`, `src/web/components/Conversation.tsx`, `src/web/components/RouterWorkbench.tsx`, `src/web/components/WorkerConversation.tsx`, `src/shared/decisions.ts`, `src/shared/deliverables.ts`, `src/shared/reminders.ts`

Check: Follow the props of memoized panes back to their source: a background Worker pulse must not re-render an unrelated pane. Raw fleet lists, live `HubState` objects, and inline JSX slots passed through pane wrappers broke `memo` even though each selector was stable.

Seen in: `43d70fad`, `473db164`, `0fc0e181`, `f52e5e95`, `9dd20f40`, #541, #648, #688

### Stale in-flight requests never overwrite newer state or navigation

Trigger: `src/web/query-client.ts`, `src/web/settings-model.ts`, `src/web/provider-auth-flow.ts`, `src/web/update-model.ts`, `src/web/channels-model.ts`, `src/web/capabilities-model.ts`, `src/web/workbench-nav.ts`, `src/web/usePendingWorkerNavigation.ts`, `src/web/use-side-chat.ts`, `src/web/components/ProvidersSettings.tsx`, `src/web/components/ProviderDetailPanels.tsx`, `src/web/components/AccountSettings.tsx`, `src/daemon/peers/oauth-loopback-*.ts`, `src/daemon/provider-manager/manager.ts`, `src/daemon/feishu/setup-service.ts`, `src/daemon/feishu/mesh.ts`, `src/daemon/mesh/trust.ts`, `src/web/composer-suggest.ts`, `src/web/device-hub.ts`, `src/web/memory-model.ts`, `src/web/models.tsx`, `src/web/pm-persona.ts`, `src/web/resources-model.ts`, `src/web/shell-model.ts`, `src/web/terminal-model.ts`, `src/web/useProjectFiles.ts`, `src/web/useStop.ts`, `src/web/worker-roles-model.ts`, `src/web/components/ConversationTerminal.tsx`, `src/web/components/DeviceSettings.tsx`, `src/web/components/FileViewerBody.tsx`, `src/web/components/InfoTab.tsx`, `src/web/components/ManagedImage.tsx`, `src/web/components/MemoryEnvEditor.tsx`, `src/web/components/NewPmDialog.tsx`, `src/web/components/SideChatActionBar.tsx`, `src/web/components/WorkerRolesRow.tsx`, `src/daemon/actions/**`, `src/daemon/handlers.ts`, `src/daemon/worktree-cleanup.ts`, `src/daemon/peers/proxy.ts`, `src/daemon/peers/service.ts`, `src/daemon/mesh/account.ts`, `src/daemon/mesh/dialer.ts`, `src/daemon/mesh/index.ts`, `src/daemon/mesh/lease.ts`, `src/daemon/mesh/relay-client.ts`, `src/daemon/feishu/card-actions.ts`, `src/daemon/feishu/chat-sync.ts`, `src/daemon/feishu/connection.ts`, `src/daemon/feishu/inbound-catchup.ts`, `src/daemon/feishu/model-actions.ts`, `src/daemon/feishu/outbound.ts`, `src/daemon/feishu/replay.ts`, `src/daemon/feishu/settings-cards.ts`

Check: After each `await`, the code must recheck that its sheet, flow, or target is still the live one before it writes, navigates, closes, or tears down, and a query cache write must advance the generation of the exact key it writes on every branch. A late reply closed a reopened sign-in sheet, a slow OAuth status read destroyed the active bridge, and two starts for one target ran at once instead of in order.

Seen in: `2c3ff071`, `c58bac01`/`73e911b0`, `755269d9`, `9f2269fa`, `c8241fe9`, #410, #491, #551, #592, #593, #594, #600, #605, #643, #648, #705

### Interface changes come with a real-browser render

Trigger: `src/web/styles.css`, `src/web/ui/**`, `src/web/mobile/**`, `src/web/stick-scroll.ts`, `src/web/useStickToBottom.ts`, `src/web/useVirtualRows.ts`, `src/web/pane-widths.ts`, `src/web/shell-layout.ts`, `src/web/App.tsx`, `src/web/WorkbenchSettings.tsx`, `src/web/WorkbenchSurfaces.tsx`, `src/web/shell-surfaces.tsx`, `src/web/file-preview-host.tsx`, `src/web/unsaved-guard.tsx`, `src/web/components/*.tsx`, `src/web/useMediaQuery.ts`

Check: [Render the changed screen](docs/review-and-merge.md#verify-on-the-real-surface) narrow and wide at `Default` and `XL` with long unbreakable names: headers, toolbars, and right panels clipped or overlapped there, and sticky or floating controls covered click targets after scrolling. For scrolling and focus, try a small upward scroll while a reply streams, and close a drawer, because both lost the user's position.

Seen in: `0fc0e181`, `a55ca6f0`, #382, #469, `59358e6e`, #541, #549, #551, #552, #554, #556, #590, #593, #594, #608, #614, #635, #647, #649, #664, #689

### A rewrite keeps what the old code guaranteed

Trigger: `src/web/file-preview-host.tsx`, `src/web/side-panel.ts`, `src/web/unsaved-guard.tsx`, `src/web/settings-drafts.ts`, `src/web/settings-device-target.ts`, `src/web/components/Conversation.tsx`, `src/web/components/Composer.tsx`, `src/web/components/Messages.tsx`, `src/web/components/Markdown.tsx`, `src/web/components/FilePreview.tsx`, `src/web/components/FileViewerBody.tsx`, `src/web/components/WorkPanelShell.tsx`, `src/web/components/ProviderDetailPanels.tsx`, `src/web/components/SettingsDialog.tsx`, `src/web/WorkbenchSettings.tsx`, `src/web/WorkbenchSurfaces.tsx`, `src/web/shell-surfaces.tsx`, `src/web/mobile/**`, `src/web/ui/**`, `src/web/components/ImageLightbox.tsx`, `src/web/components/MessageList.tsx`, `src/web/components/WorkerConversation.tsx`, `src/web/components/RouterWorkbench.tsx`

Check: Several screens host these components, so check the ones the author did not mention (expanded dialogs, drawers, mobile). Rewrites dropped the unsaved-draft guard on one navigation route, return targets, read-only and archived states, and the fallback for unknown values; an intended removal belongs in the PR body.

Seen in: `9dd20f40`, #436, #546, #550, #551, #552, #554, #556, #590, #593, #594, #611, #624, #631, #635, #646, #648, #649, #664, #705

### Feishu replay and transient-error paths settle cleanly

Trigger: `src/daemon/feishu/inbound*.ts`, `src/daemon/feishu/replay.ts`, `src/daemon/feishu/stream.ts`, `src/daemon/feishu/stream-cards.ts`, `src/daemon/feishu/outbound.ts`, `src/daemon/feishu/connection.ts`, `src/daemon/feishu/service.ts`, `src/daemon/feishu/store.ts`, `src/daemon/feishu/transport.ts`, `src/daemon/feishu/lanes.ts`, `src/daemon/feishu/account-bot.ts`, `src/daemon/feishu/context.ts`, `src/daemon/feishu/cards.ts`, `src/daemon/feishu/chat-sync.ts`, `src/daemon/feishu/decision-cards.ts`, `src/daemon/feishu/text-cards.ts`, `src/daemon/feishu/mesh.ts`, `src/daemon/feishu/sdk.ts`, `src/daemon/feishu/setup-service.ts`

Check: The catch-up cursor may advance only after a message is handled, because advancing it early lost messages on reconnect. Recovery must clear its own `lastError` without clearing a newer one, and a failed turn must leave its reason on the card.

Seen in: `f294936b`/`a4d5ca8d`, `5a2a2f03`, #411, #583

### Child processes are tracked and gone before cleanup

Trigger: `src/daemon/driver/process.ts`, `src/daemon/driver/proc-lifecycle.ts`, `src/daemon/platform/pty.ts`, `src/daemon/terminal/manager.ts`, `src/daemon/terminal/session.ts`, `src/daemon/process-ledger.ts`, `src/daemon/provider-manager/manager.ts`, `src/daemon/provider-manager/credential-revision.ts`, `src/vendors/_common/setup/version-probe.ts`, `src/vendors/_common/setup/spawn-auth-process.ts`, `src/daemon/self-reload.ts`, `test/e2e/harness.ts`, `src/daemon/git/gh.ts`, `src/daemon/git/git.ts`, `src/daemon/open-file.ts`, `src/daemon/pick-folder.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/platform/sleep.ts`, `src/daemon/platform/win32/acl.ts`, `src/daemon/platform/win32/process-tree.ts`, `src/daemon/platform/win32/mxc-runner.ts`, `src/daemon/driver/base-driver.ts`, `src/daemon/driver/child-io.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/driver/model-catalog.ts`, `src/daemon/handover/*.ts`, `src/daemon/provider-manager/recipes.ts`, `src/daemon/setup/setup.ts`, `src/daemon/shutdown.ts`, `src/daemon/terminal/service.ts`, `src/daemon/triggers/launch.ts`, `src/daemon/watches/launch.ts`, `src/daemon/workspace-files.ts`, `src/vendors/_common/acp/transport.ts`, `src/vendors/_common/setup/file-helpers.ts`, `src/vendors/*/setup.ts`, `src/vendors/*/catalog.ts`, `src/vendors/*/handover.ts`, `src/vendors/pi/composer.ts`, `src/vendors/pi/fork-turn.ts`, `scripts/test-related.ts`, `scripts/verify-smoke.ts`, `test/spawn-guard.ts`, `test/smoke/*.ts`, `test/blind-walkthrough/isolated-app.ts`, `test/eval/isolation.ts`, `test/eval/trial.ts`, `test/eval/product/harness.ts`, `test/mock-llm/harness.ts`, `test/mock-llm/supervisor-client.ts`, `test/tester/local-instance.ts`, `test/ui-polish/capture.ts`, `test/ui-polish/seed.ts`

Check: Every child, including PTYs, direct spawns, and version or credential probes, must be tracked or exit with the daemon, and `close()` must abort it and await its `close` event, even when a retry follows a cancel at once. Probes outlived the daemon, and test harnesses deleted `AGENT_HUB_HOME` while the daemon was still running.

Seen in: `6af05c80`, `4b557b03`, `601cb7cb`, #509, #517, #584

### Tests wait for events, not for time

Trigger: `src/daemon/mesh/mesh.test.ts`, `src/daemon/router/target-port.test.ts`, `src/daemon/feishu/inbound-checkpoint.test.ts`, `src/vendors/_common/acp/driver.test.ts`, `test/e2e/*.ts`, `test/smoke/*.ts`, `test/tester/**/*.ts`, `test/mock-llm/*.ts`, `test/fake-devices/main.ts`, `test/ui-polish/screens.ts`, `test/ui-polish/capture.ts`, `test/windows/**`, `src/**/test-helpers.ts`

Check: Wait for the event or drive fake timers, and keep each timeout at twice the slowest CI run seen. The mesh lease test ran on the real clock and failed on slow CI, and a Feishu retry test slept, which `src/wall-clock-guard.test.ts` does not catch.

Seen in: `12633961`, `d82bae28`, #397, `d5b74cfd`, `0164074a`, #536

### Persisted fields have a reader and dual retention bounds

Trigger: `migrations/**`, `src/shared/resource-registry.ts`, `src/daemon/ledger/db-table-retention.ts`, `src/daemon/ledger/worker-retention.ts`, `src/daemon/file-cleanup.ts`, `src/daemon/db-retention.ts`, `src/daemon/uploads.ts`, `src/daemon/sent-files.ts`, `src/daemon/feishu/store.ts`, `src/daemon/store/backup-rotation.ts`, `src/daemon/vendor-sync/backup.ts`, `src/daemon/push/subscriptions.ts`, `src/shared/paths.ts`, `src/daemon/ledger/messages.ts`, `src/daemon/ledger/turns.ts`, `src/daemon/ledger/turn-tools.ts`, `src/daemon/ledger/steps.ts`, `src/daemon/ledger/handover.ts`, `src/daemon/ledger/handover-preamble.ts`, `src/daemon/ledger/router.ts`, `src/daemon/ledger/files.ts`, `src/daemon/ledger/sent-files.ts`, `src/daemon/ledger/schedule-runs.ts`

Check: Find the production reader of each new column, JSON field, or directory: raw tool inputs and used handover preambles were stored and never read. A growing table needs an age cap and a count or byte cap, while the registry test accepts just one.

Seen in: `01ec18ad`, `9c3254de`, #541

### Detached child processes and temp dirs stay inside the session boundary

Trigger: `src/daemon/session-tmp.ts`, `src/daemon/session-tmp-paths.ts`, `src/daemon/side-chat-memory.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/platform/win32/fs-safe.ts`, `src/daemon/resources/session-processes.ts`, `src/daemon/resources/branch-cleanup.ts`, `src/daemon/resources/worktree-hold.ts`, `src/daemon/worktree-cleanup.ts`, `src/daemon/git/branches.ts`, `src/daemon/git/relay-carry.ts`, `src/daemon/watches/runner.ts`, `src/daemon/setup/setup.ts`, `src/daemon/launch.ts`, `src/daemon/driver/process.ts`, `src/daemon/driver/proc-lifecycle.ts`, `src/daemon/driver/npx-cache.ts`, `src/daemon/driver/sandbox-runtime.ts`, `src/daemon/driver/mcp-probe.ts`, `src/daemon/router/sandbox.ts`, `src/daemon/process-ledger.ts`, `src/daemon/terminal/*.ts`, `src/daemon/watches/launch.ts`, `src/daemon/triggers/launch.ts`, `src/daemon/triggers/runner.ts`, `src/daemon/platform/pty.ts`, `src/daemon/platform/win32/process-tree.ts`, `src/daemon/platform/win32/mxc-runner.ts`, `src/daemon/platform/win32/worktree-roots.ts`, `src/daemon/file-cleanup.ts`, `src/daemon/git/git.ts`, `src/daemon/provider-manager/recipes.ts`, `src/daemon/resources/inspector.ts`, `src/daemon/ledger/worker-retention.ts`, `src/daemon/memory/fs-helpers.ts`, `src/daemon/memory/snapshot.ts`, `src/vendors/_common/setup/browser-capture.ts`, `src/vendors/agy/gemini-dir.ts`, `src/vendors/kimi/driver.ts`, `src/vendors/pi/readonly.ts`

Check: Cleanup may delete or kill only what it has just proved this session owns, and may delete a branch only when its merge evidence survives reverts and later edits on `main`. A trailing `/` made `lstatSync` follow a symlink, an `existsSync` pre-check skipped dangling symlinks, another data directory's processes looked like leftovers, and a failed scan was read as "repository gone".

Seen in: `600067d6`, `60e0ab75`, `ac55c10f`, `ba599181`/`ea9ff72f`, `ba599181`/`12815bc8`, `e3da4c13`, #497, #523, #536, #549, #598, #600

### Launch fingerprints stay stable across unrelated sessions and background edits

Trigger: `src/daemon/launch.ts`, `src/daemon/driver/base-driver.ts`, `src/daemon/driver/data-dir-deny.ts`, `src/daemon/side-chat-memory.ts`, `src/shared/launch.ts`, `src/shared/readonly-policy.ts`

Check: Every input hashed into `launchFingerprint` must depend only on this session's own configuration. Sibling sessions, `state/` directory listings, and memory or plugin edits made live sessions restart on their next message.

Seen in: #434, #573, #602

### Text shipped to agents holds in any project

Trigger: `src/daemon/prompt.ts`, `src/daemon/router/prompt.ts`, `src/daemon/ledger/task-graphs/delivery.ts`, `src/daemon/ledger/task-graphs/text.ts`, `src/shared/hub-manual.ts`, `src/shared/review.ts`, `src/shared/orchestration-skill.ts`, `src/shared/task-graph-skill.ts`, `src/daemon/project-catalog/prompt.ts`, `src/daemon/task-graph-skill.ts`, `src/daemon/driver/protocol.ts`, `src/daemon/handover/*.ts`, `src/daemon/ledger/app-approvals.ts`, `src/daemon/ledger/checklist-reminders.ts`, `src/daemon/ledger/handover-text.ts`, `src/daemon/ledger/hub-commands.ts`, `src/daemon/ledger/memory-audit-loop.ts`, `src/daemon/ledger/pm-notices.ts`, `src/daemon/ledger/router.ts`, `src/daemon/ledger/schedules.ts`, `src/daemon/ledger/takeover.ts`, `src/daemon/ledger/task-graph-handoff.ts`, `src/daemon/ledger/turn-background-waits.ts`, `src/daemon/ledger/vendor-switch-context.ts`, `src/daemon/ledger/worker-role-scorecard.ts`, `src/daemon/ledger/task-graphs/decision.ts`, `src/daemon/ledger/task-graphs/lifecycle.ts`, `src/daemon/ledger/task-graphs/progress.ts`, `src/daemon/ledger/task-graphs/spec-errors.ts`, `src/daemon/ledger/task-graphs/worker-hooks.ts`, `src/daemon/ledger/workers/direct-chat.ts`, `src/daemon/ledger/workers/reports.ts`, `src/daemon/ledger/workers/text.ts`, `src/daemon/ledger/workers/timers.ts`, `src/shared/driver.ts`, `src/shared/memory-index-audit.ts`, `src/shared/pending-asks.ts`, `src/shared/pm-agenda.ts`, `src/shared/pm-watch.ts`, `src/shared/prompt-policy.ts`, `src/shared/trigger.ts`, `src/shared/worker.ts`, `src/hub/*.ts`, `src/vendors/*/handover.ts`, `src/vendors/*/spec.ts`, `src/vendors/claude/readonly.ts`

Check: Bellwood's own workflow steps and review rules leaked into the shipped prompts and skills, so read changed instructions as a user of another toolchain or of a project without git or CI. `src/prompt-portability.test.ts` catches known names and commands, not an unstated prerequisite.

Seen in: `2ede7cc6`, `7eaeea84`, #402

### A result is matched to its request by an id both carry

Trigger: `src/web/router-commands.ts`, `src/web/router-stream.ts`, `src/web/router-topbar-model.ts`, `src/web/useStop.ts`, `src/web/turn-boundaries.ts`, `src/web/terminal-model.ts`, `src/web/components/Notices.tsx`, `src/daemon/driver/stop-coordination.ts`, `src/daemon/ledger/stop-settlement.ts`, `src/daemon/ledger/router-command-*.ts`, `src/daemon/ledger/router-sync-meta.ts`, `src/daemon/router/config-sync.ts`, `src/daemon/router/dispatcher.ts`, `src/daemon/peers/oauth-loopback-state.ts`, `src/daemon/feishu/context.ts`, `src/daemon/terminal/manager.ts`, `src/daemon/git/handoff-nav.ts`, `src/daemon/stop-handler.ts`, `src/daemon/driver/batch-bookkeeping.ts`, `src/daemon/app-approvals/broker.ts`, `src/daemon/agent-api/server.ts`, `src/daemon/ui-server/server.ts`, `src/daemon/ledger/app-approvals.ts`, `src/daemon/ledger/sandbox-approvals.ts`, `src/daemon/ledger/change-log.ts`, `src/daemon/ledger/messages.ts`, `src/daemon/ledger/router.ts`, `src/daemon/ledger/turn-tools.ts`, `src/daemon/ledger/turn-completions.ts`, `src/daemon/ledger/workers/side-chat.ts`, `src/daemon/provider-manager/manager.ts`, `src/daemon/router/target-port.ts`, `src/daemon/mesh/trust.ts`, `src/daemon/peers/oauth-loopback-bridge.ts`, `src/daemon/feishu/inbound-*.ts`, `src/daemon/feishu/card-actions.ts`, `src/daemon/feishu/mesh-approvals.ts`, `src/vendors/claude/driver.ts`, `src/vendors/codex/app-approval.ts`, `src/vendors/codex/server-requests.ts`, `src/web/client.ts`, `src/web/connection.ts`, `src/web/decision-actions.ts`, `src/web/device-hub.ts`, `src/web/provider-auth-flow.ts`, `src/web/state.ts`, `src/web/use-side-chat.ts`, `src/web/components/AccountSettings.tsx`, `src/web/components/ConversationTerminal.tsx`, `src/web/components/ProviderDetailPanels.tsx`, `src/web/components/ProvidersSettings.tsx`, `src/web/components/RouterStream.tsx`

Check: The request must carry an id or a monotonic sequence that every reply, event, and snapshot echoes; timestamps, equal text, and arrival order paired results with the wrong request. Try the result arriving before the reply, and the same id repeated after a restart.

Seen in: #449, #453, #514, #549, #581, #583, #592, #640, #643, #705

### PM-owned queues and background jobs handle archive, unarchive, and owner teardown

Trigger: `src/daemon/ledger/persona.ts`, `src/daemon/ledger/schedules.ts`, `src/daemon/ledger/schedule-runs.ts`, `src/daemon/ledger/memory-audit-loop.ts`, `src/daemon/ledger/pm-watches.ts`, `src/daemon/ledger/pm-agenda-reminders.ts`, `src/daemon/ledger/task-graphs/slot-queue.ts`, `src/daemon/ledger/task-graphs/slots.ts`, `src/daemon/ledger/task-graphs/lifecycle.ts`, `src/daemon/ledger/ledger.ts`, `src/daemon/ledger/workers/lifecycle.ts`, `src/daemon/ledger/workers/cleanup.ts`, `src/daemon/ledger/workers/dispatch.ts`, `src/daemon/ledger/pm-watch-commands.ts`, `src/daemon/ledger/pm-agenda.ts`, `src/daemon/ledger/pm-delivery.ts`, `src/daemon/ledger/pm-notices.ts`, `src/daemon/ledger/pending-asks.ts`, `src/daemon/ledger/sandbox-approvals.ts`, `src/daemon/ledger/project-catalog.ts`, `src/daemon/ledger/schedule-edit.ts`, `src/daemon/memory/shared-audit.ts`, `src/daemon/router/target-port.ts`, `src/daemon/terminal/manager.ts`, `src/daemon/terminal/service.ts`, `src/daemon/triggers/runner.ts`, `src/daemon/watches/runner.ts`

Check: Selection, ordering, and wakeups must skip archived PMs, and archiving in the middle of a run must leave state that unarchive can resume (such as a restored `next_run_at`). When a task graph or Worker ends, its slots and watches must close in the same transaction.

Seen in: `59358e6e`, #497

### Ledger state invariants hold across every transition and reader path

Trigger: `src/daemon/ledger/context.ts`, `src/daemon/ledger/workers/start.ts`, `src/daemon/ledger/workers/dispatch.ts`, `src/daemon/ledger/workers/direct-chat.ts`, `src/daemon/ledger/workers/kind.ts`, `src/daemon/ledger/workers/lifecycle.ts`, `src/daemon/ledger/workers/cleanup.ts`, `src/daemon/ledger/task-graphs/gate.ts`, `src/daemon/ledger/task-graphs/slots.ts`, `src/daemon/ledger/pm-agenda.ts`, `src/daemon/ledger/pm-watches.ts`, `src/shared/pm-agenda.ts`, `src/daemon/router/single-turn.ts`, `src/daemon/first-run-pm.ts`, `test/eval/facts.ts`, `src/daemon/ledger/ledger.ts`, `src/daemon/ledger/hub-commands.ts`, `src/daemon/ledger/messages.ts`, `src/daemon/ledger/sessions.ts`, `src/daemon/ledger/turns.ts`, `src/daemon/ledger/settle-turn.ts`, `src/daemon/ledger/stop-settlement.ts`, `src/daemon/ledger/turn-completions.ts`, `src/daemon/ledger/turn-background-waits.ts`, `src/daemon/ledger/driver-events.ts`, `src/daemon/ledger/workers.ts`, `src/daemon/ledger/worker-state.ts`, `src/daemon/ledger/worker-view.ts`, `src/daemon/ledger/worker-roles.ts`, `src/daemon/ledger/persona.ts`, `src/daemon/ledger/fallback.ts`, `src/daemon/ledger/handover.ts`, `src/daemon/ledger/router.ts`, `src/daemon/ledger/router-command-retries.ts`, `src/daemon/ledger/project-catalog.ts`, `src/daemon/ledger/memory-audit-loop.ts`, `src/daemon/ledger/pm-capabilities.ts`, `src/daemon/ledger/workers/side-chat.ts`, `src/daemon/ledger/workers/driver-events.ts`, `src/daemon/ledger/workers/queries.ts`, `src/daemon/ledger/workers/restart-recovery.ts`, `src/daemon/ledger/workers/timers.ts`, `src/daemon/ledger/workers/worktree.ts`, `src/daemon/ledger/task-graphs/lifecycle.ts`, `src/daemon/ledger/task-graphs/worker-hooks.ts`, `src/daemon/ledger/task-graphs/slot-queue.ts`, `src/daemon/feishu/store.ts`, `src/daemon/feishu/account-bot.ts`, `src/daemon/resources/decisions.ts`, `src/daemon/actions/queue.ts`, `src/daemon/handlers.ts`, `src/daemon/agent-api/server.ts`

Check: When a state rule changes, find the sibling path that skips it: an early return, an error exit, a side chat counted as a task Worker, the Router single-turn runner, and the eval idle query each did. A caller that catches a nested `db.transaction` failure must also still be right after the inner writes roll back.

Seen in: #34, #369, `59358e6e`, #491, #497, #494, #502, #509, #541, #573, #600, #601, #607, #652, #689

### Later events never overwrite an earlier stop, failure, or source classification

Trigger: `src/daemon/ledger/turns.ts`, `src/daemon/ledger/settle-turn.ts`, `src/daemon/ledger/stop-settlement.ts`, `src/daemon/ledger/workers/driver-events.ts`, `src/daemon/ledger/loaded-skills.ts`, `src/daemon/driver/base-driver.ts`, `src/daemon/driver/stop-coordination.ts`, `src/daemon/quota/observed-quota.ts`, `src/daemon/quota/persisted-rate-limits.ts`, `src/vendors/_common/acp/handshake.ts`, `src/vendors/_common/acp/turn.ts`, `src/vendors/_common/acp/turn-stream.ts`, `src/vendors/*/turn.ts`, `src/vendors/*/turn-outcome.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/protocol.ts`, `src/vendors/codex/notifications.ts`, `src/vendors/pi/events.ts`, `src/vendors/pi/fork-turn.ts`, `src/vendors/_common/acp/driver.ts`, `src/vendors/_common/acp/protocol.ts`, `src/daemon/driver/batch-bookkeeping.ts`, `src/daemon/driver/stop-untaken.ts`, `src/daemon/stop-handler.ts`, `src/daemon/router/single-turn.ts`, `src/daemon/ledger/ledger.ts`, `src/daemon/ledger/messages.ts`, `src/daemon/ledger/sessions.ts`, `src/daemon/ledger/turn-background-waits.ts`, `src/daemon/ledger/worker-activity.ts`, `src/daemon/ledger/workers/lifecycle.ts`, `src/daemon/ledger/workers/reports.ts`, `src/daemon/ledger/workers/restart-recovery.ts`, `src/daemon/ledger/workers/text.ts`, `src/daemon/quota/driver-observer.ts`, `src/daemon/quota/provider-quota.ts`, `src/daemon/quota/vendor-health.ts`

Check: Follow the first stop or failure reason to settlement past trailing events, a process exit, and a steer. A system interrupt was reported as a user stop, a Stop during handshake retry still produced `session.started`, and a short-window quota recovery cleared a 7-day rejection.

Seen in: #480, #505, #519, #561, #579, #600, #607, #616, #658

### Vendor drivers and test doubles match the real CLI contract

Trigger: `src/vendors/*/protocol.ts`, `src/vendors/*/catalog.ts`, `src/vendors/*/transcript.ts`, `src/vendors/*/checklist.ts`, `src/vendors/*/acp-config.ts`, `src/vendors/_common/acp/protocol.ts`, `src/vendors/_common/acp/handshake.ts`, `src/vendors/_common/acp/fixtures/**`, `test/fixtures/**`, `test/eval/vendors.ts`, `test/blind-walkthrough/vendors.ts`, `src/vendors/*/driver.ts`, `src/vendors/*/launch.ts`, `src/vendors/*/spec.ts`, `src/vendors/*/capabilities.ts`, `src/vendors/*/handover.ts`, `src/vendors/*/composer.ts`, `src/vendors/*/quota.ts`, `src/vendors/*/setup.ts`, `src/vendors/*/turn*.ts`, `src/vendors/codex/app-approval.ts`, `src/vendors/codex/handshake.ts`, `src/vendors/codex/notifications.ts`, `src/vendors/codex/server-requests.ts`, `src/vendors/pi/events.ts`, `src/vendors/pi/fork-turn.ts`, `src/vendors/_common/acp/driver.ts`, `src/vendors/_common/acp/transport.ts`, `src/vendors/_common/acp/turn.ts`, `src/vendors/_common/acp/turn-stream.ts`, `src/vendors/*/fixtures/**`, `test/fake-claude/**`, `test/fake-cli-shim.ts`, `test/eval/fakes/**`, `test/eval/product/mock-model-server.ts`, `test/eval/product/real-cli-probes.ts`, `test/eval/product/vendor-profiles.ts`, `test/mock-llm/protocol-snapshot.ts`, `test/mock-llm/server.ts`, `test/mock-llm/vendors.ts`, `test/tester/vendors.ts`

Check: Compare the changed wire shape with the [real CLI](docs/review-and-merge.md#verify-on-the-real-surface), since a fake that shares the driver's mistake passes. Earlier mismatches: model ids with the effort baked in, resume errors missing from the fallback list, transcript directory layout, and background-task signals.

Seen in: #386, #501, #504, #537, #572, #576, #584, #613, #616, #626, #704

### Task-graph branch, commit, and worktree provenance stay paired

Trigger: `src/daemon/ledger/task-graphs/workspace.ts`, `src/daemon/ledger/task-graphs/upstream.ts`, `src/daemon/ledger/task-graphs/worker-hooks.ts`, `src/daemon/ledger/workers/worktree.ts`, `src/daemon/ledger/workers/branch-sync.ts`, `src/daemon/git/branch-tip.ts`, `src/daemon/git/handoff-nav.ts`, `src/daemon/handlers.ts`, `src/daemon/git/worktree-branch.ts`, `src/daemon/ledger/task-graph-handoff.ts`, `src/daemon/ledger/task-graphs/delivery.ts`, `src/daemon/ledger/task-graphs/slots.ts`, `src/daemon/ledger/workers/create.ts`, `src/daemon/ledger/workers/start.ts`

Check: `branch`, `worktreePath`, `baseCommit`, and the delivered `commit` must all describe one branch when a step overrides `step.base`, carries `artifact.branch`, or fans in several upstreams. Reviewers got an old local commit and fixes landed on stale code because fields from two branches were mixed, or the local ref was trusted over the remote.

Seen in: #491, #520, #640

### A guard detects changes to the behavior it protects

Trigger: `src/code-hygiene.test.ts`, `src/prompt-portability.test.ts`, `src/daemon/resources/registry.test.ts`, `src/web/ui-contract.test.ts`, `test/*-guard.ts`, `test/sandbox-probes.test.ts`, `src/**/*-guard.test.ts`, `src/relay/guards*.ts`, `src/direct-dependencies.test.ts`, `src/no-middle-dot-separator.acceptance.test.ts`, `src/user-docs-consistency.test.ts`, `src/vendors/contract.test.ts`, `src/hub/help-only-commands.test.ts`, `src/hub/registry.test.ts`, `src/shared/write-scope.test.ts`, `src/daemon/platform/win32.test.ts`, `src/daemon/store/db-cache.test.ts`, `src/web/selectors-cache.test.ts`, `src/web/sw-rules-cache.test.ts`, `src/web/card-corners.test.tsx`, `src/web/info-style.test.tsx`, `src/web/ui-scale.test.tsx`, `src/web/lib/palette.test.ts`, `src/web/ui/icons.test.ts`, `src/web/ui/ui-standard.test.tsx`, `scripts/lint.ts`, `scripts/*-guard.ts`, `scripts/ci-friction.test.ts`, `scripts/ci-workflows.test.ts`, `scripts/review-stamp-gate.test.ts`, `scripts/test-related.test.ts`, `scripts/verification-matrix.test.ts`, `test/*-guard.test.ts`, `test/erasable-syntax.test.ts`

Check: Reintroduce the historical bug in a fixture and see each guarded branch fail on its own: guards passed because a sibling branch or a fallback caught the sample. Legacy waivers need shrinking per-file counts, since file-level allowlists hid new violations.

Seen in: #400, #486, #500, #515, #517, #521, #522, #554, #562, #573, #577, #583, #592, #596, #599, #601, #609, #612, #620, #622, #626, #629, #636, #649, #654, #664, #665, #693, #694, #699, #704

### A passing verification result identifies the check that ran

Trigger: `scripts/wait-checks.ts`, `scripts/review-stamp-gate.ts`, `test/eval/checks.ts`, `test/eval/judge.ts`, `test/eval/report.ts`, `test/eval/product/scoring.ts`, `test/blind-walkthrough/report.ts`, `test/mock-llm/tool-assertions.ts`, `test/tester/verdict.ts`, `.github/workflows/**`, `scripts/verification-matrix*.ts`, `scripts/post-review-stamp.ts`, `scripts/verify-smoke.ts`, `scripts/test-related.ts`, `test/tester/run.ts`, `test/tester/report.ts`, `test/blind-walkthrough/runner.ts`, `test/eval/trial.ts`, `test/eval/run.eval.ts`, `test/eval/memory-checks.ts`, `test/eval/product/harness-report.ts`, `test/sandbox-probes.ts`, `test/windows/**`

Check: Make one check missing or skipped while its job stays green, and see the final verdict or exit status turn red. Skipped scenarios and runs from another commit or platform counted as passes.

Seen in: #504, #506, #508, #521, #560

### Security and policy docs stay consistent across English, Chinese, and sibling manuals

Trigger: `SECURITY.md`, `README*.md`, `docs/write-scope.md`, `docs/ui-standard.md`, `docs/ledger-database.md`, `docs/architecture.md`, `docs/linux.md`

Check: When a permission boundary or documented behavior changes, look for the old statement in the other language and the sibling manuals. Superseded sandbox restrictions stayed in one file after another was updated.

Seen in: #515, #593, #657
