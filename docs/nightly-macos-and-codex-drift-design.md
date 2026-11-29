# Nightly macOS Path Normalization and Codex 0.171.0 Schema Drift Fix

> Snapshot: 2026-11-29 (commit `50c038f1`)

## Plan review and decisions

- **Files to review:**
  - `docs/nightly-macos-and-codex-drift-design.md`: Root-cause analysis for all four nightly CI failures, structural comparison, and verification plan.
  - `src/daemon/store/backup-rotation.ts` and `src/daemon/store/symlink-backup-paths.acceptance.test.ts`: Canonical backup-path identity helper `sameBackupPath`, symlink-safe `prepareBackupPublication`, and macOS symlinked-`TMPDIR` migration tests.
  - `scripts/test-related.ts` and `scripts/test-related-symlink.acceptance.test.ts`: Vitest invocation path canonicalization `canonicalizeVitestInvocation` so symlinked `cwd` and absolute test paths match Vitest 5's `realpath` project root.
  - `src/shared/paths.ts`, `src/shared/errors.ts`, `test/blind-walkthrough/isolated-app.ts`, and `test/blind-walkthrough/socket-path-and-stderr.acceptance.test.ts`: Upfront daemon socket path validation (`assertDaemonSocketPathsFit`), `socket_path_too_long` `StartupError`, shared `resolveShortTempRoot`, and `"close"`-gated stderr flushing in `launchIsolatedBellwood`.
  - `test/mock-llm/types.ts`, `test/mock-llm/protocol-snapshot.ts`, and `test/mock-llm/codex-schema-drift.acceptance.test.ts`: Declarative `BELLWOOD_CODEX_PROTOCOL_CONTRACT`, contract-scoped semantic schema drift evaluation (`evaluateCodexProtocolDrift`), and `nightly.yml` pinned baseline update to `0.171.0`.
- **Project Manager plan review:**
  - Every quoted failure sentence in Section 1 maps to concrete acceptance scenarios (S1–S8) in Section 8.
  - All nine verification categories in Section 8 are addressed, with one-sentence non-applicability explanations where a category cannot apply.
  - Section 3 compares genuinely structurally distinct designs (patch-only vs canonical/semantic architectural boundaries) and screens each against design red flags.
- **Decisions needed:** None. Every fix stays within internal test harnesses, daemon startup diagnostics, store backup path comparison, and nightly CI schema drift gating without changing user-visible UI, agent prompts, or external APIs.

## 1. User goal

> Original failure report (2026-11-29 GitHub Actions nightly run `46193278641` on `main` `50c038f1`, blocking `v0.5.0` release and `docs/verification-matrix.json` green status):
> 1. `macos / macos (2/2)` (job `141128699158`): `src/daemon/store/migrate.test.ts > pre-upgrade backup preservation across repeated migration failures > preserves the pre-upgrade rollback backup across three consecutive restarts after a partial migration commit and prunes only after recovery` failed with `AssertionError: expected '/private/var/folders/...' to be '/var/folders/...'`.
> 2. `macos / macos (1/2)` (job `141128699042`): `scripts/related-graph-followups.test.ts` tests `7 & S8` and `9` failed with `AssertionError: expected false to be true`; `test/blind-walkthrough/runner.test.ts > clears a previously blocked mission from blockedMissions once resumeBlindWalkthrough achieves it` failed with `Error: Isolated daemon exited early (code 1): agent-hub: 没问到 claude 的模型名单（回的名单是空的或者认不出）`.
> 3. `real-cli-mock-llm (ubuntu protocol drift)` (job `141128698822`): Step 9 passed for all four real CLIs (`claude`, `codex`, `pi`, `deepseek`); Step 10 `Check Codex app-server JSON Schema drift (pinned 0.169.0 -> latest 0.171.0)` failed with `Breaking JSON Schema drift detected: 0 removed, 38 changed, 2 added` (`v2/ModelProviderDefaultSetParams.json`, `v2/ThreadSearchPartialNotification.json`, 38 changed files).

Eliminate all four nightly CI failures at their root causes—macOS symlinked `TMPDIR` path mismatches, macOS `sun_path` 103-byte socket-length / stderr-flush races, and overly brittle whole-file JSON Schema drift gating—while verifying whether Codex `0.171.0` introduces any real breaking impact on `src/vendors/codex/`.

## 2. Current state and history

### Design history

1. **Migration backup anchors (`f5621209`, PR #523):** `docs/data-safety-boundary-hardening-design.md` added `src/daemon/store/backup-rotation.ts` with `canonicalDir` and `canonicalFilePath` so anchors and pruning handle macOS `/var` -> `/private/var` symlinks. Two sibling tests (`src/daemon/store/backup-publication.test.ts:53` and `src/daemon/store/maintenance.test.ts:21`) canonicalized their temp directories with `realpathSync.native`, but `src/daemon/store/migrate.test.ts:17` did not, and `prepareBackupPublication` (`src/daemon/store/backup-rotation.ts:279`) compared `anchor.backupFile === replaceAnchored` as raw strings. Local Worker sandboxes set `TMPDIR=/private/tmp/bw-...` (already canonical), masking the bug until `macos-15` CI ran with `TMPDIR=/var/folders/.../T/`.
2. **`test:related` forks-worker SIGTERM tests (`fcba1992`, PR #517):** `docs/test-related-fanout-design.md` added `runVitest` process-group teardown and two integration tests (`7 & S8` and `9`) in `scripts/related-graph-followups.test.ts`. Both tests create `scratchTmp` under `tmpdir()` without `realpathSync.native` and pass absolute `probeTest` and `vitestConfig` paths alongside `{ cwd: scratchTmp }` to `runVitest`. Under local canonical `TMPDIR` (`/private/tmp/...`), Vitest's `root` matched the CLI filter; under macOS CI's symlinked `/var/folders/...`, Vitest 5.0.5 resolved `root` to `/private/var/folders/...` and rejected the `/var/folders/...` absolute filter with `No test files found, exiting with code 1`.
3. **Blind walkthrough isolated daemon (`fca449c2`, PR #504):** `docs/blind-new-user-walkthrough-design.md` introduced `test/blind-walkthrough/isolated-app.ts` and `runner.test.ts`. While `test/e2e/harness.ts:483` (`shortTmp`) and `test/blind-walkthrough/cli.ts:27` (`shortTempParent`) fall back to `/tmp` when `tmpdir()` exceeds 40 bytes to stay under macOS's 103-byte Unix socket `sun_path` limit, `runner.test.ts:13` and `isolated-app.test.ts:12` used `tmpdir()` directly. The 8th test's longer prefix (`"blind-resume-unblock-tmp-"`, 31 chars with random suffix) pushed `tempRoot` on `macos-15` to 88 bytes: `hub.sock` hit exactly 103 bytes and passed `startAgentApi`, then `ensureFirstRunPm` probed fake `claude` and logged `没问到 claude 的模型名单`, and then `startAdminSocket` crashed 300 lines later because `admin.sock` was 105 bytes (`> 103`). Because `isolated-app.ts:314` resolved `exited` on `child.once("exit")` instead of `child.once("close")`, the early-exit error raced ahead of the final `stderr` flush and reported only the benign earlier model-catalog log line.
4. **Codex JSON Schema drift gate (`df3e0e83`, PR #508):** `docs/real-cli-mock-model-design.md` added `diffJsonSchemaTrees` and `evaluateJsonSchemaDrift` in `test/mock-llm/protocol-snapshot.ts` and wired `.github/workflows/nightly.yml:72-91` to diff `@openai/codex@0.169.0` against `@openai/codex@latest`. The original premise treated any changed `.json` file as breaking. In practice, `codex app-server generate-json-schema` inlines transitive `definitions` into every file and Codex publishes weekly minor releases (`0.171.0` on nightly, and `0.172.0` is already `@latest` on npm as of 2026-11-29), causing additive optional fields and unused schema edits to fail 35–38 files at once.

### Core concepts

| State / invariant | Write authority | Duplicated today? | Missing concept |
| --- | --- | --- | --- |
| Canonical DB backup path identity | `src/daemon/store/backup-rotation.ts` | Yes: `prepareBackupPublication:279` uses raw `===` while `pruneSameVersionBackups` uses `canonicalFilePath`; `migrate.test.ts` compares raw `join(dir, ...)` against SQLite's canonical `mainDbFile(db)`. | Exported `sameBackupPath(a, b)` canonical path equality contract used consistently across backup publication and tests. |
| Vitest CLI invocation paths (`cwd`, `--config`, file filters) | `scripts/test-related.ts` (`runVitest`) | No normalization in `runVitest`; callers pass raw symlinked `tmpdir()` paths. | `canonicalizeVitestInvocation(args, cwd)` aligning `cwd` and contained absolute CLI path args with Vitest's `realpath` project root. |
| Daemon Unix socket path budget (`<= 103` bytes) & isolated daemon lifecycle | `src/shared/paths.ts`, `src/daemon/daemon.ts`, `test/blind-walkthrough/isolated-app.ts` | Checked lazily per socket (`hub.sock` at `daemon.ts:454`, `admin.sock` at `daemon.ts:781`); short temp root helper duplicated in `cli.ts:27`, `harness.ts:483`, `verify-smoke.ts:64`, missing in `runner.test.ts` and `isolated-app.test.ts`. | Upfront `assertDaemonSocketPathsFit` + `StartupError("socket_path_too_long")`, shared `resolveShortTempRoot`, and `"close"`-gated stderr drain before early-exit rejection. |
| Codex app-server protocol compatibility | `test/mock-llm/protocol-snapshot.ts` & `.github/workflows/nightly.yml` | Used Codex RPC methods live in `src/vendors/codex/*.ts` without a declarative contract for the drift gate. | `BELLWOOD_CODEX_PROTOCOL_CONTRACT` + semantic `evaluateCodexProtocolDrift` that distinguishes breaking contract drift from additive or unused schema updates. |

### Verified evidence

1. **Failure 1 (`migrate.test.ts`) `[Measured]`:** Ran `pnpm exec vitest run src/daemon/store/migrate.test.ts` with `TMPDIR` set to a symlinked directory mimicking `/var/folders/... -> /private/var/folders/...`. Failed identically at `src/daemon/store/migrate.test.ts:160` (`Expected: ".../v/folders/.../hub.sqlite.bak-1-..."`, `Received: ".../real-t/.../hub.sqlite.bak-1-..."`). Also verified `src/daemon/store/migrate.test.ts:308` (`expect(recovered.backupFile).not.toBe(join(dir, originalBackup))`) would silently false-pass under a symlinked `TMPDIR`, and `src/daemon/store/backup-rotation.ts:279` uses raw `anchor.backupFile === replaceAnchored`.
2. **Failure 2 (`related-graph-followups.test.ts` S7 & S9) `[Measured]`:** Ran `pnpm exec vitest run scripts/related-graph-followups.test.ts -t "7 & S8|9\)"` under a symlinked `TMPDIR`; both tests timed out waiting for `readyFile` and failed at lines `702` and `885` (`AssertionError: expected false to be true`). Isolated probe against real macOS `/tmp -> /private/tmp` proved `vitest.mjs run --pool=forks --config /tmp/.../vitest.probe.config.mjs /tmp/.../forks-probe.test.mjs` with `cwd: /tmp/...` exits `1` with `No test files found, exiting with code 1` because Vitest resolves `root` to `/private/tmp/...` while matching filter `/tmp/.../forks-probe.test.mjs`; passing relative or canonical paths exits `0`.
3. **Failure 3 (`blind-walkthrough/runner.test.ts`) `[Measured]`:** Launched `launchIsolatedBellwood` (`test/blind-walkthrough/isolated-app.ts:260`) with an exact 88-byte `tempRoot` (matching `macos-15` `/private/var/folders/xx/<30>/T/blind-resume-unblock-tmp-XXXXXX`). Confirmed `hubSock` = 103 bytes passes `src/daemon/daemon.ts:454`, `ensureFirstRunPm` (`daemon.ts:561`) logs `agent-hub: 没问到 claude 的模型名单（回的名单是空的或者认不出）`, and `startAdminSocket` (`daemon.ts:781`) throws at `src/shared/paths.ts:491` (`105 字节，超过 macOS 的上限 103 字节：.../h/run/admin.sock`). Confirmed `test/blind-walkthrough/isolated-app.ts:314` resolves `exited` on `child.once("exit")` instead of `child.once("close")`, allowing the promise rejection to fire before the final `stderr` chunk from `entry.ts:177` arrives.
4. **Failure 4 (Codex `0.169.0 -> 0.171.0` schema drift) `[Measured]`:** Installed real `@openai/codex@0.171.0` in a temp prefix, generated full JSON Schema trees for local `codex-cli 0.169.0` and `codex-cli 0.171.0`, and ran structural diffs across every file and `$defs`/`definitions` entry plus `test/mock-llm/real-cli-e2e.test.ts` against real `codex-cli 0.171.0`:
   - Real `codex-cli 0.171.0` passed both real-CLI + mock-LLM tests (`completes two consecutive turns with stable prompt-cache prefix` and `resumes a real CLI session across a Bellwood daemon restart`, 5.8s).
   - Audited all 15 outbound client requests (`initialize`, `skills/extraRoots/set`, `skills/list`, `model/list`, `account/read`, `account/rateLimits/read`, `account/login/start`, `account/login/cancel`, `thread/start`, `thread/resume`, `thread/fork`, `thread/delete`, `turn/start`, `turn/steer`, `turn/interrupt`): **15/15 byte-for-byte identical** request parameter schemas.
   - Audited all 14 handled server notifications (`serverRequest/resolved`, `thread/started`, `turn/started`, `turn/plan/updated`, `turn/completed`, `item/started`, `item/completed`, `item/reasoning/textDelta`, `item/reasoning/summaryTextDelta`, `item/agentMessage/delta`, `item/fileChange/patchUpdated`, `thread/tokenUsage/updated`, `account/rateLimits/updated`, `account/login/completed`) and 4 server requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `mcpServer/elicitation/request`, `item/tool/requestUserInput`): **zero breaking changes** to any field or enum consumed by `src/vendors/codex/`.
   - All 35–38 changed files and 2 added files collapse to 9 deltas: (a) 2 added files/variants (`v2/ModelProviderDefaultSetParams.json`, `v2/ThreadSearchPartialNotification.json`), (b) optional nullable `environmentId` added to MCP types (`McpServerElicitationRequestParams`, `McpToolCallThreadItem`, etc.), (c) optional `reason` added to `AccountUpdatedNotification`, (d) `"bioPolicy"` added to `CodexErrorInfo` enum, (e) optional `headers_helper*` added to `OtelRequirements`, (f) optional `includedThreadIds` & doc edit in `ThreadListParams`, (g) additive `ThreadRealtime*` types, (h) `AgentMessageDisplay` refactored to `oneOf` (optional field unused by Bellwood), and (i) `Project.position` removed (unused by Bellwood).
   - Also verified `npm view @openai/codex version` is already `0.172.0` on 2026-11-29, confirming a pure version bump without semantic compatibility would break nightly again on the next run.

## 3. Reference designs and approach comparison

### Reference designs

1. **Buf Breaking Change Detection (`buf breaking`, [buf.build/docs/breaking/rules](https://buf.build/docs/breaking/rules/)):** Rather than failing on raw `.proto` file byte diffs, Buf classifies schema changes semantically (WIRE / FILE / PACKAGE compatibility) so additive fields, new RPC methods, and doc edits pass while field removals, type narrowing, or removed enum values fail CI.
2. **OpenAPI Diff / `oasdiff` ([github.com/Tufin/oasdiff](https://github.com/Tufin/oasdiff)):** Separates breaking vs non-breaking OpenAPI / JSON Schema changes by direction (adding a required request parameter or removing a response property breaks clients; adding an optional property or new endpoint is non-breaking).
3. **Node.js `child_process` lifecycle & Vitest root resolution ([nodejs.org/api/child_process.html#event-close](https://nodejs.org/api/child_process.html#event-close), [vitest.dev/config/#root](https://vitest.dev/config/)):** Node.js documents that `"exit"` can fire before stdio streams close and recommends `"close"` whenever callers inspect captured stdout/stderr; Vitest canonicalizes its project root via `realpath`, requiring absolute CLI path arguments or `cwd` to share the canonical root.

### Approach comparison

| Candidate | Failure 1 (`migrate` / `backup-rotation`) | Failure 2 (`test:related` Vitest) | Failure 3 (`blind-walkthrough` / daemon sockets) | Failure 4 (Codex schema drift) | Verdict |
| --- | --- | --- | --- | --- | --- |
| **A. Test-only & version-bump patch** | Only add `realpathSync.native` in `migrate.test.ts:17`. Leaves `prepareBackupPublication:279` raw `===`. | Only add `realpathSync.native` in `related-graph-followups.test.ts`. Leaves `runVitest` broken for any symlinked `cwd` + abs path arg. | Only shorten prefix in `runner.test.ts:483`. Leaves `admin.sock` late crash, opaque `daemon.log` error, and `"exit"` stderr race in `isolated-app.ts`. | Only bump `nightly.yml` from `0.169.0` to `0.171.0`. Breaks again immediately against `0.172.0` `@latest`. | **Reject.** Masks production bugs and leaves nightly brittle. |
| **B. Boundary-level canonicalization + contract-scoped semantic schema drift (Day-1 design, Recommended)** | Add `sameBackupPath` in `backup-rotation.ts`, fix `prepareBackupPublication:279`, and canonicalize `migrate.test.ts` with a real symlinked-`TMPDIR` acceptance test. | Add `canonicalizeVitestInvocation(args, cwd)` inside `scripts/test-related.ts` (`runVitest`) so symlinked `cwd` + absolute filters work for all callers. | Add `assertDaemonSocketPathsFit` + `StartupError("socket_path_too_long")` early in `startDaemon`, add shared `resolveShortTempRoot` used by `cli.ts`, `runner.test.ts`, and `isolated-app.test.ts`, and switch `isolated-app.ts` early-exit wait to `child.once("close")` + `daemon.log` tail fallback. | Add `BELLWOOD_CODEX_PROTOCOL_CONTRACT` (synced to `src/vendors/codex/*.ts` by a guard test) and `evaluateCodexProtocolDrift` integrated into `evaluateJsonSchemaDrift(diff, options?)`, plus bump `nightly.yml` pinned baseline to `0.171.0`. | **Recommend.** Fixes every root cause cleanly at its boundary. |

### Design red flags screening

- **Shallow module:** Avoided. Each added helper (`sameBackupPath`, `canonicalizeVitestInvocation`, `assertDaemonSocketPathsFit`, `resolveShortTempRoot`, `evaluateCodexProtocolDrift`) owns one non-trivial platform or schema invariant instead of wrapping trivial getters.
- **Information leakage:** Avoided. Raw JSON Schema `$defs` traversal stays private inside `test/mock-llm/protocol-snapshot.ts`; callers receive structured `SchemaDriftEvaluation` results.
- **Temporal decomposition:** Avoided. Socket path validation moves to daemon startup initialization alongside `paths.runDir` resolution instead of scattering partial checks across `startAgentApi` and `startAdminSocket`.
- **Pass-through method:** Avoided. `evaluateJsonSchemaDrift(diff, options?)` adds semantic policy dispatch while preserving backward compatibility for 1-arg callers.
- **Split ownership:** Avoided. `resolveShortTempRoot` becomes the single owner of short temp-root selection in `test/blind-walkthrough/`, replacing the duplicated `shortTempParent` in `cli.ts`.
- **Two ways to do one task:** Avoided. `cli.ts` deletes its private `shortTempParent` in favor of `resolveShortTempRoot`; `backup-rotation.ts` uses `sameBackupPath` consistently across `prepareBackupPublication` and callers.
- **Importable internals:** Avoided. Internal JSON Schema ref-resolution helpers stay unexported inside `protocol-snapshot.ts`.
- **Hand-synced list:** Avoided. `BELLWOOD_CODEX_PROTOCOL_CONTRACT` is verified against `src/vendors/codex/*.ts` in `test/mock-llm/codex-schema-drift.acceptance.test.ts` so adding any new Codex RPC method without registering it in the contract fails the test suite.

## 4. Performance and bounds

None of the changes introduce new persistent caches, unbounded collections, or new ledger tables. `evaluateCodexProtocolDrift` traverses finite generated JSON Schema files with a visited-`$ref` cycle guard (`Set<string>`) and bounded issue reporting, and `isolated-app.ts` already caps captured `stderr` at 16,000 chars (`isolated-app.ts:324`) and will cap any fallback `daemon.log` tail read to the same bound. No new `src/shared/limits.ts` constants are needed.

## 5. Cross-vendor and cross-platform unification

- **Cross-vendor (`src/shared/vendors.ts`):**
  - `src/vendors/codex/` requires **zero** production driver changes because Codex `0.171.0` preserves all 15 outbound RPCs, 14 notifications, and 4 server requests unchanged (proven on real `codex-cli 0.171.0`).
  - `assertDaemonSocketPathsFit` and `isolated-app.ts` are vendor-agnostic and protect all 8 registered vendors (`claude`, `codex`, `agy`, `pi`, `deepseek`, `opencode`, `kimi`, `cursor`) identically during daemon startup.
  - Only Codex currently ships `generate-json-schema`; future vendors that add machine-readable schema export implement a contract object matching `CodexProtocolContract` (or a sibling contract in `test/mock-llm/protocol-snapshot.ts`) without duplicating the schema comparator.
- **Cross-platform (`macOS`, `Windows`, `Linux`):**
  - `sameBackupPath`: uses `realpathSync.native` with fallback to `resolve`, handling macOS `/var` -> `/private/var`, Linux bind/symlinked dirs, and Windows paths safely.
  - `canonicalizeVitestInvocation`: canonicalizes `cwd` and contained absolute CLI args on all platforms without breaking Windows drive letters or relative paths.
  - `assertDaemonSocketPathsFit`: no-op for Windows named pipes (`isWindowsNamedPipe`), enforces `MAX_UNIX_SOCKET_PATH_BYTES` (103) across both `hub.sock` and `admin.sock` on macOS and Linux.
  - `resolveShortTempRoot`: falls back to `/tmp` on POSIX when the realpath of `tmpdir()` exceeds 40 bytes and `/tmp` exists; returns `tmpdir()` unchanged on Windows.

## 6. Deletions

- Delete the duplicated private `shortTempParent()` helper in `test/blind-walkthrough/cli.ts:27-30` and call `resolveShortTempRoot()` from `test/blind-walkthrough/isolated-app.ts` instead.
- Replace the raw `anchor.backupFile === replaceAnchored` check in `src/daemon/store/backup-rotation.ts:279` with `sameBackupPath(anchor.backupFile, replaceAnchored)`.
- Replace the raw 1-argument `evaluateJsonSchemaDrift(diff)` invocation and `0.169.0` pin in `.github/workflows/nightly.yml:76-86` with `0.171.0` and contract-scoped semantic evaluation.

## 7. Skeleton files

- `src/daemon/store/backup-rotation.ts`: Exports `sameBackupPath(a, b)` contract skeleton for symlink-safe backup path comparison.
- `src/daemon/store/symlink-backup-paths.acceptance.test.ts`: Runnable acceptance tests for `sameBackupPath`, `prepareBackupPublication` across symlinked vs canonical paths, and `migrate.test.ts` under a symlinked `TMPDIR`.
- `scripts/test-related.ts`: Exports `canonicalizeVitestInvocation(args, cwd)` contract skeleton for Vitest `cwd` and CLI filter canonicalization.
- `scripts/test-related-symlink.acceptance.test.ts`: Runnable acceptance tests for `canonicalizeVitestInvocation` and `runVitest` executing forks workers inside a symlinked directory with absolute test paths.
- `src/shared/paths.ts`: Exports `assertDaemonSocketPathsFit(paths, platform?)` contract skeleton checking both `hub.sock` and `admin.sock` upfront.
- `src/shared/errors.ts`: Adds `socket_path_too_long` entry to `LOCAL_ERRORS` for direct startup stderr diagnostics.
- `test/blind-walkthrough/isolated-app.ts`: Exports `resolveShortTempRoot(options?)` contract skeleton and defines `"close"`-gated early-exit diagnostics.
- `test/blind-walkthrough/socket-path-and-stderr.acceptance.test.ts`: Runnable acceptance tests for `resolveShortTempRoot`, `assertDaemonSocketPathsFit`, and `launchIsolatedBellwood` early-exit stderr completeness under an 88-byte `tempRoot`.
- `test/mock-llm/types.ts`: Adds `CodexProtocolFieldRule`, `CodexProtocolContract`, `SchemaDriftIssue`, `SchemaDriftOptions`, and extended `SchemaDriftEvaluation` fields.
- `test/mock-llm/protocol-snapshot.ts`: Exports `CODEX_PINNED_PROTOCOL_VERSION`, `BELLWOOD_CODEX_PROTOCOL_CONTRACT`, `evaluateCodexProtocolDrift` skeleton, and extended `evaluateJsonSchemaDrift(diff, options?)`.
- `test/mock-llm/codex-schema-drift.acceptance.test.ts`: Runnable acceptance tests covering `src/vendors/codex/*.ts` contract sync, `0.169.0 -> 0.171.0` non-breaking fixture evaluation, breaking negative controls, malformed schema handling, and `nightly.yml` baseline pinning.

## 8. Verification plan

### Acceptance scenarios

- **S1 (Failure 1 — Symlinked `TMPDIR` DB backup identity and recovery):**
  - *First:* Open a SQLite ledger through a symlinked directory (`linkDir -> realDir`), trigger a partial migration commit (`0002` commits, `0003` fails), and call `prepareBackupPublication(linkDb, 1, realBak1)` and `sameBackupPath(linkBak, realBak)`.
  - *Next:* Fix `0003` and rerun `migrate()`, and run `src/daemon/store/migrate.test.ts`'s rollback preservation test with `TMPDIR` pointing through a symlink.
  - *See:* `sameBackupPath` returns `true` for symlink aliases and `false` for distinct files, `prepareBackupPublication` returns the anchored backup path across symlinks, and `migrate.test.ts` passes with exit code `0` under a symlinked `TMPDIR`.
- **S2 (Failure 2 — `runVitest` under symlinked `cwd` with absolute test file filters):**
  - *First:* Create a temporary directory behind a real symlink, write a minimal Vitest `forks` config and probe test, and invoke `runVitest(["run", "--pool=forks", "--config", symlinkedConfig, symlinkedProbe], { cwd: symlinkedDir, tmpRoot: symlinkedDir })`.
  - *Next:* Wait for the forks worker to start and write `readyFile`, then let it complete (and test `SIGTERM` teardown in `related-graph-followups.test.ts` S7 & S9 under a symlinked `TMPDIR`).
  - *See:* `canonicalizeVitestInvocation` aligns `cwd` and contained absolute args to canonical paths, Vitest discovers and executes the test (`exitCode === 0`), and `related-graph-followups.test.ts` S7 & S9 pass under a symlinked `TMPDIR`.
- **S3 (Failure 3 — Long macOS `TMPDIR` upfront socket validation and complete stderr diagnostics):**
  - *First:* Pass an 88-byte `tempRoot` (where `hub.sock` is 103 bytes and `admin.sock` is 105 bytes) to `assertDaemonSocketPathsFit` and `launchIsolatedBellwood`.
  - *Next:* Also call `resolveShortTempRoot` with a 56-byte macOS `/var/folders/...` temp dir and run `runner.test.ts` (`clears a previously blocked mission...`) under a 56-byte macOS-style `TMPDIR`.
  - *See:* `assertDaemonSocketPathsFit` rejects `admin.sock` immediately before vendor probes; `launchIsolatedBellwood` waits for `"close"` and includes the actionable `socket_path_too_long` / `admin.sock` / `AGENT_HUB_HOME` cause in the thrown error (never only `没问到 claude 的模型名单`); `resolveShortTempRoot` returns `/tmp` so `runner.test.ts` passes cleanly.
- **S4 (Failure 4 — Codex `0.169.0 -> 0.171.0` contract-scoped drift evaluation and real-CLI check):**
  - *First:* Diff a schema tree containing all 9 measured `0.169.0 -> 0.171.0` additive and unused deltas (`environmentId`, `bioPolicy`, `AgentMessageDisplay`, `Project.position`, `ThreadRealtime*`, `ModelProviderDefaultSetParams`, `ThreadSearchPartialNotification`, `AccountUpdatedNotification.reason`, `ThreadListParams`) using `evaluateJsonSchemaDrift(diff, { baselineDir, currentDir, contract: BELLWOOD_CODEX_PROTOCOL_CONTRACT })`.
  - *Next:* Inject breaking regressions one by one (removed tracked client request `turn/steer`, newly `required` param on `thread/start`, removed consumed notification field `command` / `status`, removed enum `"usageLimitExceeded"`, removed server request `mcpServer/elicitation/request`, or corrupt JSON) and verify `nightly.yml` pins `0.171.0` with contract-scoped evaluation.
  - *See:* All 9 additive/unused `0.169.0 -> 0.171.0` changes return `{ breaking: false, exitCode: 0 }`; every breaking negative control returns `{ breaking: true, exitCode: 1 }` naming the broken method or field; every Codex RPC method in `src/vendors/codex/*.ts` is present in `BELLWOOD_CODEX_PROTOCOL_CONTRACT`; and real `codex-cli 0.171.0` passes `test/mock-llm/real-cli-e2e.test.ts`.
- **S5 (Two consecutive turns & restart mid-operation on real Codex `0.171.0` and blind walkthrough resume):**
  - *First:* Run two consecutive turns on real `codex-cli 0.171.0` against the loopback mock LLM server, restart the Bellwood daemon between turns, and verify `runner.test.ts` resumes a blocked checkpoint under a long macOS `TMPDIR`.
  - *Next:* Inspect recorded mock-LLM requests across turn 1, daemon restart, and turn 2.
  - *See:* Both turns succeed, prompt-cache prefix (`instructions`, `tools`, `prompt_cache_key`, `input` prefix) stays identical across turns and restart, and blocked checkpoint resume clears `blockedMissions` cleanly.

### Coverage across the nine required categories

1. **Two consecutive turns in the same conversation:** Covered by S5 (`real-cli-e2e.test.ts` 2-turn Codex `0.171.0` run and `runner.test.ts` S2 two-turn chat under short temp root).
2. **A restart in the middle of the operation:** Covered by S1 (three consecutive restarts during failed migration under symlinked `TMPDIR`), S2 (`SIGTERM` mid-run teardown under symlinked `TMPDIR`), and S5 (daemon restart between real Codex `0.171.0` turns + `resumeBlindWalkthrough`).
3. **A state or configuration change while work or a notice waits in a queue:** Covered by S4 (`nightly.yml` comparing pinned baseline against changing `@openai/codex@latest` without false breakage) and S1 (changing broken migration `0003` while anchor state waits on disk across restarts).
4. **Existing rules or boundaries from `REVIEW.md` on `origin/main`:**
   - *Ledger storage and schema / Database transactions stay synchronous (`src/daemon/store/**`):* `sameBackupPath` and `prepareBackupPublication` run outside `db.transaction`; zero async or child-process work enters transactions.
   - *Caches key on identity, have a limit, and retry failures soon (`src/shared/paths.ts`):* No cache logic in `src/shared/paths.ts` is altered; `assertDaemonSocketPathsFit` is a pure path-length check.
   - *Hub error codes change on both sides (`src/shared/errors.ts`):* Only `LOCAL_ERRORS.socket_path_too_long` (daemon startup error, not a `HubErrorCode` or `LEDGER_ERROR_HTTP_STATUS` entry) is added; `src/shared/errors.test.ts` validates all `LOCAL_ERRORS` entries.
   - *Child processes are tracked and gone before cleanup (`scripts/test-related.ts`):* `canonicalizeVitestInvocation` preserves `runVitest`'s process-group signaling, `waitForProcessGroupExit`, and `rmSync` teardown barrier unchanged.
   - *Detached child processes and temp dirs stay inside the session boundary (`scripts/**`):* `runVitest` keeps `tmpRoot` cleanup inside its own `mkdtempSync` prefix and never deletes outside its temp dir.
   - *Tests wait for events, not for time (`**/*.test.ts`, `test/**`):* `isolated-app.ts` switches from `"exit"` to `"close"` (event-driven stream drain) and all new acceptance tests use deterministic events with zero fixed sleeps.
   - *A guard detects changes to the behavior it protects (`**/*.test.ts`, `scripts/**`):* S4 includes 8 explicit negative controls proving every breaking Codex schema drift fails with `exitCode: 1`, plus a sync guard over `src/vendors/codex/*.ts`.
   - *A passing verification result identifies the check that ran (`test/blind-walkthrough/**`, `test/mock-llm/**`, `.github/workflows/**`):* `evaluateCodexProtocolDrift` reports exact breaking issues, additive changes, and untracked changes, and `nightly.yml` exits non-zero whenever `evaluation.exitCode !== 0`.
   - *Instance settings reach the process that uses them (`test/blind-walkthrough/**`):* `resolveShortTempRoot` only picks the temp parent directory; `AGENT_HUB_HOME`, `HOME`, and isolated vendor env propagation in `buildIsolatedDaemonEnv` stay intact and verified by `isolated-app.test.ts`.
   - *Planned acceptance scenarios cover every requirement and pass real tests (`**`):* Every quoted failure, settled rule, and applicable category maps to runnable acceptance tests with a recorded pre-implementation failing baseline.
5. **Reopening a closed view after cached data becomes stale:** Not applicable because no web UI component, React Query hook, or frontend cache is changed.
6. **Large data volume (one-month sizing):** Not applicable because no ledger query, message pagination, or in-memory snapshot collection is modified; `evaluateCodexProtocolDrift` processes bounded generated schema trees (~100 files) with cycle-safe `$ref` traversal.
7. **Malformed or dirty data:** Covered by S4 (corrupt JSON and missing required schema files in `evaluateCodexProtocolDrift` fail closed with `exitCode: 1`) and S1 (symlinked/missing backup paths in `sameBackupPath` and `prepareBackupPublication` fall back safely without crashing).
8. **Cross-vendor coverage across all 8 registered vendors and prompt-cache preservation:** No system prompt, tool/MCP list, or sent-message formatting is modified for any vendor (`src/daemon/prompt.ts`, `src/vendors/*/driver.ts`, and `src/vendors/*/protocol.ts` are untouched), so prompt caching is unaffected across all 8 vendors; S5 additionally verifies Codex `0.171.0` prompt-cache prefix stability (`instructions`, `tools`, `prompt_cache_key`, `input`) on real `codex-cli 0.171.0`.
9. **Cross-platform coverage (`macOS`, `Windows`, `Linux`):** Covered by S1–S4 unit tests explicitly exercising `darwin`, `linux`, and `win32` branches (`assertDaemonSocketPathsFit` skipping named pipes on `win32`, `resolveShortTempRoot` returning `tmpdir()` on `win32` and `/tmp` on long POSIX paths, `canonicalizeVitestInvocation` preserving Windows paths), plus cloud CI on Ubuntu (`check.yml`), Windows (`windows.yml`), and macOS (`macos.yml` / `nightly.yml`).
10. **Cross-entry-point and layout coverage:** Not applicable to web wide/narrow layout, Feishu cards, `hub` CLI, or multi-computer mesh because no UI layout, Feishu handler, `hub` subcommand, or mesh transport is modified; CLI entry points (`pnpm test:related`, `pnpm blind-walkthrough`, `nightly.yml`) are covered by S2, S3, and S4.

### Real-environment and real-CLI verification

- **Real Codex `0.171.0` CLI + local mock LLM (`S4`, `S5`):** Run `test/mock-llm/real-cli-e2e.test.ts` with real `@openai/codex@0.171.0` in an isolated temp `CODEX_HOME` (zero access to `~/.codex`) and run the exact `nightly.yml` schema drift command comparing real `codex 0.169.0` vs real `codex 0.171.0` generated JSON Schema trees. Capture full command output.
- **Isolated local Bellwood daemon + Playwright web flow (`S3`, `pnpm verify`):** Run `test/blind-walkthrough/runner.test.ts` (which launches a real isolated Bellwood daemon + Playwright Chromium recording step screenshots) under a 56-byte macOS-style `TMPDIR`, and run `pnpm verify` capturing start-to-finish screenshots.
- **Symlinked `TMPDIR` full macOS reproduction (`S1`, `S2`):** Run `src/daemon/store/migrate.test.ts` and `scripts/related-graph-followups.test.ts` locally on macOS with `TMPDIR` pointing through a real symlink, plus cloud `macos.yml` / `nightly.yml` verification after merge.
- **Prompt-cache preservation gate:** No session prompts, messages, tools, or MCP definitions are modified; `real-cli-e2e.test.ts` on real `codex-cli 0.171.0` confirms prefix stability across 2 turns and restart.

### Commands and visual checks

- Typecheck & lint: `pnpm typecheck && pnpm lint`
- Acceptance test files:
  - `pnpm exec vitest run src/daemon/store/symlink-backup-paths.acceptance.test.ts scripts/test-related-symlink.acceptance.test.ts test/blind-walkthrough/socket-path-and-stderr.acceptance.test.ts test/mock-llm/codex-schema-drift.acceptance.test.ts`
- Existing regression suites:
  - `pnpm exec vitest run src/daemon/store/migrate.test.ts src/daemon/store/backup-rotation.test.ts scripts/related-graph-followups.test.ts test/blind-walkthrough/runner.test.ts test/blind-walkthrough/isolated-app.test.ts test/mock-llm/protocol-snapshot.test.ts scripts/ci-workflows.test.ts src/docs-guard.test.ts src/shared/paths.test.ts src/shared/errors.test.ts`
- Full local gate (before final implementation push): `pnpm lint`, `pnpm typecheck`, `pnpm test:related`, `pnpm verify` (with Playwright screenshots / blind-walkthrough step screenshot sequence).
