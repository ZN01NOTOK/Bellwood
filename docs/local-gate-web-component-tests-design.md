# Fast local gate mapping for web component tests

> Snapshot: 2026-11-30 (commit `709457b8`)

## Plan review and decisions

### Files to review

- [docs/local-gate-web-component-tests-design.md](local-gate-web-component-tests-design.md): Root-cause audit of `scripts/local-gate-select.ts` against all 84 files in `src/web/components/`, four-candidate comparison, 12-PR budget analysis, and acceptance plan.
- [docs/README.md](README.md): Indexes `docs/local-gate-web-component-tests-design.md` under the Testing section.
- [scripts/local-gate-select.ts](../scripts/local-gate-select.ts): Extends `SelectionReasonKind` with `"web-upper-test"`, defines `StemTestMatch`, and adds compiling typed skeletons for `normalizeTestStem` and `matchStemTestFiles` without altering current runtime behavior.
- [scripts/local-gate-web-component-tests.acceptance.test.ts](../scripts/local-gate-web-component-tests.acceptance.test.ts): Runnable pre-implementation acceptance suite verifying scenarios W1 through W8 (failing before implementation) and unchanged regressions R1 and R2 (passing before and after implementation).
- [scripts/test-related.test.ts](../scripts/test-related.test.ts): Registers `scripts/local-gate-web-component-tests.acceptance.test.ts` alongside `scripts/fast-local-gate.acceptance.test.ts` in the source-scan guard exclusion list so the unchanged registration guard stays green.

### Project Manager plan review

- Every quoted requirement, site fact, hard constraint, and acceptance criterion in Section 1 maps to executable scenarios W1 through W8 in Section 8.
- Section 3 compares four structurally distinct designs (curated guards only, upper-stem matching only, test file relocation, and the recommended two-layer extension) and shows why extending `SelectionReasonKind` and `SCOPED_SOURCE_GUARDS` avoids a parallel selector or hand-synced component map.
- Section 8 covers all 10 required verification categories from `docs/plan-standard.md` and every rule in `git show origin/main:REVIEW.md` matching `scripts/**` and `**/*.test.ts`.
- All acceptance tests run against real tracked repository files, real `vitest.config.ts` projects, and `scripts/local-gate-historical-paths.json` with zero empty casts or `it.todo` placeholders.

### Decisions needed

One factual path discrepancy requires Project Manager confirmation before implementation (no user decision card is needed because this affects internal developer test-selection tooling only):

1. **Non-existent `src/web/TurnProgress.test.tsx` path in Acceptance Criterion 2.** On commit `709457b8` (and across the entire git history), `src/web/TurnProgress.test.tsx` does not exist. The real test files for `src/web/components/TurnProgress.tsx` are `src/web/components/TurnProgress.test.tsx` (co-located, 12 tests, 300 ms) and `src/web/turn-progress.test.ts` (upper-directory kebab-case, 3 tests, 10 ms), alongside `src/web/message-flow.test.tsx` (52 tests, 1.92 s).
   - **Option A (Recommended):** Keep `src/web/components/TurnProgress.test.tsx` and `src/web/turn-progress.test.ts` in place, make `pnpm test:related --dry-run` hit `src/web/components/TurnProgress.test.tsx`, `src/web/turn-progress.test.ts`, `src/web/message-flow.test.tsx`, and `src/web/turn-duration.test.tsx` when `src/web/components/TurnProgress.tsx` changes, and keep a synthetic `src/web/TurnProgress.test.tsx` fixture in acceptance test W2 to prove exact PascalCase upper-directory tests match automatically whenever present.
   - **Option B:** Move `src/web/components/TurnProgress.test.tsx` up to `src/web/TurnProgress.test.tsx` to match the literal path string. Not recommended because it creates gratuitous file churn and moves a co-located test away from its component.

Routine design choices recorded for Project Manager confirmation:

1. Scope upper-directory normalized-stem matching strictly to subdirectories under `src/web/` (`src/web/components/`, `src/web/mobile/`, `src/web/ui/`, `src/web/charts/`, `src/web/lib/`) rather than repository-wide, because parent-directory matching under `src/daemon/` produces four verified false positives on generic filenames (`prompt.ts`, `entry.ts`, `launch.ts`).
2. Add six narrowly scoped entries to `SCOPED_SOURCE_GUARDS` (`src/web/message-flow.test.tsx`, `src/web/m2.test.tsx`, `src/web/schedules.test.tsx`, `src/web/messages-layout.test.tsx`, `src/web/message-list-virtual.test.tsx`, and `src/web/turn-duration.test.tsx`) rather than adding the whole-app `src/web/App.test.tsx` umbrella to every component edit.

---

## 1. User goal

> 根治本地快门禁在改动 src/web/components/ 组件时漏选上层 src/web/ 同名与核心行为测试的盲区。
>
> 现场事实：
> 1. 2026-11-30 连续两个改动 src/web/components/Messages.tsx 的 PR 在本机 pnpm test:related 全绿后于云端 CI 4 分片落败：PR #546（709457b8）首轮遗漏 src/web/m2.test.tsx:537、次轮遗漏 src/web/schedules.test.tsx:254，多跑两轮修复与复审；PR #550（4683911c）遗漏 src/web/message-flow.test.tsx:83-85,165-174 导致云端 check (ubuntu 4/4) 失败。
> 2. 源码核实 scripts/local-gate-select.ts 的 selectFastLocalTests 仅匹配同目录同名并置测试（colocated-test）与 SCOPED_SOURCE_GUARDS，而 src/web/components/*.tsx 的同名测试（以 src/web/TurnProgress.test.tsx 对应 src/web/components/TurnProgress.tsx 为实证）及核心行为测试均位于上层 src/web/ 目录，导致修改这些组件时本地快门禁无法命中对应回归测试。
>
> 硬约束：
> 1. 严禁恢复重型传递依赖扇出图，必须严格守住 scripts/local-gate-select.ts 的 evaluateGateBudget 与 src/shared/limits.ts 规定的本机 1 至 2 分钟快门禁预算和文件数上限。
> 2. 不改变任何网页业务渲染逻辑，仅改进本地选测器、对应映射规则与测试守卫，并同步清理过时文档或注释。
> 3. 严禁在公开代码、注释、文档、提交说明或 PR 正文中使用中点分隔符（U+00B7）或外部参照产品名。
>
> 验收标准：
> 1. 方案阶段按 docs/plan-standard.md 交付设计文档、可编译骨架与修前必败验收测试。
> 2. 改动 src/web/components/Messages.tsx 时 pnpm test:related --dry-run 命中 src/web/m2.test.tsx、src/web/schedules.test.tsx、src/web/message-flow.test.tsx；改动 src/web/components/TurnProgress.tsx 时命中 src/web/TurnProgress.test.tsx 与 src/web/message-flow.test.tsx，并系统性解决同构的 src/web/components/ 上层同名测试映射盲区。
> 3. 复跑 12 个历史基准 PR 预算校验（evaluateGateBudget）达标，本机四步快门禁与云端 CI 全绿。

Close the local fast-gate selection blind spot for `src/web/components/` (and sibling `src/web/` subdirectories) so editing a web component selects both its matching same-directory or upper-directory `src/web/` stem tests and its core message or turn behavioral suites without reintroducing a transitive dependency graph or exceeding the 1 to 2 minute local gate budget.

---

## 2. Current state and history

### Original structure and history

1. **Transitive AST impact graph retired (`000f5b7a`, PR #535).** `docs/fast-local-gate-design.md` replaced the 2,372-line `scripts/related-graph*.ts` transitive AST selector (deleted alongside `docs/test-related-fanout-design.md`) with `scripts/local-gate-select.ts`. That change cut local gate runtimes on the 12 historical benchmark PRs from 3 to 8 minutes down to 45.26 s to 88.16 s (median 58.16 s) and capped local selection at `LOCAL_GATE_MAX_FILES_PER_PR = 60` files.
2. **Premise that broke on `src/web/`.** `selectFastLocalTests` (`scripts/local-gate-select.ts:243-247`) assumed that every production file's direct unit tests share the exact filename stem and exact directory (`<dir>/<stem>.test.ts` or `<dir>/<stem>.test.tsx`). That premise holds for `src/daemon/`, `src/shared/`, `src/hub/`, and `scripts/`, where modules and tests sit side by side in kebab-case. It breaks for `src/web/` in two structural ways:
   - **Layout and casing split.** React components in `src/web/components/` (84 files) and `src/web/mobile/` use PascalCase (`AgentStatus.tsx`, `WorkPanel.tsx`, `RouterTopBar.tsx`, `TurnProgress.tsx`, `MobileShell.tsx`), while 16 of their matching feature tests sit one directory up in `src/web/` in kebab-case (`src/web/agent-status.test.tsx`, `src/web/work-panel.test.tsx`, `src/web/router-topbar.test.tsx`, `src/web/turn-progress.test.ts`, `src/web/mobile-shell.test.tsx`). Even inside the same directory, two components use lowercase test stems (`src/web/components/Avatar.tsx` with `src/web/components/avatar.test.tsx`, and `src/web/mobile/settings/MobileSettings.tsx` with `src/web/mobile/settings/mobile-settings.test.tsx`), which exact case-sensitive matching misses on every OS because JavaScript `Set.has` is case-sensitive.
   - **Multi-component core message behavioral suites.** `src/web/components/Messages.tsx` has no same-stem test file anywhere in the repository. Its DOM contracts are asserted by `src/web/message-flow.test.tsx` (direct importer), `src/web/messages-layout.test.tsx` (direct importer), `src/web/message-list-virtual.test.tsx` (direct importer), `src/web/turn-duration.test.tsx` (direct importer), `src/web/m2.test.tsx` (mounts `App`), and `src/web/schedules.test.tsx` (mounts `App`).
3. **Consequences on 2026-11-30.** Two back-to-back PRs editing `src/web/components/Messages.tsx` passed local `pnpm test:related` and then failed in cloud CI 4-shard runs:
   - PR #546 (`709457b8`) missed `src/web/m2.test.tsx:537` on round 1 and `src/web/schedules.test.tsx:254` on round 2.
   - PR #550 (`4683911c`, implementation commit `176ec342`) edited `Messages.tsx`, `TurnProgress.tsx`, `ForwardReply.tsx`, and `turn-progress.ts`, and missed `src/web/message-flow.test.tsx:83-85,165-174` on `check (ubuntu 4/4)`.

### Core concepts

- **Write authority and runtime flow (`scripts/test-related.ts:225-270`, `scripts/local-gate-select.ts:228-259`).**
  1. `scripts/test-related.ts` lists changed files since `origin/main` via `listChangedFiles`, loads Vitest project specs via `loadVitestProjectSpecs`, lists tracked and untracked `*.test.{ts,tsx}` files, and delegates selection to `selectFastLocalTests`.
  2. `selectFastLocalTests` filters `allTestFiles` against active Vitest project globs (`available`), then walks each normalized changed path through five selection rules in one pass: `"changed-test"`, `"colocated-test"`, `"vendor-test"`, `"scoped-guard"`, and `"always-run-guard"`.
  3. `formatFastExplainLines` (`scripts/local-gate-select.ts:261-266`) prints every selected file with its causal `SelectionReason[]` list for `--dry-run --explain`.
- **Existing concepts sharing the same lifecycle.**
  - `SelectionReasonKind` (`scripts/local-gate-select.ts:97`) classifies every selection path in one discriminated union. Adding `"web-upper-test"` extends this union directly without introducing a parallel plan or reason container.
  - `SCOPED_SOURCE_GUARDS` (`scripts/local-gate-select.ts:35-95`) already maps non-same-stem `src/web/components/*.tsx` files to upper-directory behavioral suites: `src/web/motion.test.tsx` (`:72-74`, covering `Conversation.tsx` and `WorkerConversation.tsx`) and `src/web/charts.test.tsx` (`:76-86`, covering `Markdown.tsx`, `CodeBlock.tsx`, `ChartBlock.tsx`, and `src/web/charts/*`).
- **Missing concept.** A **normalized-stem matcher** that pairs PascalCase, camelCase, snake_case, and kebab-case stems in the same directory and (for subdirectories under `src/web/`) in the top-level `src/web/` directory, paired with curated `SCOPED_SOURCE_GUARDS` for the core message and turn behavioral suites.

```mermaid
flowchart LR
  A["Changed file"] --> B["changed-test"]
  A --> C["matchStemTestFiles"]
  C --> C1["same dir normalized stem (colocated-test)"]
  C --> C2["src/web subdirs to src/web root (web-upper-test)"]
  A --> D["src/vendors/<id>/* (vendor-test)"]
  A --> E["SCOPED_SOURCE_GUARDS (scoped-guard)"]
  F["ALWAYS_RUN_TESTS"] --> G["always-run-guard"]
  B --> H["FastLocalTestPlan"]
  C1 --> H
  C2 --> H
  D --> H
  E --> H
  G --> H
```

### Verified evidence

All findings below are `[Measured]` on commit `709457b8` (650 total Vitest specs, 23 `ALWAYS_RUN_TESTS`, macOS arm64, Node 24, `--maxWorkers=4`):

1. **Exact-case same-directory rule (`scripts/local-gate-select.ts:243-247`) `[Measured]`.** `selectFastLocalTests` computes `stem = file.slice(0, file.lastIndexOf("."))` and checks only `stem + ".test.ts"` and `stem + ".test.tsx"`. Running `selectFastLocalTests` on `["src/web/components/Messages.tsx"]` returns 30 files (23 `ALWAYS_RUN_TESTS` plus 7 static `SCOPED_SOURCE_GUARDS`) and zero behavioral message tests. Running on `["src/web/components/TurnProgress.tsx"]` returns 31 files (the same 30 plus `src/web/components/TurnProgress.test.tsx`) and omits `src/web/turn-progress.test.ts` and `src/web/message-flow.test.tsx`.
2. **Complete `src/web/` stem-mismatch inventory (`git ls-files src/web`) `[Measured]`.** Across 84 source files in `src/web/components/` and all other `src/web/` subdirectories:
   - **21** components have exact-case co-located tests (already matched).
   - **2** files have same-directory tests missed due to casing or hyphenation: `src/web/components/Avatar.tsx` (`src/web/components/avatar.test.tsx`) and `src/web/mobile/settings/MobileSettings.tsx` (`src/web/mobile/settings/mobile-settings.test.tsx`).
   - **15** subdirectory components match **16** upper-directory tests in `src/web/` under normalized-stem comparison (`lowercase` with `-` and `_` removed), with zero false positives:
     - `src/web/components/AgentStatus.tsx` -> `src/web/agent-status.test.tsx`
     - `src/web/components/BrowserSessions.tsx` -> `src/web/browser-sessions.test.ts`, `src/web/browser-sessions.test.tsx`
     - `src/web/components/CapabilitiesSettings.tsx` -> `src/web/capabilities-settings.test.tsx`
     - `src/web/components/Deliverables.tsx` -> `src/web/deliverables.test.tsx`
     - `src/web/components/FilePreview.tsx` -> `src/web/file-preview.test.tsx`
     - `src/web/components/ForwardReply.tsx` -> `src/web/forward-reply.test.ts`
     - `src/web/components/GraphDeliveryRow.tsx` -> `src/web/graph-delivery-row.test.tsx`
     - `src/web/components/Markdown.tsx` -> `src/web/markdown.test.tsx`
     - `src/web/components/ProjectList.tsx` -> `src/web/project-list.test.ts`
     - `src/web/components/RouterTopBar.tsx` -> `src/web/router-topbar.test.tsx`
     - `src/web/components/RouterWorkbench.tsx` -> `src/web/router-workbench.test.tsx`
     - `src/web/components/TurnProgress.tsx` -> `src/web/turn-progress.test.ts`
     - `src/web/components/UpdateSettings.tsx` -> `src/web/update-settings.test.tsx`
     - `src/web/components/WorkPanel.tsx` -> `src/web/work-panel.test.tsx`
     - `src/web/mobile/MobileShell.tsx` -> `src/web/mobile-shell.test.tsx`
   - **0** files in `src/web/components/` currently have an exact PascalCase test in `src/web/`. In particular, `git log --all --oneline -- src/web/TurnProgress.test.tsx` returns empty output; the real test files are `src/web/components/TurnProgress.test.tsx` and `src/web/turn-progress.test.ts`.
3. **Why parent-directory matching must not apply outside `src/web/` `[Measured]`.** Scanning all tracked source files under `src/`, `scripts/`, and `test/` for parent-directory normalized-stem matches produces four unrelated collisions under `src/daemon/`:
   - `src/daemon/project-catalog/prompt.ts` -> `src/daemon/prompt.test.ts` (unrelated main PM/Worker prompt suite)
   - `src/daemon/router/prompt.ts` -> `src/daemon/prompt.test.ts` (unrelated main PM/Worker prompt suite)
   - `src/daemon/ui-server/entry.ts` -> `src/daemon/entry.test.ts` (unrelated desktop supervisor entry test)
   - `src/daemon/watches/launch.ts` -> `src/daemon/launch.test.ts` (unrelated daemon launch test)
4. **Measured runtimes of the targeted behavioral suites (`pnpm exec vitest run --maxWorkers=4`) `[Measured]`.**

| Test file | Tests | Wall duration | Triggered by |
|---|---:|---:|---|
| `src/web/turn-progress.test.ts` | 3 | `10 ms` | `web-upper-test` (`TurnProgress.tsx`) |
| `src/web/turn-duration.test.tsx` | 8 | `97 ms` | `SCOPED_SOURCE_GUARDS` (`Messages.tsx`, `TurnProgress.tsx`) |
| `src/web/messages-layout.test.tsx` | 7 | `135 ms` | `SCOPED_SOURCE_GUARDS` (`Messages.tsx`, `MessageList.tsx`) |
| `src/web/components/TurnProgress.test.tsx` | 12 | `300 ms` | `colocated-test` (`TurnProgress.tsx`) |
| `src/web/agent-status.test.tsx` | 27 | `310 ms` | `web-upper-test` (`AgentStatus.tsx`) |
| `src/web/message-list-virtual.test.tsx` | 4 | `506 ms` | `SCOPED_SOURCE_GUARDS` (`Messages.tsx`, `MessageList.tsx`) |
| `src/web/message-flow.test.tsx` | 52 | `1,924 ms` | `SCOPED_SOURCE_GUARDS` (`Messages.tsx`, `MessageList.tsx`, `TurnProgress.tsx`, `AgentStatus.tsx`) |
| `src/web/schedules.test.tsx` | 20 | `3,421 ms` | `SCOPED_SOURCE_GUARDS` (`Messages.tsx`, `ScheduleGroup.tsx`) |
| `src/web/m2.test.tsx` | 87 | `13,739 ms` | `SCOPED_SOURCE_GUARDS` (`Messages.tsx`) |

Running all eight web suites (`m2`, `schedules`, `message-flow`, `TurnProgress`, `turn-progress`, `messages-layout`, `message-list-virtual`, `agent-status`) together with `--maxWorkers=4` completed 212 tests in **16.79 s** total because Vitest runs the fast files in parallel while `m2.test.tsx` runs on one worker.
5. **12-PR historical benchmark impact (`scripts/local-gate-historical-paths.json`) `[Measured]`.** Only two of the 12 benchmark PRs touch `src/web/`: `40624c8a` (stays at `43` files, `+0`) and `cfa37dfa` (touches `src/web/components/Messages.tsx` and `src/web/message-flow.test.tsx`, moves from `35` to `40` files, `+5`). Across all 12 benchmark PRs:
   - Before: `28` to `44` files, median `36.5`, max `44`.
   - Simulated after: `28` to `44` files, median `38.5` (budget `<= 45`), max `44` (budget `<= 60`).
   - `cfa37dfa` previously finished the full 4-command local gate in `45.26 s` (`docs/fast-local-gate-design.md:122`); adding the five message suites increases its projected total to ~`62 s`, well below `LOCAL_GATE_TARGET_MAX_MS` (`120 s`).

---

## 3. Reference designs and approach comparison

### Reference designs

1. **Vitest path-based test conventions** ([Vitest Test Filtering](https://vitest.dev/guide/cli.html#vitest)): Vitest supports deterministic CLI file filtering without graph construction when test filenames follow predictable naming rules derived from source filenames. Bellwood's local selector applies this principle by deriving candidate test filenames purely from normalized source stems in `O(1)` lookup time per file.
2. **Chromium path-scoped presubmit rules** ([Testing in Chromium](https://chromium.googlesource.com/chromium/src/+/main/docs/testing/testing_in_chromium.md)): Large repositories pair naming-based unit test selection with a small, explicit directory- or file-scoped presubmit list for high-value behavioral tests whose names do not match one component file, while leaving full cross-module regressions to sharded CI.
3. **Jest naming-convention test pairing** ([Jest Configuration `testMatch`](https://jestjs.io/docs/configuration#testmatch-arraystring)): Standard JavaScript test runners treat co-located tests and top-level feature tests as complementary patterns, normalizing naming conventions rather than requiring a single directory tree rewrite or falling back to a whole-repo reverse-dependency graph.

### Candidate comparison

| Dimension | Candidate A: Curated `SCOPED_SOURCE_GUARDS` only | Candidate B: Generic `src/web/` upper-stem matching only | Candidate C: Move 16 upper tests into `src/web/components/` plus guards | Candidate D (Recommended, day-one design): Normalized-stem same-dir and `src/web/` upper-dir matching plus curated message/turn guards |
|---|---|---|---|---|
| **Core structure** | Add 22+ manual entries to `SCOPED_SOURCE_GUARDS` covering every upper-directory component test and every behavioral suite. | Add `normalizeTestStem` and `matchStemTestFiles` without adding any `SCOPED_SOURCE_GUARDS`. | Relocate 16 test files from `src/web/` into `src/web/components/` and `src/web/mobile/`, rewrite relative imports, and add message/turn `SCOPED_SOURCE_GUARDS`. | Extend `selectFastLocalTests` with `matchStemTestFiles` (normalized-stem co-located and `src/web/` upper-directory matching via `"web-upper-test"`) and add 6 curated message/turn entries to `SCOPED_SOURCE_GUARDS`. |
| **Day-one design?** | No. Creates a hand-synced component map that breaks whenever a new component test lands in `src/web/`. | No. Leaves PR #546 (`m2`, `schedules`) and PR #550 (`message-flow`) completely uncovered. | No. Breaks co-location for pure-model files in `src/web/` (`turn-progress.ts`, `project-list.ts`, `forward-reply.ts`, `browser-sessions.ts`) that share those tests. | **Yes.** Automates all current and future same-stem upper-directory tests with zero hand-synced list, and explicitly maps only the six non-same-stem core behavioral suites. |
| **Catches PR #546 and PR #550 misses?** | Yes, if maintained manually. | **No.** Misses `m2.test.tsx`, `schedules.test.tsx`, and `message-flow.test.tsx`. | Yes, for existing components only. | **Yes.** Hits `m2.test.tsx`, `schedules.test.tsx`, `message-flow.test.tsx`, `messages-layout.test.tsx`, `message-list-virtual.test.tsx`, `turn-duration.test.tsx`, `TurnProgress.test.tsx`, and `turn-progress.test.ts`. |
| **Catches future `src/web/components/Foo.tsx` -> `src/web/foo.test.tsx` or `src/web/Foo.test.tsx`?** | **No.** Silently regresses until manually added. | Yes. | **No.** Any future test added under `src/web/` is missed again. | **Yes.** Normalized-stem lookup matches both PascalCase and kebab-case tests automatically. |
| **12-PR benchmark impact** | 28 to 44 files, median 38.5, max 44. | 28 to 44 files, median 36.5, max 44. | 28 to 44 files, median 38.5, max 44, plus 16 moved test files. | **28 to 44 files, median 38.5 (<= 45), max 44 (<= 60).** Only `cfa37dfa` changes (+5 files, ~62 s total). |
| **Blast radius** | Low code change, high ongoing maintenance debt. | Low, but fails user goal. | High (moves 16 test files, breaks `src/web/*.ts` model co-location, violates Hard Constraint 2). | Minimal (edits only `scripts/local-gate-select.ts`, acceptance tests, and `docs/review-and-merge.md`). |

### Recommendation

Adopt **Candidate D**. Structural root-cause analysis shows that the blind spot has two independent causes: naming and directory divergence across `src/web/` (16 upper-directory tests and 2 case-mismatched co-located tests) and six non-same-stem behavioral suites that assert `Messages.tsx`, `MessageList.tsx`, `TurnProgress.tsx`, `AgentStatus.tsx`, and `ScheduleGroup.tsx`. Neither a static list alone (Candidate A) nor stem matching alone (Candidate B) solves both causes, and moving tests (Candidate C) breaks co-location with pure-model modules in `src/web/`. Candidate D fixes both causes cleanly while keeping `selectFastLocalTests` pure, fast (`O(changedFiles + allTestFiles)`), and within every 12-PR budget bound.

### Extend existing concepts

Candidate D extends two existing concepts in `scripts/local-gate-select.ts` instead of creating parallel structures:

- **Extend `SelectionReasonKind` (`scripts/local-gate-select.ts:97`)** with one named variant, `"web-upper-test"`, so `selectFastLocalTests` and `formatFastExplainLines` share one reason map and one `--dry-run --explain` renderer.
- **Extend `SCOPED_SOURCE_GUARDS` (`scripts/local-gate-select.ts:35-95`)** with six entries following the existing `motion.test.tsx` (`:72-74`) and `charts.test.tsx` (`:76-86`) pattern. No parallel behavioral-guard array is introduced.

### Model boundaries

- `StemTestMatch` is a typed discriminated record `{ readonly testFile: string; readonly kind: "colocated-test" | "web-upper-test" }`.
- `normalizeTestStem(stem)` owns the single canonical stem normalization rule (lowercase with hyphens and underscores removed).
- `matchStemTestFiles(changedFile, availableTestFiles)` owns all same-directory and `src/web/` upper-directory stem matching, including the boundary rule that non-web subdirectories never match parent-directory tests.
- `selectFastLocalTests` calls `matchStemTestFiles` inside its existing single-pass loop and records each returned `kind` directly in `reasons`, with no scattered conditionals outside `matchStemTestFiles`.

### Design red flags screening

Screened against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module:** Avoided. `matchStemTestFiles` hides extension stripping, test-file exclusion, normalized-stem indexing, same-directory matching, and `src/web/` upper-directory boundary scoping behind one pure function.
- **Information leakage:** Avoided. Stem normalization rules and directory-depth rules stay inside `scripts/local-gate-select.ts`; `scripts/test-related.ts` needs zero changes.
- **Temporal decomposition:** Avoided. `selectFastLocalTests` still runs all selection rules in one cohesive pass.
- **Pass-through method:** Avoided. `normalizeTestStem` and `matchStemTestFiles` each own distinct, independently testable policy rather than forwarding identical arguments.
- **Split ownership:** Avoided. `scripts/local-gate-select.ts` remains the sole owner of local test selection and `SCOPED_SOURCE_GUARDS`; `vitest.config.ts` remains the sole owner of project globs and `win32` exclusions.
- **Two ways to do one task:** Avoided. Exact-case concatenation (`stem + ".test.ts"` / `stem + ".test.tsx"`) in `selectFastLocalTests` is deleted and replaced by `matchStemTestFiles`; same-stem upper tests use `matchStemTestFiles` while non-same-stem behavioral suites use `SCOPED_SOURCE_GUARDS`.
- **Importable internals:** Avoided. Internal index maps and glob matchers stay unexported inside `scripts/local-gate-select.ts`.
- **Hand-synced list:** Avoided. All 16 current and all future `src/web/<subdir>/*` -> `src/web/*.test.{ts,tsx}` same-stem pairs resolve dynamically without listing component names. Every `SCOPED_SOURCE_GUARDS` entry is verified to exist on disk by `scripts/test-related.test.ts:102-104`.

### Patch rationale and synthesis

None. Candidate D addresses both structural causes directly without patching around a broken abstraction.

---

## 4. Performance and bounds

1. **Invalidation:** `scripts/local-gate-select.ts` remains stateless across invocations with zero on-disk or cross-run cache. File additions, renames, and deletions reflect immediately on the next `pnpm test:related` run.
2. **Upper bounds:**
   - Pre-indexing `available` test files by directory once per `selectFastLocalTests` call runs in `O(allTestFiles)` (~650 strings, under 2 ms) and resolves each changed file in `O(testsInDir)` (at most ~110 entries in `src/web/`), keeping total selection overhead under 10 ms.
   - Across all 12 historical benchmark PRs, selected counts stay between `28` and `44` (median `38.5 <= 45`, max `44 <= LOCAL_GATE_MAX_FILES_PER_PR (60)`).
   - Editing `Messages.tsx` selects 36 files (adding ~14 s critical-path Vitest runtime under `--maxWorkers=4`); editing `TurnProgress.tsx` selects 34 files (adding ~2 s). Both stay well inside `LOCAL_GATE_TARGET_MAX_MS` (`120_000` ms).
3. **Stable front-end references:** Not applicable. No React components, hooks, selectors, or Zustand stores change.
4. **Measured verification:** Section 2 records measured per-file Vitest runtimes and 12-PR counts on `709457b8`. Implementation will re-run `evaluateGateBudget` and real `pnpm test:related --dry-run --explain` plus the full 4-command local gate.

### New constants in `src/shared/limits.ts`

None. Existing bounds in `src/shared/limits.ts` (`LOCAL_GATE_TARGET_MAX_MS = 120_000`, `LOCAL_GATE_MAX_FILES_PER_PR = 60`, and `TEST_RELATED_LOCAL_MAX_WORKERS = 4`) already govern this boundary and remain satisfied with ample headroom.

---

## 5. Cross-vendor and cross-platform unification

- **Cross-vendor unification:** `selectFastLocalTests` keeps dynamic `src/vendors/<id>/<id>.test.ts` mapping covering all eight vendors in `src/shared/vendors.ts` without hardcoding vendor IDs. Adding a future vendor requires only creating `src/vendors/<id>/` and registering in `src/vendors/registry.ts`; `matchStemTestFiles` also improves same-directory test matching inside every vendor folder automatically.
- **Cross-platform unification (`macOS`, `Windows`, `Linux`):**
  - `toRepoPosixPath` normalizes Windows `\` separators and leading `./` before `matchStemTestFiles` extracts directories and stems, so Windows paths like `src\web\components\TurnProgress.tsx` match identically on Windows, macOS, and Linux.
  - Because `normalizeTestStem` is case-insensitive, case-mismatched files such as `Avatar.tsx` and `avatar.test.tsx` select consistently on case-sensitive Linux CI runners as well as case-insensitive macOS and Windows filesystems.
  - `loadVitestProjectSpecs` continues to enforce platform-specific `win32` exclusions from `vitest.config.ts`. No changes to `src/daemon/platform/index.ts` are required because this logic runs exclusively in the developer CLI test selector.

---

## 6. Deletions

During implementation (same PR), remove superseded selection code and outdated wording so old and new paths never coexist:

- Delete the exact-case-only `stem + ".test.ts"` and `stem + ".test.tsx"` concatenation block in `scripts/local-gate-select.ts:243-247`, replacing it with `matchStemTestFiles`.
- Replace the outdated same-directory-only sentence in `docs/review-and-merge.md:10` (`selects changed tests and same-stem tests next to changed modules`) with the updated normalized-stem and `src/web/` upper-directory plus curated behavioral-guard description.

---

## 7. Skeleton files

Files created or updated in this planning commit:

- `docs/local-gate-web-component-tests-design.md`: Design specification, empirical audit, candidate comparison, 12-PR budget analysis, and verification plan.
- `docs/README.md`: Adds the index entry for `docs/local-gate-web-component-tests-design.md` under Testing.
- `scripts/local-gate-select.ts`: Extends `SelectionReasonKind` with `"web-upper-test"`, exports `StemTestMatch`, and adds compiling typed skeletons for `normalizeTestStem` and `matchStemTestFiles` with observable contracts.
- `scripts/local-gate-web-component-tests.acceptance.test.ts`: Runnable acceptance suite covering W1 through W8 (failing before implementation) and unchanged regressions R1 and R2 (passing before and after implementation).
- `scripts/test-related.test.ts`: Adds `scripts/local-gate-web-component-tests.acceptance.test.ts` to the `covered` list of the repository source-scan guard check.

Files to update during the implementation step:

- `scripts/local-gate-select.ts`: Implement `normalizeTestStem` and `matchStemTestFiles`, wire `selectFastLocalTests` to `matchStemTestFiles`, and add the six curated message and turn entries to `SCOPED_SOURCE_GUARDS`.
- `docs/review-and-merge.md`: Update the `Local test selection` paragraph to reflect normalized-stem co-located and `src/web/` upper-directory matching plus curated web behavioral guards.

---

## 8. Verification plan

### Acceptance scenarios

Every scenario follows the `First`, `Next`, and `User sees` structure and maps directly to Section 1 requirements and settled rules.

- **W1: Editing `src/web/components/Messages.tsx` selects `m2.test.tsx`, `schedules.test.tsx`, `message-flow.test.tsx`, and fast message layout/duration suites (maps to Site Fact 1 and Acceptance Criterion 2).**
  - *First:* Pass `["src/web/components/Messages.tsx"]` with the real tracked repository test list and real `vitest.config.ts` projects.
  - *Next:* Run `selectFastLocalTests`.
  - *User sees:* `plan.testFiles` contains `src/web/m2.test.tsx`, `src/web/schedules.test.tsx`, `src/web/message-flow.test.tsx`, `src/web/messages-layout.test.tsx`, `src/web/message-list-virtual.test.tsx`, and `src/web/turn-duration.test.tsx`, total selected files remain at or below `LOCAL_GATE_MAX_FILES_PER_PR` (60), and unrelated suites (such as `src/web/router-workbench.test.tsx` or `src/web/devices.test.tsx`) are not pulled in.
- **W2: Editing `src/web/components/TurnProgress.tsx` selects co-located, upper-directory normalized-stem, synthetic upper PascalCase, and `message-flow.test.tsx` tests (maps to Site Fact 2 and Acceptance Criterion 2).**
  - *First:* Pass `["src/web/components/TurnProgress.tsx"]` against (a) the real tracked repository test list and (b) a synthetic test list that also includes `src/web/TurnProgress.test.tsx`.
  - *Next:* Run `selectFastLocalTests` on both inputs.
  - *User sees:* On the real repository, `plan.testFiles` contains `src/web/components/TurnProgress.test.tsx` (`colocated-test`), `src/web/turn-progress.test.ts` (`web-upper-test`), `src/web/message-flow.test.tsx` (`scoped-guard`), and `src/web/turn-duration.test.tsx` (`scoped-guard`). On the synthetic list, `src/web/TurnProgress.test.tsx` is also selected with reason `"web-upper-test"`.
- **W3: Systematic normalized-stem coverage for all 15 real `src/web/` subdirectory components and same-directory casing mismatches (maps to Site Fact 2 and Acceptance Criterion 2).**
  - *First:* Evaluate `normalizeTestStem`, `matchStemTestFiles`, and `selectFastLocalTests` on all 15 real `src/web/components/` and `src/web/mobile/` files that have upper-directory tests (`AgentStatus.tsx`, `BrowserSessions.tsx`, `CapabilitiesSettings.tsx`, `Deliverables.tsx`, `FilePreview.tsx`, `ForwardReply.tsx`, `GraphDeliveryRow.tsx`, `Markdown.tsx`, `ProjectList.tsx`, `RouterTopBar.tsx`, `RouterWorkbench.tsx`, `TurnProgress.tsx`, `UpdateSettings.tsx`, `WorkPanel.tsx`, `MobileShell.tsx`), plus the two case-mismatched co-located files (`Avatar.tsx` -> `avatar.test.tsx`, `MobileSettings.tsx` -> `mobile-settings.test.tsx`), plus a synthetic future component `src/web/components/FutureWidget.tsx` paired with `src/web/future-widget.test.tsx` and `src/web/FutureWidget.test.tsx`.
  - *Next:* Inspect matched test files and `SelectionReasonKind` labels.
  - *User sees:* Every real and synthetic upper-directory test is selected with `"web-upper-test"`, every same-directory normalized-stem test is selected with `"colocated-test"`, and `formatFastExplainLines` prints both reason kinds cleanly.
- **W4: Non-web subdirectories never collide with unrelated parent-directory tests, and malformed or Windows paths stay safe (maps to Hard Constraint 1 and malformed/cross-platform categories).**
  - *First:* Pass `src/daemon/project-catalog/prompt.ts`, `src/daemon/router/prompt.ts`, `src/daemon/ui-server/entry.ts`, `src/daemon/watches/launch.ts`, Windows backslash path `src\\web\\components\\RouterTopBar.tsx`, a test file path `src/web/components/TurnProgress.test.tsx`, and a non-code asset `src/web/components/logo.png`.
  - *Next:* Run `matchStemTestFiles` and `selectFastLocalTests`.
  - *User sees:* None of the four daemon files select `src/daemon/prompt.test.ts`, `src/daemon/entry.test.ts`, or `src/daemon/launch.test.ts`; the Windows path matches `src/web/router-topbar.test.tsx`; test files and non-code assets return `[]` from `matchStemTestFiles`.
- **W5: All 12 historical benchmark PRs plus PR #546 and PR #550 production diffs pass `evaluateGateBudget` (maps to Hard Constraint 1 and Acceptance Criterion 3).**
  - *First:* Replay all 12 historical PR path lists from `scripts/local-gate-historical-paths.json` through `selectFastLocalTests` against the real repository test list and `vitest.config.ts`, and also replay the production-only file sets of PR #546 (`Messages.tsx`, `MessageList.tsx`, `styles.css`) and PR #550 (`Messages.tsx`, `TurnProgress.tsx`, `ForwardReply.tsx`, `turn-progress.ts`).
  - *Next:* Assert per-PR file counts, median, and `evaluateGateBudget` verdict (including negative control with over-budget count).
  - *User sees:* Every one of the 12 benchmark PRs selects at most `LOCAL_GATE_MAX_FILES_PER_PR` (60) files, the 12-PR median is at most 45, `evaluateGateBudget` returns `ok: true`, and the PR #546 and PR #550 production-only diffs catch every test that previously escaped to cloud CI while staying under 45 files.
- **W6: `SCOPED_SOURCE_GUARDS` registers the curated message/turn suites cleanly and all guard test files exist on disk (maps to Hard Constraint 2 and `REVIEW.md` guard rule).**
  - *First:* Inspect `SCOPED_SOURCE_GUARDS` and run negative controls where unrelated components (such as `src/web/components/NewPmDialog.tsx`) change.
  - *Next:* Verify guard presence, disk existence, and non-triggering on unrelated components.
  - *User sees:* All six curated message/turn guards exist on disk, fire only on their scoped components, and do not fire on `NewPmDialog.tsx`.
- **W7: Documentation stays aligned with the new selector rules and clean of U+00B7 (maps to Hard Constraints 2 and 3).**
  - *First:* Read `docs/review-and-merge.md` and `scripts/local-gate-select.ts`.
  - *Next:* Check that `docs/review-and-merge.md` describes normalized-stem and upper-directory `src/web/` matching alongside `SCOPED_SOURCE_GUARDS`, and that neither `scripts/local-gate-select.ts` nor `docs/local-gate-web-component-tests-design.md` contains `U+00B7`.
  - *User sees:* Documentation matches the implemented behavior and contains zero `U+00B7` characters; a negative-control string retaining the old same-directory-only sentence fails the doc check.
- **W8: Cross-platform `win32` exclusions remain enforced alongside new web-component selection rules (maps to cross-platform category).**
  - *First:* Load real `vitest.config.ts` specs for `"win32"` and `"linux"` via `loadVitestProjectSpecs` and pass Windows paths targeting both `src\\web\\components\\WorkPanel.tsx` and `test\\eval\\isolation.test.ts`.
  - *Next:* Run `selectFastLocalTests` under each platform.
  - *User sees:* `src/web/work-panel.test.tsx` is selected on both `"win32"` and `"linux"`, while `test/eval/isolation.test.ts` is excluded on `"win32"` and included on `"linux"`.
- **R1 (Unchanged regression): Existing `scripts/fast-local-gate.acceptance.test.ts` invariants remain intact.**
  - *First:* Inspect `BENCHMARK_HISTORICAL_PRS`, `LOCAL_GATE_MAX_FILES_PER_PR`, `LOCAL_GATE_TARGET_MAX_MS`, and config/setup `cloudFallbackNotes`.
  - *Next:* Run `selectFastLocalTests` on `["vitest.config.ts"]` and `["src/shared/limits.ts"]`.
  - *User sees:* Config edits still emit `cloudFallbackNotes` without full-suite expansion, and `src/shared/limits.ts` still never fans out to unrelated consumers.
- **R2 (Unchanged regression): Dynamic vendor folder matching and `ALWAYS_RUN_TESTS` guard registration stay intact.**
  - *First:* Run `selectFastLocalTests` on a synthetic vendor module `src/vendors/acme/driver.ts` and verify every `ALWAYS_RUN_TESTS` entry exists on disk.
  - *Next:* Inspect selected tests.
  - *User sees:* `src/vendors/acme/acme.test.ts` is selected with `"vendor-test"`, and all `ALWAYS_RUN_TESTS` entries exist and are included.

#### Required category coverage audit

1. **Run two consecutive turns in the same conversation:** Not applicable because `pnpm test:related` is a stateless single-shot developer CLI command with no conversation turns or session state.
2. **Restart the daemon mid-operation:** Not applicable to the daemon; stateless CLI interruption and Vitest process-group reaping on `SIGTERM` in `scripts/test-related.ts` remain unchanged and covered by `scripts/test-related.test.ts`.
3. **Change state or configuration while work or a notice is queued:** Covered by R1 (`vitest.config.ts` and file additions apply immediately on the next invocation with zero cross-run cache).
4. **Rules from `git show origin/main:REVIEW.md` matching changed paths (`scripts/**`, `**/*.test.ts`):**
   - *Child processes are tracked and gone before cleanup* (`Trigger: ..., scripts/test-related.ts`): `scripts/test-related.ts` is untouched and its direct-`SIGTERM` process-group cleanup test in `scripts/test-related.test.ts` stays green.
   - *Tests wait for events, not for time* (`Trigger: **/*.test.ts, **/*.test.tsx, test/**`): `scripts/local-gate-web-component-tests.acceptance.test.ts` uses only deterministic pure assertions with zero sleeps or wall-clock duration assertions, passing `src/wall-clock-guard.test.ts`.
   - *Detached child processes and temp dirs stay inside the session boundary* (`Trigger: ..., scripts/**`): `scripts/local-gate-select.ts` spawns zero child processes and creates zero temp directories.
   - *Planned acceptance scenarios cover every requirement and pass real tests* (`Trigger: **`): W1 through W8 and R1 through R2 live as executable tests in `scripts/local-gate-web-component-tests.acceptance.test.ts` against real repo files and real `vitest.config.ts` specs.
   - *A guard detects changes to the behavior it protects* (`Trigger: **/*.test.ts, **/*.test.tsx, scripts/**`): W4, W5, W6, and W7 include explicit negative controls (daemon collisions, over-budget sample, unrelated component non-triggering, stale doc wording), and `scripts/test-related.test.ts` keeps checking every `SCOPED_SOURCE_GUARDS` file exists on disk.
5. **Reopen a closed view with stale cached data:** Not applicable because no web views, React components, or React Query caches change (Hard Constraint 2).
6. **Exercise one month of data (300 Workers, 30,000 messages, 50,000 step logs):** Not applicable to SQLite ledger tables because no ledger queries or snapshots change; repository-scale test volume (all 650 tracked specs across all 12 historical PRs) is covered by W5.
7. **Corrupt formats, half-written records, older-version data, and abnormal vendor CLI events:** Covered for CLI selector inputs by W4 (Windows backslash separators, test-file inputs, non-code assets, missing files); ledger and vendor CLI records are untouched.
8. **Cover every registered vendor and prompt-cache impact:** Covered by R2 (dynamic `src/vendors/<id>/<id>.test.ts` matching across all eight vendors and synthetic future vendors). Prompt-cache impact is zero because no prompts, messages, tools, or MCP lists change.
9. **Cover macOS, Windows, and Linux:** Covered by W4 and W8 (Windows separator normalization, case-insensitive normalized stem matching across case-sensitive Linux and case-insensitive macOS/Windows filesystems, and real `vitest.config.ts` `win32` exclusions).
10. **Cover wide and narrow desktop layouts, touch mobile, Feishu, the `hub` CLI, and multi-computer mesh:** Not applicable to UI rendering, Feishu, `hub` CLI, or mesh because no runtime UI or daemon code changes (Hard Constraint 2); CLI `--dry-run --explain` formatting is covered by W3.

### Real-environment acceptance plan

Because this change modifies only developer local-gate test selection tooling and verification docs without changing web UI rendering, vendor CLIs, Feishu, mesh, or desktop shells:

- **Real CLI `--dry-run --explain` verification:** In the implementation and real-environment review steps, make temporary local edits to `src/web/components/Messages.tsx` and `src/web/components/TurnProgress.tsx` (in an isolated worktree or diff), run real `pnpm test:related --dry-run --explain`, and capture terminal output proving exact test selection and reason labels.
- **Real 12-PR budget and full 4-command local gate verification:** Run real `pnpm lint`, `pnpm typecheck`, `pnpm test:related`, and `pnpm verify` (capturing `workbench-smoke.png` and `smoke-runs.txt` against a real isolated daemon and headless Chromium), plus the 12-PR `evaluateGateBudget` verification.
- **Web UI flows, real vendor CLIs, Feishu, multi-computer mesh, and desktop apps:** Not applicable (no web rendering, vendor drivers, prompts, Feishu handlers, mesh endpoints, or desktop bundles are modified).

### Commands and visual checks

- **Pre-implementation baseline (planning step):**
  - `pnpm typecheck` (must exit 0).
  - `pnpm exec vitest run scripts/local-gate-web-component-tests.acceptance.test.ts scripts/fast-local-gate.acceptance.test.ts scripts/test-related.test.ts src/docs-guard.test.ts src/wall-clock-guard.test.ts src/code-hygiene.test.ts` (W1 through W8 in `scripts/local-gate-web-component-tests.acceptance.test.ts` must fail; R1, R2, and all five existing suites must pass).
- **Post-implementation final local gate:**
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm test:related`
  - `pnpm verify`
  - Real `pnpm test:related --dry-run --explain` checks on simulated edits to `src/web/components/Messages.tsx` and `src/web/components/TurnProgress.tsx`.
