# Unified read-only MCP gating across vendors

> Snapshot: 2026-11-30 (commit `ff0e50f3`)

## Plan review and decisions

### Files to review

- [docs/readonly-mcp-gating-design.md](readonly-mcp-gating-design.md): Root-cause audit across all eight vendors, comparison of three distinct architectures, user-visible security policy decisions, `REVIEW.md` compliance, and acceptance verification plan.
- [docs/README.md](README.md): Documentation index entry under Architecture and security.
- [src/shared/limits.ts](../src/shared/limits.ts): Bounded timeout, page, tool-count, byte, cache-size, and retry-backoff constants for read-only MCP annotation discovery.
- [src/shared/readonly-policy.ts](../src/shared/readonly-policy.ts): Unified read-only MCP policy types (`ReadonlyMcpServerCatalog`, `ReadonlyMcpCatalog`, `ReadonlyConnectorPolicy`, `ReadonlyMcpDecision`, `ReadonlyMcpHookPlan`) and compiling skeletons (`mergeConnectorAnnotations`, `evaluateReadonlyMcpTool`, `buildReadonlyConnectorPolicy`, `compileReadonlyMcpHookPlan`).
- [src/daemon/driver/mcp-annotations.ts](../src/daemon/driver/mcp-annotations.ts): Vendor-neutral sandboxed MCP `tools/list` annotation catalog contract (`parseMcpToolsListResult`, `createReadonlyMcpCatalogService`).
- [src/daemon/launch.ts](../src/daemon/launch.ts): Optional `readonlyMcpCatalog` dependency on `LaunchPreparerOptions` for wiring capabilities and probed MCP annotations into `ReadonlyPolicy.connectors`.
- [src/vendors/agy/acp-config.ts](../src/vendors/agy/acp-config.ts): File-backed `PreToolUse` MCP guard plan hook contract (`writeAgyReadonlyMcpPlan`) and `readonlyPlanPath` option on `AgyWorkspaceHooksOptions`.
- [src/shared/readonly-mcp-gating.acceptance.test.ts](../src/shared/readonly-mcp-gating.acceptance.test.ts): Runnable unit acceptance and regression tests for unified read-only MCP evaluation, annotation merging, capability-to-policy translation, and hook-plan compilation.
- [src/daemon/driver/mcp-annotations.acceptance.test.ts](../src/daemon/driver/mcp-annotations.acceptance.test.ts): Runnable acceptance tests for `tools/list` parsing, cache invalidation by stat identity, short failure backoff, tool-count truncation, and shutdown abort handling.
- [src/vendors/readonly-mcp-gating.acceptance.test.ts](../src/vendors/readonly-mcp-gating.acceptance.test.ts): Runnable cross-vendor integration acceptance tests covering launch wiring, `agy` hook and ACP parity, all eight vendors, consecutive turns, restart recovery, queued config changes, and cross-platform command bounds.

### Project Manager plan review

Before implementation starts, verify these three criteria:

1. Every quoted user requirement and hard prohibition in Section 1 maps to at least one acceptance scenario in Section 8 (`S1` through `S10`).
2. Every applicable verification category in Section 8 has at least one runnable acceptance scenario, and the single omitted category (reopening a stale web view) states in one sentence why it cannot apply.
3. Section 3 compares three structurally distinct architectures (shared evaluator with sandboxed `tools/list` catalog and file-backed hook plan, direct `extraAllow` wiring without annotation probing, and a per-session local MCP filtering proxy), including the day-one foundation design.

### Decisions needed

Decision card #214538 records user approval of Decision 1 Option A. The Project Manager confirmed Decision 2.

**Decision 1 (Escalation: user-visible security policy trade-off under `docs/plan-standard.md`).** When a Project Manager dispatches a read-only Worker with explicit `--readonly --caps custom --allow mcp:<server>` (for example `mcp:codegraph`), and a tool on that server omits `annotations.readOnlyHint` in both MCP `tools/list` and vendor wire metadata, should Bellwood allow that unannotated tool on the named server or keep it denied until explicitly listed at tool granularity?

Concrete examples of what the user and agent see under each option:

- **Option A (Recommended): Allow unannotated tools only on inspected `--caps custom --allow mcp:<server>` servers, while hard-blocking `destructiveHint: true`, `readOnlyHint: false`, failed probes, and all unannotated tools under `caps: inherit`.**
  - Example 1 (`hub worker start --readonly --caps custom --allow mcp:codegraph` on `agy`): Bellwood probes `codegraph` inside the read-only OS sandbox (`tools/list` succeeds). Whether `codegraph_explore` declares `readOnlyHint: true` or omits `annotations`, both `PreToolUse` and ACP `session/request_permission` allow `codegraph_explore`. Non-named servers (`jenkins`, `peekaboo`, `chrome-devtools`) stay denied.
  - Example 2 (`hub worker start --readonly --caps custom --allow mcp:jenkins` on `agy`): Bellwood probes `jenkins`. `jenkins/get_build` (`readOnlyHint: true`) is allowed; `jenkins/build_item` (`readOnlyHint: false`, `destructiveHint: true`) and `jenkins/run_groovy_script` (`destructiveHint: true`) are denied by both `PreToolUse` and ACP `session/request_permission`. If `jenkins` times out during probe (`probed: false`), all `jenkins` calls fail closed.
  - Example 3 (`hub worker start --readonly` with default `caps: inherit` on `agy` or `claude`): Tools with verified `readOnlyHint: true` and `destructiveHint !== true` are allowed; every unannotated tool is denied.
- **Option B (Stricter alternative): Keep `--caps custom --allow mcp:<server>` as server mounting only; never allow unannotated tools on read-only Workers without an explicit tool-level allowlist.**
  - Example 1 (`hub worker start --readonly --caps custom --allow mcp:codegraph` on `agy`): If `codegraph` declares `readOnlyHint: true` in `tools/list`, `codegraph_explore` succeeds through the new annotation probe. If `codegraph` omits `annotations` in `tools/list`, `codegraph_explore` is still denied until the operator passes a separate tool-level allow flag or edits a read-only MCP allowlist setting.
  - Example 2: Even if a mixed server omits `annotations` on both read and write tools, `--readonly --caps custom --allow mcp:<mixed>` cannot call any tool on it.

**Decision 2 (Routine scope decision for Project Manager confirmation).** Three vendors (`deepseek`, `pi`, and `kimi`) have no safe per-call MCP permission gate in read-only mode (`deepseek` runs `approval.policy: "never"`, `pi` has no tool approval callback and passes `--no-mcp`, `kimi` runs `yolo` mode and hides MCP config files). Keep those three vendors fail-closed (no MCP loaded in read-only sessions) in this PR, and record the exact per-vendor boundary in the documentation and tests.

## 1. User goal

Original incident report, hard prohibitions, and completion criteria:

> Incident fact: Dispatching read-only Worker #2005 (`agy`, `--readonly --caps custom --allow mcp:codegraph`) caused `codegraph_explore` to be blocked by the `PreToolUse` hook with `Read-only workers can only invoke allowlisted MCP tools.`
> Source findings:
> 1. `src/daemon/launch.ts:214-220` calls `buildReadonlyPolicy` without `connectors`, so `readonlyPolicy.connectors.extraAllow` is always empty (`src/shared/readonly-policy.ts:34`).
> 2. `readonlyMcpGuardCommand` in `src/vendors/agy/acp-config.ts:176` and `228-235` runs as a `PreToolUse` hook before ACP `requestPermission`, and its check `!c.extraAllow.some(hit)` is always true when `extraAllow` is empty, rejecting 100% of MCP calls in read-only `agy` Workers before `connectorToolAllowed` and `readOnlyHint` run.
> 3. Third-party local read-only MCP servers do not always include `annotations.readOnlyHint` in tool schemas or ACP requests.
> Hard prohibitions:
> 1. Read-only security must not regress. Never open invocation permissions to MCP tools that are not explicitly allowed or that have destructive write side effects. Fail closed until read-only safety is verified.
> 2. Keep session system prompt prefixes and tool definitions stable so Prompt Cache (`TokenUsage.cacheRead`) stays intact across all eight vendors.
> 3. Never use the middle-dot separator (`U+00B7`) in docs, tests, comments, or reports, and never name reference products in public text.
> Completion criteria:
> 1. Deliver `docs/readonly-mcp-gating-design.md`, a compiling code skeleton, and failing pre-implementation acceptance tests with a recorded baseline.
> 2. Unify read-only MCP allow and deny boundaries across all eight vendors (covering `PreToolUse` hooks, ACP `requestPermission`, explicit `--caps custom --allow mcp:<server>`, and tool-level `readOnlyHint` and `destructiveHint`), removing contradictory duplicate implementations.
> 3. Pass the local fast gate (`pnpm lint`, `pnpm typecheck`, `pnpm test:related`, `pnpm verify`), cloud CI, independent cross-vendor logic review, real local `agy` read-only MCP verification, and the `TokenUsage.cacheRead` hard gate.

Read-only Workers across Bellwood must evaluate MCP tool permissions through one unified fail-closed policy that honors verified `readOnlyHint` metadata, explicit `--caps custom --allow mcp:<server>` allowlists (per Decision 1), and hard blocks on `deny`, `readOnlyHint: false`, `destructiveHint: true`, and unverified servers, without breaking Prompt Cache on any vendor.

## 2. Current state and history

### Design history

The original read-only Worker design (commit `bb1b0368`, [Read-only Worker design](readonly-worker-design.md)) introduced `ReadonlyPolicy` and `connectorToolAllowed` in `src/shared/readonly-policy.ts`. Its premise was that every vendor either supplies live MCP tool annotations at call time (`claude` via `mcp_status`, `codex` via `mcpServer/elicitation/request`) or pre-probes stdio MCP servers via `tools/list` (`src/vendors/agy/connectors.ts`) to emit per-tool allow and deny rules. `ReadonlyPolicy.connectors` carried `{ extraAllow: [], deny: [] }` as a placeholder for future manual overrides, and `src/daemon/launch.ts` never populated it.

Two later changes broke that premise and left a stack of contradictory patches:

1. **External capabilities (`43a40a58`, [External capabilities](pm-capabilities-design.md)).** Added project and Worker capability policies (`inherit`, `none`, `custom` with `--allow mcp:<server>`). `src/daemon/launch.ts:211-224` built `readonlyPolicy` before calling `readCapabilities()`, keeping `readonlyPolicy.connectors` empty even when a read-only Worker explicitly disabled servers (`capabilities.deny.mcp`) or explicitly mounted a server via `--caps custom --allow mcp:<server>`.
2. **Antigravity ACP migration (`4a3fdac6`, PR #501, [Antigravity default terminal working directory fix](agy-cwd-design.md)).** Deleted `src/vendors/agy/connectors.ts` under the mistaken assumption (`docs/agy-cwd-design.md:168`) that `agy acp` would include MCP tool annotations in `session/request_permission`. During PR #501 review, real `agy 1.5.18` testing showed two opposite facts: `agy` omits `_meta.annotations` on `session/request_permission` (`src/vendors/agy/driver.test.ts:864`), and user or project `settings.json` allow rules can bypass `session/request_permission`. A last-minute fix bolted `readonlyMcpGuardCommand` onto `PreToolUse` (`src/vendors/agy/acp-config.ts:147-179,228-239`) with `!c.extraAllow.some(hit)`. Because `launch.ts` leaves `extraAllow` empty, `agy` read-only Workers now block 100% of MCP calls before `decideAcpPermission` ever runs.

### Core concepts

Four pieces of state govern an MCP tool call `(server, tool)` in a read-only session:

- **Session capability mount (`WorkerCapabilities` and `SessionCapabilities`, owned by `src/shared/pm-capabilities.ts` and resolved in `src/daemon/launch.ts:91-139`).** Decides which MCP servers are visible (`allow.mcp`) or blocked (`deny.mcp`) for the session, intersected with the project's effective `CapabilityPolicy`.
- **Read-only connector policy (`ReadonlyPolicy.connectors`, owned by `src/shared/readonly-policy.ts`).** Decides whether a given `(server, tool)` may execute inside a read-only session. Today `launch.ts:214-220` passes nothing into `connectors`, leaving both `extraAllow` and `deny` empty.
- **MCP tool annotation catalog (missing as a shared daemon service).** Maps `(server, tool)` to `{ readOnlyHint, destructiveHint }` or explicit `null` when a server omits annotations. Today only `claude` fetches annotations lazily (`ClaudeReadonlyGate` via `mcp_status`) and `codex` reads `_meta.tool_annotations`; `agy` deleted its prober in PR #501, and `cursor` and `opencode` have none.
- **Vendor enforcement points (`PreToolUse` hooks, ACP `session/request_permission`, `ClaudeReadonlyGate`, `codexReadonlyConfig` and `decideMcpElicitation`, `OPENCODE_CONFIG_CONTENT`).** Today `agy` duplicates `connectorRuleMatches` as an inline minified `hit` closure (`src/vendors/agy/acp-config.ts:176`) that ignores `readOnlyHint` and contradicts `decideAcpPermission` (`src/vendors/_common/acp/protocol.ts:411-428`).

Two facts are stored or checked in more than one place:

1. `capabilities.deny.mcp` is translated into `bellwood-mcp-deny` (`src/vendors/agy/acp-config.ts:244-267`), merged into `readonlyDeny` inside `bellwood-readonly` (`src/vendors/agy/acp-config.ts:213-216`), and omitted from `ReadonlyPolicy.connectors.deny` in `src/daemon/launch.ts:214-220` so ACP `decideAcpPermission` never sees `capabilities.deny.mcp`.
2. Connector rule matching lives in both `connectorRuleMatches` (`src/shared/readonly-policy.ts:88-93`) and the inline `hit` function in `readonlyMcpGuardCommand` (`src/vendors/agy/acp-config.ts:176`), with divergent semantics (`extraAllow`-only vs `extraAllow` plus `readOnlyHint`).

Three concepts are missing:

1. **One unified decision function (`evaluateReadonlyMcpTool`)** that enforces hard blocks on unresolved identities, `deny`, `destructiveHint: true`, and `readOnlyHint: false` across every vendor and hook layer.
2. **A distinction between operator `extraAllow` and session-level `--caps custom --allow mcp:<server>` (`allowUnannotatedServers`)** so mounting a custom MCP server never overrides `destructiveHint: true` or `readOnlyHint: false`, and `caps: inherit` never opens unannotated tools.
3. **A shared, bounded, sandboxed MCP `tools/list` annotation catalog (`src/daemon/driver/mcp-annotations.ts`)** so vendors whose wire protocol omits annotations (`agy`, `cursor`, `opencode`) still know whether a tool is `readOnlyHint: true`, `readOnlyHint: false`, `destructiveHint: true`, or truly unannotated.

### Verified evidence

All source findings below were verified directly against commit `ff0e50f3` (`[Measured]` via direct file reads, `git grep`, and `git show`).

1. `[Measured]` `src/daemon/launch.ts:211-224` constructs `readonlyPolicy` via `buildReadonlyPolicy` without `connectors` and calls `readCapabilities()` only afterward. Every other production caller (`src/daemon/router/sandbox.ts:104-112`, `src/daemon/watches/launch.ts:48-50`) also omits `connectors`. `extraAllow` is always `[]` in production (`src/shared/readonly-policy.ts:34`).
2. `[Measured]` `src/vendors/agy/acp-config.ts:176-177,228-239` installs `readonlyMcpGuardCommand` as a `PreToolUse` hook matching `^(?:call_mcp_tool|mcp(?:__|_|[:/]).*)$`. Its guard runs `if(!d||!s||!t||c.deny.some(hit)||!c.extraAllow.some(hit))console.log(JSON.stringify(c.reply))`. With `extraAllow: []`, every MCP call prints `{"decision":"deny","reason":"Read-only workers can only invoke allowlisted MCP tools."}` before ACP `session/request_permission` runs.
3. `[Measured]` Real `agy` cached tool schemas under `~/.gemini/antigravity-cli/mcp/codegraph/codegraph_explore.json` contain only `name`, `description`, and `parameters` with no `annotations` object, and `src/vendors/agy/driver.test.ts:864-878` documents that real `agy 1.5.18` `session/request_permission` omits `_meta` and `annotations`.
4. `[Measured]` `src/shared/readonly-policy.ts:95-105` evaluates `extraAllow` before checking `annotations?.destructiveHint === true` or `annotations?.readOnlyHint === false`. Mapping `--caps custom --allow mcp:<server>` directly to `extraAllow: ["<server>/*"]` would therefore allow tools explicitly marked `destructiveHint: true` or `readOnlyHint: false`.
5. `[Measured]` `src/vendors/agy/acp-config.ts:123-127,151-158` embeds the full hook config as inline base64 inside a `node -e` shell command. On Windows (`cmd.exe`), a large server with hundreds of tools (such as a 200-tool server observed locally under `~/.gemini/antigravity-cli/mcp/`) would risk exceeding the 8,191-character command-line limit if per-tool allowlists were inlined.

#### Audit of all eight registered vendors (`src/shared/vendors.ts`)

| Vendor | Capability isolation (`spec.ts`) | Current read-only MCP path (`[Measured]`) | Failure or gap today |
| --- | --- | --- | --- |
| `claude` | `mcp: "session"` (`deniedMcpServers` in `src/vendors/claude/capabilities.ts:23-26`) | `ClaudeReadonlyGate` (`src/vendors/claude/readonly.ts:71-125`) queries `mcp_status` lazily on first `can_use_tool` and calls `connectorToolAllowed`. | `launch.ts` omits `connectors`, so unannotated tools on `--caps custom --allow mcp:<server>` are denied; `extraAllow` would bypass `destructiveHint: true`. |
| `agy` | `mcp: "tool_deny"` (`PreToolUse` hooks in `src/vendors/agy/acp-config.ts:205-270`) | `bellwood-readonly` `PreToolUse` hook (`acp-config.ts:228-239`) runs before ACP `decideAcpPermission` (`_common/acp/protocol.ts:396-457`). | Contradictory two-layer logic: hook denies 100% of MCP calls because `extraAllow` is empty and hook ignores `readOnlyHint`; ACP also lacks annotations after `connectors.ts` was removed in PR #501. |
| `codex` | `mcp: "session"` (`-c mcp_servers=...` in `src/vendors/codex/capabilities.ts:27-40`) | `codexReadonlyConfig` (`src/vendors/codex/protocol.ts:119-155`) emits `disabled_tools` and `approval_mode = "approve"`; `decideMcpElicitation` (`protocol.ts:163-174`) calls `connectorToolAllowed`. | `launch.ts` omits `connectors`, so `extraAllow` and `deny` are empty; unannotated tools on `--caps custom --allow mcp:<server>` are declined in elicitation; wildcard `extraAllow` skips `codexReadonlyConfig`. |
| `cursor` | `mcp: "shared"` | Launches `--trust --approve-mcps acp` (`src/vendors/cursor/driver.ts:29`) with default ACP `decideAcpPermission` (`_common/acp/protocol.ts:396-457`). | No annotation probe when `cursor-agent` omits `_meta.annotations`, and `launch.ts` omits `connectors.deny` and `custom` allowlists. |
| `opencode` | `mcp: "tool_deny"` (`OPENCODE_CONFIG_CONTENT` in `src/vendors/opencode/driver.ts:55-73`) | Sets `policies: [{ action: "mcp.use", resource: "*", effect: "deny" }]` and `permissions: [{ action: "*", effect: "ask" }, ...]` so any connected MCP routes to ACP `decideAcpPermission`. | `mcp.use: deny` blocks all MCP servers in read-only mode unless overridden by user policy; connected calls still lack annotation catalog when ACP omits `_meta.annotations`. |
| `deepseek` | `mcp: "session"` (ACP `session.mcpServers` in `src/vendors/deepseek/driver.ts:370-374`) | Returns `mcpServers: []` unconditionally when `files.readonly` is set (`driver.ts:371`) because `DEEPSEEK_SANDBOX_PATCH_ENTRIES` sets `approval: { policy: "never" }` (`driver.ts:27-31`). | Intentional fail-closed boundary while `approval.policy` is `"never"`, since `dsh` would not consult ACP `requestPermission` for MCP tool calls. |
| `pi` | `mcp: "tool_deny"` (`--exclude-tools` in `src/vendors/pi/capabilities.ts:21`) | Passes `--exclude-tools edit,write --no-mcp` unconditionally in read-only mode (`src/vendors/pi/readonly.ts:11`, `protocol.ts:57-62`). | Intentional fail-closed boundary because `pi --mode rpc` has no per-call tool approval callback and `--exclude-tools` cannot fail closed on dynamically added tools. |
| `kimi` | `mcp: "shared"` | Runs `SESSION_MODE_ID = "yolo"` (`src/vendors/kimi/driver.ts:29`) and hides global, plugin, and project MCP files plus `credentials/mcp` in `readonlySandbox` (`driver.ts:188-197`, `spec.ts`). | Intentional fail-closed boundary because `yolo` auto-approves MCP tools inside Kimi. |

## 3. Reference designs and approach comparison

### Reference designs

1. **Model Context Protocol Specification (2025-06-18) ToolAnnotations (`https://modelcontextprotocol.io/specification/2025-06-18/schema#toolannotations`).** Defines optional `readOnlyHint` (default `false`) and `destructiveHint` (default `true` when not read-only) on each `tools/list` entry, and warns clients that annotations are hints that may be omitted by servers.
2. **Claude Code CLI (`https://docs.anthropic.com/en/docs/claude-code/cli-reference`).** Separates server visibility (`deniedMcpServers`) from runtime per-tool authorization (`--permission-prompt-tool stdio` with lazy `mcp_status` inspection), keeping the model's tool schema list fixed across turns so prompt caches stay warm.
3. **Agent Client Protocol (`https://agentclientprotocol.com/`).** Routes tool execution approval through `session/request_permission` on the client host so one host-side decision function can enforce workspace security policies without modifying the model's system prompt.

### Candidate comparison

| Dimension | Candidate A (Recommended, day-one design): Unified `evaluateReadonlyMcpTool` + shared sandboxed `tools/list` catalog + file-backed `agy` hook plan | Candidate B: Wire `--caps custom --allow mcp:<server>` directly into `extraAllow` and relax or delete `readonlyMcpGuardCommand` | Candidate C: Per-session local MCP filtering reverse proxy in the daemon |
| --- | --- | --- | --- |
| Read-only security baseline | Preserved and tightened: `destructiveHint: true` and `readOnlyHint: false` are always blocked; failed probes fail closed; `PreToolUse` still overrides user `settings.json` allows on `agy`. | Broken: `extraAllow` bypasses `destructiveHint: true` and `readOnlyHint: false` on mixed servers (`jenkins`, `chrome-devtools`); relaxing `PreToolUse` lets user `settings.json` bypass ACP. | Strong per-tool filtering, but cannot safely intercept `shared` or `tool_deny` vendors (`agy`, `cursor`) without mutating global vendor MCP configs on disk. |
| `readOnlyHint: true` tools on `agy` under `caps: inherit` | Works via sandboxed `tools/list` probe feeding both `PreToolUse` and ACP `decideAcpPermission`. | Still 100% broken because `agy` strips annotations from both `PreToolUse` and ACP `requestPermission`. | Works only if vendor config is rewritten to point at the proxy. |
| Unannotated read-only server with `--caps custom --allow mcp:codegraph` | Supported cleanly (under Decision 1 Option A) only after probe confirms no `destructiveHint: true` or `readOnlyHint: false`; cleanly switches to Option B by leaving `allowUnannotatedServers` empty. | Allows every tool on the server indiscriminately, including destructive ones. | Still needs the exact same Option A vs Option B policy decision. |
| Prompt Cache (`TokenUsage.cacheRead`) | Unchanged: system prompt, rules files, and vendor tool definitions never mutate mid-session. | Unchanged, but insecure. | High risk: rewriting or filtering tool lists per session changes tool schemas across sessions and vendors. |
| Cross-platform reliability | Identical across macOS, Linux, and Windows; file-backed `bellwood-readonly-mcp.json` avoids the 8,191-char Windows `cmd.exe` limit. | Fragile inline base64 hook commands on Windows. | Adds stdio/HTTP/SSE/OAuth proxy lifecycle, child-process tracking, and loopback port cleanup across 3 OSes. |
| Architecture simplicity | One pure evaluator in `src/shared/readonly-policy.ts`, one bounded probe cache in `src/daemon/driver/mcp-annotations.ts`, thin vendor adapters. | Leaves duplicated hook matcher and empty annotation paths intact. | Duplicates MCP transport, OAuth, and lifecycle code already owned by each vendor CLI. |

**Recommendation.** Adopt Candidate A. Candidate B violates Hard Prohibition 1 by opening destructive tools on mixed servers and leaves `readOnlyHint: true` tools broken on `agy`. Candidate C cannot isolate global-config vendors (`agy`, `cursor`) without editing user files and introduces unnecessary proxy and prompt-cache risk. Candidate A fixes the root cause with one shared evaluator and one shared bounded annotation catalog built on `lru-cache` (already in `docs/dependencies.md`).

### Design red flags check

Screened against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module.** `src/shared/readonly-policy.ts` concentrates all rule matching, annotation merging, decision precedence, and hook-plan compilation behind four cohesive functions (`mergeConnectorAnnotations`, `evaluateReadonlyMcpTool`, `buildReadonlyConnectorPolicy`, `compileReadonlyMcpHookPlan`). `src/daemon/driver/mcp-annotations.ts` hides transport probing, OS-sandbox wrapping, pagination, truncation, and stat-keyed LRU caching behind `createReadonlyMcpCatalogService`.
- **Information leakage.** Vendor wire shapes (`mcp_status` in `claude`, `_meta.tool_annotations` in `codex`, `call_mcp_tool` in `agy`) stay inside their vendor folders and parse into `ConnectorToolAnnotations` before calling `evaluateReadonlyMcpTool`.
- **Temporal decomposition.** Launch-time policy compilation (`buildReadonlyConnectorPolicy`, `compileReadonlyMcpHookPlan`) and runtime per-call checks (`evaluateReadonlyMcpTool`) live in the same module (`src/shared/readonly-policy.ts`) so both protect the same precedence invariants.
- **Pass-through method.** `connectorToolAllowed` remains a thin backward-compatible boolean facade over `evaluateReadonlyMcpTool` rather than adding a parallel policy layer.
- **Split ownership.** `src/shared/readonly-policy.ts` is the sole owner of read-only MCP allow and deny rules. `src/daemon/launch.ts` is the sole owner of assembling `ReadonlyPolicy` from capabilities and the catalog.
- **Two ways to do one task.** The inline `!c.extraAllow.some(hit)` logic in `src/vendors/agy/acp-config.ts` is deleted and replaced by `compileReadonlyMcpHookPlan` writing `bellwood-readonly-mcp.json`.
- **Importable internals.** Internal probe runners, cache entry shapes, and stdio/HTTP parsers stay unexported inside `src/daemon/driver/mcp-annotations.ts`.
- **Hand-synced list.** Server configurations come from each vendor's existing `VendorSyncAdapter.scanMcp(ctx)` (`src/vendors/*/sync.ts`) instead of maintaining a second map of MCP config paths.

### Patch rationale

Not applicable. Candidate A fixes the root cause across policy definition, launch wiring, annotation discovery, and vendor enforcement.

### Synthesis record

None.

## 4. Performance and bounds

All four rules in `AGENTS.md` ("Caches and state bounds") hold:

1. **Invalidation.** `createReadonlyMcpCatalogService` keys every cache entry on `(vendor, serverName, canonicalServerHash, configFileStatIdentity)` where `configFileStatIdentity` captures `dev`, `ino`, `mtimeMs`, and `size` from `statSync`, so editing, replacing, or recreating a vendor's MCP config file immediately misses the cache. Successful probes expire after `READONLY_MCP_CATALOG_TTL_MS` (10 minutes). Failed or timed-out probes (`probed: false`) cache only for the short retry backoff `READONLY_MCP_CATALOG_RETRY_MS` (15 seconds) and never masquerade as successful empty tool lists. `createReadonlyMcpCatalogService.invalidate()` clears all entries, and `close()` aborts in-flight probes and waits for probe child processes to exit before daemon shutdown completes.
2. **Upper bounds.** Sized for one month of continuous use (300 finished Workers, 30,000 messages, 50,000 step logs) and large MCP servers (200+ tools per server). Only mounted, non-denied MCP servers on read-only Workers are probed (`--caps none` spawns zero probes; `--caps custom --allow mcp:codegraph` probes only `codegraph`). Each probe uses `LRUCache` from `lru-cache`, bounded pagination, bounded tool counts per server, and bounded HTTP stream bytes. `agy` writes `bellwood-readonly-mcp.json` inside `state/launch/<sessionId>/agy-rules/.agents/`, which existing `RESOURCE_REGISTRY` launch-directory retention reaps automatically.
3. **Stable front-end references.** Not touched; no web selectors or hooks change.
4. **Measured verification.** Implementation and real-environment review will record probe latency (cold vs warm cache), `agy` read-only session startup latency, and before/after `TokenUsage.cacheRead` on real sessions.

New `src/shared/limits.ts` constants:

| Constant | Value | Sizing rationale |
| --- | --- | --- |
| `READONLY_MCP_PROBE_TIMEOUT_MS` | `5_000` | Matches `MCP_STATUS_TIMEOUT_MS` (`src/vendors/claude/readonly.ts:3`); prevents slow or hung MCP servers from stalling read-only Worker startup. |
| `READONLY_MCP_LIST_MAX_PAGES` | `20` | Matches the historical pagination cap; bounds cursor loops from buggy or malicious MCP servers. |
| `READONLY_MCP_MAX_TOOLS_PER_SERVER` | `512` | Comfortably covers large real servers (200+ tools observed locally) while capping memory and `bellwood-readonly-mcp.json` size (`~32 KB` worst case per server); servers exceeding 512 tools set `truncated: true` and fail closed on unlisted tools. |
| `READONLY_MCP_CATALOG_MAX_ENTRIES` | `64` | Holds 8 vendors times 8 active servers concurrently in `LRUCache` without unbounded growth across 300 monthly Workers. |
| `READONLY_MCP_CATALOG_TTL_MS` | `600_000` (10 min) | Reuses verified `tools/list` results across repeated read-only Worker launches while refreshing promptly on config stat changes. |
| `READONLY_MCP_CATALOG_RETRY_MS` | `15_000` (15 sec) | Short backoff for failed or timed-out probes so transient MCP startup errors recover quickly (`REVIEW.md`). |
| `READONLY_MCP_HTTP_MAX_BYTES` | `1_048_576` (1 MiB) | Streaming byte cap for HTTP/SSE `tools/list` responses; cancels the stream immediately on overflow even when `Content-Length` is missing (`REVIEW.md`). |

## 5. Cross-vendor and cross-platform unification

All eight registered vendors in `src/shared/vendors.ts` share one policy definition (`src/shared/readonly-policy.ts`) and one launch-time assembly point (`src/daemon/launch.ts`):

| Vendor | Launch-time `ReadonlyPolicy.connectors` | Runtime enforcement point | Unannotated `--caps custom --allow mcp:<server>` (Option A) | Fail-closed guarantee |
| --- | --- | --- | --- | --- |
| `claude` | Populated in `launch.ts` (`deny` from `caps.deny.mcp`, `allowUnannotatedServers` from `custom` allow) | `ClaudeReadonlyGate` (`mcp_status` + `evaluateReadonlyMcpTool` with `inspected: this.#catalog.has(toolName)`) | Allowed only after `mcp_status` confirms tool exists with no `readOnlyHint: false` or `destructiveHint: true` | `mcp_status` timeout or error passes `inspected: false` and denies |
| `agy` | Populated in `launch.ts` plus `ReadonlyMcpCatalog` from `mcp-annotations.ts` | File-backed `PreToolUse` hook (`bellwood-readonly-mcp.json` compiled by `compileReadonlyMcpHookPlan`) plus ACP `decideAcpPermission` (`evaluateReadonlyMcpTool`) | Allowed only after probe confirms `probed: true` and tool has no `readOnlyHint: false` or `destructiveHint: true` | Missing or corrupt plan file, probe failure, or unresolved identity denies at both layers; hook never emits `decision: "allow"` |
| `codex` | Populated in `launch.ts` plus `ReadonlyMcpCatalog` from `mcp-annotations.ts` | `codexReadonlyConfig` (`disabled_tools` and per-tool `approval_mode = "approve"` from `compileReadonlyMcpHookPlan`) plus `decideMcpElicitation` (`evaluateReadonlyMcpTool`) | Allowed only after live annotations or `probed: true` catalog confirm no `readOnlyHint: false` or `destructiveHint: true` | Wildcard or unprobed tools never receive `approval_mode = "approve"` and fail closed in elicitation |
| `cursor` | Populated in `launch.ts` plus `ReadonlyMcpCatalog` from `mcp-annotations.ts` | Shared ACP `decideAcpPermission` (`evaluateReadonlyMcpTool` with merged wire and catalog annotations) | Same shared ACP evaluator | Unprobed or destructive tools fail closed in `decideAcpPermission` |
| `opencode` | Populated in `launch.ts` plus `ReadonlyMcpCatalog` from `mcp-annotations.ts` | `OPENCODE_CONFIG_CONTENT` (`mcp.use: deny` by default, `permissions: [*, ask, ...]`, explicit `deny` rules) plus shared ACP `decideAcpPermission` | Connected servers that reach ACP `requestPermission` use the same shared ACP evaluator | Default `mcp.use: deny` blocks unapproved servers; connected tools still fail closed unless verified |
| `deepseek` | Populated in `launch.ts`; driver returns `mcpServers: []` in read-only mode | No MCP server loaded (`src/vendors/deepseek/driver.ts:371`) | Not loaded while `approval.policy` is `"never"` | Fail-closed (zero MCP tools exposed) |
| `pi` | Populated in `launch.ts`; driver passes `--no-mcp` in read-only mode | No MCP server loaded (`src/vendors/pi/readonly.ts:11`) | Not loaded because `pi --mode rpc` lacks per-call tool approval | Fail-closed (zero MCP tools exposed) |
| `kimi` | Populated in `launch.ts`; driver hides all MCP config files and OAuth tokens in `readonlySandbox` | No MCP server loaded (`src/vendors/kimi/driver.ts:188-197`) | Not loaded because `yolo` mode auto-approves MCP calls | Fail-closed (zero MCP tools exposed) |

Across macOS, Windows, and Linux:

- `src/daemon/platform/index.ts` provides `spawnOwnedProcess` and `writeFileAtomicSyncWithRetry`, and `src/daemon/driver/write-scope.ts` provides `wrapInReadonlyOsSandbox` (`sandbox-exec` on macOS, `bwrap` on Linux, MXC ProcessContainer on Windows) for every stdio MCP probe. If the OS sandbox is unavailable on any platform, stdio probing refuses to spawn and returns `{ tools: {}, probed: false }` (fail-closed).
- Writing `bellwood-readonly-mcp.json` next to `hooks.json` keeps the `agy` `PreToolUse` command under 700 bytes on macOS, Linux, and Windows (`cmd.exe` 8,191-char limit) even for servers with 500 tools.
- A future vendor only needs to implement `src/vendors/<vendor>/driver.ts` (wiring `evaluateReadonlyMcpTool` or reusing `createAcpDriver` in `src/vendors/_common/acp/`) and its existing `VendorSyncAdapter.scanMcp` in `src/vendors/<vendor>/sync.ts`.

## 6. Deletions

Delete these superseded code paths and stale comments in the implementation PR so old and new logic never coexist:

- Inline base64 `extraAllow`-only matcher script (`!c.extraAllow.some(hit)`) in `readonlyMcpGuardCommand` (`src/vendors/agy/acp-config.ts:147-179`), replaced by the file-backed script reading `bellwood-readonly-mcp.json` compiled by `compileReadonlyMcpHookPlan`.
- Direct ad-hoc `readonlyDeny` merging in `buildAgyWorkspaceHooks` (`src/vendors/agy/acp-config.ts:213-216`) once `compileReadonlyMcpHookPlan` produces the unified deny and allow sets.
- Duplicate inline `connectorToolAllowed` logic in `src/shared/readonly-policy.ts:101-104`, replaced by delegating directly to `evaluateReadonlyMcpTool(...).allowed`.
- Stale expectation in `src/daemon/launch.test.ts:677` (`expect(custom.readonly).toEqual(plain.readonly)`) replaced by assertions verifying that filesystem, secret, `dataDirScope`, and `writeScope` boundaries remain identical while `connectors` carries the scoped policy.
- Stale note in `docs/readonly-worker-design.md:39` describing pre-ACP `--mode plan` `agy` settings, updated to describe the unified ACP + file-backed hook plan + shared annotation catalog.

## 7. Skeleton files

- [src/shared/limits.ts](../src/shared/limits.ts): Defines the seven `READONLY_MCP_*` timeout, pagination, tool-cap, byte-cap, cache-size, and retry-backoff constants.
- [src/shared/readonly-policy.ts](../src/shared/readonly-policy.ts): Adds unified read-only MCP types and compiling `Not implemented` skeletons for `mergeConnectorAnnotations`, `evaluateReadonlyMcpTool`, `buildReadonlyConnectorPolicy`, and `compileReadonlyMcpHookPlan` without changing existing runtime behavior yet.
- [src/daemon/driver/mcp-annotations.ts](../src/daemon/driver/mcp-annotations.ts): Defines the vendor-neutral sandboxed MCP `tools/list` annotation catalog interface and compiling `Not implemented` skeletons for `parseMcpToolsListResult` and `createReadonlyMcpCatalogService`.
- [src/daemon/launch.ts](../src/daemon/launch.ts): Adds optional `readonlyMcpCatalog` to `LaunchPreparerOptions` while keeping existing launch behavior intact until implementation.
- [src/vendors/agy/acp-config.ts](../src/vendors/agy/acp-config.ts): Adds optional `readonlyPlanPath` to `AgyWorkspaceHooksOptions` and compiling `Not implemented` skeleton for `writeAgyReadonlyMcpPlan`.
- [src/shared/readonly-mcp-gating.acceptance.test.ts](../src/shared/readonly-mcp-gating.acceptance.test.ts): Executable acceptance and regression tests for the shared read-only MCP policy evaluator and hook-plan compiler.
- [src/daemon/driver/mcp-annotations.acceptance.test.ts](../src/daemon/driver/mcp-annotations.acceptance.test.ts): Executable acceptance tests for MCP `tools/list` parsing, caching, invalidation, truncation, failure backoff, and shutdown abort.
- [src/vendors/readonly-mcp-gating.acceptance.test.ts](../src/vendors/readonly-mcp-gating.acceptance.test.ts): Executable cross-vendor and integration acceptance tests covering launch wiring, `agy` hook and ACP parity, all eight vendors, restarts, queued updates, and Windows command bounds.

## 8. Verification plan

### Acceptance scenarios

#### S1. Explicit `--readonly --caps custom --allow mcp:codegraph` works across two consecutive turns (maps to Incident fact, Source findings 1 to 3, Completion criterion 2; category: two consecutive turns)

- **First:** Launch a read-only `agy` Worker with `--readonly --caps custom --allow mcp:codegraph` where `codegraph` is enabled by the project policy and exposes `codegraph_explore` (both when `tools/list` omits `annotations` and when `tools/list` sets `readOnlyHint: true`, while `agy` omits `_meta.annotations` on ACP `session/request_permission`).
- **Next:** Send turn 1 asking the Worker to call `codegraph_explore`, then send turn 2 in the same conversation asking it to call `codegraph_explore` again and attempt a non-allowlisted server (`jenkins/get_build`).
- **User sees:** Both turns run `codegraph_explore` cleanly through `PreToolUse` and ACP `session/request_permission`, `jenkins/get_build` is denied at both layers, `launchFingerprint` stays unchanged between turns, and turn 2 shows `TokenUsage.cacheRead > 0`.

#### S2. Restart mid-operation preserves read-only MCP gating and recovers cleanly (category: restart in the middle of the operation)

- **First:** Start a read-only `agy` Worker with `--readonly --caps custom --allow mcp:codegraph`, complete turn 1 with `codegraph_explore`, and persist `vendorSessionId`.
- **Next:** Stop the daemon or child process mid-operation, restart with a fresh `ReadonlyMcpCatalogService` (cold cache), re-prepare launch files, rewrite `bellwood-readonly-mcp.json`, and resume turn 2. Also verify `close()` aborts an in-flight probe without leaking child processes.
- **User sees:** Turn 2 re-probes safely inside the OS sandbox, preserves the exact same allow and deny decisions and prompt cache reads, and leaves zero orphan probe processes.

#### S3. Capability or MCP config change while a turn is queued (category: state or configuration change while queued)

- **First:** A read-only Worker is running with `--readonly --caps custom --allow mcp:codegraph` while turn 2 waits in the queue.
- **Next:** The user disables `mcp:codegraph` on the project Capabilities page (or updates the MCP server config file on disk so a tool gains `destructiveHint: true` or changes its file stat identity).
- **User sees:** The catalog cache invalidates on config stat change, `launchFingerprint` updates, the relaunched session rewrites `bellwood-readonly-mcp.json` with `codegraph/*` denied, and turn 2 is blocked from invoking `codegraph_explore`.

#### S4. Existing `REVIEW.md` rules and security boundaries (maps to Hard prohibition 1; category: existing rules or boundaries touched)

Matching rules from `git show origin/main:REVIEW.md` and how this design satisfies each one:

1. **Worker sandboxes keep the data directory out of reach** (`src/daemon/launch.ts`, `src/shared/readonly-policy.ts`): All `secretPaths`, `secretGlobs`, `dataDirScope`, `dataDirDenied`, and `writeScope` rules remain unchanged; stdio MCP probes run inside the same read-only OS sandbox with `HUB_*` env vars stripped, and fail closed if the OS sandbox is unavailable.
2. **Vendor launch arguments never widen the permission tier** (`src/vendors/*/protocol.ts`, `driver.ts`, `spec.ts`, `capabilities.ts`): Read-only `agy` keeps `["acp", "--sandbox=false"]` without `--dangerously-skip-permissions`, `PreToolUse` never emits `decision: "allow"`, `codex` never emits `approval_mode = "approve"` for denied, destructive, or wildcard rules, and `deepseek`, `pi`, and `kimi` remain fail-closed.
3. **Read-only Workers never reach a write-capable MCP tool** (`src/vendors/*/driver.ts`, `spec.ts`, `src/vendors/_common/acp/**`, `src/shared/readonly-policy.ts`, `src/vendors/agy/acp-config.ts`): Every allowed MCP call passes `evaluateReadonlyMcpTool`; `destructiveHint: true`, `readOnlyHint: false`, `deny`, unresolved identities, unprobed servers, and unannotated `caps: inherit` tools are always rejected; `agy` `PreToolUse` denies any tool outside the compiled plan so user or project `settings.json` allow rules can never bypass ACP `requestPermission`.
4. **Caches key on identity, have a limit, and retry failures soon** (`src/shared/limits.ts`, `src/daemon/driver/mcp-annotations.ts`): `createReadonlyMcpCatalogService` uses `LRUCache` with `READONLY_MCP_CATALOG_MAX_ENTRIES`, keys on config file `stat` identity (`dev`, `ino`, `mtimeMs`, `size`) plus canonical server hash, and caches failed or timed-out probes only for `READONLY_MCP_CATALOG_RETRY_MS`.
5. **Growing data has a cap in `limits.ts`** (`src/shared/limits.ts`): All new limits (probe timeout, max pages, max tools per server, HTTP stream byte cap, LRU cache max) live in `src/shared/limits.ts`; HTTP probe bodies read as a stream and cancel immediately above `READONLY_MCP_HTTP_MAX_BYTES`.
6. **Child processes are tracked and gone before cleanup** (`src/daemon/driver/**`): Every stdio MCP probe child goes through `spawnOwnedProcess` + `trackChild`, awaits exit on timeout or `close()`, and cleans up its temporary probe directory only after the child exits.
7. **Detached child processes and temp dirs stay inside the session boundary** (`src/daemon/launch.ts`, `src/daemon/driver/**`): Probe processes use dedicated temporary directories reaped in `finally` and never touch shared `/tmp` prefixes or mount over `/tmp`.
8. **Tests wait for events, not for time** (`**/*.test.ts`): Acceptance tests use injected deterministic clocks, fake timers, or awaited promises and events, never fixed sleeps.
9. **A result is matched to its request by an id both carry** (`src/daemon/**`): JSON-RPC `initialize` and `tools/list` probe messages match replies strictly by JSON-RPC request `id`, and ACP permission replies match by JSON-RPC request `id`.
10. **Planned acceptance scenarios cover every requirement and pass real tests** (`**`): All ten verification categories are mapped below with executable tests and a recorded failing pre-implementation baseline.

Note on review stamp: This PR touches `src/daemon/launch.ts`, `src/shared/readonly-policy.ts`, `src/vendors/_common/acp/**`, and `src/vendors/*/driver.ts` / `protocol.ts`, so it requires a `bellwood/review` `success` stamp after parallel logic and real-environment review before squash-merge.

#### S5. Reopening a closed view after cached data becomes stale (category: stale web view)

Cannot apply: this change modifies only shared read-only policy evaluation, daemon launch preparation, sandboxed MCP annotation probing, and vendor drivers, and does not change any web UI view, store, or React Query cache.

#### S6. One-month data volume and large MCP catalogs (category: large data volume)

- **First:** Simulate one month of read-only Worker activity (300 finished Workers cycling through 80 distinct server configs exceeding `READONLY_MCP_CATALOG_MAX_ENTRIES = 64`) and a large MCP server returning 600 tools (exceeding `READONLY_MCP_MAX_TOOLS_PER_SERVER = 512`).
- **Next:** Probe and compile `ReadonlyMcpHookPlan` and write `bellwood-readonly-mcp.json`.
- **User sees:** The `LRUCache` evicts oldest entries cleanly at 64, the 600-tool server truncates deterministically at 512 tools with `truncated: true`, tools beyond index 512 fail closed, and the `agy` hook command length stays constant (< 700 bytes).

#### S7. Malformed or dirty data (maps to Hard prohibition 1; category: malformed or dirty data)

- **First:** Feed corrupt JSON and missing files to the `agy` `PreToolUse` hook (`bellwood-readonly-mcp.json` deleted or truncated, stdin `"not-json"`), unresolved MCP identities (`""`, `"?"`), malformed `tools/list` entries (missing `name`, non-boolean hints), conflicting wire vs catalog annotations (wire says `readOnlyHint: true`, catalog says `destructiveHint: true`, and vice versa), and probe timeouts or errors (`probed: false`).
- **Next:** Run `parseMcpToolsListResult`, `mergeConnectorAnnotations`, `evaluateReadonlyMcpTool`, `compileReadonlyMcpHookPlan`, `decideAcpPermission`, and the `agy` `PreToolUse` hook script.
- **User sees:** Zero crashes or uncaught exceptions; every malformed, unresolved, conflicting-destructive, or unprobed call fails closed (denied).

#### S8. Cross-vendor coverage across all eight vendors and Prompt Cache preservation (maps to Hard prohibition 2, Completion criteria 2 and 3; category: cross-vendor coverage)

- **First:** Exercise all eight registered vendors in `src/shared/vendors.ts` (`claude`, `agy`, `codex`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`) in read-only mode with `caps: inherit`, `caps: none`, and `caps: custom --allow mcp:codegraph` / `mcp:jenkins`.
- **Next:** Verify that `claude`, `agy`, `codex`, `cursor`, and `opencode` evaluate read-only MCP tools through `evaluateReadonlyMcpTool`, that `deepseek`, `pi`, and `kimi` remain fail-closed without loading MCP servers, and that system prompts, tool definitions, and previously sent messages never change mid-session. Compare real-session before and after `TokenUsage.cacheRead` on `agy` (and any other affected vendor) under identical model, prompt, and warm-up turns.
- **User sees:** Consistent read-only MCP gating across every supported vendor, explicit fail-closed boundaries on `deepseek`, `pi`, and `kimi`, and zero `TokenUsage.cacheRead` regression.

#### S9. Cross-platform coverage across macOS, Windows, and Linux (category: cross-platform coverage)

- **First:** Build launch inputs and `agy` hook commands for `darwin`, `linux`, and `win32` (including Windows paths containing spaces and backslashes, and a 500-tool compiled plan).
- **Next:** Generate `bellwood-readonly-mcp.json` and `buildAgyWorkspaceHooks` for all three platforms and verify OS-sandbox failure (`osSandboxed: false`) refuses to spawn stdio MCP probes.
- **User sees:** Hook commands quote `process.execPath` and `readonlyPlanPath` safely for POSIX shells and Windows `cmd.exe`, stay well below the 8,191-character Windows command-line cap regardless of tool count, and fail closed without an OS sandbox on all three platforms.

#### S10. Cross-entry-point coverage (category: cross-entry-point and layout coverage)

- **First:** Verify read-only capability propagation across `hub worker start --readonly --caps custom --allow mcp:codegraph`, Task Graph steps (`readonly: true`, `caps: "custom"`, `allow: ["mcp:codegraph"]`), Router read-only sandbox (`prepareRouterSandboxLaunch`), and watch commands (`src/daemon/watches/launch.ts`). Wide and narrow web layouts do not change in this PR.
- **Next:** Prepare launch files for each entry point and confirm Router and watch commands keep `allowUnannotatedServers` empty while custom read-only Workers receive their scoped connector policy without relaxing filesystem or secret boundaries.
- **User sees:** CLI, Task Graph, Router, and watch entry points all honor the exact same read-only MCP policy boundaries.

### Real-environment and real-CLI verification

- **Isolated local Bellwood instance + real `agy` CLI (macOS):** Start an isolated temporary Bellwood daemon (`AGENT_HUB_HOME` in a throwaway directory, isolated vendor config verified so user configs are untouched). Create a project with a real local read-only MCP server (such as `codegraph`) and a mixed or write-capable MCP test server. Dispatch a real `agy` read-only Worker with `--readonly --caps custom --allow mcp:codegraph` across two consecutive turns and verify `codegraph_explore` executes, a non-allowlisted or destructive MCP tool is rejected, and a restart mid-conversation preserves gating. Capture a Playwright screen recording or complete start-to-finish screenshot sequence.
- **Prompt-cache hard gate (real CLI):** Run comparable two-turn sessions on real `agy` before (on `main`) and after (on branch) with the same model, effort, system prompt, and warm-up turns, and record `TokenUsage.cacheRead` (parsed from ACP `Usage.cachedReadTokens`). Also verify comparable before and after `TokenUsage.cacheRead` for `claude` and `codex` (which receive updated `ReadonlyPolicy.connectors` handling) locally or on the resident test bench; any affected vendor unavailable both locally and on the test bench must be escalated via a Project Manager decision card and recorded with decision card ID and exact user quote, while any measured regression always fails review.
- **Linux `bwrap` and Windows native:** Verified by cloud CI jobs (waiting with `node scripts/wait-checks.ts <PR>` per `AGENTS.md`). Feishu and multi-computer mesh scenarios that do not apply locally run on the resident test bench (`pnpm tester`) or record scenario, reason, and `not verified`.
- **Local load:** Run at most one real-environment verification or review session on the local machine at a time.

### Commands and visual checks

- Plan-phase baseline checks:
  - `pnpm typecheck`
  - `pnpm exec vitest run src/shared/readonly-mcp-gating.acceptance.test.ts src/daemon/driver/mcp-annotations.acceptance.test.ts src/vendors/readonly-mcp-gating.acceptance.test.ts`
  - `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts`
- Implementation final local gate:
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm test:related`
  - `pnpm exec vitest run src/shared/write-scope.test.ts`
  - `pnpm verify`
- Cloud CI and real-environment evidence:
  - `node scripts/wait-checks.ts <PR>`
  - Playwright recording or start-to-finish screenshot sequence of real `agy` read-only Worker invoking `codegraph_explore` and failing closed on a destructive/non-allowlisted MCP tool, plus comparable before/after `TokenUsage.cacheRead` logs.
