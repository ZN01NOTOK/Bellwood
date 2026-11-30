# Separate `hub graph patch` step edits from automatic Worker dispatch

> Snapshot: 2026-11-30 (commit `6d986a16`)

## Plan review and decisions

### Files to review

- [docs/graph-patch-no-implicit-start-design.md](graph-patch-no-implicit-start-design.md): Records the `/how` architecture trace, design history, candidate comparison, deletion list, and verification plan.
- [docs/README.md](README.md): Indexes this design document under Architecture and security.
- [src/daemon/ledger/task-graphs/patch.ts](../src/daemon/ledger/task-graphs/patch.ts): Defines the module invariant and typed `formatUpdatedWaitingPmHint` code skeleton for keeping `updateSteps` separate from step dispatch.
- [src/daemon/ledger/task-graph-patch-no-implicit-start.test.ts](../src/daemon/ledger/task-graph-patch-no-implicit-start.test.ts): Executable acceptance tests (failing against pre-implementation code) and unchanged-behavior regression tests (passing against pre-implementation code).

### Project Manager plan review

Before implementation starts, the Project Manager verifies three criteria:

1. Every quoted user sentence and settled rule in Section 1 maps to at least one acceptance scenario in Section 8.
2. Every applicable verification category in Section 8 has at least one scenario, and every non-applicable category states in one sentence why it cannot apply.
3. The candidate designs in Section 3 are structurally distinct, and one candidate is the day-one design.

### Decisions needed

None. Decision card #576 already settled the user-visible contract ("A（推荐）：拆开两个动作并补清手册，可以写进代码"). Routine implementation choices for the Project Manager to note:

- `patchIn` appends a concise Chinese hint line when `updateSteps` modifies one or more steps that remain in `waiting:pm`, naming `hub worker start --node <firstKey> --graph <id>` so Project Managers do not mistake a pure edit for a dispatch.
- The implementation step updates `src/daemon/ledger/task-graph-fanin-workspace.test.ts:634-640` so that test exercises `graph.patch` (brief edit) followed by `worker.start --node fix1` (explicit dispatch) rather than relying on the removed implicit start.

## 1. User goal

> 「但是说明里并不清楚，到底要不要说明呢，还是把两个步骤分开，补说明就补说明」
>
> Decision card #576: 「A（推荐）：拆开两个动作并补清手册，可以写进代码」

Separate editing an existing step's specification (`hub graph patch` with `updateSteps`) from starting a step that is paused in `waiting` (`hub worker start --node`), so `updateSteps` never implicitly resets a `waiting` step to `pending` or dispatches a Worker regardless of Worker history. Clarify the exact dispatch boundary across `updateSteps`, `addSteps`, `doneSteps`, `skipSteps`, and `hub worker start --node` in the Task Graph manual and CLI help while preserving project-agnostic copy, byte caps, and prompt-cache stability.

## 2. Current state and history

### Overview and runtime flow

Task Graph mutation and progression span four modules under `src/daemon/ledger/task-graphs/` plus Worker launch and CLI help:

```mermaid
flowchart TD
    PM["PM runs hub graph patch"] --> Patch["patchIn (patch.ts)"]
    Patch --> Plan["planPatch: parse, validate limits, DAG, review targets"]
    Plan --> Apply["applyPatchIn: addSteps, writeUpdateIn, applySkips, edges, doneSteps"]
    Apply --> Recompute["recomputeGraphProgressIn (progress.ts)"]
    Recompute --> Retract["retractIfUpstreamReopened: waiting -> pending only when !upsDone"]
    Recompute --> Advance["advanceReadyStepIn: pending && upsDone only"]
    Advance --> Slot["admitStep / queueStep (slots.ts)"]
    Advance --> Dispatch["autoDispatchIn -> dispatchStepWorkerIn"]
    PMStart["PM runs hub worker start --node"] --> Start["startIn (workers/start.ts)"]
    Start --> Bind["prepareWorkerBind (worker-hooks.ts)"]
    Bind --> Queue["queueWorkerStartIn (slot-queue.ts)"]
    Queue --> Run["resolveStartTask (uses brief or predecessor) -> kickOffWorkerIn"]
```

1. **Patch entry (`src/daemon/ledger/task-graphs/patch.ts`)**: `patchIn` runs synchronously inside a SQLite transaction. `planPatch` parses strict Zod schemas (`spec.ts`), validates limits (`hub-limits.ts`), checks `doneSteps`, removals, additions, edges, DAG acyclicity, per-step updates, and review targets. `applyPatchIn` applies graph title/goal updates, deletions, `addSteps` (`insertStepRow` sets `status = 'pending'`), `updateSteps` (`writeUpdateIn`), `skipSteps` (`applySkips` sets `status = 'done', skipped = 1`), sort order, edges, and `doneSteps` (`markStepDoneIn` sets `status = 'done'`). Finally `patchIn` calls `recomputeGraphProgressIn`, updates delivery notes (`syncDeliveryNoteAfterProgressIn`), publishes `task_graph.updated`, and formats the receipt text.
2. **Progress engine (`src/daemon/ledger/task-graphs/progress.ts`)**: `recomputeGraphProgressIn` walks steps in topological order. If `retractBlockedWaiting` is true (default in `patchIn`) and `!upsDone`, `retractIfUpstreamReopened` retracts a never-worked `waiting` step with no decision back to `pending`. For every step where `status === "pending"` and all incoming edges are `done`, `advanceReadyStepIn` checks pending asks, computes `readyOutcomeOf(node)` (`"start"` if `brief` is non-empty, `"settle"` if decided without `brief` and never worked, else `"pm"`), runs slot admission (`admitStep`), and either queues the step on its slot (`queueStep`), starts a Worker (`autoDispatchIn`), or sets the step to `waiting:pm`.
3. **Explicit node start (`src/hub/parse-worker.ts`, `src/daemon/ledger/workers/start.ts`, `src/daemon/ledger/task-graphs/worker-hooks.ts`, `src/daemon/ledger/task-graphs/slot-queue.ts`)**: `parseWorkerCommand` marks `--title` and `--stdin` optional whenever `--node` is present. `startIn` validates dispatchability via `prepareWorkerBind`, runs slot admission via `queueWorkerStartIn`, and resolves title and task via `resolveStartTask`. When a step has a non-empty `brief`, `resolveStartTask` builds the Worker task directly from `graphGoal`, `nodeTitle`, and `brief` (appending optional `--stdin` text as a PM note). When a step already has prior Workers (`workerIds.length > 0`), `takeoverBaseTask` also reads the step's current `brief` if present, so updated briefs take effect on takeover as well.
4. **Slot queuing (`src/daemon/ledger/task-graphs/slots.ts`, `slot-queue.ts`)**: Slots serialize steps sharing a slot name across all active projects on one computer. `HOLDS_SLOT_SQL` and the SQLite trigger `SLOT_ADMIT_TRIGGER` enforce single-holder admission. `drainSlotsAfterCommit` in `src/daemon/ledger/task-graphs.ts` drains free slots with FIFO waiters after every committed write. `queueWorkerStartIn` admits a manual `worker start --node` immediately when the slot is free, queues it (`status = 'pending', queued_at = t`) when the step has no attached Worker, no prior Workers, and no CLI overrides that auto-dispatch would drop, and refuses with `conflict` otherwise.
5. **Shipped manual and CLI help (`src/shared/task-graph-skill.ts`, `src/hub/registry.ts`)**: `taskGraphSkillBody()` is the single source for both `state/launch/<sessionId>/skills/fusa-task-graph/SKILL.md` and `hub help graph`. `HUB_CLI_REGISTRY` is the single source for `hub help`, `hub help <cmd>`, `hub <cmd> --help`, and `HUB_USAGE`.

### Design history

The implicit start branch in `writeUpdateIn` is a stack of patches whose original premise no longer exists:

1. **Original premise (`d251c2e7`)**: Early Task Graphs let `graph patch` author gate questions (`question`, `options`, `summaryMd`, `recommended`) directly on a waiting step. Updating those fields reset `status` from `waiting` to `pending` so `recomputeGraphProgressIn` would open the gate card immediately.
2. **Auto-dispatch addition (`a1598961`)**: Auto-dispatch on `brief` was layered onto the same `CASE WHEN ? = 1 THEN 'pending'` branch (`workerIdsOf(cur).length === 0 && (gate !== null || hasText(u.nextBrief))`). Because steps with prior Workers had takeover context that auto-dispatch did not build, the condition excluded `workerIds.length > 0`, creating an undocumented split.
3. **Ask card persistence (`08b0f1ea`)**: Decision cards stopped auto-closing on unrelated step edits, which added more guards to `reevaluate`.
4. **Premise removed (`89d794d7`)**: Authored gate fields were deleted from `graph create` and `graph patch` and moved to `hub ask --node`. `writeUpdateIn` kept the leftover `reevaluate` predicate (`cur.status === "waiting" && cur.waiting_for === "pm" && cur.active_worker_id === null && workerIdsOf(cur).length === 0 && cur.gate_ask_message_id === null && !hasText(cur.gate_question) && hasText(u.nextBrief)`).

After `89d794d7`, any `updateSteps` call on a `waiting:pm` step with `workerIds = []` and a non-empty `brief` (even an edit that only changes `title`, `vendor`, or `base` while keeping an existing `brief`) silently resets `status` to `pending` and dispatches a Worker. The exact same `updateSteps` call on a `waiting:pm` step with `workerIds.length > 0` or a non-null `gate_ask_message_id` updates fields only and does not start a Worker.

### Core concepts

- **Step states (`task_graph_steps.status`, `waiting_for`, `skipped`)**: `pending` (waiting on upstream edges or queued in a slot), `running` (active Worker attached), `waiting` (`waiting_for = 'pm'` or `'user'`), `done` (`skipped = 0` or `1`), and `cancelled`.
- **Write authority**:
  - `progress.ts` owns automatic `pending -> running | waiting | done` transitions and `waiting -> pending` retraction when an upstream dependency is no longer `done`.
  - `lifecycle.ts` owns `done` (`markStepDoneIn`), `skip` (`skipNodeInternalIn`), `cancel`, and `finish`.
  - `worker-hooks.ts`, `workers/start.ts`, and `slot-queue.ts` own explicit dispatch (`hub worker start --node`) and Worker lifecycle callbacks.
  - `patch.ts` currently violates single write authority by mutating `status` and `waiting_for` inside `writeUpdateIn`.
- **Facts stored in more than one place**: `src/shared/task-graph-skill.ts` and `src/hub/registry.ts` both document `graph patch` and `worker start --node`. Currently `registry.ts:235` claims `--title` and `--stdin` are optional only when a node already has prior Workers, omitting the already-supported `brief` case.
- **Missing concept**: An explicit boundary stating that `updateSteps` is pure configuration mutation on an existing step, while `hub worker start --node` is the single explicit command to start or hand over a step already in `waiting`.

### Verified evidence

- `[Measured]` `src/daemon/ledger/task-graphs/patch.ts:238-268`: `writeUpdateIn` computes `reevaluate` and runs `status = CASE WHEN ? THEN 'pending' ELSE status END, waiting_for = CASE WHEN ? THEN NULL ELSE waiting_for END`. Confirmed by source inspection and by running `src/daemon/ledger/task-graph-patch-no-implicit-start.test.ts`, where updating a `waiting:pm` step with `workerIds = []` dispatches a Worker and fails the new-behavior assertions.
- `[Measured]` `src/daemon/ledger/task-graph-fanin-workspace.test.ts:634-640`: An existing fan-in workspace test calls `graph.patch` with `updateSteps: [{ key: "fix1", brief: "Start fresh off main" }]` on a `waiting:pm` step and immediately reads `activeWorkerId`. Confirmed by source inspection.
- `[Measured]` `src/hub/parse-worker.ts:30-61` and `src/daemon/ledger/workers/start.ts:96-117, 235-239`: `hub worker start --node <key>` already omits `--title` and `--stdin` whenever `bindTarget.brief` has non-whitespace text or a prior Worker exists. Confirmed by source inspection and the passing regression test in `src/daemon/ledger/task-graph-patch-no-implicit-start.test.ts`.
- `[Measured]` `src/shared/task-graph-skill.ts:18-77` and `src/shared/limits.ts`: `Buffer.byteLength(taskGraphSkillMarkdown(), "utf8")` is `11846` bytes against `TASK_GRAPH_SKILL_MAX_BYTES = 12000` (154 bytes of headroom). Measured with `node -e 'import("./src/shared/task-graph-skill.ts")...'`.
- `[Measured]` `src/daemon/launch-fingerprint.test.ts:12-45`: `HUB_USAGE_PROMPT`, `taskGraphSkillCatalogEntry()`, and PM/Worker fingerprint prompts are SHA-256 pinned. Editing `taskGraphSkillBody()` and `HUB_CLI_REGISTRY` leaves every pinned hash unchanged. Confirmed by source inspection and running `pnpm exec vitest run src/daemon/launch-fingerprint.test.ts`.
- `[Measured]` `src/daemon/ledger/task-graph-slot-exits.test.ts:48-50`: Clearing `slot: null` via `updateSteps` on a `pending` slot-queued step immediately starts the step through `recomputeGraphProgressIn` because its status is already `pending`. Confirmed by source inspection.

### Gotchas

1. **154-byte skill budget headroom**: Because UTF-8 Chinese characters take 3 bytes each, adding more than about 50 Chinese characters to `taskGraphSkillBody()` without trimming redundant phrasing will fail `src/daemon/task-graph-skill.test.ts:159`. Any trimming must keep every asserted phrase in `task-graph-skill.test.ts`, `hub-limits.test.ts`, `review.test.ts`, and `prompt-deoverfit.test.ts`.
2. **Updating a `pending` step in the same patch as `doneSteps`/`skipSteps`**: In `applyPatchIn`, `writeUpdateIn` runs before `applySkips` and `markStepDoneIn`, and `recomputeGraphProgressIn` runs afterward. A `pending` downstream step updated with a `brief` in the same patch that finishes its upstream via `doneSteps` or `skipSteps` remains `pending` during `writeUpdateIn` and then auto-dispatches normally in `recomputeGraphProgressIn`.
3. **Adding an incomplete upstream edge to a `waiting` step**: `retractIfUpstreamReopened` in `progress.ts:58-70` retracts a never-worked `waiting` step back to `pending` when a patch adds an incomplete upstream dependency (`!upsDone`). That retraction is orthogonal to `reevaluate` and must remain intact (`task-graphs.test.ts:1159-1174`).
4. **Updating a `waiting:pm` step that already has a `brief` (for example after auto-dispatch failure)**: Previously, changing only `vendor` or `title` on such a step triggered `reevaluate` and immediately retried dispatch because `hasText(u.nextBrief)` was true. Removing `reevaluate` stops all accidental retries on metadata edits.
5. **No middle-dot separators**: Shipped copy, receipts, comments, and docs must avoid middle-dot separators (`\u00b7`).

## 3. Reference designs and approach comparison

### Reference designs

1. **Apache Airflow DAG definitions vs task instance triggers** ([DAG Runs documentation](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/dag-run.html)): Airflow separates editing a DAG/task definition from triggering or clearing a task instance. Updating a task's description, operator parameters, or retries never silently un-pauses or re-runs an existing paused or failed task instance until an operator explicitly clears or triggers it.
2. **Temporal workflow metadata updates vs execution commands** ([Workflows documentation](https://docs.temporal.io/workflows)): Temporal keeps passive specification or memo updates separate from imperative execution commands (Signals, Updates, or explicit activity launches). Updating descriptive state never implicitly spawns a new activity worker.
3. **Kubernetes suspended Jobs vs imperative Job creation** ([Jobs documentation](https://kubernetes.io/docs/concepts/workloads/controllers/job/)): Editing annotations or metadata on a suspended Job (`suspend: true`) keeps the Job suspended. Starting execution requires an explicit state-transition action (unsuspending the Job or running `kubectl create job`).

### Candidate comparison

| Criterion | Candidate A (Recommended, day-one design): Pure config mutation in `updateSteps` + explicit `worker start --node` + receipt/doc alignment | Candidate B: Add explicit `startSteps` / `dispatch: true` option to `hub graph patch` JSON | Candidate C: Extend `reevaluate` to auto-dispatch all `waiting:pm` steps (including `workerIds.length > 0`) |
| --- | --- | --- | --- |
| Structural model | `writeUpdateIn` writes config columns only; `progress.ts` advances `pending` only; `workers/start.ts` owns all explicit starts on `waiting` steps | `patch.ts` gains a second imperative dispatch path alongside `workers/start.ts` | `patch.ts` expands state-reset coupling across both first-run and takeover steps |
| Consistency across `workerIds` | Identical behavior whether `workerIds` is empty or non-empty | Split between patch-level dispatch and CLI-level `worker start --node` | Auto-dispatches both, but takeover vs fresh-start semantics diverge from `workers/start.ts` |
| Slot admission and overrides | Reuses the single `queueWorkerStartIn` and `resolveStartTask` path in `workers/start.ts` | Must duplicate or bridge `queueWorkerStartIn`, takeover history, and `--vendor` overrides inside `patch.ts` | Editing `vendor`/`title` on a failed step unexpectedly launches or queues a Worker |
| Alignment with decision #576 | Matches decision #576 directly ("拆开两个动作并补清手册") | Violates decision #576 by keeping dispatch inside `graph patch` | Violates decision #576 by making `graph patch` auto-dispatch even more aggressively |
| Implementation scope | Small, clean deletion in `patch.ts`, one pure receipt helper, focused copy updates in `task-graph-skill.ts` and `registry.ts` | Schema, spec-error, bridge, receipt, and doc expansion | Complex takeover coupling inside `progress.ts` and `patch.ts` |

**Recommendation**: Adopt Candidate A. It is the day-one architecture where step specification editing (`graph patch` `updateSteps`) and explicit step execution (`worker start --node`) have single, non-overlapping responsibilities.

### Design red flags screening

Checked against `.agents/skills/architect/references/design-red-flags.md`:

- **Two ways to do one task**: Candidate B introduces a second way to start a `waiting` step. Candidate A removes the hidden second path from `writeUpdateIn`, leaving `hub worker start --node` as the single explicit way to start a `waiting` step.
- **Split ownership**: Currently `patch.ts` and `progress.ts`/`worker-hooks.ts` split write authority over `waiting -> pending`. Candidate A removes `status` and `waiting_for` mutations from `writeUpdateIn` so `patch.ts` owns specification updates only.
- **Shallow module / Pass-through method**: Candidate A introduces no new wrapper classes or pass-through layers. Only one pure formatting helper (`formatUpdatedWaitingPmHint`) is exported for contract testability and reuse inside `patchIn`.
- **Hand-synced list / Information leakage**: `HUB_CLI_REGISTRY` remains the single source for all `hub help` outputs, and `taskGraphSkillBody()` remains the single source for `SKILL.md` and `hub help graph`.

### Patch rationale

None. Candidate A fixes the root cause directly by deleting the vestigial `reevaluate` state transition from `writeUpdateIn`.

### Synthesis record

None. This plan was authored in a single planning pass.

## 4. Performance and bounds

None of the changes introduce a new cache, snapshot structure, or growing collection. Checking all four rules in `AGENTS.md`:

1. **Invalidation**: No cache is added. `patchIn` continues to publish `task_graph.updated` in the same transaction so snapshots and clients refresh immediately.
2. **Upper bounds**: `taskGraphSkillMarkdown()` remains capped by `TASK_GRAPH_SKILL_MAX_BYTES` (`12_000` bytes in `src/shared/limits.ts`). `renderHelpIndex()` remains under `4_096` bytes (`src/hub/registry.test.ts:90`). `formatUpdatedWaitingPmHint` iterates at most `MAX_GRAPH_NODES` (`32` steps in `src/shared/limits.ts`) and emits a single bounded line. No new constants in `src/shared/limits.ts` are required.
3. **Stable front-end references**: No web selector or hook is modified; `src/shared/task-graph-compat.ts` WeakMap reference stability is untouched.
4. **Measured verification**: `writeUpdateIn` removes two conditional SQL expressions (`CASE WHEN`) and avoids unnecessary `workerIdsOf` JSON parsing on every update. Existing limit and byte-budget tests (`src/daemon/task-graph-skill.test.ts`, `src/hub/registry.test.ts`, `src/shared/hub-limits.test.ts`) verify all bounds.

## 5. Cross-vendor and cross-platform unification

- **Cross-vendor**: All eight registered vendors in `src/shared/vendors.ts` (`claude`, `codex`, `agy`, `cursor`, `pi`, `deepseek`, `opencode`, `kimi`) invoke the same `hub` CLI and receive the same `fusa-task-graph/SKILL.md` generated by `src/daemon/task-graph-skill.ts` from `src/shared/task-graph-skill.ts`. Neither `patch.ts` nor `registry.ts` branches on vendor. A future vendor only implements its `src/vendors/<vendor>/spec.ts` (declaring `capabilities.skills: "native" | "read_file"`) and driver; it inherits this behavior automatically with zero extra code.
- **Cross-platform**: `patch.ts`, `task-graph-skill.ts`, and `registry.ts` contain no platform-specific paths or shell assumptions. All platforms (`macOS`, `Windows`, and `Linux` via `src/daemon/platform/index.ts`) run identical SQLite transactions, CLI parsing (`parse-graph.ts`, `parse-worker.ts`), and help output. `src/prompt-portability.test.ts` guards against POSIX-only instructions in shipped Chinese text.

## 6. Deletions

The implementation PR deletes these obsolete paths and comments in the same change so old and new behavior never coexist:

- Delete the `reevaluate` boolean and the `status = CASE WHEN ? THEN 'pending' ELSE status END, waiting_for = CASE WHEN ? THEN NULL ELSE waiting_for END` SQL clauses from `writeUpdateIn` in `src/daemon/ledger/task-graphs/patch.ts:240-262`.
- Delete the unused `hasText` and `workerIdsOf` imports from `src/daemon/ledger/task-graphs/patch.ts:21`.
- Delete the obsolete implicit-dispatch assumption in `src/daemon/ledger/task-graph-fanin-workspace.test.ts:634-640` and replace it with explicit `graph.patch` brief update followed by `worker.start --node fix1`.

## 7. Skeleton files

- `docs/graph-patch-no-implicit-start-design.md`: Design plan, `/how` subsystem trace, candidate analysis, and verification matrix.
- `docs/README.md`: Adds the index link for `graph-patch-no-implicit-start-design.md`.
- `src/daemon/ledger/task-graphs/patch.ts`: Adds the module-level separation invariant and the typed `formatUpdatedWaitingPmHint` skeleton (`throw new Error("Not implemented");`) without altering runtime behavior yet so `pnpm typecheck` passes and pre-implementation baselines remain clean.
- `src/daemon/ledger/task-graph-patch-no-implicit-start.test.ts`: Executable acceptance tests for every new contract clause (failing pre-implementation) and regression tests for every unchanged rule (passing pre-implementation).

## 8. Verification plan

### Acceptance scenarios

Every quoted user sentence and settled rule maps to executable scenarios:

- User quote ("但是说明里并不清楚，到底要不要说明呢，还是把两个步骤分开，补说明就补说明") -> S1, S4, S8, S10.
- Decision #576 ("A（推荐）：拆开两个动作并补清手册，可以写进代码") -> S1, S2, S3, S4, S7, S8, S10.
- Contract clause 1 (`updateSteps` never resets `waiting` steps regardless of `workerIds` or edited fields; `pending` updates wait for upstreams; `addSteps`, `doneSteps`, `skipSteps` keep auto-advancing) -> S1, S2, S3, S4, S6, S7.
- Contract clause 2 (`task-graph-skill.ts`, `hub/registry.ts`, and `patch.ts` receipt aligned, project-agnostic, within byte caps, prompt-cache safe) -> S1, S4, S8, S9, S10.

#### Concrete scenarios by category

1. **Two consecutive turns in the same conversation (S1)**:
   - *First*: A graph has a brief-less step `s1` waiting for the PM (`waiting:pm`, `workerIds = []`) and a second step `s2` that failed auto-dispatch with an existing `brief` (`waiting:pm`, `workerIds = []`). In turn 1, the PM runs `hub graph patch` with `updateSteps` adding `brief` to `s1` and changing `vendor`/`title` on `s2`.
   - *Next*: In turn 2, the PM runs `hub worker start --node s1` without `--title` or `--stdin`.
   - *User sees*: After turn 1, both `s1` and `s2` remain `waiting:pm` with zero Workers started, their updated fields persist, and the patch receipt explicitly notes that `updateSteps` does not auto-start waiting steps and prints `hub worker start --node s1 --graph <id>`. After turn 2, `s1` transitions to `running` and the launched Worker receives the graph `goal` and updated `brief`.

2. **A restart in the middle of the operation (S2)**:
   - *First*: The PM updates a `waiting:pm` step's `brief` via `hub graph patch`, then closes the ledger and reopens it on the same SQLite database file, running `recoverAfterRestart()`.
   - *Next*: After restart, the PM inspects the graph with `hub graph show` and starts the step with `hub worker start --node <key>`.
   - *User sees*: Startup recovery does not auto-dispatch the waiting step; the step remains `waiting:pm` with its persisted `brief`, and the explicit `worker start --node` launches a Worker carrying that persisted `brief`.

3. **A state or configuration change while work or a notice waits in a queue (S3)**:
   - *First*: Graph A holds slot `real-env`. Graph B has a `waiting:pm` step with `slot: "real-env"` and no `brief`. Graph C has a `pending` step with `slot: "real-env"` already queued at position 1.
   - *Next*: The PM patches Graph B's `waiting:pm` step to add `brief`, and patches Graph C's `pending` queued step to edit `brief`. Then the PM explicitly runs `hub worker start --node` on Graph B, and Graph A ends its Worker to free the slot.
   - *User sees*: Patching Graph B leaves it `waiting:pm` (not queued in the slot); running `hub worker start --node` on Graph B queues it at position 2 behind Graph C. Patching Graph C preserves its FIFO position 1 and dispatches it with the updated `brief` as soon as Graph A releases the slot. Separately, clearing `slot: null` via `updateSteps` on a `pending` queued step still starts it immediately, and adding a ready step while a delivery notice is queued stops the stale delivery notice.

4. **Existing rules or boundaries that the change touches or uncovers (S4)**:
   - *First*: A graph exercises all sibling operations: `updateSteps` on a `waiting:pm` step with `workerIds.length > 0`, `updateSteps` on a `waiting:user` step with a pending ask card, `updateSteps` on a `pending` step whose upstream is still incomplete, `addSteps` adding a ready step with `brief`, `doneSteps` releasing a `waiting:pm` step with a `pending` downstream, `skipSteps` skipping an upstream step with a `pending` downstream, and `addEdges` adding an incomplete upstream to a `waiting:pm` step.
   - *Next*: Each operation executes through `hub graph patch` (or `graph.done` after a `pending` step's `brief` is updated).
   - *User sees*: Every `waiting` step stays `waiting` under `updateSteps` (unless retracted by a newly added incomplete upstream edge via `retractIfUpstreamReopened`), `pending` steps stay `pending` until upstreams complete and then auto-dispatch with the updated `brief`, and `addSteps`/`doneSteps`/`skipSteps` preserve automatic progression.

   **Matching rules from `git show origin/main:REVIEW.md`**:
   - `Async work stops touching the ledger after shutdown starts` (`src/daemon/ledger/**`): `patchIn`, `writeUpdateIn`, and `formatUpdatedWaitingPmHint` are strictly synchronous with zero `await`, timers, or callbacks.
   - `Database transactions stay synchronous` (`src/daemon/ledger/**`): No async work, child process, or file/network I/O runs inside `db.transaction`.
   - `Growing data has a cap in limits.ts` (`src/daemon/ledger/**`): No unbounded collection is added; receipt hints are bounded by `MAX_GRAPH_NODES` (32) and the manual stays within `TASK_GRAPH_SKILL_MAX_BYTES` (12,000).
   - `Tests wait for events, not for time` (`**/*.test.ts`): All new tests are deterministic synchronous ledger/CLI assertions with zero sleeps or wall-clock comparisons.
   - `Hub error codes change on both sides` (`src/hub/**`): No error code is added or modified; `src/hub/registry.ts` changes help strings only.
   - `Persisted fields have a reader and dual retention bounds` (`src/daemon/ledger/**`): No schema column, JSON field, or artifact directory is added.
   - `Text shipped to agents holds in any project` (`src/daemon/ledger/**`, `src/shared/task-graph-skill.ts`, `src/hub/**`): All new Chinese copy in `patch.ts`, `task-graph-skill.ts`, and `registry.ts` is project-agnostic, free of middle-dot separators and reference product names, and guarded by `src/prompt-portability.test.ts` and `src/shared/prompt-deoverfit.test.ts`.
   - `Planned acceptance scenarios cover every requirement and pass real tests` (`**`): Every quoted user sentence, settled rule, and category maps to executable tests with a recorded pre-implementation baseline.
   - `A result is matched to its request by an id both carry` (`src/daemon/**`): `graph.patch` returns its `{ graph }` synchronously inside the same transaction; no async request-reply matching is added.
   - `PM-owned queues and background jobs handle archive, unarchive, and owner teardown` (`src/daemon/ledger/task-graphs/**`): `patchIn` enforces `assertPmNotArchived`, and waiting steps updated via `updateSteps` never enter slot queues while paused.
   - `Ledger state invariants hold across every transition and reader path` (`src/daemon/ledger/**`): All sibling transitions (`updateSteps`, `addSteps`, `doneSteps`, `skipSteps`, `addEdges`, `removeEdges`, `worker.start --node`, `drainSlotsIn`) and readers (`graph.show`, `pmAgendaOf`, `activeSnapshotGraphs`) share one invariant without bypasses.
   - `A guard detects changes to the behavior it protects` (`**/*.test.ts`): The pre-implementation baseline acts as the negative control, proving every new-behavior assertion fails before the fix and passes only after it.

5. **Reopening a closed view after cached data becomes stale (S5)**:
   - This change adds no new web view, React Query hook, or frontend cache; `patchIn` emits `task_graph.updated` with the updated slim graph in the same transaction so `ledger.snapshot().activeTaskGraphs` and any reopened workbench view read the fresh `waiting:pm` state with `activeWorkerId: null` before and after refresh. Verified in ledger snapshot/change assertions in `task-graph-patch-no-implicit-start.test.ts` and during real-browser verification.

6. **Large data volume sized for one month of continuous use (S6)**:
   - `updateSteps` touches only `task_graph_steps` rows of one active graph (capped at `MAX_GRAPH_NODES = 32`) by primary key and does not scan `workers`, `messages`, or `step_logs`. An executable test populates a full 32-step graph with all steps in `waiting:pm`, patches all 32 steps via `updateSteps`, and verifies none dispatch and `formatUpdatedWaitingPmHint` stays concise and bounded.

7. **Malformed or dirty data (S7)**:
   - *First*: A `waiting:pm` step in SQLite has legacy or dirty column values (`worker_ids_json = 'not-json'`, a stale `gate_ask_message_id` pointing to a deleted message, or `waiting_for = NULL`), and a separate patch sends an over-limit `brief` or unknown JSON key.
   - *Next*: The PM runs `hub graph patch` with `updateSteps`.
   - *User sees*: Dirty rows update cleanly without throwing or implicitly dispatching (status stays `waiting`), and malformed patches fail atomically with zero writes.

8. **Cross-vendor coverage and prompt-cache preservation (S8)**:
   - *First*: Inspect `taskGraphSkillMarkdown()`, `taskGraphSkillCatalogEntry()`, `HUB_USAGE_PROMPT`, `buildLaunchPrompt`, and `buildWorkerSystemPrompt` across all eight vendors in `src/shared/vendors.ts`.
   - *Next*: Check byte size (`<= TASK_GRAPH_SKILL_MAX_BYTES = 12,000`), prompt portability (`src/prompt-portability.test.ts`), workflow neutrality (`src/shared/prompt-deoverfit.test.ts`), and pinned SHA-256 launch fingerprints (`src/daemon/launch-fingerprint.test.ts`).
   - *User sees*: Every vendor loads the same updated manual clarifying `updateSteps` vs `worker start --node`, stays under 12,000 bytes, and keeps `HUB_USAGE_PROMPT`, `taskGraphSkillCatalogEntry()`, and live session system prompts byte-identical (no mid-session system prompt, tool/MCP, or prefix mutation).

9. **Cross-platform coverage (S9)**:
   - *First*: `patch.ts`, `task-graph-skill.ts`, `hub/registry.ts`, and `parse-worker.ts` contain zero platform-specific branches.
   - *Next*: Run `hub help graph`, `hub help graph patch`, `hub help worker start`, and `hub help --all` through `runHub` and verify `src/prompt-portability.test.ts` (which enforces POSIX + Windows PowerShell parity).
   - *User sees*: Identical help text, CLI argument parsing, and ledger behavior across macOS, Windows, and Linux cloud CI.

10. **Cross-entry-point and layout coverage (S10)**:
    - *First*: Run `hub help graph`, `hub help graph patch`, `hub help worker start`, `hub help` (index under 4 KB), and `hub help --all`. In the web workbench on both wide and narrow (`390px`) viewports, view a graph whose `waiting:pm` step was updated via `hub graph patch`, then started via `hub worker start --node`.
    - *Next*: Observe the CLI help/receipt outputs and the web Task Graph panel before and after `worker start --node`.
    - *User sees*: CLI help and receipts explicitly state the separated contract; the web panel keeps the step in the waiting state after `graph patch` and switches it to running only after `worker start --node` on both wide and narrow viewports. Feishu and multi-computer mesh forward the same `TaskGraph` snapshot without separate patch logic.

### Real-environment and real-CLI verification

During the real-environment review track (one local real-environment session at a time):

- **Web flows (local isolated instance + Playwright)**: Start an isolated Bellwood daemon in a temporary data directory, create a Task Graph with a brief-less step (`waiting:pm`), run `hub graph patch` with `updateSteps` adding `brief`, verify in Playwright on both wide and narrow (`390px`) viewports that the step stays in `Waiting on PM` with no Worker started (and survives closing and reopening the graph view), then run `hub worker start --node` and verify the step transitions to `Running`. Capture a Playwright screen recording or complete start-to-finish screenshot sequence.
- **Real CLI scenarios**: Run a real PM session (with verified isolated vendor config, locally or on the dedicated testbed) that reads the updated `fusa-task-graph` skill and exercises `hub graph patch` (`updateSteps`) followed by `hub worker start --node`. Any vendor CLI that cannot run safely isolated locally and cannot run on a testbed records the scenario, reason, and `not verified`.
- **Prompt-cache preservation (hard gate)**: Because `src/shared/task-graph-skill.ts` ships text loaded into agent sessions, compare before and after `TokenUsage.cacheRead` from comparable real sessions (same vendor, same model, comparable session and warm-up) for every affected vendor. Run unavailable local vendors on the testbed; if any affected vendor cannot run locally or on a testbed, mark it `not verified` and escalate via a Project Manager decision card for per-vendor user approval (recorded with card ID and exact user quote in the PR body). Any measured `TokenUsage.cacheRead` regression always judges `FAIL`.
- **Feishu, multi-computer mesh, and desktop app flows**: Run on the resident testbed when available; otherwise record the scenario, reason, and `not verified`.

### Commands and visual checks

- Targeted tests during planning and implementation (never run `pnpm test:related` locally per task constraint; full regression runs on cloud 4-shard CI):
  - `pnpm typecheck`
  - `pnpm lint`
  - `pnpm exec vitest run src/daemon/ledger/task-graph-patch-no-implicit-start.test.ts src/daemon/ledger/task-graphs.test.ts src/daemon/ledger/task-graph-patch-done.test.ts src/daemon/ledger/task-graph-slots.test.ts src/daemon/ledger/task-graph-slot-admission.test.ts src/daemon/ledger/task-graph-slot-exits.test.ts src/daemon/ledger/task-graph-fanin-workspace.test.ts src/daemon/task-graph-skill.test.ts src/hub/registry.test.ts src/daemon/launch-fingerprint.test.ts src/prompt-portability.test.ts src/shared/prompt-deoverfit.test.ts src/shared/hub-limits.test.ts src/docs-guard.test.ts src/code-hygiene.test.ts`
- Smoke check after implementation: `pnpm verify`.
- Visual evidence during real-environment review: Playwright recording or start-to-finish screenshot sequence covering wide and narrow (`390px`) Task Graph views across `graph patch` (`waiting:pm` preserved) and `worker start --node` (`running`).
