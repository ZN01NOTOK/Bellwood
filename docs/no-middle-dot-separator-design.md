# Remove middle-dot separators and enforce a repository-wide guard

> Snapshot: 2026-11-30 (commit `6d986a16`)

## Plan review and decisions

- **Files to review.**
  - `docs/no-middle-dot-separator-design.md`: Full audit of `U+00B7` usage across web UI, architecture SVGs, daemon notifications, Feishu cards, `hub` CLI output, shared formatters, and living user docs, plus candidate comparison, exact replacement rules, and verification plan.
  - `docs/README.md`: Adds this design document to the Standards index so `src/docs-guard.test.ts` stays green.
  - `scripts/middle-dot-guard.ts`: Typed skeleton for the AST-aware source scanner, SVG well-formedness and middle-dot validator, Markdown doc checker, and repository runner.
  - `src/code-hygiene.test.ts`: Wires `scanRepoForMiddleDots` and `formatMiddleDotViolations` into the permanent always-run hygiene suite.
  - `src/no-middle-dot-separator.acceptance.test.ts`: Runnable Node acceptance and regression tests covering every guard, SVG, daemon, Feishu, CLI, shared-text, legacy-record, malformed-input, volume, and negative-control scenario.
  - `src/web/no-middle-dot-ui.acceptance.test.tsx`: Runnable jsdom acceptance and regression tests covering every touched Web UI component, notification title, legacy report-header unwrapping, and selector reference stability.
- **Project Manager plan review.**
  - Every clause in the user's quoted request ("前端，架构图，ppt，汇报文字一系列文字") maps to acceptance scenarios A1 through A12 and W1 through W6.
  - All ten verification categories in `docs/plan-standard.md` Section 8 are covered explicitly, with zero missing categories.
  - Section 3 compares three structurally distinct approaches (narrow web regex patch, runtime sanitizer middleware, and single-source typography contract with an AST/XML/doc static guard).
- **Decisions needed.** None. The user already issued an explicit ban on middle-dot (`U+00B7`) separators across UI, diagrams, decks, and report text. Every replacement uses patterns already established in `docs/ui-standard.md` (flex `gap` spacing, separate elements, English commas or parentheses, and Chinese `，`, `、`, `（）`, `「」`). Concrete before/after examples for every affected user-facing surface are listed in Section 2 and Section 5 for Project Manager verification:
  - Work panel ready-to-finish header: `2/2 steps · awaiting delivery` becomes two `gap-2.5`-spaced spans `2/2 steps` and `Awaiting delivery` (matching the existing `Completed` and `Cancelled` layout in `TaskGraphDialog.tsx`).
  - Slot queue row: `Queued for real-env · behind #86 review-real` becomes `Queued for real-env, behind #86 review-real`.
  - Approval cards (`AppApprovalCard`, `SandboxApprovalCard`): `Let Computer Use control Calculator · Tokyo` and `Worker #5 · Check totals` become `gap-x-2` flex spans with weight and color hierarchy.
  - Multi-device notifications: `东京 · 阿青: Needs You` becomes `阿青 (东京): Needs You`; push `东京 · 小林：等你` becomes `小林（东京）：等你`.
  - Worker report headers and daemon notices: `【Worker #1 · 修 X 的汇报】` becomes `【Worker #1（修 X）的汇报】`; `【系统 · 开工】` / `【系统 · 交棒】` / `【系统 · 接手】` become `【系统：开工】` / `【系统：交棒】` / `【系统：接手】`.
  - Architecture SVGs: `Direct LAN · mTLS 1.3` becomes `Direct LAN, mTLS 1.3`; `Worker #1 · Impl` becomes `Worker #1 (Impl)`; `1 · DISCUSS & @BOT IN FEISHU` becomes `1. DISCUSS & @BOT IN FEISHU`.

## For Workers and reviewers

### 1. User goal

> 「禁掉前端，架构图，ppt，汇报文字一系列文字里面用  ·  分割的情况」

Remove every middle-dot (`U+00B7`) separator across the Bellwood web UI, architecture SVGs, daemon notifications and reports, Feishu cards, `hub` CLI responses, shared formatters, and living user documentation in one change. Enforce the ban permanently in `docs/ui-standard.md` and `src/code-hygiene.test.ts` so new middle-dot concatenation cannot re-enter the repository.

### 2. Current state and history

#### Design history

Bellwood's UI standard originally banned middle-dot separators only for web status rows and metadata lists:

- `docs/ui-standard.md:215`, `docs/ui-standard.md:248`, `docs/ui-standard.md:270`, and `docs/ui-standard.md:387` state that icon rows, work-panel status words, list rows, and Resources rows must use spacing (`gap-3`) instead of `·`, `|`, or `/`.
- `test/ui-polish/checks.ts:18` and `test/ui-polish/in-page.ts:181` added a Playwright DOM check (`dot-joined`) that flags `/\S\s*[·|]\s*\S/` only during manual `pnpm ui:polish` screenshot runs.
- `apps/windows/crates/fusa-desktop/src/lib.rs:711-715` added a Rust unit test banning `'·'` and `"&middot;"` in the Windows desktop shell's `index.html` and `app.js`.

That premise held only for manually audited UI pages. Later features added middle-dot concatenation in places none of those checks guarded:

- `docs/pm-awareness-design.md` introduced `2/2 steps · awaiting delivery` and `Queued for <slot> · behind #<graph> <step>` in `src/web/work-status.ts`, plus `【清单 vN · HH:MM】` and `·`-joined graph summaries in `src/shared/pm-agenda.ts`.
- `docs/computer-use-app-approval-design.md` and `docs/worker-no-outer-sandbox-design.md` added `· ${deviceName}` and `Worker #${id} · ${title}` to `src/web/components/AppApprovalCard.tsx`, `src/web/components/SandboxApprovalCard.tsx`, `src/shared/app-approval.ts`, and `src/shared/sandbox-approval.ts`.
- `docs/readme-docs-rewrite-design.md` (`9ab2588c`, `ddbd00d8`) shipped 12 SVG architecture and workflow diagrams under `docs/screenshots/readme/` containing 112 `U+00B7` characters, alongside 22 middle dots in `README.md` and `README.zh-CN.md`.
- Daemon notifications, Feishu cards, `hub` CLI responses, and `src/vendors/pi/catalog.ts` accumulated `·` concatenation with no static test checking `src/` or `docs/screenshots/`.

The current state is a stack of partial checks (manual `ui:polish` for some web pages, Rust test for Windows shell HTML/JS, prose notes in `docs/ui-standard.md`) with no single automated repository guard.

#### Core concepts

- **Producers of `U+00B7` text.** Five independent layers emit middle-dot strings today: React components and `work-status.ts` / `notify.ts` in `src/web/`; static SVG markup in `docs/screenshots/readme/`; daemon notifications, Feishu cards, and CLI formatters in `src/daemon/`; shared formatters in `src/shared/`; and `src/vendors/pi/catalog.ts` plus living docs `README.md` / `README.zh-CN.md`.
- **Persisted strings read back from SQLite.** Only two places persist formatted text and read it back later:
  1. `workerReportHeader(workerId, title)` in `src/shared/worker.ts:202-204` writes `【Worker #${id} · ${title} 的汇报】\n\n...` into SQLite `messages.text`. Four readers strip that header via `unwrapWorkerReportText` (`src/daemon/ledger/takeover.ts:100`, `src/daemon/ledger/task-graphs/upstream.ts:24`, `src/daemon/ledger/worker-search.ts:19`, `src/web/selectors.ts:403`), and `src/web/selectors.ts:402` also checks exact equality against `workerReportHeader`. Changing the emitted header requires keeping backward-compatible unwrapping for historical SQLite rows that still carry the old `U+00B7` header.
  2. `pm_agenda_cursors.lines_json` (`src/daemon/ledger/pm-agenda.ts:232-243`) stores the last delivered `AgendaLine[]` text for diffing. On upgrade or restart, `diffAgendaLines` compares `old.text !== line.text` and emits a normal delta or snapshot, updating the cursor automatically without schema migration or special parsing.
- **Duplicated representation.** `src/web/test-utils.ts:200` duplicates `【Worker #${meta.workerId} · ${meta.title} 的汇报】` as a raw template string instead of calling `workerReportHeader`.
- **Prompt and prompt-cache boundaries.** `src/daemon/prompt.ts:95` names the Worker report header inside the PM system prompt (loaded once at session start, never mutated mid-session). `src/shared/pm-agenda.ts` formats the delivery suffix appended to the end of outgoing PM messages via `appendDeliverySuffix` (`src/daemon/driver/base-driver.ts:672-674`), never prepending before prior turns. `src/shared/pending-asks.ts` and `src/shared/feishu.ts` format per-message prefixes on new incoming user messages only.
- **Missing concept.** One repository-wide static hygiene guard that parses TS/TSX ASTs, validates SVG files, and scans living user docs as part of `ALWAYS_RUN_TESTS`.

#### Verified evidence

All counts below are `[Measured]` on commit `6d986a16` by running a Node scan over `git ls-files` for `/\u00b7|\\u00b7|\\u00B7|&middot;|&#183;|&#x[bB]7;/g`:

| Layer | Files | Matching lines | `U+00B7` occurrences | Key `path:line` evidence |
| --- | ---: | ---: | ---: | --- |
| `docs/screenshots/readme/*.svg` | 12 | 104 | 112 | `architecture*.svg:52,64,65,77,125,134,140,146`; `feishu-group*.svg:6,7,8,17,23,27,58,62,82`; `pm-workers*.svg:21-23,119,164,177-200` |
| `src/daemon/` (non-test) | 18 | 41 | 48 | `feishu/cards.ts:224,444,458,463`; `feishu/model-picker.ts:141,144,201,232,240`; `feishu/scopes.ts:64`; `ledger/hub-commands.ts:128,132`; `ledger/schedule-runs.ts:89,91,109`; `ledger/schedules.ts:121`; `ledger/takeover.ts:15`; `ledger/task-graph-handoff.ts:273,285,354,360,364`; `ledger/task-graphs/delivery.ts:92,122`; `ledger/task-graphs/lifecycle.ts:257`; `ledger/task-graphs/step-agent-label.ts:31`; `ledger/task-graphs/text.ts:26,36,39,106,107`; `ledger/turn-background-waits.ts:109,110`; `ledger/worker-search.ts:106`; `ledger/worker-state.ts:61`; `ledger/workers/queries.ts:50,51,68,94`; `ledger/workers/timers.ts:60`; `prompt.ts:95` |
| `src/shared/` (non-test) | 9 | 20 | 24 | `app-approval.ts:141,145`; `feishu.ts:202`; `hub-caps.ts:72,85`; `pending-asks.ts:51,73`; `pm-agenda.ts:144,153,158,242,309,311,315,376`; `pm-watch.ts:85`; `reminders.ts:545`; `sandbox-approval.ts:207,213`; `worker.ts:203` |
| `src/web/` (non-test + `test-utils.ts`) | 5 | 9 | 9 | `components/AppApprovalCard.tsx:41,48`; `components/SandboxApprovalCard.tsx:43`; `notify.ts:219`; `work-status.ts:60,75,90,102`; `test-utils.ts:200` |
| `src/vendors/` (non-test) | 1 | 1 | 1 | `src/vendors/pi/catalog.ts:166` |
| `README.md`, `README.zh-CN.md` | 2 | 4 | 22 | `README.md:11,209`; `README.zh-CN.md:11,209` |
| `docs/ui-standard.md` | 1 | 4 | 4 | `docs/ui-standard.md:248,250,251,270` |
| `src/hub/`, `apps/macos/`, `*.pptx`/`*.ppt` | 0 | 0 | 0 | `[Measured]` via `git ls-files '*.svg' '*.pptx' '*.ppt' '*.key' '*.odp' '*.pdf'` and repo scan: zero `.pptx`/slide files exist today, `src/hub/` formats through `src/daemon/ledger/` and `src/shared/`, and `apps/windows/crates/fusa-desktop/src/lib.rs:713` only contains its own Rust assertion banning `·` |

External vendor CLI error fixtures in tests (for example `"You've hit your 5-hour limit · resets 7:10pm (Asia/Shanghai)"` in `src/daemon/quota/observed-quota.test.ts:11`, `src/shared/user-blockers.test.ts:20`, and `test/tester/flows/feishu.test.ts:182`) are verbatim third-party stdout/stderr strings that Bellwood parses. They remain untouched so quota and auth parsers keep matching real vendor output. Historical snapshot docs (`docs/*-design.md`) are immutable point-in-time records and stay untouched.

### 3. Reference designs and approach comparison

#### Reference designs

1. **Apple Human Interface Guidelines, Typography** ([Apple HIG Typography](https://developer.apple.com/design/human-interface-guidelines/typography)): Uses visual spacing, weight contrast, and secondary color hierarchy to separate related labels in lists and cards instead of joining fields with punctuation symbols.
2. **GOV.UK Design System and Content Design** ([GOV.UK Typography](https://design-system.service.gov.uk/styles/typography/), [GOV.UK Content Design](https://www.gov.uk/guidance/content-design/writing-for-gov-uk)): Uses plain punctuation (commas, colons, parentheses) or separate visual elements rather than decorative interpuncts, which degrade screen-reader speech and wrap awkwardly on narrow screens.
3. **Static AST and asset linting with `oxc-parser`** ([oxc-parser documentation](https://oxc.rs/docs/guide/usage/parser.html)): Enforces copy and markup invariants across source literals, JSX text, comments, and static assets inside one fast deterministic CI check instead of relying on manual review or ad-hoc regexes.

#### Candidate approaches

| Dimension | Candidate A: Narrow `web-guard` patch | Candidate B: Runtime output sanitizer | Candidate C (Recommended, day-one design): Single-source typography contract + AST/XML/doc static guard |
| --- | --- | --- | --- |
| Structure | Replace `·` manually in files and add a `content.includes("·")` test only in `src/web/web-guard.test.ts`. | Add a runtime string sanitizer at HTTP/WebSocket, Feishu, CLI, and React render boundaries to rewrite `·` on the fly. | Expand `docs/ui-standard.md`, replace `·` semantically at every source boundary (structured JSX spacing for Web UI, clean SVG labels, natural punctuation for daemon/Feishu/CLI/shared/docs), and enforce via `scripts/middle-dot-guard.ts` hooked into `src/code-hygiene.test.ts`. |
| Coverage of SVGs, daemon, shared, CLI, README | Misses SVGs, daemon, shared, vendors, and docs; allows regressions outside `src/web/`. | Cannot fix static SVGs or docs; adds runtime latency and complexity across four I/O boundaries. | Covers every production TS/TSX file under `src/`, every SVG under `docs/screenshots/`, living user docs, and native desktop UI assets in one guard already in `ALWAYS_RUN_TESTS`. |
| Escapes and malformed inputs | Misses `\u00b7`, `&middot;`, `&#183;`, and broken SVG XML. | Breaks legitimate user input and verbatim third-party vendor CLI errors needed by quota parsers. | AST-inspects TS/TSX literals, templates, JSXText, and comments for literal and escaped forms; validates SVG XML well-formedness; leaves user input and vendor error strings untouched at runtime. |
| Legacy SQLite compatibility | Ad-hoc or broken on old persisted Worker report headers. | Risk of double-rewriting or mismatched cache prefixes across restarts. | `src/shared/worker.ts` isolates read-only legacy header matching in `unwrapWorkerReportText` and `isWorkerReportHeader` without emitting `·`. |
| Prompt-cache safety | Unclear without explicit boundary rules. | High risk of drifting live vs replayed message bytes. | Deterministic source strings keep system prompts stable per session and append delivery suffixes only at turn end. |

#### Design red flags check

Screening Candidate C against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module.** `scripts/middle-dot-guard.ts` concentrates TS/TSX AST walking, escape/entity matching, SVG XML balance checks, and repo-tree discovery behind six focused functions instead of scattering regexes across tests.
- **Information leakage.** `src/web/work-status.ts` stops baking presentation punctuation into a single `header` string and exposes separate `progress` and `status` fields for `ActiveTab.tsx` and `TaskGraphDialog.tsx`.
- **Split ownership and hand-synced lists.** `src/web/test-utils.ts` stops duplicating `workerReportHeader` and imports it from `src/shared/worker.ts`. One guard module owns all middle-dot rules across `src/`, `docs/screenshots/`, `README*.md`, and `apps/`, wired directly into `src/code-hygiene.test.ts` (already listed in `ALWAYS_RUN_TESTS`).
- **Two ways to do one task.** Removes the old dot-joined `GraphDelivery.header` rather than keeping both `header` and `progress`/`status`.

#### Synthesis record

None (single-agent planning step).

### 4. Performance and bounds

None for new `src/shared/limits.ts` constants. This change adds zero runtime caches, zero growing in-memory collections, and zero new API payloads:

1. **Invalidation.** Existing `WeakMap` caches in `src/web/work-status.ts` (`deliveryByGraph`, `slotQueueByGraph`) and `src/web/selectors.ts` (`pmWorkerIndexCache`) remain keyed on immutable input objects and invalidate automatically when inputs change.
2. **Upper bounds.** Replacement strings are equal to or shorter than the replaced `·`-joined strings, so message, CLI receipt, and handover byte sizes stay within existing `src/shared/limits.ts` caps (300 finished Workers, 30,000 messages, 50,000 step logs). `scripts/middle-dot-guard.ts` runs synchronously in Vitest over repository files and holds no persistent cache.
3. **Stable front-end references.** `graphDeliveryOf`, `graphSlotQueueOf`, and `pmWorkerIndexOf` keep their exact `WeakMap` reference-stability contract (verified by `src/web/selectors-cache.test.ts` and `src/web/no-middle-dot-ui.acceptance.test.tsx`).
4. **Measured verification.** `scripts/middle-dot-guard.ts` scans the whole repo in a single synchronous pass alongside `src/code-hygiene.test.ts`; test execution time is verified locally via `pnpm exec vitest run src/code-hygiene.test.ts` and in cloud 4-shard CI.

### 5. Cross-vendor and cross-platform unification

#### Cross-vendor unification

All eight registered vendors in `src/vendors/registry.ts` (`claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`) share:

- `src/daemon/prompt.ts` (`buildPmModePrompt`), `src/shared/worker.ts` (`workerReportHeader`, `unwrapWorkerReportText`, `isWorkerReportHeader`), `src/shared/pm-agenda.ts`, `src/shared/pending-asks.ts`, `src/shared/feishu.ts`, and `src/daemon/ledger/task-graph-handoff.ts`.
- `src/vendors/pi/catalog.ts:166` is the only vendor-specific module emitting `·` (`descParts.join(" · ")`), which changes to `descParts.join("，")`.
- Any future vendor added under `src/vendors/<vendor>/` is automatically scanned by `scripts/middle-dot-guard.ts` through `src/code-hygiene.test.ts` with zero extra registration required; a future vendor only needs to implement its standard `src/vendors/<vendor>/spec.ts` (and `daemon.ts`) without middle-dot separators.

#### Cross-platform unification

- `scripts/middle-dot-guard.ts` normalizes all paths to POSIX relative strings via `relative(root, full).split("\\").join("/")`, matching `src/code-hygiene.test.ts` on macOS, Windows, and Linux without calling `src/daemon/platform/index.ts`.
- Browser and Web Push notification titles (`src/web/notify.ts`, `src/shared/reminders.ts`) use plain parentheses (`阿青 (东京): Needs You` and `小林（东京）：等你`), which render consistently across macOS Notification Center, Windows Toast, Linux desktop notifications, iOS, and Android.
- Desktop native shells (`apps/macos/` and `apps/windows/crates/fusa-desktop/ui/`) are covered alongside `apps/windows/crates/fusa-desktop/src/lib.rs:713`.

#### Replacement rules by layer (single specification for implementation)

- **Web UI (`src/web/`):**
  - `src/web/work-status.ts`: replace `GraphDelivery.header` with `progress: string` (`"${done}/${total} steps"`) and `status: string | null` (`ready ? "Awaiting delivery" : null`); change `slotQueueTextOf` to `` `Queued for ${node.slot}, behind #${holder.graphId} ${holder.nodeKey}${more}` ``.
  - `src/web/components/ActiveTab.tsx` and `src/web/components/TaskGraphDialog.tsx`: render `delivery.progress` and `delivery.status` (or `graphStateLabel`) as separate `<span>` siblings inside the existing `gap-2.5` flex container.
  - `src/web/components/AppApprovalCard.tsx`: render heading as `flex flex-wrap items-baseline gap-x-2 gap-y-0.5` with separate `<span>Let Computer Use control {appName}</span>` and muted `<span>{deviceName}</span>`; render Worker line as `flex flex-wrap items-baseline gap-x-2 gap-y-0.5` with `<span>Worker #{workerId}</span>` and `<span>{workerTitle}</span>`.
  - `src/web/components/SandboxApprovalCard.tsx`: render heading as `flex flex-wrap items-baseline gap-x-2 gap-y-0.5` with `<span>Run without Bellwood’s outer sandbox</span>` and muted `<span>{deviceName}</span>`.
  - `src/web/notify.ts`: format multi-device title as `` `${entry.name}${devices.length > 1 ? ` (${device.name})` : ""}: ${ask === undefined ? YOUR_TURN : NEEDS_YOU}` ``.
  - `src/web/selectors.ts`: use `isWorkerReportHeader` from `src/shared/worker.ts` so both new and legacy bare report headers return `null` body.
  - `src/web/test-utils.ts`: call `workerReportHeader(meta.workerId, meta.title)`.
- **Architecture and workflow SVGs (`docs/screenshots/readme/*.svg`, 12 files):**
  - `architecture*.svg`: `127.0.0.1:4317 (HTTP + WS)`, `Direct LAN, mTLS 1.3` / `LAN 直连，mTLS 1.3 互信`, `Ed25519 trust, blind E2E relay` / `Ed25519 证书，端到端加密盲中继`, `Hub-lease failover, catch-up sync` / `单机器人租约主备，断网补收`, `127.0.0.1:4317, SQLite WAL`, and Chinese `、` in lines 134, 140, 146.
  - `feishu-group*.svg`: `1.` / `2.` / `3.` step headings, `API Gateway (4 members)` / `支付网关（4 人项目群）`, `Maya (PM)` / `Lin (Backend)` / `小林（产品）` / `阿杰（后端）`, `API Gateway (JSON 2.0 Card)` / `支付网关（飞书 JSON 2.0 流式卡片）`, commas in status and footer lines.
  - `pm-workers*.svg`: colon section labels (`CONTROL PLANE: PM SESSION`, `控制面：项目经理会话`, etc.), commas in protocol and durability lines, parenthesized roles and protocols (`Worker #1 (Impl)` / `Worker #1（实现步）`, `Codex (app-server)`, `Antigravity (ACP)`, `Claude (stream-json)`).
- **Daemon, Feishu, CLI, prompt, and shared formatters (`src/daemon/`, `src/shared/`, `src/vendors/pi/catalog.ts`):**
  - Worker report header (`src/shared/worker.ts`, `src/daemon/prompt.ts`): `【Worker #${workerId}（${title}）的汇报】`. `unwrapWorkerReportText` and `isWorkerReportHeader` also recognize historical SQLite rows matching codepoint `0x00b7` without emitting `U+00B7`.
  - System tags (`takeover.ts`, `task-graph-handoff.ts`): `【系统：接手】`, `【系统：开工】`, `【系统：交棒】`, and `，Worker #N` inside parenthesized handoff headings.
  - Task Graph cancelled notice (`task-graphs/lifecycle.ts`): `【任务图 #${graph.id}「${graph.title}」】` (unifying with every other task-graph notice).
  - Worker timeout and background-wait notices (`workers/timers.ts`, `turn-background-waits.ts`): `【Worker #${worker.id}（${worker.title}）...】` and `- ${task.label}（已跑 ...）`.
  - PM agenda and delivery suffix (`src/shared/pm-agenda.ts`): `【清单 v${version}，${time}】`, `【清单 v${cursor.version} 没变，${time}】`, `【清单 v${version}，${time}，比 v${cursor.version} 变了 ${changes.length} 处】`, Chinese comma `，` for counts and tags, parentheses for links (`（图 #N）` / `（Worker #N）`), and `，已等 ...` for overdue age.
  - CLI lists and receipts (`hub-commands.ts`, `schedule-runs.ts`, `schedules.ts`, `task-graphs/delivery.ts`, `task-graphs/step-agent-label.ts`, `task-graphs/text.ts`, `worker-search.ts`, `worker-state.ts`, `workers/queries.ts`, `hub-caps.ts`, `pending-asks.ts`, `pm-watch.ts`): Chinese comma `，` and parentheses `（）` instead of ` · `.
  - Feishu (`cards.ts`, `model-picker.ts`, `scopes.ts`, `shared/feishu.ts`): `titled` uses `${title}（${pmName}）`; headings use `**唤醒方式**（要不要 @机器人）` and `**群成员权限**（访客能做什么）`; unselected tier bullet uses `-` instead of `·`; model summaries use `，`; `feishuAppPreset` uses `${PRODUCT_NAME} (${device})`; `feishuDeliveryPrefixes` uses `【飞书：${name}（${role}）】`.
  - Approvals, Web Push, and Pi catalog (`app-approval.ts`, `sandbox-approval.ts`, `reminders.ts`, `vendors/pi/catalog.ts`): `Worker #${id}（${title}）` (zh) / `Worker #${id} (${title})` (en), `${name}（${device.name}）：...`, and `descParts.join("，")`.
- **Living docs (`docs/ui-standard.md`, `README.md`, `README.zh-CN.md`):**
  - `docs/ui-standard.md` updates Section 12 and Section 13 to ban `U+00B7` separators across UI, architecture SVGs, decks, reports, notifications, Feishu cards, and CLI output, referencing `src/code-hygiene.test.ts` and `scripts/middle-dot-guard.ts`.
  - `README.md` and `README.zh-CN.md` replace `&nbsp;·&nbsp;` in the top navigation bar with `&nbsp;&nbsp;&nbsp;` and replace ` · ` in the provider legal links with `, ` (EN) and `、` (ZH).

### 6. Deletions

The implementation PR deletes all superseded paths and strings so old and new formatting never coexist:

- Delete `GraphDelivery.header` (`2/2 steps · awaiting delivery`) from `src/web/work-status.ts` and its single-span rendering in `src/web/components/ActiveTab.tsx` and `src/web/components/TaskGraphDialog.tsx`.
- Delete the duplicated hardcoded report-header template in `src/web/test-utils.ts:200` and import `workerReportHeader`.
- Delete all 112 `U+00B7` characters from the 12 SVG files in `docs/screenshots/readme/`.
- Delete all 48 `src/daemon/`, 24 `src/shared/`, 9 `src/web/`, 1 `src/vendors/pi/catalog.ts`, and 22 `README*.md` middle-dot separators, plus the outdated `·` examples in `docs/ui-standard.md:250-251`.

### 7. Skeleton files

Files created or updated in the planning step:

- `docs/no-middle-dot-separator-design.md`: Design specification, full `U+00B7` audit, candidate comparison, replacement rules, and verification plan.
- `docs/README.md`: Indexes `docs/no-middle-dot-separator-design.md` under Standards.
- `scripts/middle-dot-guard.ts`: Compiling TypeScript skeleton exporting `findMiddleDotsInSource`, `findMiddleDotsInSvg`, `validateSvgWellFormedness`, `findMiddleDotsInMarkdown`, `scanRepoForMiddleDots`, and `formatMiddleDotViolations`.
- `src/code-hygiene.test.ts`: Adds the always-run repository middle-dot guard test calling `scanRepoForMiddleDots` and `formatMiddleDotViolations`.
- `src/no-middle-dot-separator.acceptance.test.ts`: Node acceptance and regression test suite verifying the guard module, SVG structure, daemon/Feishu/CLI/shared/prompt/README outputs, legacy SQLite compatibility, malformed inputs, 1-month volume, and negative controls.
- `src/web/no-middle-dot-ui.acceptance.test.tsx`: Web UI acceptance and regression test suite verifying `ActiveTab`, `TaskGraphDialog`, `AppApprovalCardView`, `SandboxApprovalCard`, `notify.ts`, `selectors.ts`, and `WeakMap` reference stability.

Files modified in the implementation step:

- `scripts/middle-dot-guard.ts`: Implements AST, SVG, Markdown, and repository scanning logic.
- `docs/ui-standard.md`, `README.md`, `README.zh-CN.md`: Updates typography rules and removes README middle dots.
- `docs/screenshots/readme/*.svg` (12 files): Removes all 112 middle dots while keeping balanced XML and non-overlapping layout.
- `src/web/work-status.ts`, `src/web/components/ActiveTab.tsx`, `src/web/components/TaskGraphDialog.tsx`, `src/web/components/AppApprovalCard.tsx`, `src/web/components/SandboxApprovalCard.tsx`, `src/web/notify.ts`, `src/web/selectors.ts`, `src/web/test-utils.ts`: Updates UI layout, notification formatting, and legacy header handling.
- `src/shared/{app-approval,feishu,hub-caps,pending-asks,pm-agenda,pm-watch,reminders,sandbox-approval,worker}.ts`, `src/vendors/pi/catalog.ts`, `src/daemon/prompt.ts`, `src/daemon/feishu/{cards,model-picker,scopes}.ts`, `src/daemon/ledger/{hub-commands,schedule-runs,schedules,takeover,task-graph-handoff,turn-background-waits,worker-search,worker-state}.ts`, `src/daemon/ledger/task-graphs/{delivery,lifecycle,step-agent-label,text}.ts`, `src/daemon/ledger/workers/{queries,timers}.ts`: Removes all middle-dot concatenation and adds read-only legacy report-header unwrapping.
- Existing unit, e2e, and snapshot tests (`src/vendors/__snapshots__/migration-snapshot.test.ts.snap` and related `*.test.ts` / `*.test.tsx` files): Updates assertions to the new non-middle-dot format.

### 8. Verification plan

#### Acceptance scenarios

Every user requirement and settled rule maps to runnable tests in `src/no-middle-dot-separator.acceptance.test.ts`, `src/web/no-middle-dot-ui.acceptance.test.tsx`, and `src/code-hygiene.test.ts`:

1. **Two consecutive turns in the same conversation (A1, prompt-cache scenario).**
   - First: Start a PM session with an active Task Graph and send Turn 1 so the PM receives the initial `【清单 v1，HH:MM】` snapshot suffix.
   - Next: Finish a step or keep the agenda unchanged and send Turn 2 in the same session.
   - Expected: Both the Turn 1 snapshot suffix and Turn 2 delta or unchanged suffix contain zero `U+00B7` characters, the system prompt stays unchanged across both turns, the suffix is appended only to the end of the outgoing turn, and comparable real-session runs confirm no `TokenUsage.cacheRead` regression.
2. **A restart in the middle of the operation (A2).**
   - First: A pre-upgrade SQLite ledger holds a Worker report message starting with legacy `【Worker #7 · 修 X 的汇报】\n\n...` and a persisted `pm_agenda_cursors` row whose `lines_json` contains legacy `·`-formatted agenda lines.
   - Next: Restart the daemon on the upgraded code and trigger a PM wakeup plus a Worker takeover / search / web snapshot read.
   - Expected: `unwrapWorkerReportText` and `extractWorkerReportBody` cleanly strip the legacy header, `nextAgendaFooter` diffs old cursor lines against new comma-formatted lines into a clean `U+00B7`-free footer without crashing, and no new `U+00B7` text is written.
3. **A state or configuration change while work or a notice waits in a queue (A3, W1, W2).**
   - First: A Task Graph step is queued behind another graph holding slot `real-env`, and a second graph finishes all steps so it waits for delivery; meanwhile an approval card (`AppApprovalCard` or `SandboxApprovalCard`) waits on a remote device.
   - Next: Another step joins the slot queue, or the graph transitions to ready-to-finish, or the user approves/denies the pending card.
   - Expected: `ActiveTab`, `TaskGraphDialog`, `GraphSlotQueueRows`, and approval cards update immediately using spaced elements (`2/2 steps` + `Awaiting delivery`, `Queued for real-env, behind #1 review-real and 2 more`, separate device and Worker spans) with zero `U+00B7` characters and stable idempotent `clientId` submission.
4. **Existing rules and `REVIEW.md` boundaries from `origin/main` (A4, A5, R1–R5, WR1–WR2).**
   - Every matching rule in `origin/main:REVIEW.md`:
     - *Async work stops touching the ledger after shutdown starts*: No new async handlers, timers, or I/O paths are introduced.
     - *Restart recovery finishes what the last run left*: `pm_agenda_cursors` self-heals via normal diffing and `unwrapWorkerReportText` decodes legacy rows (tested in A2).
     - *Database transactions stay synchronous*: Pure string changes only; zero async calls or I/O inside `db.transaction`.
     - *Growing data has a cap in limits.ts*: Replacement text is equal or shorter; no new growing state or caches.
     - *Front-end selectors return stable references*: `graphDeliveryOf`, `graphSlotQueueOf`, and `pmWorkerIndexOf` keep `WeakMap` stability (tested in WR1 and `src/web/selectors-cache.test.ts`).
     - *Stale in-flight queries never overwrite fresh mutations*: No changes to React Query cache writes or daemon lanes.
     - *Interface changes come with a real-browser render*: Every touched web surface (cards, dialogs, work panel, settings, empty/error/hover states, top bar quota popover) and all 12 SVGs are rendered and screenshotted in real Chromium at desktop and `390px`.
     - *A rewrite keeps what the old code guaranteed*: Preserves `WeakMap` memoization, `390px` wrapping, `aria-label` text, and legacy report-body extraction (tested in W1–W6, WR1–WR2).
     - *Feishu code goes through transport.ts*: Only card/summary/preset strings change; no new SDK imports.
     - *Tests wait for events, not for time*: All new tests are pure/event-driven with zero sleeps or wall-clock duration checks.
     - *Persisted fields have a reader and dual retention bounds*: No schema changes; legacy report headers stay readable via `unwrapWorkerReportText` and `isWorkerReportHeader`.
     - *Detached child processes and temp dirs stay inside the session boundary*: `scripts/middle-dot-guard.ts` spawns zero child processes and creates zero temp directories.
     - *Text shipped to agents holds in any project*: Only punctuation changes; `src/prompt-portability.test.ts` remains green.
     - *Planned acceptance scenarios cover every requirement and pass real tests*: Every scenario here maps to a runnable test and real-environment evidence plan below.
     - *A result is matched to its request by an id both carry*: `AppApprovalCard` and `SandboxApprovalCard` keep `clientId` deduplication unchanged (tested in WR2).
     - *PM-owned queues and background jobs handle archive, unarchive, and owner teardown*: No queue/archive logic changes.
     - *Ledger state invariants hold across every transition and reader path*: `isWorkerReportHeader` and `unwrapWorkerReportText` centralize report-header matching across all four readers.
     - *A guard detects changes to the behavior it protects*: Negative-control tests (A11, A12) inject literal `·`, `\u00b7`, `&middot;`, `&#183;`, `&#xb7;`, and broken SVG XML into fixture inputs and assert that `scripts/middle-dot-guard.ts` rejects every one.
     - *Instance settings reach the process that uses them*: `README*.md` edits touch only nav and legal link separators, never install commands or env vars (`src/user-docs-consistency.test.ts` remains green).
5. **Reopening a closed view after cached data becomes stale (W3).**
   - First: Open `TaskGraphDialog` for an active graph with a slot-queued step, close it, then mutate the graph snapshot so all steps complete (awaiting delivery).
   - Next: Reopen `TaskGraphDialog` with the updated graph (and also while a slow refresh is pending on cached data).
   - Expected: Both the cached view before refresh settles and the refreshed view show zero `U+00B7` text, and reopening renders `2/2 steps` and `Awaiting delivery` cleanly.
6. **Large data volume sized for one month of continuous use (A6).**
   - First: Build a one-month `PmAgenda` fixture (bounded caps over 300 finished Workers, 30,000 messages, 50,000 step logs / maximal active graphs and outside items) and run `formatPmAgenda` + `nextAgendaFooter`, plus run `scanRepoForMiddleDots` across the full repository.
   - Next: Inspect every emitted line and violation result.
   - Expected: Zero `U+00B7` characters appear in any line, output stays within `PM_AGENDA_GRAPHS_MAX` and `PM_AGENDA_STEP_LINES_MAX`, and the full repo scan completes cleanly.
7. **Malformed or dirty data (A7, A12).**
   - First: Feed unclosed/mismatched XML tags, unescaped `&`, and missing `viewBox` into `validateSvgWellFormedness`; feed syntactically broken TypeScript into `findMiddleDotsInSource`; feed empty/unformatted/legacy-`·` Worker reports into `unwrapWorkerReportText` and `isWorkerReportHeader`; feed third-party vendor quota errors containing `·` (`"You've hit your 5-hour limit · resets 7:10pm (Asia/Shanghai)"`) into `parseObservedQuotaFromError` / `userBlockerKindOfFailure`.
   - Next: Run each validator and parser.
   - Expected: `validateSvgWellFormedness` reports every structural SVG defect; `findMiddleDotsInSource` throws a clear parse error instead of silently passing; `unwrapWorkerReportText` handles legacy and malformed reports safely; third-party vendor error parsers continue recognizing verbatim external error strings (R1).
8. **Cross-vendor coverage and prompt-cache preservation (A8, A9).**
   - First: Inspect all eight registered vendors in `src/vendors/registry.ts`, `src/vendors/pi/catalog.ts`, `src/daemon/prompt.ts`, and `src/shared/pm-agenda.ts`.
   - Next: Verify every vendor's catalog output, PM prompt, and Worker handoff contains zero `U+00B7`, and run real-session before (`main`) vs after (branch) two-turn `TokenUsage.cacheRead` comparisons for every affected vendor under comparable model and warm-up conditions.
   - Expected: Zero `U+00B7` across all eight vendors, and real-session `TokenUsage.cacheRead` shows no regression on Turn 2 for every affected vendor.
9. **Cross-platform coverage (A10).**
   - First: Run `scripts/middle-dot-guard.ts` with both POSIX and Windows-style path normalization and inspect `src/web/notify.ts`, `src/shared/reminders.ts`, and `apps/windows/crates/fusa-desktop/src/lib.rs`.
   - Next: Verify path normalization, notification titles, and native desktop assets produce zero `U+00B7` across macOS, Windows, and Linux.
   - Expected: Uniform `U+00B7`-free output and POSIX-normalized violation paths on all three operating systems.
10. **Cross-entry-point and layout coverage (A8, A9, W1–W6).**
    - First: Render web workbench screens (`ActiveTab`, `TaskGraphDialog`, `AppApprovalCard`, `SandboxApprovalCard`, `SettingsDialog`, `QuotaPopover`, empty/error/hover states) at desktop (`1440x900`) and narrow mobile (`390x844`), format Feishu cards and model pickers (`cards.ts`, `model-picker.ts`, `scopes.ts`, `shared/feishu.ts`), format `hub` CLI responses (`status`, `models`, `caps`, `ask list/show`, `schedule list/show`, `graph show`, `worker list/show/search`, `watch list`), and format multi-computer notifications (`notify.ts`, `reminders.ts`).
    - Next: Inspect every rendered DOM subtree, SVG render, and formatted text payload.
    - Expected: Zero `U+00B7` across wide web, `390px` mobile web, Feishu cards, `hub` CLI, multi-computer notifications, and all 12 SVGs, with no clipping, truncation, or overlap.

#### Real-environment and real-CLI verification

- **Web flows (isolated local Bellwood + Playwright).** Start a real Bellwood daemon in a throwaway temporary data directory and capture start-to-finish Playwright screenshot sequences (or H.264 MP4 recording) at both desktop (`1440x900`) and narrow (`390x844`) viewports before and after the change for every affected surface: Work panel `Active` tab (ready-to-finish delivery header and slot queue rows), `TaskGraphDialog`, `AppApprovalCard`, `SandboxApprovalCard`, `SettingsDialog` subpages, `QuotaPopover` (hover and open states), empty states, and error states. Confirm zero `dot-joined` violations in live DOM.
- **Architecture SVG verification (headless Chromium).** Load all 12 SVG files under `docs/screenshots/readme/` in headless Chromium, check DOM XML parsing (`parsererror` absent), measure text bounding boxes against enclosing `<rect>` containers to verify zero text overflow, overlap, or clipping, and capture before/after PNG renders of representative light/dark EN/ZH diagrams.
- **Prompt-cache preservation (hard gate).** Because `src/daemon/prompt.ts` and `src/shared/pm-agenda.ts` (`deliverySuffix`) are modified, run comparable two-turn real sessions before (`main`) and after (branch) for every affected vendor (same vendor, same model, comparable warm-up) locally with isolated vendor config or on the resident testbed, extracting `TokenUsage.cacheRead` from driver telemetry. If any affected vendor cannot run locally or on the testbed, mark that vendor `not verified` and escalate via a Project Manager decision card before merge; any measured `TokenUsage.cacheRead` regression blocks merge unconditionally.
- **Feishu, multi-computer mesh, and desktop app flows.** Verify Feishu card rendering (`renderAskCard`, `renderRouterItem`, `renderChatPolicyCard`, `renderRouterSettingsCard`) and multi-computer mesh notifications on the resident testbed when available; if unavailable locally, record the exact scenario, reason, and `not verified`.
- **Local load.** Run at most one local real-environment verification or review session at a time.

#### Commands and visual checks

- Targeted acceptance and hygiene suites (planning baseline and post-implementation):
  - `pnpm typecheck`
  - `pnpm exec vitest run src/code-hygiene.test.ts src/no-middle-dot-separator.acceptance.test.ts src/web/no-middle-dot-ui.acceptance.test.tsx src/docs-guard.test.ts src/user-docs-consistency.test.ts`
- Full local gate after implementation edits are final (never run `pnpm test:related` locally; full regression runs on cloud 4-shard CI after pushing the branch):
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm exec vitest run <directly added or modified target test files>`
  - `pnpm verify`
- Cloud regression after push:
  - Push the branch and wait for cloud 4-shard CI checks (`node scripts/wait-checks.ts <PR>`).
- Visual checks during implementation and real-environment review:
  - Playwright start-to-finish screenshot sequence or MP4 on isolated Bellwood instance (desktop `1440x900` and mobile `390x844`, resting/hover/empty/error/popover/card/dialog states, before vs after).
  - Headless Chromium SVG XML parse, bounding-box overlap check, and PNG renders of all 12 `docs/screenshots/readme/*.svg` diagrams.
  - Real-session `TokenUsage.cacheRead` before vs after table for affected vendors.
