# Worker write and read scope

Ordinary Workers run inside a native OS sandbox that restricts writes inside protected roots and restricts reads across Bellwood's data directory (`~/.agent-hub` by default). On macOS, an explicitly mounted Computer Use capability can request a user-approved exception to the outer sandbox (see [Security policy](../SECURITY.md)). Project Managers and single-turn Router sessions run unsandboxed (`workerWriteScope` returns `null` when `role !== "worker"`).

- **Vendor-neutral scope definition**: `src/shared/write-scope.ts` builds `WriteScope` (`dataDir`, `protectedRoots`, `writableDirs`, and `readScope`) and attaches it to `LaunchFiles.writeScope`.
- **OS enforcement**: `src/daemon/driver/write-scope.ts` (`WRITE_SCOPE_ENFORCERS` and `spawnInWriteScope`) wraps Worker processes on macOS, Linux, and Windows.

## Write boundary

Inside every protected root (`protectedRoots`: `dataDir` plus any cross-volume worktree roots such as `<drive>:\.fusa-wt\<hash8>` on Windows), a normal Worker may create or modify files **only** inside its assigned worktree (`writableDirs`). Sibling worktrees, `state/`, `backups/`, `run/`, and top-level entries inside protected roots are read-only or unreadable.

Outside `protectedRoots`, a normal Worker keeps the current OS user's permissions so it can read and write the project repository, update `.git` metadata, install dependencies, and access the network. A Worker started with `--no-worktree` has `writableDirs: []`, which blocks all writes inside `protectedRoots` while leaving the project folder writable.

## Data-directory read and socket boundary

Normal Workers enforce least-privilege read access over `dataDir` via `DataDirReadScope` (`src/shared/write-scope.ts`), stored in `WriteScope.readScope`. Read-only Workers read what the Project Manager reads (see [Read-only Worker isolation](#read-only-worker-isolation)); `hub trigger` commands keep this boundary through `ReadonlySandboxInput.dataDirScope`:

- **Denied by default**: The entire `dataDir` is unreadable. Workers cannot read `state/` (`ui-token`, `*-secrets.json`, `mesh/`, `push-*.json`, `hub.sqlite*`, `peers*.json`, `pm-memory/`, `personas/`, `router-home/`, `logs/`, setup logs such as `state/logs/setup/worker-<id>.log`, or other sessions' launch directories), `backups/`, `pm-home/`, `sent-files/`, or any future top-level entry unless added to `DATA_DIR_READABLE_ENTRIES`.
- **Readable allowlist**:
  - `worktrees/`, `uploads/`, and `tools/` (`DATA_DIR_READABLE_ENTRIES`).
  - `run/bin/` (`RUN_DIR_READABLE_ENTRIES`, providing the `hub` command wrapper).
  - The session's own launch directory `state/launch/<sessionId>/` (prompt, vendor settings, skills, rules, and review `pre-push` hooks).
  - Session `cwd` or `addDirs` entries that sit strictly inside `dataDir` when explicitly permitted via `extraReadable`.
- **Socket allowlist**: Only `run/hub.sock` (`RUN_DIR_CONNECTABLE_ENTRIES`, authenticated with the per-session `HUB_TOKEN`) accepts connections. Workers cannot connect to `run/admin.sock` or its Windows admin named pipe.
- **Sent-file boundary**: `isShareable` in `src/daemon/sent-files.ts` enforces the same `DataDirReadScope` so a session cannot leak denied `dataDir` files by attaching them as deliverables or inline links.
- **Setup failure logs**: Because `state/logs/setup/worker-<id>.log` sits inside `state/`, the daemon includes the failing setup command and log tail directly in the Worker's opening message when setup fails.

### Memory filenames in startup prompts

New sessions and handovers include a snapshot of relative filenames, even when the resident `MEMORY.md` is empty. The PM listing comes from its own directory. Side chats and role Workers list only their materialized copies. Workers without a role get no listing. This hint grants no access and never writes back into memory. Only explicit `shared:` references in the pinned role text project PM files into a role copy. Removing a reference affects future copies. Expiration filtering changes the displayed text, not that grant.

The listing includes non-text names and skips the root entry file, hidden and secret names, and links. A bounded scan and a separate 1 KiB prompt budget can omit paths. Names are quoted clues for selective reading. Nothing opens a file in response to a keyword. If a name is missing or stale, browse the directory. Directory edits do not restart sessions or send updates, and resumed contexts may retain earlier listings.

Upgrades leave files and resident text intact. No per-file index is required. Keep existing `[index]` conditions, `repo:` references and shared grants where needed. The usual resident update and undo mechanisms cover the entry text only.

### Layer-by-layer read enforcement

1. **Outer OS sandboxes** enforce `DataDirReadScope` across the entire process tree:
   - **macOS (`seatbeltProfile` and `readonlySeatbeltProfile`)**: Denies `file-read*` on `(subpath dataDir)`, permits `file-read-metadata` so tools walking parent directories with `stat` do not fail with `EPERM`, re-allows `readable` subpaths, and restricts `network-outbound` inside `dataDir` to `run/hub.sock`.
   - **Linux (`bwrapArgs` and `readonlyBwrapArgs`)**: Mounts an empty `0700` `--tmpfs` over `<dataDir>`, read-only binds each existing `readable` entry back in, binds `run/hub.sock` (and `writableDirs` for normal Workers), and finishes with `--remount-ro <dataDir>`.
   - **Windows (`fusa-run.exe`)**: Applies inheritable `DENY FusaWorker` read ACEs on `dataDir`, `state\`, `run\`, and `backups\`, explicit `ALLOW FusaWorker` read ACEs on `worktrees\`, `uploads\`, `tools\`, and `run\bin\`, a per-session `ALLOW FusaRead-<sessionId>` read ACE on `state\launch\<sessionId>\`, and `DENY FusaWorker` on the admin named pipe before serving requests.
2. **Expanded deny list (`dataDirDenyList`) for Windows MXC**: MXC `deniedPaths` cannot express allow-inside-deny, so `hub trigger` commands receive an expanded deny list covering every non-allowed top-level entry (`state/` as a whole, except MXC which excludes `state/launch/<sessionId>`) and every non-allowed entry under `run/`, merged with known paths from `src/shared/paths.ts` (`provider-secrets.json`, `feishu-secrets.json`, `backups/`, `pm-home/`, `run/admin.sock`, `hub.sqlite-wal`). If directory enumeration fails for any reason other than `ENOENT` or `ENOTDIR`, launch fails closed instead of starting with a partial list.

## macOS: `sandbox-exec` (`seatbelt`)

Ordinary Workers across all eight vendors and read-only Workers that use Apple’s outer sandbox run inside `/usr/bin/sandbox-exec`. Because macOS forbids nested `sandbox-exec` calls (`sandbox_apply: Operation not permitted`, exit code 71), wrapped processes disable each vendor CLI's built-in sandbox:

| Vendor | Built-in sandbox | How Bellwood disables nesting |
| --- | --- | --- |
| `claude` | `sandbox.enabled` in user or project settings | Passes `sandbox.enabled: false` via `--settings` (`buildSessionSettings`), overriding project and user settings. |
| `codex` | Per-command `sandbox-exec` (`workspace-write` or `read-only`) | Ordinary Workers pass `sandboxPolicy: { type: "externalSandbox" }` on `turn/start`. Read-only Workers omit the outer wrapper and enforce boundaries through Codex's own permission profile. An approved Computer Use Worker omits the wrapper and uses Codex’s `workspaceWrite` policy. |
| `agy` | Terminal sandbox (`--sandbox` or `enableTerminalSandbox: true`) | Passes `--settings {"enableTerminalSandbox":false}` (`AGY_SANDBOX_OFF_ARGS`). |
| `deepseek` (`dsh`) | Local sandbox in built-in presets | Runs under `danger-full-access` inside Bellwood's outer OS sandbox. |
| `pi`, `cursor`, `opencode`, and `kimi` | No nested `sandbox-exec` by default in headless RPC or ACP | Wrapped directly by Bellwood's outer OS sandbox. |

Driver-level approval callbacks (`decideCommandApproval`, `decideFileChangeApproval`, and `commandMayWriteOutsideScope`) remain active as defense in depth.

## Linux: `bubblewrap` (`bwrap`)

Linux enforces the same boundaries with `bubblewrap` (`src/daemon/driver/write-scope.ts`):

- **Normal Workers (`bwrapArgs`)**: Unshares user and PID namespaces (`--unshare-user --disable-userns --unshare-pid --proc /proc`), binds `/` and `--dev-bind /dev /dev`, masks `/run/user/<uid>` with an empty `0700` `--tmpfs` to block host `systemd --user` and D-Bus socket escapes, mounts a `0700` `--tmpfs` over `<dataDir>` with read-only binds for allowed entries, binds `run/hub.sock` and `writableDirs`, and remounts `<dataDir>` read-only. Paths are resolved via `realpath` and bound only when present on disk; files created later under `state/` or `backups/` remain invisible.
- **Availability probe (`probeLinuxBwrap`)**: Probes the real namespace and mount flags (`osSandboxAvailable("linux")`, ~4.6 ms) and caches `true` only. Failed probes are never cached, so running `sudo scripts/linux-sandbox-setup.sh` takes effect on the next Worker launch without restarting the daemon.
- **Read-only Workers**: `claude` (`bubblewrap` + `socat`) and `codex` (`bwrap` + Landlock + seccomp) use their native Linux sandboxes; `agy`, `pi`, `deepseek`, `cursor`, `opencode`, and `kimi` run inside `readonlyBwrapArgs` (`--ro-bind / /`, writable private `tmpDir` and vendor runtime paths, and `--tmpfs` or `--ro-bind /dev/null` only over vendor MCP config paths hidden by `readonlySandbox.hiddenPaths`).
- **`hub trigger` and `scanSecretGlobs`**: Trigger commands also mask secret directories and files. Before launch, `scanSecretGlobs` scans the command's `cwd` asynchronously (skipping `SECRET_SCAN_SKIP_DIRS` and symlinked dirs) under hard bounds of `20,000` directory entries, `3,000 ms` (`SECRET_SCAN_MAX_MS`), and `500` matched secret files; exceeding any cap or hitting a directory read error fails closed (unreadable `EACCES`/`EPERM` dirs are masked as secret dirs).
- **PID namespace process tree and cleanup (`src/daemon/driver/process.ts`)**: `--unshare-pid` (without `--as-pid-1` or `--die-with-parent`) creates a `B -> I -> C` chain (`PGID = B`, where `B` is outer `bwrap`, `I` is namespace PID 1, and `C` is the vendor CLI with `NSpid` ending in `2`). `signalTarget(pid)` walks `/proc` to send `SIGINT` directly to `C`; on exit, `termGroupAfterExit` sends `SIGKILL` to `-child.pid` so the kernel destroys `I`, the PID namespace, and every remaining descendant. Omitting `--die-with-parent` lets in-flight Workers survive daemon reloads while `cleanupStale` recovers them.
- **Ubuntu 24.04+ setup**: Run `sudo scripts/linux-sandbox-setup.sh` once to install `bubblewrap` and `socat` and load `/etc/apparmor.d/bwrap` (`flags=(unconfined)` with `userns`; do not use Ubuntu's `bwrap-userns-restrict`, which blocks `apply-seccomp` in Claude Code's native read-only sandbox).

## Windows: `fusa-win-helper` (`fusa-run.exe`)

Windows enforces Worker isolation without administrator privileges or WSL 2 through `apps/windows/crates/fusa-win-helper` (see [Windows packaging](releasing.md#windows-packaging)):

- **Job Object and restricted token**: Every Worker runs inside a `KILL_ON_JOB_CLOSE` Job Object with `JOB_OBJECT_UILIMIT_HANDLES | UILIMIT_GLOBALATOMS` (not `UILIMIT_DESKTOP`, because vendor CLIs create a private desktop for each shell command) under a full `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE | LUA_TOKEN)` token (never `WRITE_RESTRICTED`, so restricting SIDs participate in both read and write checks).
- **Capability SIDs (`state\win-sandbox-sids.json`)**: Protected by an exclusive cross-process lock file (`state\win-sandbox-sids.lock`), storing the shared `FusaWorker` SID, per-Worker `FusaWorker-<id>` write SIDs, and per-session `FusaRead-<sessionId>` read-only SIDs.
- **Write and read NTFS ACLs**:
  - Each root in `protectedRoots` gets inheritable `DENY FusaWorker` write permissions (write, append, delete, delete-child, `WRITE_DAC`, `WRITE_OWNER`) plus `OWNER RIGHTS (S-1-3-4): READ_CONTROL` so file owners cannot rewrite DACLs via `icacls` or `Set-Acl`.
  - Each Worker worktree directory receives an inheritable `ALLOW FusaWorker-<id>` modify ACE before `git worktree add`, so checked-out files and `node_modules` inherit permissions with zero recursive walk.
  - Before launch, `prepareOsSandboxForLaunch` asynchronously sets `DENY FusaWorker` read on `dataDir`, `state\`, `run\`, and `backups\`, `ALLOW FusaWorker` read on `worktrees\`, `uploads\`, `tools\`, and `run\bin\`, and `ALLOW FusaRead-<sessionId>` read on `state\launch\<sessionId>\`. ACL caches key on directory identity and SID, and re-verify the target directory if it was replaced while an `fusa-run.exe` call was in flight.
  - The admin named pipe applies `acl deny-pipe` (`DENY FusaWorker`) before serving requests; requests arriving before hardening receive HTTP 503, and hardening failure closes the admin pipe rather than serving it unguarded.
- **Read-only Workers**: On Windows 11 24H2+ when MXC probing succeeds, all eight vendors (including `codex` and `claude`) run inside an `@microsoft/mxc-sdk` ProcessContainer. When MXC is unavailable but `fusa-run.exe` is ready, read-only vendor Workers degrade to `fusa_fallback`: `fusa-run.exe --sandbox worker --worker readonly` (a static SID that never receives worktree write ACLs, locking `dataDir/`, `state/`, sibling worktrees, and the Worker's own worktree read-only in the kernel; it still carries the shared `FusaWorker` SID, so the `dataDir` read ACEs keep applying and only its launch directory and memory snapshot are re-opened through `ReadonlyPolicy.workerReadBoundary`) plus a disposable detached git worktree (for Git repos without `--no-worktree`), `READONLY_PRE_PUSH_HOOK`, and vendor tool-layer read-only guards, with honest `Worktree RO` / `Tool-level RO` indicators in the desktop UI. Shell-only surfaces (`hub trigger --on` commands, event checks with `--check` and stdio MCP probing) remain strictly MXC-only and fail closed with exact diagnostics. Missing `fusa-run.exe` still fails closed (`sandbox_unavailable`).

## Internal event checks

Only use commands the project owner trusts with `hub trigger add --name "Check progress" --event report --check "<trusted command>" --stdin`. Supply the reminder text on standard input. The project daemon runs the command on demand in the project's main folder under the read-only trigger sandbox. A missing sandbox blocks execution. Network access and some local sign-ins can still let the command send readable data elsewhere or modify remote resources. Pin the executable version where possible. A project script can change after the rule is saved. Treat reports and script output as untrusted data.

Each check gets a single JSON object on standard input (up to 64 KiB). Version 1 contains `version`, `event` and `history`. The event includes kind, Worker ID, role, status, message and group IDs, PR URL and reported commit where available. History can be null. Otherwise check its `scope`, `throughEventId` and `complete` flag before relying on `items`. Missing fields or incomplete history can prevent a reliable decision.

Exit successfully within the 15-second budget and write one JSON object to standard output (up to 4 KiB). Use `{"result":"match","evidence":"Three reports"}`, `{"result":"no_match"}` or `{"result":"unknown","reason":"Missing records"}`. Only a valid final match requests a separate PM reminder with the saved text. The original message proceeds immediately. A crash can lose an unfinished check. Use a durable workflow for mandatory approvals.

## Worker access to project history

A PM can manually add `--history chat,decisions,handovers,work` to an independent `hub worker start`, choosing only needed categories. Omit the flag to grant nothing. For a blind assessment start a new Worker with `--blind`. Neither option applies to reviews, takeovers, graph steps, automatic wakeups or inputs with attached trigger reminders. Both require a daemon advertising `workerHistory` on version 1 of the work capabilities. Reuse the same request ID and arguments after an uncertain delivery. A replay returns the current policy. A new dispatch is required for more access.

Check `hub status` as the Worker or `hub worker show <id>` as the PM. Use `hub help history` for filters. Keep the same arguments and add `--cursor` until the response omits the cursor, even after an empty page. A large record arrives in consecutive fragments. Concatenate the strings through `last: true` and parse the resulting JSON. Restart the query if the cursor expires. Pages recheck live visibility. A missing record cannot establish that an event never happened. A handover cut is a ledger position and can fall between project messages. Only records with a verifiable project boundary are readable.

Use `hub history work <keywords>` to find a task by title or a report by title or text. If you know only the round, list the reports first and check their content and timestamps. Use the result's `worker` value as W in `hub history work --worker W` to read the original task. To read a particular report, add `--message M` with the same result's `message` value, the original report message ID in the PM conversation. The PM command `hub worker show W --report N` still takes a round number.

`hub worker revoke-history <id>` blocks subsequent reads, including continuation requests. The history policy has at most one row per explicitly marked Worker and follows its deletion. Call audits keep query metadata only. A grant covers prose, including quotations of other material. Text already returned can remain in model conversations, reports and terminal output. Use the existing vendor data policy and check OS access separately before relying on blind assessment.

To suspend grants and reads while retaining revocation, restart with `AGENT_HUB_DISABLE_WORKER_HISTORY=1`. This leaves the upgraded schema and existing policies intact. Revoke any affected grants before re-enabling the feature.

## Read-only Worker isolation

Read-only Workers power independent code reviews (`review: true` Task Graph steps and `hub worker start --review-branch`) and `hub worker start --readonly`. They read everything the Project Manager can read, including Bellwood's data directory (`state/hub.sqlite`, `logs/`, `ui-token`, and other secrets) and home credentials (`~/.ssh`, vendor logins, `.env`, `*.pem`), run shell checks, write only to a private temp directory and minimal vendor runtime state, and can invoke only verified read-only MCP connector tools. Because a read-only Worker can read the UI token and reach the network, the write guard covers the filesystem and vendor tools, not callers who replay that token against the daemon. The Windows `fusa_fallback` restricted token is the exception and still cannot read `dataDir`. For project history use `hub history`. History grants, revocation and blind dispatch have no effect on independent filesystem or credential access.

### Vendor-neutral policy (`src/shared/readonly-policy.ts`)

`buildReadonlyPolicy` builds `ReadonlyPolicy` during launch preparation (`LaunchFiles.readonly`):

- **Home credential paths (`READONLY_SECRET_HOME_PATHS`)**: Write and staging boundaries only (writable caches, staged vendor homes, and session directories never land inside them). Combines OS credential paths from `src/shared/secret-paths.ts` (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.netrc`, `~/.git-credentials`, `~/.npmrc`, `~/.pypirc`, `~/Library/Keychains`, `~/.local/share/keyrings`) with each vendor's `spec.home.readonlySecrets` (including overridden vendor home directories such as `CODEX_HOME` or `KIMI_CODE_HOME`).
- **Secret globs (`READONLY_SECRET_GLOBS`)**: `**/.env`, `**/.env.*`, `**/*.pem`, `**/*.key`, `**/id_rsa*`, and `**/id_ed25519*`; staged vendor homes skip matching files.
- **Protected roots**: `dataDir`, the memory snapshot root, and managed worktree roots stay unwritable.
- **Regular Worker read boundary (`workerReadBoundary`)**: The session's `DataDirReadScope` and memory snapshot grant. The read-only Worker itself ignores it; stdio MCP probes use it to keep a regular Worker's read isolation (together with the credential paths and secret globs), and on Windows `prepareOsSandboxForLaunch` applies it so the `fusa_fallback` token can read its own launch directory and memory snapshot.
- **MCP connector gate (`connectorToolAllowed`)**:
  1. Reject unresolved identities, denied rules, and servers outside the session mount list.
  2. Merge wire and catalog annotations; either source vetoes on `destructiveHint: true` or `readOnlyHint: false`, and a failed probe or missing catalog entry denies the call.
  3. Allow verified read-only tools; an explicit tool rule or a named custom server with a successful catalog lookup may allow a tool with missing annotations.

### Enforcement across vendors

| Vendor | Write guard | Tool and MCP enforcement | OS and filesystem isolation |
| --- | --- | --- | --- |
| `claude` | Native (`macOS`/`Linux`), outer MXC (`Windows`) | `default` mode + `--permission-prompt-tool stdio`; denies `Edit`, `Write`, `NotebookEdit`; lazy `mcp_status` `readOnlyHint` check on first `can_use_tool`. | Built-in sandbox (`denyWrite` over the workspace and protected roots, `allowUnsandboxedCommands: false`, `failIfUnavailable: true`, `enableWeakerNetworkIsolation: true` on macOS); outer MXC on Windows. |
| `codex` | Native (`macOS`/`Linux`), outer MXC or `fusa_fallback` (`Windows`) | Declines file-change approvals (`apply_patch`) and non-read-only `mcpServer/elicitation/request`; configures `approval_mode` / `disabled_tools`. Under `fusa_fallback`, uses `sandbox: "read-only"`, `approvalPolicy: "untrusted"`, and `externalSandbox` while accepting command approvals so `hub` and read-only checks work without a loopback bridge. | Custom `default_permissions` profile on macOS/Linux (omits `sandbox` and `sandboxPolicy`); outer MXC ProcessContainer (loopback `HUB_SOCK` bridge) or `fusa-run.exe --worker readonly` (native named-pipe `HUB_SOCK`) on Windows. |
| `agy` | Outer OS sandbox | ACP permission gate plus file-backed `PreToolUse` hook sharing `connectorToolAllowed`. | Platform outer read-only sandbox (or Windows `fusa_fallback`). |
| `pi` | Outer OS sandbox | Passes `--exclude-tools edit,write --no-mcp`. | Platform outer read-only sandbox (or Windows `fusa_fallback`). |
| `deepseek` (`dsh`) | Outer OS sandbox | Passes an empty MCP server list to ACP; under `fusa_fallback`, drops `approval: "never"` and `permission: "danger-full-access"`, sets `tool-fs: { write: false, edit: false, applyPatch: false }`, disables mutating/subagent plugins (`tool-todo`, `tool-goal`, `tool-working-directory`, `tool-subagent`, `tool-subagent-fork`, `tool-workflow`), and blocks write tools in ACP `decideAcpPermission`. | Platform outer read-only sandbox (or Windows `fusa_fallback`). |
| `cursor` (`cursor-agent`) | Outer OS sandbox | Under Windows `fusa_fallback`, omits `--approve-mcps`; rejects mutating and non-read-only MCP `session/request_permission` calls in ACP (keeping shell tests working). | Platform outer read-only sandbox (or Windows `fusa_fallback`). |
| `opencode` | Outer OS sandbox | Switches to `plan` agent (`mode` config option) and sets `mcp.use` deny + `edit`/`question` deny via `OPENCODE_CONFIG_CONTENT`; remaining MCP calls hit the ACP gate. | Platform outer read-only sandbox (or Windows `fusa_fallback`); `~/.local/share/opencode` and `~/.local/state/opencode` stay writable. |
| `kimi` | Outer OS sandbox | Uses `yolo` mode under full kernel read-only sandboxes (hiding `mcp.json`, `plugins/installed.json`, `credentials/mcp`, and project MCP config via `readonlySandbox.hiddenPaths`); under Windows `fusa_fallback`, stays in `default` mode, blocks write/subagent tool names in ACP, and stages a clean `KIMI_CODE_HOME` without `mcp.json`, `plugins/`, or `credentials/mcp`. | Platform outer read-only sandbox (or Windows `fusa_fallback`); only `sessions/`, `logs/`, `locks/`, `credentials/`, and `session_index.jsonl` under `KIMI_CODE_HOME` stay writable. |

### Outer read-only OS sandboxes

- **macOS (`readonlySeatbeltProfile`)**: Starts from `(allow default)` and `(deny file-write*)`, permitting writes only to the private `TMPDIR`, shared caches (`~/.cache`, `~/Library/Caches`), and vendor non-config runtime state. Allows `pseudo-tty` allocation and `file-write-data` on `/dev/ptmx`, `/dev/tty`, `/dev/null`, `/dev/zero`, `/dev/dtracehelper`, and `/dev/fd/*`; numbered `/dev/ttys` slaves require the `com.apple.sandbox.pty` extension. Denies reads only on vendor-hidden MCP config paths (`hub trigger` also denies credentials, `secretGlobs`, and the data directory).
- **Linux (`readonlyBwrapArgs`)**: Uses `--ro-bind / /`, namespace and `/run/user/<uid>` isolation, writable `tmpDir`/caches/vendor runtime paths, and masks only vendor-hidden MCP config paths (`hub trigger` also masks credentials and files from `scanSecretGlobs`).
- **Windows (`@microsoft/mxc-sdk` and `fusa_fallback`)**: On Windows 11 24H2+, runs inside an MXC ProcessContainer (`base-container` or `appcontainer-bfs`, `filesystemDeniedPaths` limited to vendor-hidden MCP config, loopback `HUB_SOCK` bridge). When MXC is unavailable (cached briefly for `WIN_MXC_NEGATIVE_CACHE_TTL_MS`), `hub trigger` commands and stdio MCP probing fail closed with a structured Chinese diagnostic reason; vendor read-only Workers degrade to `fusa-run.exe --worker readonly` plus disposable detached git worktree (for Git repos) and tool-level read-only guards, with honest `Worktree RO` / `Tool-level RO` status in the desktop UI.

## Fail-closed startup and known boundaries

- **Fail closed when the sandbox is unavailable**: Whenever `!osSandboxAvailable()` (for example missing `bwrap` or AppArmor profile on Linux, or missing `fusa-win-helper` or non-ACL FAT/exFAT storage on Windows), both task dispatch and process spawn fail immediately with platform remediation instructions. On macOS, a Worker can request `--no-outer-sandbox` only with an explicitly mounted Computer Use capability. It remains paused until the user approves in the Web workbench. The vendor sandbox still applies, and it can read files across the disk, including Bellwood’s data directory and credentials. The approval expires when that Worker ends.
- **Known OS boundaries**: Normal Workers retain network access and run under the current OS user outside `protectedRoots`. Same-user IPC services reachable outside masked paths, such as `launchctl` on macOS, an unguarded `tmux` socket in `/tmp` on Unix, or out-of-process COM, Task Scheduler, or WMI on Windows, remain outside the threat model, which targets accidental cross-branch writes, credential reads, and privilege drift rather than hostile kernel escapes.
