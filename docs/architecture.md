# Bellwood architecture

Core subsystem architecture for Task Graph orchestration, Router, vendor plugins, external capabilities, account mesh, and Feishu integration. See [Ledger database](ledger-database.md) for SQLite locking and migrations, and [Worker write and read scope](write-scope.md) for OS sandboxes.

## Task Graph

Multi-step project work is persisted as a directed acyclic graph (`task_graphs`, `task_graph_steps`, and `task_graph_edges` in SQLite). Once a PM creates a graph with `hub graph create --stdin`, the daemon advances clean steps automatically without waking the PM between steps.

### Step states (`TaskNode` in `src/shared/domain.ts`)

1. **`pending`**: Waiting on upstream `task_graph_edges` to reach `done`.
2. **`running`**: Dispatched to an active Worker in an isolated `git worktree` (or the main folder with `--no-worktree`).
3. **`waiting`**: Paused on `waitingFor: "user"` (a `hub ask --node` decision card or a system `UserBlocker` card) or `waitingFor: "pm"` (`confirm: true` checkpoint, Worker `有问题`/`放弃了`, non-empty `偏离`, failed review, or process error).
4. **`done`**: Completed (`skipped: false`) or skipped (`skipped: true`), unlocking downstream dependents whose upstream edges are all `done`.
5. **`cancelled`**: Unfinished when the graph was cancelled; clears active Worker and waits while retaining history and existing results.

Read-path compatibility (`src/shared/task-graph-compat.ts`) normalizes legacy payloads with a `WeakMap` cache for stable references.

### Handoffs, workspace lineage, and checkout

- **Zero-PM-hop progression**: A normal step finishing with `状态: 做完了` and `偏离: 无` records its handoff (`交棒`), commit SHA, PR URL, and deliverables, marks the step `done` (or pauses on `waitingFor: "pm"` when `confirm: true`), and dispatches unlocked dependents immediately.
- **DAG workspace lineage (`src/daemon/ledger/task-graphs/workspace.ts`)**: `resolveStepLineage` resolves upstream lineage as a meet-semilattice over the DAG, treating `review: true` and skipped steps as pass-through nodes. A sequential code step or fix step after parallel reviews inherits the unique upstream implementation worktree, PR branch, delivered commit expectation, and ancestor worker ownership. `isStepWorktreeContested` counts only non-review, non-skipped downstream continuers (excluding `base: "main"`), so parallel reviews do not force a fork while true parallel code branches fork cleanly. Explicit `base: "main"` steps and multi-implementation fan-ins start fresh off `main` while still receiving all upstream handoffs. `graphStillUsesStepWorktree` holds an upstream worktree until all downstream continuers and targeting reviews finish.
- **Delivered-commit checkout (`src/daemon/git/branch-tip.ts`)**: `resolveBranchTip` fetches from the branch's resolved remote (push remote, `remote.pushDefault`, upstream remote, or sole matching remote; never hardcoded), picks the newer head (preferring the remote head when upstream reported it, even after force-push), and cross-checks upstream's reported commit. Inherited worktrees run `worktree.sync` before the first turn (`base_commit` stays null until sync finishes) and feed into `enqueueFirstTurn` in message-id order.
- **In-place Worker replacement**: `hub worker start --node <key>` hands over a node with bounded predecessor summaries, final message, and recent step logs (`src/shared/limits.ts`).

### On-demand skill, decisions, blockers, deliverables, and reviews

- **PM guidance** lives in the opening prompt and the CLI registry. Retired built-in skills are excluded from launch and handover. Existing task graphs still have an explicit manual through `hub help graph`.
- **Decisions, `UserBlocker`, and deliverables**: Pending ask cards stay open across Worker/step transitions until answered, settled via `hub graph decide`, replaced, or closed (`hub ask close --message <id>`). Missing/signed-out vendor CLIs emit `UserBlockerCard` (`POST /api/user-blockers/:id/recheck` re-probes `ModelCatalogs` outside SQLite transactions). Deliverable files (`文件:` or `--file`) copy asynchronously into `sent-files/` under `SENT_FILES_*` limits and `DataDirReadScope`.
- **Verify-only independent reviews (`review: true`, `src/shared/review.ts`)**: Checks out a detached-HEAD worktree in a read-only sandbox ([Read-only Worker isolation](write-scope.md#read-only-worker-isolation)) with a `pre-push` hook blocking pushes, uses a minimal project-agnostic protocol (`结论: PASS | FAIL`, `验证提交: <sha>`), and runs `review.verify` before accepting `PASS` to verify `验证提交` and ensure neither local, remote, nor PR heads moved during review (otherwise transitioning to `waitingFor: "pm"`).
- **Version-bound independent reviews (`hub worker start --review-branch <branch> --expect-commit <sha>`, `src/daemon/ledger/workers/review-results.ts`)**: An off-graph reviewer gets the same read-only detached checkout, pinned to one full commit and to the chosen scope (local branch, one remote branch, or that branch plus its PR), without setup commands. Each finished turn stores one row in `worker_review_results` with the reported verdict, then `review.verify` rechecks the checkout and target before the PM is notified. A verdict is `verified`, `invalid` (a change was confirmed, or the report is incomplete, malformed, or was written before a PM or user input of its turn was read), `unavailable` (Git or the file system could not answer), or `superseded` (a later input, turn, session, or report replaced it first). `src/daemon/ledger/review-currency.ts` decides whether a result was replaced for verification, notice delivery, `hub worker show`, and group views alike, so a verified row keeps its history but stops being current. If a verified notice is replaced before the PM receives it, one wake-up takes its place unless the PM already moved on. `hub worker show` probes the target again, so a `PASS` is current only while it was not replaced and the target still matches the verified commit. A daemon shutdown leaves the check pending without spending an attempt. Closing the Worker never implies a pass.
- **PM commands**: `hub graph create --stdin`, `show`, `patch`, `ask`, `decide`, `skip`, `finish`, and `cancel`.

## Router

Router (`#/router` and 1-on-1 Feishu chat) aggregates decisions and routes commands across all projects and linked computers via two tracks:

1. **Track A (zero-LLM card aggregation)**: Pending `hub ask` cards, Task Graph gates that asked a question, sandbox and app approvals, and `hub router ask`/`report` items stream from local and mesh ledgers into the `Needs You` tray and settle directly on the owning computer (`src/web/decision-actions.ts`). The web app keeps one set of waiting cards per computer (`src/web/waiting-state.ts`), and every badge, dot, list and notification reads it. A card ends as soon as its chat message says that it is answered or closed, whether an event, a snapshot or a page of history brings that message, and nothing read later reopens it while the daemon keeps running. `UserBlocker` steps that end with Done are listed in Work but never counted.
2. **Track B (stateless single-turn dispatch, `src/daemon/router/`)**: Natural-language prompts run in a fresh one-shot unsandboxed session (aligned with PM process permissions) rooted at `state/router-home`, carrying no unbounded transcript, with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and API-level dispatch guards limiting `hub` calls to `hub dispatch`. User-enabled Router MCPs and connectors run with full access during dispatch turns, while background `catalog` turns force all external capabilities to `none` and omit `hub` credentials. `hub dispatch pm --verbatim` copies exact user text and attachments at the ledger layer without re-serialization.

- **Two-tier `ProjectCatalog` (`src/daemon/project-catalog/`)**: Incrementally maintained in SQLite from PM activity and top-level repo docs (`PROJECT_CATALOG_FILE_MAX_CHARS`). Tier 1 injects compact one-line project cards into every Router prompt (`PROJECT_CATALOG_CARD_MAX_BYTES`); Tier 2 fetches full stage briefs on demand via `hub router catalog --pm <target>`.
- **`ForwardReply` and fast model selection**: Forwarded PM turns link back via `meta.replyId` (`src/shared/turn-reply.ts`) so live status and final Markdown replies render inline under the originating Router command. Each vendor declares `routerDefault` in `spec.ts`; `Auto` picks the highest-priority ready local vendor, or users can pin a vendor/model/effort. All queues and prompt inputs are bounded in `src/shared/limits.ts` and memoized via `WeakMap` selectors.

## Vendor plugins

Eight coding-agent CLIs run behind one plugin contract so shared layers stay vendor-neutral (`src/vendors/`, guarded by `src/shared/vendor-guard.test.ts` and `src/vendors/contract.test.ts`):

- **`VENDOR_LIST` (`src/vendors/registry.ts`)**: Single registry pointing to `src/vendors/<id>/spec.ts` (`VendorSpec`, browser-safe metadata, CLI/env overrides, fallback models, `routerDefault`, `home.readonlySecrets`, `capabilities`) and `daemon.ts` (`VendorDaemon`, driver, catalog, composer, setup, transcript, handover, capabilities, sync).
- **Shared helpers (`src/vendors/_common/`)**: Standard ACP transport (`_common/acp/`), comment-preserving JSONC/TOML config patchers and skill sync (`_common/sync/`), and SSRF-hardened OAuth loopback callback parsing (`_common/setup/loopback-callback.ts`).

| Vendor ID | CLI binary | Wire protocol | System-prompt channel | Read-only write guard |
| --- | --- | --- | --- | --- |
| `claude` | `claude` | `stream-json` stdio | Resident (`--append-system-prompt-file`) | Native (`claude` sandbox; MXC on Windows) |
| `codex` | `codex` | `codex app-server` JSON-RPC stdio | Resident (`baseInstructions` / `developerInstructions`) | Native (`default_permissions` on macOS/Linux; MXC on Windows) |
| `agy` | `agy` | ACP (`agy acp` via `_common/acp/`) | Resident (`--add-dir` isolated rule folder in `state/launch/<id>`, ~60 KB budget) | Outer OS sandbox + ACP gate + `PreToolUse` hook |
| `pi` | `pi` | `--mode rpc` JSON stdio | Resident (`--append-system-prompt`) | Outer OS sandbox + `--exclude-tools edit,write --no-mcp` |
| `deepseek` | `dsh` | ACP (`@agentclientprotocol/sdk`) | Resident (`--patch` `system-prompt.config.personaSuffix`) | Outer OS sandbox + empty MCP list |
| `cursor` | `cursor-agent` | ACP (`cursor-agent acp`, model via ACP config) | First user message + post-compaction re-injection | Outer OS sandbox + ACP permission gate |
| `opencode` | `opencode` | ACP (`opencode acp`, private server per process) | First user message + post-compaction re-injection | Outer OS sandbox + `plan` mode + `OPENCODE_CONFIG_CONTENT` deny rules |
| `kimi` | `kimi` | ACP (`kimi acp`, `wire.jsonl` failure watcher) | First user message | Outer OS sandbox hiding all MCP config sources (`yolo` mode) |

- **Steering, persona updates, renewal, and switching**: Drivers support mid-turn steering/cancellation where available, apply persona/mode edits on the next turn via `personaRevision` (`persona-note.ts`) without restarting, renew long PM threads in the background (`src/daemon/handover/`, carrying handover + verbatim tail + `loaded-skills.ts`), and switch PM vendors instantly in one SQLite transaction.
- **Claude Code prompts on resume**: Claude Code normally keeps the system prompt recorded on a conversation's first request. Every session launch passes `--system-prompt-snapshot off` (`buildClaudeArgs`), so a resumed session gets the current prompt with its history. A CLI that rejects the flag is relaunched without it. Handover forks omit the flag and keep Claude Code's default. The cost is a full prompt-cache write whenever the prompt differs from the previous launch, including after memory edits.
- **Providers setup and union sync**: `src/daemon/provider-manager/` handles installs, `state/provider-secrets.json` (`0600`), and OAuth/device-code login (6 SSRF checks in `loopback-callback.ts`). `src/daemon/vendor-sync/` previews and atomically syncs union MCP configs and skills with backups in `backups/`.
- **Adding a vendor**: Create `src/vendors/<id>/{spec,daemon}.ts`, register in `VENDOR_LIST`, document `AGENT_HUB_<UPPER_ID>`, and run `contract.test.ts`, `vendor-guard.test.ts`, `write-scope.test.ts`, and `pnpm verify`.

## Stops by hand

- **Stop record.** Pressing stop on a PM or an open task Worker writes a `stopped` system message in that conversation. Its message ID is the stop number. The stop belongs to the PM or Worker, so a new session, compaction, restart or upgrade leaves it in force until `resumedBy` is written. Turns also record `stop_source='user'` when the user only steers, so never infer a stop from them.
- **Resume.** `hub resume <stop>` resumes a PM and `hub worker send <worker> --resume <stop> --stdin` resumes a Worker. Only the latest stop number works, once. Repeating the same request returns its receipt until the next stop. Everything except the user's own messages stays queued meanwhile. The CLI requires `workCapabilities.manualResume`.
- **Upgrade.** `0094_manual_stops.sql` records a stop for each PM and open task Worker whose last turn was stopped as `user`.
- **Rollback.** Earlier code opens the ledger only with the upgraded migration directory intact, ignores stop records and releases what waits. Stop the daemon and run this read-only query first. Do not roll back until it returns no rows: the user decides whether each one resumes or ends.

```sql
SELECT c.id AS conversation_id, c.kind, c.title, w.id AS worker_id, s.id AS stop_id
FROM conversations c
JOIN messages s ON s.id = (
  SELECT max(id) FROM messages
  WHERE dedupe_key > 'system:' || c.id || ':stopped:' AND dedupe_key < 'system:' || c.id || ':stopped;')
LEFT JOIN workers w ON w.worker_conversation_id = c.id
WHERE s.meta ->> '$.resumedBy' IS NULL AND (w.id IS NULL OR w.status = 'open');
```

## External capabilities

External capabilities (`skill:<name>`, `mcp:<name>`, `connector:<vendor>:<id>`) control optional context-bearing extras scanned by `src/daemon/pm-capabilities/inventory.ts` and stay strictly orthogonal to `--readonly` and OS sandboxes (`src/shared/pm-capabilities.ts`).

| Scope | Default | Storage |
| --- | --- | --- |
| Project defaults | every kind `all` | `default_capability_policies`, `default_capability_overrides` |
| Router | every kind `none` | `router_capability_policies`, `router_capability_overrides` |
| PM (project) | inherit Project defaults | `pm_capability_policies`, `pm_capability_overrides` |
| Worker / Task Graph step | `inherit` | `worker_capabilities`, `task_graph_step_capabilities` (row only when not `inherit`) |

- **Two-layer inheritance (`CapabilityLayer`)**: A project pins only deviations from Project defaults (`pinned key > pinned kind base > Project defaults`). `DELETE /api/pms/:id/capabilities` resets the layer. `resolveSessionCapabilities` returns `null` when everything is enabled so all-open sessions keep identical launch arguments.
- **Worker modes (`WorkerCapabilities`)**: `inherit` (project effective policy), `none` (no extras), or `custom` (`allow: [keys]`, intersected with the project's effective policy on every launch; blocked keys are reported in the `hub worker start` receipt). Unparseable stored rows fail closed to `none`. Set via `--caps none|custom --allow <key>` or Task Graph step `caps`/`allow`.
- **Vendor `capabilities.isolation` and restarts**: Each `spec.ts` declares `session` (hidden from session), `tool_deny` (loaded but tools denied), or `shared` (global vendor config), plus `pluginIsolation`. Capability-only changes wait for active background tasks before resuming with new args, while model/cwd/addDir changes restart before delivery; Claude, Codex, and Pi hold mid-turn steering when capabilities change.
- **Design Workers (`hub worker start --design`)**: A `worker_design_grants` row lets one Worker publish a design to a private web page. Every launch, including resumes, reads the row and applies the `env` and `allow` rules from the vendor's `capabilities.design`. No other session gets them. The instructions sit in the Worker's first message, so shared system prompts stay unchanged.
- **Project setup command (`Project.setupCommand`)**: Shell command run in each newly created Worker worktree before launch (`hub project setup` or `PUT /api/projects/:id/setup-command`; non-blank, no NUL byte, capped by `MAX_SETUP_COMMAND_BYTES`, `null` clears). Existing worktrees are unaffected.

## Account mesh and relay

Bellwood links macOS, Windows, and Linux computers peer-to-peer without public IPs, SSH tunnels, or VPNs (`src/daemon/mesh/`, `src/daemon/peers/`, `src/mesh/`, `src/relay/`).

- **Identity and GitHub Device Flow**: Each daemon keeps a UUID in `state/device.json`, generates an Ed25519 keypair (`state/mesh/key.pem`, `0600`) and self-signed X.509 cert (`state/mesh/cert.pem`, `CN = <deviceId>`), and signs in via passwordless GitHub Device Flow (`POST /v1/register`). The relay verifies GitHub identity, derives `acct_<base32(sha256("github:" + numericUserId))>`, marks the first device `active` and subsequent ones `pending`, and both sides discard the GitHub token (saving `state/account.json`, `0600`). Subsequent relay sessions authenticate with Ed25519-signed server nonces.
- **Six-digit SAS verification (`state/peers.json` v2)**: `pending` devices can exchange only bounded `signal` frames (`<= 4 KB`). Existing peer `A` and new device `N` run a commit-then-reveal nonce exchange (`ApprovalCeremony.outstanding()` resends missed frames on reconnect; duplicates replay idempotently in arrival order) and compute a 6-digit SAS from `SHA-256(fingerprintA || fingerprintN || nonceA || nonceN)`. Mutual **Match** writes `peers.json` v2, broadcasts a signed trust statement, syncs the trust table over mTLS, and promotes `N` to `active`. Removing a computer broadcasts a signed revocation that fails TLS handshakes on both LAN and relay.
- **Transport (LAN first, blind E2EE relay fallback)**: Every daemon listens on `MESH_LISTEN_PORT` (`4320`, mTLS 1.3, `ALPN: fusa-mesh/1`), verifying peer cert SHA-256 against `peers.json` v2 and `CN`. `dial(deviceId)` tries SSRF-filtered LAN candidates first (`250 ms` head start; `60 s` backoff on failure) and races a blind relay WebSocket channel (`/v1/accounts/<acct>/channels/<id>`, `64 KB` max frame) piping raw TLS 1.3 ciphertext within `MESH_DIAL_TIMEOUT_MS` (`10 s`). Verified streams enter Fastify `meshEntry`, which blocks multi-hop `/d/` forwarding and `ENTRY_ONLY_API_PREFIXES`.
- **Relay core (`src/relay/core.ts`)**: Shared Web-API core powering Cloudflare Workers + SQLite Durable Objects (WebSocket Hibernation; see [Relay operations](releasing.md#relay-operations)) and self-hosted Node (`src/relay/node/server.ts`), with `CF-Connecting-IP` probation/active rate-limit hardening in `src/relay/guards.ts`.
- **Feishu hub lease and failover**: The account Durable Object awards the single `feishu` lease to the highest-priority online computer in **Hub order** (shown as **Computers** in Channels settings). Only the holder runs `WSClient`; every computer sends its own project cards and Router briefings directly over HTTPS (splitting `FEISHU_CARDKIT_BUDGET_PER_SECOND`). Inbound project group messages forward via `/api/peer/feishu/inbound` or queue in `feishu_offline_inbox` (`24h` TTL). The holder publishes encrypted inbound checkpoints (`GET`/`PUT /v1/accounts/:account/leases/:name/checkpoint`, epoch- and sequence-fenced); incoming hubs merge the relay checkpoint and peer `/api/peer/feishu/inbound-state` before connecting (falling back gracefully on `404` from older relays).
- **Unified Router host and causal config sync**: Web `#/router`, the top bar, and Feishu all share the same online host computer (`feishuHolder`, falling back to `pickCenter(centerPriority)` and `LOCAL_DEVICE`, with a `ROUTER_HOST_FAILOVER_GRACE_MS` debounce window for stalled peers). Trusted Account Mesh peers may read and submit Router commands over mTLS (`GET/POST /api/router/commands`, `POST /api/router/commands/:id/retry`, `/api/state`, `/api/ws`), while Router model settings and capabilities replicate peer-to-peer via `PUT /api/peer/router/config` (1-RTT bidirectional merge bounded by `ROUTER_CONFIG_SYNC_MAX_BYTES`) ordered by monotonic Lamport `(rev, writer)` stamps in `router_sync_meta` without wall-clock comparisons.

## Feishu integration

Outbound persistent WebSocket (`WSClient`) integration for 1-on-1 Router chat, per-project groups, guest tiers, and interactive decision cards with zero public IP (`src/daemon/feishu/`, `src/feishu/`, `src/shared/feishu.ts`).

- **SDK boundary and setup**: Only `src/daemon/feishu/sdk.ts` imports `@larksuiteoapi/node-sdk`; all other modules use `FeishuTransport` (`src/daemon/feishu/transport.ts`). QR onboarding (`registerApp`) writes `state/feishu-secrets.json` (`0600`), binds the owner via first DM or bind code (`FEISHU_BIND_CODE_TTL_MS`), and rejects peer `/api/feishu/*` calls with `forbidden_peer`. Daemons without Feishu skip loading the SDK (~40 MB saved) and load `sharp` lazily.
- **Router 1-on-1 chat and slime project groups**: Direct messages route to Router; card buttons carry `d: <deviceId>` for hub forwarding, and send UUIDs include device ID and destination (`f` vs `rf`) so Feishu app-wide deduplication never collides across ledgers. Each non-archived PM gets a private group with its pixel fruit slime avatar (SHA-256 cached in `feishu_avatars`) and `fusa:<deviceId>:pm:<pmId>` description marker.
- **Wake rules and guest tiers (`feishuWakes`, `feishuGuestMay`)**: Solo owner groups wake on every message; team groups switch to `@bot` mode with a bounded passive context buffer (`FEISHU_CONTEXT_*`, `2h` TTL). Per-group guest tiers default to `observer` (passive context only), with `chat_only` (`@bot` turns; cards/Stop/uploads owner-only) and `collaborator` (`@bot`, cards, Stop, uploads). `FEISHU_GUEST_BLOCKED_HUB_COMMANDS` hard-blocks host/system mutations in `hubCall` during guest-triggered turns, and enabling elevated tiers displays an explicit host-privilege warning.
- **Streaming cards and media**: Replies stream via CardKit JSON 2.0 (`300 ms` flush, `9m` stream renewal before Feishu's `10m` timeout, multi-card splitting past `FEISHU_CARD_MAX_CHARS`) with an inline **Stop** button, empty-stop recall, failure closure via `describeFailure`, bidirectional desktop/Feishu card sync, and concurrent pre-upload (`FEISHU_UPLOAD_CONCURRENCY = 3`).
- **Watchdog and catch-up**: `sdk.ts` sets `FEISHU_WS_PING_TIMEOUT_S` and `handshakeTimeoutMs`. On connect/reconnect, the hub merges checkpoints/peer state, fetches `GET im/v1/messages` oldest-first over a 15-minute window (30s overlap), claims each message ID in `state/feishu-inbound.json` before dispatch, advances the cursor only after handling, and probes older gaps up to `FEISHU_INBOUND_GAP_PROBE_MAX_PAGES` pages. Outbound catch-up patches settled cards, replays up to `FEISHU_CATCHUP_MAX_MESSAGES` missed replies, resumes uploads, and drains `feishu_offline_inbox`.
