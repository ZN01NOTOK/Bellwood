# Starting a read-only Codex Worker with disabled plugin servers

> Snapshot: 2026-12-01 (commit `ae78e119`)

## Plan review and decisions

Review the [thread request builders](../src/vendors/codex/protocol.ts) for the proposed source information. Run the [acceptance tests](../src/vendors/codex/readonly-mcp-startup.acceptance.test.ts) for the two reported names. The tests install a local fixture plugin and enter through the production driver. The PM opens the draft PR and reviews the baseline before implementation. User decisions needed: None.

## 1. User goal

> 另立任务修复启动配置，恢复后续审。12 月 1 日只读无外接能力 Worker #2196 两次在开线程前遇到 invalid transport，分别指向 codex_app 和 cua_repl。保持既有读写权限与工具可见性，只用 Astra high。交付根因、修前修后证据及原 Worker 续审结果。

A reviewer resumes the original Worker with its read-only profile, external capabilities set to none, and Astra high. The Worker opens a thread and continues its review. This plan changes an internal launch request. The review workflow and controls already exist. The planning fixture contains synthetic data only.

## 2. Current state and history

1. The Codex adapter reads top-level MCP definitions from the selected `CODEX_HOME/config.toml`. It reads server names and plugin IDs from enabled plugins' cached manifests. The inventory merges equal capability keys and retains the plugin ID per vendor. [Measured in the synthetic install; src/vendors/codex/sync.ts:25, :159, :241 and src/daemon/pm-capabilities/inventory.ts:226.]
2. The Worker policy selects the denied servers. The Codex capability translator uses their origin to write a plugin-scoped process override. The read-only policy independently turns the same denial into `server/*` for tool decisions, discarding the origin. [Measured in the acceptance fixture; src/shared/pm-capabilities.ts:225, src/daemon/launch.ts:224, src/shared/readonly-policy.ts:202 and src/vendors/codex/capabilities.ts:27.]
3. The driver starts `app-server --listen stdio://` with those process arguments. After `initialize`, the handshake sends a second configuration in `thread/start` or `thread/resume`. Its read-only renderer translates the wildcard into `mcp_servers.<name>.enabled=false`. Codex interprets that key as a top-level server definition. A plugin's transport belongs to the plugin and cannot complete that definition. [Measured on codex-cli 0.172.0; src/vendors/codex/driver.ts:386, src/vendors/codex/handshake.ts:31 and src/vendors/codex/protocol.ts:120-154 at the snapshot.]
4. Commit `4e69cbff` previously corrected the CLI override for plugin servers. Its design records the same distinction in the older `docs/pm-capabilities-design.md` at `3437df1f^`. Commit `687149cd` supplied capability denials to the shared read-only policy. The process and thread serializers can now address the same denial using different configuration paths. [Inferred from the two commits and verified at both protocol boundaries.]

### Isolated loader evidence

The fixture installs a real local marketplace plugin under a fresh home and sets the model to `gpt-6.2-astra` with high reasoning effort. A loopback model URL, a synthetic credential, and the absence of a model turn keep the run independent of an account. No inspection files or original Worker session were used.

| Input to codex-cli 0.172.0 | Observation |
| --- | --- |
| Empty fixture, no MCP overrides | `initialize` and `thread/start` succeed. |
| Valid standalone stdio definition plus a top-level disable | CLI and thread-level disables each load. |
| No standalone definition, artificial CLI top-level disable for `codex_app` | Process exits 1 before it answers `initialize`, with `invalid transport`. |
| Installed plugin, only its native disable applied | `mcp list --json` changes the fixture server's `enabled` from true to false. `config/read` at the fixture cwd has no such top-level declaration. |
| Plugin disable plus Bellwood's top-level thread disable | `initialize` succeeds. `thread/start` returns `-32600`, with `failed to load configuration: invalid transport`. The actual driver fails with each reported name independently. |
| Plugin and standalone stdio server share a name | With the plugin disabled, `mcp list --json` still shows the enabled standalone transport. A top-level denial protects this configuration. |

A second probe on the same fixture shows the failure is not limited to `.enabled`. A top-level `mcp_servers.<plugin-only name>.enabled_tools`, `.disabled_tools` or `.tools.<tool>.approval_mode` returns the same `-32600 invalid transport` at `thread/start`, for both stdio and HTTP plugin servers. The same keys on a name with a top-level stdio or HTTP declaration load. The plugin-scoped form `plugins.<id>.mcp_servers.<name>.{enabled,enabled_tools,disabled_tools,tools.<tool>.approval_mode}` is accepted at `thread/start`. [Measured on codex-cli 0.172.0 with synthetic servers.] The catalog loop in `codexReadonlyConfig` (`src/vendors/codex/protocol.ts`) emits tool-level keys for probed servers in `inherit` and `custom` Worker modes, so implementation must handle the whole key family. It must not drop tool filters for an allowed plugin-only server, because that would widen tool visibility.

A third probe used a real stdio MCP fixture server with three tools and read the thread's `mcpServerStatus/list`:

| Thread config on codex-cli 0.172.0 | Visible plugin tools |
| --- | --- |
| None | All three. |
| `plugins.<id>.mcp_servers.<name>.enabled_tools` with one tool | Only that tool. |
| `plugins.<id>.mcp_servers.<name>.disabled_tools` with one tool | The other two. `mcpServer/tool/call` on the disabled tool fails with `tool ... is disabled`. |
| Process disables the plugin server, thread sets the dotted `enabled_tools` or `approval_mode` | None. A dotted key merges into the process table and never re-enables the server. |
| Process disables the plugin server, thread sets an object value at `plugins` | The listed tools. The object value replaces the process's server table and re-enables the server. |
| `plugins."<id>"...` or `mcp_servers."<name>"...` | Codex takes the quotes literally. It silently ignores the plugin key and fails on the server key. |

Route tool-level keys for allowed plugin-only servers through dotted plugin-scoped keys. Never use an object value. `approval_mode` is accepted in the nested form, but whether it takes effect cannot be observed without a model turn. Ignoring it would only cause an extra elicitation that `decideMcpElicitation` answers with the same policy, so it cannot widen access.

Bellwood's Codex thread serializer owns the reproduced defect. The same vendor diagnostic can also originate during CLI configuration loading. The original incident report gives the names but does not distinguish these phases. A successful resume of #2196 is a separate delivery criterion.

## 3. Reference designs and approach comparison

Codex defines standalone servers by stdio command or HTTP URL. Claude Code also distinguishes installation scopes and plugin-provided servers. Bellwood already represents plugin ownership in its session capabilities. The missing fact at thread serialization time is whether this process also has a standalone declaration for that name. [Codex MCP configuration](https://developers.openai.com/codex/mcp/) and [Claude Code MCP installation scopes](https://code.claude.com/docs/en/mcp).

| Approach | Effect on the two fixtures |
| --- | --- |
| Resolve the affected names in the existing Codex handshake | The plugin-only fixture opens. The same-name standalone server keeps its disable. One local RPC can cover all candidate names. |
| Remove every thread denial for names in the plugin map | The same-name standalone fixture keeps an enabled server. Inventory metadata identifies a plugin owner but does not exclude another declaration. |
| Build a private copy of the merged Codex configuration for each launch | This would require reproducing config layers, plugin registration, and credential handling. The real app-server already exposes the relevant declarations. |

Use the first approach. For a read-only launch, derive the candidate names from the thread config keys whose server a plugin owns. Take that ownership from the plugin disables actually applied to that process, plus the launch's `ReadonlyConnectorPolicy.pluginOf` for allowed plugin servers, which `src/daemon/launch.ts` fills from the same inventory snapshot. Read `config/read` with the thread cwd after initialization and before opening the thread. Keep only candidate names that also occur in the returned top-level server table. Never log the returned configuration. If Codex cannot resolve the configuration, fail closed and retain the original error.

At the shared start and resume serializer, a key for a plugin-owned name with no top-level declaration is omitted when the process already disables that server, and is otherwise moved to `plugins.<id>.mcp_servers.<name>.<key>`. A name or plugin ID outside plain `[A-Za-z0-9_-]` (plus `@` for plugin IDs) keeps its top-level key, so Codex fails closed. Preserve standalone denials, an explicit independent policy denial, per-tool decisions, and the filesystem profile. Keep the capability fingerprint and pre-turn change checks. An independently initiated fork that did not receive the capability arguments has no grounds to omit a denial. Keep all source information local to the process that sent the arguments.

## 4. Performance and bounds

New limit constants: None. The source lists are intersections of a single launch's denied plugin servers with the current configuration. Discard them at process exit. Use the existing handshake timeout, match replies by request ID, and query once per affected process. Review startup latency on a matched synthetic fixture before and after implementation. No ledger or UI collection grows.

## 5. Cross-vendor and cross-platform unification

The shared policy still decides tool access for all eight registered vendors. Only `src/vendors/codex/protocol.ts` needs to know the meaning of the Codex thread override. The handshake uses the existing stdio transport on macOS, Windows, and Linux. A new vendor implements its own protocol adapter. The change needs no platform process wrapper, package, or schema migration.

## 6. Deletions

Remove the duplicate standalone disable for a plugin-only name from the serialized thread request. Keep the plugin-scoped disable on the process, including when every member of that plugin is disabled. No stored settings or prompts need deletion.

## 7. Skeleton files

- [protocol.ts](../src/vendors/codex/protocol.ts) derives `pluginMcp` from the launch, applies the `config/read` reply with `applyConfigRead`, and owns the one serialization point used by start and resume.
- [handshake.ts](../src/vendors/codex/handshake.ts) sends `config/read` with the thread cwd after `initialize` and any skill roots, only when `pluginMcp` is set. An error or a reply without a server table fails startup before a thread opens. The reply is not logged, and the result lives only on that process's launch config.
- [readonly-mcp-startup.acceptance.test.ts](../src/vendors/codex/readonly-mcp-startup.acceptance.test.ts) covers protocol output through `applyConfigRead`, the same-name collision, tool-level keys in `inherit` and `custom` modes, the read-only profile, real Worker launches with stdio and HTTP plugin servers, and real tool visibility.
- [README.md](README.md) indexes this plan.

## 8. Verification plan

| Scenario | First | Next | User sees / assertion |
| --- | --- | --- | --- |
| S1. Both reported names | Install a fixture with one reported name. Confirm it is enabled. | Apply the Worker policy and start a read-only Worker via the real Codex driver. | The CLI shows the plugin disabled. The driver records a thread ID. The two native cases catch missing handshake wiring. |
| S2. Resume and fallback | Build the start and resume requests for the same plugin-only source. | Inspect the outgoing JSON in the four protocol cases. | Both carry the read-only profile and avoid creating a transportless declaration. A fallback start uses the same source facts. |
| S3. Permissions and tool visibility | Include a real standalone declaration with the same name, or supply a denial with no plugin disable. | Serialize the thread configuration and ask the elicitation gate about a destructive tool. | The standalone disable survives. The tool is declined. The secret path is denied. The turn retains Astra high and inherits the read-only permission profile. |
| S4. Recovery and original review | Replay the red baseline, apply the implementation, then repeat S1-S3. | Resume #2196 in the original environment with its original settings. | The designated later Worker records its review result and whether the original thread resumed or the driver opened a new one. |

Run the deterministic cases on each supported OS. The real-CLI cases require an explicitly selected binary. On a POSIX test host the pre-implementation command is:

```sh
BELLWOOD_TEST_CODEX_BIN=codex pnpm exec vitest run src/vendors/codex/readonly-mcp-startup.acceptance.test.ts src/vendors/codex/protocol.test.ts
```

On macOS with codex-cli 0.172.0, six changed-behavior cases failed and 24 controls passed. The failures were four start/resume assertions and two real driver launches reporting `invalid transport`, one per server name. Keep these assertions intact for the green run.

On the implementation head, all 17 acceptance cases pass with `BELLWOOD_TEST_CODEX_BIN`. Reverting only the serializer fails 12 of them with `invalid transport`: the original six, the HTTP launch, real tool visibility and four new protocol cases. The fixture sets `project_doc_max_bytes=0` because Codex reads AGENTS.md through its own `sandbox-exec` helper, which cannot run inside a Worker's macOS sandbox. Run the existing cross-vendor read-only acceptance suite and the local gates, including `pnpm verify`, on the implementation head.

For real-environment review, capture the original Worker settings, launch outcome, two consecutive review turns and final result in a screenshot sequence with inspection content excluded. Reopen or restart the driver between runs and exercise resume. On a synthetic queued Worker, add a same-name declaration before launch and verify its denial. Exercise a failed or malformed config reply and require the driver to report a startup error before a turn. Compare the allowed tool list and warm `TokenUsage.cacheRead` on comparable Astra high sessions using a working pre-fix control. The failing launch produces no usage sample. Real-CLI synthetic startup was verified on macOS. Windows, Linux, model turns and the original review await their assigned verification steps.

The matching review rules are “Vendor launch arguments never widen the permission tier,” “Read-only Workers never reach a write-capable MCP tool,” “Tests wait for events, not for time,” “Planned acceptance scenarios cover every requirement and pass real tests,” and “A guard detects changes to the behavior it protects.” S1-S3 exercise the serializer through its real caller, wait for the driver's startup promise and retain the failing transport as a negative control. UI cache races, month-scale ledger growth, Feishu, mesh, and responsive layout do not participate in this launch. Other vendors share the unchanged policy and have no Codex loader or changed prompt.
