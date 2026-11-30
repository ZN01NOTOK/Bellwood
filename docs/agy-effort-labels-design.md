# Antigravity effort display labels

> Snapshot: 2026-11-30 (commit `87087eae`)

## Plan review and decisions

### Files to review

- [Design](agy-effort-labels-design.md): End-to-end trace of Antigravity effort display labels, real `agy 1.5.20` measurements, comparison of three candidate designs, `REVIEW.md` rule mapping, and verification plan.
- [Documentation index](README.md): Adds `docs/agy-effort-labels-design.md` under Architecture and security.
- [Shared vendor catalog helpers](../src/shared/vendors.ts): Declares the compiling skeleton and contract for `completeModelCatalog` to merge bundled and dynamic `effortLabels` without dropping fallback keys.
- [Antigravity catalog parser](../src/vendors/agy/catalog.ts): Declares `AgyLabelTier` plus the compiling skeletons and contracts for `splitAgyLabelTier` and `matchesAgyEffortTier` so dynamic probes preserve upstream tier labels.
- [Node acceptance tests](../src/vendors/agy/effort-labels.acceptance.test.ts): Real-fixture acceptance and regression tests covering `parseAgyModels`, bundled fallback, Feishu pickers, real SQLite ledger `hub models` and `hub worker show`, `normalizeEffortInput`, all seven other vendors, malformed data, restart recovery, and one-month scale.
- [Web acceptance tests](../src/web/agy-effort-labels.acceptance.test.tsx): Real-component jsdom acceptance and regression tests covering `AgentRows`, `formatModelSummary`, `RouterModelPicker`, `workerPickRows`, `workerPickFromArgs`, `workerPickLabels`, `describePersonaChange`, and unchanged Claude Code and Codex labels.

### Project Manager plan review

Before implementation starts, verify these three criteria:

1. The design traces the bug from first principles across both the bundled spec (`src/vendors/agy/spec.ts`) and dynamic discovery (`src/vendors/agy/catalog.ts`), and shows why fixing both boundaries plus catalog completion eliminates the root cause.
2. Every quoted user requirement in Section 1 maps to concrete acceptance scenarios in Section 8, and every user story pairs a runnable acceptance test with a screenshot-guided real-environment walkthrough.
3. Section 3 compares three structurally distinct candidates (preserving upstream labels from `agy models` plus aligned fallback, probing `agy acp` `thought_level`, and patching only `spec.ts`), cites measured `agy 1.5.20` evidence, enforces clean canonical-key versus display-label type boundaries, and verifies every Section 8 category using real fixtures without empty casts.

### Decisions needed

None. Aligning Antigravity's `xhigh` display label from `Extra` to `XHigh` directly fulfills the user's explicit request and matches Antigravity's own model list output. It changes no storage format, no wire key (`xhigh`), no layout structure, and no other vendor's labels, so no user decision card is required.

## 1. User goal

Verbatim user request from side chat `#2098`:

> 「为什么我们app里面neon显示的是extra，但是反重力里面是xhigh」

Core goal and constraints from the task brief:

> 「让 Bellwood 中 Antigravity 各思考程度（包含 xhigh -> XHigh）在网页设置、Router 模型选择器、飞书选型卡片、hub models 输出与动态目录探测/兜底目录中统一与原厂显示名保持一致，且不影响其余 7 家厂商的既有思考程度显示名、normalizeEffortInput 反向解析与旧存储值兼容，不破坏任何提示词缓存。」

Bellwood must display Antigravity's upstream effort labels (including `XHigh` for `xhigh`) consistently across PM settings, the New PM dialog, the Router model picker, Feishu settings cards, `hub models`, and worker summaries, while keeping canonical effort keys (`xhigh`) on the wire and in SQLite and leaving the other seven vendors untouched.

### User stories

This change modifies only the Antigravity effort label text inside existing controls (`Extra` becomes `XHigh`, and future upstream tier labels flow through automatically). It adds no new screen, button, dialog, or layout chrome, so no separate wireframe redesign is needed; the before/after text mapping is tabulated below and visual rendering will be checked in Playwright during real-environment review.

| Control | Before (current `main`) | After (with fix) | Stored / wire key |
| --- | --- | --- | --- |
| PM Info summary (`InfoTab.tsx`) | `Gemini 4 Neon Extra` | `Gemini 4 Neon XHigh` | `xhigh` |
| PM settings / New PM Effort dropdown (`AgentRows.tsx`) | `Default`, `Low`, `Medium`, `High`, `Extra` | `Default`, `Low`, `Medium`, `High`, `XHigh` | `xhigh` |
| Router model picker collapsed value, tooltip, and dropdown (`RouterModelPicker.tsx`) | `Extra` | `XHigh` | `xhigh` |
| Feishu PM and Router model cards (`model-picker.ts`) | option `Extra`, summary `**Extra**` | option `XHigh`, summary `**XHigh**` | `xhigh` |
| `hub models --vendor agy` (`hub-commands.ts`) | `xhigh（Extra）` | `xhigh（XHigh）` | `xhigh` |
| Composer `/worker agy gemini-4-neon` menu and chip (`worker-pick.ts`) | `Extra` | `XHigh` | `xhigh` |

#### Story 1: Checking Antigravity effort in PM settings without saving

1. **First seeing the entry point.** The user opens a Project Manager running on Antigravity and clicks the **Info** tab. The **Model** summary row reads `Gemini 4 Neon XHigh`, which immediately shows the active model and effort level before the user clicks into the editor.
2. **Opening out of curiosity and leaving.** The user clicks the **Model** row to inspect the **Provider**, **Model**, and **Effort** dropdowns. Opening the **Effort** dropdown shows `Default`, `Low`, `Medium`, `High`, and `XHigh`. The user presses Escape or clicks the back button without changing any option. No network mutation runs, the active chat stays open, and no extra change entry is written to History.

#### Story 2: Switching a Project Manager to Gemini 4 Neon XHigh alongside ongoing work

1. **Core task alongside ongoing work.** While another Worker runs in the right work panel, the user opens **Info** then **Model**, picks `Antigravity`, picks `Gemini 4 Neon`, selects `XHigh` in the **Effort** dropdown, and clicks **Save**. The button disables briefly during `PUT /api/pms/:id/persona`, the saved setting stores `effort: "xhigh"` in SQLite, and the conversation records the persona change note with `XHigh`.
2. **Closing and returning.** After clicking **Save**, the Save and Cancel bar hides automatically. Navigating back to **Info** shows `Gemini 4 Neon XHigh`; switching back to the **Active** tab or reloading the page keeps the user in the same workspace with `Gemini 4 Neon XHigh` intact.

#### Story 3: Choosing Antigravity XHigh in the Router model picker

1. **First seeing the entry point.** On the Router workbench, the top-bar model trigger button displays `Antigravity` and `Gemini 4 Neon` (with tooltip `Antigravity Gemini 4 Neon, XHigh` when `xhigh` is active).
2. **Opening out of curiosity and leaving.** Clicking the trigger opens the **Router model** popover (or bottom drawer on touch phones). Clicking outside or pressing Escape closes the popover without sending `PUT /api/router/settings`, leaving the Router stream and composer untouched.
3. **Core task and exit.** Expanding **Model & effort**, selecting `Gemini 4 Neon` and `XHigh` updates the Router setting to canonical `effort: "xhigh"`. Collapsing or closing the popover returns focus to the Router page, and the collapsed **Model & effort** row displays `XHigh`.

#### Story 4: Selecting effort in Feishu cards and inspecting or dispatching via `hub`

1. **Feishu settings card.** Opening a PM or Router settings card in Feishu shows the **思考程度** select with option label `XHigh` (value `xhigh`) and summary text `**XHigh**`. Picking `XHigh` saves canonical `xhigh`.
2. **`hub` CLI.** Running `hub models --vendor agy` lists `xhigh（XHigh）` so an agent sees both the canonical key and the upstream display label. Passing either `--effort xhigh` or `--effort XHigh` to `hub worker start` or `hub dispatch worker-start` normalizes to canonical `xhigh`.

## 2. Current state and history

### Original structure and history

Effort display labels evolved across three commits:

1. **Initial Antigravity catalog parsing (`src/vendors/agy/catalog.ts`, `docs/model-catalog.md` deleted in `3437df1f`).** Because `agy --output-format json models` encodes effort in both the ID (`gemini-4-argon-high`) and parenthetical label (`Gemini 4 Argon (High)`), `parseAgyModels` split the ID suffix and matched it against `splitLabelTier(fullLabel)`. At that time `ModelCatalog` had no `effortLabels` field, so `splitLabelTier` lowercased the parenthetical text (`m[2]!.trim().toLowerCase()`) purely for equality matching and threw away the original casing.
2. **Per-vendor display labels (`69f830d4`, PR #423).** Commit `69f830d4` added `effortLabels?: Readonly<Record<string, string>>` to `VendorModelsSpec` (`src/vendors/types.ts:45`) and `ModelCatalog` (`src/shared/vendors.ts:181`), plus `effortLabel()` and `normalizeEffortInput()`. Every UI, Feishu, and CLI caller was migrated to pass `(effort, vendor, catalog)` to `effortLabel()`. However, the commit made two mistakes for Antigravity:
   - It copied Claude Code's `effortLabels` verbatim into `src/vendors/agy/spec.ts:42` (`xhigh: "Extra"`), even though Antigravity shows `XHigh`.
   - It never updated `parseAgyModels` in `src/vendors/agy/catalog.ts` to extract upstream display labels from `agy --output-format json models`, so dynamic probes silently inherited the wrong bundled map via `...bundledModelCatalog("agy")`.
3. **Antigravity ACP driver migration (`4a3fdac6`, PR #501; `88e5bf7e`, PR #533).** Live sessions moved to `agy acp`, sending canonical `thought_level` values (`"low"`, `"medium"`, `"high"`, `"xhigh"`). Catalog discovery stayed on `agy --output-format json models`, leaving the display mismatch untouched.

The structure itself caused the regression to persist: `ModelCatalog.effortLabels` existed on the data contract, but `parseAgyModels` never populated it and `src/web/models.tsx:28` overwrote `effortLabels` wholesale when hydrating partial catalogs.

### Core concepts

| Concept / container | Owner (writers) | Readers | Same-lifecycle siblings and defects |
| --- | --- | --- | --- |
| Canonical effort key (`"low"`, `"medium"`, `"high"`, `"xhigh"`, ...) | Stored in SQLite `pms.effort`, `agent_sessions.effort`, `router_settings.effort`, `persona_changes`, `task_graph_nodes`; normalized at input boundaries by `normalizeEffortInput`. | Drivers (`acp-config.ts`, `agentLaunchArgs`), `checkEffort`, `checkModelEffort`, `effortLabel`. | Shared across all 8 vendors. Already correct for `agy` (`"xhigh"` is stored and sent to `agy acp`). |
| Static fallback `VendorModelsSpec.effortLabels` | Declared once per vendor in `src/vendors/<id>/spec.ts`. | `bundledModelCatalog`, `effortLabel`, `normalizeEffortInput`. | All 8 vendors share this contract. Defect: `src/vendors/agy/spec.ts:42` sets `xhigh: "Extra"` instead of `xhigh: "XHigh"`. |
| Dynamic `ModelCatalog.effortLabels` | Built by each vendor's `parse` function in `src/vendors/<id>/catalog.ts` and cached by `createModelCatalogs` (`src/daemon/driver/model-catalog.ts`). | `GET /api/models`, `src/web/models.tsx`, `AgentRows`, `InfoTab`, `WorkerDetail`, `RouterModelPicker`, `worker-pick`, `pm-persona`, `feishu/model-picker`, `hub-commands`, `persona.ts`, `worker-view.ts`. | Defect 1: `parseAgyModels` discards upstream parenthetical casing in `splitLabelTier` and never sets `effortLabels`. Defect 2: `src/web/models.tsx:28` (`complete`) replaces `bundled.effortLabels` wholesale instead of merging when a partial `catalog.effortLabels` arrives. |
| Reverse display-label parser `normalizeEffortInput` | Pure function in `src/shared/vendors.ts:257-284`. | `hub/args.ts`, `persona.ts`, `router.ts`, `task-graphs/spec.ts`, `workers/create.ts`, `worker-pick.ts`. | Already reads `{ ...SPECS[vendor].models.effortLabels, ...catalog?.effortLabels }`. Once `spec.ts` and `parseAgyModels` emit `XHigh`, `XHigh` and `xhigh` both normalize to `"xhigh"` without breaking case validation (`"LOW"` still rejected). |

### Verified evidence

1. `[Measured]` Real `agy 1.5.20` (`agy --output-format json models`, run on macOS 2026-11-30) returns 26 model entries under `command.data.models`, including `{"id":"gemini-4-neon-high","label":"Gemini 4 Neon (High)"}`, `{"id":"gemini-4-neon-xhigh","label":"Gemini 4 Neon (XHigh)"}`, `{"id":"gemini-4-neon-medium","label":"Gemini 4 Neon (Medium)"}`, `{"id":"gemini-4-neon-low","label":"Gemini 4 Neon (Low)"}`, `{"id":"gemini-4-hydrogen-xhigh","label":"Gemini 4 Hydrogen (XHigh)"}`, `{"id":"gpt-oss-120b-medium","label":"GPT-OSS 120B (Medium)"}`, and three untiered orchestrators (`gemini-pro-orchestrator-neon` labeled `Orchestrator (Neon)`, etc.).
2. `[Measured]` Real `agy 1.5.20` (`agy acp --sandbox=false`, `initialize` then `session/new`, run on macOS 2026-11-30 in a temporary `cwd` with the created session DB removed afterward) returns `id: "thought_level"` options `low` (`"Low"`), `medium` (`"Medium"`), `high` (`"High"`), and `xhigh` (`"Extra"`). This proves that `agy acp`'s internal `thought_level` option name disagrees with Antigravity's own app and `agy models` output (`XHigh`), so catalog discovery must NOT read effort display labels from `agy acp`.
3. `[Measured]` `src/vendors/agy/catalog.ts:47-50` defines `splitLabelTier` returning `tier: m[2]!.trim().toLowerCase()`, discarding `"XHigh"`, and line 98 returns `{ ...bundledModelCatalog("agy"), source: "vendor", efforts, models, defaultEfforts, defaultModel }` without setting `effortLabels`. Verified by reading `src/vendors/agy/catalog.ts`.
4. `[Measured]` `src/vendors/agy/spec.ts:42` defines `effortLabels: { low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max" }`, identical to `src/vendors/claude/spec.ts:34`. Verified via `read_file` and `git show 69f830d4`.
5. `[Measured]` All seven other vendors define distinct `effortLabels` in `src/vendors/*/spec.ts`: `claude` (`xhigh: "Extra"`), `codex` (`xhigh: "Extra high"`), `cursor` (`xhigh: "Extra High"`), `deepseek` (`off/low/high/max`), `kimi` (`xhigh: "Xhigh"`), `opencode` (`xhigh: "Xhigh"`), `pi` (`xhigh: "xhigh"`). Verified via `git grep effortLabels src/vendors/`.
6. `[Measured]` Every rendering and normalization caller across Web (`AgentRows.tsx:227,231`, `InfoTab.tsx:78`, `WorkerDetail.tsx:81`, `RouterModelPicker.tsx:103,134,156,169,416`, `pm-persona.ts:93`, `worker-pick.ts:82,113,122`), Feishu (`model-picker.ts:126,129,141,201,227,232`), Ledger/CLI (`hub-commands.ts:104,114`, `persona.ts:94,111,132`, `worker-view.ts:37`, `router.ts:585`, `task-graphs/spec.ts:271`, `workers/create.ts:78`, `hub/args.ts:250`) already goes through `effortLabel()` and `normalizeEffortInput()` in `src/shared/vendors.ts`. Verified via `git grep`.
7. `[Measured]` `src/web/models.tsx:27-29` computes `{ ...bundledModelCatalog(catalog.vendor), ...catalog }`, which replaces `effortLabels` wholesale instead of merging when a partial `catalog.effortLabels` object is returned over `/api/models`. Verified by reading `src/web/models.tsx`.
8. `[Measured]` `src/shared/vendors.ts:251-284` (`matchesEffortLabel` and `normalizeEffortInput`) already matches exact display labels (`"XHigh" === "XHigh"` -> `"xhigh"`) while keeping uppercase invalid keys (`"LOW"`) rejected. Verified by reading `src/shared/vendors.ts`.

## 3. Reference designs and approach comparison

### Reference designs

1. **Zed ACP client (`https://github.com/zed-industries/zed`).** Keeps wire option values distinct from UI display names, treats server-provided labels as authoritative when available, and falls back to static defaults only when a server omits display metadata.
2. **OpenRouter Models API (`https://openrouter.ai/docs/api-reference/list-available-models`).** Separates stable machine IDs from human display names returned by live catalog discovery, so downstream UIs update automatically when upstream providers rename models or tiers without migrating persisted IDs.
3. **Antigravity CLI (`agy --output-format json models`).** Exposes canonical suffixed IDs alongside exact parenthetical UI labels (`Gemini 4 Neon (XHigh)`), providing both the machine key (`xhigh`) and the official app display text (`XHigh`) in one read-only JSON command without opening a session.

### Candidate designs

| Dimension | Candidate A (Recommended, day-one design): Extract upstream tier labels in `parseAgyModels` + fix `agy/spec.ts` fallback to `XHigh` + merge `effortLabels` in shared `completeModelCatalog` | Candidate B: Probe `agy acp` `session/new` `configOptions` to read `thought_level` option names | Candidate C: Patch only `src/vendors/agy/spec.ts:42` (`xhigh: "XHigh"`) and keep `parseAgyModels` unchanged |
| --- | --- | --- | --- |
| Matches Antigravity app (`XHigh`) today | Yes, in both probed and bundled catalogs | No: real `agy 1.5.20` ACP returns `name: "Extra"` for `xhigh`, reproducing the bug | Yes for `xhigh` today only |
| Future upstream tier renames or new tiers (such as `X-High` or `Ultra`) | Preserved automatically from `agy models` without code edits | Depends on ACP server staying in sync with app UI (already out of sync on 1.5.20) | Broken: `splitLabelTier` still discards upstream casing and labels |
| Probe side effects and cost | Zero extra processes or DB writes; reuses existing `agy --output-format json models` | Spawns ACP server and creates a real conversation SQLite DB on every probe | Zero extra cost |
| Partial remote/mesh catalog safety | Guaranteed via shared `completeModelCatalog` merging `effortLabels` | Still needs `completeModelCatalog` | Still drops bundled fallback keys if a remote catalog omits them |
| Impact on other 7 vendors and prompt cache | Zero changes to other 7 vendors; zero prompt-cache impact | Adds ACP probe complexity only for `agy` | Zero changes to other 7 vendors |

**Recommendation.** Adopt Candidate A. It fixes both root causes (discarded upstream labels in `parseAgyModels` and the copied `Extra` fallback in `src/vendors/agy/spec.ts`), closes the partial-catalog overwrite hole in `src/web/models.tsx` through shared `completeModelCatalog`, and aligns all UI, Feishu, and CLI outputs from one source of truth.

### Extend existing concepts

Bellwood already has one unified concept for vendor effort display names: `ModelCatalog.effortLabels` (`src/shared/vendors.ts:181`), `VendorModelsSpec.effortLabels` (`src/vendors/types.ts:45`), `effortLabel()` (`src/shared/vendors.ts:241-249`), and `normalizeEffortInput()` (`src/shared/vendors.ts:257-284`). Candidate A extends this existing contract by populating `ModelCatalog.effortLabels` in `parseAgyModels` and merging it safely in `completeModelCatalog`. No parallel label table, store, or UI prop is introduced.

### Model boundaries

- **Canonical key versus display label.** Persisted fields (`pms.effort`, `agent_sessions.effort`, `router_settings.effort`), HTTP request bodies, Feishu select option values, and ACP `thought_level` RPC parameters always use canonical lowercase keys (`"low"`, `"medium"`, `"high"`, `"xhigh"`). Display labels (`"XHigh"`, `"Extra"`, `"Extra high"`) live only in `effortLabels` maps and rendering outputs.
- **Typed Antigravity tier split (`AgyLabelTier`).** `splitAgyLabelTier(label)` returns `{ readonly base: string; readonly key: string; readonly displayLabel: string } | null`, separating the comparison key from the preserved upstream display string at the type boundary.
- **Explicit tier matching (`matchesAgyEffortTier`).** Centralizes the rule that matches an ID suffix (`"xhigh"`) against an upstream parenthetical label (`"XHigh"`, `"X-High"`, `"Extra High"`) while rejecting mismatched tiers (`"high"` versus `"Low"`).
- **Shared catalog completion (`completeModelCatalog`).** Single pure boundary in `src/shared/vendors.ts` that hydrates bundled defaults and merges `effortLabels` (`{ ...bundled.effortLabels, ...catalog.effortLabels }`), keeping unknown vendors untouched.

### Design red flags

Screened against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module.** `splitAgyLabelTier` and `matchesAgyEffortTier` encapsulate parenthetical parsing, normalization, and mismatch rejection behind small pure functions; `completeModelCatalog` encapsulates bundled fallback and `effortLabels` merging behind one shared helper.
- **Information leakage.** Antigravity's parenthetical `(Tier)` parsing stays private to `src/vendors/agy/catalog.ts`; `src/shared/vendors.ts`, `src/web/`, `src/daemon/feishu/`, and `src/daemon/ledger/` stay completely vendor-agnostic (`src/shared/vendor-guard.test.ts`).
- **Temporal decomposition.** `parseAgyModels` extracts model IDs, base labels, model efforts, and `effortLabels` in one pass over the raw `agy models` list rather than running separate passes.
- **Pass-through method.** `src/web/models.tsx`'s local `complete` helper is deleted and replaced directly with `completeModelCatalog`.
- **Split ownership.** `src/vendors/agy/spec.ts` owns bundled fallback labels, `src/vendors/agy/catalog.ts` owns dynamic Antigravity label extraction, and `src/shared/vendors.ts` owns label lookup (`effortLabel`), normalization (`normalizeEffortInput`), and catalog merging (`completeModelCatalog`).
- **Two ways to do one task.** Every rendering path already calls `effortLabel(effort, vendor, catalog)`, and deleting private `splitLabelTier` plus local `complete` leaves one parsing path and one hydration path.
- **Importable internals.** Only the contracted helpers (`splitAgyLabelTier`, `matchesAgyEffortTier`, `completeModelCatalog`) are exported; normalization sub-helpers remain private.
- **Hand-synced list.** Known Antigravity efforts come from `spec.models.efforts` plus `ALL_EFFORTS` derived from `VENDOR_LIST`, and dynamic `effortLabels` derive directly from `agy --output-format json models`.

### Patch rationale and synthesis

None. Candidate A fixes the root cause in dynamic parsing, bundled fallback, and catalog hydration.

## 4. Performance and bounds

All four `AGENTS.md` cache and bounds rules hold with zero new unbounded structures:

1. **Invalidation.** `parseAgyModels` runs inside the existing `createModelCatalogs` cache (`src/daemon/driver/model-catalog.ts`), which already invalidates on `catalogWatchPaths` fingerprint changes (`settings.json`, OAuth token files) and retries failed probes after `MODEL_CATALOG_RETRY_MS`. `completeModelCatalog` is pure and stateless.
2. **Upper bounds.** Each discovered effort label is truncated to existing `MAX_CATALOG_LABEL_CHARS` (`80`, `src/shared/limits.ts`). `effortLabels` is bounded by the finite set of tier keys present in `tiers` (at most `ALL_EFFORTS.length`, currently 11 keys), and models remain capped at `MAX_CATALOG_MODELS` (`50`). Under one-month volume (300 finished Workers, 30,000 messages, 50,000 step logs), memory overhead per catalog is a single flat map of at most 11 short strings.
3. **Stable front-end references.** `completeModelCatalog` runs only inside `parseCatalogs` when React Query fetches `/api/models` (`src/web/models.tsx:31-33`), preserving identical object references between renders so `memo` boundaries in `RouterModelPicker`, `AgentRows`, and `workerPickRows` (`WeakMap` cache) remain intact.
4. **Measured verification.** Unit scale tests exercise 300 models and 300 workers in `src/vendors/agy/effort-labels.acceptance.test.ts` without memory growth or mutation.

New `src/shared/limits.ts` constants: None. Existing `MAX_CATALOG_LABEL_CHARS` and `MAX_CATALOG_MODELS` already bound all catalog strings and entries.

## 5. Cross-vendor and cross-platform unification

- **All eight registered vendors (`claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`).** Every vendor declares static fallback `effortLabels` in `src/vendors/<vendor>/spec.ts` and can optionally return dynamic `effortLabels` from `src/vendors/<vendor>/catalog.ts`. `effortLabel()`, `normalizeEffortInput()`, and `completeModelCatalog()` in `src/shared/vendors.ts` handle all eight vendors uniformly without vendor-specific branches (`src/shared/vendor-guard.test.ts`).
- **Cross-platform (`macOS`, `Windows`, `Linux`).** `queryAgyModels` spawns `agy` through `spawnOwnedProcess` (`src/daemon/platform/index.ts`), and `parseAgyModels`, `completeModelCatalog`, `effortLabel`, and `normalizeEffortInput` are pure platform-independent TypeScript functions that produce identical output on macOS, Windows, and Linux.
- **Single file for a future vendor.** A new vendor declares its effort display labels in `src/vendors/<vendor>/spec.ts` (`models.effortLabels`) and only needs to set `effortLabels` in `src/vendors/<vendor>/catalog.ts` if its live model probe reports dynamic tier display names.

## 6. Deletions

Delete or replace these superseded items in the implementation PR so old and new paths never coexist:

- Private `splitLabelTier` in `src/vendors/agy/catalog.ts:47-50` (replaced by `splitAgyLabelTier` and `matchesAgyEffortTier`).
- Local `complete` helper in `src/web/models.tsx:27-29` (replaced by shared `completeModelCatalog` from `src/shared/vendors.ts`).
- Superseded `"Extra"` fallback value in `src/vendors/agy/spec.ts:42` and legacy PR #423 test assertions that hardcoded `"Extra"` for `agy` (`src/shared/vendors.test.ts:244,258-259`, `src/shared/agy-effort.test.ts:127`, `src/daemon/feishu/model-picker.test.ts:46-47`, `src/daemon/ledger/worker-view.test.ts:391`, `src/daemon/ledger/workers.test.ts:358`, `src/hub/cli.test.ts:230,1517`, `src/web/m2.test.tsx:353,363`).

## 7. Skeleton files

- `src/shared/vendors.ts`: Adds the exported compiling skeleton and contract for `completeModelCatalog`.
- `src/vendors/agy/catalog.ts`: Adds module invariant, `AgyLabelTier`, and exported compiling skeletons and contracts for `splitAgyLabelTier` and `matchesAgyEffortTier`.
- `src/vendors/agy/effort-labels.acceptance.test.ts`: Real-fixture Node acceptance and regression suite covering dynamic `agy` catalog probing, bundled fallback, Feishu pickers, real SQLite ledger `hub models` and `hub worker show`, `normalizeEffortInput`, all seven other vendors, malformed data, restart recovery, and scale.
- `src/web/agy-effort-labels.acceptance.test.tsx`: Real-component jsdom acceptance and regression suite covering `AgentRows`, `formatModelSummary`, `RouterModelPicker`, composer `/worker` pickers, persona change summaries, stale-view revalidation, and unchanged Claude Code and Codex labels.

## 8. Verification plan

### User story coverage

| Story | Runnable acceptance test | Real-environment screenshot-guided walkthrough |
| --- | --- | --- |
| Story 1 (Inspect PM Info and Effort dropdown without saving) | `src/web/agy-effort-labels.acceptance.test.tsx` (`W1`) | Isolated Bellwood + Playwright: open an Antigravity PM's **Info** tab, confirm `Gemini 4 Neon XHigh`, open **Model** then **Effort** dropdown, leave without saving, verify zero side effects. |
| Story 2 (Switch PM to Gemini 4 Neon XHigh alongside ongoing work) | `src/web/agy-effort-labels.acceptance.test.tsx` (`W1`, `W3`) and `src/vendors/agy/effort-labels.acceptance.test.ts` (`S4`) | Isolated Bellwood + Playwright (wide desktop and `390px` mobile): change PM to Antigravity `Gemini 4 Neon` + `XHigh`, save, confirm Info summary and conversation note show `XHigh`, reload page, and run two turns. |
| Story 3 (Router model picker with Antigravity XHigh) | `src/web/agy-effort-labels.acceptance.test.tsx` (`W2`) | Isolated Bellwood + Playwright (wide desktop and `390px` mobile): open Router model picker, inspect without saving and close, then reopen, pick Antigravity `Gemini 4 Neon` + `XHigh`, verify collapsed label, tooltip, and persistence. |
| Story 4 (Feishu cards and `hub` CLI) | `src/vendors/agy/effort-labels.acceptance.test.ts` (`S3`, `S4`, `S5`) | Run `hub models --vendor agy` and `hub worker start --vendor agy --effort XHigh` in isolated instance (plus Feishu card check on resident test bench if available; otherwise record `not verified` for live Feishu transport). |

### Acceptance scenarios

#### S1. Antigravity dynamic catalog probe preserves upstream display labels (maps to user quote and dynamic catalog requirement)

- **First:** Pass real `agy 1.5.20` `agy --output-format json models` JSON (26 entries including `gemini-4-neon-xhigh` / `Gemini 4 Neon (XHigh)` and `gemini-4-hydrogen-xhigh` / `Gemini 4 Hydrogen (XHigh)`), plus custom upstream variants (`X-High`, `Extra High`, and `Ultra`), into `splitAgyLabelTier`, `matchesAgyEffortTier`, and `parseAgyModels`.
- **Next:** Inspect the parsed `ModelCatalog.effortLabels` and call `effortLabel()` for every discovered tier.
- **User sees:** `catalog.effortLabels.xhigh` is `"XHigh"` (and preserves `"X-High"`, `"Extra High"`, or `"Ultra"` when upstream reports those labels), mismatched pairs such as `baz-high` with `Baz (Low)` stay untiered, and orchestrator aliases stay untiered.

#### S2. Antigravity bundled fallback and canonical wire keys (maps to fallback catalog and legacy compatibility requirements)

- **First:** Load `bundledModelCatalog("agy")` without any live CLI probe and also pass legacy stored values (`model: "gemini-4-neon-xhigh", effort: null` and `model: "gemini-4-neon", effort: "xhigh"`).
- **Next:** Call `effortLabel`, `splitModelEffort`, `agentLaunchArgs`, and `completeModelCatalog` with both full and partial `effortLabels`.
- **User sees:** `effortLabel("xhigh", "agy")` returns `"XHigh"` (never `"Extra"`), `completeModelCatalog` preserves bundled fallback keys when a partial catalog omits them while letting dynamic labels win, and wire keys remain canonical `"xhigh"`.

#### S3. Feishu PM and Router model selection cards (maps to Feishu consistency and category 10: cross-entry-point)

- **First:** Build Feishu PM and Router settings sections via `buildPmModelSection` and `buildRouterModelSection` using both bundled and dynamically probed Antigravity catalogs.
- **Next:** Inspect effort select options and summary markdown, then invoke `resolvePmModelEdit` and `resolveRouterModelEdit` selecting `"xhigh"`.
- **User sees:** Feishu effort options display `{ label: "XHigh", value: "xhigh" }`, summaries display `**XHigh**`, and edits persist canonical `"xhigh"`.

#### S4. Real SQLite ledger, `hub models`, `hub worker show`, and two consecutive turns (maps to `hub models`, legacy compatibility, and categories 1 and 3: two consecutive turns and config change while queued)

- **First:** Open a real SQLite ledger (`openTestDb()` + `createLedger`) with an Antigravity PM and project, plus a probed `agy 1.5.20` catalog.
- **Next:** Call `hub models --vendor agy`, create and edit a PM with `effort: "XHigh"`, start a Worker across two consecutive turns while changing PM effort between turns, and inspect `hub worker show` and legacy stored `gemini-4-neon-xhigh` rows.
- **User sees:** `hub models` reports `effortLabels.xhigh === "XHigh"` and renders `xhigh（XHigh）`, SQLite stores canonical `"xhigh"`, persona change notes and `hub worker show` display `XHigh`, and queued/consecutive turns continue with canonical `"xhigh"`.

#### S5. Reverse normalization with `normalizeEffortInput` and `hub` CLI args (maps to `normalizeEffortInput` requirement)

- **First:** Call `normalizeEffortInput` and `hub/args.ts` `effortOf` with `"xhigh"`, `"XHigh"`, dynamic upstream labels (`"X-High"`, `"Ultra"`), `vendor: null`, and invalid inputs (`"LOW"`, `"huge"`).
- **Next:** Check the returned values and `checkEffort` validation.
- **User sees:** `"xhigh"`, `"XHigh"`, and dynamic upstream labels normalize cleanly to their canonical effort keys for `agy` and `vendor: null`, while invalid inputs such as `"LOW"` and `"huge"` remain rejected.

#### S6. Remaining seven vendors and prompt-cache preservation (maps to 7-vendor non-regression and category 8: cross-vendor and prompt-cache impact)

- **First:** Evaluate `effortLabel`, `normalizeEffortInput`, and `bundledModelCatalog` across all eight entries of `AGENT_VENDORS`, and verify Claude Code and Codex in Web components (`W4`).
- **Next:** Assert exact unchanged labels for `claude` (`Extra`), `codex` (`Extra high`), `cursor` (`Extra High`), `deepseek` (`Off`, `Low`, `High`, `Max`), `kimi` (`Xhigh`), `opencode` (`Xhigh`), and `pi` (`xhigh`), and verify zero edits to system prompts, tool/MCP lists, or mid-session message history.
- **User sees:** All seven other vendors keep their exact existing labels and reverse-normalization behavior, and no vendor's prompt-cache prefix changes.

#### S7. Daemon restart mid-operation and stale web view reopen (categories 2 and 5: restart recovery and stale cached view)

- **First:** Populate `createModelCatalogs` with a probed Antigravity catalog and persist an Antigravity PM with `effort: "xhigh"` in SQLite; also render `RouterModelPicker` with stale cached catalogs.
- **Next:** Close and recreate `createModelCatalogs` and `createLedger` against the same database, and close/reopen `RouterModelPicker` while a fresh `PUT /api/router/settings` mutation completes ahead of a delayed `GET /api/models` response.
- **User sees:** Before the restarted daemon finishes re-probing `agy`, bundled fallback already displays `XHigh`; after re-probing, dynamic upstream labels load cleanly; reopening the web view never lets a stale response overwrite a fresh Router settings mutation.

#### S8. Malformed upstream data and one-month data volume (categories 6 and 7: dirty data and large volume)

- **First:** Feed `parseAgyModels` malformed entries (empty `()`, whitespace-only tier, 200-char tier label, mismatched `baz-high` with `Baz (Low)`, duplicate IDs, non-object rows) and a 300-model payload; also evaluate 300 finished-worker scale snapshots.
- **Next:** Run `parseAgyModels`, `completeModelCatalog`, and `effortLabel`.
- **User sees:** No uncaught throws, oversized tier labels truncate to `MAX_CATALOG_LABEL_CHARS`, models cap at `MAX_CATALOG_MODELS`, unknown vendors pass through unchanged, and 300-item evaluations stay bounded without mutating inputs.

#### S9. Cross-platform and cross-entry-point layout consistency (categories 9 and 10: macOS/Windows/Linux and wide/narrow/mobile/Feishu/CLI/mesh)

- **First:** Render `AgentRows`, `formatModelSummary`, `RouterModelPicker` (desktop `mobile={false}` and mobile `mobile={true}` Drawer), `workerPickRows`/`workerPickFromArgs`/`workerPickLabels`, and `describePersonaChange`, alongside `completeModelCatalog` simulating a partial catalog from a remote mesh peer.
- **Next:** Inspect rendered labels and emitted payloads across desktop, mobile, Feishu, `hub` CLI, and remote-device catalog hydration.
- **User sees:** Every entry point displays `"XHigh"` (or the dynamic upstream label) and writes canonical `"xhigh"`, with no middle-dot separators (`U+00B7`) and identical pure logic across macOS, Windows, and Linux.

#### S10. Existing `REVIEW.md` rules matching changed paths (category 4)

Every rule from `git show origin/main:REVIEW.md` whose `Trigger:` matches a planned file (`src/vendors/agy/spec.ts`, `src/web/models.tsx`, `**/*.test.ts`, `**/*.test.tsx`, `**`):

1. **Vendor launch arguments never widen the permission tier** (`src/vendors/*/spec.ts`): Only `models.effortLabels.xhigh` changes; launch flags, `ownSandboxOffArgs`, and `capabilities` stay untouched.
2. **Read-only Workers never reach a write-capable MCP tool** (`src/vendors/*/spec.ts`): `capabilities.readonly`, `isolation`, `readonlySecrets`, and tool lists stay untouched.
3. **Text shipped to agents holds in any project** (`src/vendors/*/spec.ts`): `"XHigh"` is an Antigravity tier label containing no repository-specific branch, tool, or host names.
4. **Stale in-flight queries never overwrite fresh mutations** (`src/web/**`): `src/web/models.tsx` keeps existing React Query cache behavior and only swaps `complete` for pure `completeModelCatalog`; `W2` exercises fresh Router mutation precedence.
5. **A rewrite keeps what the old code guaranteed** (`src/web/**`): `completeModelCatalog` preserves unknown-vendor passthrough and all existing `ModelCatalog` fields.
6. **A result is matched to its request by an id both carry** (`src/web/**`): No request-reply correlation code changes.
7. **Tests wait for events, not for time** (`**/*.test.ts`, `**/*.test.tsx`): All tests await promises or Testing Library queries with zero fixed sleeps or wall-clock assertions.
8. **A guard detects changes to the behavior it protects** (`**/*.test.ts`, `**/*.test.tsx`): New acceptance tests explicitly fail against `"Extra"` for `agy` and fail when `parseAgyModels` drops dynamic upstream labels.
9. **Planned acceptance scenarios cover every requirement and pass real tests** (`**`): All ten scenarios map to Section 1 and run against real databases, real `ModelCatalogs`, real Feishu builders, and real React components, with pre-implementation baseline recorded before implementation begins.

Note on review stamp: Because implementation edits `src/vendors/agy/spec.ts`, the PR requires a `bellwood/review` `success` stamp before squash-merge.

### Real-environment acceptance plan

1. **Isolated local Bellwood instance + Playwright (wide desktop and `390px` mobile):**
   - Start a real daemon in a temporary `AGENT_HUB_HOME` with real local `agy 1.5.20` available (read-only `agy --output-format json models` probe modifies no user config).
   - Capture a complete start-to-finish screenshot sequence or MP4 recording for Stories 1, 2, and 3: PM Info summary (`Gemini 4 Neon XHigh`), PM Model settings Effort dropdown (`XHigh`), New PM dialog Effort dropdown (`XHigh`), Router model picker popover (wide desktop) and drawer (`390px` narrow), and a no-op open-and-leave check.
   - Include screenshot-guided exploration: give the reviewer the starting workbench screen and goal ("configure an Antigravity Project Manager and Router to use Gemini 4 Neon at XHigh, and inspect without changing") without scripting clicks, recording where the controls are found and confirming `XHigh` fits cleanly without truncation.
2. **Real `agy 1.5.20` CLI verification:**
   - Verify live `agy --output-format json models` probe in the isolated daemon returns `effortLabels.xhigh === "XHigh"` and that starting a real `agy acp` turn with `effort: "xhigh"` succeeds and sends canonical `"xhigh"` to `thought_level`.
   - Prompt-cache gate: this change does not alter system prompts, tools, MCP lists, or session messages on any vendor; record that prompt-cache prefix inputs are unchanged (and verify `TokenUsage.cacheRead` on real `agy 1.5.20` if a live two-turn check runs).
3. **Feishu and multi-computer mesh:**
   - Run live Feishu settings card check and cross-computer catalog check on the resident test bench (`pnpm tester`) if available; otherwise record those live-transport portions as `not verified` with reason alongside the verified unit/ledger/web evidence.

### Commands and visual checks

- Targeted acceptance suites:
  - `pnpm exec vitest run src/vendors/agy/effort-labels.acceptance.test.ts`
  - `pnpm exec vitest run src/web/agy-effort-labels.acceptance.test.tsx`
- Targeted guard and contract suites:
  - `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts src/shared/vendor-guard.test.ts src/vendors/contract.test.ts src/no-middle-dot-separator.acceptance.test.ts`
- Final implementation local gate before push:
  - `pnpm lint`, `pnpm typecheck`, `pnpm test:related`, `pnpm verify`
- Visual checks during real-environment review:
  - Playwright screenshot sequence or MP4 recording of PM Info/Model settings, New PM dialog, and Router model picker on desktop and `390px` mobile viewports, plus real `agy 1.5.20` `hub models --vendor agy` output.
