# Reliable npx MCP startup and execution inside Worker outer OS sandboxes

> Snapshot: 2026-12-01 (commit `76da5518`)

## Plan review and decisions

### Files to review

- [docs/npx-mcp-sandbox-startup-design.md](npx-mcp-sandbox-startup-design.md): Empirical root-cause diagnosis across macOS `sandbox-exec`, Linux `bubblewrap` (`bwrap`), Windows sandboxes, and all eight vendor MCP launch paths, candidate comparison, security invariants, and acceptance verification plan.
- [docs/README.md](README.md): Documentation index entry under Architecture and security.
- [src/shared/limits.ts](../src/shared/limits.ts): Upper bounds for cached `npx` directory lookup (`NPX_CACHE_SCAN_MAX_ENTRIES`), Chrome DevTools MCP config merging (`CD4A_CONFIG_MAX_BYTES`), and read-only package-runner probe timeout (`READONLY_MCP_PROBE_NPX_TIMEOUT_MS`).
- [src/daemon/driver/sandbox-runtime.ts](../src/daemon/driver/sandbox-runtime.ts): Compiling TypeScript skeleton with discriminated runtime modes and public contracts for platform-native read-only cache resolution, O(1) verified `_npx` binary resolution, session-scoped sandbox runtime environment preparation, read-only MCP probe environment building, and read-only launch-directory `npx` fast-cache shims.
- [src/daemon/driver/npx-mcp-sandbox.acceptance.test.ts](../src/daemon/driver/npx-mcp-sandbox.acceptance.test.ts): Runnable pre-implementation acceptance and unchanged-rule regression tests covering `S1` through `S10`, including real OS sandbox tests (`sandbox-exec` on macOS, `bwrap` on Linux) and read-only filesystem negative controls.

### Project Manager plan review

Before implementation starts, verify these three criteria:

1. The diagnosis distinguishes all four measured root causes from first principles instead of assuming a single `seatbeltProfile` denial: read-only sandbox and `mcp-probe.ts` `EACCES`/`EROFS` failures (`RC1`), nested Chromium sandbox crashes inside `sandbox-exec` and `bwrap --disable-userns` (`RC2`), the `20s` to `24s` `npx` worktree startup latency causing `agy` Turn 1 `<mcp_servers>` to omit `npx` servers (`RC3`), and missing session-scoped runtime hygiene in `launch.ts` (`RC4`).
2. Every security non-goal holds unconditionally: no widening of `dataDir`, protected roots, arbitrary home paths, or secret read boundaries; no outer-sandbox bypass switch; and no mid-session mutation of system prompts, tools, or MCP lists.
3. Every quoted sentence in Section 1 and every applicable category in Section 8 (including every matching `REVIEW.md` rule from `origin/main`) maps to a runnable acceptance test with real fixtures and zero `it.todo` placeholders or empty casts.

### Decisions needed

None. This change is purely internal to Worker sandbox runtime preparation, read-only cache resolution, and MCP probing, with no new UI surfaces, no security-boundary relaxation, and no irreversible external operations. Two routine engineering choices are recorded below for Project Manager confirmation during plan review:

1. **Session-scoped read-only `npx` fast-cache wrapper in `state/launch/<sessionId>/bin/`.** Place a minimal read-only `npx` fast-cache wrapper inside each Worker's own `launchDir/bin` (immutable to the Worker because `state/launch/<id>` is read-only under every OS sandbox, and scoped only to OS-sandboxed Workers rather than PM sessions). When invoked as `npx -y <pkg@version> [args...]` with no matching local `node_modules/.bin` and a verified cached entry under `<npmCache>/_npx/<sha512-16>/`, it `exec`s the cached binary directly in under `50 ms` instead of spending `20 s` to `24 s` running `npm exec` arborist scans; otherwise it transparently `exec`s the host `npx` binary.
2. **Session-scoped `cd4a.config.json` via `PLUGIN_DATA` inside `tmpDir` on macOS and Linux.** When launching an OS-sandboxed Worker on `darwin` or `linux` and `PLUGIN_DATA` is unset in the host environment, write `<tmpDir>/cd4a/cd4a.config.json` merging any existing user global `cd4a/config.json` with `chromeArg: ["--no-sandbox", "--disable-setuid-sandbox"]`. Do not inject `isolated: true` unconditionally because `chrome-devtools-mcp` marks `isolated` mutually exclusive with explicit `--userDataDir` and `--autoConnect` CLI arguments.

## 1. User goal

Original incident facts, non-goals, and completion criteria (verbatim):

> 现场事实：
> 1. 在任务图 #242 的真实环境审查 Worker #2093（review-real，厂商 agy，显式配置 caps: custom, allow: ["mcp:chrome-devtools"]，运行于 Bellwood macOS 外层 OS 沙箱内）中，完整报告（/tmp/unified-files-review-2093/review-report.md）记录本次会话环境实际缺失 chrome-devtools、shadcn、rea，仅连上 codegraph、jenkins、peekaboo。
> 2. 核对 ~/.gemini/config/mcp_config.json 与本机 PM 会话对比：
>    - 在 #2093 中正常连上的 3 个 MCP 服务全部使用直接可执行文件路径（codegraph、uvx、peekaboo）；
>    - 在 #2093 中全部缺失的 3 个 MCP 服务（chrome-devtools、shadcn、rea）全部通过 npx -y 启动，而在未套 Worker 写范围沙箱的 PM 会话中全部 6 个 MCP 服务均可正常挂载使用。
> 3. 核对 src/daemon/launch.ts:313-321 与 src/vendors/agy/capabilities.ts：agy 无会话级 MCP 启动开关，启动时拉起配置的全部 MCP 服务再靠 .agents/hooks.json 拦截禁用项；launch.ts 将 TMPDIR/TEMP/TMP 指向会话 tmpDir，但未查明 npx 启动 MCP 进程与 chrome-devtools-mcp 自身缓存或运行时目录在 macOS/Linux/Windows 外层 OS 沙箱内被拦截的具体系统调用与路径。
>
> 不做什么：
> - 绝不放宽或削弱 Bellwood 外层 OS 沙箱对 dataDir、用户主目录任意路径或项目工作目录之外文件的写保护与密钥防读边界；
> - 不新增绕过外层沙箱的特权开关；
> - 不破坏提示词缓存（会话中途不改系统提示词、工具或 MCP 列表）。
>
> 怎么算做完：
> 1. 实测精确定位 npx 启动 MCP 服务（特别是 chrome-devtools-mcp）在 Bellwood 外层 OS 沙箱内启动失败的全部系统调用、环境变量与目录边界，覆盖 macOS sandbox-exec、Linux bwrap 与 Windows 沙箱及全厂商启动路径。
> 2. 在严守既有写范围与密钥防读安全不变量的前提下，从根因修复沙箱环境下 npx 类 MCP 服务的启动与运行（同时核实 src/shared/write-scope.test.ts 边界）。
> 3. 补齐真沙箱可执行验收测试（涵盖修前复现失败、修后通过，以及安全边界负向测试验证仍不可写入 dataDir 与工作区外路径），并在真实隔离 agy Worker 沙箱会话中实测确认 chrome-devtools MCP 可成功连接并执行浏览器检查操作。
> 4. 通过本地四步快门禁、write-scope.test.ts 与全平台云端 CI。

Intended outcome: every Worker running inside Bellwood's macOS, Linux, or Windows outer OS sandbox (both normal and read-only, across all eight vendors) starts `npx`-launched MCP servers reliably before Turn 1 and executes `chrome-devtools-mcp` browser checks without hitting nested-sandbox crashes or read-only cache permission errors, while keeping every write-scope, `dataDir`, secret-read, and prompt-cache invariant intact.

### User stories

None. This work changes only internal daemon sandbox preparation, MCP probing, and session runtime environment setup with no user-visible UI surface, dialog, or workflow change.

## 2. Current state and history

### Overview

Bellwood isolates every Worker inside an OS-enforced outer sandbox (`sandbox-exec` on macOS, `bubblewrap` on Linux, `fusa-run.exe` restricted-token ACLs or Win11 24H2+ MXC `ProcessContainer` on Windows) built from `WriteScope` (`src/shared/write-scope.ts`) and `ReadonlyPolicy` (`src/shared/readonly-policy.ts`). Because an inner OS sandbox cannot nest inside an outer macOS Seatbelt profile or a Linux `bwrap --disable-userns` namespace, Bellwood disables each vendor CLI's own sandbox (`ownSandboxOffArgs`) while keeping Bellwood's outer OS sandbox active (`src/daemon/driver/write-scope.ts:1`).

When a Worker or a read-only MCP annotation probe launches an `npx`-based MCP server such as `chrome-devtools-mcp`, four independent layers interact: `src/daemon/launch.ts` builds the session `env`, `tmpDir`, and `ReadonlyPolicy`; `src/daemon/driver/mcp-probe.ts` pre-probes stdio MCP servers inside `wrapInReadonlyOsSandbox`; each vendor driver wraps the CLI process via `spawnInWriteScope` or `wrapInReadonlyOsSandbox`; and the MCP child process itself starts `npx`, resolves its package cache, and (for `chrome-devtools-mcp`) spawns Google Chrome.

### Original structure and history

1. **Initial outer OS sandbox (`src/daemon/driver/write-scope.ts`, `src/shared/write-scope.ts`).** Normal Workers used `(allow default)` plus deny-write on `protectedRoots` and allow-write on the Worker's own worktree (`seatbeltProfile`), mirrored on Linux (`bwrapArgs`) and Windows (`win32WorkerSandboxArgs`). The original premise was that only the vendor CLI itself uses a nested sandbox, so stripping `ownSandboxOffArgs` on the CLI was enough. That premise breaks when an MCP child process launches a Chromium browser whose own renderer and GPU processes call `sandbox_init` (macOS) or `unshare(CLONE_NEWUSER)` (Linux).
2. **Read-only Workers and duplicated cache lists (`bb1b0368`, `f1c195a0`, `df27921a`, `4a3fdac6`).** When outer read-only sandboxes (`(deny file-write*)` on macOS, `--ro-bind / /` on Linux, `readonlyPaths: ["C:\\"]` on Windows MXC) were added for `agy` and `pi`, each vendor hardcoded `[".cache", "Library/Caches", ".npm"]` (`src/vendors/agy/readonly.ts:32`, `src/vendors/pi/readonly.ts:15`). When `agy` migrated to ACP (`4a3fdac6`, PR #501), `src/vendors/_common/acp/transport.ts:30-34` added a third copy filtered by `existsSync(d)`, and `src/vendors/claude/driver.ts:374` added a fourth copy for Windows MXC. None of these lists accounted for Windows `%LOCALAPPDATA%\npm-cache`, non-existent cache directories on clean homes, or user `npm_config_cache` and `XDG_CACHE_HOME` overrides.
3. **Read-only MCP annotation probe (`687149cd`, PR #539, [Unified read-only MCP gating across vendors](readonly-mcp-gating-design.md)).** Added `src/daemon/driver/mcp-probe.ts` to probe `tools/list` inside `wrapInReadonlyOsSandbox` before launching a read-only Worker. To stay conservative, `mcp-probe.ts:112-121` passed `writableDirs: []`, stripped almost all host environment variables (including `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `LOCALAPPDATA`, `APPDATA`, `npm_config_cache`, and `XDG_CACHE_HOME`), and enforced `READONLY_MCP_PROBE_TIMEOUT_MS = 5_000`. That choice made every `npx`-based stdio MCP server fail `probeMcpServer`, causing `compileReadonlyMcpHookPlan` (`src/shared/readonly-policy.ts:218`) to deny `<server>/*`.
4. **Antigravity ACP startup and `mcp/` cache writes (`4a3fdac6`, PR #501).** `agy acp` spawns every server in `~/.gemini/config/mcp_config.json` asynchronously during `session/new` and builds its Turn 1 `<mcp_servers>` prompt block as soon as `session/prompt` arrives. Bellwood sends `session/prompt` right after `session/new` returns (`src/vendors/_common/acp/handshake.ts:112` and `src/vendors/_common/acp/driver.ts:400`). Meanwhile, `src/vendors/agy/readonly.ts:25-26` kept `mcp/*` and `mcp/*/*` as `writableFileGlobs` instead of a writable directory, which blocks new `.json.tmp` renames on Linux `bwrap` and Windows MXC because `expandWritableFileGlobs` (`src/daemon/driver/write-scope.ts:308-366`) matches only pre-existing files.

### Core concepts

Existing concepts and containers sharing the Worker launch lifecycle:

- **Launch preparation (`createLaunchPreparer` in `src/daemon/launch.ts:183-350` and `prepareRouterSandboxLaunch` in `src/daemon/router/sandbox.ts:82-179`).** Sole owner of `LaunchFiles` (`env`, `tmpDir`, `writeScope`, `readonly`, `promptFile`, `settingsFile`) for every Worker and Router session. Every file in `sessionLaunchDir(launchDir, session.id)` is read-only to the Worker (for example `REVIEW_HOOKS_DIR` at `src/daemon/launch.ts:288-296`) and cleaned up by `removeSessionLaunchDir`.
- **Session temp store (`SessionTmpStore` in `src/daemon/session-tmp.ts`).** Sole owner of per-session private `0700` `tmpDir` allocation and orphan reaping (`TMPDIR`, `TEMP`, `TMP`), persisted in `state/session-tmp.json`.
- **OS sandbox wrapper (`src/daemon/driver/write-scope.ts`).** Maps `WriteScope` and `ReadonlySandboxInput` to macOS `sandbox-exec`, Linux `bwrap`, and Windows `fusa-run.exe` or MXC `ProcessContainer`.
- **Read-only MCP probe (`src/daemon/driver/mcp-probe.ts` and `src/daemon/driver/mcp-annotations.ts`).** Probes stdio and HTTP MCP servers inside `wrapInReadonlyOsSandbox` and caches `tools/list` annotations by config file `stat` identity.

Duplicated facts found in the codebase:

1. Read-only cache directories `[".cache", "Library/Caches", ".npm"]` are hand-synced in four separate files: `src/vendors/_common/acp/transport.ts:30-34`, `src/vendors/claude/driver.ts:374`, `src/vendors/pi/readonly.ts:15`, and `src/vendors/agy/readonly.ts:32`.
2. `TMPDIR`/`TEMP`/`TMP` assignment is repeated across `src/daemon/launch.ts:318`, `src/daemon/router/sandbox.ts:163-165`, `src/daemon/driver/mcp-probe.ts:121`, `src/vendors/_common/acp/driver.ts:531-535`, `src/vendors/claude/driver.ts:397`, and `src/vendors/pi/launch.ts:112-113`, while npm, XDG, and Chrome DevTools MCP runtime variables live nowhere.

Missing concepts:

1. **One vendor-neutral sandbox runtime layer (`src/daemon/driver/sandbox-runtime.ts`)** that owns platform-native read-only cache paths, bounded O(1) verified `_npx` binary resolution, session-scoped runtime environment hygiene (`npm_config_logs_dir`, `npm_config_update_notifier`, `npm_config_prefer_offline`, and `PLUGIN_DATA` pointing to `<tmpDir>/cd4a/cd4a.config.json`), and the read-only launch-dir `npx` fast-cache wrapper.

### Verified evidence

All findings below were measured directly on this macOS host (`Darwin 25.6.0`, `Node v24.21.0`, `npm 11.19.0`, `agy 1.5.20`, `chrome-devtools-mcp 1.14.0`) against commit `87087eae` and local session logs.

1. **`[Measured]` Normal Worker `seatbeltProfile` does NOT reject `npx` with `EPERM`; Worker #2093 and Worker #2106 missed `npx` MCPs at Turn 1 because `npx` took `4.1 s` to `24.0 s` while `agy` froze `<mcp_servers>` after `3.5 s` to `5.4 s`.**
   - In Worker #2093 (`~/.gemini/antigravity-cli/log/acp-server-20261130_172751-68443.log`), `session/new` arrived at `17:27:51.726`, the conversation was created at `17:27:57.390`, and Turn 1 `SEND_USER_CASCADE_MESSAGE` fired at `17:27:57.517`. At exit (`17:55:58`), `mcp_manager.go:1735` logged live shutdown of `chrome-devtools`, `shadcn`, and `rea` (`Failed to close MCP instance "chrome-devtools"/"shadcn"/"rea": signal: killed`), proving all three eventually connected inside `seatbeltProfile` after Turn 1 had already rendered `<mcp_servers>`.
   - Reproduced directly in this Worker #2106 session (`~/.gemini/antigravity-cli/log/acp-server-20261130_175808-27854.log`, normal macOS `seatbeltProfile` Worker): `session/new` arrived at `17:58:08.987`, `agy` spawned `npx -y chrome-devtools-mcp@latest`, `npx -y shadcn@latest mcp`, and `npx -y rea-agents@6.7.0 mcp` at `17:58:11.216` through `17:58:11.623` (verified in `~/.npm/_logs/2026-11-30T09_58_11_*.log`, each spending `1,227 ms` to `1,404 ms` on live `GET https://registry.npmjs.org/<pkg>`), `session/prompt` arrived at `17:58:14.981`, and Turn 1 `<mcp_servers>` listed only `codegraph` and `peekaboo`. Calling `list_resources` on `chrome-devtools`, `shadcn`, and `rea` later in the same session succeeded (`MCP server <name> does not have any resources`).
   - Direct timing measurements inside this worktree (`task-158.log` and `task-183.log`):
     - `npx -y chrome-devtools-mcp@latest --version` in worktree (`cwd = ~/.agent-hub/worktrees/7/2106`): `20,070 ms` to `24,076 ms` (default), `21,990 ms` (`npm_config_prefer_offline=true`).
     - Same command in PM main folder (`cwd = ~/agent-hub`): `22,080 ms`.
     - Same command in `/tmp` (no `node_modules` for arborist to walk): `8,999 ms` to `13,726 ms` (default), `8,672 ms` (`prefer-offline`).
     - Direct cached binary `~/.npm/_npx/15c61037b1978c83/node_modules/.bin/chrome-devtools-mcp` MCP `initialize` handshake: `539 ms` to `1,158 ms`.
   - Under concurrent `agy` launches, `acp-server-20261130_174614-2239.log`, `174606-1934.log`, and `174556-1592.log` all logged `mcp_manager.go:1014] MCP: 4 server(s) still connecting after 30s: aws-mcp, chrome-devtools, rea, shadcn`, and `174606-1934.log` logged `rename ~/.gemini/antigravity-cli/mcp/rea/record_unknown.json.tmp ... no such file or directory`.
2. **`[Measured]` `chrome-devtools-mcp` crashes when launching Chrome inside Bellwood's macOS `sandbox-exec` (`seatbeltProfile`) because Chromium's inner Seatbelt sandbox cannot nest.**
   - Running `~/.npm/_npx/15c61037b1978c83/node_modules/.bin/chrome-devtools-mcp --headless` inside this Worker's macOS `seatbeltProfile` and calling `tools/call list_pages` (`task-136.log:41-43`) timed out after Chromium's GPU process crashed with:
     ```text
     ERROR:content/browser/gpu/gpu_process_host.cc:1042] GPU process exited unexpectedly: exit_code=6
     sandbox initialization failed: Operation not permitted
     aperitif: Failed to initialize sandbox
     ```
   - On Linux, `bwrapArgs` (`src/daemon/driver/write-scope.ts:500`) and `readonlyBwrapArgs` (`src/daemon/driver/write-scope.ts:558`) pass `--disable-userns`, which blocks Chromium's Linux user-namespace sandbox (`unshare(CLONE_NEWUSER)` -> `EPERM`) unless `--no-sandbox` is passed.
   - Passing `PLUGIN_DATA=<tmpDir>/cd4a` with `cd4a.config.json` containing `{"chromeArg":["--no-sandbox","--disable-setuid-sandbox"]}` (verified in `chrome-devtools-mcp/out/Default/gen/src/config/ConfigLocator.js:38-45` and `ServerConfig.js:80-89`) allowed the unmodified `chrome-devtools-mcp` binary (zero CLI flags) to launch real Chrome and return `## Pages\n1: about:blank [selected]` in `2,192 ms` inside this Worker's macOS `seatbeltProfile`.
3. **`[Measured]` Read-only OS sandboxes and `mcp-probe.ts` fail `npx` with `EACCES: mkdir <HOME>/.npm` and strip proxy and Windows environment variables.**
   - `src/daemon/driver/mcp-probe.ts:112-122` wraps stdio MCP probes with `writableDirs: []`, filters inherited env to `/^(PATH|HOME|USERPROFILE|SystemRoot|PATHEXT|COMSPEC|LANG)$/i` (dropping `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `LOCALAPPDATA`, `APPDATA`, `npm_config_cache`, `XDG_CACHE_HOME`, and `UV_CACHE_DIR`), and enforces `READONLY_MCP_PROBE_TIMEOUT_MS = 5_000` (`src/shared/limits.ts:826`).
   - Running `npx -y chrome-devtools-mcp@latest --version` with a read-only `HOME` (`chmod 555`, `task-101.log:44-60`) exited 1 immediately with:
     ```text
     npm error code EACCES
     npm error syscall mkdir
     npm error path <HOME>/.npm
     npm error Log files were not written due to an error writing to the directory: <HOME>/.npm/_logs
     ```
   - Setting `npm_config_logs_dir=<tmpDir>/logs` and `npm_config_update_notifier=false` moved npm log writes cleanly into `tmpDir` (`task-183.log:1-6`).
   - Verified across all cached entries (`chrome-devtools-mcp@latest`, `shadcn@latest`, `rea-agents@6.7.0`, `rea-agents`): npm computes the `_npx` cache folder deterministically as `sha512(packages.join("\n")).slice(0, 16)` (`hashMatches: true` for 4 of 4 entries).
4. **`[Measured]` `src/vendors/_common/acp/transport.ts:30-42`, `src/vendors/claude/driver.ts:374`, `src/vendors/pi/readonly.ts:15`, and `src/vendors/agy/readonly.ts:19-32` have cross-platform and clean-home gaps.**
   - `transport.ts:39` and `claude/driver.ts:374` drop any cache directory that does not yet exist via `.filter((d) => existsSync(d))`.
   - On Windows, `npm` defaults its cache to `%LOCALAPPDATA%\npm-cache`, not `%USERPROFILE%\.npm`, so `buildWin32MxcFilesystemPolicy` (`src/daemon/platform/win32/mxc-readonly.ts:418-434`) never makes `%LOCALAPPDATA%\npm-cache` writable in read-only Workers.
   - `agy/readonly.ts:25-26` lists `mcp/*` and `mcp/*/*` under `writableFileGlobs`, which `expandWritableFileGlobs` (`src/daemon/driver/write-scope.ts:308-366`) expands only to already-existing files on Linux `bwrap` and Windows MXC, preventing `agy` from writing new `.json.tmp` tool cache files.

#### Audit of all eight registered vendors (`src/shared/vendors.ts`)

| Vendor | Normal Worker sandbox | Read-only Worker sandbox | MCP config and launch path (`[Measured]`) | Impact of `RC1` through `RC4` |
| --- | --- | --- | --- | --- |
| `agy` | `spawnInWriteScope` (`_common/acp/driver.ts:513`) | `wrapInReadonlyOsSandbox` (`_common/acp/driver.ts:524`) + `probeReadonlyMcp: true` (`agy/daemon.ts:20`) | Global `~/.gemini/config/mcp_config.json`; spawns all MCPs asynchronously at `session/new` | Hit by all four: `RC1` (`mcp-probe.ts` fails `npx` -> `chrome-devtools/*` denied; `mcp/*` globs on Linux/Win), `RC2` (Chrome nested sandbox crash), `RC3` (Turn 1 `<mcp_servers>` misses `npx` servers), `RC4` |
| `claude` | `spawnInWriteScope` (`claude/driver.ts:400`) | Native `settings.json` sandbox on macOS/Linux; MXC `wrapInReadonlyOsSandbox` on Windows (`claude/driver.ts:364-397`) | User/project `.mcp.json` with `deniedMcpServers` | Hit by `RC1` (Win32 MXC misses `%LOCALAPPDATA%\npm-cache` and drops missing dirs), `RC2` (Chrome nested sandbox crash in outer sandbox), `RC3` (slow `npx` MCP init), `RC4` |
| `codex` | `spawnInWriteScope` (`codex/driver.ts:398`) | Native Codex `readOnly` sandbox (`codex/driver.ts:392`) | `~/.codex/config.toml` `-c mcp_servers=...` | Hit by `RC2` (Chrome nested sandbox crash inside normal Worker outer sandbox), `RC3` (slow `npx` startup against Codex MCP startup timeout), `RC4` |
| `cursor` | `spawnInWriteScope` (`_common/acp/driver.ts:513`) | `wrapInReadonlyOsSandbox` (`_common/acp/driver.ts:524`) | Shared Cursor MCP config | Hit by `RC1` (clean-home and Windows cache dirs via `transport.ts`), `RC2`, `RC3`, `RC4` |
| `opencode` | `spawnInWriteScope` (`_common/acp/driver.ts:513`) | `wrapInReadonlyOsSandbox` (`_common/acp/driver.ts:524`) | OpenCode config + `OPENCODE_CONFIG_CONTENT` | Hit by `RC1` (via `transport.ts`), `RC2`, `RC3`, `RC4` |
| `deepseek` | `spawnInWriteScope` (`_common/acp/driver.ts:513`) | `wrapInReadonlyOsSandbox` (`_common/acp/driver.ts:524`); returns `mcpServers: []` in read-only (`deepseek/driver.ts:371`) | `loadDeepSeekAcpMcpServers` in normal mode | Hit by `RC2`, `RC3`, `RC4` in normal Workers; read-only MCP intentionally disabled |
| `kimi` | `spawnInWriteScope` (`_common/acp/driver.ts:513`) | `wrapInReadonlyOsSandbox` (`_common/acp/driver.ts:524`); hides MCP config files (`kimi/driver.ts:196`) | Kimi MCP config in normal mode | Hit by `RC2`, `RC3`, `RC4` in normal Workers; read-only MCP intentionally disabled |
| `pi` | `spawnInWriteScope` (`pi/launch.ts:85`) | `wrapInReadonlyOsSandbox` (`pi/launch.ts:91`); passes `--no-mcp` (`pi/readonly.ts:11`) | Extensions/tools in normal mode; `--no-mcp` in read-only | Hit by `RC1` (duplicated `PI_READONLY_CACHE_DIRS` misses Windows cache), `RC2`/`RC3`/`RC4` if user invokes `npx` or Chrome tools in normal Workers |

## 3. Reference designs and approach comparison

### Reference designs

1. **npm `libnpmexec` (`https://github.com/npm/cli/tree/latest/workspaces/libnpmexec`).** Computes each `_npx` install directory deterministically as `sha512(packages.join("\n")).slice(0, 16)` under `<npm_config_cache>/_npx/`, writes `_npx.packages` into that directory's `package.json`, and honors `npm_config_cache`, `npm_config_logs_dir`, `npm_config_prefer_offline`, and `npm_config_update_notifier` environment variables.
2. **Chrome DevTools MCP (`https://github.com/ChromeDevTools/chrome-devtools-mcp`, `ConfigLocator` and `BrowserManager`).** Reads `PLUGIN_DATA/cd4a.config.json` before the global `$XDG_CONFIG_HOME/cd4a/config.json` (or `%LOCALAPPDATA%/Google/cd4a/config.json`), supports `chromeArg` (including `--no-sandbox` and `--disable-setuid-sandbox` for sandboxed containers), and isolates conflict checks to mutually exclusive pairs (`userDataDir` vs `isolated`, `autoConnect` vs `isolated`), never conflicting with `chromeArg`.
3. **Bubblewrap and Chromium container sandboxing (`https://github.com/containers/bubblewrap` and `https://pptr.dev/troubleshooting#setting-up-chrome-linux-sandbox`).** Documents that nested macOS Seatbelt profiles (`sandbox_init` inside `sandbox-exec`) and nested Linux user namespaces (`unshare(CLONE_NEWUSER)` inside `bwrap --disable-userns`) fail with `EPERM`, so inner Chromium processes must run with `--no-sandbox` while the outer container enforces filesystem and IPC boundaries.

### Candidate comparison

| Dimension | Candidate A (Recommended, day-one design): Shared `sandbox-runtime.ts` (platform cache policy + session runtime env + `PLUGIN_DATA/cd4a.config.json` + O(1) verified `_npx` fast-cache resolution and read-only launch-dir shim) | Candidate B: Expand read-only cache allowlists + add a post-`session/new` sleep or mtime polling barrier in `agy` | Candidate C: Clone and rewrite every vendor's MCP config file per session with resolved binary paths and `--chrome-arg` flags |
| --- | --- | --- | --- |
| Fixes `RC1` (read-only sandbox and `mcp-probe.ts`) | Yes. Single `resolveReadonlyCacheDirs` covers macOS, Linux, and Windows; `mcp-probe.ts` uses zero-host-write `buildMcpProbeEnv` + O(1) cached `_npx` resolution + `READONLY_MCP_PROBE_NPX_TIMEOUT_MS`. | Partially. Fixes cache dir write failures, but `mcp-probe.ts` still hits `5 s` timeouts on `20 s` `npx` cold checks and leaks host writes if `~/.npm` is mounted writable into probes. | Partially. Still fails when a user adds an uncached `npx` server or runs `npx` from a tool call inside a read-only sandbox. |
| Fixes `RC2` (`chrome-devtools-mcp` Chrome crash in outer sandbox) | Yes, across all eight vendors on macOS and Linux via `<tmpDir>/cd4a/cd4a.config.json` (`PLUGIN_DATA`), without editing user config files. | No, unless paired with `PLUGIN_DATA` or user config edits. | Only for vendors whose MCP config format Bellwood rewrites. |
| Fixes `RC3` (`agy` Turn 1 missing `npx` MCPs) | Yes. Cached `npx -y <pkg@ver>` MCPs launch in `<50 ms` instead of `20 s` to `24 s`, connecting well before `agy` returns `session/new` (`3.5 s` to `5.4 s`). | Fragile and slow. Adds `15 s` to `30 s` startup delay to every `agy` Worker, relies on shared `~/.gemini/antigravity-cli/mcp/` mtimes, and violates event-driven design. | Works only for vendors with a clean per-session MCP config override flag. |
| Security boundary (`dataDir`, `protectedRoots`, secrets) | Strictly preserved. Launch shim lives in read-only `state/launch/<id>/bin`, rejects targets outside `_npx/<hash>/node_modules/`, and `resolveReadonlyCacheDirs` rejects any path overlapping `dataDir`, `protectedRoots`, or `secretPaths`. | Preserved if cache dirs are bounded, but opening host `~/.npm` to `mcp-probe.ts` widens probe write scope unnecessarily. | High risk: overriding `--gemini-dir` breaks `agy` auth and rules; duplicating vendor config dirs risks leaking credentials or diverging from user settings. |
| Prompt Cache (`TokenUsage.cacheRead`) | Unchanged. System prompt, rules, and MCP lists stay fixed for the entire session, and `agy` Turn 1 now sees the full stable MCP list from the start. | Unchanged, except timeout misses still cause inconsistent Turn 1 MCP lists. | High risk: rewritten server lists or failed overrides change tool schemas across sessions. |
| Cross-vendor and cross-platform reuse | One module (`src/daemon/driver/sandbox-runtime.ts`) serves all eight vendors and all three OSes automatically via `launch.ts`, `mcp-probe.ts`, and `acp/transport.ts`. | Adds `agy`-specific timing hacks that do not help `claude`, `codex`, `cursor`, `opencode`, or `deepseek`. | Requires a separate config serializer and CLI override flag per vendor (impossible for `cursor` and `agy` without moving their whole home directory). |

**Recommendation.** Adopt Candidate A. It fixes all four measured root causes behind one vendor-neutral, cross-platform module, keeps `mcp-probe.ts` strictly zero-write against host home directories, eliminates four duplicated cache lists, preserves every existing sandbox invariant, and cuts cached `npx` MCP startup from `20 s`–`24 s` to under `50 ms`.

### Extend existing concepts

Candidate A extends Bellwood's existing launch and sandbox containers rather than creating parallel lifecycles:

- **`SessionTmpStore` (`src/daemon/session-tmp.ts`).** Every writable runtime subdirectory (`npm-logs`, `npm-cache`, `xdg-cache`, `cd4a`) lives inside the existing session `tmpDir`, inheriting `0700` permissions, crash-safe ledger tracking, and automatic orphan reaping.
- **`sessionLaunchDir` (`src/shared/paths.ts:472`) and `LaunchPreparer` (`src/daemon/launch.ts:288-296`).** The read-only `npx` fast-cache shim lives in `sessionLaunchDir(launchDir, session.id)/bin`, reusing the exact read-only-to-Worker, automatically-cleaned-up lifecycle already established by `REVIEW_HOOKS_DIR`.
- **`ReadonlySandboxInput` (`src/daemon/driver/write-scope.ts:262`) and `mcp-probe.ts`.** Keeps the existing `wrapInOsSandbox` and `wrapInReadonlyOsSandbox` contracts untouched; callers only supply unified cache directories and runtime environment variables computed by `sandbox-runtime.ts`.

No parallel table, role, state machine, or cleanup daemon is introduced.

### Model boundaries

`src/daemon/driver/sandbox-runtime.ts` names the three runtime security profiles explicitly in a discriminated union:

- `SandboxRuntimeMode = "worker_normal" | "worker_readonly" | "mcp_probe"`:
  - `"worker_normal"`: writes `<tmpDir>/cd4a/cd4a.config.json` on `darwin`/`linux` when `outerOsSandboxed` is true, sets `npm_config_logs_dir` into `tmpDir`, sets `npm_config_update_notifier=false`, `npm_config_fund=false`, `npm_config_audit=false`, `npm_config_prefer_offline=true`, and enables the read-only `launchBinDir` `npx` fast-cache shim. Never redirects `npm_config_cache` away from the user's warm cache so packages remain reusable.
  - `"worker_readonly"`: applies the same runtime env and fast-cache shim, while `writableStandardCaches` supplies only standard platform cache directories to `ReadonlySandboxInput.writableDirs`. Windows native npm and uv cache directories and custom cache paths are lookup hints only. The cache that holds the installed service is whatever `npm config get cache` reports when run by the npm that belongs to the service's own `npx` (`src/daemon/driver/npm-config.ts`): the first `npx` on the service `PATH` after the launch directory is removed (Windows entries are trimmed, unquoted, and skipped when empty or relative, the same rule `findExecutable` uses via `src/shared/path-entries.ts`), then `npm-cli.js` next to the `npx-cli.js` it links to, or else the `npm` beside it (`npm.cmd` or `npm.exe` on Windows). That npm runs under the same node as `npx`, so the global npmrc under its prefix, its builtin npmrc, service-level environment, project and user `.npmrc` files, and relative paths resolved against the service's working directory all follow native npm, even when Bellwood runs on a bundled or different node. When no such npm answers, the launcher runs the real `npx`. On Windows the cached service starts under the node its npm `.cmd` shim would pick, never Bellwood's own node. Credential files such as `~/.npmrc` stay unreadable in every sandbox, so the sandboxed probe and Workers both select the cache npm picks without them. The Worker launcher asks npm inside the sandbox after restoring every variable Bellwood injected to its pre-injection value. The probe asks npm once in the same read-only sandbox with the service environment the Worker would receive, then pins that answer for its own launcher. The POSIX shim is a Node script rather than a shell script because shells can reorder names that differ only in case and change npm's choice. Both prepend the selected installation’s `node_modules/.bin` to the child’s PATH. Read-only Workers use their session temp directory for cache writes. Environment overrides never grant write access or cause host directories to be created.
  - `"mcp_probe"`: enforces zero host writes by isolating `npm_config_logs_dir`, `XDG_CACHE_HOME`, `UV_CACHE_DIR`, and (on cache miss) `npm_config_cache` inside `tmpDir`, never writing `cd4a.config.json` (probes only call `initialize` and `tools/list`), and resolving cached `_npx` commands directly via `resolveCachedNpxCommand`.
- `CachedNpxResolution` is a discriminated union (`{ kind: "resolved", executable, args, packageSpec, cacheDir } | { kind: "fallback", reason }`) so every bypass or refusal path is explicit and testable at the type boundary.

### Design red flags check

Screened against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module.** `src/daemon/driver/sandbox-runtime.ts` hides OS cache conventions, `protectedRoots`/`secretPaths` containment filtering, npm `_npx` sha512 resolution with symlink confinement, `cd4a.config.json` merging, and atomic POSIX/Windows shim writing behind five cohesive functions.
- **Information leakage.** Callers (`launch.ts`, `mcp-probe.ts`, `acp/transport.ts`, `claude/driver.ts`, `pi/readonly.ts`) never inspect npm `_npx` directory hashing, Windows `%LOCALAPPDATA%` rules, or `cd4a.config.json` schema details.
- **Temporal decomposition.** Launch-time environment setup (`prepareSandboxRuntime`), probe-time environment setup (`buildMcpProbeEnv`), and runtime cache resolution (`resolveCachedNpxCommand`) live in one module so all three enforce identical path-safety and fallback rules.
- **Pass-through method.** No wrapper simply forwards unchanged arguments to another module.
- **Split ownership.** `src/daemon/driver/sandbox-runtime.ts` is the sole owner of read-only cache path calculation and `npx`/Chrome DevTools sandbox runtime defaults.
- **Two ways to do one task.** All four duplicated read-only cache lists (`acp/transport.ts`, `claude/driver.ts`, `pi/readonly.ts`, `agy/readonly.ts`) are deleted and replaced by `writableStandardCaches`.
- **Importable internals.** Hash calculation, `cd4a.config.json` parsing, and symlink boundary helpers remain unexported inside `sandbox-runtime.ts`.
- **Hand-synced list.** Eliminates the existing four-way hand-synced `READONLY_CACHE_DIRS` list.

### Patch rationale

None. Candidate A addresses all four measured root causes directly at their boundaries rather than patching symptoms.

### Synthesis record

None.

## 4. Performance and bounds

Applying the four `AGENTS.md` cache and bound rules:

1. **Invalidation.** `resolveCachedNpxCommand` performs a stateless O(1) lookup by deterministic `sha512` hash on each launch or probe, reading `package.json` and resolving `realpath` directly from disk. It holds no long-lived in-memory cache that could go stale when packages are updated or deleted. `ReadonlyMcpCatalogService` (`src/daemon/driver/mcp-annotations.ts:68`) retains its existing `stat`-keyed `LRUCache` (`READONLY_MCP_CATALOG_MAX_ENTRIES = 64`) and short `READONLY_MCP_CATALOG_RETRY_MS = 15_000` failure backoff.
2. **Upper bounds.** All new bounds live in `src/shared/limits.ts`:

| Constant (`src/shared/limits.ts`) | Value | One-month sizing and rationale |
| --- | --- | --- |
| `NPX_CACHE_SCAN_MAX_ENTRIES` | `256` | Caps fallback directory inspection under `<npmCache>/_npx` if an npm version uses a different hash format; prevents unbounded scans on machines with large caches. |
| `CD4A_CONFIG_MAX_BYTES` | `65_536` | Caps reading an existing user `cd4a/config.json` before merging into `<tmpDir>/cd4a/cd4a.config.json`; ignores oversized or corrupt files instead of buffering unbounded memory. |
| `READONLY_MCP_PROBE_NPX_TIMEOUT_MS` | `15_000` | Bounded probe timeout when an uncached `npx` MCP server falls back to running `npx` inside `mcp-probe.ts`; cached `_npx` probes finish in under `2 s`, and direct binary/HTTP probes keep `READONLY_MCP_PROBE_TIMEOUT_MS = 5_000`. |

   Session runtime directories (`<tmpDir>/npm-logs`, `<tmpDir>/cd4a`, `<tmpDir>/xdg-cache`, `<tmpDir>/npm-cache`) live inside `SessionTmpStore` and are removed on session exit or swept as orphans after `SESSION_TMP_ORPHAN_RETENTION_MS`. Launch shims live inside `state/launch/<sessionId>/bin/` and are removed by `removeSessionLaunchDir`. Across one month (300 finished Workers), zero orphaned runtime directories remain.
3. **Stable front-end references.** Not applicable; no frontend selector or React component changes.
4. **Measured verification.** Before: `npx -y chrome-devtools-mcp@latest --version` in worktree took `20,070 ms` to `24,076 ms`, and `chrome-devtools-mcp` `list_pages` timed out in macOS `seatbeltProfile` with Chromium GPU `exit_code=6`. After (verified on direct cached binary + `PLUGIN_DATA/cd4a.config.json`): `initialize` completes in `539 ms` to `1,158 ms`, and `list_pages` completes in `2,192 ms` inside macOS `seatbeltProfile`.

## 5. Cross-vendor and cross-platform unification

- **All eight vendors (`src/shared/vendors.ts`: `claude`, `codex`, `agy`, `cursor`, `deepseek`, `kimi`, `opencode`, `pi`).**
  - `src/daemon/launch.ts` invokes `prepareSandboxRuntime` and `writeLaunchNpxShim` once for every OS-sandboxed Worker regardless of vendor, prepending `launchBinDir` ahead of `hubBinDir` and `basePath` in `LaunchFiles.env.PATH` and merging the runtime environment variables into `LaunchFiles.env`.
  - Every ACP vendor (`agy`, `cursor`, `deepseek`, `kimi`, `opencode`) shares `buildAcpReadonlySandboxInput` (`src/vendors/_common/acp/transport.ts`), which selects standard writable directories through `writableStandardCaches`.
  - Non-ACP read-only OS-sandbox paths (`src/vendors/claude/driver.ts` on Windows MXC and `src/vendors/pi/readonly.ts`) use the same standard-only write grants.
  - `codex` (normal Workers in `spawnInWriteScope`) and `claude` (normal Workers in `spawnInWriteScope`, read-only on macOS/Linux in native sandbox) inherit `LaunchFiles.env` directly, receiving `launchBinDir` on `PATH`, `npm_config_*`, and `PLUGIN_DATA` automatically.
  - `src/daemon/driver/mcp-probe.ts` uses `resolveCachedNpxCommand` and `buildMcpProbeEnv` for every vendor with `probeReadonlyMcp: true`.
- **macOS, Linux, and Windows (`src/daemon/platform/index.ts`).**
  - Path containment (`isPathInsideOrEqual`, `normalizePathForComparison`) and atomic executable/config writes (`writeExecutableFileAtomicSync`, `writeFileAtomicSyncWithRetry`) go through `src/daemon/platform/index.ts`.
  - Platform-specific differences stay isolated inside `sandbox-runtime.ts`:
    - `darwin`: caches `.cache`, `Library/Caches`, `.npm`; writes POSIX `/bin/sh` + `exec` shim `npx`; writes `cd4a.config.json` with `--no-sandbox` and `--disable-setuid-sandbox`.
    - `linux`: caches `.cache`, `.npm`; writes POSIX `/bin/sh` + `exec` shim `npx`; writes `cd4a.config.json` with `--no-sandbox` and `--disable-setuid-sandbox` (required by `bwrap --disable-userns`).
    - `win32`: caches `%LOCALAPPDATA%\npm-cache`, `%LOCALAPPDATA%\uv`, `%USERPROFILE%\.cache`, `%USERPROFILE%\.npm`; writes `npx.cmd` shim; skips `chromeArg: ["--no-sandbox"]` because Windows `fusa-run.exe` restricted-token sandboxes do not block Chromium's AppContainer/sandbox (and Windows MXC read-only probes never launch Chrome).
- **Single file for a future vendor.** A new vendor only implements its standard `src/vendors/<vendor>/spec.ts` and `driver.ts` (using `createAcpDriver` or `LaunchFiles.env`); it requires zero cache lists, zero `npx` handling, and zero `chrome-devtools-mcp` logic.

## 6. Deletions

Delete all superseded duplicated paths in the implementation PR so old and new logic never coexist:

1. Delete the hardcoded `defaultCaches` array (`[".cache", "Library/Caches", ".npm"]`) and `.filter((d) => existsSync(d))` in `src/vendors/_common/acp/transport.ts:30-42`; replace with `writableStandardCaches`.
2. Delete the hardcoded `".cache"` and `".npm"` literals in `src/vendors/claude/driver.ts:374`; replace with `writableStandardCaches`.
3. Delete `PI_READONLY_CACHE_DIRS` in `src/vendors/pi/readonly.ts:15,52`; replace with `writableStandardCaches`.
4. Delete `READONLY_CACHE_DIRS` and the `"mcp/*"` / `"mcp/*/*"` glob entries in `src/vendors/agy/readonly.ts:25-26,32,79`; move `"mcp"` into `AGY_RUNTIME_DIRS` and call `writableStandardCaches`.
5. Delete the narrow hardcoded env filter (`^(PATH|HOME|USERPROFILE|SystemRoot|PATHEXT|COMSPEC|LANG)$`) in `src/daemon/driver/mcp-probe.ts:118-121`; replace with `buildMcpProbeEnv`.

## 7. Skeleton files

- `docs/npx-mcp-sandbox-startup-design.md`: Full root-cause diagnosis, candidate comparison, bounds, cross-vendor/cross-platform design, and acceptance verification plan.
- `docs/README.md`: Adds the design document link under Architecture and security.
- `src/shared/limits.ts`: Declares `NPX_CACHE_SCAN_MAX_ENTRIES`, `CD4A_CONFIG_MAX_BYTES`, and `READONLY_MCP_PROBE_NPX_TIMEOUT_MS`.
- `src/daemon/driver/sandbox-runtime.ts`: Declares the public types (`SandboxRuntimeMode`, `ReadonlyCacheDirsInput`, `CachedNpxResolution`, `ResolveCachedNpxInput`, `SandboxRuntimeEnvInput`, `PreparedSandboxRuntime`, `McpProbeEnvInput`) and compiling function skeletons (`resolveReadonlyCacheDirs`, `resolveCachedNpxCommand`, `prepareSandboxRuntime`, `buildMcpProbeEnv`, `writeLaunchNpxShim`) with module invariants and precondition/postcondition contracts.
- `src/daemon/driver/npx-mcp-sandbox.acceptance.test.ts`: Runnable pre-implementation acceptance tests for `S1` through `S10` and passing regression tests for unchanged sandbox security boundaries.

## 8. Verification plan

### User story coverage

No new user-visible UI stories exist (Section 1). The end-to-end operator journey (a Project Manager dispatches an `agy` Worker with `caps: custom, allow: ["mcp:chrome-devtools"]` inside Bellwood's outer OS sandbox, and the Worker connects to `chrome-devtools` on Turn 1 and inspects a live page) is covered both by automated acceptance tests `S1` through `S10` in `src/daemon/driver/npx-mcp-sandbox.acceptance.test.ts` and by the isolated real-environment `agy` Worker verification plan below.

### Acceptance scenarios

Every quoted requirement from Section 1, every settled rule, and every applicable category from `docs/plan-standard.md` maps to a runnable test in `src/daemon/driver/npx-mcp-sandbox.acceptance.test.ts`:

- **S1. O(1) verified `_npx` binary resolution and safe fallbacks (maps to Section 1 facts 1-2, completion criteria 1-2).**
  - First, populate a temporary npm cache containing `_npx/<sha512-16>/package.json` (`_npx.packages: ["chrome-devtools-mcp@latest"]`, `"shadcn@latest"`, `"rea-agents@6.7.0"`) and valid `.bin/` targets inside `node_modules/`.
  - Next, call `resolveCachedNpxCommand` for `npx -y chrome-devtools-mcp@latest`, `npx -y shadcn@latest mcp`, and `npx -y rea-agents@6.7.0 mcp`.
  - User sees `{ kind: "resolved" }` with the exact `.bin` executable and forwarded arguments, while non-`npx` commands, complex `-p`/`-c` flags, local `cwd/node_modules/.bin` overrides, symlink escapes outside `_npx/<hash>/node_modules/`, and cache directories inside `protectedRoots` or `secretPaths` all return `{ kind: "fallback" }` with the exact reason.
- **S2. Platform-native read-only cache directories and `agy` `mcp/` write boundary across macOS, Linux, and Windows (maps to completion criteria 1-2, Category 9: macOS/Windows/Linux).**
  - First, run `resolveReadonlyCacheDirs` on `darwin`, `linux`, and `win32` with clean homes (missing `.npm`/`.cache`/`npm-cache`), custom `npm_config_cache`/`XDG_CACHE_HOME`/`UV_CACHE_DIR`, and adversarial overrides pointing inside `dataDir`, `protectedRoots`, or `secretPaths`.
  - Next, verify Linux can create its standard cache roots for `bwrap --bind`. Inspect the generated Windows MXC policy and verify the native npm and uv caches remain read-only. The Worker must leave missing native caches absent.
  - User sees platform-appropriate cache paths (`Library/Caches` on `darwin`, `%LOCALAPPDATA%\npm-cache` on `win32`, `.cache`/`.npm` on `linux`), and `agy`'s read-only runtime directories include `mcp` so atomic `.json.tmp` renames succeed on all three OSes.
- **S3. Session runtime environment and `cd4a.config.json` merge for nested Chromium sandboxes (maps to completion criteria 1-2, Category 7: corrupt/dirty user config, Category 9: macOS/Linux/Windows).**
  - First, call `prepareSandboxRuntime` for `worker_normal` and `worker_readonly` on `darwin`, `linux`, and `win32`, with normal, existing valid, corrupt JSON, and oversized (`> CD4A_CONFIG_MAX_BYTES`) user `cd4a/config.json` files.
  - Next, inspect the generated `env` and `<tmpDir>/cd4a/cd4a.config.json`.
  - User sees `npm_config_logs_dir` inside `tmpDir`, `npm_config_update_notifier="false"`, `npm_config_fund="false"`, `npm_config_audit="false"`, `npm_config_prefer_offline="true"`, and on `darwin`/`linux` with `outerOsSandboxed: true`, `PLUGIN_DATA` pointing to `<tmpDir>/cd4a` with `chromeArg: ["--no-sandbox", "--disable-setuid-sandbox"]` merged without setting `isolated: true` (preventing conflicts with `--userDataDir`/`--autoConnect`). Corrupt or oversized user `cd4a/config.json` files are ignored cleanly without crashing launch. On `win32` or `outerOsSandboxed: false`, no `chromeArg` override is written.
- **S4. Zero-host-write read-only `mcp-probe.ts` environment and real stdio `npx` probing (maps to completion criteria 1-3, Category 9: macOS/Linux/Windows).**
  - First, call `buildMcpProbeEnv` with host `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `LOCALAPPDATA`, `APPDATA`, `HUB_TOKEN`, `HUB_SOCK`, and `GEMINI_API_KEY`.
  - Next, run a real stdio MCP server launched via `npx -y <cached-pkg>` through `probeMcpServer` inside a read-only `HOME` (`0o555`) and inside real `wrapInReadonlyOsSandbox` (`sandbox-exec` on macOS when `sandboxAllowsNestedSandbox()` is true, `bwrap` on Linux when `osSandboxAvailable("linux")` is true).
  - User sees proxy and Windows runtime variables preserved, `HUB_*` stripped, `npm_config_logs_dir` and `XDG_CACHE_HOME` isolated in `temp`, and `probeMcpServer` returning the server's tool list without writing to host `HOME` or timing out.
- **S5. Read-only launch-dir `npx` shim execution and transparent fallback (maps to Section 1 facts 1-2, completion criteria 2-3).**
  - First, call `writeLaunchNpxShim` to write the shim into `state/launch/<id>/bin` (`npx` on POSIX, `npx.cmd` on Windows).
  - Next, execute the shim with `PATH=<launchBinDir>:<fakeRealNpxDir>:<PATH>` for a cached `npx -y <pkg@ver> arg1` invocation and for an uncached `npx -y uncached@1.0.0` invocation.
  - User sees the cached invocation execute the cached binary directly (never invoking fake real `npx` and preserving stdout/stderr/exit code), while the uncached invocation strips `launchBinDir` from `PATH` and transparently delegates to the real `npx` without recursion.
- **S6. Real OS sandbox negative security controls (maps to Section 1 non-goals, completion criterion 3, `REVIEW.md`: "Worker sandboxes keep the data directory out of reach").**
  - First, prepare a full Worker sandbox (`seatbeltProfile` / `readonlySeatbeltProfile` on macOS, `bwrapArgs` / `readonlyBwrapArgs` on Linux, `buildWin32MxcFilesystemPolicy` on Windows) using `prepareSandboxRuntime` and `resolveReadonlyCacheDirs`.
  - Next, attempt to write to `dataDir/state/ui-token`, another Worker's worktree, and (in read-only mode) the project worktree and arbitrary `HOME` files, and attempt to read `dataDir/state/hub.sqlite`, `dataDir/state/ui-token`, `.env`, and connect to `run/admin.sock`.
  - User sees every forbidden write and secret read denied (`EPERM`/`EACCES`/`EROFS`/masked empty), while `tmpDir`, the Worker's own worktree (normal mode), and cached `npx` MCP startup succeed.
- **S7. Consecutive turns and prompt-cache stability across all eight vendors (maps to Section 1 non-goal 3, Category 1: two consecutive turns, Category 8: all eight vendors and prompt-cache impact).**
  - First, call `createLaunchPreparer` twice for consecutive turns of the same Worker session across all eight vendors (`claude`, `codex`, `agy`, `cursor`, `deepseek`, `kimi`, `opencode`, `pi`).
  - Next, compare `LaunchFiles.fingerprint`, `promptFile`, `settingsFile`, and `env` across Turn 1 and Turn 2.
  - User sees identical `fingerprint`, `promptFile`, `settingsFile`, `PLUGIN_DATA`, and `launchBinDir` across consecutive turns so no mid-session relaunch or prompt-cache invalidation occurs on any vendor.
- **S8. Daemon restart mid-operation and orphan temp-dir cleanup (maps to Category 2: restart mid-operation, `REVIEW.md`: "Restart recovery finishes what the last run left" and "Detached child processes and temp dirs stay inside the session boundary").**
  - First, allocate a session `tmpDir` via `createSessionTmpStore`, populate `<tmpDir>/cd4a/cd4a.config.json` and `<tmpDir>/npm-logs/`, and simulate a daemon restart by instantiating a new `SessionTmpStore` over the same `state/session-tmp.json`.
  - Next, call `sweepOrphans` with the ended session excluded from `activeSessionIds`.
  - User sees the new daemon instance remove `<tmpDir>` including `cd4a` and `npm-logs` completely while preserving active sessions' temp directories.
- **S9. Configuration change while queued and stale-cache invalidation (maps to Category 3: state/config change while queued).**
  - First, resolve a cached `_npx` package and read user `cd4a/config.json`, then modify the `_npx` package binary or `cd4a/config.json` on disk before the next launch.
  - Next, call `resolveCachedNpxCommand` and `prepareSandboxRuntime` again without restarting the daemon.
  - User sees the updated binary target and updated `cd4a.config.json` reflected immediately on the next launch with no stale cached state.
- **S10. Volume bounds (`300` Workers, `> NPX_CACHE_SCAN_MAX_ENTRIES` cache entries) and `REVIEW.md` rule audit (maps to Category 6: one-month volume, Category 4: `REVIEW.md` from `origin/main`).**
  - First, seed `NPX_CACHE_SCAN_MAX_ENTRIES + 40` synthetic `_npx` entries and run `resolveCachedNpxCommand` for an exact-hash hit and for a miss.
  - Next, simulate `300` sequential Worker launches sharing one `SessionTmpStore`, cleaning each ended session.
  - User sees O(1) resolution succeed even when `_npx` has more than `NPX_CACHE_SCAN_MAX_ENTRIES` directories, fallback scanning stop at `NPX_CACHE_SCAN_MAX_ENTRIES`, and zero leftover `tmpDir` or `cd4a` directories after 300 sessions.

#### Omitted verification categories from `docs/plan-standard.md`

- **Category 5 (Reopen a closed web view with stale cached data):** Not applicable because this change modifies no web UI view, React Query cache, or HTTP API endpoint.
- **Category 10 (Wide and narrow desktop layouts, touch mobile, Feishu, `hub` CLI, and multi-computer mesh):** Not applicable to layouts, Feishu cards, or mesh proxies because no UI component, Feishu formatter, `hub` CLI command, or mesh route changes; every entry point (Web, Feishu, `hub worker start`, Router) dispatches Workers through `createLaunchPreparer` in `src/daemon/launch.ts`, which is directly tested.

#### `REVIEW.md` rules from `origin/main` matching changed paths

Checked against `git show origin/main:REVIEW.md`:

1. **Worker sandboxes keep the data directory out of reach** (`write-scope.ts`, `mcp-probe.ts`, `launch.ts`, `readonly-policy.ts`, `platform/**`): Satisfied by `S2`, `S4`, `S6`, and `src/shared/write-scope.test.ts`; `resolveReadonlyCacheDirs` and `resolveCachedNpxCommand` reject any path inside `dataDir`, `protectedRoots`, or `secretPaths`; `mcp-probe.ts` remains fail-closed on `!wrapped.osSandboxed` and never opens `dataDir` or `admin.sock`; `scripts/ci-workflows.test.ts` is verified so `windows.yml` and `REVIEW.md` stay aligned.
2. **Vendor launch arguments never widen the permission tier** (`src/vendors/*/driver.ts`, `spec.ts`, `capabilities.ts`): Satisfied; no vendor CLI permission flags are relaxed, and `agy`/`claude`/`pi` keep their exact permission tiers while replacing duplicated cache arrays with `writableStandardCaches`.
3. **Read-only Workers never reach a write-capable MCP tool** (`src/vendors/*/driver.ts`, `_common/acp/**`, `agy/acp-config.ts`): Satisfied; `mcp-probe.ts` still feeds `evaluateReadonlyMcpTool` and `compileReadonlyMcpHookPlan`, and write-capable or destructive tools remain hard-denied.
4. **Child processes are tracked and gone before cleanup** (`src/daemon/driver/**`): Satisfied; `mcp-probe.ts` continues using `spawnOwnedProcess`, `trackChild`, and `killChildAndWait`, and POSIX `npx` shims use `exec` so no wrapper process remains in the tree.
5. **Detached child processes and temp dirs stay inside the session boundary** (`src/daemon/launch.ts`, `src/daemon/driver/**`, `src/daemon/session-tmp.ts`): Satisfied by `S3` and `S8`; all runtime dirs live under `SessionTmpStore` `tmpDir`, `ENV_SESSION_OWNER_TAG` stays inherited by Chromium children for reaping, and `launchBinDir` lives under `sessionLaunchDir`.
6. **Growing data has a cap in `limits.ts` & Caches key on identity, have a limit, and retry failures soon** (`src/shared/limits.ts`): Satisfied by `NPX_CACHE_SCAN_MAX_ENTRIES`, `CD4A_CONFIG_MAX_BYTES`, `READONLY_MCP_PROBE_NPX_TIMEOUT_MS`, stateless O(1) `_npx` lookup, and preserved `ReadonlyMcpCatalogService` LRU + backoff.
7. **Tests wait for events, not for time** (`**/*.test.ts`): Satisfied; all acceptance tests await child exit / JSON-RPC responses and use `test/sandbox-probes.ts` (`sandboxAllowsNestedSandbox()`) instead of fixed sleeps.
8. **Planned acceptance scenarios cover every requirement and pass real tests** (`**`): Satisfied by this Section 8 and the recorded pre-implementation baseline.

### Real-environment acceptance plan

1. **Isolated local Bellwood instance (`pnpm verify` + real `agy` Worker inside macOS `sandbox-exec`).**
   - Build the web app and start an isolated Bellwood daemon against a temporary `AGENT_HUB_HOME` (protecting the user's real `~/.agent-hub` and `~/.gemini/config/mcp_config.json`).
   - Dispatch a real `agy` Worker with `caps: custom, allow: ["mcp:chrome-devtools"]` inside Bellwood's macOS outer OS sandbox.
   - Verify from the real `agy` ACP log and Turn 1 conversation transcript that `chrome-devtools` is present on Turn 1, invoke real `chrome-devtools` browser tools (`list_pages`, `new_page`, `take_screenshot`) against a local isolated page, and record a complete start-to-finish screenshot sequence or H.264 MP4 recording.
   - Run a negative security check inside the same isolated Worker confirming writes to `<AGENT_HUB_HOME>/state/` and reads of `<AGENT_HUB_HOME>/state/ui-token` remain blocked with `EPERM`.
2. **Real-session prompt-cache hard gate (`TokenUsage.cacheRead`).**
   - Because `launch.ts` environment setup and `agy` Turn 1 MCP availability affect `agy` (and shared launch paths across vendors), compare before and after `TokenUsage.cacheRead` across two consecutive turns in comparable real sessions with the same vendor and model (parsed by `src/vendors/_common/acp/protocol.ts` and `src/daemon/driver/protocol.ts`).
   - Run the comparison for `agy` locally (and for other installed vendors locally or on the resident testbed; any vendor unavailable locally and on the testbed must be marked `not verified` and escalated via a user decision card per `docs/review-and-merge.md`).
3. **Linux `bwrap` and Windows MXC/ACL verification.**
   - Verified in cloud CI via `.github/workflows/check.yml` (Ubuntu 4-shard full suite running real Linux `bwrap` tests in `npx-mcp-sandbox.acceptance.test.ts` and `write-scope.linux.test.ts`) and `.github/workflows/windows.yml` (Windows native helper and integration tests). On a macOS-only local machine, physical Linux/Windows real-CLI runs that cannot run locally are recorded with their cloud CI job links and exact `not verified` scope if no resident Linux/Windows testbed run is performed.

### Commands and visual checks

- **Targeted pre-implementation baseline and implementation tests:**
  - `pnpm typecheck`
  - `pnpm exec vitest run src/daemon/driver/npx-mcp-sandbox.acceptance.test.ts src/shared/write-scope.test.ts src/docs-guard.test.ts src/code-hygiene.test.ts scripts/ci-workflows.test.ts`
- **Final local four-step gate (after implementation):**
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm test:related`
  - `pnpm verify`
  - `pnpm exec vitest run src/shared/write-scope.test.ts`
- **Cloud CI wait (required because sandbox tests skip nested `sandbox-exec` inside a Worker and touch Linux/Windows sandbox code):**
  - `node scripts/wait-checks.ts <PR>`
- **Planned visual evidence during real-environment review:**
  - Start-to-finish screenshot sequence or MP4 recording of the isolated real `agy` Worker session showing Turn 1 `chrome-devtools` MCP connected and returning a live browser inspection screenshot, plus `pnpm verify` smoke screenshots.
