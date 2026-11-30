# Antigravity handover model arguments and cross-vendor ACP model fallback

> Snapshot: 2026-11-30 (commit `6d986a16`)

## Plan review and decisions

### Files to review

- `docs/agy-model-and-acp-fallback-design.md`: End-to-end audit of all eight vendors, real-CLI protocol measurements on `agy 1.5.20` and `dsh 0.2.2-rc.1`, comparison of three structurally distinct designs, `REVIEW.md` compliance, and acceptance verification plan.
- `docs/README.md`: Documentation index entry for `docs/agy-model-and-acp-fallback-design.md`.
- `src/vendors/_common/acp/types.ts`: Shared `AcpModelAndEffortInput`, `AcpNormalizedModelAndEffort`, and `AcpModelConfigResolution` types plus `normalizeModelAndEffort` and `fallbackModelValue` hooks on `AcpConfigOptionsConfig`.
- `src/vendors/_common/acp/protocol.ts`: Compiling skeleton for `resolveModelConfigDecision`, enforcing listed-only ACP select choices and structured fallback outcomes.
- `src/vendors/_common/acp/index.ts`: Public re-exports for `resolveModelConfigDecision` and the new ACP config-option types.
- `src/vendors/agy/acp-config.ts`: Compiling skeletons for `normalizeAgyAcpModelAndEffort`, `resolveAgyAcpModelValue`, and `agyAcpConfigOptions`.
- `src/vendors/cursor/driver.ts`: Compiling skeleton for `fallbackCursorModelValue` so unlisted Cursor models reset to `"default[]"` (Auto) instead of failing handshake.
- `src/vendors/agy/handover.ts`: Compiling skeletons for `buildAgyForkAcpArgs` and `resolveAgyForkAdditionalDirs` to move Antigravity copy-fork handover onto `agy acp`.
- `src/vendors/_common/acp/model-fallback.acceptance.test.ts`: Runnable acceptance and regression test suite covering all eight vendors and all verification categories in Section 8.

### Project Manager plan review

Before implementation starts, verify these three criteria:

1. Every quoted problem statement and acceptance requirement in Section 1 maps to at least one runnable acceptance scenario in Section 8 (`S1` through `S10`).
2. Every applicable verification category in Section 8 has at least one scenario, and the single omitted category (reopening a closed web view after cached data becomes stale) states in one sentence why it cannot apply.
3. Section 3 compares three structurally distinct designs (unified two-step ACP resolution plus `agy acp` copy-fork handover, dual-protocol `agy` handover with static suffix and stderr retry, and catch-only RPC fallback with shared `agentLaunchArgs` default suffix), including the day-one design.

### Decisions needed

**Routine Project Manager decision (no user escalation required).** This plan adopts Candidate A: move `src/vendors/agy/handover.ts` copy-fork `write()` (~85 lines) from `agy --input-format stream-json` to `agy acp --sandbox=false`, sharing the exact same ACP handshake and unlisted-model fallback contract as live `agy` sessions, and delete `src/vendors/agy/protocol.ts`. The alternative (Candidate B) keeps `stream-json` in `handover.ts` with regex-based retry on model rejection. Candidate A shrinks the codebase, removes the last `stream-json` code path anticipated for removal in `docs/agy-cwd-design.md`, and does not change user-visible behavior beyond fixing the reported failure. No user decision card is required because none of the three escalation conditions in `docs/plan-standard.md` apply.

## 1. User goal

Original task facts and requirements:

> 「线上 Action#13278 与 Message#206736 连续重试 3 次耗尽报错 spawn_failed: Unknown model ID: gemini-4-neon，导致系统消息置为 failed。」
> 「src/vendors/agy/handover.ts:145-152：buildForkArgs 在 effort === null 时仍向 agy stream-json 传入不带档位后缀的裸模型名。」
> 「src/vendors/agy/acp-config.ts:325-368、src/vendors/_common/acp/protocol.ts:217-242、src/vendors/cursor/driver.ts:39-51：当请求模型不在 ACP 握手返回的 configOptions 候选列表时，未回退默认模型而强行发送 session/set_config_option，导致握手直接失败。」
> 「统一梳理全 8 家厂商在交接分叉与 ACP 握手模型选择中的模型参数映射与未知/下架模型回退契约，严禁局部打补丁。」
> 「修复依赖真实 CLI 协议行为处须对照本机真实 agy CLI 实际输出校准测试夹具，跑不了真实 CLI 的厂商如实记录未实测原因。」

Every ACP vendor driver and Antigravity copy-fork handover must validate requested models and efforts sequentially against the live `configOptions` returned by the CLI handshake, map vendor-specific single-tier or family aliases accurately, and fall back to the session default instead of crashing startup when a stored or requested model is retired or unavailable.

## 2. Current state and history

### Design history

Model and effort handling across Bellwood grew across three independent phases whose assumptions diverged:

1. **CLI flag era (`docs/model-catalog.md`, deleted in `3437df1f`; `src/shared/vendors.ts:144-159`).** When Bellwood ran `claude`, `codex`, and `agy` via CLI flags (`--model`, `--effort`), Antigravity `agy` rejected conflicting `--model <id>-<effort>` and `--effort <other>` pairs. Bellwood added `effortInModelId: true` on `agy/spec.ts` so `parseAgyModels` stripped tier suffixes from `agy --output-format json models` (`gpt-oss-120b-medium` became `gpt-oss-120b`) and `agentLaunchArgs` re-appended `-<effort>` when `effort !== null`, leaving a bare `--model <id>` when `effort === null`.
2. **Generic ACP driver (`52bff79c`) and per-vendor ACP drivers (`07ecf49e`, `e8ed3389`).** `src/vendors/_common/acp/protocol.ts:217-242` introduced `resolveModelConfigUpdate` with `matchSelectValue(requestedModel, option, false)` (`requireListed = false`), whereas `resolveEffortConfigUpdate` used `requireListed = true`. That assumed an ACP server would accept arbitrary custom model IDs in `session/set_config_option`. Later vendors hit `-32602` rejections and added ad-hoc per-vendor workarounds: `kimi` (`src/vendors/kimi/driver.ts:148-153`) returned `null` for unlisted models; `opencode` (`src/vendors/opencode/driver.ts:83-95`) returned `null` for unlisted choices but still returned `trimmed` when `option` was `null`; `deepseek` (`src/vendors/deepseek/driver.ts:139-189`) returned `null` for unlisted tuple options but still returned `trimmed` on line 188 for non-tuple options; `cursor` (`src/vendors/cursor/driver.ts:39-51`) kept `?? trimmed` on lines 47 and 50.
3. **Antigravity ACP migration (`4a3fdac6`, PR #501, `docs/agy-cwd-design.md`).** Live `agy` sessions moved from `stream-json` to `agy acp` on `src/vendors/_common/acp/`, while `src/vendors/agy/handover.ts` remained on `agy --input-format stream-json` as the sole remaining caller of `src/vendors/agy/protocol.ts` and `agentLaunchArgs({ vendor: "agy", ... })`. In `src/vendors/agy/acp-config.ts:325-368`, `resolveAgyAcpModelAndEffort` used `combineModelAndEffort` and delegated to `resolveModelConfigUpdate` with `requireListed = false`.

The result is a stack of incompatible patches across five ACP drivers and one leftover `stream-json` handover path.

### Core concepts

- **Stored session preference (`row.model`, `row.effort`).** Owned by the SQLite ledger (`agent_sessions`, `pms`). May hold a bare ID (`gemini-4-neon`, `gpt-oss-120b`), a legacy suffixed ID (`gemini-3.8-flash-low`), a retired model no longer offered by the account, or `null` (use default).
- **Live advertised `configOptions`.** Owned by the ACP child process and returned by `session/new`, `session/resume`, `session/load`, and every `session/set_config_option` response. Switching `model` dynamically mutates the `thought_level` option list (for example dropping `xhigh` or removing `thought_level` entirely).
- **Active session model (`activeModelFromConfigOptions`).** Owned by the ACP server's `currentValue` after handshake completes and emitted on `session.started`.
- **Missing concept.** `_common/acp/` lacks a single, strict listed-choice resolution contract (`resolveModelConfigDecision`) with explicit fallback semantics and mandatory sequential model-then-effort execution. Because `combineModelAndEffort` computes both updates before `model` switches, it bypasses post-switch `configOptions` refresh and splits ownership between `_common/acp/handshake.ts` and per-vendor callbacks.

### Verified evidence

#### Real `agy 1.5.20` ACP handshake and option behavior (`[Measured]`)

Measured on macOS 2026-11-30 by spawning real `/Users/yuxin.zhangnewsbreak.com/.local/bin/agy acp --sandbox=false` (`Antigravity ACP Server 1.5.20`) in an isolated temporary `cwd` and cleaning up all created `~/.gemini/antigravity-cli/conversations/<uuid>.db` files afterward:

1. **Exact `session/new` `configOptions` values.** `id: "model"` (`currentValue: "gemini-4-neon"`) lists bare multi-tier IDs (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, `gemini-4-hydrogen`, `gemini-3.8-flash`, `claude-opus-5-5`, `claude-sonnet-5-5`), orchestrator aliases (`gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, `gemini-pro-orchestrator-argon`), and the **tier-suffixed** single-tier model `gpt-oss-120b-medium` (`name: "GPT-OSS 120B (Medium)"`). `id: "thought_level"` initially lists `low`, `medium`, `high`, `xhigh` (`currentValue: "high"`).
2. **Unlisted model rejection matches production verbatim.** Calling `session/set_config_option` with `{ configId: "model", value: "nonexistent-model-xyz" }` returns `{"code": -32602, "message": "Unknown model ID: nonexistent-model-xyz"}`. In `src/vendors/_common/acp/handshake.ts:412-419` and `driver.ts:70-80`, this becomes `DriverError("spawn_failed", "Unknown model ID: ...")`, matching production Action#13278 (`spawn_failed: Unknown model ID: gemini-4-neon`) character for character.
3. **Bare `gpt-oss-120b` crashes real `agy acp`.** Because `src/vendors/agy/catalog.ts:68-71` and `src/vendors/agy/spec.ts:37` strip `-medium` and store `gpt-oss-120b`, calling `session/set_config_option` with `{ configId: "model", value: "gpt-oss-120b" }` returns `{"code": -32602, "message": "Unknown model ID: gpt-oss-120b"}`. Passing `"gpt-oss-120b-medium"` succeeds and **removes the `thought_level` option completely** from the returned `configOptions`.
4. **Dynamic `thought_level` narrowing crashes pre-computed `combineModelAndEffort`.** Switching `model` from `gemini-4-neon` to `gemini-3.8-flash` succeeds and narrows `thought_level` to `["low", "medium", "high"]` (`currentValue: "medium"`). Sending `thought_level: "xhigh"` afterward returns `{"code": -32602, "message": "Thinking level \"xhigh\" is not offered for model \"Gemini 3.8 Flash\""}`.
5. **Copy-fork DB resume works natively on `agy acp`.** Creating a conversation with `agy acp`, duplicating its SQLite DB via `backup()` plus `cascade_id` and `trajectory_id` replacement (identical to `src/vendors/agy/handover.ts:174-190`), and resuming the fork UUID in a second `agy acp --sandbox=false` process via `session/resume`, `set_config_option("mode", "plan")`, `set_config_option("model", "gemini-3.8-flash")`, `set_config_option("thought_level", "low")`, and `session/prompt` succeeded (`resumeErr: null`, `modeErr: null`, recalled secret token `"PINEAPPLE-73"`, returned `usage: { inputTokens: 18254, outputTokens: 6, ... }`). Notice that `session/resume` initialized `model.currentValue` to `"gemini-4-neon"` (default), confirming that handover must still apply listed model/effort options and fall back cleanly when unlisted.

#### Real `agy 1.5.20` `stream-json` CLI behavior (`[Measured]`)

Measured on macOS 2026-11-30 with `agy --input-format stream-json --output-format stream-json --mode plan ... --print ""`:

- `agy --output-format json models` emits 26 entries; every tiered model carries a suffix (`gemini-4-neon-high`, `gpt-oss-120b-medium`, etc.), while orchestrator aliases have none.
- `--model nonexistent-model-xyz` exits with code `1` and stderr `error: invalid model selection (--model "nonexistent-model-xyz" --effort ""): model nonexistent-model-xyz is not recognized as a known model or custom model in settings`.
- `--model gemini-4-neon-xhigh --effort high` exits with code `1` and stderr `--model gemini-4-neon-xhigh conflicts with --effort=high`.
- `--model gemini-3.8-flash` (bare) succeeded with `result.status: "SUCCESS"` (`response: "OK\n"`), and `--model gpt-oss-120b` (bare) passed CLI validation and reached the backend API (returning 429 third-party quota on this account). However, `src/vendors/agy/handover.ts:145-152,245-249` has no fallback when `src.model` is unlisted or rejected, and remains the sole caller keeping `stream-json` alive in `src/vendors/agy/protocol.ts`.

#### Real `dsh 0.2.2-rc.1` ACP behavior (`[Measured]`)

Measured on macOS 2026-11-30 with isolated `DSH_HOME=<tmp>` (`dsh --profile acp`):

- `session/new` returns `model` with grouped tuple values (`["deepseek-official","deepseek-v4-flash"]`) and `reasoning_effort` (`off`, `low`, `high`, `max`).
- Sending `session/set_config_option` with `{ configId: "model", value: "nonexistent-model-xyz" }` returns `{"code": -32602, "message": "Invalid params: unknown model option: nonexistent-model-xyz"}`.
- Launching with `--patch` containing `{ id: "acp", config: { provider: "deepseek-official", model: "nonexistent-model-xyz" } }` causes `dsh` to advertise that patched tuple as `currentValue` in `session/new`, so `resolveDeepSeekModelOptionValue` does not send `set_config_option`. Its line 188 fallback (`return lower ? lower.value : trimmed`) still leaks unlisted values on non-tuple select lists (`[Inferred]` from `src/vendors/deepseek/driver.ts:187-189`).

#### Audit of remaining six registered vendors (`[Measured]` and code inspection)

| Vendor | Local CLI status on 2026-11-30 | Live model/effort path | Handover forker path | Findings |
| --- | --- | --- | --- | --- |
| `cursor` | `cursor-agent 2026.11.10-731fb78` installed; isolated `HOME` returned `-32000 Authentication required` (`[Measured]`, not run against real `HOME` to avoid mutating global `~/.cursor/acp-config.json`) | ACP `configOptions` (`src/vendors/cursor/driver.ts:39-51,175-183`) | None (`FORKERS.cursor = []`) | `resolveCursorModelValue` returns `?? trimmed` on lines 47 and 50 when unlisted, forcing `session/set_config_option` to fail handshake instead of resetting to `"default[]"` (Auto). |
| `opencode` | Not installed locally (`opencode: NOT FOUND`) | ACP `configOptions` (`src/vendors/opencode/driver.ts:83-95,121-125`) | None (`FORKERS.opencode = []`) | Returns `null` when `option.type === "select"` and model is unlisted, but line 86 (`if (option?.type !== "select") return trimmed`) still emits an unchecked `set_config_option` when `model` option is absent. |
| `kimi` | Not installed locally (`kimi: NOT FOUND`) | ACP `configOptions` (`src/vendors/kimi/driver.ts:148-153,182-186`) | None (`FORKERS.kimi = []`) | Already requires `option?.type === "select"` and returns `null` when unlisted. |
| `claude` | `2.1.332 (Claude Code)` installed | CLI `--model` / `--effort` via `agentLaunchArgs` (`src/vendors/claude/protocol.ts:286`) | `claude-native` (`src/vendors/claude/handover.ts:38`, uses `agentLaunchArgs`) | Non-ACP; separate `--model` and `--effort` flags; no `effortInModelId` suffix bug. |
| `codex` | `codex-cli 0.169.0` installed | App-server JSON-RPC (`src/vendors/codex/handshake.ts:35,108`, `protocol.ts:187,208,265-266`) | `codex-native` (`src/vendors/codex/handover.ts:217,315-316`) | Non-ACP; `explicitDefaultModel: true` prevents stale `config.toml` defaults; no suffix bug. |
| `pi` | `1.7.0` installed | CLI `--model` / `--thinking` via `agentLaunchArgs` (`src/vendors/pi/protocol.ts:56`) | `pi-native` (`src/vendors/pi/handover.ts:37`, uses `agentLaunchArgs`) | Non-ACP; separate flags; `pi` clamps `--thinking` to closest supported level. |

## 3. Reference designs and approach comparison

### Reference designs

1. **Agent Client Protocol (`https://agentclientprotocol.com/`).** Defines `configOptions` as the authoritative server-advertised catalog for a session and returns the updated `configOptions` list from `session/set_config_option`, requiring clients to re-evaluate dependent options (such as `thought_level`) after changing `model` and never send values absent from a `select` option's choices.
2. **Zed ACP client (`https://github.com/zed-industries/zed`).** Renders and validates `SessionConfigOption` selectors strictly against `options` returned by the agent, re-reading dependent config options from each `set_config_option` reply and leaving the agent's current selection intact when a saved preference is no longer offered.
3. **OpenAI Codex app-server protocol (`https://github.com/openai/codex`).** Separates model selection from reasoning effort as structured RPC parameters rather than string-concatenated CLI flags, and validates requested settings against the server's active model capabilities.

### Candidate comparison

| Dimension | Candidate A (Recommended, day-one design): Unified two-step ACP resolution (`resolveModelConfigDecision`) + migrate `agy/handover.ts` to `agy acp` | Candidate B: Unified ACP list check + keep `stream-json` in `agy/handover.ts` with static suffix lookup and stderr retry | Candidate C: Catch `-32602` in `setConfigOption` + force default suffix in shared `agentLaunchArgs` |
| --- | --- | --- | --- |
| Unlisted/retired model handshake safety across all 5 ACP vendors | Guaranteed at one boundary (`resolveModelConfigDecision`): never sends an unlisted value; logs fallback; Cursor resets to `"default[]"` | Same ACP safety, but `agy` handover still runs a separate `stream-json` path | Wastes an invalid RPC on every start; cannot reset Cursor away from stale global `acp-config.json` |
| Single-tier `agy` model (`gpt-oss-120b` -> `gpt-oss-120b-medium`) | Matches cleanly in both live sessions and copy-fork handover | Works in live ACP; handover relies on `stream-json` accepting bare names | Fails in live ACP (`Unknown model ID: gpt-oss-120b`) and silently falls back to Gemini |
| Dynamic `thought_level` narrowing after `model` switch | Guaranteed: `combineModelAndEffort` deleted; step 2 always reads post-switch `proc.configOptions` | Guaranteed if `combineModelAndEffort` is removed | Broken unless `combineModelAndEffort` is replaced |
| `agy` handover protocol and `cwd` parity | Single protocol (`agy acp`), inherits live `configOptions` fallback and `cwd` separation; deletes `src/vendors/agy/protocol.ts` | Maintains two protocols (`agy acp` + `stream-json`), guesses static suffixes for unknown models, pays 2x spawn cost on retry, keeps `stream-json` `cwd` sorting | Hardcoding `-medium` in `agentLaunchArgs` breaks suffix-free models (`gemini-pro-orchestrator`) and `src/shared/agy-effort.test.ts` |
| Implementation size and maintainability | Small-to-medium, net line reduction after deleting `src/vendors/agy/protocol.ts` and `combineModelAndEffort` | Medium, adds stderr regex and retry state machine in `handover.ts` | Small, stacks more patches onto broken foundations |

**Recommendation.** Adopt Candidate A. It fixes every measured failure across all five ACP vendors and Antigravity copy-fork handover at the root boundary, deletes two superseded mechanisms (`combineModelAndEffort` and `src/vendors/agy/protocol.ts`), and introduces no new heuristics or retry loops.

### Design red flags

Screened against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module.** `resolveModelConfigDecision` in `src/vendors/_common/acp/protocol.ts` owns option lookup, vendor matching, listed-choice enforcement, current-value no-op detection, and vendor fallback behind one pure function.
- **Information leakage.** `_common/acp/` contains zero vendor names, model IDs, or tier suffix rules; vendor quirks (`agy` bare-to-suffixed matching, `cursor` family mapping and `"default[]"` fallback, `deepseek` tuple parsing, `opencode` and `kimi` `provider/model` matching) stay inside `src/vendors/<vendor>/`.
- **Temporal decomposition.** `applyAcpConfigOptions` runs normalization, model update, and post-switch effort update inside one handshake function rather than splitting option resolution across driver startup and vendor wrappers.
- **Pass-through method.** `combineModelAndEffort` is deleted so vendors no longer wrap `resolveModelConfigUpdate` and `resolveEffortConfigUpdate` in manual forwarding glue.
- **Split ownership.** Listed-value enforcement has one owner (`resolveModelConfigDecision`); `agy` ACP model/effort policy has one owner (`agyAcpConfigOptions()`, shared by both `createAgyAcpDriver` and `createAgyCopyForker`).
- **Two ways to do one task.** Deleting `combineModelAndEffort` leaves one ACP config-option pipeline for all five ACP vendors; migrating `agy/handover.ts` to `agy acp` and deleting `src/vendors/agy/protocol.ts` leaves one wire protocol for Antigravity.
- **Importable internals.** Low-level helpers stay unexported inside `protocol.ts`, `acp-config.ts`, and `handover.ts`; only contract functions are exported.
- **Hand-synced list.** Known Antigravity efforts derive from `agySpec.models.efforts` plus live `thought_level` choices rather than a duplicated list, and `AGENT_VENDORS` remains the single vendor registry.

### Patch rationale

None. Candidate A fixes the root cause across both ACP handshake and Antigravity handover.

### Synthesis record

None.

## 4. Performance and bounds

All four rules in `AGENTS.md` ("Caches and state bounds") hold with no new unbounded state:

1. **Invalidation.** `resolveModelConfigDecision` and `resolveEffortConfigUpdate` are stateless pure functions over the live `SessionConfigOption[]` returned by each handshake and each `set_config_option` response, so stale cached model lists can never poison a session.
2. **Upper bounds.** Under one-month volume (300 finished Workers, 30,000 messages, 50,000 step logs), no new in-memory cache, queue, or persisted table is added. `applyAcpConfigOptions` performs at most two `session/set_config_option` RPCs per process start (one for model or fallback, one for effort), and `agy` copy-fork handover runs one short-lived `agy acp` process bounded by existing `HANDOVER_TIMEOUT_MS` and `HANDOVER_CONCURRENCY` in `src/shared/limits.ts`.
3. **Stable front-end references.** No web selector, store, or React hook changes.
4. **Measured verification.** Real-session `TokenUsage.cacheRead` and startup handshake latency on `agy 1.5.20` will be recorded during implementation and real-environment review.

New `src/shared/limits.ts` constants: None. This change adds no cache, queue, or response cap.

## 5. Cross-vendor and cross-platform unification

All eight registered vendors in `src/shared/vendors.ts` (`claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`) follow one explicit model-resolution contract:

- **Five ACP vendors (`agy`, `cursor`, `deepseek`, `kimi`, `opencode`)** share `src/vendors/_common/acp/handshake.ts` and `resolveModelConfigDecision` in `src/vendors/_common/acp/protocol.ts`. Every ACP vendor is guaranteed never to send an unlisted model or effort to `session/set_config_option`, to refresh `configOptions` after a model switch before applying effort, and to log fallback events consistently via `host.logSession`.
- **Three non-ACP vendors (`claude`, `codex`, `pi`)** keep their native CLI/RPC model and effort delivery (`agentLaunchArgs` for `claude` and `pi`, JSON-RPC `model`/`effort` with `explicitDefaultModel: true` for `codex`) and their existing forkers (`claude-native`, `codex-native`, `pi-native`).
- **Shared layer stays vendor-agnostic.** `src/shared/vendors.ts`, `src/vendors/_common/acp/`, and `src/daemon/handover/` contain zero vendor-specific branches or literals, enforced by `src/shared/vendor-guard.test.ts` and `src/vendors/contract.test.ts`.
- **Cross-platform (`macOS`, `Windows`, `Linux`).** `agy/handover.ts` continues to spawn through `spawnOwnedProcess` (`src/daemon/platform/index.ts`), preserve `agyIsolatedHomeEnv` on macOS, deduplicate `additionalDirectories` case-insensitively on Windows paths (`dirComparisonKey`), and avoid shell quoting differences because ACP communicates over newline-delimited JSON-RPC on stdio.
- **Future vendor entry point.** A new ACP vendor only needs to configure `configOptions` inside its single `src/vendors/<vendor>/driver.ts` (alongside `spec.ts` and `daemon.ts`) and automatically inherits strict listed-only validation, post-switch effort resolution, and fallback logging from `src/vendors/_common/acp/`.

## 6. Deletions

Delete these superseded paths in the implementation PR so old and new logic never coexist:

- `combineModelAndEffort` from `AcpConfigOptionsConfig` in `src/vendors/_common/acp/types.ts` and its branch in `applyAcpConfigOptions` in `src/vendors/_common/acp/handshake.ts`.
- `resolveAgyAcpModelAndEffort` in `src/vendors/agy/acp-config.ts` (superseded by `normalizeAgyAcpModelAndEffort`, `resolveAgyAcpModelValue`, and `agyAcpConfigOptions`).
- `src/vendors/agy/protocol.ts` (the last `stream-json` helper file, superseded by `agy acp` in `src/vendors/agy/handover.ts`) and its test assertions in `src/vendors/agy/driver.test.ts`.
- The unlisted-passthrough fallbacks `?? trimmed` in `src/vendors/cursor/driver.ts:47,50`, `: trimmed` in `src/vendors/deepseek/driver.ts:188`, `return trimmed` in `src/vendors/opencode/driver.ts:86`, and `requireListed = false` in `src/vendors/_common/acp/protocol.ts:237`.

## 7. Skeleton files

- `src/vendors/_common/acp/types.ts`: Defines `AcpModelAndEffortInput`, `AcpNormalizedModelAndEffort`, `AcpModelConfigResolution`, and the `normalizeModelAndEffort` and `fallbackModelValue` hooks on `AcpConfigOptionsConfig`.
- `src/vendors/_common/acp/protocol.ts`: Declares the typed skeleton and contract for `resolveModelConfigDecision`.
- `src/vendors/_common/acp/index.ts`: Re-exports `resolveModelConfigDecision` and the new ACP config-option types.
- `src/vendors/agy/acp-config.ts`: Declares the typed skeletons and contracts for `normalizeAgyAcpModelAndEffort`, `resolveAgyAcpModelValue`, and `agyAcpConfigOptions`.
- `src/vendors/cursor/driver.ts`: Declares the typed skeleton and contract for `fallbackCursorModelValue`.
- `src/vendors/agy/handover.ts`: Declares the typed skeletons and contracts for `buildAgyForkAcpArgs` and `resolveAgyForkAdditionalDirs`.
- `src/vendors/_common/acp/model-fallback.acceptance.test.ts`: Runnable acceptance and regression test suite asserting every scenario in Section 8.

## 8. Verification plan

### Acceptance scenarios

#### S1. Shared ACP listed-only model decision and fallback contract (maps to quoted ACP fallback requirement and cross-vendor unification)

- **First:** Provide `SessionConfigOption[]` lists covering listed exact matches, case-insensitive matches, grouped `SessionConfigSelectGroup` options, already-active values, unlisted model IDs, missing `model` options, and a vendor `resolveModelValue` that erroneously returns an unlisted string.
- **Next:** Call `resolveModelConfigDecision` with and without `fallbackModelValue`.
- **User sees:** Listed values return `kind: "update"` (or `"already_active"` when equal to `currentValue`). Unlisted values and missing `model` options never produce an unlisted `set_config_option` value; they return `kind: "fallback"` with either a listed fallback update (when `fallbackModelValue` returns a different listed value) or `update: null` (keeping the session default).

#### S2. Antigravity ACP handshake across two consecutive turns with unlisted model, single-tier `gpt-oss-120b`, and narrowed `thought_level` (maps to Action#13278 quote and category: two consecutive turns)

- **First:** Start an `agy` ACP driver backed by a real-calibrated `agy 1.5.20` fixture (`rejectUnlistedConfigValues: true`, `options` listing `gemini-4-argon`, `gemini-3.8-flash`, `gpt-oss-120b-medium`, and dynamic `thought_level` narrowing on model switch). Run three sessions: (a) retired/unlisted `model: "gemini-4-neon", effort: "high"`; (b) bare single-tier `model: "gpt-oss-120b", effort: null`; (c) `model: "gemini-3.8-flash", effort: "xhigh"` starting from a 4-tier default.
- **Next:** Send turn 1 and turn 2 in each conversation.
- **User sees:** Zero `spawn_failed: Unknown model ID` or `Thinking level ... is not offered` errors. Session (a) skips `set_config_option("model", "gemini-4-neon")`, logs fallback, reports the active default model on `session.started`, and completes both turns. Session (b) selects `"gpt-oss-120b-medium"` and skips `thought_level` after it disappears. Session (c) switches to `"gemini-3.8-flash"`, skips unlisted `"xhigh"`, and completes both turns.

#### S3. Restart mid-operation with unlisted model fallback (category: restart in the middle of the operation)

- **First:** Run turn 1 on an `agy` ACP session whose stored `row.model` is an unlisted model (`"gemini-4-neon"`) so `vendorSessionId` is persisted and handshake falls back cleanly.
- **Next:** Stop the child process (simulating idle exit or daemon restart) and send turn 2 so the driver respawns and calls `session/resume`.
- **User sees:** Turn 2 resumes the saved session via `session/resume`, again skips the unlisted model without failing handshake, logs the fallback, and delivers turn 2's reply.

#### S4. Model configuration change while a turn is queued (category: state or configuration change while queued)

- **First:** An `agy` ACP session finishes turn 1 on a listed model (`"gemini-3.8-flash"`). Before turn 2 starts (or while queued across a process restart), the session's `row.model` changes to an unlisted/retired model (`"gemini-4-neon"`).
- **Next:** The driver starts turn 2 against the updated session row.
- **User sees:** The new handshake detects that `"gemini-4-neon"` is unlisted, falls back to the advertised default without failing, and completes the queued turn.

#### S5. Antigravity copy-fork handover over `agy acp` with `effort === null`, bare single-tier model, and unlisted model (maps to `handover.ts` bare-model quote)

- **First:** Copy a source conversation DB with `createAgyCopyForker().fork()` where `src` has (a) `model: "gemini-3.8-flash", effort: null`, (b) `model: "gpt-oss-120b", effort: null`, or (c) unlisted `model: "gemini-4-neon", effort: "high"`.
- **Next:** Run `createAgyCopyForker().write()` against a `fake-acp-agent.ts` configured with real `agy 1.5.20` `configOptions` and `rejectUnlistedConfigValues: true`.
- **User sees:** `buildAgyForkAcpArgs()` launches `["acp", "--sandbox=false"]` (never `--model`, `--effort`, `--input-format`, or `--dangerously-skip-permissions`), `session/resume` receives `cwd: src.cwd` and `additionalDirectories` containing `agy-rules` without modifying `prompt.md`, mode switches to `"plan"`, any permission request is rejected, unlisted models fall back without error, and `write()` returns the handover text and `TokenUsage`.

#### S6. Cross-vendor coverage across all eight registered vendors and prompt-cache impact (maps to cross-vendor requirement and category: cross-vendor coverage)

- **First:** Exercise every registered vendor in `src/shared/vendors.ts`:
  - `agy`, `cursor`, `deepseek`, `opencode`, `kimi`: verify unlisted models never trigger an invalid `session/set_config_option` (`cursor` resets to `"default[]"` when listed; `agy`, `deepseek`, `opencode`, `kimi` keep the session default).
  - `claude`, `codex`, `pi`: regression-verify unchanged CLI/RPC model and effort argument generation and `AGENT_VENDORS` completeness.
- **Next:** Verify prompt-cache preservation: this change does not alter any system prompt, tool or MCP list, or message order, and does not prepend content mid-session. For `agy` copy-fork handover, reusing the existing `agy-rules` directory via `additionalDirectories` preserves the main session's system-prompt prefix.
- **User sees:** All five ACP vendors survive unlisted/retired models without handshake failure, all three non-ACP vendors preserve existing launch contracts, and prompt caching (`TokenUsage.cacheRead`) does not regress on any vendor.

#### S7. Existing `REVIEW.md` rules and boundaries (category: existing rules or boundaries touched)

Matching rules from `git show origin/main:REVIEW.md` and how this design satisfies each one:

1. **Vendor launch arguments never widen the permission tier** (`src/vendors/*/driver.ts`, `protocol.ts`, `spec.ts`, `capabilities.ts`): `buildAgyForkAcpArgs()` returns `["acp", "--sandbox=false"]` with no `--dangerously-skip-permissions`, switches to `mode: "plan"`, and rejects every `session/request_permission` prompt. Live `buildAgyAcpLaunchArgs` remains unchanged for read-only vs normal Workers.
2. **Read-only Workers never reach a write-capable MCP tool** (`src/vendors/*/driver.ts`, `src/vendors/_common/acp/**`, `src/vendors/*/acp-config.ts`): Permission gating (`decideAcpPermission`, `extractAgyAcpMcpTool`, `buildAgyWorkspaceHooks`, and outer OS sandboxes) is untouched; `agy` handover rejects all permission requests.
3. **Child processes are tracked and gone before cleanup** (`src/daemon/handover/**`, `src/daemon/driver/**`): `agy` copy-fork ACP process goes through `spawnOwnedProcess`, `trackChild(child, "handover:agy", { detached })`, `termGroupAfterExit(child)`, and `killChildAndWait(child)` on abort or completion before `write()` resolves.
4. **Tests wait for events, not for time** (`**/*.test.ts`): All tests in `model-fallback.acceptance.test.ts` await driver event promises or RPC completion, with zero fixed sleeps or wall-clock duration assertions.
5. **Text shipped to agents holds in any project** (`src/vendors/*/handover.ts`, `src/vendors/*/driver.ts`): Fallback log messages and error strings contain no repository-specific branch, tool, or host names.
6. **A guard detects changes to the behavior it protects** (`**/*.test.ts`): Every new contract test uses `rejectUnlistedConfigValues: true` so sending any unlisted model or effort fails immediately rather than passing against a permissive fake.
7. **Planned acceptance scenarios cover every requirement and pass real tests** (`**`): All ten scenarios map directly to Section 1 quotes and runnable assertions in `src/vendors/_common/acp/model-fallback.acceptance.test.ts`, with pre-implementation baseline recorded before implementation begins.

Note on review stamp: Because the implementation PR modifies `src/vendors/_common/acp/**`, `src/vendors/agy/acp-config.ts`, `src/vendors/cursor/driver.ts`, `src/vendors/deepseek/driver.ts`, and `src/vendors/opencode/driver.ts`, it requires a `bellwood/review` `success` stamp after parallel logic and real-environment review before squash-merge.

#### S8. Reopening a closed web view after cached data becomes stale (category: stale web view)

Cannot apply: this change modifies only daemon-side ACP config-option resolution and Antigravity copy-fork handover and touches no web UI view, store, or React Query cache.

#### S9. Malformed or dirty ACP data and one-month data volume (categories: malformed/dirty data and large data volume)

- **First:** Construct malformed `configOptions` (missing `model`, non-select `model`, empty `options: []`, grouped `SessionConfigSelectGroup` with mixed casing, whitespace-padded `model`/`effort`, and a server returning `-32602` on a listed option) as well as a 300-model catalog option list evaluated across 300 consecutive handshake resolutions.
- **Next:** Run `resolveModelConfigDecision` and end-to-end ACP handshake with `rejectUnlistedConfigValues: true`.
- **User sees:** Zero uncaught exceptions or handshake crashes on malformed options or runtime `-32602` config errors, and linear, bounded memory behavior across 300-worker scale.

#### S10. Cross-platform and cross-entry-point coverage (categories: cross-platform and cross-entry-point)

- **First:** Test `resolveAgyForkAdditionalDirs` with POSIX paths and Windows drive-letter paths (`D:\work\repo` vs `C:\Users\alice\.agent-hub\state\launch\1\agy-rules`, case and trailing-slash differences), and verify that sessions created through Web, `hub worker start`, Router, or Feishu all store `row.model`/`row.effort` in the same ledger row and flow through the same ACP handshake fallback path.
- **Next:** Run `resolveAgyForkAdditionalDirs` and ACP handshake assertions on both POSIX and Windows-style paths.
- **User sees:** Identical deduplication and fallback behavior across macOS, Windows, and Linux and across all Bellwood entry points.

### Real-environment and real-CLI verification

During the real-environment review track (one local run at a time, isolated temporary `AGENT_HUB_HOME` and isolated vendor config so the user's own config is never modified):

- **Real `agy 1.5.20` CLI (local, safe isolation verified via temporary `cwd`, `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, and cleanup of temporary conversation DBs):**
  - Run an isolated Bellwood instance with an `agy` session configured with (1) an unlisted model ID (verifying graceful fallback and two consecutive turns with Playwright video/screenshot sequence of the workbench conversation + daemon logs), (2) bare `gpt-oss-120b` (verifying `gpt-oss-120b-medium` selection), (3) `gemini-3.8-flash` with `effort: "xhigh"` (verifying post-switch effort filtering), and (4) copy-fork handover over `agy acp` (verifying handover succeeds cleanly).
  - Measure comparable before and after `TokenUsage.cacheRead` across two consecutive turns on real `agy 1.5.20` (`gemini-3.8-flash`, `low`) to confirm prompt caching does not regress.
- **Real `dsh 0.2.2-rc.1` CLI (local, isolated `DSH_HOME`):**
  - Verify `dsh --profile acp` handshake with an unlisted model does not emit `set_config_option` and completes cleanly; if live DeepSeek API credentials are absent in the isolated `DSH_HOME`, record live prompt-turn portion as `not verified` with reason.
- **Real `cursor-agent 2026.11.10` CLI:**
  - Because `cursor-agent acp` writes global `~/.cursor/acp-config.json` when authenticated under the user's real `HOME` and returns `-32000 Authentication required` under an isolated `HOME` without credentials, run on the resident test bench (`pnpm tester`) when available; otherwise record the real-CLI portion as `not verified` (isolated `HOME` lacks auth and real `HOME` is unsafe to mutate).
- **Real `opencode` and `kimi` CLIs:**
  - Neither CLI is installed on this local machine (`opencode: NOT FOUND`, `kimi: NOT FOUND`). Run on the resident test bench when available; otherwise record those two vendors' real-CLI portions as `not verified` (CLI not installed locally).
- **Prompt-cache hard gate:** Because this change does not modify session prompts, messages, tools, or MCP definitions for `cursor`, `deepseek`, `opencode`, `kimi`, `claude`, `codex`, or `pi`, only `agy` copy-fork handover transport changes (from `stream-json` to `agy acp` reusing the same `agy-rules` directory) and must be verified with comparable real-session `TokenUsage.cacheRead` on local `agy 1.5.20`.
- **Web flows:** Start an isolated local Bellwood instance with a temporary data directory and capture a Playwright screen recording or start-to-finish screenshot sequence confirming a session configured with an unlisted model starts, replies across two turns, and shows the active fallback model in the workbench without error banners.

### Commands and visual checks

- Targeted acceptance suite: `pnpm exec vitest run src/vendors/_common/acp/model-fallback.acceptance.test.ts`
- Targeted unit and guard suites for directly added or modified files: `pnpm exec vitest run src/vendors/_common/acp/driver.test.ts src/vendors/agy/driver.test.ts src/vendors/agy/handover.test.ts src/vendors/cursor/cursor.test.ts src/vendors/deepseek/deepseek.test.ts src/vendors/kimi/kimi.test.ts src/vendors/opencode/opencode.test.ts src/shared/vendor-guard.test.ts src/vendors/contract.test.ts src/docs-guard.test.ts`
- Local gate before final implementation push (never run `pnpm test:related` locally): `pnpm lint`, `pnpm typecheck`, targeted `pnpm exec vitest run <modified-test-files>`, and `pnpm verify`; rely on cloud 4-shard CI after push for full regression.
- Visual / real-environment evidence during review: Playwright video or start-to-finish screenshot sequence on an isolated Bellwood instance plus real `agy 1.5.20` handshake, handover, and `TokenUsage.cacheRead` logs (and explicit `not verified` records for `opencode`, `kimi`, and isolated-auth `cursor-agent` if no testbed run covers them).
