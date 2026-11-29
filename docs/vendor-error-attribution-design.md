# Vendor error attribution and per-vendor health alerts

> Snapshot: 2026-11-29 (commit `63eec5e2`)

## Plan review and decisions

### Files to review

- [docs/vendor-error-attribution-design.md](vendor-error-attribution-design.md): Root-cause audit of vendor error attribution and health alerts across shared code, daemon, ledger, Feishu, Router, CLI, and Web UI, candidate comparison, and verification plan.
- [docs/README.md](README.md): Adds this design document to the Architecture and security index.
- [migrations/0062_health_vendor.sql](../migrations/0062_health_vendor.sql) and [migrations/manifest.sha256](../migrations/manifest.sha256): Rebuilds the `health` table with primary key `(module, vendor)` and drops pre-migration unattributed `driver` rows.
- [src/shared/domain.ts](../src/shared/domain.ts): Adds `vendor?: AgentVendor | null` to `HealthEntry`, adds `vendor?: AgentVendor` to `handover.failed`, `schedule.failed`, and `WorkerMessageMeta`, and declares `healthEntryKey` and `normalizeHealthVendor`.
- [src/shared/vendors.ts](../src/shared/vendors.ts): Defines `VendorFailure` with nullable `serviceName` and documents the `vendorFailureOf` contract that never defaults to `AGENT_VENDORS[0]`.
- [src/shared/errors.ts](../src/shared/errors.ts): Allows `vendor?: AgentVendor | null` in `describeFailure` and documents vendor-neutral formatting when `serviceName` is `null`.
- [src/shared/driver.ts](../src/shared/driver.ts): Adds optional `vendor?: AgentVendor` to `DriverError`.
- [src/shared/actions.ts](../src/shared/actions.ts): Adds optional `skipped?: true` to the `done` variant of `ActionResult` so skipped actions do not clear driver health.
- [src/shared/turn-reply.ts](../src/shared/turn-reply.ts): Adds optional `vendor?: AgentVendor | null` to `TurnReplyView`, `TurnReplyState`, and `turnReplyStateOf`.
- [src/shared/ledger.ts](../src/shared/ledger.ts), [src/daemon/ledger/context.ts](../src/daemon/ledger/context.ts), [src/daemon/ledger/ledger.ts](../src/daemon/ledger/ledger.ts), [src/daemon/ledger/rows.ts](../src/daemon/ledger/rows.ts), and [src/daemon/agent-api/fake-ledger.ts](../src/daemon/agent-api/fake-ledger.ts): Updates `reportHealth` and `reportHealthIn` signatures to accept `vendor?: AgentVendor | null` and updates `HealthDbRow` for the `vendor` column.
- [src/web/selectors.ts](../src/web/selectors.ts) and [src/web/components/Messages.tsx](../src/web/components/Messages.tsx): Declares `failingHealthForConversation` and `messageVendorOf` skeletons and extends `MessageActions.vendorOf` to accept `sessionId`.
- [src/shared/vendor-error-attribution.acceptance.test.ts](../src/shared/vendor-error-attribution.acceptance.test.ts): Executable acceptance tests for cross-vendor failure classification, vendor-neutral fallback, and health key normalization.
- [src/daemon/vendor-error-attribution.acceptance.test.ts](../src/daemon/vendor-error-attribution.acceptance.test.ts): Executable acceptance tests for migration `0062`, per-vendor ledger health isolation and restart recovery, `ActionExecutor` attribution, handover and schedule notices, `turnReplyOf`, Feishu, Router, and ACP startup diagnostics.
- [src/web/vendor-error-attribution.acceptance.test.tsx](../src/web/vendor-error-attribution.acceptance.test.tsx): Executable acceptance tests for `<Notices>`, conversation-scoped health filtering, vendor-switch provenance, `ForwardReply`, `ThreadCard`, `WorkerConversation`, one-month selector cache stability, and dirty data.

### Project Manager plan review

Before implementation starts, verify these three checks:

1. Every quoted user sentence in Section 1 maps to at least one runnable acceptance scenario in Section 8.
2. Every verification category in Section 8 has at least one runnable scenario or a one-sentence explanation of why it cannot apply, and every matching rule from `origin/main:REVIEW.md` is addressed item by item.
3. The three candidate designs in Section 3 are structurally distinct (single-row column patch, composite `(module, vendor)` ledger table with end-to-end provenance, and split SQLite plus in-memory driver health).

### Decisions needed

One user-visible display rule in this plan requires confirmation (either decided by the Project Manager or escalated to the user if treated as a user-visible interface change):

- **Conversation-scoped driver health banners in `<Notices>`.** When a device has failing `driver` health for vendor A (for example `claude`), should a PM or Worker conversation that uses vendor B (for example `agy`) hide vendor A's `driver` alert unless that PM owns an open Worker running vendor A, while Router and empty device views still display all failing device health?

Concrete example of what the user sees under the recommended rule:

| Active view | Device health state | Banner shown in `<Notices>` |
| --- | --- | --- |
| PM "项目经理geminni" (`agy`, no `claude` Workers) | `driver:agy` failed (`spawn_failed`) | `Antigravity 没能启动` + `Manage providers…` |
| PM "项目经理geminni" (`agy`, no `claude` Workers) | `driver:claude` failed (`spawn_failed`) | None (unrelated vendor) |
| PM "项目经理geminni" (`agy`, has open `codex` Worker) | `driver:codex` failed (`codex_not_found`) | `找不到 Codex` + `Manage providers…` |
| Router workbench (device-wide view) | `driver:agy` failed and `driver:claude` failed | Two pills: `Antigravity 没能启动` and `Claude 没能启动` |
| Any view | `driver` with unknown vendor (`vendor: null`, `start_timeout`) | `服务没能启动` + `Manage providers…` (never `Claude`) |
| Any view | `store` failed (`disk full`) | `disk full` |

Alternative: show every failing `driver:<vendor>` banner on every conversation on that device, relying solely on the accurate vendor label (`Antigravity 没能启动` vs `Claude 没能启动`). The recommended rule is cleaner because switching a PM off a broken provider immediately removes that unrelated provider's banner from the conversation while Router still shows device-wide health.

## 1. User goal

User report:

> 这个报错信息有问题，不是claude也报的claude

Observed incident: the user opened a Project Manager conversation ("项目经理geminni") running on Antigravity (`agy`), and the top alert banner showed `Claude 没能启动 Manage providers...`.

Intended outcome: every failure across all eight registered vendors in `src/shared/vendors.ts` and every entry point (Web, daemon, ledger, Feishu, Router, and `hub` CLI) attributes to the real vendor that failed, never fabricates `Claude` or any single vendor when provenance is genuinely unknown, and isolates health alerting and recovery per vendor.

## 2. Current state and history

### Design history

Bellwood's error formatting and health reporting grew in three stages, and the original single-vendor assumptions survived into the eight-vendor architecture:

1. **Single-vendor origins (`migrations/0001_init.sql`, commit `739d50fe` / PR #74).** The `health` table was created with `module TEXT PRIMARY KEY` and five fixed modules (`store`, `actions`, `driver`, `ui-server`, `agent-api`). At that time, `claude` was the only driver, so a single global `driver` row and a default fallback to `Claude` matched reality.
2. **Shared error humanization (commits `c5029e06` and `c89f2eda`).** `describeFailure` moved from `src/web/errors.ts` into `src/shared/errors.ts` so the daemon (`handover.ts`, `schedules.ts`, later `router/` and `feishu/`) and Web UI (`Notices.tsx`, `Messages.tsx`, `ForwardReply.tsx`) could share one formatter. Several callers (`Notices.tsx`, `handover.ts`, `schedules.ts`, `ForwardReply.tsx`, `router/dispatcher.ts`) did not pass a `vendor` argument.
3. **Multi-vendor expansion to eight vendors (commit `4236c651` through `e8ed3389`).** `VENDOR_LIST` in `src/vendors/registry.ts` expanded to `[claude, agy, codex, pi, deepseek, cursor, opencode, kimi]`, and `VENDOR_FAILURE_SIGNS` was generated from `VENDOR_LIST`. However, `vendorFailureOf` in `src/shared/vendors.ts` kept walking `AGENT_VENDORS` starting at index 0 (`claude`) whenever `vendor` was omitted and `inferVendorFromRaw` returned `null`. Meanwhile, `health`, `reportHealth`, `ActionExecutor`, and `Notices.tsx` never added a `vendor` dimension. The result is a stack of partial patches (`rawHint` heuristics and per-caller `vendor` arguments) over a single-vendor foundation.

### Core concepts

Four state paths and ownership boundaries define this subsystem:

1. **Failure classification (`src/shared/vendors.ts`, `src/shared/errors.ts`).** Pure functions `vendorFailureOf(raw, vendor?)` and `describeFailure(raw, options)` map raw error text and an optional `AgentVendor` into `{ kind, text, raw }`. Today `vendorFailureOf` assumes every matched failure has a non-null `serviceName`, which forces it to pick `AGENT_VENDORS[0]` (`claude`) when neither `vendor` nor `rawHint` matches.
2. **Daemon health ledger (`health` table, `src/daemon/ledger/context.ts`, `src/daemon/actions/executor.ts`, `src/daemon/ledger/messages.ts`).** The ledger owns the `health` table and emits `health.updated` changes plus `snapshot().health`. Two writers report `"driver"` health: `ActionExecutor.fail` (`executor.ts:180`) on `DriverError`, and `LedgerMessages.applyEvent` (`messages.ts:498`) on `driver.error`. One writer clears `"driver"` health: `ActionExecutor.finish` (`executor.ts:156`), which clears `"driver"` on every succeeded action of any type (`worktree.create`, `session.end`, or another vendor's `session.send`).
3. **Failure-time vendor provenance on persisted messages and replies.** Messages store `session_id` and `failure_reason`, `SystemMessageMeta` stores `rawReason` for `schedule.failed` and `handover.failed`, `WorkerMessageMeta` stores `summary` for `turn_failed`, and `TurnReplyView` returns `{ request, reply }`. None of `HealthEntry`, `TurnReplyView`, `handover.failed`, `schedule.failed`, or `WorkerMessageMeta` stores the failing `vendor`. When a PM switches vendors or a session is evicted from the snapshot, the Web UI resolves `actions.vendorOf(conversationId)` from the latest session instead of the session that failed.
4. **Missing concepts.** Three concepts are missing today: (a) a per-vendor scope `(module, vendor)` on `health` and `HealthEntry`, (b) a nullable vendor attribution (`serviceName: string | null`) in `vendorFailureOf` with vendor-neutral text in `describeFailure`, and (c) explicit vendor provenance carried from failure origin through `DriverError`, `health`, `TurnReplyView`, `SystemMessageMeta`, and `WorkerMessageMeta` to every UI and outbound entry point.

### Verified evidence

All findings below were verified directly against HEAD `63eec5e2` using `git grep` and direct file inspection:

- `[Measured]` `src/shared/vendors.ts:424-434` (`vendorFailureOf`): when `vendor` is `undefined` and `inferVendorFromRaw(raw)` returns `null`, `order` equals `AGENT_VENDORS` (`["claude", "agy", ...]`). `VENDOR_FAILURE_SIGNS.claude.signs` tests generic patterns (`/^(spawn_failed|start_timeout)\b/`, `COMMON_QUOTA_PATTERN`, `COMMON_BUSY_PATTERN`, `COMMON_AUTH_PATTERN`, `COMMON_CONTEXT_PATTERN`) and returns `{ kind, serviceName: "Claude" }` on the first iteration.
- `[Measured]` `src/vendors/_common/acp/driver.ts:71-86,394,505`: `AcpSessionDriver` (used by `agy`, `deepseek`, `cursor`, `opencode`, and `kimi`) constructs startup failures with `"ACP process exited before initialization..."` and `"timed out waiting for ACP session initialization..."`, containing no vendor name, so `inferVendorFromRaw` returns `null`.
- `[Measured]` `migrations/0001_init.sql:97-102`, `src/shared/domain.ts:763-771`, `src/daemon/ledger/context.ts:186-203`: `health` has `module TEXT PRIMARY KEY` and no `vendor` column.
- `[Measured]` `src/daemon/actions/executor.ts:154-158,180`: `fail()` calls `report(error instanceof DriverError ? "driver" : "actions", message)` without session vendor; `finish()` unconditionally calls `report("driver", null)` on every `result.kind === "done"` action, including `worktree.create`, `worktree.sync`, `review.verify`, `session.end`, skipped `session.send`, and other vendors' sessions.
- `[Measured]` `src/daemon/ledger/messages.ts:496-499`: `case "driver.error"` calls `reportHealthIn(p, "driver", event.message)` without `session.vendor`, and `case "session.started"` (`messages.ts:353-360`) does not clear `driver` health.
- `[Measured]` `src/web/components/Notices.tsx:40-57` and `src/web/state.ts:417-418`: `Notices` keys by `entry.module` and calls `describeFailure(entry.lastError ?? "", { unknown: "raw" })` without `vendor`; `state.ts` merges `health.updated` by `a.module === b.module`.
- `[Measured]` `src/daemon/ledger/handover.ts:254`: `describeFailure(detail)` omits `session?.vendor`.
- `[Measured]` `src/daemon/ledger/schedules.ts:253`: `describeFailure(reason, { unknown: "raw" })` omits the session's vendor and omits `vendor` from `SystemMessageMeta`.
- `[Measured]` `src/web/components/ForwardReply.tsx:28` and `src/shared/turn-reply.ts:3-13`: `ForwardReply` calls `describeFailure(state.reason ?? "")` with no `vendor`, and `TurnReplyView` / `TurnReplyState` do not carry `vendor`.
- `[Measured]` `src/web/components/Messages.tsx:540,649,759` and `src/web/shell-model.ts:337-340`: `actions.vendorOf(conversationId)` always reads the highest-generation session (`sessionOf`), misattributing failed messages and notices from an earlier session after a vendor switch.
- `[Measured]` `src/daemon/router/dispatcher.ts:352-359,624,702,781,864,1080,1108`: calls `failureOf(err)` with `vendor = undefined`, causing generic HTTP `5xx` or `429` errors in Track A, delivery, or slot acquisition to format as `Claude`.
- `[Measured]` `src/daemon/feishu/stream-cards.ts:28-32`: passes `vendor` when `message.sessionId` resolves in `agent_sessions`, but falls back to `vendor = undefined` (and therefore `Claude`) when `sessionId` is `null` or missing.
- `[Measured]` `src/hub/cli.ts:34-38,125-150`: uses `LOCAL_ERRORS` and server-returned `message`, with no `vendorFailureOf` call and no hardcoded `Claude` fallback.
- `[Measured]` `src/shared/describe-failure.test.ts:9,15` and `src/web/App.test.tsx:1038-1046`: existing tests explicitly asserted the buggy `Claude` fallback for unattributed `529`, `429`, and `start_timeout` errors.

## 3. Reference designs and approach comparison

### Reference designs

1. **OpenTelemetry GenAI Semantic Conventions (`gen_ai.provider.name` and error attributes)** ([opentelemetry.io/docs/specs/semconv/gen-ai](https://opentelemetry.io/docs/specs/semconv/gen-ai/)). Every telemetry record and error event carries the provider identifier explicitly at emission time (`gen_ai.provider.name`) instead of inferring a provider later from message text or a default list. Downstream viewers group and filter alerts by provider attribute without guessing.
2. **Prometheus Alertmanager and Kubernetes Status Conditions** ([prometheus.io/docs/alerting/latest/alertmanager](https://prometheus.io/docs/alerting/latest/alertmanager/) and [kubernetes.io/docs/concepts/architecture/api-conventions/#typical-status-properties](https://kubernetes.io/docs/concepts/architecture/api-conventions/#typical-status-properties)). Health alerts and status conditions are keyed by a composite identity (alert name plus component labels, or condition `type` per controller) so independent subsystems raise, count, and resolve alerts without overwriting or clearing one another.
3. **VS Code Diagnostics API (`Diagnostic.source`)** ([code.visualstudio.com/api/references/vscode-api#Diagnostic](https://code.visualstudio.com/api/references/vscode-api#Diagnostic)). Each diagnostic carries an optional `source` string identifying the producer. When `source` is absent, the UI displays the diagnostic message without a source prefix rather than substituting the first registered language server.

### Candidate designs

- **Candidate 1 (Surface patch: nullable `vendor` column on single `driver` row).** Keep `module TEXT PRIMARY KEY` in `health`, add a nullable `vendor TEXT` column to record the last failing driver's vendor, and stop `vendorFailureOf` from falling back to `AGENT_VENDORS[0]`.
- **Candidate 2 (Recommended, day-one design: composite `(module, vendor)` health table + nullable vendor attribution + end-to-end provenance + context-scoped notices).** Rebuild `health` with `PRIMARY KEY (module, vendor)` (`vendor TEXT NOT NULL DEFAULT ''`), return `{ kind, serviceName: string | null }` from `vendorFailureOf` with vendor-neutral Chinese phrases in `describeFailure`, propagate explicit `vendor` across `DriverError`, `ActionExecutor`, `LedgerMessages`, `settle-turn`, `handover`, `schedules`, `TurnReplyView`, `SystemMessageMeta`, `WorkerMessageMeta`, and `MessageActions`, and scope `<Notices>` driver alerts by conversation relevance via cached selectors.
- **Candidate 3 (Split health storage: SQLite for system modules + in-memory driver health map).** Leave SQLite `health` strictly for `store`, `actions`, `ui-server`, and `agent-api`, and synthesize per-vendor `driver` `HealthEntry` rows in memory by merging `BaseSessionDriver.#health` and `ModelCatalogs` at snapshot and event time.

### Comparison

| Criterion | Candidate 1 (Single-row patch) | Candidate 2 (Composite ledger health + full provenance) | Candidate 3 (Split SQLite + in-memory driver health) |
| --- | --- | --- | --- |
| Fixes `agy` reported as `Claude` | Partially (last writer wins) | Yes, across all 8 vendors and all entry points | Yes, for live sessions only |
| Two vendors failing simultaneously | Broken (second vendor overwrites first and corrupts `consecutiveFailures`) | Independent rows, counts, and recovery per vendor | Independent in memory |
| Vendor B success leaves Vendor A alert intact | Broken (`finish()` still shares one `driver` row) | Yes (vendor-scoped clear on real driver success only) | Yes, in memory |
| Survives daemon restart | Yes, but loses concurrent vendor failures | Yes, persisted in SQLite `health` | No (in-memory driver counts lost on restart) |
| Single write authority | Yes | Yes (ledger `reportHealthIn` only) | No (split between SQLite and driver memory) |
| Legacy and remote peer compatibility | Good | Good (`vendor` optional on wire, `0062` cleans stale `driver` rows) | Complex (two snapshot and WS producers) |
| Migration and code scope | Small (`ALTER TABLE`) | Moderate (1 migration, targeted updates at each boundary) | Large (new merge layer in daemon and UI server) |

### Red-flag screening

Screening all three candidates against `.agents/skills/architect/references/design-red-flags.md`:

- **Split ownership:** Candidate 3 fails this red flag because `health` state is owned by both SQLite and in-memory driver maps. Candidate 2 keeps one owner (`reportHealthIn` in `src/daemon/ledger/context.ts`).
- **Two ways to do one task:** Candidate 1 encourages callers to keep adding ad-hoc `rawHint` regexes instead of passing provenance. Candidate 2 establishes one classification path (`vendorFailureOf` -> `describeFailure`) and one health key helper (`healthEntryKey`).
- **Information leakage:** Candidate 2 keeps SQLite's `vendor = ''` sentinel private inside `src/daemon/ledger/context.ts` and `src/daemon/ledger/rows.ts`, exposing `vendor?: AgentVendor | null` on `HealthEntry`.
- **Hand-synced list:** Candidate 2 derives every vendor pattern, `serviceName`, and `*_not_found` code from `VENDOR_LIST` in `src/vendors/registry.ts` with zero duplicated vendor lists.
- **Shallow module and pass-through methods:** `normalizeHealthVendor`, `healthEntryKey`, `failingHealthForConversation`, and `messageVendorOf` each encapsulate real policy (non-driver vendor normalization, composite key formatting, PM-plus-Worker relevance filtering with `WeakMap` caching, and evicted-session guard).

### Recommendation

Adopt **Candidate 2**. It eliminates the single-vendor assumption at every layer where wrong attribution originates, keeps a single SQLite authority for health state across restarts, and prevents cross-vendor alert clobbering or premature clearing.

## 4. Performance and bounds

Checking all four rules in `AGENTS.md` ("Caches and state bounds"):

1. **Invalidation.** Per-vendor `driver` health rows are invalidated in SQLite on real recovery (`session.started`, `turn.ended` with `ok: true`, and non-skipped `session.start` or `session.send` completion for that same `vendor`) and broadcast immediately via `health.updated`. Front-end `failingHealth` and `failingHealthForConversation` caches key on `state.health` and (when scoped to a conversation) `state.sessions` and `state.conversations`, invalidating the moment any of those references changes.
2. **Upper bounds.** `health` remains `bounded_config` in `src/shared/resource-registry.ts`. Maximum row count is bounded by `HEALTH_MODULES.length - 1 + AGENT_VENDORS.length + 1` (`4 + 8 + 1 = 13` rows total), independent of one-month activity (300 finished Workers, 30,000 messages, 50,000 step logs). No new `src/shared/limits.ts` constants are needed because the cardinality is statically bounded by registered modules and vendors (`HEALTH_FAILURE_THRESHOLD = 3` already lives in `src/shared/limits.ts`).
3. **Stable front-end references.** `failingHealth(state)` and `failingHealthForConversation(state, conversationId)` use `WeakMap` caches keyed on `state.health` (and derived relevant-vendor keys) so repeated calls and unrelated streaming updates (`streamingText`, `currentTool`, `lastEventAt` changes on background Workers) return the exact same `HealthEntry[]` reference (`===`), preserving `memo` boundaries on `Notices`, `Conversation`, and `WorkerConversation` (`src/web/streaming.test.tsx` and `src/web/selectors-cache.test.ts`).
4. **Measured verification.** `src/web/vendor-error-attribution.acceptance.test.tsx` and `src/web/selectors-cache.test.ts` verify `===` reference stability and sub-millisecond selector latency at the one-month scale (300 finished Workers, 30,000 messages, 50,000 step logs).

## 5. Cross-vendor and cross-platform unification

- **All eight registered vendors (`src/vendors/registry.ts`).** `claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, and `kimi` share one declarative source (`VendorSpec.failure.serviceName` and optional `VendorSpec.failure.rawHint`), one classifier (`vendorFailureOf` in `src/shared/vendors.ts`), one formatter (`describeFailure` in `src/shared/errors.ts`), one SQLite schema (`health (module, vendor)`), one `BaseSessionDriver` `DriverError` provenance path, and one `AcpSessionDriver` startup formatter using `this.vendor`.
- **Single file for a future vendor.** A new vendor only implements `src/vendors/<id>/spec.ts` (specifically `id`, `label`, `failure.serviceName`, and optional `failure.rawHint`) and registers itself in `src/vendors/registry.ts`. Health scoping, `notFoundCode`, `vendorFailureOf`, `describeFailure`, `Notices`, Feishu, Router, and handover/schedule attribution all pick it up automatically.
- **All three platforms (`macOS`, `Windows`, `Linux`).** Failure classification, SQLite `health`, `DriverError`, and Web/Feishu/Router formatting contain zero platform-specific forks and share `src/daemon/platform/index.ts` indirectly through `BaseSessionDriver`. macOS nested `sandbox-exec` exit 71 detection in `describeFailure` runs before vendor classification and continues producing `MACOS_NESTED_SANDBOX_MESSAGE` on macOS without affecting Linux `bwrap` or Windows `ENOENT` / `spawn_failed` paths.

## 6. Deletions

The implementation PR deletes every superseded path in the same change so old and new behavior never coexist:

- Delete the `AGENT_VENDORS` default fallback order in `vendorFailureOf` (`src/shared/vendors.ts`).
- Delete the single-row `PRIMARY KEY (module)` `health` schema (replaced by `migrations/0062_health_vendor.sql`, which also removes legacy unattributed `driver` rows).
- Delete unconditional `report("driver", null)` in `ActionExecutor.finish` (`src/daemon/actions/executor.ts`) for non-driver actions, `session.end`, and skipped actions.
- Delete the hardcoded `"ACP"` label in `AcpSessionDriver` startup failure and timeout messages (`src/vendors/_common/acp/driver.ts`).
- Delete `vendor`-less `describeFailure` calls in `src/web/components/Notices.tsx`, `src/web/components/ForwardReply.tsx`, `src/daemon/ledger/handover.ts`, and `src/daemon/ledger/schedules.ts`.
- Delete obsolete tests that asserted bare `529`, `429`, or `start_timeout` without a vendor formatted as `Claude` in `src/shared/describe-failure.test.ts`, `src/web/App.test.tsx`, `src/web/message-flow.test.tsx`, and `src/web/system-events.test.ts`, replacing them with explicit-vendor and vendor-neutral assertions.

## 7. Skeleton files

- `migrations/0062_health_vendor.sql`: Rebuilds SQLite `health` with `PRIMARY KEY (module, vendor)` (`vendor TEXT NOT NULL DEFAULT ''`), preserves non-driver module rows, and drops pre-migration unattributed `driver` rows.
- `migrations/manifest.sha256`: Registers the SHA-256 checksum of `0062_health_vendor.sql`.
- `src/shared/domain.ts`: Adds `vendor?: AgentVendor | null` to `HealthEntry`, adds optional `vendor?: AgentVendor` to `SystemMessageMeta` (`schedule.failed`, `handover.failed`) and `WorkerMessageMeta`, and exports `healthEntryKey` and `normalizeHealthVendor` skeletons.
- `src/shared/vendors.ts`: Exports `VendorFailure` (`serviceName: string | null`) and documents the `vendorFailureOf` contract.
- `src/shared/errors.ts`: Updates `describeFailure` to accept `vendor?: AgentVendor | null` and documents vendor-neutral formatting when `serviceName` is `null`.
- `src/shared/driver.ts`: Adds optional `vendor?: AgentVendor` to `DriverError`.
- `src/shared/actions.ts`: Adds optional `skipped?: true` to `ActionResult`'s `done` variant.
- `src/shared/turn-reply.ts`: Adds optional `vendor?: AgentVendor | null` to `TurnReplyView`, `TurnReplyState`, and `turnReplyStateOf`.
- `src/shared/ledger.ts`: Extends `Ledger.reportHealth` with optional `vendor?: AgentVendor | null`.
- `src/daemon/ledger/context.ts`: Extends `LedgerContext.reportHealthIn` with optional `vendor?: AgentVendor | null` and aligns SQL `ON CONFLICT (module, vendor)` while keeping existing single-row behavior until implementation.
- `src/daemon/ledger/ledger.ts`: Forwards `vendor` in `reportHealth` and orders snapshot health rows by `(module, vendor)`.
- `src/daemon/ledger/rows.ts`: Adds `vendor: string` to `HealthDbRow`.
- `src/daemon/agent-api/fake-ledger.ts`: Updates fake `reportHealth` signature to accept optional `vendor`.
- `src/web/selectors.ts`: Exports `failingHealthForConversation` and `messageVendorOf` skeletons with public contracts.
- `src/web/components/Messages.tsx`: Extends `MessageActions.vendorOf` to accept optional `sessionId?: SessionId | null`.
- `src/shared/vendor-error-attribution.acceptance.test.ts`: Runnable acceptance tests for `vendorFailureOf`, `describeFailure`, `healthEntryKey`, and `normalizeHealthVendor`.
- `src/daemon/vendor-error-attribution.acceptance.test.ts`: Runnable acceptance tests for migration `0062`, per-vendor ledger health, restart persistence, `ActionExecutor`, handover, schedules, `turnReplyOf`, Feishu, Router, and ACP startup diagnostics.
- `src/web/vendor-error-attribution.acceptance.test.tsx`: Runnable acceptance tests for `<Notices>`, conversation scoping, vendor-switch provenance, `ForwardReply`, `ThreadCard`, `WorkerConversation`, one-month cache stability, and dirty data.

## 8. Verification plan

### Acceptance scenarios

Every quoted user requirement and settled rule maps to concrete scenarios across all required categories:

1. **User bug reproduction and two consecutive turns in one conversation.**
   - *First:* Open PM "项目经理geminni" running on `agy` and send turn 1 while `agy` fails to start (`spawn_failed: agy ACP process exited...`).
   - *Next:* Fix `agy` and send turn 2 in the same conversation, which starts cleanly (`session.started`) and completes (`turn.ended` `ok: true`).
   - *User sees:* After turn 1, the top alert banner shows `Antigravity 没能启动` + `Manage providers…` (never `Claude 没能启动`), and the failed message tooltip shows `Antigravity 没能启动`. After turn 2 succeeds, the `Antigravity 没能启动` banner disappears.
2. **Unattributable failure never blames Claude.**
   - *First:* A failure occurs with a generic raw string (`spawn_failed: EACCES`, `start_timeout: 60s`, `API Error: 529 Overloaded`, `API Error: 429 rate_limit_error`, `HTTP 401`, `context_length_exceeded`) and no `vendor` metadata or `rawHint`.
   - *Next:* Format the error through `vendorFailureOf`, `describeFailure`, `<Notices>`, `ForwardReply`, Feishu `turnFailed`, or Router `dispatcher`.
   - *User sees:* Vendor-neutral Chinese text (`服务没能启动`, `服务繁忙，稍后重试`, `额度用完了`, `未登录或鉴权失败`, `上下文超长`), never `Claude` or any single vendor name.
3. **Cross-vendor isolation and independent recovery.**
   - *First:* Both `agy` (1 failure) and `codex` (3 failures) fail in `ActionExecutor` / `Ledger`. A `claude` session send and a `worktree.create` action succeed, and a broken `agy` Worker runs `session.end` and a skipped `session.send`.
   - *Next:* An `agy` session succeeds (`session.started` / `session.send` done).
   - *User sees:* Before `agy` recovers, `agy` stays `warn` (`Antigravity 没能启动`) and `codex` stays `error` (`Codex 没能启动`), unaffected by `claude`, `worktree.create`, `session.end`, or skipped actions. After `agy` recovers, `Antigravity 没能启动` clears while `Codex 没能启动` remains active.
4. **Restart in the middle of the operation and schema upgrade (`0061` -> `0062`).**
   - *First:* Upgrade a `0061` database containing a `store` error and a legacy unattributed `driver` error to `0062`, then record `driver:agy` (2 failures) and `driver:codex` (1 failure) and restart the daemon (close and reopen SQLite).
   - *Next:* Inspect `ledger.snapshot().health` and trigger one more `agy` failure.
   - *User sees:* Legacy unattributed `driver` error is cleared on upgrade while `store` persists; after restart, `agy` resumes at failure count 3 (`error`) and `codex` stays at failure count 1 (`warn`).
5. **State or configuration change while work or a notice waits in a queue (vendor switch mid-conversation).**
   - *First:* A PM on `agy` (session 1) has a failed user message, a failed scheduled task (`schedule.failed`), and a failed handover (`handover.failed`) with generic `529 Overloaded` or `spawn_failed` raw errors. While `driver:agy` is failing, the user switches the PM to `claude` (session 2).
   - *Next:* Inspect the conversation messages, system event notices, and `<Notices>` banner.
   - *User sees:* The historical failed message, `schedule.failed` notice, and `handover.failed` notice remain attributed to `Antigravity` (never flipping to `Claude`). The `<Notices>` banner in the now-`claude` PM hides the unrelated `driver:agy` alert while Router still shows it.
6. **Reopening a closed view after cached data becomes stale.**
   - *First:* Open an `agy` PM showing `Antigravity 没能启动`, switch to another view (or unmount the conversation pane) while a background refresh is in flight and `health.updated` clears `driver:agy` and raises `driver:codex`.
   - *Next:* Reopen the `agy` PM and then open Router while holding the HTTP refresh pending.
   - *User sees:* Reopening the `agy` PM shows no stale `Antigravity 没能启动` banner; Router shows `Codex 没能启动` without flashing `Antigravity` or `Claude`.
7. **Large data volume (one month of continuous use: 300 finished Workers, 30,000 messages, 50,000 step logs).**
   - *First:* Build a `HubState` with 300 finished Workers, 30,000 messages, and 50,000 step logs, plus active `driver:agy` and `driver:codex` health rows.
   - *Next:* Push streaming `session.status` updates and unrelated Worker messages while calling `failingHealth` and `failingHealthForConversation`.
   - *User sees:* Identical `===` array references on unrelated updates, sub-10ms computation, and immediate invalidation when `health.updated` arrives.
8. **Malformed or dirty data.**
   - *First:* Feed legacy `HealthEntry` without `vendor`, corrupt `vendor: "bogus"` values, empty strings, raw JSON (`{"type":"error"}`), and mismatched `<other>_not_found` codes (`codex_not_found` on an `agy` session) into `vendorFailureOf`, `describeFailure`, `normalizeHealthVendor`, `Notices`, and `ForwardReply` (including a legacy remote daemon omitting `vendor` in `TurnReplyView`).
   - *Next:* Render and classify each input.
   - *User sees:* No crash, corrupt vendors normalize to `null`, explicit `codex_not_found` reports `找不到 Codex`, raw JSON reports `出错了`, and unattributed errors use vendor-neutral text rather than `Claude`.
9. **Cross-vendor coverage across all eight registered vendors and prompt-cache preservation.**
   - *First:* Iterate over every vendor in `AGENT_VENDORS` (`claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`), including multi-model vendors (`agy`, `cursor`, `opencode`, `pi`) whose raw error mentions `"claude-opus-5-5"` or `"anthropic"`.
   - *Next:* Trigger `missing`, `start`, `busy`, `quota`, `auth`, and `context` errors through `vendorFailureOf`, `describeFailure`, `AcpSessionDriver` (for ACP vendors), `Ledger`, and `<Notices>`.
   - *User sees:* Every vendor formats with its own `VendorSpec.failure.serviceName` and never misattributes to `Claude` or another vendor.
   - *Prompt-cache impact:* This change does not modify system prompts, tool or MCP lists, or previously sent messages mid-session, and does not prepend content before existing messages; therefore `TokenUsage.cacheRead` is unaffected across all eight vendors.
10. **Cross-platform coverage (`macOS`, `Windows`, `Linux`).**
    - *First:* Classify Windows `ENOENT` paths (`C:\Users\dev\agy.cmd`), Linux `bwrap` / `spawn_failed` errors, and macOS nested `sandbox-exec` exit 71 errors across all eight vendors.
    - *Next:* Run through `describeFailure` and `BaseSessionDriver` / `AcpSessionDriver` failure helpers.
    - *User sees:* Windows and Linux errors attribute to the failing vendor (never `Claude`); macOS nested `sandbox-exec` exit 71 continues returning `MACOS_NESTED_SANDBOX_MESSAGE` on all eight vendors.
11. **Cross-entry-point and layout coverage (wide/narrow Web, Feishu, Router, `hub` CLI, multiple computers).**
    - *First:* Trigger non-Claude (`agy`, `codex`) and unattributed errors across Web (`1440px` wide and `390px` narrow viewports), Feishu `turnFailed`, Router `dispatcher` + `ForwardReply` (local and paired remote device), `ThreadCard` + `WorkerConversation` (active and purged), and `hub` CLI.
    - *Next:* Inspect rendered output and layout geometry.
    - *User sees:* Accurate vendor attribution at every entry point, zero `Claude` misattribution, and `<Notices>` wraps cleanly on `390px` viewports without clipping or truncating the vendor name or `Manage providers…`.
12. **Existing `REVIEW.md` rules from `origin/main` matched by changed files.**
    - `Persisted fields have a reader and dual retention bounds` (`migrations/**`, `src/daemon/ledger/**`): `health.vendor` is read by `toHealth`, `reportHealthIn`, `Notices`, and `failingHealthForConversation`; `health` remains `bounded_config` (<= 13 rows). `SystemMessageMeta.vendor` and `WorkerMessageMeta.vendor` are read by `describeSystemEvent`, `ThreadCard`, and `WorkerConversation`.
    - `Hub error codes change on both sides` (`src/shared/errors.ts`, `src/shared/ledger.ts`): `API_ERRORS`, `LOCAL_ERRORS`, `LEDGER_ERROR_HTTP_STATUS`, and `HUB_ERROR_HTTP_STATUS` are unchanged; `src/shared/errors.test.ts` continues passing.
    - `Async work stops touching the ledger after shutdown starts` (`src/daemon/ledger/**`): no new background loops or async ledger writes are added; `reportHealth` remains synchronous inside `write()`.
    - `Restart recovery finishes what the last run left` (`src/daemon/ledger/ledger.ts`, `schedules.ts`, `workers/**`): per-vendor `health` rows persist in SQLite and survive restart without re-minting state.
    - `Database transactions stay synchronous` (`src/daemon/ledger/**`): `reportHealthIn`, `handover`, and `schedules` perform synchronous SQLite queries only.
    - `Growing data has a cap in limits.ts` (`src/daemon/ledger/**`): `health` is statically bounded by module and vendor count; no unbounded collection is added.
    - `Front-end selectors return stable references` (`src/web/App.tsx`, `selectors.ts`, `shell-model.ts`): `failingHealth`, `failingHealthForConversation`, and memoized `notices` props preserve `===` identity and zero re-renders on background Worker pulses (`streaming.test.tsx` and `selectors-cache.test.ts`).
    - `Stale in-flight queries never overwrite fresh mutations` (`src/web/**`, `src/daemon/actions/**`, `handlers.ts`): no new query cache writes bypass `guardedQueryFn`; `ActionExecutor` keeps existing lane serialization and superseded-row checks.
    - `Interface changes come with a real-browser render` (`src/web/components/**`): verified in isolated real Bellwood + Playwright at both wide (`1440px`) and narrow (`390px`) viewports with start-to-finish screenshot sequences.
    - `A rewrite keeps what the old code guaranteed` (`src/web/**`): `<Notices>` preserves severity thresholds, `Manage providers…` action, `OfflinePill`, `listFailed`, `reconnecting`, and unknown-vendor fallback.
    - `A result is matched to its request by an id both carry` (`src/web/**`, `src/daemon/**`): `messageVendorOf` matches `message.sessionId` to `session.sessionId`, and `health.updated` matches by `(module, vendor)` key rather than timestamps.
    - `PM-owned queues and background jobs handle archive, unarchive, and owner teardown` (`schedules.ts`, `workers/**`): archiving and teardown behavior is unchanged; only vendor lookup is added to `failedRunIn`.
    - `Ledger state invariants hold across every transition and reader path` (`src/daemon/ledger/**`): every `health` reader and writer uses `normalizeHealthVendor` and `PRIMARY KEY (module, vendor)`.
    - `Text shipped to agents holds in any project` (`src/daemon/ledger/**`): no project-specific terms are added to agent prompts or notices.
    - `Read-only Workers never reach a write-capable MCP tool` (`src/vendors/_common/acp/**`): ACP permission and sandbox gates are untouched; only startup error strings include `this.vendor`.
    - `Child processes are tracked and gone before cleanup` and `Detached child processes and temp dirs stay inside the session boundary` (`src/daemon/driver/**`, `handlers.ts`): child tracking and session boundaries are untouched.
    - `Tests wait for events, not for time` and `A guard detects changes to the behavior it protects` (`**/*.test.ts*`): all acceptance tests are deterministic and event-driven with zero fixed sleeps, and include negative controls.
    - `Paths that require a review stamp`: this PR touches `migrations/**` and `src/vendors/_common/acp/**`, so it requires independent parallel review and a `bellwood/review` stamp before merge.

### Real-environment and real-CLI verification

- **Web flows (run locally in an isolated temporary `AGENT_HUB_HOME` with Playwright, never `not verified`).** Start a real Bellwood daemon with a throwaway data directory, create an `agy` PM ("项目经理geminni") and a `claude` PM, inject or trigger a real `agy` startup failure, capture a start-to-finish Playwright screenshot sequence (or H.264 MP4 recording) at both `1440x900` and `390x844` showing: (1) `agy` PM displaying `Antigravity 没能启动 Manage providers…` (and zero `Claude` text), (2) `claude` PM hiding the unrelated `agy` alert, (3) Router showing device health accurately, and (4) `agy` recovery clearing the banner cleanly.
- **Real CLI scenarios.** During real-environment review, trigger a real startup or auth failure with an isolated temporary `HOME` against installed real vendor CLIs (at minimum `agy` and another non-Claude CLI such as `codex`) locally or on the resident testbed (`pnpm tester`), verifying that the real CLI stderr/exit output produces the real vendor's name in `<Notices>` and chat messages. If a specific vendor CLI is not installed or cannot run safely isolated locally or on the testbed, record that specific vendor CLI portion with the scenario, reason, and `not verified`.
- **Feishu and multi-computer mesh flows.** Run on the resident testbed (`pnpm tester`) when available; if the testbed is unavailable locally, record the live Feishu and two-computer mesh portions with the scenario, reason, and `not verified` while keeping all local automated and isolated-instance Web checks verified.
- **Prompt-cache preservation.** Not applicable as a session-prompt mutation because no system prompt, tool/MCP definition, or message prefix is modified.

### Commands and visual checks

- **Acceptance test commands (pre-implementation baseline and post-implementation gate):**
  - `pnpm typecheck`
  - `pnpm exec vitest run src/shared/vendor-error-attribution.acceptance.test.ts src/daemon/vendor-error-attribution.acceptance.test.ts src/web/vendor-error-attribution.acceptance.test.tsx`
- **Final implementation verification gate (after all edits are final):**
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm test:related`
  - `pnpm verify`
- **Visual checks:** Playwright start-to-finish screenshot sequences (trigger state, unrelated-vendor view, Router view, and recovered state) at `1440x900` and `390x844` in Chromium, confirming spacing, focus outlines, text wrapping, and zero clipping per `docs/ui-standard.md`.
