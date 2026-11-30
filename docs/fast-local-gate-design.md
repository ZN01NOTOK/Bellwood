# Fast local verification gate and cloud 4-shard full-suite fallback

> Snapshot: 2026-11-30 (commit `6d986a16`)

## Plan review and decisions

### Files to review

- [docs/fast-local-gate-design.md](fast-local-gate-design.md): Empirical 12-PR fan-out and wall-clock audit of `scripts/related-graph.ts`, three structurally distinct candidate designs, full deletion list, local-versus-cloud division of responsibility, and verification plan.
- [docs/README.md](README.md): Adds the index entry for `docs/fast-local-gate-design.md` under the Testing section.
- [src/shared/limits.ts](../src/shared/limits.ts): Adds `LOCAL_GATE_TARGET_MAX_MS` (`120_000`) and `LOCAL_GATE_MAX_FILES_PER_PR` (`60`) beside `TEST_RELATED_LOCAL_MAX_WORKERS` (`4`).
- [scripts/local-gate-select.ts](../scripts/local-gate-select.ts): Compiling typed skeleton for direct-change test selection, scoped source-guard matching, concurrency planning, CLI argument parsing, and 12-PR gate budget evaluation.
- [scripts/fast-local-gate.acceptance.test.ts](../scripts/fast-local-gate.acceptance.test.ts): Runnable pre-implementation acceptance tests covering all 12 real historical PR samples, direct and scoped selection rules, cloud fallback notes, deletions, policy updates, and unchanged regressions.

### Project Manager plan review

- Every quoted user sentence in Section 1 maps to at least one executable acceptance scenario (S1 through S9) in Section 8.
- Every verification category in `docs/plan-standard.md` has either a runnable scenario or a one-sentence explanation of why it cannot apply, and all seven matching `REVIEW.md` rules from `origin/main` are addressed individually.
- Section 3 compares three genuinely distinct architectures: hard-capped transitive AST graph (Candidate A), depth-1 direct test-importer lookup (Candidate B), and direct-change local selection plus lightweight guards with cloud 4-shard full-suite fallback (Candidate C, day-one design).

### Decisions needed

None. The user already confirmed stopping work on `scripts/related-graph.ts`, moving to the 1 to 2 minute fast local gate (`lint` + `typecheck` + directly changed tests + lightweight guards) backed by cloud 4-shard full CI, and removing the local load-induced forced full-rerun clause. Routine choices settled in this plan for Project Manager confirmation:

1. Keep the command name `pnpm test:related` and entry script `scripts/test-related.ts` so `.github/pull_request_template.md`, `scripts/wait-checks.ts`, `test/sandbox-probes.ts`, `src/docs-guard.test.ts`, and `ALWAYS_RUN_TESTS` importers work without breaking callers.
2. Keep the thin `setupFiles` leaf modules introduced in PR #517 (`src/shared/hub-env.ts`, `src/vendors/parent-session-env.ts`, `test/clean-env.ts`, `test/spawn-guard.ts`) because they keep Vitest worker startup lean, while deleting the entire 2,372-line `scripts/related-graph*.ts` AST impact graph and its 1,837 lines of tests.
3. Keep `SCOPED_SOURCE_GUARDS` (fast static directory-scanning checks plus `migrations/** -> src/daemon/store/migrate.test.ts` and `pnpm-lock.yaml -> scripts/staged-lockfile.test.ts`, total 5.10 s when all 9 UI and platform guards run together) alongside `ALWAYS_RUN_TESTS` (22 fast tree-scanning guards, 8.32 s combined).

---

## 1. User goal

> 1. 『拿“实验室玩具改动”报喜，掩盖了真实 PR 的真相：PR #517 交付时最响亮的 “-93.4%（577 → 38）” 测的是“只改 limits.ts 里 1 个数字常量”这种极端理想情况；实际上连 test-related-fanout-design.md 自己测真实 PR 5cb98a8c 时，改完也还要跑 380 / 594（64%）』
> 2. 『是否同意① 停止继续堆 related-graph.ts，改为「本机 1～2 分钟快门禁（lint + typecheck + 直接改动对应单测 + 轻量守卫）+ 云端 4 分片全量硬兜底」并删掉本机负载超时强制全量重跑；』『同意』

Replace the heavy transitive AST impact graph in `scripts/related-graph*.ts` with a fast local gate that completes in 1 to 2 minutes across real multi-file PRs (`pnpm lint`, `pnpm typecheck`, directly changed and co-located tests plus lightweight guards in `pnpm test:related`, and `pnpm verify`). Make cloud CI's unconditional 4-shard full suite (`check (ubuntu 1/4..4/4)`) the single authority for full-suite regression coverage, delete all superseded graph code and redundant tests, and remove the local load-induced forced full-rerun policy from `AGENTS.md` and `docs/review-and-merge.md`.

---

## 2. Current state and history

### Overview

`pnpm test:related` (`scripts/test-related.ts`) runs before every final push. Today it loads all 1,616 tracked TypeScript and JavaScript files under `src/`, `scripts/`, and `test/` into memory, parses them with `oxc-parser` inside `scripts/related-graph*.ts` (2,372 production lines across three files), computes export-level diffs against `origin/main`, traverses reverse static, dynamic, `vi.mock`, and file-read edges, expands Vitest `setupFiles` across whole projects, and runs Vitest with `--maxWorkers=4`.

Meanwhile, `.github/workflows/check.yml` already runs the full 635-file Vitest suite across 4 parallel Ubuntu shards (`check (ubuntu 1/4)` through `check (ubuntu 4/4)`) on every pull request with no path filter, plus `pnpm lint`, `pnpm typecheck`, `pnpm build`, `migration-claims`, and `verify-smoke (ubuntu)`. `.github/workflows/macos.yml` also runs 4 parallel shards (`1/4..4/4`) on nightly and release runs (expanded in PR #530, `82195a9c`).

### Design history

1. **Initial whole-file `vitest related` (`38e4ec61`)**: Assumed Vitest's built-in dependency resolver would keep local pre-push runs small.
2. **Incremental patches (`f0a6235d`, `22c8ed1d`, `b2228357`, `4a240043`)**: Raised git output buffers, narrowed `package.json` linking, decoupled `vitest.config.ts` from `src/shared/limits.ts`, and added `SANDBOX_SKIP_LOG_ENV` reporting. Despite these patches, 9 of 12 real PRs ran 563 to 594 of 594 specs.
3. **Symbol-aware AST impact graph (`fcba1992`, PR #517)**: Built a custom `oxc-parser` purity analyzer, export fingerprinter, dynamic URL template solver, and reverse-edge BFS in `scripts/related-graph.ts` (652 lines), `scripts/related-graph-ast.ts` (981 lines), and `scripts/related-graph-paths.ts` (739 lines), plus three test files totaling 1,837 lines. The PR headline reported `-93.4%` (`577 -> 38`) using a synthetic single-constant edit in `src/shared/limits.ts`.
4. **Soundness hardening backfired on real PRs**: To keep the transitive graph sound, PR #517 and its review follow-ups failed closed (`symbol: "*"`) on non-trivial top-level initializers, retargeted re-exports, dynamic URLs, `setupFiles` transitive dependencies (`src/vendors/*/spec.ts` and `paths.ts` via `test/clean-env.ts`), and config files (`vitest.config.ts`). On current `main` (`6d986a16`, 635 total specs), 8 of the 12 real historical PRs fan out to **468 to 635 files (73.7% to 100%)**, and even the smallest PR (`df3e0e83`, 85 files) takes **224.67 s** (`3 min 45 s`) on `pnpm test:related` alone.

The current implementation is a stack of patches over an untenable premise: trying to prove transitive full-suite soundness statically on a single developer laptop when every PR already runs a 4-shard full suite in cloud CI.

### Core concepts and runtime flow

1. **Change discovery (`scripts/test-related.ts:56-63`)**: `listChangedFiles` combines `git diff --name-only -z <base>...HEAD`, `git diff --name-only -z HEAD`, and untracked files.
2. **Full-repo AST parse and reverse-edge graph (`scripts/related-graph.ts:353-595`, `scripts/related-graph-ast.ts`, `scripts/related-graph-paths.ts`)**: Reads all 1,616 source files, parses them with `oxc-parser`, diffs exports between merge base and working tree (`1.55 s` to `2.86 s` before running a single test), and walks reverse edges.
3. **Fail-closed blast radius (`scripts/related-graph.ts:414-418, 462-475, 563-575`)**: Any effectful initializer in a shared module (`src/shared/hub.ts`, `src/shared/pm-notice.ts`, `src/shared/vendors.ts`) marks the module `*` and invalidates 348 to 477 specs. Any edit to any vendor's `spec.ts` or `paths.ts` hits `test/clean-env.ts` (`setupFiles`) and invalidates all 492 `node` and `cloudflare` specs. Any edit to `vitest.config.ts`, `vite.config.ts`, or `tsconfig*.json` forces `fullSuite: true` (635 specs).
4. **Vitest execution (`scripts/test-related.ts:192-286`)**: Canonicalizes symlinked `cwd` and absolute paths (`canonicalizeVitestInvocation`, added in `63eec5e2`), spawns Vitest in its own process group, caps local forks at `TEST_RELATED_LOCAL_MAX_WORKERS = 4`, reaps the process group on `SIGINT`/`SIGTERM`, and prints sandbox-skip notices.
5. **Cloud 4-shard full CI (`.github/workflows/check.yml:27-94`, `.github/workflows/macos.yml:12-40`)**: `check.yml` runs `pnpm test:ci --shard=1/4..4/4` on Ubuntu for every PR to `main` with no path filters, alongside `pnpm lint`, `pnpm typecheck`, `pnpm build`, `migration-claims`, and `verify-smoke (ubuntu)`. `macos.yml` runs `pnpm test:ci --shard=1/4..4/4` on nightly and release commits.

```mermaid
flowchart LR
  subgraph Current["Current local gate (3 to 8+ min on real PRs)"]
    A1["git diff"] --> A2["Parse 1,616 files (oxc-parser)"]
    A2 --> A3["Transitive BFS + setupFiles + fullSuite"]
    A3 --> A4["Median 493 / 635 specs (>200s to >300s)"]
  end
  subgraph Target["Target split (1 to 2 min local + 4-shard cloud)"]
    B1["git diff"] --> B2["Direct changed + colocated + vendor + fast guards"]
    B2 --> B3["27 to 43 / 635 specs (10.5s to 60.5s)"]
    B3 --> B4["Push PR"]
    B4 --> B5["Cloud check.yml (ubuntu 1/4..4/4, all 635 specs)"]
  end
```

### Ownership, duplication, and the missing concept

- **Write authority**: `vitest.config.ts` owns test project globs and platform exclusions; `scripts/test-related.ts` owns git diffing, `ALWAYS_RUN_TESTS`, and Vitest process-group execution; `.github/workflows/check.yml` owns PR-blocking full-suite verification; `AGENTS.md` and `docs/review-and-merge.md` own developer gate policy.
- **Duplicated responsibility**: Both local `pnpm test:related` (via `scripts/related-graph*.ts`) and cloud `check.yml` try to catch transitive cross-module regressions. Local policy (`AGENTS.md:41`, `docs/review-and-merge.md:13`) even requires re-running the entire bloated local `pnpm test:related` pass when local machine load causes an intermittent failure.
- **Missing concept**: A clear **two-tier verification boundary** where the local gate optimizes for fast feedback (under 2 minutes on real multi-module PRs via direct tests plus fast static guards) and cloud 4-shard CI is the sole full-suite authority.

### Verified evidence (current baseline on commit `6d986a16`)

All measurements below were collected on `6d986a16` (`v0.5.0`, 1,616 code files, 635 Vitest test specs, 22 `ALWAYS_RUN_TESTS`) on a 10-core Apple Silicon Mac (`hw.ncpu = 10`, Node 24, Vitest `5.0.5`, `--maxWorkers=4`).

#### A. Fixed local gate components `[Measured]`

Measured with `/usr/bin/time -p` on clean `6d986a16`:

| Component | Command | Wall time (`real`) | Notes |
|---|---|---:|---|
| Lint + Knip | `pnpm lint` | `11.61 s` | 1,619 files, 136 rules, knip clean |
| Typecheck (5 tsconfigs) | `pnpm typecheck` | `7.02 s` | All 5 TypeScript projects |
| 22 `ALWAYS_RUN_TESTS` guards | `vitest run --maxWorkers=4 ...22 guards` | `8.32 s` | 299 tests passed |
| 9 `SCOPED_SOURCE_GUARDS` | `vitest run --maxWorkers=4 ...9 guards` | `5.10 s` | 274 tests passed (worst case when UI + src change) |
| Real daemon + Chromium smoke | `pnpm verify` | `19.95 s` | 19.03 s internal run + startup |

Subtotal for `lint` + `typecheck` + `verify` is **`38.58 s`**, leaving **`21 s` to `81 s`** for `pnpm test:related` so the full 4-command local gate finishes in **1 to 2 minutes (`60 s` to `120 s`)**.

#### B. All 12 real historical PR samples: current baseline versus new fast local gate `[Measured]`

Each historical commit `<sha>` from `/tmp/test-related-fanout/benchmark.md` was evaluated using its exact `git diff <sha>^ <sha>` file list on `6d986a16` (635 total specs). For the current baseline, changed files were patched from `<sha>` and diffed against `<sha>^` in `resolveAffectedTests`. For the new fast local gate (Candidate C), every single one of the 12 PRs was executed end to end in real Vitest (`vitest run --passWithNoTests --maxWorkers=4 --reporter=dot`, all 12 exiting 0). For the current baseline wall clock, the two smallest PRs (`df3e0e83` at 85 files and `fca449c2` at 98 files) were timed end to end on `6d986a16`; the remaining 10 PRs select 241 to 635 files (38% to 100% of the suite), where `/tmp/test-related-fanout/benchmark.md` Table 4 already measured 290 files exceeding `300 s` timeout.

| Commit | Changed files | Current `related-graph` files | Current `test:related` wall | New fast gate files | New `test:related` wall `[Measured]` | New 4-cmd gate total (`+38.58s`) | Primary current fan-out culprit |
|---|---:|---:|---:|---:|---:|---:|---|
| `88d616f1` | 24 | **468 / 635** (73.7%) | `>300 s` `[Inferred from 290-file >300s]` | **31 / 635** (4.9%) | **`10.50 s`** | **`49.08 s`** | `src/shared/hub.ts#*` (348 specs) |
| `5cb98a8c` | 36 | **615 / 635** (96.9%) | `>300 s` `[Inferred from 290-file >300s]` | **36 / 635** (5.7%) | **`49.76 s`** | **`88.34 s`** | `src/vendors/agy/spec.ts#*` via `setupFiles` (492 specs) |
| `df3e0e83` | 18 | **85 / 635** (13.4%) | **`224.67 s`** `[Measured]` | **27 / 635** (4.3%) | **`32.13 s`** | **`70.71 s`** | Pulled 8 heavy `test/e2e/` specs transitively |
| `b8f11057` | 18 | **279 / 635** (43.9%) | `~300 s` `[Inferred from 290-file >300s]` | **28 / 635** (4.4%) | **`28.37 s`** | **`66.95 s`** | Transitive `platform/index.ts` and `ci` helpers |
| `45318818` | 35 | **241 / 635** (38.0%) | `>240 s` `[Inferred from 85-file 224.7s]` | **43 / 635** (6.8%) | **`46.79 s`** | **`85.37 s`** | Transitive driver and teardown helpers |
| `fca449c2` | 22 | **98 / 635** (15.4%) | **`201.02 s`** `[Measured]` | **29 / 635** (4.6%) | **`42.50 s`** | **`81.08 s`** | `package.json` substring match hit 32 files |
| `1bd1d2a3` | 52 | **472 / 635** (74.3%) | `>300 s` `[Inferred from 290-file >300s]` | **43 / 635** (6.8%) | **`35.26 s`** | **`73.84 s`** | Shared `hub` registry and `limits.ts` fan-out |
| `33fb616e` | 40 | **635 / 635** (100.0%) | `>300 s` `[Inferred from fullSuite]` | **35 / 635** (5.5%) | **`60.53 s`** | **`99.11 s`** | `vitest.config.ts` forced `fullSuite: true` |
| `40624c8a` | 22 | **541 / 635** (85.2%) | `>300 s` `[Inferred from 290-file >300s]` | **42 / 635** (6.6%) | **`25.45 s`** | **`64.03 s`** | `src/shared/vendors.ts#*` (477 specs) |
| `4a3fdac6` | 39 | **615 / 635** (96.9%) | `>300 s` `[Inferred from 290-file >300s]` | **39 / 635** (6.1%) | **`28.53 s`** | **`67.11 s`** | `src/vendors/agy/spec.ts` + `paths.ts` via `setupFiles` |
| `cfa37dfa` | 11 | **514 / 635** (80.9%) | `>300 s` `[Inferred from 290-file >300s]` | **34 / 635** (5.4%) | **`17.98 s`** | **`56.56 s`** | `src/shared/pm-notice.ts#*` via `shared/index.ts` (374 specs) |
| `7d635bb8` | 40 | **544 / 635** (85.7%) | `>300 s` `[Inferred from 290-file >300s]` | **40 / 635** (6.3%) | **`32.20 s`** | **`70.78 s`** | `src/vendors/agy/paths.ts` via `setupFiles` |
| **Median (12 PRs)** | **29.5** | **493.0 / 635** (77.6%) | **`>300 s`** | **35.5 / 635** (5.6%) | **`32.17 s`** | **`70.75 s`** | **-92.8% files, 1m 11s total local gate** |
| **Worst (12 PRs)** | **52** | **635 / 635** (100.0%) | **`>300 s`** | **43 / 635** (6.8%) | **`60.53 s`** | **`99.11 s`** | **-93.2% max files, 1m 39s worst-case local gate** |

Every single one of the 12 real historical PRs finishes the entire 4-command local gate (`lint` + `typecheck` + `test:related` + `verify`) in **`49.08 s` to `99.11 s`** (strictly inside the 1 to 2 minute target), with zero AST parsing overhead.

---

## 3. Reference designs and approach comparison

### Reference designs

1. **Vitest CLI sharding (`--shard=1/4`)** ([Vitest CLI Sharding](https://vitest.dev/guide/cli.html#shard)): Vitest partitions full-suite execution deterministically across parallel CI workers. Bellwood already uses `--shard=1/4..4/4` in `.github/workflows/check.yml` and `.github/workflows/macos.yml` so full-suite verification scales horizontally in CI rather than stalling single developer laptops.
2. **Chromium fast local presubmit versus distributed CQ trybots** ([Testing in Chromium](https://chromium.googlesource.com/chromium/src/+/main/docs/testing/testing_in_chromium.md)): Large codebases keep local presubmit checks bounded to lint, static guards, and tests directly covering changed code, while automated cloud trybots execute full cross-module suites before merge.
3. **Jest `--findRelatedTests` trade-off** ([Jest CLI Options](https://jestjs.io/docs/cli#--findrelatedtests-spaceseparatedlistofsourcefiles)): Static transitive import-graph selectors routinely expand to most of a repository around centralized constants and barrel exports. Teams avoid local full-suite fallbacks once branch-protected sharded CI runs on every PR.

### Candidate comparison

| Dimension | Candidate A: Hard-capped transitive `related-graph.ts` | Candidate B: Depth-1 direct test-importer lookup | Candidate C (Recommended, day-one design): Direct-change selection + lightweight guards + cloud 4-shard full CI |
|---|---|---|---|
| **Core structure** | Keep 2,372-line `scripts/related-graph*.ts` AST engine; disable `setupFiles` sweeps; truncate BFS output at a fixed cap (for example 50 files). | Drop AST purity diff and transitive BFS; scan `*.test.ts(x)` for depth-1 imports of changed files. | Delete `scripts/related-graph*.ts` (2,372 lines) and its 3 test files (1,837 lines). Replace with one pure ~220-line module (`scripts/local-gate-select.ts`) selecting changed tests, co-located tests, vendor folder tests, fast `SCOPED_SOURCE_GUARDS`, and `ALWAYS_RUN_TESTS`, with zero local `fullSuite` expansion. Rely on cloud 4-shard `check.yml` for full-suite coverage. |
| **Day-one design?** | No. Keeps 4,200+ lines of AST graph code while breaking its own soundness claim via truncation. | No. Still couples local runtime to shared-hub import fan-out. | **Yes.** Matches the real two-tier boundary: sub-2-minute local signal and unconditional 4-shard cloud full suite. |
| **12 real PRs selected files** | Capped arbitrarily at 50, silently dropping whichever specs sort after index 50. | `[Measured]` **32 to 441 / 635** (`1bd1d2a3`: 441, `5cb98a8c`: 205, `45318818`: 194, `cfa37dfa`: 179). | `[Measured]` **27 to 43 / 635** (median **35.5**, worst **43**). |
| **12 real PRs local gate wall time** | Unpredictable (truncated set may still include slow `test/e2e/` files); pays 1.6 to 3.5 s AST startup. | Fails 2-minute target on shared-hub PRs (179 to 441 files take >200 s to >300 s). | `[Measured]` `test:related` **10.50 s to 60.53 s** (median **32.17 s**); full 4-command gate **49.08 s to 99.11 s** (median **70.75 s**). |
| **Code and maintenance footprint** | Keeps 4,200+ lines of fragile AST purity and dynamic URL rules. | Adds ~400 lines of import resolution and path rewriting. | **Net deletion of ~3,900 lines** of code and tests. |
| **Predictability** | Low (truncation order hides which tests run). | Low (touching any file in `src/shared/` spikes to 180 to 440 files). | High (every selected test traces directly to a changed file or named guard via `--explain`). |

### Recommendation

Adopt **Candidate C**. Both transitive AST traversal (current `related-graph.ts`, median 493/635 files) and depth-1 direct importer lookup (Candidate B, up to 441/635 files) structurally fail on Bellwood's real PRs because shared modules (`src/shared/limits.ts`, `src/shared/index.ts`, `src/shared/hub.ts`, `src/shared/vendors.ts`) are imported everywhere by design. Candidate C fixes the architecture at its root, deletes ~3,900 lines of superseded tooling, brings all 12 real historical PRs into a measured 49 to 99 second 4-command local gate, and pairs cleanly with cloud CI's unconditional 4-shard full suite.

### Division of responsibility: local fast gate versus cloud 4-shard full CI

| Verification layer | Where it runs | Scope | Budget | Authority |
|---|---|---|---|---|
| **Fast local gate** | Developer laptop / Worker worktree before push | `pnpm lint` (oxlint + knip), `pnpm typecheck` (all 5 tsconfigs), `pnpm test:related` (changed tests, co-located tests, vendor folder tests, `SCOPED_SOURCE_GUARDS`, `ALWAYS_RUN_TESTS`, capped at `maxWorkers=4`), `pnpm verify` (real daemon + headless Chromium smoke) | **1 to 2 minutes** (measured 49 s to 99 s across 12 real PRs) | Catches syntax, type, unused export, repo-invariant guard, direct unit, and boot/render regressions immediately before push |
| **Cloud PR hard gate** | GitHub Actions `.github/workflows/check.yml` on every PR (no path filters) | **Full 635-file Vitest suite across 4 parallel Ubuntu shards** (`check (ubuntu 1/4..4/4)`), `pnpm lint`, `pnpm typecheck`, `pnpm build`, `migration-claims`, `verify-smoke (ubuntu)` (Chromium + WebKit composer checks), plus path-filtered `windows.yml` and desktop builds | ~3 to 5 minutes parallel | Sole merge-blocking authority for transitive cross-module, Linux `bwrap`, Windows native, and full E2E regressions |
| **Nightly and release full matrix** | `.github/workflows/nightly.yml`, `.github/workflows/macos.yml` (4 shards), `.github/workflows/release.yml` | Full 4-shard Ubuntu, Windows, and 4-shard macOS suites plus real-CLI mock-LLM schema drift and installer checks | Nightly / per RC tag | Surfaces platform-specific and intermittent flakes on `main` and gates releases |

### Design red flags screening

Screened against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module**: Avoided. `scripts/local-gate-select.ts` encapsulates all test selection, project glob filtering, scoped guards, cloud-fallback notices, concurrency planning, CLI argument parsing, and 12-PR budget checks behind one cohesive module.
- **Information leakage**: Avoided. Vitest config shapes and path normalization stay inside `scripts/local-gate-select.ts`; `scripts/test-related.ts` receives a plain `FastLocalTestPlan` and `LocalConcurrencyPlan`.
- **Temporal decomposition**: Avoided. All selection rules (direct, co-located, vendor, scoped guard, always-run guard, and platform exclusion) execute in one cohesive `selectFastLocalTests` pass.
- **Pass-through method**: Avoided. `scripts/test-related.ts` owns git I/O, process-group spawning, and sandbox-skip reporting; `scripts/local-gate-select.ts` owns selection and concurrency policy.
- **Split ownership**: Avoided. `vitest.config.ts` remains the sole owner of project globs and `win32` exclusions; `check.yml` and `macos.yml` own sharded full-suite CI; `src/shared/limits.ts` owns shared cap constants.
- **Two ways to do one task**: Avoided. Implementation deletes `scripts/related-graph*.ts` and all three `scripts/related-graph*.test.ts` files in the same PR so no transitive graph code coexists with `scripts/local-gate-select.ts`.
- **Importable internals**: Avoided. Glob compilation, path matching, and median helpers stay unexported inside `scripts/local-gate-select.ts`.
- **Hand-synced list**: Avoided. Vitest project specs load dynamically from `vitest.config.ts`, vendor folder tests match dynamically by `src/vendors/<id>/` without listing vendor IDs, and `scripts/test-related.test.ts` retains the directory-scanning guard registration check against `ALWAYS_RUN_TESTS` and `SCOPED_SOURCE_GUARDS`.

### Patch rationale

None. Candidate C replaces the flawed local-transitivity architecture directly rather than patching `scripts/related-graph.ts`.

### Synthesis record

None.

---

## 4. Performance and bounds

1. **Invalidation**: `scripts/local-gate-select.ts` reads live git diff output and the current list of test files on every invocation with zero persistent disk cache. File additions, renames, deletions, and branch switches take effect immediately.
2. **Upper bounds**:
   - Selection inspects only `changedFiles` (typically 1 to 60 paths) against `allTestFiles` (~635 paths) and ~11 `SCOPED_SOURCE_GUARDS` in `O(changedFiles * guards)` time (under `10 ms`, eliminating the `1.6 s` to `3.5 s` AST parse and ~1,616-file in-memory source map).
   - Git output buffers stay bounded by `GIT_MAX_BUFFER_BYTES` (`64 MB`) in `src/shared/limits.ts`.
   - Local Vitest worker forks stay capped by `TEST_RELATED_LOCAL_MAX_WORKERS` (`4`).
   - Selected test file count and local gate target duration have explicit regression bounds in `src/shared/limits.ts`.
3. **Stable front-end references**: Not applicable. This change touches only CLI test scripts, limits constants, and documentation, with zero React selectors, hooks, or web stores modified.
4. **Measured verification**: Section 2 Table B records the full 12-PR real historical baseline and new wall-clock measurements on `6d986a16`. Implementation will re-run the real `scripts/test-related.ts` CLI across all 12 historical PR diffs and record the before and after 12-PR table (including median and worst case) in the PR body.

### New constants in `src/shared/limits.ts`

| Constant | Value | Sizing rationale |
|---|---:|---|
| `LOCAL_GATE_TARGET_MAX_MS` | `120_000` | Upper bound (2 minutes) for the complete 4-command local gate (`lint` + `typecheck` + `test:related` + `verify`) across real PRs. Measured worst case across all 12 historical PRs is `99.11 s` (`33fb616e`), median `70.75 s`. |
| `LOCAL_GATE_MAX_FILES_PER_PR` | `60` | Upper bound on locally selected test files for each of the 12 real historical PRs. Measured range is `27` to `43` files (median `35.5`), leaving room for ~17 future guards while failing immediately if transitive fan-out ever returns. |

Existing constant preserved: `TEST_RELATED_LOCAL_MAX_WORKERS = 4`. Neither `vitest.config.ts` nor `vite.config.ts` imports `src/shared/limits.ts`.

---

## 5. Cross-vendor and cross-platform unification

- **Cross-vendor unification**:
  - `selectFastLocalTests` maps any changed file under `src/vendors/<id>/` (skipping `_common` or `_`-prefixed directories) dynamically to `src/vendors/<id>/<id>.test.ts` when that file exists, in addition to co-located `<stem>.test.ts` files (such as `src/vendors/<id>/driver.test.ts` or `handover.test.ts`).
  - Zero vendor IDs are hardcoded anywhere in `scripts/local-gate-select.ts` or `scripts/test-related.ts`. A future vendor only creates its standard folder `src/vendors/<id>/` and registers in `src/vendors/registry.ts`; both `pnpm test:related` and `src/vendors/contract.test.ts` (in `ALWAYS_RUN_TESTS`) cover it automatically.
- **Cross-platform unification (`macOS`, `Windows`, `Linux`)**:
  - `toRepoPosixPath` normalizes Windows backslashes (`\`) and leading `./` before matching project globs, co-located paths, or scoped guards.
  - `loadVitestProjectSpecs` evaluates `vitest.config.ts` under the active `platform` (`process.platform`, injectable for cross-platform tests), so Windows-excluded eval specs (`test/eval/{isolation,cli,selftest,fakes}.test.ts`) are never passed to Vitest on `win32`.
  - `scripts/test-related.ts` preserves POSIX process-group cleanup (`-pgid`) and Windows `taskkill.exe /pid <pid> /t /f`, plus `canonicalizeVitestInvocation` for symlinked directories on macOS and Linux.

---

## 6. Deletions

During implementation (same PR), delete all superseded transitive-graph code, tests, docs, and policy clauses so old and new paths never coexist:

- Delete `scripts/related-graph.ts` (652 lines).
- Delete `scripts/related-graph-ast.ts` (981 lines).
- Delete `scripts/related-graph-paths.ts` (739 lines).
- Delete `scripts/related-graph.test.ts` (590 lines).
- Delete `scripts/related-graph-followups.test.ts` (997 lines), migrating its `runVitest` direct-`SIGTERM` process-group cleanup regression test and its repo directory-scanning guard registration test into `scripts/test-related.test.ts`.
- Delete `scripts/related-graph-query-suffix.test.ts` (242 lines).
- Delete `docs/test-related-fanout-design.md` and remove its index entry in `docs/README.md`.
- Remove `related-graph.ts` imports, `readCodeSources`, `resolveMergeBase`, `createBaseFileReader`, `findReferencingFiles`, `referenceNeedles`, `formatExplainLines` (old signature), and the `fullSuite` local branch from `scripts/test-related.ts`.
- Remove the transitive `related-graph.ts` / `oxc-parser` description and remove the local load-induced forced full-rerun clause from `AGENTS.md` and `docs/review-and-merge.md`.
- Update `CONTRIBUTING.md` to drop the "every test affected by your branch" and "unless `pnpm test:related` decides to" wording.

---

## 7. Skeleton files

Files created or updated in this planning commit:

- `docs/fast-local-gate-design.md`: Design document with 12-PR empirical baseline, candidate comparison, deletion inventory, local-versus-cloud division, and verification plan.
- `docs/README.md`: Indexes `docs/fast-local-gate-design.md` under Testing.
- `src/shared/limits.ts`: Exports `LOCAL_GATE_TARGET_MAX_MS = 120_000` and `LOCAL_GATE_MAX_FILES_PER_PR = 60`.
- `scripts/local-gate-select.ts`: Compiling typed skeleton exporting `selectFastLocalTests`, `formatFastExplainLines`, `loadVitestProjectSpecs`, `resolveLocalConcurrency`, `parseTestRelatedArgs`, `evaluateGateBudget`, `toRepoPosixPath`, `SCOPED_SOURCE_GUARDS`, `BENCHMARK_HISTORICAL_PRS`, and `ENV_TEST_MAX_WORKERS`.
- `scripts/fast-local-gate.acceptance.test.ts`: Runnable pre-implementation acceptance test suite mapping S1 through S9 (failing against the skeleton and current repo state) and unchanged regressions R1 and R2 (passing before and after implementation).

Files to modify or delete during the implementation step (untouched in this planning commit so existing runtime behavior remains intact):

- `scripts/local-gate-select.ts`: Implement all skeleton function bodies.
- `scripts/test-related.ts`: Switch to `scripts/local-gate-select.ts` and remove transitive graph and `fullSuite` paths.
- `scripts/test-related.test.ts`: Update unit tests for the new selector and migrate the `SIGTERM` process-group cleanup and source-guard registration regressions from `scripts/related-graph-followups.test.ts`.
- Delete `scripts/related-graph.ts`, `scripts/related-graph-ast.ts`, `scripts/related-graph-paths.ts`, `scripts/related-graph.test.ts`, `scripts/related-graph-followups.test.ts`, `scripts/related-graph-query-suffix.test.ts`, and `docs/test-related-fanout-design.md`.
- Update `AGENTS.md`, `docs/review-and-merge.md`, `CONTRIBUTING.md`, and `docs/README.md`.

---

## 8. Verification plan

### Acceptance scenarios

Every scenario below follows the three-part format (first, next, result) and maps directly to the quoted user sentences in Section 1 and settled rules.

- **S1: All 12 real historical PR samples stay bounded with zero transitive blow-up (maps to user quote 1 and quote 2)**:
  - *First*: Extract the exact `git diff <sha>^ <sha>` file lists for all 12 historical PRs in `BENCHMARK_HISTORICAL_PRS` (including `5cb98a8c`, `1bd1d2a3`, `33fb616e`, `4a3fdac6`, and `7d635bb8`) against the real repository's tracked test files and `vitest.config.ts` projects.
  - *Next*: Run `selectFastLocalTests` on each of the 12 PR diffs.
  - *Result*: Every PR selects at most `LOCAL_GATE_MAX_FILES_PER_PR` (`60`) test files, the 12-PR median is at most `45` files, `5cb98a8c` selects at most `45` files, every directly changed existing test file and every `ALWAYS_RUN_TESTS` guard is included, and `33fb616e` (which edits `vitest.config.ts`) stays bounded instead of expanding to 635 specs.
- **S2: Direct changed tests, co-located tests, dynamic vendor tests, and scoped guards are selected without shared-hub fan-out (maps to user quote 2 and cross-vendor category)**:
  - *First*: Provide edits to a test file, a production module with a co-located `.test.ts`/`.test.tsx`, a synthetic vendor module `src/vendors/acme/driver.ts` with `src/vendors/acme/acme.test.ts`, a web component under `src/web/components/`, a SQL file under `migrations/`, `pnpm-lock.yaml`, and a shared hub (`src/shared/limits.ts`) imported by unrelated tests.
  - *Next*: Run `selectFastLocalTests`.
  - *Result*: The changed test, co-located test, `src/vendors/acme/acme.test.ts` (without hardcoding vendor names), matching `SCOPED_SOURCE_GUARDS` (`src/web/**` UI guards, `win32.test.ts`, `migrate.test.ts`, `staged-lockfile.test.ts`), and `ALWAYS_RUN_TESTS` are selected; unrelated tests that only import `src/shared/limits.ts` are excluded.
- **S3: Config, manifest, and `setupFiles` edits never trigger a local full-suite sweep and emit cloud-fallback notes (maps to state and config-change category)**:
  - *First*: Change `vitest.config.ts`, `vite.config.ts`, `tsconfig.json`, `package.json`, `pnpm-lock.yaml`, `test/clean-env.ts`, `test/spawn-guard.ts`, or `src/web/test-setup.ts`.
  - *Next*: Run `selectFastLocalTests`.
  - *Result*: Only directly matching tests, scoped guards, and `ALWAYS_RUN_TESTS` are selected (never all project or repo specs), and `cloudFallbackNotes` explicitly informs the developer that cloud CI (`check (ubuntu 1/4..4/4)`) runs the full suite.
- **S4: Malformed and dirty inputs are handled safely without failing closed to a full sweep (maps to malformed and dirty-data category)**:
  - *First*: Pass deleted test paths, non-existent changed source paths, duplicate paths with `./` or Windows `\` separators, an invalid `BELLWOOD_TEST_MAX_WORKERS` value (`"0"`, `"abc"`, `"-2"`), and a missing `--base` flag value.
  - *Next*: Invoke `selectFastLocalTests`, `resolveLocalConcurrency`, and `parseTestRelatedArgs`.
  - *Result*: Missing or deleted test paths are excluded cleanly, duplicates collapse to sorted POSIX paths, invalid `BELLWOOD_TEST_MAX_WORKERS` throws `RangeError`, and `--base` without a value throws an explicit `Error`.
- **S5: Bounded local concurrency, diagnostic flags, and clean interrupted runs (maps to restart-mid-operation category)**:
  - *First*: Evaluate `resolveLocalConcurrency` across local CPU counts (2, 4, 10, 16), CI (`CI=true`), explicit CLI flags (`--maxWorkers=6`, `--no-file-parallelism`), and `BELLWOOD_TEST_MAX_WORKERS=3`; parse `--base`, `--dry-run`, `--explain`; format causal lines with `formatFastExplainLines`.
  - *Next*: Inspect returned plans and confirm `scripts/test-related.ts` keeps stateless runs with `finally` temp-dir cleanup and process-group reaping on `SIGTERM`.
  - *Result*: Precedence is strictly CLI over env over CI over local default (`clamp(floor(cpus / 2), 1, min(TEST_RELATED_LOCAL_MAX_WORKERS, testFileCount))`), `--explain` shows clear reason labels for every selected test, and interrupted runs leave zero stale cache or orphan child processes.
- **S6: Cross-platform path normalization and `win32` exclusions (maps to cross-platform category)**:
  - *First*: Load real `vitest.config.ts` specs via `loadVitestProjectSpecs` for `"win32"`, `"darwin"`, and `"linux"`, and pass Windows-style backslash paths targeting `test\eval\isolation.test.ts` and `test\eval\checks.test.ts`.
  - *Next*: Run `selectFastLocalTests` under each platform.
  - *Result*: On `win32`, `test/eval/{isolation,cli,selftest,fakes}.test.ts` are excluded from `testFiles`; on `darwin` and `linux`, they are included when directly changed or co-located.
- **S7: End-to-end 12-PR gate budget evaluator rejects toy benchmarks and over-budget runs (maps to user quote 1 and hard real-workload acceptance)**:
  - *First*: Pass (a) a complete 12-PR measurement set matching all `BENCHMARK_HISTORICAL_PRS` within `LOCAL_GATE_MAX_FILES_PER_PR` (`60`), median `<= 45`, and `LOCAL_GATE_TARGET_MAX_MS` (`120_000` ms), (b) a synthetic 1-PR measurement omitting 11 commits, and (c) a 12-PR set where one sample exceeds `120_000` ms or `60` files.
  - *Next*: Run `evaluateGateBudget`.
  - *Result*: Case (a) returns `ok: true` with exact median and worst-case stats; case (b) returns `ok: false` listing the missing real PR SHAs; case (c) returns `ok: false` naming the over-budget commit.
- **S8: Superseded transitive AST graph files, tests, and design doc are deleted in the same PR (maps to deletion rule)**:
  - *First*: Inspect the repository tree and `scripts/test-related.ts` imports after implementation.
  - *Next*: Check file existence and import statements.
  - *Result*: `scripts/related-graph.ts`, `scripts/related-graph-ast.ts`, `scripts/related-graph-paths.ts`, `scripts/related-graph.test.ts`, `scripts/related-graph-followups.test.ts`, `scripts/related-graph-query-suffix.test.ts`, and `docs/test-related-fanout-design.md` do not exist; `scripts/test-related.ts` imports `./local-gate-select.ts` with zero references to `./related-graph.ts`.
- **S9: Policy docs drop transitive local graph and forced local load-induced full reruns while preserving cloud 4-shard fallback and anti-flake rules (maps to user quote 2)**:
  - *First*: Read `AGENTS.md`, `docs/review-and-merge.md`, and `CONTRIBUTING.md`, plus a negative-control fixture retaining the old forced local full-rerun clause.
  - *Next*: Validate policy clauses.
  - *Result*: Real docs no longer mandate `related-graph.ts` or local full reruns after local load failures, explicitly pair the fast local gate with cloud 4-shard full CI (`check (ubuntu 1/4..4/4)`), keep `gh run rerun` forbidden, and satisfy `src/docs-guard.test.ts`; the negative-control fixture fails validation.
- **R1 (Unchanged regression): Cloud CI runs 4-shard full Vitest suite unconditionally on every PR and on macOS nightly/release**:
  - *First*: Parse `.github/workflows/check.yml` and `.github/workflows/macos.yml`.
  - *Next*: Assert shard matrices, PR trigger filters, and required commands.
  - *Result*: `check.yml` runs `shard: [1/4, 2/4, 3/4, 4/4]` with `pnpm test:ci --shard=...` on every PR to `main` with no `paths` or `paths-ignore`, plus `pnpm lint`, `pnpm typecheck`, `pnpm build`, and `verify-smoke`; `macos.yml` runs `shard: [1/4, 2/4, 3/4, 4/4]` with `pnpm test:ci`.
- **R2 (Unchanged regression): Existing `scripts/test-related.ts` guard existence, sandbox-skip report, symlink canonicalization, and config-limit decoupling remain intact**:
  - *First*: Inspect `ALWAYS_RUN_TESTS`, `sandboxSkipReport`, `canonicalizeVitestInvocation`, `vitest.config.ts`, and `vite.config.ts`.
  - *Next*: Verify each invariant.
  - *Result*: Every file in `ALWAYS_RUN_TESTS` exists on disk, `sandboxSkipReport` deduplicates skipped files and points to `node scripts/wait-checks.ts`, `canonicalizeVitestInvocation` preserves relative args and flags, and neither `vitest.config.ts` nor `vite.config.ts` imports `src/shared/limits.ts`.

#### Required category coverage audit

1. **Two consecutive turns in the same conversation**: Not applicable because `pnpm test:related` is a stateless single-shot developer CLI gate with no conversation turns or session history.
2. **A restart in the middle of the operation**: Covered by S5 (stateless CLI invocation with zero disk cache plus preserved `SIGTERM` process-group teardown and `finally` temp-directory removal in `scripts/test-related.ts`).
3. **A state or configuration change while work or a notice waits in a queue**: Covered by S3 (config, manifest, lockfile, `setupFiles`, and concurrency override edits apply immediately on the next invocation with zero stale cache).
4. **Existing rules or boundaries from `git show origin/main:REVIEW.md`**:
   - *Caches key on identity, have a limit, and retry failures soon* (`Trigger: ..., src/shared/limits.ts, ...`): `scripts/local-gate-select.ts` holds zero cross-run caches; every invocation reads live git diff and file lists fresh.
   - *Growing data has a cap in limits.ts* (`Trigger: ..., src/shared/limits.ts, vitest.config.ts, vite.config.ts, ...`): Adds `LOCAL_GATE_TARGET_MAX_MS` and `LOCAL_GATE_MAX_FILES_PER_PR` to `src/shared/limits.ts` with measured 12-PR sizing math; neither `vitest.config.ts` nor `vite.config.ts` imports `src/shared/limits.ts` (asserted in R2).
   - *Child processes are tracked and gone before cleanup* (`Trigger: ..., scripts/test-related.ts`): `scripts/test-related.ts` preserves `detached: true` process-group spawning on POSIX, `taskkill.exe /t /f` on Windows, `SIGINT`/`SIGTERM` forwarding, and waiting for all Vitest `forks` workers to exit before deleting its temp directory; the direct-`SIGTERM` process-group regression test is migrated to `scripts/test-related.test.ts` before deleting `scripts/related-graph-followups.test.ts`.
   - *Tests wait for events, not for time* (`Trigger: **/*.test.ts, **/*.test.tsx, test/**`): `scripts/fast-local-gate.acceptance.test.ts` asserts deterministic selected file counts, exclusion rules, and pure `evaluateGateBudget` verdicts with zero fixed sleeps and zero `Date.now()` or `performance.now()` duration assertions, passing `src/wall-clock-guard.test.ts`.
   - *Detached child processes and temp dirs stay inside the session boundary* (`Trigger: ..., scripts/**`): `scripts/test-related.ts` creates its sandbox-skip log in a private `mkdtempSync` folder cleaned in `finally` after process-group settlement and never touches shared `/tmp` prefixes.
   - *Planned acceptance scenarios cover every requirement and pass real tests* (`Trigger: **`): Scenarios S1 through S9 and regressions R1 and R2 live as executable assertions in `scripts/fast-local-gate.acceptance.test.ts`, with pre-implementation baseline output recorded in the planning report and PR body.
   - *A guard detects changes to the behavior it protects* (`Trigger: **/*.test.ts, **/*.test.tsx, scripts/**`): S7 includes negative-control inputs (missing PR SHAs and over-budget samples), S9 includes a negative-control policy fixture containing the old forced full-rerun clause, and `scripts/test-related.test.ts` retains the source-scanning guard registration check.
5. **Reopening a closed view after cached data becomes stale**: Not applicable because this change touches no web view, component, or React Query cache.
6. **Large data volume**: Covered by S1 (all 12 real historical PRs across the 635-spec, 1,616-file repository) and existing `scripts/test-related.test.ts` 6,000-untracked-file test; ledger 300-Worker/30k-message sizing does not apply because no ledger tables or queries change.
7. **Malformed or dirty data**: Covered by S4 (deleted/missing paths, duplicate/backslash paths, invalid `BELLWOOD_TEST_MAX_WORKERS`, missing `--base` ref).
8. **Cross-vendor coverage and prompt-cache preservation**: Covered by S2 (dynamic `src/vendors/<id>/<id>.test.ts` mapping covering all 8 registered vendors and synthetic future vendors without hardcoded IDs). Prompt-cache impact is zero because no session prompts, messages, tools, or MCP definitions are modified.
9. **Cross-platform coverage (`macOS`, `Windows`, `Linux`)**: Covered by S6 (Windows path normalization and real `vitest.config.ts` `win32` exclusions) and R1 (Ubuntu 4-shard `check.yml` and macOS 4-shard `macos.yml`).
10. **Cross-entry-point and layout coverage**: Not applicable for web screens, Feishu cards, `hub` CLI, or multi-computer mesh because this change affects only local developer test-gate scripts (`scripts/`) and repository verification docs; CLI flags (`--base`, `--dry-run`, `--explain`, forwarded Vitest flags) are covered by S5.

### Real-environment and real-CLI verification

This change modifies developer test-gate tooling (`scripts/test-related.ts`, `scripts/local-gate-select.ts`) and verification policy docs without touching web UI, vendor CLIs, Feishu, mesh, or desktop shells. Real-environment verification executes the real CLI and Vitest runner locally against the real repository and all 12 historical PR diffs:

- **12-PR real-workload benchmark (real CLI + real Vitest)**: Run `scripts/test-related.ts` (selecting via `selectFastLocalTests`) and real `vitest run --maxWorkers=4` across all 12 historical PRs in `BENCHMARK_HISTORICAL_PRS`, plus real `pnpm lint`, `pnpm typecheck`, and `pnpm verify`, capturing exact selected test counts, exit codes, and wall-clock timings (median and worst case) alongside a terminal output capture proving every sample finishes within the 1 to 2 minute local gate budget.
- **Isolated local workbench smoke (`pnpm verify`)**: Run `pnpm verify` against a real local daemon and headless Chromium, capturing `workbench-smoke.png` and `smoke-runs.txt` to prove the full 4-command local gate passes end to end.
- **Web flows, real vendor CLIs, Feishu, multi-computer mesh, and desktop apps**: Not applicable to this CLI tooling and policy change (no UI screens, vendor drivers, prompts, Feishu handlers, mesh endpoints, or desktop bundles are modified).

### Commands and visual checks

- **Pre-implementation baseline (planning step)**:
  - `pnpm typecheck` (must exit 0)
  - `pnpm exec vitest run scripts/fast-local-gate.acceptance.test.ts src/docs-guard.test.ts src/wall-clock-guard.test.ts src/code-hygiene.test.ts` (S1 through S9 in `scripts/fast-local-gate.acceptance.test.ts` must fail; R1, R2, `src/docs-guard.test.ts`, `src/wall-clock-guard.test.ts`, and `src/code-hygiene.test.ts` must pass)
- **Post-implementation local verification gate**:
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm test:related --dry-run --explain` (verify concise direct + guard output with zero `related-graph` references)
  - `pnpm test:related`
  - `pnpm verify` (capture `workbench-smoke.png` and `smoke-runs.txt`)
  - Full 12-PR real Vitest benchmark recording the complete before and after 12-row table (file counts, median, worst case, and wall-clock durations) in the PR body
- **Cloud CI verification**:
  - `check (ubuntu 1/4)` through `check (ubuntu 4/4)`, `verify-smoke (ubuntu)`, and `migration-claims` all green on the PR head commit.
