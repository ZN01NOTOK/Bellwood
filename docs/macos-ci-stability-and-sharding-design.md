# macOS CI stability fixes and 4-shard expansion

> Snapshot: 2026-11-29 (commit `ff78e7d3`)

## Plan review and decisions

- **Files to review:**
  - [macos-ci-stability-and-sharding-design.md](macos-ci-stability-and-sharding-design.md): Root-cause analysis of both macOS CI failures, workflow-sharding coupling audit, candidate comparison, and verification plan.
  - [README.md](README.md): Adds this design document to the Testing section index.
  - `test/macos-supervisor-harness.ts` and `src/daemon/macos-supervisor-harness.acceptance.test.ts`: Fast-backoff contract generator, event-driven Swift harness source builder, tracked child runner, and acceptance tests for `src/daemon/entry.test.ts:342`.
  - `test/fixtures/progress/replay-protocol.ts` and `test/fixtures/progress/replay-protocol.acceptance.test.ts`: Causal JSON-RPC request-reply replay sequencer and acceptance tests eliminating the `PROGRESS_LOG` race in `src/daemon/progress-pipeline.test.ts:186`.
  - `scripts/verification-matrix-runs.ts` and `scripts/macos-sharding.acceptance.test.ts`: Workflow-derived shard job helpers (`readWorkflowShardJobs`, `readRequiredOfflineJobs`), reusable-workflow platform job counter (`countWorkflowPlatformJobs`), and 4-shard macOS CI acceptance tests.
- **Project Manager plan review:**
  - Every quoted user sentence and settled decision in Section 1 maps to concrete acceptance scenarios (`S1` through `S3`) in Section 8.
  - All ten verification categories from `docs/plan-standard.md` are covered in Section 8, with one-sentence explanations for each category that cannot apply.
  - Section 3 compares genuinely structurally distinct candidates (minimal patches versus day-1 boundary designs) and screens them against `.agents/skills/architect/references/design-red-flags.md`.
- **Decisions needed:** None. Decision card `#567` already settled Option A ("修两处测试竞态并将 macos.yml 改为 4 分片后再发 v0.5.0"). Every change stays inside test harnesses, test replay fixtures, CI workflow sharding, and CI verification scripts, with zero changes to product UI, agent prompts, runtime daemon features, or the `0.5.0` release version.

## 1. User goal

> User request:
> - "跑ci感觉好慢啊，是github机器性能的问题吗"
> - "那直接建16个分片不就行了？如果你这么说，这难道是可以无限的吗"
>
> Settled decision card `#567`:
> - Question: "发 v0.5.0 前修清两处 macOS 高负载测试竞态时，是否顺手将 macos.yml 从 2 分片扩为 4 分片？"
> - Decision: "A：修两处测试竞态并将 macos.yml 改为 4 分片后再发 v0.5.0"
>
> Raw CI failures on `origin/main` (`ff78e7d3b81b4bf66e0d680183cc75b04efc2fde`):
> 1. `nightly.yml` run `46256238615`, job `141325375470` (`macos / macos (2/2)` on `macos-15`, 316 test files, 4,534 tests, `488.40s`): `src/daemon/entry.test.ts:342` failed with `Error: Test timed out in 60000ms.` (`/tmp/macos-ci-fix/nightly-macos-2of2-141325375470.log`).
> 2. `macos.yml` run `46257044516`, job `141327914056` (`macos (1/2)` on `macos-15`, 316 test files, 5,504 tests, `770.61s`): `src/daemon/progress-pipeline.test.ts:186` (`cursor: replays vendor frames into conversation messages and WebSocket status`) failed with `AssertionError` because `childLog` contained only the 3 `cursor/update_todos` replies and missed all 3 `cursor/create_plan` replies (`/tmp/macos-ci-fix/macos-1of2-141327914056.log`).

Fix both macOS CI test failures at their causal roots without fixed sleeps, and expand `.github/workflows/macos.yml` from 2 shards to 4 shards (`1/4` through `4/4`) while deriving shard expectations from workflow YAML and enforcing GitHub Free's 5-job macOS concurrency cap across `release.yml`.

## 2. Current state and history

### Design history

1. **macOS `DaemonSupervisor` test in `src/daemon/entry.test.ts:342-625`:**
   - Original premise: `entry.test.ts:342` compiles `apps/macos/DaemonSupervisor.swift`, `apps/macos/StatusBarController.swift`, and an inline `main.swift` via `/usr/bin/swiftc`, then runs the compiled binary against real `src/daemon/main.ts` processes inside a `60_000ms` Vitest timeout.
   - What changed: Commit `a6826aa2` raised the sibling Swift supervisor test in `src/daemon/ui-server/auth-status.test.ts:302-339` to `120_000ms` because compiling Swift and running a crash-loop binary took `29-40s` on `macos-15` (and reached `50,357ms` in Log 2). That sibling test also uses `fastCrashContract` (`crashBackoffMs: [100, 200, 400, 800, 1600, 3000]`) in `apps/macos/Tests/SupervisorTests.swift:683-708`. By contrast, `entry.test.ts:342` was left on the `60_000ms` timeout and still uses the production `apps/desktop/contract.json` (`crashBackoffMs: [1000, 2000, 4000, 8000, 16000, 30000]`), burning `16.0s` of idle crash-backoff waits plus `2.0s` of `pumpRunLoop` waits before counting `swiftc` and 8 Node process launches.
   - Prior patch: Commit `9764f529` fixed a menu-bar timing race in `entry.test.ts:415-427` by introducing `menuBarState`, updated inside `onStateChange`. However, `entry.test.ts:442-454` still polls `menuBarState` every `50ms` to capture `.restarting(attempt: 1)` titles instead of capturing them inside `onStateChange`, and `entry.test.ts:542-560` does not kill the spawned `supervisor-harness` process if Vitest aborts the test on timeout.
2. **Cursor progress-pipeline replay in `src/daemon/progress-pipeline.test.ts` and `test/fixtures/progress/replay-cli.cjs`:**
   - Original premise: Commit `25fa8da4` added `progress-pipeline.test.ts` and a tiny standalone `replay-cli.cjs` to replay recorded vendor frames through real daemon drivers and inspect `childLog` (`PROGRESS_LOG`).
   - What changed: For Cursor, `progress-pipeline.test.ts:62-67` concatenates `cursorNotification`, `cursor-todo.live.jsonl` (3 `cursor/update_todos` JSON-RPC requests with `id: 0, 1, 2`), and `cursor-create-plan.live.jsonl` (3 `cursor/create_plan` JSON-RPC requests with `id: 0, 1, 2`). Unlike `src/vendors/_common/acp/fixtures/fake-acp-agent.ts:283-294`, which awaits each `client.request(...)` and logs the response before resolving `session/prompt`, `replay-cli.cjs:11-14, 55-58` writes all 29 frames synchronously to stdout and immediately replies `{ stopReason: "end_turn" }` to `session/prompt`.
   - Resulting race: Inside `@agentclientprotocol/sdk` (`dist/core/jsonrpc.js:563-572, 613-621, 752-774`), `Connection.receive()` dispatches incoming JSON-RPC requests asynchronously without awaiting them onto a serialized `writeQueue`, while resolving the `session/prompt` response synchronously. Consequently, `runAcpPromptTurn` (`src/vendors/_common/acp/turn.ts:28-62`) emits `turn.ended` and `progress-pipeline.test.ts:140` calls `readFileSync(log, "utf8")` while the later `cursor/create_plan` replies are still sitting in `writeQueue`, the OS stdin pipe, or `replay-cli.cjs`'s unread stdin buffer. Blasting two concatenated recordings concurrently also puts duplicate in-flight request IDs (`0`, `1`, `2`) into `Connection.incomingRequests.set(message.id, ...)` (`jsonrpc.js:682`).
3. **macOS CI sharding in `.github/workflows/macos.yml` and `scripts/verification-matrix-runs.ts`:**
   - Original premise: Commit `60fc1413` extracted `.github/workflows/macos.yml` from `nightly.yml` as a reusable workflow with `shard: [1/2, 2/2]` called by both `nightly.yml` and `release.yml`. At that time, the test suite was smaller and 2 shards fit comfortably.
   - What changed: The suite grew to `632` test files (`~316` files and `4,534-5,504` tests per shard on macOS, taking `488.40s` to `770.61s` per shard). Commit `cdecba47` added `scripts/verification-matrix-runs.ts:63-66`, which hardcoded `"macos.yml": shardJobs("macos (", 2)` and `"check.yml": [...shardJobs("check (ubuntu ", 4), ...]` as a hand-synced copy of the workflow YAML matrices.
   - Concurrency constraint: GitHub Free public repositories allow at most 5 concurrent macOS jobs. Because `release.yml:117-120, 166-169` launches `macos.yml` and `mac-desktop.yml` (1 `macos-15` job) in parallel after `plan`, 4 shards in `macos.yml` (`4 + 1 = 5`) is the exact maximum without queueing or extra install overhead.

### How the race in `replay-cli.cjs` occurs versus causal replay

```mermaid
sequenceDiagram
    participant Child as replay-cli (child)
    participant Pipe as stdio pipes
    participant Driver as AcpSessionDriver / SDK
    participant Test as progress-pipeline.test.ts

    Note over Child,Test: Current fire-and-forget flow (racy under macOS CI load)
    Driver->>Child: session/prompt (id=3)
    Child->>Pipe: write 3x cursor/update_todos (id 0..2) + 3x cursor/create_plan (id 0..2) + prompt result (end_turn)
    Pipe->>Driver: SDK fires 6 async request handlers on writeQueue, resolves prompt result immediately
    Driver->>Test: turn.ended
    Driver-->>Child: writeQueue flushes replies 0..2 (update_todos) first
    Test->>Test: readFileSync(PROGRESS_LOG) sees only replies 0..2, misses create_plan!
    Driver-->>Child: writeQueue flushes replies 0..2 (create_plan) too late

    Note over Child,Test: Planned causal flow (matches real ACP)
    Driver->>Child: session/prompt (id=3)
    loop Each recorded JSON-RPC request frame
        Child->>Driver: send request (id=k)
        Driver->>Child: send JSON-RPC reply (id=k)
        Child->>Child: appendFileSync(PROGRESS_LOG, reply)
    end
    Child->>Driver: send prompt result (end_turn)
    Driver->>Test: turn.ended
    Test->>Test: readFileSync(PROGRESS_LOG) always observes all 6 replies
```

### Core concepts

| State or invariant | Write authority | Duplicated today? | Missing concept |
| --- | --- | --- | --- |
| macOS supervisor test contract & harness lifecycle | `apps/desktop/contract.json` (`AGENT_HUB_DESKTOP_CONTRACT` in `apps/macos/DaemonSupervisor.swift:60`) | Yes: `SupervisorTests.swift` builds a fast test contract while `entry.test.ts:342` uses production backoff inline and leaves its child untracked. | Shared `test/macos-supervisor-harness.ts` owning fast contract overrides, event-driven Swift state capture, tracked process teardown, and the `120_000ms` Swift timeout constant. |
| ACP turn request-reply ordering in progress replay | `test/fixtures/progress/replay-cli.cjs` | Yes: `fake-acp-agent.ts:283-294` awaits every extension request before ending the turn, while `replay-cli.cjs:55-58` blasts frames without waiting. | Typed `test/fixtures/progress/replay-protocol.ts` sequencer that gates each JSON-RPC request frame on its logged reply before advancing or completing `session/prompt`. |
| CI workflow shard matrices & macOS job budget | `.github/workflows/macos.yml`, `.github/workflows/check.yml`, `.github/workflows/release.yml` | Yes: `scripts/verification-matrix-runs.ts:64-66` hardcodes `shardJobs("check (ubuntu ", 4)` and `shardJobs("macos (", 2)`. | Workflow-derived `readWorkflowShardJobs` and `readRequiredOfflineJobs` in `scripts/verification-matrix-runs.ts`, plus `countWorkflowPlatformJobs` guarding the 5-job macOS concurrency cap in `scripts/ci-workflows.test.ts`. |

### Verified evidence

1. **Failure 1 (`src/daemon/entry.test.ts:342`) `[Measured]`:**
   - Inspected `/tmp/macos-ci-fix/nightly-macos-2of2-141325375470.log:1904-1905` and `:5050-5090`: `entry.test.ts:342` timed out at `60095ms` (`Error: Test timed out in 60000ms.`) without any `FAIL:` exit from `supervisor-harness`. The preceding `entry.test.ts` sub-tests all passed (`4242ms` for 2 daemon spawns in `热重启全链路`).
   - Ran `pnpm exec vitest run --reporter=verbose src/daemon/entry.test.ts src/daemon/progress-pipeline.test.ts` on an idle local Apple Silicon Mac: `entry.test.ts:342` took `25,920ms` even with zero CPU contention.
   - Inspected `/tmp/macos-ci-fix/macos-1of2-141327914056.log:3428`: sibling Swift test `src/daemon/ui-server/auth-status.test.ts:302` took `50,357ms` on `macos-15` even with `fastCrashContract` (it passed because commit `a6826aa2` gave it `120_000ms`).
   - Verified `apps/macos/DaemonSupervisor.swift:60-63` already loads a custom contract JSON path from `AGENT_HUB_DESKTOP_CONTRACT`, and `apps/desktop/contract.json:14-16` sets `crashBackoffMs: [1000, 2000, 4000, 8000, 16000, 30000]`, `crashWindowMs: 60000`, `maxCrashesInWindow: 5`.
   - Verified `src/daemon/entry.test.ts:442-454` polls `menuBarState` every `50ms` after `kill(pid1, SIGKILL)` rather than snapshotting titles inside `onStateChange`, and `entry.test.ts:542-560` does not kill `child` in `afterEach`.
2. **Failure 2 (`src/daemon/progress-pipeline.test.ts:186`) `[Measured]`:**
   - Inspected `/tmp/macos-ci-fix/macos-1of2-141327914056.log:3449` and `:6117-6233`: `cursor: replays vendor frames into conversation messages and WebSocket status` failed at `progress-pipeline.test.ts:186` with `childLog` containing `argv` plus exactly 3 entries: `{ reply: { id: 0, result: {} } }`, `{ reply: { id: 1, result: {} } }`, `{ reply: { id: 2, result: {} } }`, and zero `cursor/create_plan` replies.
   - Inspected all fixture files in `test/fixtures/progress/`: only Cursor fixtures emit bidirectional JSON-RPC requests (`cursor-todo.live.jsonl` has `cursor/update_todos` `id=0,1,2`; `cursor-create-plan.live.jsonl` has `cursor/create_plan` `id=0,1,2`; `cursor-turn-1.live.jsonl` has `id=0,1`; `cursor-turn-2.live.jsonl` has `id=2,3`).
   - Inspected `test/fixtures/progress/replay-cli.cjs:11-14, 44-47, 55-58` and `node_modules/@agentclientprotocol/sdk/dist/core/jsonrpc.js:563-572, 613-621, 682, 752-774`: confirmed `replay()` writes all frames and `session/prompt` response in one synchronous tick while the SDK queues request replies asynchronously on `writeQueue` and resolves `session/prompt` immediately.
3. **4-shard coupling audit `[Measured]`:**
   - Ran repository-wide `git grep` for `macos.yml`, `shard`, `1/2`, `2/2`, `REQUIRED_OFFLINE_JOBS`, and `runs-on:.*macos`.
   - Confirmed exact coupling set: `.github/workflows/macos.yml:16` (`shard: [1/2, 2/2]`), `scripts/verification-matrix-runs.ts:66` (`"macos.yml": shardJobs("macos (", 2)`), `scripts/ci-workflows.test.ts:351-357` (validates `macos.yml` reuse but does not assert shard count or macOS concurrency budget), and `scripts/verification-matrix-runs.test.ts:140-166` (tests `check.yml` and `mac-desktop.yml`, never `macos.yml`).
   - Confirmed `.github/workflows/macos.yml:38` already names failure artifacts `vitest-junit-macos-${{ strategy.job-index }}` (unique across 4 shards), `.github/workflows/release.yml:23` already includes `.github/workflows/macos.yml` in `pull_request.paths`, and `docs/verification-matrix.json:23` does not hardcode a shard count.

## 3. Reference designs and approach comparison

### Reference designs

1. **Vitest sharding and GitHub-hosted runner concurrency limits ([vitest.dev/guide/cli.html#shard](https://vitest.dev/guide/cli.html#shard), [docs.github.com/en/actions/concepts/runners/github-hosted-runners](https://docs.github.com/en/actions/concepts/runners/github-hosted-runners)):** Vitest splits test files deterministically across `--shard=k/N`, while GitHub Free public repositories cap concurrent macOS runner jobs at 5. Setting `N` above the concurrency cap minus sibling macOS jobs (`mac-desktop.yml`) forces extra shards into runner queues while multiplying checkout and `pnpm install` overhead.
2. **JSON-RPC 2.0 bidirectional request-response framing in LSP/ACP test harnesses ([jsonrpc.org/specification](https://www.jsonrpc.org/specification), [microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/](https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/)):** In bidirectional JSON-RPC protocols, a server-to-client request carrying an `id` is a blocking RPC whose response must be received before continuing dependent turn steps, and request IDs must be unique among concurrently in-flight requests. Bellwood's own `src/vendors/_common/acp/fixtures/fake-acp-agent.ts:283-294` follows this model by awaiting each `client.request(...)`.
3. **Configurable supervision timing contracts in Erlang/OTP ([erlang.org/doc/apps/stdlib/supervisor.html](https://www.erlang.org/doc/apps/stdlib/supervisor.html)):** Production supervisors use multi-second restart intensity and backoff windows, while integration tests inject compressed timing parameters through the same configuration boundary so circuit-breaker transitions execute deterministically without burning tens of seconds in wall-clock sleeps. Bellwood's `apps/macos/DaemonSupervisor.swift:60` already exposes `AGENT_HUB_DESKTOP_CONTRACT` for this purpose.

### Approach comparison

| Candidate | Failure 1 (`entry.test.ts:342`) | Failure 2 (`progress-pipeline.test.ts:186`) | 4-shard expansion (`macos.yml`) | Verdict |
| --- | --- | --- | --- | --- |
| **A. Minimal patch** | Raise `entry.test.ts:342` timeout from `60_000` to `120_000` only. Keeps `16s` of idle backoff sleeps, the `50ms` `.restarting` polling race, and untracked harness child cleanup. | Poll `readFileSync(log)` inside `vi.waitFor` in `progress-pipeline.test.ts` or read after `driver.shutdown()`. Still blasts duplicate JSON-RPC IDs (`0, 1, 2`) concurrently and disagrees with real ACP request-reply ordering. | Change `macos.yml` to `[1/4, 2/4, 3/4, 4/4]` and edit `shardJobs("macos (", 4)` in `scripts/verification-matrix-runs.ts:66`. Keeps a hand-synced shard count and no macOS concurrency-cap guard. | **Reject.** Leaves the `replay-cli` protocol violation, polling race, and hand-synced shard list intact. |
| **B. Boundary-level causal fix and YAML-derived sharding (Day-1 design, Recommended)** | Add `test/macos-supervisor-harness.ts` using `AGENT_HUB_DESKTOP_CONTRACT` with fast crash backoffs (`[100, 200, 400, 800, 200, 200]`), event-driven `.restarting(1)` capture inside `onStateChange`, tracked child teardown on abort, and `MACOS_SUPERVISOR_TEST_TIMEOUT_MS = 120_000`. | Add `test/fixtures/progress/replay-protocol.ts` and `replay-cli.ts` (deleting `replay-cli.cjs`) so ACP turns await and log each JSON-RPC request's reply sequentially before emitting the next frame or `{ stopReason: "end_turn" }`. | Expand `macos.yml` to `[1/4, 2/4, 3/4, 4/4]`, replace hardcoded `shardJobs` in `scripts/verification-matrix-runs.ts` with YAML-derived `readWorkflowShardJobs` and `readRequiredOfflineJobs`, and guard the 5-job macOS concurrency cap with `countWorkflowPlatformJobs`. | **Recommend.** Fixes every root cause at its true boundary and eliminates hand-synced CI metadata. |

### Design red flags screening

- **Shallow module:** Avoided. `test/macos-supervisor-harness.ts` owns contract override validation, event-driven Swift harness generation, and tracked process cleanup; `test/fixtures/progress/replay-protocol.ts` owns bidirectional JSON-RPC turn sequencing and abort settlement; `scripts/verification-matrix-runs.ts` gains cohesive workflow YAML derivation and concurrency counting.
- **Information leakage:** Avoided. Callers pass typed contract overrides or frame arrays and receive structured results without parsing raw Swift stdout or raw workflow YAML dictionaries.
- **Temporal decomposition:** Avoided. Each module groups all invariants for its boundary (contract + harness + teardown; send + wait-reply + abort; YAML parse + contiguous shard validation + platform job count).
- **Pass-through method:** Avoided. Every exported helper validates invariants or drives asynchronous state transitions.
- **Split ownership:** Avoided. `.github/workflows/*.yml` becomes the single owner of shard matrices; `scripts/verification-matrix-runs.ts` derives required offline jobs from it instead of keeping a second copy.
- **Two ways to do one task:** Avoided. Implementation deletes `test/fixtures/progress/replay-cli.cjs` when replacing it with `replay-cli.ts` backed by `replay-protocol.ts`, and deletes the hardcoded `shardJobs` table entries in `scripts/verification-matrix-runs.ts`.
- **Importable internals:** Avoided. Internal parser helpers, timer/waiter queues, and cycle-tracking sets remain unexported.
- **Hand-synced list:** Avoided. `readRequiredOfflineJobs` derives `check.yml` and `macos.yml` shard jobs directly from `.github/workflows/*.yml`, and `scripts/macos-sharding.acceptance.test.ts` plus `scripts/ci-workflows.test.ts` fail if workflow shards drift or exceed the 5-job macOS cap.

## 4. Performance and bounds

None of the changes add persistent caches, database tables, or growing collections. All new helpers operate on bounded inputs: `writeFastSupervisorContract` reads the single small `apps/desktop/contract.json` file; `createAcpTurnReplayer` holds at most one pending JSON-RPC reply waiter at a time (O(1) memory) over a finite single-turn fixture array; `readWorkflowShardJobs` and `countWorkflowPlatformJobs` parse the small repository workflow YAML files with a visited-file `Set` preventing cycles. No new constants in `src/shared/limits.ts` are required. Expanding `macos.yml` from 2 shards to 4 shards halves the per-shard test file count (~316 to ~158 files per shard), reducing both wall-clock duration and per-runner parallel CPU pressure.

## 5. Cross-vendor and cross-platform unification

- **Cross-vendor (`src/shared/vendors.ts`):** `test/fixtures/progress/replay-protocol.ts` is vendor-agnostic JSON-RPC 2.0 / ACP turn sequencing. It handles Cursor's `cursor/update_todos` and `cursor/create_plan` requests today and automatically covers any future ACP vendor that emits server-to-client JSON-RPC requests during a turn, without per-vendor forks in the replay sequencer. Existing replay paths for all 8 registered vendors (`claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`) stay exercised in `src/daemon/progress-pipeline.test.ts`. Future vendors adding progress replay frames register their fixture entry in `src/daemon/progress-pipeline.test.ts` and implement no extra replay transport code.
- **Cross-platform (`macOS`, `Windows`, `Linux`):**
  - `test/fixtures/progress/replay-cli.ts` is launched via `writeExecutableNodeScript` in `test/fake-cli-shim.ts`, which generates a `#!<node>` script on POSIX (`darwin`, `linux`) and a `.mjs` plus `.cmd` shim on `win32`.
  - `scripts/verification-matrix-runs.ts` uses POSIX-normalized paths and runs identically on Linux (`check.yml`), Windows (`windows.yml`), and macOS (`macos.yml`).
  - `test/macos-supervisor-harness.ts` runs its contract and source builders cross-platform in unit tests, while `src/daemon/entry.test.ts:342` keeps `it.skipIf(process.platform !== "darwin")` for `/usr/bin/swiftc` and `AppKit` execution.

## 6. Deletions

In the implementation step (same PR):

- Delete `test/fixtures/progress/replay-cli.cjs` once `test/fixtures/progress/replay-cli.ts` (backed by `test/fixtures/progress/replay-protocol.ts`) replaces it in `src/daemon/progress-pipeline.test.ts`.
- Delete the hardcoded `shardJobs("check (ubuntu ", 4)` and `shardJobs("macos (", 2)` entries (and the unused `shardJobs` helper) in `scripts/verification-matrix-runs.ts`, replacing them with `readRequiredOfflineJobs`.
- Delete the inline `main.swift` string literal and untracked `spawn` logic in `src/daemon/entry.test.ts:367-560`, replacing them with `test/macos-supervisor-harness.ts`.

## 7. Skeleton files

- `test/macos-supervisor-harness.ts`: Typed contract override builder, event-driven Swift harness source generator, tracked child runner, and `120_000ms` timeout constant for the macOS `DaemonSupervisor` test.
- `src/daemon/macos-supervisor-harness.acceptance.test.ts`: Runnable acceptance tests for `S1` (fast contract generation, event-driven `.restarting(1)` capture, tracked child cleanup, `entry.test.ts` wiring) and unchanged-rule regression `R1`.
- `test/fixtures/progress/replay-protocol.ts`: Typed bidirectional JSON-RPC request detector and causal single-request-at-a-time ACP turn replay controller.
- `test/fixtures/progress/replay-protocol.acceptance.test.ts`: Runnable acceptance tests for `S2` (request detection, concatenated Cursor duplicate-ID replay under async reply delays, two-turn replay, mid-turn abort, `progress-pipeline.test.ts` wiring) and unchanged-rule regression `R2`.
- `scripts/verification-matrix-runs.ts`: Adds exported `RequiredWorkflowJob`, `readWorkflowShardJobs`, `readRequiredOfflineJobs`, `countWorkflowPlatformJobs` skeletons, and optional `workflowsDir` on `verifyRecordedRunsOnline`.
- `scripts/macos-sharding.acceptance.test.ts`: Runnable acceptance tests for `S3` (`macos.yml` 4-shard matrix, YAML-derived shard derivation with malformed negative controls, reusable-workflow macOS concurrency cap including a 16-shard negative control, and 4-shard `verifyRecordedRunsOnline` missing-shard negative control) and unchanged-rule regression `R3`.

## 8. Verification plan

### Acceptance scenarios

- **S1 (Failure 1 and user CI speed question: fast-backoff event-driven macOS supervisor test with tracked teardown):**
  - *First:* Call `writeFastSupervisorContract(dir)` to generate a test contract from `apps/desktop/contract.json` with fast `crashBackoffMs` (`[100, 200, 400, 800, 200, 200]`), inspect `buildSupervisorHarnessSwiftSource()`, and run `runTrackedSupervisorHarness(...)` against both a normal binary and a hung child aborted mid-run.
  - *Next:* Run `src/daemon/entry.test.ts:342` on macOS using the fast contract, event-driven `.restarting(1)` capture inside `onStateChange`, tracked child cleanup, and `MACOS_SUPERVISOR_TEST_TIMEOUT_MS` (`120_000ms`).
  - *See:* `writeFastSupervisorContract` preserves all production invariants (`product`, `protocolVersion`, `maxCrashesInWindow: 5`, `crashWindowMs: 60_000`, `reloadExitCode: 75`) while rejecting invalid overrides; `runTrackedSupervisorHarness` terminates aborted children cleanly without leaking PIDs; and `entry.test.ts:342` passes with all existing assertions intact well below the `120_000ms` timeout (local runtime drops from `~26s` to `~10s`).
- **S2 (Failure 2 and decision `#567`: causal request-reply gated ACP progress replay across all 8 vendors):**
  - *First:* Feed `cursorNotification`, `cursor-todo.live.jsonl` (`id: 0, 1, 2`), and `cursor-create-plan.live.jsonl` (`id: 0, 1, 2`) into `createAcpTurnReplayer` while delaying client JSON-RPC replies asynchronously across turns (`cursor-turn-1.live.jsonl` then `cursor-turn-2.live.jsonl`) and also triggering a mid-turn `abort()`.
  - *Next:* Run `src/daemon/progress-pipeline.test.ts` end to end across all 8 vendors using `replay-cli.ts` backed by `replay-protocol.ts`.
  - *See:* At most one JSON-RPC request is in flight at any instant, every reply is logged via `onReplyLogged` before the next request or `{ stopReason: "end_turn" }` is emitted, mid-turn `abort()` rejects promptly without hanging, and `progress-pipeline.test.ts` observes all 6 Cursor replies (`3` `cursor/update_todos` + `3` `cursor/create_plan`) deterministically on every run.
- **S3 (User 16-shard question and decision `#567`: 4-shard `macos.yml`, YAML-derived verification, and 5-job macOS concurrency cap):**
  - *First:* Inspect `.github/workflows/macos.yml` and run `readWorkflowShardJobs`, `readRequiredOfflineJobs`, and `countWorkflowPlatformJobs` against `.github/workflows/` and temporary negative-control workflow fixtures (a non-contiguous `["1/3", "3/3"]` matrix, a 16-shard `macos.yml`, and a cyclic reusable workflow).
  - *Next:* Run `verifyRecordedRunsOnline` against a 4-shard `macos.yml` run with all 4 shards passing, and again with `macos (3/4)` missing or skipped.
  - *See:* `macos.yml` declares `["1/4", "2/4", "3/4", "4/4"]` with `--shard=${{ matrix.shard }}` and unique per-shard artifact names; `readRequiredOfflineJobs` derives all 4 shards directly from YAML and fails closed on non-contiguous shards; `countWorkflowPlatformJobs` reports `4` for `macos.yml` and `5` for `release.yml` (`<= 5`), while rejecting the 16-shard fixture (`16 > 5`) and cyclic workflows; and `verifyRecordedRunsOnline` passes only when all 4 shards succeed.

### Coverage across the ten required categories

1. **Two consecutive turns in the same conversation:** Covered by `S2` (`cursor-turn-1.live.jsonl` followed by `cursor-turn-2.live.jsonl` through `createAcpTurnReplayer` and `src/daemon/progress-pipeline.test.ts`'s two-turn suite across all 8 vendors).
2. **A restart in the middle of the operation:** Covered by `S1` (`entry.test.ts:342` exercising `SIGKILL` auto-restart, manual `restartDaemon`, and 5-crash circuit breaking on real `DaemonSupervisor` + real `src/daemon/main.ts` daemons) and `S2` (mid-turn `abort()` / stdin EOF teardown).
3. **A state or configuration change while work or a notice waits in a queue:** Covered by `S1` (capturing `.restarting(attempt: 1)` menu-bar titles directly inside `onStateChange` while subsequent `.running` updates may already be queued on `DispatchQueue.main`) and `S3` (changing workflow shard configuration in YAML automatically propagating to `readRequiredOfflineJobs` without manual sync).
4. **Existing rules or boundaries from `REVIEW.md` on `origin/main`:**
   - *Review mechanism and its gate (`.github/**`):* `.github/workflows/macos.yml` falls under `.github/**`, so the PR requires a `bellwood/review` stamp after independent review passes; no branch-protection or review-stamp workflow is weakened.
   - *Tests wait for events, not for time (`**/*.test.ts`, `test/**`):* Zero fixed sleeps are added; `replay-protocol.ts` awaits actual JSON-RPC reply events, `buildSupervisorHarnessSwiftSource()` captures `.restarting(1)` directly in `onStateChange`, `MACOS_SUPERVISOR_TEST_TIMEOUT_MS` (`120_000ms`) provides more than twice the measured CI runtime, and `src/wall-clock-guard.test.ts` stays green.
   - *Child processes are tracked and gone before cleanup (`test/**`):* `runTrackedSupervisorHarness` registers child process cleanup on abort/exit so `supervisor-harness` and its owned daemon exit before `rmSync(dir)`.
   - *Detached child processes and temp dirs stay inside the session boundary (`scripts/**`):* No temp-dir deletion outside `mkdtempSync` prefixes or process-tag changes occur in `scripts/`.
   - *A guard detects changes to the behavior it protects (`**/*.test.ts`, `scripts/**`):* `S3` includes explicit negative controls for missing shards (`macos (3/4)` omitted or skipped), non-contiguous shard matrices (`["1/3", "3/3"]`), 16-shard concurrency overflow, and cyclic workflow references.
   - *A passing verification result identifies the check that ran (`scripts/verification-matrix*.ts`, `.github/workflows/**`):* `S3` verifies that `verifyRecordedRunsOnline` checks every shard derived from `macos.yml` (`1/4` through `4/4`) and fails when any shard step is missing or skipped while other shards succeed.
   - *Planned acceptance scenarios cover every requirement and pass real tests (`**`):* Every quoted user sentence, decision `#567`, matching `REVIEW.md` rule, and applicable category maps to runnable acceptance tests with a recorded failing pre-implementation baseline.
5. **Reopening a closed view after cached data becomes stale:** Not applicable because no web UI view, React Query cache, or frontend state hook is modified.
6. **Large data volume sized for one month of continuous use:** Not applicable because no SQLite ledger table, message pagination query, or persistent snapshot collection is modified, and all new helpers process finite single-turn fixtures or repository workflow YAML files.
7. **Malformed or dirty data:** Covered by `S1` (`writeFastSupervisorContract` rejects empty or non-positive `crashBackoffMs` overrides), `S2` (`isAgentJsonRpcRequest` rejects `null`, primitives, missing/empty `method`, and `id: null`), and `S3` (`readWorkflowShardJobs` and `countWorkflowPlatformJobs` fail closed on malformed/non-contiguous shard arrays and cyclic workflow references).
8. **Cross-vendor coverage across all 8 registered vendors and prompt-cache preservation:** `src/daemon/progress-pipeline.test.ts` runs across all 8 registered vendors in `src/shared/vendors.ts` (`claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`). No session prompt, tool list, MCP definition, or outbound user-message builder (`src/daemon/prompt.ts` and `src/vendors/**`) is modified, so prompt-cache `TokenUsage.cacheRead` is unaffected across all 8 vendors.
9. **Cross-platform coverage (`macOS`, `Windows`, `Linux`):** Covered by running `replay-protocol.ts`, `progress-pipeline.test.ts` (using `writeExecutableNodeScript` for POSIX shebangs and Windows `.cmd` shims), and `scripts/verification-matrix-runs.ts` across Ubuntu (`check.yml`), Windows (`windows.yml`), and macOS (`macos.yml`), while keeping Swift compilation properly gated on `darwin`.
10. **Cross-entry-point and layout coverage:** Not applicable to wide/narrow web layouts, Feishu cards, `hub` CLI subcommands, or multi-computer mesh because no UI layout, Feishu handler, `hub` command, or mesh module is changed; CI workflow entry points (`macos.yml`, `nightly.yml`, `release.yml`, `scripts/verification-matrix.ts check --verify-runs`) are covered by `S3`.

### Real-environment and real-CLI verification

- **Real macOS Swift compilation and real daemon supervision (`S1`):** Run `src/daemon/entry.test.ts` (compiling real `apps/macos/DaemonSupervisor.swift` and `apps/macos/StatusBarController.swift` with `/usr/bin/swiftc` and supervising real `src/daemon/main.ts` processes) locally on macOS and in cloud `macos.yml` (`macos-15`, 4 shards), capturing full command output and verifying runtime reduction.
- **Real ACP driver + child process replay under parallel load (`S2`):** Run `src/daemon/progress-pipeline.test.ts` across all 8 vendors locally on macOS (including repeated iterations under concurrency) and across cloud CI (`check.yml` Ubuntu 4 shards, `macos.yml` 4 shards). No real vendor CLI binaries are required because no vendor driver (`src/vendors/**`) changes; `progress-pipeline.test.ts` exercises the real `AcpSessionDriver` and real `createUiServer` / SQLite ledger against recorded vendor frames.
- **Isolated local Bellwood web smoke (`pnpm verify`):** Run `pnpm verify` against a throwaway data directory with headless Chromium and WebKit, capturing start-to-finish screenshot artifacts per `.agents/skills/verify/SKILL.md`.
- **Cloud macOS 4-shard workflow verification (`S3`):** Verify `.github/workflows/release.yml` PR `plan` job and `scripts/ci-workflows.test.ts` + `scripts/verification-matrix-runs.test.ts` in cloud CI; live 4-shard `macos.yml` execution runs on `workflow_dispatch` / `nightly.yml` / release-candidate tags.
- **Prompt-cache preservation gate:** Not triggered because zero files affecting session prompts, messages, tools, or MCP definitions are modified.

### Commands and visual checks

- Typecheck and lint: `pnpm typecheck && pnpm lint`
- Acceptance test files:
  - `pnpm exec vitest run src/daemon/macos-supervisor-harness.acceptance.test.ts test/fixtures/progress/replay-protocol.acceptance.test.ts scripts/macos-sharding.acceptance.test.ts`
- Target and regression suites:
  - `pnpm exec vitest run src/daemon/entry.test.ts src/daemon/progress-pipeline.test.ts scripts/ci-workflows.test.ts scripts/verification-matrix-runs.test.ts scripts/verification-matrix.test.ts src/docs-guard.test.ts src/wall-clock-guard.test.ts src/code-hygiene.test.ts`
- Final local gate (implementation step before push): `pnpm lint`, `pnpm typecheck`, `pnpm test:related`, and `pnpm verify` (with start-to-finish Playwright screenshot evidence).
