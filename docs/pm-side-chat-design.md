# Project Manager side chat

> Snapshot: 2026-11-30 (commit `f224e5f5`)

## Plan review and decisions

### Files to review

- [docs/pm-side-chat-design.md](pm-side-chat-design.md): Architecture design, reuse evidence, typed model boundaries, performance bounds, cross-vendor unification, and ten-category verification plan for Project Manager side chats.
- [docs/ui-standard.md](ui-standard.md): Updates Section 2.1 and Section 4 so user message bubbles (`BUBBLE` / `bg-bubble-me`) use `rounded-sm` (`8px`, `--radius-sm`) corners matching the approved 2x prototypes.
- [docs/README.md](README.md): Adds the index entry for `docs/pm-side-chat-design.md`.
- [migrations/0063_worker_side_chats.sql](../migrations/0063_worker_side_chats.sql) and [migrations/manifest.sha256](../migrations/manifest.sha256): Idempotent SQLite tables `worker_side_chats` and `worker_side_chat_returns` with checksum registration.
- [src/shared/side-chat.ts](../src/shared/side-chat.ts), [src/shared/domain.ts](../src/shared/domain.ts), [src/shared/api.ts](../src/shared/api.ts), [src/shared/hub.ts](../src/shared/hub.ts), [src/shared/limits.ts](../src/shared/limits.ts), and [src/shared/resource-registry.ts](../src/shared/resource-registry.ts): Shared `WorkerKind` discriminated domain types, API paths, read-only `hub` allowlist, limits, and resource-registry entries.
- [src/daemon/ledger/pm-context-snapshot.ts](../src/daemon/ledger/pm-context-snapshot.ts), [src/daemon/ledger/workers/side-chat.ts](../src/daemon/ledger/workers/side-chat.ts), [src/daemon/prompt.ts](../src/daemon/prompt.ts), and [src/daemon/ui-server/routes-side-chats.ts](../src/daemon/ui-server/routes-side-chats.ts): Compiling daemon skeleton for shared SQLite context snapshots, side-chat lifecycle, dedicated side-chat system prompt, and HTTP routes.
- [src/web/side-chat-selectors.ts](../src/web/side-chat-selectors.ts), [src/web/components/SideChatTriggers.tsx](../src/web/components/SideChatTriggers.tsx), and [src/web/components/ReturnToPmDialog.tsx](../src/web/components/ReturnToPmDialog.tsx): Compiling web skeleton for cached side-chat selectors, header and busy-composer triggers, and the return-to-PM confirmation dialog.
- [src/shared/side-chat.test.ts](../src/shared/side-chat.test.ts), [src/daemon/ledger/workers/side-chat.acceptance.test.ts](../src/daemon/ledger/workers/side-chat.acceptance.test.ts), and [src/web/side-chat.acceptance.test.tsx](../src/web/side-chat.acceptance.test.tsx): Runnable acceptance tests covering every quoted user sentence, settled rule, and applicable verification category.

### Project Manager plan review

1. Every quoted user sentence in Section 1 maps to at least one acceptance scenario in Section 8.
2. Section 8 covers all ten verification categories from `docs/plan-standard.md`, including an item-by-item check against every matching rule in `origin/main:REVIEW.md`.
3. Section 3 compares four structurally distinct candidates, cites source files and broken invariants when rejecting parallel tables or vendor-native forks, and enforces `WorkerKind = "task" | "side_chat"` at the type boundary.
4. No legacy oversized file or function in `src/code-hygiene.baseline.json` grows.

### Decisions needed

Decision Card #595 already settled the core architecture: extend `WorkerKind` to reuse the `Worker` pipeline and produce prototypes before implementation. Confirm the following user-visible interface and boundary details with the rendered `2x` prototypes in `/tmp/pm-side-chat-context/prototypes/` before implementation starts:

1. **Entry points and busy draft handoff.**
   - **Option A (Recommended):** Keep a permanent `32px` ghost icon button (`New side chat`) beside the work panel toggle in the main conversation header, plus a contextual icon button inside the main composer action row that appears only when the main PM is busy and the user has typed text or staged files, moving the draft and attachments into a new side chat in one click. See `01-idle-header.png`, `02-idle-header-hover.png`, `03-busy-composer.png`, and `04-busy-composer-hover.png`.
   - **Option B:** Keep only the header icon button and require manual copy-paste when the user discovers the PM is busy mid-sentence.
2. **Return-to-PM confirmation and main-stream card.**
   - **Option A (Recommended):** Keep the main conversation stream free of side-chat turns. Show a `Send to PM` text action in the side-chat detail header that opens a `max-w-110` Info-style dialog with a prefilled editable summary and an `End side chat` switch (default on). Submitting queues one `side_chat_returned` turn to the main PM (never interrupting an active turn) and renders a single-line `ThreadCard` with the PM slime avatar in the main stream. See `05-desktop-side-by-side.png`, `07-return-dialog.png`, and `08-returned-thread-card.png`.
   - **Option B:** Automatically summarize and post back to the main PM whenever the user closes a side chat.
3. **Project requirement in v1 (`workers.project_id NOT NULL`).**
   - **Option A (Recommended):** Keep `workers.project_id NOT NULL` unchanged so `migrations/0063_worker_side_chats.sql` stays purely additive and avoids rebuilding the `workers` table. Hide side-chat triggers on PMs without a project (those PMs cannot run Workers or Task Graphs) and return HTTP 400 if requested directly.
   - **Option B:** Rebuild `workers` in migration `0063` to make `project_id` nullable and allow side chats on project-less PMs.

---

## For Workers and reviewers

### 1. User goal

Original user quotes:

> "我需要一个新功能 原因是我每次想和你聊天，结果你都会被各种任务卡住，我想和你讨论方案都会很不舒服，大致思路就是从当前的你fork一个和我聊天，然后聊天的信息又返回给主pm，那个fork的你需要在不同的环境吗？"

> "大概的提示就是在这里和项目经理聊天又不打断他的工作，你想如果我想就在一个对话里面做到，那样当然是最好的，比如我给你发消息，你还在工作马上就fork一个，但是这样不好消息太乱了很奇怪"

> "那界面怎么设计呢，要不要把它做到worker的逻辑里面只不过不是派的而是分身，这样有很多东西可以复用"

Decision Card #595:

> "按 D 组扩展 WorkerKind 复用 Worker 全链路，先出原型截图与方案"

Prototype checkpoint feedback:

> "可以，顺手也把聊天框改成你这个图里面那种圆角"

Intended outcome: allow a user to open an instant, read-only side chat forked from a Project Manager at any time (including while the main PM is mid-turn on background work), discuss plans side by side in the right work panel without cluttering the main conversation stream, explicitly send a confirmed summary back to the main PM queue as a single compact card, and unify user message bubbles (`BUBBLE` in `src/web/components/Messages.tsx`, shared by PM, Worker, side chat, and Router streams) on `rounded-sm` (`8px`, `--radius-sm`) corners matching the approved 2x prototypes (`.composer-frame` already uses `var(--radius-sm)` `8px` and `.shell-sheet` already uses `var(--radius-panel)` `12px`).

### 2. Current state and history

#### Design history

- **Single conversation per PM (`migrations/0001_init.sql`, `migrations/0003_pm_conversation.sql`).** The initial schema bound each Project Manager to one `conversations.kind = 'pm'` row (`conversations_pm_private` unique index) and one serial `agent_sessions` lane (`laneKey = session:<id>`). Later additions of Task Graphs, Worker reports, scheduled runs, and watches routed all background orchestration wakes through that same lane.
- **Busy-turn symptom patch (`src/daemon/ledger/messages.ts`, `src/daemon/ledger/pm-delivery.ts`).** When users messaged a busy PM, the ledger tagged `sentWhileBusy: true` and appended `PM_AGENDA_BUSY_LINE`. That patch still queues behind the active turn and mixes ad-hoc plan discussions into the orchestration stream.
- **Worker sub-conversations and direct chat (`migrations/0004_workers.sql`, `migrations/0050_worker_direct_chat.sql`, `migrations/0051_completed_feed.sql`).** Workers already own independent `conversations(kind = 'worker')` streams, independent `agent_sessions(role = 'worker')` processes, direct user chat (`worker_direct_chat_receipts`), OS read-only sandboxes, `WorkPanel` side-by-side layout with bottom-aligned composers, `ThreadCard` single-line main-stream entries, `worker_endings`, and `worker-retention.ts` cleanup.
- **Two handover paths (`migrations/0013_handovers.sql`, `migrations/0027_vendor_switch.sql`).** Early session handover relied on vendor-specific `SessionForker` implementations that require an idle source session. Later instant vendor switching (`method = 'vendor_switch'`) introduced a vendor-neutral SQLite context assembler in `src/daemon/ledger/handover-preamble.ts`, but its collectors remained private to handover.

#### Core concepts

| State or fact | Storage and owner | Write authority | Duplicated facts or missing concept |
| --- | --- | --- | --- |
| Main PM conversation and live session | `conversations(kind = 'pm')`, `agent_sessions(role = 'pm')` | `persona.ts`, `handover.ts`, `sessions.ts` | Single serial execution lane blocks user discussions during background work. |
| Sub-conversation lifecycle | `conversations(kind = 'worker')`, `workers`, `agent_sessions(role = 'worker')`, `worker_endings`, `conversation_purges` | `workers/create.ts`, `workers/lifecycle.ts`, `completed-work.ts`, `worker-retention.ts` | Missing an explicit `WorkerKind = "task" | "side_chat"` discriminator so task Workers and read-only PM side chats never rely on implicit flags. |
| Budgeted PM context snapshot | `handovers`, `messages`, `task_graphs`, `workers`, `pending_asks`, `turns` | `handover.ts`, `messages.ts`, `task-graphs.ts`, `workers.ts`, `turns.ts` | Snapshot collectors live privately inside `handover-preamble.ts` instead of a shared module reusable by both `vendor_switch` and `side_chat`. |
| Session sandbox and `hub` permissions | `HUB_COMMAND_ROLES`, `workerWriteScope`, `buildReadonlyPolicy` | `src/shared/hub.ts`, `src/daemon/launch.ts`, `src/daemon/ledger/hub-commands.ts` | `hubCommandAllowed` checks only `AgentRole` without `WorkerKind`, so a read-only side chat cannot inspect Task Graphs or Workers while staying blocked from write commands. |
| Side-panel routing and views | `route.ts`, `side-panel.ts`, `WorkPanelShell.tsx`, `WorkerConversation.tsx` | `shell-model.ts`, `WorkPanel.tsx` | Shares `#/w/<conversationId>` and `WorkPanel`; needs typed `workerKind` rendering for PM avatar, `Side chats` section, `Send to PM` header action, and `side_chat_returned` cards. |

Existing concepts and containers with the same lifecycle as side chat:

- **`conversations(kind = 'worker')` and `agent_sessions(role = 'worker')`**: Own creation, streaming deltas, turn ledger rows, stop settlement (`stop-settlement.ts`), rewind, attachment uploads, restart recovery, mesh proxying, and PM archive teardown (`endOpenWorkersIn`).
- **`workers` plus 1:1 extension tables (`worker_endings`, `worker_direct_chat_receipts`, `worker_capabilities`)**: Own open-to-ended transitions, `Completed` feed paging, and retention purging (`worker-retention.ts`).
- **`WorkPanel`, `WorkerConversation`, `MessageList`, `DraftComposer`, and `ThreadCard`**: Own wide side-by-side display with bottom-aligned composers (`machine:composer-row`), narrow `stack` overlay with `<Activity mode="hidden">`, mobile full-page navigation, and compact main-stream reference rows.

#### Verified evidence

1. `[Measured]` Only 4 of 8 registered vendors define `forkers` (`agy`, `claude`, `codex`, `pi`), while `deepseek`, `cursor`, `opencode`, and `kimi` define none (`src/vendors/agy/daemon.ts:16`, `src/vendors/claude/daemon.ts:17`, `src/vendors/codex/daemon.ts:16`, `src/vendors/pi/daemon.ts:15`). Verified with `grep -n "forkers" src/vendors/*/daemon.ts`.
2. `[Measured]` `claimHandover` requires `isQuiescent` on the source session (`src/daemon/ledger/handover.ts:363`). Forking an active vendor CLI mid-turn risks reading half-written tool-use records. Verified by direct source read.
3. `[Measured]` `buildBudgetedSessionPreamble` already builds a vendor-budgeted, read-only SQLite context snapshot across all 8 vendors for `vendor_switch` (`src/daemon/ledger/handover-preamble.ts:238-267`). Verified by direct source read.
4. `[Measured]` `workers.project_id` is `NOT NULL REFERENCES projects (id)` (`migrations/0004_workers.sql:45`), and `0051_completed_feed.sql` establishes the idempotent 1:1 extension-table pattern (`CREATE TABLE IF NOT EXISTS ... PRIMARY KEY REFERENCES workers (id)`). Verified by direct source read.
5. `[Measured]` `launch.ts` computes `readonly = role === "worker" && ctx.worker !== null && ctx.worker.readonly` (`src/daemon/launch.ts:206`), and `workerWriteScope` applies to `role === "worker"` (`src/shared/write-scope.ts:64`), so `side_chat` automatically enters the outer OS read-only sandbox when `role === "worker"` and `readonly === true`. Verified by direct source read.
6. `[Measured]` `hubCommandAllowed` currently takes `(role, command)` and allows only `status` and `checklist` for `worker` (`src/shared/hub.ts:90-154`, `src/daemon/ledger/hub-commands.ts:440-454`). Verified by direct source read.
7. `[Measured]` `driver-events.ts` starts `maxTime` timers and auto-calls `insertReport` on task Worker turn completion (`src/daemon/ledger/workers/driver-events.ts:31-34,118-124`), `pmAgendaOf` scans open Workers for pending reports (`src/daemon/ledger/pm-agenda.ts:137-160`), `runningWorkerCount` counts all active `kind === "worker"` conversations (`src/shared/reminders.ts:85-89`), `completed-work.ts` marks Workers without a `report` event as `cancelled` (`src/daemon/ledger/completed-work.ts:154-164`), and `workerPhaseOf` marks queued PM-brief Workers as `preparing` (`src/web/selectors.ts:501-512`). Verified by direct source read.
8. `[Measured]` `src/code-hygiene.baseline.json` caps `src/web/selectors.ts` (1237 lines), `src/web/shell-model.ts#useShellModel` (474 lines), `src/web/components/Composer.tsx#Composer` (315 lines), `src/daemon/daemon.ts` (1049 lines), and `src/daemon/ledger/handover.ts` (1105 lines) from growing by even one line. Verified by reading `src/code-hygiene.baseline.json` and `src/code-hygiene.test.ts`.
9. `[Measured]` No active remote branch claims migration `0063`; `migrations/manifest.sha256` ends at `0062_health_vendor.sql`. Verified with `git ls-remote` and `git ls-tree`.

### 3. Reference designs and approach comparison

#### Reference designs

1. **Slack Threads with "Also send to channel"** (<https://slack.com/help/articles/115000769927-Use-threads-to-organize-discussions>): Keeps the main channel focused on high-signal milestones, opens deep discussions in a right-hand pane beside the channel, and posts back to the main channel only when the user explicitly opts in, linking to the thread with one compact entry.
2. **Claude Code `/btw` and conversation branching** (<https://docs.anthropic.com/en/docs/claude-code/interactive-mode>): Forks a read-only side question from the current point in a conversation without mutating or polluting the main thread's prompt cache or interrupting ongoing work.
3. **Linear and GitHub Pull Request review threads with summary settlement** (<https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/about-pull-request-reviews>): Separates exploratory discussion from authoritative state transitions so a single writer applies confirmed decisions.

#### Candidate comparison

| Dimension | Candidate A (Recommended): Extend `Worker` with `WorkerKind = "task" \| "side_chat"` and `worker_side_chats` | Candidate B: Parallel `PmDiscussion` entity (`kind = 'pm_discussion'`, new role, new panel) | Candidate C: Vendor-native `SessionForker` clone | Candidate D (Day-1 rebuild): Multi-thread `pm_threads` DAG replacing single-conversation PMs |
| --- | --- | --- | --- | --- |
| Core structure | Reuse `conversations(worker)`, `workers`, `agent_sessions(worker)`, `#/w/<id>`, `WorkPanel`, `WorkerConversation`, `ThreadCard`, `worker_endings`, and `worker-retention`; add `WorkerKind` and 1:1 tables `worker_side_chats` and `worker_side_chat_returns` | Rebuild `conversations` and `agent_sessions` constraints for a 5th kind/role; add parallel tables, snapshot loaders, retention loops, routes (`#/s/<id>`), and panel surface | Clone live PM CLI process via `SessionForker`, fallback to ledger text on unsupported vendors | Drop `conversations_pm_private` unique index; model PM, side chats, Workers, and Feishu topics as one `pm_threads` tree |
| Works while main PM is busy | Yes, zero blocking via read-only SQLite snapshot | Yes, zero blocking | No (`claimHandover` requires `isQuiescent`; mid-turn `tool_use` files are unpaired) | Yes |
| Coverage across all 8 vendors | 8/8 identical via shared `pm-context-snapshot.ts` | 8/8 identical | 4/8 (`deepseek`, `cursor`, `opencode`, `kimi` lack `forkers`) | 8/8 |
| Single-writer safety | Outer OS read-only sandbox + read-only `hub` allowlist | Requires widening `write-scope.ts` and `launch.ts` for new role | Unsafe: native fork inherits PM write authority and breaks prompt cache if system prompt changes | Safe, but requires rewriting all PM write locks |
| Reuse and maintenance | High (~85% lifecycle and UI reused); single code path per operation | Low: duplicates sub-conversation routing, snapshot slimming, retention, and composer dock | Splits into two fork mechanisms | Rewrites shell, Feishu, Router, and ledger (8,000+ lines) |

#### Extend existing concepts

Before considering a parallel `PmDiscussion` table, role, or panel (Candidate B), we audited every lifecycle invariant of `Worker`. A `side_chat` shares the exact same container and runtime lifecycle as a `Worker`: one conversation under a PM, one `agent_sessions` process, streaming, stop settlement, rewind, uploads, `WorkPanel` side-by-side layout with bottom-aligned composers, `Completed` archival, PM archive teardown, and 14-day / 300-row retention.

We reject Candidate B because no source invariant in `workers` or `WorkPanel` breaks when `Worker` carries a typed `WorkerKind`: `conversations.kind = 'worker'` already permits multiple sub-conversations per PM (`migrations/0004_workers.sql:27-30`), `launch.ts:206` and `write-scope.ts:64` already enforce fail-closed read-only OS sandboxes for `role = 'worker'`, and `docs/work-panel-design.md` establishes a single right-hand `WorkPanel`. We reject Candidate C because `src/vendors/{deepseek,cursor,opencode,kimi}/daemon.ts` lack `forkers` and `src/daemon/ledger/handover.ts:363` requires an idle source session. We reject Candidate D because replacing `conversations_pm_private` (`migrations/0001_init.sql:27`) and `projects_active_pm` (`migrations/0003_pm_conversation.sql:19`) would multiply scope fourfold across Feishu, Router, and the web shell without solving any problem Candidate A leaves open.

#### Model boundaries

Candidate A names both variants explicitly in the data model (`WorkerKind = "task" | "side_chat"`) and enforces every semantic difference at typed module boundaries instead of prompt overrides or scattered conditionals:

| Boundary | `task` Worker | `side_chat` Worker | Enforcing module |
| --- | --- | --- | --- |
| Initiation and workspace | PM dispatches via `hub worker start`; `worktree` or `main`, optional `readonly`, runs setup script | User starts via `POST /api/pms/:pmId/side-chats` with `clientId`; fixed `workspace = 'main'`, `readonly = true`, no worktree, no setup, fail-closed OS readonly check | `src/daemon/ledger/workers/side-chat.ts` |
| System prompt and context | `buildWorkerSystemPrompt` (9-field report protocol, no PM persona) | `buildSideChatSystemPrompt` (PM persona + memory, natural dialogue, zero report protocol) + one-shot `buildSideChatPreamble` via shared `pm-context-snapshot.ts` | `src/daemon/prompt.ts`, `src/daemon/ledger/pm-context-snapshot.ts` |
| `hub` CLI permissions | `status`, `checklist` | Read-only inspection allowlist (`SIDE_CHAT_HUB_COMMANDS`); all write commands rejected with `forbidden` | `src/shared/hub.ts`, `src/daemon/ledger/hub-commands.ts` |
| Turn settlement and timers | Starts `maxTime`; auto-calls `insertReport` to wake PM; resumes after shutdown | No `maxTime`; never auto-wakes PM; `resumesAfterShutdown` returns `false`; `turnsLostOnShutdown` waits during self-reload | `src/daemon/ledger/workers/driver-events.ts`, `src/daemon/ledger/messages.ts` |
| Counts, agenda, and completion | Included in `pmAgendaOf`, `runningWorkerCount`; needs `report` event for `done` | Excluded from `pmAgendaOf` and `runningWorkerCount`; normal end records `done` in `completed-work.ts`; PM archive closes open side chats | `src/daemon/ledger/pm-agenda.ts`, `src/shared/reminders.ts`, `src/daemon/ledger/completed-work.ts` |
| Return to PM and UI | `report` `ThreadCard` with note sprite (`neutral: true`) | Explicit `POST /api/conversations/:id/return-to-pm` (`clientId` idempotent) inserts `event = 'side_chat_returned'` `ThreadCard` with PM avatar (`neutral: false`) | `src/daemon/ledger/workers/side-chat.ts`, `src/web/components/ThreadCard.tsx`, `src/web/components/ReturnToPmDialog.tsx` |

#### Design red flags

Screening against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module.** Avoided by concentrating all side-chat creation, auto-titling, summary drafting, return-to-PM transactions, and hub status formatting in `src/daemon/ledger/workers/side-chat.ts`, and context assembly in `src/daemon/ledger/pm-context-snapshot.ts`.
- **Information leakage.** Avoided by exposing `WorkerKind`, `StartSideChatRequest/Response`, and `ReturnSideChatRequest/Response` in `src/shared/side-chat.ts`, keeping SQL join details and handover row shapes private to the daemon.
- **Temporal decomposition.** Avoided by grouping lifecycle invariants by domain ownership (`side-chat.ts` owns all side-chat transitions; `pm-context-snapshot.ts` owns PM context projection).
- **Pass-through method.** Avoided by reusing existing `/api/conversations/:id/messages`, `/stop`, `/end`, `/rewind`, and `/uploads` endpoints directly without wrapper routes.
- **Split ownership.** Avoided because the main PM remains the sole writer for files, Task Graphs, Workers, and memory, while `side_chat` is kernel-readonly and `hub`-readonly.
- **Two ways to do one task.** Avoided because "two ways to do one task" applies to competing paths for the same operation (such as native CLI fork vs SQLite snapshot in Candidate C). Extracting `pm-context-snapshot.ts` gives both `vendor_switch` and `side_chat` one context-assembly path. Distinct typed variants (`task` vs `side_chat`) sharing one `Worker` lifecycle keep a single implementation for each shared operation.
- **Importable internals.** Avoided by keeping `worker_side_chats` and `worker_side_chat_returns` SQL access encapsulated in `src/daemon/ledger/workers/side-chat.ts` and `src/daemon/ledger/snapshot.ts`.
- **Hand-synced list.** Avoided by deriving `SIDE_CHAT_HUB_COMMANDS` in `src/shared/side-chat.ts`, validating `RESOURCE_REGISTRY` against migrated tables in `registry.test.ts`, and keeping `WORKER_KINDS` in one canonical constant.

#### Patch rationale

Candidate A is not a patch on top of `sentWhileBusy`. It introduces the missing typed variant (`WorkerKind = "side_chat"`), deletes duplicated handover context collectors by extracting `pm-context-snapshot.ts`, and fixes the root cause (blocking on a single serial PM lane) without rebuilding unrelated Feishu, Router, and shell foundations (Candidate D, estimated at 8,000 to 12,000 lines).

#### Synthesis record

This plan synthesizes the earlier read-only research reports from `/tmp/pm-side-chat-blind-test/`:

- **Base design:** `arm-d-report-2006.md` (extend `Worker` with `WorkerKind = "task" | "side_chat"` and 1:1 extension table `worker_side_chats` to reuse the full `Worker` and `WorkPanel` pipeline, ratified by Decision Card #595).
- **Grafted from `arm-b-report-2004.md`:** Shared `pm-context-snapshot.ts` extraction (serving both `vendor_switch` and `side_chat` with running-turn summary when the main PM is busy), explicit `clientId` idempotency table for returns (`worker_side_chat_returns`), and fail-closed `checkReadonlyWorkerSandbox` enforcement before creating a side chat.
- **Grafted from `arm-c-report-2005.md`:** Busy-composer draft handoff carrying unsent text and staged attachments directly into a new side chat, multi-turn staged returns when `endAfterSend` is toggled off, and explicit protection of the main PM prompt cache by keeping the main PM system prompt unchanged (`0` bytes diff) and relying on existing read-only `hub worker show` / `hub worker log` commands for optional transcript lookup.

### 4. Performance and bounds

Every cache, snapshot, and growing table follows the four rules in `AGENTS.md`:

1. **Invalidation.** Creating, renaming, returning, or ending a side chat emits standard `conversation.created`, `session.created`, `message.created`, and `session.status` changes; React Query `Completed` pages invalidate on worker ending via existing listeners. `side_chat` creation and return requests carry `clientId` so retries never duplicate rows.
2. **Upper bounds (`src/shared/limits.ts`).** Sized for one month of continuous use (300 finished Workers, 30,000 messages, 50,000 step logs):

| Constant | Value | One-month sizing rationale |
| --- | --- | --- |
| `MAX_OPEN_SIDE_CHATS_PER_PM` | `5` | Caps concurrent read-only side-chat CLI processes per PM so accidental clicks cannot exhaust memory. |
| `SIDE_CHAT_RETURN_MAX_CHARS` | `8_000` | Bounds a single returned conclusion summary so one return cannot bloat the main PM context window. |
| `SIDE_CHAT_RETURN_MAX_BYTES` | `32_768` | UTF-8 byte ceiling (`4 * 8_000`) enforced on HTTP request parsing. |
| `SIDE_CHAT_MAX_RETURNS_PER_SESSION` | `50` | Bounds `worker_side_chat_returns` rows per side chat when users send staged summaries repeatedly. |
| `SIDE_CHAT_PREAMBLE_MAX_BYTES` | `131_072` (`VENDOR_SWITCH_CONTEXT_MAX_BYTES`) | Shares the proven cross-vendor preamble budget, further clamped per vendor by `computePreambleByteBudget`. |
| `SIDE_CHAT_RUNNING_TURN_PREVIEW_CHARS` | `400` | Caps the main PM's in-flight turn excerpt injected into the side-chat preamble. |

Retention: `worker_side_chats` is 1:1 metadata (`retained_metadata`) deleted on PM purge; `worker_side_chat_returns` is registered as `growing` in `RESOURCE_REGISTRY` and purged alongside ended Workers by `worker-retention.ts` (`WORKER_RETENTION_DAYS = 14`, `WORKER_RETENTION_MAX_ENDED = 300`). Side-chat conversations obey `SNAPSHOT_ENDED_WORKERS_PER_PM = 20` and existing `conversation_purges`.

3. **Stable front-end references.** New selectors in `src/web/side-chat-selectors.ts` (`partitionActiveWorkers`, `openSideChatsOfPm`) cache results in `WeakMap`s keyed on input arrays/maps so unchanged renders preserve `===` references and pass `src/web/selectors-cache.test.ts` and `src/web/streaming.test.tsx`.
4. **Measured verification.** Implementation will run `src/web/selectors-cache.test.ts` at one-month scale (300 Workers, 30,000 messages) and verify median selector recalculation remains under 10 ms and background streaming triggers 0 rerenders in the opposite pane.

### 5. Cross-vendor and cross-platform unification

- **All eight registered vendors (`src/shared/vendors.ts`).** `claude`, `codex`, `agy`, `pi`, `deepseek`, `cursor`, `opencode`, and `kimi` all receive the exact same side-chat lifecycle: `buildSideChatSystemPrompt` through each vendor's existing system-prompt channel, `buildSideChatPreamble` through `BaseSessionDriver`'s existing `sessionPreamble` hook (budgeted by each vendor's `handoverMaxSingleMessageBytes` and ACP system-prompt reserve), and `ReadonlyPolicy` through each vendor's existing read-only launch and MCP `connectorToolAllowed` filter.
- **Prompt-cache preservation.** Main PM system prompts change by `0` bytes. Side-chat sessions keep a static system prompt prefix (PM persona and memory are fixed at session launch) and inject the fork snapshot once on turn 1 via `session_preamble_seen`; turns 2+ append only new user messages, preserving `TokenUsage.cacheRead` on both the main PM and the side chat.
- **All three platforms (`src/daemon/platform/index.ts`).** macOS (`sandbox-exec` or Claude native read-only settings), Linux (`bubblewrap` read-only mounts with `dataDirDenyList`), and Windows (NTFS ACLs plus Win11 24H2+ MXC read-only containers via `fusa-win-helper`) enforce fail-closed read-only isolation through the existing `checkReadonlyWorkerSandbox` and `prepareOsSandboxForLaunch` path. When outer read-only isolation is unavailable, side-chat creation fails closed with a clear actionable error.
- **Future vendor contract.** A future vendor implements only its standard `src/vendors/<vendor>/spec.ts`, `daemon.ts`, and `driver.ts` (registered in `src/vendors/registry.ts` and `src/vendors/daemon-registry.ts`). Zero side-chat-specific vendor code is required.

### 6. Deletions

In the implementation PR, delete the private duplicate context-collection helpers (`generationAnchorOfDb`, `generationMessagesNewestFirstOf`, `priorGenerationSessionsOfDb`) from `src/daemon/ledger/handover-preamble.ts` once extracted into `src/daemon/ledger/pm-context-snapshot.ts`, so `vendor_switch` and `side_chat` execute one shared snapshot collector with zero coexistence. Also remove the obsolete square-corner user-bubble expectation in `src/web/messages-layout.test.tsx` when adding `rounded-sm` to `BUBBLE` in `src/web/components/Messages.tsx`.

### 7. Skeleton files

- `docs/pm-side-chat-design.md`: Full architecture design document and verification plan.
- `docs/README.md`: Indexes `pm-side-chat-design.md`.
- `migrations/0063_worker_side_chats.sql`: Creates idempotent `worker_side_chats` and `worker_side_chat_returns` tables and indexes.
- `migrations/manifest.sha256`: Registers the SHA-256 checksum for `0063_worker_side_chats.sql`.
- `src/shared/limits.ts`: Adds the six side-chat numeric limits.
- `src/shared/side-chat.ts`: Declares `WORKER_KINDS`, `WorkerKind`, `SIDE_CHAT_HUB_COMMANDS`, side-chat API request/response types, and pure helper skeletons.
- `src/shared/domain.ts`: Re-exports `WorkerKind`, adds `"side_chat_returned"` to `WORKER_EVENTS`, and adds optional `kind` / `workerKind` fields to `WorkerRecord` and `WorkerMessageMeta`.
- `src/shared/api.ts`: Adds side-chat `API_PATHS` builders and optional `workerKind` on `ConversationSnapshot` and `CompletedWorkItem`.
- `src/shared/hub.ts`: Extends `hubCommandAllowed` signature with optional `workerKind?: WorkerKind` while preserving existing behavior pre-implementation.
- `src/shared/worker.ts`: Adds `side_chat_returned` label to `EVENT_LABELS` for type exhaustiveness.
- `src/shared/resource-registry.ts`: Registers `worker_side_chats` and `worker_side_chat_returns` in `RESOURCE_REGISTRY`.
- `src/shared/index.ts`: Re-exports `src/shared/side-chat.ts`.
- `src/web/format.ts`: Adds `side_chat_returned` label to `WORKER_EVENT_LABELS` for type exhaustiveness.
- `src/daemon/prompt.ts`: Exports `buildSideChatSystemPrompt` skeleton.
- `src/daemon/ledger/pm-context-snapshot.ts`: Exports shared SQLite PM context snapshot and `buildSideChatPreamble` skeletons.
- `src/daemon/ledger/workers/side-chat.ts`: Exports side-chat creation, summary drafting, return-to-PM, rename, auto-title, and status skeletons.
- `src/daemon/ui-server/routes-side-chats.ts`: Exports `registerSideChatRoutes` Fastify route skeleton.
- `src/web/side-chat-selectors.ts`: Exports WeakMap-cached side-chat selector skeletons.
- `src/web/components/SideChatTriggers.tsx`: Exports header and busy-composer side-chat trigger component skeletons.
- `src/web/components/ReturnToPmDialog.tsx`: Exports the `Send to PM` confirmation dialog skeleton.
- `src/shared/side-chat.test.ts`: Runnable acceptance tests for `WorkerKind` boundaries, `hubCommandAllowed`, summary validation, title derivation, return text formatting, and unchanged task-Worker regression rules.
- `src/daemon/ledger/workers/side-chat.acceptance.test.ts`: Runnable acceptance tests for idempotent creation, busy-PM zero-blocking fork, running-turn context snapshot, read-only sandbox fail-closed check, return-to-PM queueing, restart recovery, PM archive teardown, large-volume retention, and dirty-data resilience.
- `src/web/side-chat.acceptance.test.tsx`: Runnable acceptance tests for header and busy-composer triggers, `Side chats` grouping, `ReturnToPmDialog`, `ThreadCard` rendering, stale-cache reopening, selector stability, and `390x844` mobile layout behavior.

### 8. Verification plan

#### Acceptance scenarios

Every scenario below states what happens first, what happens next, and what the user sees.

##### Mapping user quotes and settled rules

- **S1. Fork while main PM is busy without interrupting work (User quote 1, 2, 3; Card #595).**
  - First: The main PM has an active project and is mid-turn running a long tool call or background Task Graph step.
  - Next: The user clicks **New side chat** in the conversation header (or types a draft with an attachment in the main composer and clicks the busy-composer **Move to side chat** button).
  - User sees: A new side chat opens immediately in the right `WorkPanel` (`#/w/<id>`) without waiting for or interrupting the main PM. The draft and staged files move into the side chat and send on turn 1 while the main PM continues its active turn undisturbed.
- **S2. Two consecutive turns in the same side chat with stable context and cache (Category 1: Two consecutive turns).**
  - First: The user sends a first question in a new side chat. Turn 1 injects the budgeted SQLite snapshot preamble (generation anchor, pre-cut messages, live `pmAgendaOf`, `pendingAsksOfPm`, and main PM running-turn preview) and records `session_preamble_seen`.
  - Next: After turn 1 replies, the user sends a second follow-up message in the same side chat.
  - User sees: Turn 1 answers with full awareness of the PM's project, persona, and live tasks without outputting a 9-field report block. Turn 2 continues naturally without re-injecting the preamble, keeping the system prompt and prior turns untouched so `TokenUsage.cacheRead` hits on turn 2.
- **S3. Explicit `Send to PM` confirmation and single-line `ThreadCard` return (User quote 1, 2; Card #595).**
  - First: After two turns in a side chat, the user clicks **Send to PM** in the side-chat detail header.
  - Next: The **Send to <PM name>** dialog opens, drafts a concise summary (editable at any time), leaves **End side chat** enabled, and the user clicks **Send**.
  - User sees: The side chat ends and moves to **Completed** with `done` status. Zero intermediate side-chat turns appear in the main conversation; exactly one compact `ThreadCard` row with the PM slime avatar appears in the main stream, clicking it reopens the archived side chat in the right panel, and the main PM queues and processes the returned summary after its active turn finishes.
- **S4. Staged return keeping side chat open and silent discard (Settled rule).**
  - First: The user clicks **Send to PM**, toggles **End side chat** off, and clicks **Send**; later the user opens the `...` menu and clicks **End**.
  - Next: The first return posts one `ThreadCard` with `clientId` deduplication and leaves the side chat open for more turns; clicking **End** closes the side chat without sending another message to the main PM.
  - User sees: Both staged return and silent close behave predictably; retrying the same `Send` `clientId` never inserts a duplicate `ThreadCard`.
- **S5. Daemon restart mid-operation (Category 2: Restart mid-operation).**
  - First: A side chat has an in-flight turn or a queued `side_chat_returned` message waiting behind a busy main PM turn when the daemon shuts down and restarts.
  - Next: The daemon starts up and runs `recoverAfterRestart()`.
  - User sees: The interrupted side-chat user turn does not auto-resend (`resumesAfterShutdown` is `false` for `side_chat`), while the queued `side_chat_returned` system message to the main PM replays cleanly after restart without duplicating or losing the conclusion.
- **S6. State or configuration change while queued (Category 3: State or config change while queued).**
  - First: A side chat is open (or has a queued `side_chat_returned` notice waiting behind a busy PM), and the user archives the PM or switches the PM's vendor (`handover`).
  - Next: `archivePm` runs `endOpenWorkersIn`, or `handover` switches the PM to generation `N + 1`.
  - User sees: Archiving the PM immediately stops and ends all open side chats cleanly (and unarchiving leaves them ended and readable, never stuck). If the PM switched vendors before return, `returnSideChatToPmIn` resolves `currentSession(pmConversationId)` and delivers to the new generation.
- **S7. Reopening a closed view after cached data becomes stale (Category 5: Stale cache reopen).**
  - First: The user closes the `WorkPanel`, another tab or return action ends a side chat and creates a new one, and the user reopens `Completed` while the network fetch is held open.
  - Next: The `Completed` query resolves after the hold.
  - User sees: While loading, no stale mutation is overwritten by an older in-flight GET (guarded by `guardedQueryFn`), and once fresh data lands the finished side chat appears under `Today` with `done` status and opens cleanly on click.
- **S8. One-month volume and retention bounds (Category 6: Large data volume).**
  - First: Seed a database and web state with 300 finished Workers (including finished side chats), 30,000 messages, and 50,000 step logs.
  - Next: Run `worker-retention.ts` purge, `completedWorkPage`, `snapshot()`, and web selectors (`partitionActiveWorkers`, `openSideChatsOfPm`, `runningWorkerCount`, `activeWorkOf`).
  - User sees: Retention bounds `worker_side_chat_returns` and ended side-chat messages under `WORKER_RETENTION_DAYS` and `WORKER_RETENTION_MAX_ENDED` while preserving main-stream `ThreadCard` rows; snapshot stays under `SNAPSHOT_MONTH_MAX_BYTES`; web selectors keep `===` reference stability and complete in single-digit milliseconds with zero rerenders across panes during streaming.
- **S9. Malformed or dirty data resilience (Category 7: Malformed or dirty data).**
  - First: Seed rows with malformed JSON in `messages.meta`, legacy `workers` rows lacking `worker_side_chats` or `workerKind`, truncated `worker_side_chat_returns`, empty or over-limit summaries (`> 8,000` chars), or abnormal vendor CLI exit events.
  - Next: Run snapshot assembly, `completedWorkPage`, `returnSideChatToPmIn`, and UI rendering.
  - User sees: Legacy rows default cleanly to `kind: "task"`, malformed metadata never crashes snapshot or `ThreadCard`, over-limit or blank summaries return explicit inline errors without losing user edits, and an abnormal CLI exit shows an error inside the side chat without waking the main PM or reporting a fake `turn_failed` card into the main stream.
- **S10. Cross-vendor coverage and prompt-cache preservation (Category 8: Cross-vendor).**
  - First: Run side-chat launch, preamble budgeting, read-only MCP filtering, and 2-turn conversations across all 8 registered vendors (`claude`, `codex`, `agy`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`).
  - Next: Compare before and after `TokenUsage.cacheRead` on real sessions for every affected vendor under identical vendor, model, and warm-up conditions.
  - User sees: Every vendor launches a read-only side chat without needing a vendor forker, main PM `TokenUsage.cacheRead` shows zero regression (main PM system prompt is unchanged), and side-chat turn 2 achieves positive `TokenUsage.cacheRead`.
- **S11. Cross-platform read-only sandbox fail-closed (Category 9: Cross-platform).**
  - First: Prepare a side-chat launch on macOS, Linux (`bwrap`), and Windows (NTFS ACL / MXC), including a simulated missing outer read-only sandbox (`osSandboxed: false` or `readonlyKernelSandboxed: false`).
  - Next: Attempt to create or start a side chat and attempt a write tool or write `hub` command (`hub worker start`, `hub graph patch`, `hub persona edit`).
  - User sees: When outer read-only isolation is unavailable, creation fails closed with an actionable error instead of running writable. When active, project files, `state/`, and `run/admin.sock` are protected and every write `hub` command returns `forbidden`.
- **S12. Cross-entry-point, quota isolation, and responsive layout (Category 10: Cross-entry-point and layout; Prototype checkpoint feedback).**
  - First: Test wide desktop (`1440x900` side-by-side), narrow desktop (`stack`), touch mobile (`390x844`), Feishu group binding, `hub` CLI commands, quota popover, and remote mesh computer proxy.
  - Next: Verify composer alignment, user message bubble corner radius (`rounded-sm` / `8px` on shared `BUBBLE` across PM, Worker, side chat, and Router), active counts, Feishu outbound filter, `hub` CLI responses, and mobile navigation.
  - User sees: Wide desktop keeps main and side-chat composers aligned within `0.5px` (`machine:composer-row`), user message bubbles render with `8px` (`rounded-sm`) corners matching the approved prototypes and `docs/ui-standard.md`, quota popover remains unchanged, `390x844` has zero horizontal overflow and `>= 44px` tap targets, Feishu receives zero side-chat turns (only main PM replies after return), and remote mesh devices proxy side-chat APIs transparently.

##### Matching `REVIEW.md` rules from `origin/main:REVIEW.md` (Category 4: Existing rules and boundaries)

Every rule in `origin/main:REVIEW.md` whose `Trigger:` matches a file this plan touches:

1. **Worker sandboxes keep the data directory out of reach** (`src/daemon/launch.ts`, `src/shared/write-scope.ts`): Side chats keep `role = 'worker'` and `readonly = true`, reusing `dataDirDenyList`, `buildReadonlyPolicy`, and `checkReadonlyWorkerSandbox` fail-closed checks on macOS, Linux, and Windows. `src/shared/write-scope.test.ts` runs in the local gate.
2. **Async work stops touching the ledger after shutdown starts** (`src/daemon/ledger/**`, `src/daemon/agent-api/**`): All side-chat ledger mutations stay synchronous inside `db.transaction`; summary drafting checks abort/closing state after every `await`.
3. **Restart recovery finishes what the last run left** (`src/daemon/ledger/workers/**`, `src/daemon/ledger/sessions.ts`): `worker_side_chats` and `worker_side_chat_returns` persist all state in SQLite; `resumesAfterShutdown` excludes `side_chat` user turns while preserving queued `side_chat_returned` system messages to the PM.
4. **Database transactions stay synchronous** (`src/daemon/ledger/**`): No `await`, subprocess, or file/network I/O runs inside any `db.transaction` callback in `side-chat.ts` or `pm-context-snapshot.ts`.
5. **Growing data has a cap in limits.ts** (`src/daemon/ledger/**`, `src/daemon/ui-server/**`, `src/shared/limits.ts`): All six new caps live in `src/shared/limits.ts` and are sized for one-month volume.
6. **Front-end selectors return stable references** (`src/web/App.tsx`, `src/web/selectors.ts`, `src/web/side-chat-selectors.ts`): New selectors live in `src/web/side-chat-selectors.ts` with `WeakMap` caches, verified in `src/web/selectors-cache.test.ts` and `src/web/streaming.test.tsx`.
7. **Stale in-flight queries never overwrite fresh mutations** (`src/web/**`, `src/daemon/handlers.ts`): All React Query cache writes use `guardedQueryFn` / `queryGenerationOf`; daemon actions run per session lane.
8. **Interface changes come with a real-browser render** (`src/web/components/**`, `src/web/ui/**`): Planning delivers 12 real headless Chromium `2x` prototypes; implementation verifies wide and `390px` screens in Playwright and `pnpm ui:polish`.
9. **A rewrite keeps what the old code guaranteed** (`src/web/**`): Existing `task` Worker detail header, `ActiveTab` `Workers` section, `CompletedTab`, `ThreadCard`, and `QuotaPopover` guarantees remain intact and covered by regression tests.
10. **Tests wait for events, not for time** (`**/*.test.ts`, `**/*.test.tsx`): Acceptance tests use deterministic clocks (`vi.setSystemTime`) and event waits, never fixed sleeps.
11. **Hub error codes change on both sides** (`src/shared/hub.ts`, `src/shared/ledger.ts`): Reuses existing `invalid`, `forbidden`, `conflict`, and `not_found` codes mapped in `LEDGER_ERROR_HTTP_STATUS` and `HUB_ERROR_HTTP_STATUS`.
12. **Persisted fields have a reader and dual retention bounds** (`migrations/**`, `src/daemon/ledger/**`, `src/shared/resource-registry.ts`): Every column in `worker_side_chats` and `worker_side_chat_returns` has a live reader, and both tables are registered in `RESOURCE_REGISTRY` with age and count caps.
13. **Text shipped to agents holds in any project** (`src/daemon/prompt.ts`, `src/daemon/ledger/**`, `src/shared/worker.ts`): `buildSideChatSystemPrompt` and return envelopes avoid repo-specific names and pass `src/prompt-portability.test.ts`.
14. **Planned acceptance scenarios cover every requirement and pass real tests** (`**`): All ten categories, all user quotes, and the pre-implementation failing baseline are recorded before implementation starts.
15. **A result is matched to its request by an id both carry** (`src/web/**`, `src/daemon/**`): Both `POST /api/pms/:pmId/side-chats` and `POST /api/conversations/:id/return-to-pm` require a client-generated `clientId` enforced by SQLite `UNIQUE` constraints and echoed in responses.
16. **PM-owned queues and background jobs handle archive, unarchive, and owner teardown** (`src/daemon/ledger/workers/**`): `archivePm` calls `endOpenWorkersIn`, which closes open side chats cleanly in the same transaction; unarchiving leaves them closed and inspectable.
17. **Ledger state invariants hold across every transition and reader path** (`src/daemon/ledger/**`): Shared helpers (`isSideChatWorkerRow`, `hubCommandAllowed`, `workerKindOf`) govern every writer and reader path (`driver-events.ts`, `pm-agenda.ts`, `completed-work.ts`, `snapshot.ts`, `reminders.ts`).

#### Real-environment and real-CLI verification

- **Web flows (local isolated Bellwood + Playwright):** Run an isolated temporary `AGENT_HUB_HOME` daemon with Playwright capturing start-to-finish screenshot sequences or MP4 recordings for S1, S3, S4, S7, S9 (UI validation errors), and S12 (desktop `1440x900`, narrow `stack`, and mobile `390x844` plus `pnpm ui:polish` `machine:composer-row`, `machine:box-in-box`, `machine:thick-line`). Web-only flows never claim `not verified`.
- **Real CLI scenarios:** Run S2, S10, and S11 against real installed vendor CLIs with verified isolated vendor config locally or on the resident testbed (`.agents/skills/tester/SKILL.md`). Only vendors unavailable on both local machine and testbed may record scenario, reason, and `not verified`.
- **Prompt-cache preservation (hard gate):** Because this change adds `buildSideChatSystemPrompt` and `buildSideChatPreamble`, compare before and after `TokenUsage.cacheRead` from real sessions under identical vendor, model, and warm-up for every affected vendor (both main PM and side-chat turn 2). If an affected vendor cannot run locally or on the testbed, mark it `not verified` and escalate a per-vendor decision card to the user. Any measured `TokenUsage.cacheRead` regression blocks merge unconditionally.
- **Feishu, multi-computer mesh, and desktop app flows:** Run S12 Feishu isolation and remote mesh proxy on the resident testbed or record scenario, reason, and `not verified` when unavailable.
- **Local load:** Run at most one real-environment verification session on the local machine at a time.

#### Commands and visual checks

- Planning baseline commands:
  - `pnpm typecheck`
  - `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts src/daemon/resources/registry.test.ts src/daemon/store/migrate.test.ts`
  - `pnpm exec vitest run src/shared/side-chat.test.ts src/daemon/ledger/workers/side-chat.acceptance.test.ts src/web/side-chat.acceptance.test.tsx`
- Implementation gate commands:
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm test:related`
  - `pnpm exec vitest run src/shared/write-scope.test.ts`
  - `pnpm verify`
  - `pnpm ui:polish shots` (verifying `machine:composer-row <= 0.5px`, `machine:box-in-box = 0`, `machine:thick-line = 0`)
- Visual prototype evidence (captured in headless Chromium at `deviceScaleFactor: 2` under `/tmp/pm-side-chat-context/prototypes/`):
  - `01-idle-header.png` and `02-idle-header-hover.png`
  - `03-busy-composer.png` and `04-busy-composer-hover.png`
  - `05-desktop-side-by-side.png`
  - `06-more-popover.png`
  - `07-return-dialog.png`
  - `08-returned-thread-card.png`
  - `09a-workpanel-active.png` and `09b-workpanel-completed.png`
  - `10a-empty-state.png` and `10b-error-states.png`
  - `11-quota-popover-unchanged.png`
  - `12-mobile-390x844.png`
