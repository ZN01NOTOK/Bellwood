# ACP session resume fallback to session/load

> Snapshot: 2026-11-30 (commit `88e5bf7e`)

## Plan review and decisions

### Files to review

- [This design](acp-session-resume-fallback-design.md): Root-cause analysis of the production Antigravity `session/resume` failures, cross-vendor ACP handshake and copy-fork handover audit, comparison of three structurally distinct designs, `REVIEW.md` compliance, and acceptance verification plan.
- [`docs/README.md`](README.md): Documentation index entry for `docs/acp-session-resume-fallback-design.md`.
- [`src/vendors/_common/acp/protocol.ts`](../src/vendors/_common/acp/protocol.ts): Compiling skeleton for `acpErrorDetail`, extracting diagnostic text from `RequestError.message` and nested `RequestError.data` fields.
- [`src/vendors/_common/acp/handshake.ts`](../src/vendors/_common/acp/handshake.ts): Compiling skeleton for `supportsAcpLoadSession`, `decideAcpContinuationFallback`, and their typed lifecycle and decision contracts governing `session/resume` -> `session/load` -> `session/new` transitions.
- [`src/vendors/_common/acp/index.ts`](../src/vendors/_common/acp/index.ts): Public re-exports of `acpErrorDetail`, `supportsAcpLoadSession`, `decideAcpContinuationFallback`, and the continuation fallback types for vendor ACP drivers and handover.
- [`src/vendors/agy/acp-config.ts`](../src/vendors/agy/acp-config.ts): Public contract doc comment on `isAgySessionNotFoundError` for Antigravity missing and unreadable session detection.
- [`src/vendors/_common/acp/fixtures/fake-acp-agent.ts`](../src/vendors/_common/acp/fixtures/fake-acp-agent.ts): Optional script hooks simulating non-`-32601` `session/resume` errors, `session/load` errors, mid-RPC child crashes, and pending `session/resume` or `session/load` hangs.
- [`src/vendors/_common/acp/resume-fallback.acceptance.test.ts`](../src/vendors/_common/acp/resume-fallback.acceptance.test.ts): Runnable acceptance and unchanged-rule regression tests covering every scenario in Section 8.

### Project Manager plan review

Check three criteria before implementation starts:

1. Every quoted production incident and task requirement in Section 1 maps to at least one acceptance scenario in Section 8 (`S1` through `S11`).
2. Every verification category in Section 8 has at least one runnable scenario, and the single omitted UI-only category (reopening a closed view after cached data becomes stale) states in one sentence why it cannot apply.
3. Section 3 compares three structurally distinct designs: a protocol-level two-stage continuation fallback state machine in `src/vendors/_common/acp/` (shared by both live sessions and Antigravity copy-fork handover), a vendor-only `isSessionNotFoundError` regex patch jumping straight to `session/new`, and disabling `session/resume` by switching `continuation.mode` to `"load"`.

### Decisions needed

None. Restoring `session/resume` to `session/load` recovery when an ACP agent reports a non-`-32601` error keeps the existing user-visible behavior, database schema, and continuation semantics intact without a multi-fold foundation rebuild or any external-facing operation.

## 1. User goal

Original incident report and task goal (2026-11-29 raw data audit `#1919`, verified against `main` `88e5bf7e`):

> 1. 26 小时内线上出现 5 次 agy Worker 会话恢复失败（turns、actions、messages 三表各记 5 次，耗尽 3 次重试后永久失败），报错为 `spawn_failed: Failed to read session <UUID>; retry, or load it with session/load`。
> 2. 源码定位 `src/vendors/_common/acp/handshake.ts` 与 `src/vendors/agy/acp-config.ts`：`continueSavedSession` 在 `session/resume` 抛错时仅对 `error.code === -32601` 回退至 `loadSavedSession`（`session/load`），且 `isAgySessionNotFoundError` 与 `defaultIsAcpSessionNotFoundError` 均未涵盖该错误，导致进程存活且具备 `loadSession` 能力时直接抛 `spawn_failed`。
> 3. 覆盖 `session/resume` 返回非 `-32601` 错误、子进程存活与提前退出边界、取消信号、`session/load` 成功与二次失败回退等场景。

When an ACP agent fails `session/resume` with a non-`-32601` JSON-RPC error while the child process is still alive, not cancelled, and authenticated, Bellwood must fall back to `session/load` whenever the agent advertises load-session support so conversation history and prompt caching survive across both live sessions and Antigravity ACP copy-fork handover. If `session/load` is unavailable or also fails with a missing or unreadable session error on a live process, live sessions must fall back cleanly to `session/new` instead of exhausting three `spawn_failed` retries (and copy-fork handover must report `ForkUnsupportedError`), while failing fast on early process exit, cancellation, stop, shutdown, or authentication errors.

## 2. Current state and history

### Design history

`src/vendors/_common/acp/handshake.ts` was extracted in commit `bc07856e` (`refactor(vendors): split session drivers into focused modules`) as the shared JSON-RPC handshake for all ACP vendors. `continueSavedSession` rested on a narrow premise: if an ACP agent advertises `agentCapabilities.sessionCapabilities.resume`, then `session/resume` only needs to fall back to `session/load` when the agent lacks the RPC method entirely (`RequestError` with JSON-RPC code `-32601`).

Four later changes broke that premise:

1. **Multi-vendor ACP expansion (`e8ed3389`, PR #386).** OpenCode and Kimi Code joined Cursor and DeepSeek on `src/vendors/_common/acp/` with `continuation.mode: "auto"`.
2. **Antigravity migration to `agy acp` (`4a3fdac6`, PR #501).** `src/vendors/agy/acp-config.ts:456-461` configured `continuation: { mode: "auto", swallowReplayOnLoad: true, fallbackToNewOnFailure: true, rebakesPersonaOnResume: true }` and `errors.isSessionNotFoundError: isAgySessionNotFoundError` matching only `defaultIsAcpSessionNotFoundError` plus `/\bno conversation\b/i`.
3. **Antigravity copy-fork handover migration to `agy acp` (`88e5bf7e`, PR #533).** `src/vendors/agy/handover.ts:144-149` moved copy-fork handover onto `agy acp` and introduced a second `methods.agent.session.resume` caller that converts `isAgySessionNotFoundError(error)` directly to `ForkUnsupportedError` without trying `session/load` first.
4. **Real `agy` `session/resume` rejection behavior.** `agy 1.5.20` advertises both `loadSession: true` and `sessionCapabilities.resume: {}`, yet rejects `session/resume` on certain persisted conversations with a non-`-32601` error: `Failed to read session <UUID>; retry, or load it with session/load`.

Because `handshake.ts:222` throws immediately on any error where `error.code !== -32601`, and neither `isAgySessionNotFoundError` nor `defaultIsAcpSessionNotFoundError` matches that text, `continueSavedSession` skips `session/load`, skips `session/new`, and kills the live child process in `failHandshake`. `ActionExecutor` (`src/daemon/actions/executor.ts:172-184`) retries `session.send` up to `ACTION_RETRY["session.send"].maxAttempts` (3), producing permanent `spawn_failed` failures across `turns`, `actions`, and `messages`. Likewise, `src/vendors/agy/handover.ts:144-149` hits the same `session/resume` rejection without falling back to `session/load`.

In addition, the current continuation path accumulated three boundary gaps:

- `continueSavedSession` (`handshake.ts:229`) checks `proc.closing !== null || proc.streamEnded || host.isShuttingDown()`, omitting `st.stopRequested`, `st.ended`, `proc.child.exitCode !== null || proc.child.signalCode !== null`, and JSON-RPC `-32800` (Request Cancelled) or `-32000` (Authentication Required).
- `failHandshake` (`handshake.ts:406-419`) checks `proc.closing !== null` but omits `st.stopRequested`, unlike `markHandshakeReady` (`handshake.ts:376-380`).
- `defaultIsAcpSessionNotFoundError` (`protocol.ts:558-569`) inspects only `error.message` and ignores nested `RequestError.data` (and does not explicitly exclude `-32000` or `-32800`), forcing `src/vendors/cursor/driver.ts:56-82` to maintain a separate `extractCursorErrorDetail` helper.

### Core concepts

| Fact | Current stores | Current writers | Missing concept |
| --- | --- | --- | --- |
| Whether `session/resume` should downgrade to `session/load` | Inline `catch` condition in `handshake.ts:221-224`, missing entirely in `agy/handover.ts:144-149` | `continueSavedSession` only | Explicit two-stage continuation decision function covering liveness, cancellation, auth, and load capability |
| Whether an agent supports `session/load` | `init.agentCapabilities?.loadSession` in `handshake.ts:222` | Agent `initialize` response | Shared capability predicate (`supportsAcpLoadSession`) checking both `loadSession` and future `sessionCapabilities.load` |
| Whether a continuation failure is missing/unreadable vs fatal | `defaultIsAcpSessionNotFoundError` (`protocol.ts:558`), `isAgySessionNotFoundError` (`agy/acp-config.ts:410`), `isCursorSessionNotFoundError` (`cursor/driver.ts:84`), `isDeepSeekSessionNotFoundError` (`deepseek/driver.ts:223`) | Shared protocol module plus three vendor drivers | Shared `acpErrorDetail` extractor so all vendors inspect both `error.message` and `RequestError.data` consistently while excluding `-32000` and `-32800` |
| Whether the child process is still eligible for fallback RPCs | `proc.closing`, `proc.streamEnded`, `proc.child.exitCode`, `proc.child.signalCode`, `st.stopRequested`, `st.ended`, `host.isShuttingDown()`, `signal.aborted` | `AcpSessionDriver`, `BaseSessionDriver`, `handshake.ts`, `agy/handover.ts` | Single `AcpContinuationLifecycle` snapshot checked before every fallback transition |

### Verified evidence

1. **`[Measured]` Production incident count and error text (`#1919`).** Raw ledger audit recorded five Antigravity Worker recovery failures in 26 hours across `turns`, `actions`, and `messages`, each exhausting 3 retries and terminating with `spawn_failed: Failed to read session <UUID>; retry, or load it with session/load`.
2. **`[Measured]` Real `agy 1.5.20` capability advertisement and unauthenticated error code.** Running `agy acp --sandbox=false` in an isolated temporary `HOME` with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` returned on `initialize`:
   - `agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" }`
   - `agentCapabilities.loadSession: true`
   - `agentCapabilities.sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} }`
   - Subsequent unauthenticated `session/resume` and `session/load` calls both returned JSON-RPC `{"code": -32000, "message": "Authentication required"}`, confirming that `-32000` must fail fast rather than fall back to `session/load` or `session/new`.
3. **`[Measured]` Code inspection of all five ACP vendors and ACP handover (`main` `88e5bf7e`).**
   - `src/vendors/_common/acp/handshake.ts:221-224` falls back from `session/resume` to `loadSavedSession` only when `error instanceof RequestError && error.code === -32601 && init.agentCapabilities?.loadSession`.
   - `src/vendors/agy/acp-config.ts:410-413` and `456-461` configure `continuation.mode: "auto"`, `swallowReplayOnLoad: true`, `fallbackToNewOnFailure: true`, and `isAgySessionNotFoundError` matching only `defaultIsAcpSessionNotFoundError` or `/\bno conversation\b/i`.
   - `src/vendors/agy/handover.ts:144-149` calls `methods.agent.session.resume` directly without `session/load` fallback.
   - `src/vendors/kimi/driver.ts:180` and `src/vendors/opencode/driver.ts:117` both configure `continuation: { mode: "auto", swallowReplayOnLoad: true, fallbackToNewOnFailure: true }`, so any non-`-32601` `session/resume` failure on either vendor hits the same bug.
   - `src/vendors/cursor/driver.ts:173-177` configures `continuation.mode: "load"` (never calls `session/resume`), and duplicates `RequestError.data` parsing in `extractCursorErrorDetail` (`cursor/driver.ts:56-82`).
   - `src/vendors/deepseek/driver.ts:364-368` configures `continuation.mode: "resume"` with `loadSession: false` on `dsh`, so it must never call `session/load` and falls back to `session/new` via `isDeepSeekSessionNotFoundError` (`/\bsession is not resumable\b/i`).
4. **`[Measured]` ACP SDK `RequestError` and `zSessionCapabilities` contract (`node_modules/@agentclientprotocol/sdk/dist/core/jsonrpc.js:874-967`, `dist/v1/schema/zod.gen.js:775-822`).** Every JSON-RPC error reply from a live ACP peer deserializes as `RequestError` with standard codes `-32601` (Method not found), `-32602` (Invalid params), `-32603` (Internal error), `-32000` (Authentication required), `-32002` (Resource or session not found), and `-32800` (Request cancelled). Transport closure rejects with a plain `Error` (`src/vendors/_common/acp/driver.ts:675`). In SDK v1, `zSessionCapabilities` does not include a `load` field yet and strips unknown keys on the wire, so `agentCapabilities.loadSession` is the authoritative wire flag while `supportsAcpLoadSession` also accepts `sessionCapabilities.load` for forward compatibility.
5. **`[Inferred]` Exact JSON-RPC code of the production `agy` error.** The production error text `Failed to read session <UUID>; retry, or load it with session/load` was emitted directly by `failHandshake` via `errorMessage(error)`, proving it arrived as a non-`-32601` `RequestError` (most likely `-32603` Internal error or a server error code) whose message was not matched by `-32002` or `isAgySessionNotFoundError`. Treating any non-auth, non-cancelled `RequestError` on `session/resume` as eligible for `session/load` fallback removes dependence on guessing the numeric code.

## 3. Reference designs and approach comparison

### Reference designs

1. **Agent Client Protocol session setup specification (`https://agentclientprotocol.com/protocol/session-setup`).** Defines `session/resume` as a replay-free continuation optimization and `session/load` as the full session loader (`loadSession` capability, with `sessionCapabilities.load` planned for unification). Clients treat `session/resume` as optional fast-path continuation and fall back to `session/load` before creating a fresh session via `session/new`.
2. **JSON-RPC 2.0 Error Object and Language Server Protocol cancellation (`https://www.jsonrpc.org/specification#error_object`, `https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#cancelRequest`).** Separates transport failure from JSON-RPC application error objects, and treats request cancellation (`-32800` in ACP, `-32800` in LSP) as terminal so clients never retry or downgrade a cancelled request.
3. **Codex App Server session lifecycle (`https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md`).** Separates session continuation (`thread/resume`) from fresh creation (`thread/start`), keeping auth failures and user cancellations fatal instead of silently resetting conversation state.

### Candidate comparison

| Dimension | Candidate A (Recommended, day-one design): Two-stage continuation state machine in `_common/acp/` + `acpErrorDetail` + `agy` unreadable-session matcher + `agy/handover.ts` fallback | Candidate B: Vendor-only regex patch in `agy/acp-config.ts` (`isAgySessionNotFoundError`) jumping to `session/new` | Candidate C: Change `agy` `continuation.mode` from `"auto"` to `"load"` |
| --- | --- | --- | --- |
| Preserves history and `TokenUsage.cacheRead` on `session/resume` error | Yes: tries `session/load` first with `swallowReplayOnLoad: true`, keeping the same `vendorSessionId` and cached context | No: skips `session/load`, discards the conversation, and resets `cacheRead` to 0 even when `session/load` would succeed | Yes, at the cost of replaying full history on every healthy restart |
| Fast-path latency on healthy restarts | O(1) `session/resume` with zero replay traffic | O(1) `session/resume` | O(history size) replay parsed and swallowed on every restart |
| Cross-vendor and handover protection (`agy`, `agy/handover`, `kimi`, `opencode`, future ACP vendors) | Covers all ACP drivers and `agy` copy-fork handover with one vendor-neutral decision function | Covers only one Antigravity error message string and breaks copy-fork handover when `session/load` would work | Leaves `_common/acp/handshake.ts` and `agy/handover.ts` broken for other vendors and handover |
| Secondary failure handling (corrupt session failing both `resume` and `load`) | Falls back to `session/new` (or `ForkUnsupportedError` in handover) when `session/load` reports missing or unreadable session; fails closed on auth, cancel, or crash | Always creates `session/new` on the matched regex without checking `session/load` | Still fails on `agy` unreadable-session errors unless `isAgySessionNotFoundError` is also updated |
| Cancellation, stop, shutdown, and early-exit safety | Enforced explicitly by `AcpContinuationLifecycle`, `-32800`, `-32000`, and `RequestError` type checks | Leaves `st.stopRequested`, `childExited`, `-32800`, and `-32000` unguarded | Leaves `st.stopRequested`, `childExited`, `-32800`, and `-32000` unguarded |

**Recommendation.** Choose Candidate A. Candidate B throws away recoverable conversation history and prompt cache by jumping straight to `session/new` (and aborts copy-fork handover when `session/load` would succeed). Candidate C penalizes every healthy restart with full history replay over stdio and leaves the shared ACP handshake defect unfixed for other vendors and handover. Candidate A fixes the root cause at the shared ACP protocol boundary, preserves history and prompt caching whenever `session/load` succeeds, falls back cleanly when a session is truly unreadable, and enforces strict fail-closed boundaries for early exit, cancellation, stop, shutdown, and auth failures.

### Design red flags check

Screened against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module.** `decideAcpContinuationFallback` in `src/vendors/_common/acp/handshake.ts` concentrates every continuation rule (liveness, stop/shutdown/abort, cancellation `-32800`, auth `-32000`, transport vs RPC errors, `loadSession` fallback, and `session/new` fallback) behind one pure decision function rather than scattering conditionals across `try/catch` blocks.
- **Information leakage.** `src/vendors/_common/acp/` contains zero vendor names, zero Antigravity strings, and zero vendor branches (`src/shared/vendor-guard.test.ts` stays at 0 hits). Antigravity-specific unreadable-session text stays inside `src/vendors/agy/acp-config.ts`.
- **Temporal decomposition.** Both continuation stages (`"resume"` and `"load"`) share one decision policy and one lifecycle predicate inside `handshake.ts` instead of duplicating exit and cancellation checks across separate stages.
- **Pass-through method.** `acpErrorDetail` replaces duplicated `RequestError.data` unwrapping across `protocol.ts`, `agy/acp-config.ts`, and `cursor/driver.ts` rather than forwarding arguments unchanged.
- **Split ownership.** `handshake.ts` is the sole owner of ACP continuation fallback decisions (reused by both `continueSavedSession` and `agy/handover.ts`); `protocol.ts` is the sole owner of default ACP error detail extraction and default session-not-found matching; each vendor's `errors.isSessionNotFoundError` owns only vendor-specific session-missing patterns.
- **Two ways to do one task.** The implementation removes the inline `-32601`-only check in `handshake.ts`, wires `agy/handover.ts` onto the same `decideAcpContinuationFallback` helper, and replaces `cursor/driver.ts`'s duplicate `RequestError.data` parsing with `acpErrorDetail` in the same PR.
- **Importable internals.** Internal helpers (`isAcpCancelledError`, `isAcpAuthRequiredError`, lifecycle snapshot assembly) stay unexported inside `handshake.ts`; only the typed contract functions and `acpErrorDetail` are exported through `src/vendors/_common/acp/index.ts`.
- **Hand-synced list.** Registered vendors stay derived from `AGENT_VENDORS` (`src/shared/vendors.ts`), and `supportsAcpLoadSession` is the single check for load-session capability.

### Patch rationale

Not applicable. Candidate A fixes the root cause in the shared ACP handshake, error extractor, and Antigravity ACP handover.

### Synthesis record

None.

## 4. Performance and bounds

All four rules in `AGENTS.md` ("Caches and state bounds") hold with zero new caches or growing collections:

1. **Invalidation.** Continuation fallback decisions are pure and stateless per handshake attempt. No error or capability state is cached across processes.
2. **Upper bounds.** Each handshake runs at most one `session/resume`, one `session/load`, and one `session/new` RPC (bounded constant of 3 RPCs per startup, never a loop; copy-fork handover runs at most 2: `session/resume` and `session/load`). Under one-month volume (300 finished Workers, 30,000 messages, 50,000 step logs), in-memory state does not grow; `swallowingReplay` resets in `finally` so replayed notifications never accumulate in `textBuffer` or `activeTools`.
3. **Stable front-end references.** Not touched; no web selectors or React hooks change.
4. **Measured verification.** Implementation and real-environment review will record real-CLI `agy acp` continuation traces and `TokenUsage.cacheRead` across turns and process restarts.

New `src/shared/limits.ts` constants: None (this change adds no cache, queue, or bounded collection).

## 5. Cross-vendor and cross-platform unification

All eight registered vendors in `src/shared/vendors.ts` (`claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`) stay covered with zero vendor branching in shared code:

- **Five ACP vendors (`agy`, `cursor`, `deepseek`, `kimi`, `opencode`)** share `src/vendors/_common/acp/handshake.ts` and `src/vendors/_common/acp/protocol.ts`:
  - `agy`, `kimi`, and `opencode` (`continuation.mode: "auto"`) prefer `session/resume`, downgrade to `session/load` on any non-auth, non-cancelled RPC error while the process is alive and `supportsAcpLoadSession(init)` is true, and fall back to `session/new` only if `session/load` is unavailable or fails with a missing, unreadable, or unsupported session error.
  - `agy` copy-fork handover (`src/vendors/agy/handover.ts`) uses the same `supportsAcpLoadSession` and `decideAcpContinuationFallback` (with `fallbackToNewOnFailure: false`), downgrading `session/resume` to `session/load` while ignoring replayed chunks before prompting, and raising `ForkUnsupportedError` only when the copied session cannot be opened by either method.
  - `deepseek` (`continuation.mode: "resume"`, `loadSession: false`) sees `supportsAcpLoadSession(init) === false`, never sends `session/load`, and keeps its existing `isDeepSeekSessionNotFoundError` (`session is not resumable`) fallback to `session/new`.
  - `cursor` (`continuation.mode: "load"`) skips `session/resume`, sends `session/load` directly, and reuses shared `acpErrorDetail` for nested `-32602` `data.message` errors.
- **Three non-ACP vendors (`claude`, `codex`, `pi`)** use their own protocols (`--resume` CLI flag, `thread/resume` JSON-RPC, `--session` file path) and do not have a dual `session/resume` vs `session/load` RPC pair.
- **Future ACP vendors** only need to implement `src/vendors/<vendor>/driver.ts` (passing `AcpDriverConfig` to `createAcpDriver`) alongside `spec.ts` and `daemon.ts`.

Across macOS, Windows, and Linux:

- Continuation fallback operates purely on ACP JSON-RPC messages over stdio and standard Node `ChildProcess` properties (`exitCode`, `signalCode`) wired through `src/daemon/platform/index.ts`. No OS-specific paths, signals, or shell constructs are introduced.

## 6. Deletions

Delete these superseded code paths in the implementation PR so old and new logic never coexist:

- Inline `-32601`-only catch branch in `src/vendors/_common/acp/handshake.ts:221-224` and ad-hoc outer `catch` guard in `src/vendors/_common/acp/handshake.ts:227-243`, replaced by `decideAcpContinuationFallback` and `supportsAcpLoadSession`.
- Raw `session/resume`-only catch in `src/vendors/agy/handover.ts:144-149`, replaced by `supportsAcpLoadSession` and `decideAcpContinuationFallback` with `session/load` fallback.
- Duplicate `RequestError.data` extraction logic in `src/vendors/cursor/driver.ts:56-82` (`extractCursorErrorDetail`), replaced by delegating to or importing shared `acpErrorDetail` from `src/vendors/_common/acp/index.ts`.

## 7. Skeleton files

- `docs/acp-session-resume-fallback-design.md`: Design document, root-cause evidence, candidate comparison, and verification plan.
- `docs/README.md`: Adds the index entry for `docs/acp-session-resume-fallback-design.md`.
- `src/vendors/_common/acp/protocol.ts`: Declares and documents the exported `acpErrorDetail` skeleton for unified `RequestError.message` and `RequestError.data` text extraction.
- `src/vendors/_common/acp/handshake.ts`: Declares and documents the exported continuation fallback types, `supportsAcpLoadSession` skeleton, and `decideAcpContinuationFallback` skeleton.
- `src/vendors/_common/acp/index.ts`: Re-exports `acpErrorDetail`, `supportsAcpLoadSession`, `decideAcpContinuationFallback`, and the continuation fallback types for vendor drivers and handover.
- `src/vendors/agy/acp-config.ts`: Documents the public contract on exported `isAgySessionNotFoundError` (preserving its current body until implementation so unchanged regression cases pass while new unreadable-session assertions fail).
- `src/vendors/_common/acp/fixtures/fake-acp-agent.ts`: Adds optional script flags (`resumeError`, `loadError`, `crashOnResumeExitCode`, `crashOnLoadExitCode`, `hangOnResume`, `hangOnLoad`) and wires them into the `session/resume` and `session/load` handlers so every acceptance scenario runs deterministically.
- `src/vendors/_common/acp/resume-fallback.acceptance.test.ts`: Runnable acceptance tests (failing before implementation) and unchanged-rule regression tests (passing before implementation) covering all scenarios in Section 8.

## 8. Verification plan

### Acceptance scenarios

#### S1. `session/resume` non-`-32601` error downgrades to `session/load` and preserves history across two consecutive turns (maps to incident items 1, 2, 3; category: two consecutive turns)

- **First:** An Antigravity ACP session has a persisted `vendorSessionId` and `hasCompletedTurn: true`. The agent advertises `sessionCapabilities.resume: {}` and `loadSession: true`. On `session/resume`, the agent replies with JSON-RPC `-32603` `"Failed to read session <UUID>; retry, or load it with session/load"`, while `session/load` succeeds and replays prior history plus `available_commands_update`.
- **Next:** Bellwood sends turn 1 (triggering process startup and continuation) and then sends turn 2 in the same conversation on the recovered process.
- **User sees:** `session/resume` is attempted first, then `session/load` recovers `<UUID>` without calling `session/new`. Replayed history is swallowed (`swallowReplayOnLoad: true`), `available_commands_update` stays cached, `session.started.resumed` is `true`, `vendorSessionId` remains `<UUID>`, `row.cwd` and `additionalDirectories` remain intact, and turn 2 reports `TokenUsage.cacheRead > 0`.

#### S2. Mid-operation restart and `session/load` secondary failure fallback (maps to incident items 1, 2, 3; category: restart in the middle of the operation)

- **First:** A session completes turn 1, closes (simulating idle close or daemon restart), and restarts for turn 2 with its saved `vendorSessionId`.
- **Next:**
  1. When `session/resume` fails with `"Failed to read session <UUID>; retry, or load it with session/load"` and `session/load` also fails with `-32002` or `"Failed to read session <UUID>"` (corrupt or missing session DB) while `fallbackToNewOnFailure !== false`, `continueSavedSession` returns `null` and `openAcpSession` calls `session/new`.
  2. When `session/resume` fails with `-32603` and `session/load` fails with `-32000` (Authentication required), a non-missing internal error (such as `"database is locked"`), or when `fallbackToNewOnFailure: false`, Bellwood attempts `session/load` once, does not call `session/new`, and reports `spawn_failed`.
- **User sees:** Recoverable missing or unreadable sessions start a fresh session (`resumed: false`) instead of burning 3 `spawn_failed` retries; authentication and non-recoverable server errors surface cleanly without silently discarding conversation history.

#### S3. Child process alive vs early exit boundary during continuation (maps to item 3; category: malformed or dirty data / abnormal CLI events)

- **First:** An ACP session restarts to continue a saved `vendorSessionId` with `resumeCapability: true` and `loadSessionCapability: true`.
- **Next:** The child process exits abnormally (`crashOnResumeExitCode: 1`) while `session/resume` is in flight (or exits during `session/load`), or rejects with a non-`RequestError` transport close error.
- **User sees:** Bellwood detects process exit (`streamEnded` / `childExited` / non-RPC error), makes zero `session/load` or `session/new` attempts, resolves startup as `spawn_failed`, and leaves no orphan child process.

#### S4. Cancellation, user Stop, and daemon shutdown during continuation (maps to item 3; category: abnormal CLI events and lifecycle cancellation)

- **First:** An ACP session is executing `session/resume` (or `session/load`) during startup.
- **Next:**
  1. The agent returns JSON-RPC `-32800` (`Request cancelled`) or `-32000` (`Authentication required`), or an `AbortSignal` aborts the request.
  2. The user calls `driver.interrupt(sessionId)` (Stop) while `session/resume` is pending (`hangOnResume: true`, observed via the `resume_pending` log event).
  3. The daemon calls `driver.shutdown()` while `session/resume` is pending.
- **User sees:** Zero `session/load` and zero `session/new` requests are sent. User Stop settles cleanly (`closed` with reason `"interrupt"`, never `spawn_failed`), shutdown closes the child cleanly, and `-32800` / `-32000` fail fast without fallback.

#### S5. State or configuration change while queued and malformed RPC error payloads (maps to items 2, 3; categories: state or config change while queued, malformed or dirty data)

- **First:** An Antigravity session completes turn 1. Before turn 2 runs, `addDirs` and capability `fingerprint` change, triggering a process relaunch while turn 2 waits. Separately, unit checks feed malformed `RequestError.data` (`null`, primitives, arrays, nested `{ message }`, `{ details }`, `{ error }`) into `acpErrorDetail`, `defaultIsAcpSessionNotFoundError`, and `isAgySessionNotFoundError`.
- **Next:** On relaunch, `session/resume` fails with `"Failed to read session <UUID>; retry, or load it with session/load"`, downgrading to `session/load` with the updated `additionalDirectories` and rewritten `.agents/hooks.json`.
- **User sees:** Turn 2 runs on the recovered session with the updated `additionalDirectories` and `hooks.json` in place, and malformed `RequestError.data` shapes never throw or misclassify auth/cancel errors as session-not-found.

#### S6. Cross-vendor coverage across all eight registered vendors, Antigravity handover, and prompt-cache preservation (category: cross-vendor coverage)

- **First:** Exercise the five ACP vendors (`agy`, `kimi`, `opencode`, `cursor`, `deepseek`), Antigravity copy-fork handover (`createAgyCopyForker`), and confirm `AGENT_VENDORS` includes all eight registered vendors (`claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`).
- **Next:**
  1. On `agy`, `kimi`, and `opencode` (`mode: "auto"` with `resumeCapability: true, loadSessionCapability: true`), `session/resume` returns a non-`-32601` error and `session/load` succeeds.
  2. On `agy` copy-fork handover (`createAgyCopyForker().write()`), `session/resume` returns `"Failed to read session <UUID>; retry, or load it with session/load"` and `session/load` recovers the fork while ignoring replayed history chunks before prompting.
  3. On `deepseek` (`mode: "resume"`, `loadSessionCapability: false`), `session/resume` returns `-32602 "session is not resumable"` and falls back directly to `session/new` without calling `session/load`.
  4. On `cursor` (`mode: "load"`), continuation calls `session/load` directly and matches nested `-32602` `data.message` via shared `acpErrorDetail`.
- **User sees:** All five ACP vendors and Antigravity copy-fork handover follow one shared continuation contract with zero vendor branches in `src/vendors/_common/acp/`.
- **Prompt-cache preservation:** This change never modifies the system prompt, tool or MCP list, or previously sent messages, and never prepends content before existing messages. For `first_turn_new_session` vendors (`kimi`, `opencode`) and `never` vendors (`agy`), recovering via `session/load` sets `opened.resumed = true`, so `<system_instructions>` is NOT re-injected mid-session and `TokenUsage.cacheRead` stays intact across restarts. Real-session before and after `TokenUsage.cacheRead` will be verified on real `agy acp` during real-environment review.

#### S7. Existing `REVIEW.md` rules and security boundaries (category: existing rules or boundaries touched)

Matching rules from `git show origin/main:REVIEW.md` and how this design satisfies each one:

1. **Vendor launch arguments never widen the permission tier** (`src/vendors/*/driver.ts`, `src/vendors/agy/handover.ts`): `src/vendors/cursor/driver.ts` only deduplicates `extractCursorErrorDetail` onto shared `acpErrorDetail`; `src/vendors/agy/handover.ts` keeps `["acp", "--sandbox=false"]` and `"plan"` mode with all permissions rejected; no launch argument, sandbox flag, or approval mode changes on any vendor.
2. **Read-only Workers never reach a write-capable MCP tool** (`src/vendors/_common/acp/**`, `src/vendors/agy/acp-config.ts`, `src/vendors/cursor/driver.ts`): `buildAgyAcpLaunchArgs`, `buildAgyWorkspaceHooks`, `decideAcpPermission`, and `readonlySandbox` remain unchanged and covered by regression test `R4`.
3. **Child processes are tracked and gone before cleanup** (`src/vendors/agy/handover.ts`, `src/vendors/_common/acp/**`): `agy/handover.ts` keeps `spawnOwnedProcess`, `trackChild`, `termGroupAfterExit`, and `killChildAndWait`, and `failHandshake` terminates failed children cleanly before settling.
4. **Tests wait for events, not for time** (`**/*.test.ts`): Every test in `src/vendors/_common/acp/resume-fallback.acceptance.test.ts` awaits driver events, promises, or fake-agent JSONL log entries (`resume_pending`, `load_pending`) rather than fixed sleeps or wall-clock duration assertions.
5. **Text shipped to agents holds in any project** (`src/vendors/*/driver.ts`, `src/vendors/*/handover.ts`): No prompt text, skill text, or agent-facing instruction changes; log lines in `handshake.ts` stay project-agnostic and use no middot separators.
6. **A guard detects changes to the behavior it protects** (`**/*.test.ts`): This plan does not alter repository static guards (`src/shared/vendor-guard.test.ts`, `src/vendors/contract.test.ts`, `src/docs-guard.test.ts`, `src/code-hygiene.test.ts`), and every new acceptance test is verified to fail before implementation as a negative control.
7. **Planned acceptance scenarios cover every requirement and pass real tests** (`**`): All applicable categories from `docs/plan-standard.md` are mapped below with runnable tests and real-environment verification requirements.

Note on review stamp: Because implementation modifies `src/vendors/_common/acp/**`, `src/vendors/agy/acp-config.ts`, `src/vendors/agy/handover.ts`, and `src/vendors/cursor/driver.ts`, the PR requires a `bellwood/review` `success` stamp after parallel logic and real-environment review before squash-merge.

#### S8. Reopening a closed view after cached data becomes stale (category: stale web view)

Cannot apply: this change modifies only the shared ACP daemon handshake, Antigravity ACP handover continuation, and vendor error helpers and does not change any web UI view, store, or React Query cache.

#### S9. Large data volume sized for one month of continuous use (category: large data volume)

- **First:** Run `decideAcpContinuationFallback` across 300 simulated Worker recovery cycles and run repeated `session/resume` -> `session/load` fallback cycles with replayed history payloads.
- **Next:** Inspect driver session state (`textBuffer`, `activeTools`, `swallowingReplay`) and child process teardown after each cycle.
- **User sees:** Every cycle executes a bounded maximum of 3 continuation RPCs (`resume`, `load`, `new`), leaves `swallowingReplay === false`, leaks zero child processes, and adds zero unbounded in-memory state.

#### S10. Cross-platform coverage across macOS, Windows, and Linux (category: cross-platform coverage)

- **First:** Continuation logic operates solely on ACP JSON-RPC payloads and Node `ChildProcess` exit properties (`exitCode`, `signalCode`).
- **Next:** Run the acceptance suite locally on macOS and run the full GitHub Actions matrix (Linux and Windows jobs, plus 4-shard macOS CI) in cloud CI on the implementation PR.
- **User sees:** Identical `session/resume` -> `session/load` -> `session/new` fallback behavior across macOS, Windows, and Linux.

#### S11. Cross-entry-point and layout coverage (category: cross-entry-point and layout coverage)

- **First:** All entry points (wide and narrow web screens, Feishu cards, `hub` CLI, and Mesh remote peers) dispatch turns through the same daemon `AcpSessionDriver` handshake. Web layout and CSS do not change, so wide vs narrow visual layout diffs do not apply.
- **Next:** During real-environment verification, trigger a recovered Antigravity session turn through an isolated local Bellwood instance via the web workbench (Playwright recording) so end-to-end delivery from web to daemon to real `agy acp` is proven.
- **User sees:** Turns initiated from any entry point recover via `session/load` instead of surfacing `spawn_failed`.

### Real-environment and real-CLI verification

- **Isolated local web + real `agy acp` flow:** Start an isolated local Bellwood instance with a separate temporary `AGENT_HUB_HOME` and isolated vendor configuration (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, confirming user `~/.gemini` is never modified). Record a Playwright start-to-finish screenshot sequence or MP4 video driving two consecutive turns and a process-restart continuation against real `agy acp` (proving `session/resume` or `session/load` recovery and intact `TokenUsage.cacheRead`).
- **Reproducing the exact `Failed to read session` trigger on real `agy acp`:** During real-environment review, test real `agy acp` on a real conversation UUID (and a controlled unreadable/stale conversation case in an isolated temporary `HOME`) to verify `session/resume` -> `session/load` -> `session/new` behavior matches our fake agent; if real `agy` disagrees with `fake-acp-agent.ts`, update `fake-acp-agent.ts` and add a test in the same PR.
- **Prompt-cache preservation (hard gate):** Compare `TokenUsage.cacheRead` across real `agy acp` sessions (same vendor, same model, comparable warm-up) before and after the change. If real `agy` credentials cannot run safely isolated locally or on the resident testbed, record `agy` as `not verified` and escalate via a Project Manager decision card before merge.
- **Feishu, multi-computer mesh, and desktop app flows:** Not modified directly; if the resident testbed is unavailable locally during review, record those entry-point flows with reason and `not verified`.
- **Local load:** Run at most one real-environment verification session on the local machine at a time.

### Commands and visual checks

1. Typecheck: `pnpm typecheck`
2. Lint: `pnpm lint`
3. Targeted acceptance and guard suites:
   `pnpm exec vitest run src/vendors/_common/acp/resume-fallback.acceptance.test.ts`
   `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts src/shared/vendor-guard.test.ts src/vendors/contract.test.ts`
4. Local gate before final implementation push (never run `pnpm test:related` locally; rely on cloud 4-shard CI after push for full regression):
   `pnpm lint`, `pnpm typecheck`, targeted `pnpm exec vitest run <modified-test-files>`, and `pnpm verify`.
5. Real-environment review evidence: Playwright video or start-to-finish screenshot sequence on the isolated local instance plus real `agy acp` JSON-RPC continuation and `TokenUsage.cacheRead` log capture.
