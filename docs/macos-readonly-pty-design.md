# Least-privilege PTY allocation in the macOS read-only Seatbelt sandbox

> Snapshot: 2026-11-30 (commit `87087eae`)

## Plan review and decisions

- **Files to review.**
	- [docs/macos-readonly-pty-design.md](macos-readonly-pty-design.md): Traces the macOS read-only Seatbelt PTY block, evaluates cross-platform parity on Linux and Windows, compares three candidate designs, and specifies the acceptance scenarios.
	- [docs/README.md](README.md): Indexes this design document under Architecture and security.
	- [src/daemon/driver/write-scope.ts](../src/daemon/driver/write-scope.ts): Declares the exported `readonlySeatbeltDeviceRules()` contract skeleton that replaces the legacy `SEATBELT_DEVICE_WRITES` wildcard string in `readonlySeatbeltProfile`.
	- [src/daemon/driver/readonly-pty.acceptance.test.ts](../src/daemon/driver/readonly-pty.acceptance.test.ts): Provides runnable acceptance tests covering the SBPL policy contract, all six `readonly: "os_sandbox"` vendor inputs, real macOS `sandbox-exec` PTY allocation with cross-session TTY and filesystem write isolation, and Linux `bwrap` read-only PTY regression coverage.
- **Decisions needed.** None. This change repairs an OS-level Seatbelt device rule with no user-visible UI change, no new permission tier, no foundation rebuild, and no external-facing operation.

## 1. User goal

> 现场复现事实（2026-11-30，分身侧聊 #2098 只读 agy 会话）：在 macOS 只读沙箱下运行的 agy 分身侧聊连续三次调用 run_command（17:37:40 至 17:37:44）均在 1 至 2 秒内直接报错 failed to create PTY: operation not permitted，导致只读 agy 侧聊与只读 agy Worker 虽然被系统提示告知可用 hub status、hub graph list、hub ask list 查账本，实际却完全无法执行任何命令。核心目标与硬约束：用 how 全链路查明 macOS（及对照 Linux/Windows）只读 OS 沙箱为何阻断 agy 创建 PTY，设计最小权限根治方案（放行必要 PTY 能力的同时严守只读沙箱对项目目录、数据目录、密钥目录与任意普通文件的禁写与防读边界，绝不放宽任何写文件系统或逃逸风险），补齐真实 sandbox-exec 复现验收测试并验证 src/daemon/driver/write-scope.test.ts、src/shared/write-scope.test.ts 与真实只读 agy 执行 hub status 全部通过。

Intended outcome: allow read-only `agy` side chats, read-only Workers, Router sessions, watch commands, and stdio MCP probes running under macOS `sandbox-exec` to allocate and use their own pseudo-terminals (`run_command`, `hub status`, `hub graph list`, `hub ask list`) while tightening device rules so processes cannot read or write another session's terminal, touch unrelated `/dev/tty.*` devices, or write anywhere outside their session temp and vendor runtime allowlist.

- **User stories.** None. This is an internal macOS Seatbelt profile defect with no web workbench, Feishu, CLI, or desktop UI changes; users interact with side chats and read-only Workers through the existing interface and expect read-only commands such as `hub status` to run instead of failing with `failed to create PTY: operation not permitted`.

## 2. Current state and history

### Original structure and history

1. **Origin (`f1c195a0`, 2026-11-07).** `readonlySeatbeltProfile` and `SEATBELT_DEVICE_WRITES` were added in `src/daemon/driver/write-scope.ts` for read-only `agy` sessions. The profile used `(version 1)`, `(allow default)`, `(deny file-write*)`, and a single static string re-allowing `file-write*` on `/dev/null`, `/dev/zero`, `/dev/dtracehelper`, `^/dev/tty`, and `^/dev/fd/`.
2. **Premise that broke.** That initial device list assumed read-only shell commands only redirect to `/dev/null`, `/dev/fd/*`, or an already-open `/dev/tty`. It omitted `/dev/ptmx`, the master pseudo-terminal cloning device, and used an unanchored `^/dev/tty` prefix regex with wildcard `file-write*`.
3. **Why the defect surfaced now (`4a3fdac6` PR #501 and side chat #2098).** Antigravity CLI (`agy 1.5.20`, Go binary) runs `run_command` inside a newly allocated PTY. On macOS, it opens `/dev/ptmx` with `O_RDWR`, issues `TIOCPTYGRANT`, `TIOCPTYUNLK`, and `TIOCPTYGNAME`, and opens the returned `/dev/ttysNNN` slave. Because `(deny file-write*)` blocks `file-write-data` on `/dev/ptmx` and `SEATBELT_DEVICE_WRITES` omits `/dev/ptmx`, the kernel rejects `open("/dev/ptmx", O_RDWR)` with `EPERM`, producing `failed to create PTY: operation not permitted`. Existing `sandbox-exec` read-only tests (`src/daemon/driver/write-scope.test.ts:1061-1098`) only ran non-PTY `/bin/sh -c` scripts, so the missing `/dev/ptmx` rule went undetected.
4. **Structural assessment.** The overall outer read-only sandbox architecture (`src/daemon/driver/write-scope.ts` as the single OS sandbox boundary shared by all `readonly: "os_sandbox"` vendors, Router, watches, and MCP probes) is sound. The defect lives inside one narrow device-rule constant (`SEATBELT_DEVICE_WRITES`), which was both under-specified (missing `/dev/ptmx` and explicit `pseudo-tty`) and over-broad (`file-write*` and unanchored `^/dev/tty` covering other sessions' `/dev/ttysNNN` and `/dev/tty.*` serial ports).

### Core concepts

- **Read-only OS sandbox boundary (`src/daemon/driver/write-scope.ts`).** One module owns all three platform backends (`OS_SANDBOX_BACKENDS`: `darwin` Seatbelt, `linux` `bubblewrap`, `win32` MXC `ProcessContainer`) behind `wrapInReadonlyOsSandbox`.
- **Consumers sharing the same lifecycle.**
	- ACP read-only vendors (`agy`, `deepseek`, `cursor`, `opencode`, `kimi`) via `AcpSessionDriver.#wrapLaunch` (`src/vendors/_common/acp/driver.ts:505-537`) and `buildAcpReadonlySandboxInput` (`src/vendors/_common/acp/transport.ts:19-75`).
	- `pi` read-only Workers via `src/vendors/pi/launch.ts:91`.
	- `claude` read-only Workers on Windows only (`src/vendors/claude/driver.ts:391`; macOS and Linux use Claude Code's native sandbox).
	- Router single-turn sessions via `prepareRouterSandboxLaunch` (`src/daemon/router/sandbox.ts:82-179`), which populates `LaunchFiles.readonly` and flows through the same vendor drivers.
	- Background watch commands via `watchSandboxLaunch` (`src/daemon/watches/launch.ts:82`).
	- Stdio MCP annotation probes via `stdioProbe` (`src/daemon/driver/mcp-probe.ts:112`).
- **Normal Workers (`seatbeltProfile`, `src/daemon/driver/write-scope.ts:252-260`).** Only deny `file-write*` under `protectedRoots`, so `/dev/ptmx` remains allowed by `(allow default)`. This is why normal `agy` Workers run commands while read-only `agy` side chats and read-only Workers fail.
- **Duplicate or sibling sandbox profile.** `test/eval/isolation.ts:315` has a separate Seatbelt profile for the eval harness PM sandbox (`claude` eval runs). It is test-only harness code outside production read-only Workers and stays untouched.

### Verified evidence

- `[Measured]` `src/daemon/driver/write-scope.ts:277-306`: `SEATBELT_DEVICE_WRITES` equals `'(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))'`, emitted immediately after `(deny file-write*)` in `readonlySeatbeltProfile`. `/dev/ptmx` is absent.
- `[Measured]` `strings "$(which agy)"` against `agy 1.5.20` (`/Users/yuxin.zhangnewsbreak.com/.local/bin/agy`): contains literal strings `/dev/ptmx` and `failed to create PTY: %w`, confirming `agy` allocates a POSIX PTY by opening `/dev/ptmx` with `O_RDWR`.
- `[Measured]` `ls -ld /dev` and `ls -la /dev/ptmx /dev/ttys*` on macOS 26.6.2 (Darwin 25.6.0, ARM64): `/dev` is `dr-xr-xr-x root wheel`, `/dev/ptmx` is `crw-rw-rw- root tty`, and active slave PTYs (`/dev/ttys000` through `/dev/ttys003`) are `crw--w---- <current-user> tty`.
- `[Measured]` Python `os.posix_openpt(os.O_RDWR | os.O_NOCTTY)` followed by `os.grantpt`, `os.unlockpt`, `os.ptsname`, and `os.open(slave, os.O_RDWR | os.O_NOCTTY)` succeeded inside a normal Worker's `seatbeltProfile` (`posix_openpt->ptsname->open OK: /dev/ttys003`).
- `[Measured]` Python `fcntl.ioctl(slave, 0x80017472, b"x")` (`TIOCSTI`) on a non-controlling PTY returned `Permission denied` (`EACCES`) on macOS 26.6.2, while `TIOCSTI` on the process's own controlling PTY (after `os.setsid()`) succeeded.
- `[Measured]` Apple system Seatbelt profiles on macOS 26.6.2:
	- `/System/Library/Sandbox/Profiles/application.sb:952-958` allows PTY creation with `(allow pseudo-tty)`, `/dev/ptmx`, and `(require-all (regex "^/dev/ttys[0-9]*") (extension "com.apple.sandbox.pty"))`.
	- `/System/Library/Sandbox/Profiles/com.apple.neagent.sb:11-17` uses the same pattern inside a `(version 1)` profile (`;; Dynamically allocated PTYs using openpty()`).
	- `/System/Library/Sandbox/Profiles/system.sb:118,121,165` uses `file-write-data` (not wildcard `file-write*`) for `/dev/null`, `/dev/zero`, `/dev/dtracehelper`, and `/dev/fd`.
- `[Measured]` `src/daemon/driver/write-scope.ts:545-608` (`readonlyBwrapArgs`, Linux): uses `--ro-bind / /` followed by `--dev-bind /dev /dev`. Because `--dev-bind` recursively mounts `/dev` (including `/dev/ptmx` and `/dev/pts` `devpts`) read-write with device nodes enabled, Linux `readonlyBwrapArgs` does not suffer the macOS `/dev/ptmx` write block. `[Inferred]` Live Linux `bwrap` execution is verified by Linux cloud CI in `src/daemon/driver/readonly-pty.acceptance.test.ts` because this workstation runs macOS.
- `[Measured]` `src/daemon/platform/win32/mxc-readonly.ts:351-464` and `src/daemon/platform/win32/mxc-runner.ts:146-238` (Windows): read-only enforcement uses `@microsoft/mxc-sdk` `ProcessContainer` with fixed drive roots in `readonlyPaths` (`C:\Windows\System32\conhost.exe` stays readable and executable) and `tmpDir` plus vendor runtime directories in `readwritePaths`. Windows PTYs use ConPTY (`CreatePseudoConsole` over anonymous pipes and `\Device\ConDrv`), not `/dev/ptmx` device nodes, and PR #493 (`d53b6039`) already dropped `JOB_OBJECT_UILIMIT_DESKTOP` from `fusa-win-helper` for normal Worker jobs. `[Inferred]` Live Win11 24H2+ MXC ConPTY behavior requires a Windows 11 24H2+ host and cannot be executed on macOS.

## 3. Reference designs and approach comparison

Three mature systems solve macOS Seatbelt PTY allocation under read-only or deny-default profiles:

1. **Apple macOS system Seatbelt profiles (`/System/Library/Sandbox/Profiles/application.sb` and `com.apple.neagent.sb`).** Apple pairs `(allow pseudo-tty)` with `/dev/ptmx` access and gates slave `/dev/ttys*` access behind `(require-all (regex #"^/dev/ttys[0-9]*") (extension "com.apple.sandbox.pty"))`. When `TIOCPTYGRANT` (`grantpt`) runs in XNU, `mac_pty_notify_grant` causes `Sandbox.kext` to attach the `com.apple.sandbox.pty` extension solely for the slave node created by that sandboxed process, preventing access to other terminals.
2. **Anthropic `sandbox-runtime` (`allowPty` in `macos-sandbox-utils.ts`).** Exposes an opt-in macOS PTY mode that emits `(allow pseudo-tty)` plus read, write, and ioctl access for `/dev/ptmx` and `/dev/ttys*`, explicitly noting that broad `/dev/ttys*` access lets a sandboxed process write to other user terminals when not scoped by `com.apple.sandbox.pty`.
3. **OpenAI Codex CLI (`codex-rs/sandboxing/src/seatbelt_base_policy.sbpl` and `seatbelt.rs`).** Builds a deny-default Seatbelt profile that permits `(allow pseudo-tty)` and PTY device access only where terminal execution requires it, and avoids unquoted symbolic ioctl names such as `TIOCSTI` that fail SBPL compilation with exit code 65 on macOS.

### Candidate designs

| Candidate | Mechanism | Fixes `agy` PTY creation | Blocks other sessions' `/dev/ttys*` and `/dev/tty.*` | Zero disk-write widening | Complexity and risk |
| --- | --- | --- | --- | --- | --- |
| **A. Append `(literal "/dev/ptmx")` to `SEATBELT_DEVICE_WRITES`** | Keep `(allow file-write* ... (regex #"^/dev/tty") ...)` and add `(literal "/dev/ptmx")`. | Yes | No (keeps wildcard `file-write*` and unanchored `^/dev/tty` matching other user terminals and serial ports). | Yes | Lowest diff, leaves cross-session terminal read/write open. |
| **B (Recommended). Scoped `readonlySeatbeltDeviceRules()` with `file-write-data` and `com.apple.sandbox.pty`** | Replace `SEATBELT_DEVICE_WRITES` with `readonlySeatbeltDeviceRules()` emitting `(allow pseudo-tty)`, `file-write-data` on `/dev/null`, `/dev/zero`, `/dev/dtracehelper`, `/dev/tty`, `/dev/ptmx`, `^/dev/fd/`, `(deny file-read-data (regex #"^/dev/ttys[0-9]+$"))`, and `(allow file-read-data file-write-data (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))`. | Yes | Yes (blocks reading and writing other sessions' `/dev/ttysNNN` and writing `/dev/tty.*` or `/dev/ttyp*`). | Yes | Small, self-contained in `write-scope.ts`; relies on Apple's standard `version 1` `com.apple.sandbox.pty` extension verified in `com.apple.neagent.sb`. |
| **C. Rewrite `readonlySeatbeltProfile` from `(allow default)` to `(deny default)`** | Build a full allow-list Seatbelt profile importing `system.sb` (day-one greenfield design). | Yes | Yes | Yes | High regression risk across 8 vendor CLIs, Go/Node/Rust toolchains, Mach lookups, Keychain, and Homebrew paths; disproportionate blast radius for a missing PTY rule. |

- **Why existing premises still hold.** `readonlySeatbeltProfile` starts from `(allow default)` plus `(deny file-write*)` and targeted `file-read*` denies because read-only Workers must run arbitrary project toolchains (`git`, `node`, `pnpm`, `python3`, `cargo`, `go`, `hub`) without enumerating every system dylib and Mach service. Candidate B preserves that working model while adopting Apple's exact least-privilege PTY isolation rule.
- **Extend existing concepts.** We extend `src/daemon/driver/write-scope.ts` directly by replacing the private `SEATBELT_DEVICE_WRITES` string with `readonlySeatbeltDeviceRules()` inside the existing `readonlySeatbeltProfile` pipeline rather than creating a parallel sandbox profile module or per-vendor macOS profile override.
- **Model boundaries.** `ReadonlySandboxInput` remains platform-agnostic and vendor-neutral. macOS device and PTY rules belong solely to `readonlySeatbeltDeviceRules()` in `src/daemon/driver/write-scope.ts`, so no vendor driver adds conditional macOS PTY flags or prompt workarounds.
- **Design red flags check (`.agents/skills/architect/references/design-red-flags.md`).**
	- *Shallow module / pass-through method:* avoided by keeping `readonlySeatbeltDeviceRules()` cohesive inside `write-scope.ts` instead of creating a one-function wrapper module.
	- *Information leakage / split ownership:* avoided because `write-scope.ts` remains the single owner of SBPL device rules for all read-only consumers.
	- *Two ways to do one task:* avoided by deleting `SEATBELT_DEVICE_WRITES` in the same PR so only `readonlySeatbeltDeviceRules()` exists.
	- *Hand-synced list:* avoided because `readonlySeatbeltProfile` directly spreads `...readonlySeatbeltDeviceRules()` and no vendor duplicates device rules.
- **Patch rationale and synthesis.** Candidate B is a root-cause fix for the macOS read-only Seatbelt device boundary rather than a temporary workaround. Moving the entire profile to `(deny default)` (Candidate C) is a multi-week cross-vendor project that is unnecessary to fix PTY creation and isolate cross-session terminals.

## 4. Performance and bounds

None. `readonlySeatbeltDeviceRules()` returns a fixed 4-element constant array of SBPL strings per spawn with zero caches, timers, I/O, or growing collections, so no new `src/shared/limits.ts` constant is needed.

## 5. Cross-vendor and cross-platform unification

All eight vendors in `src/shared/vendors.ts` are covered through one unified read-only dispatch layer:

| Vendor (`src/shared/vendors.ts`) | `capabilities.readonly` | macOS read-only path | Linux read-only path | Windows read-only path |
| --- | --- | --- | --- | --- |
| `agy`, `deepseek`, `cursor`, `opencode`, `kimi` | `"os_sandbox"` | `AcpSessionDriver.#wrapLaunch` -> `wrapInReadonlyOsSandbox` -> `readonlySeatbeltProfile` -> `readonlySeatbeltDeviceRules()` | `wrapInReadonlyOsSandbox` -> `readonlyBwrapArgs` (`--dev-bind /dev /dev`) | `wrapInReadonlyOsSandbox` -> `wrapReadonlyWithWin32Mxc` (ConPTY, fail-closed without MXC) |
| `pi` | `"os_sandbox"` | `src/vendors/pi/launch.ts` -> `wrapInReadonlyOsSandbox` -> `readonlySeatbeltProfile` -> `readonlySeatbeltDeviceRules()` | `wrapInReadonlyOsSandbox` -> `readonlyBwrapArgs` | `wrapInReadonlyOsSandbox` -> `wrapReadonlyWithWin32Mxc` |
| `claude` | `"settings"` | Native Claude Code sandbox (`src/vendors/claude/readonly-settings.ts`) | Native Claude Code sandbox | `wrapInReadonlyOsSandbox` -> `wrapReadonlyWithWin32Mxc` |
| `codex` | `"driver"` | Native Codex read-only profile (`src/vendors/codex/protocol.ts`) | Native Codex read-only profile | `wrapInReadonlyOsSandbox` -> `wrapReadonlyWithWin32Mxc` |

- **Non-vendor consumers.** Router sessions (`src/daemon/router/sandbox.ts`), watch commands (`src/daemon/watches/launch.ts`), and stdio MCP annotation probes (`src/daemon/driver/mcp-probe.ts`) also call `wrapInReadonlyOsSandbox` and inherit the fix automatically.
- **Platform abstraction (`src/daemon/platform/index.ts`).** Platform-specific Windows MXC and helper execution remain isolated under `src/daemon/platform/win32/`, while `src/daemon/driver/write-scope.ts` selects the backend from `OS_SANDBOX_BACKENDS`.
- **Future vendor contract.** A new vendor only implements `capabilities.readonly` in `src/vendors/<vendor>/spec.ts` (and optional `readonlySandbox` paths in its driver config) to inherit macOS PTY allocation and cross-session terminal isolation automatically.

## 6. Deletions

In the implementation step of this PR:
- Delete the legacy `SEATBELT_DEVICE_WRITES` wildcard constant in `src/daemon/driver/write-scope.ts:277-278` so the old `(allow file-write* ... (regex #"^/dev/tty") ...)` path cannot coexist with `readonlySeatbeltDeviceRules()`.
- Update the stale macOS `readonlySeatbeltProfile` device list sentence in `docs/readonly-worker-design.md:52` to reflect `readonlySeatbeltDeviceRules()` (`/dev/ptmx`, `pseudo-tty`, `file-write-data`, and `com.apple.sandbox.pty`-scoped `/dev/ttys[0-9]+`).
- Update the legacy single-line exact snapshot assertion in `src/daemon/driver/write-scope.test.ts:491` to expect `...readonlySeatbeltDeviceRules()`.

## 7. Skeleton files

- `docs/macos-readonly-pty-design.md`: Design specification, root-cause audit, security boundary analysis, and acceptance plan.
- `docs/README.md`: Adds the index entry for `macos-readonly-pty-design.md`.
- `src/daemon/driver/write-scope.ts`: Exports the skeleton function `export function readonlySeatbeltDeviceRules(): string[]` with full precondition and postcondition doc comments and `throw new Error("Not implemented");` body (existing `readonlySeatbeltProfile` runtime behavior remains unchanged until implementation).
- `src/daemon/driver/readonly-pty.acceptance.test.ts`: Runnable acceptance test suite asserting the SBPL policy contract, all six `readonly: "os_sandbox"` vendor profiles, real macOS `sandbox-exec` PTY creation plus cross-session TTY and filesystem write isolation, and Linux `bwrap` read-only PTY regression coverage.

## 8. Verification plan

### User story coverage

No new user stories apply because there is no UI change. The end-to-end operational goal (a read-only `agy` side chat or read-only Worker running `hub status` on macOS) is covered by:
- Automated acceptance tests in `src/daemon/driver/readonly-pty.acceptance.test.ts` (SBPL contract + real macOS `sandbox-exec` PTY allocation and negative controls + Linux `bwrap` PTY regression).
- Real-environment verification running real `sandbox-exec` and a real read-only `agy` session executing `hub status` inside an isolated temporary Bellwood data directory.

### Acceptance scenarios

- **S1. macOS read-only Seatbelt device rules contract (`readonlySeatbeltDeviceRules` and `readonlySeatbeltProfile`).**
	- First, call `readonlySeatbeltDeviceRules()` and `readonlySeatbeltProfile(input)`.
	- Next, inspect the emitted SBPL lines.
	- User sees `(allow pseudo-tty)`, `(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (literal "/dev/tty") (literal "/dev/ptmx") (regex #"^/dev/fd/"))`, `(deny file-read-data (regex #"^/dev/ttys[0-9]+$"))`, and `(allow file-read-data file-write-data (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))` placed directly after `(deny file-write*)` and before `tmpDir`, `writableDirs`, `dataDirScope`, and `secretPaths`, with no wildcard `(regex #"^/dev/tty")` and no `file-write*` device grant.
- **S2. Real macOS `sandbox-exec` read-only PTY creation (exact `agy` `/dev/ptmx` open flow and `pty.openpty()`).**
	- First, wrap a real Python probe inside `wrapInReadonlyOsSandbox(..., "darwin")` with a realistic `agyReadonlySandboxInput` and `DataDirReadScope`.
	- Next, execute two consecutive PTY allocations inside the sandbox: direct `open("/dev/ptmx", O_RDWR | O_NOCTTY)` + `TIOCPTYGRANT` + `TIOCPTYUNLK` + `TIOCPTYGNAME` + `open(slave, O_RDWR | O_NOCTTY)` (matching `agy`), and `pty.openpty()` spawning `/bin/sh -c "echo PTY_CMD_OK"` attached to the slave PTY.
	- User sees both PTY allocations succeed and capture `PTY_CMD_OK` over the master descriptor, while a negative control using the legacy profile without `/dev/ptmx` fails with `EPERM` (`Operation not permitted`).
- **S3. Real macOS `sandbox-exec` cross-session TTY isolation and strict filesystem read/write boundaries.**
	- First, allocate a real external PTY pair in the parent process outside `sandbox-exec`, create a fake project directory, `dataDir` (`state/ui-token`, `state/hub.sqlite`, `backups/`, `run/admin.sock`), secret directory (`~/.ssh/id_rsa`), and project `.env`.
	- Next, inside `wrapInReadonlyOsSandbox(..., "darwin")`, attempt to open the external `/dev/ttysNNN` for write and for read, write to the project directory, `dataDir`, `state/`, `secretDir`, and `/dev/ttyp0`, and read `state/ui-token`, `secretDir/id_rsa`, and `.env`.
	- User sees every forbidden read and write fail with `EPERM`, while reading normal project files, writing to the private `tmpDir`, and running the sandbox's own allocated PTY succeed.
- **S4. Cross-vendor coverage across all registered vendors.**
	- First, construct read-only sandbox inputs for all six `readonly: "os_sandbox"` vendors (`agy`, `pi`, `deepseek`, `cursor`, `opencode`, `kimi`), plus verify `claude` (`settings`) and `codex` (`driver`) declarations in `src/shared/vendors.ts`.
	- Next, wrap each `os_sandbox` vendor through `wrapInReadonlyOsSandbox(..., "darwin")` (and verify `buildAcpReadonlySandboxInput` for `agy`).
	- User sees every outer-sandboxed vendor receive the exact `readonlySeatbeltDeviceRules()` PTY rules while keeping `dataDirScope` and `secretPaths` intact.
- **S5. Linux `bwrap` and Windows MXC cross-platform parity.**
	- First, inspect `readonlyBwrapArgs` (`--dev-bind /dev /dev` after `--ro-bind / /`) and `buildWin32MxcFilesystemPolicy` (`readonlyPaths` preserving `C:\`, `readwritePaths` excluding `protectedRoots` and `deniedPaths`).
	- Next, on Linux hosts with `bwrap` available, run a real `readonlyBwrapArgs` child that allocates a PTY via `pty.openpty()`, runs `/bin/sh -c "echo BWRAP_PTY_OK"`, and fails to write into the project directory or read masked secrets.
	- User sees Linux read-only `bwrap` allocate PTYs without regression and Windows MXC keep fail-closed read-only policy intact.

### Ten-category coverage checklist

1. **Two consecutive turns in the same conversation:** Covered in S2 (two consecutive PTY allocations and command executions inside one sandboxed process) and in real-environment verification (two consecutive `run_command` calls in one read-only `agy` session).
2. **Restart the daemon mid-operation:** Not applicable because `readonlySeatbeltDeviceRules()` is a pure synchronous SBPL string generator with no persisted state, in-flight job, or restart recovery flow.
3. **Change state or configuration while work or a notice is queued:** Not applicable because the macOS Seatbelt profile is immutable for the lifetime of a spawned child process and involves no queued state mutations.
4. **Matching rules from `git show origin/main:REVIEW.md`:**
	- *Worker sandboxes keep the data directory out of reach* (`src/daemon/driver/write-scope.ts`): S1, S3, `src/daemon/driver/write-scope.test.ts`, and `src/shared/write-scope.test.ts` verify `dataDir` (`state/`, `backups/`, `run/admin.sock`) stays unreadable and unwritable, fail-closed checks stay intact, and no unmapped OS-sandbox module is added.
	- *Child processes are tracked and gone before cleanup* (`src/daemon/driver/**`): `write-scope.ts` spawns no long-lived children; S2 and S3 use synchronous `execFileSync` probes and close all PTY file descriptors and temporary directories in `finally` / `afterAll`.
	- *Detached child processes and temp dirs stay inside the session boundary* (`src/daemon/driver/**`): `readonlySeatbeltProfile` keeps private `tmpDir` scoping and never mounts over `/tmp` or alters `ENV_SESSION_OWNER_TAG`.
	- *A result is matched to its request by an id both carry* (`src/daemon/**`): Not applicable because `write-scope.ts` builds synchronous spawn profiles with no async request/event correlation.
	- *Tests wait for events, not for time* (`**/*.test.ts`): `readonly-pty.acceptance.test.ts` has zero sleeps and zero wall-clock assertions, and skips nested macOS `sandbox-exec` tests solely through `sandboxAllowsNestedSandbox()` from `test/sandbox-probes.ts`.
	- *A guard detects changes to the behavior it protects* (`**/*.test.ts`): S2 includes a negative control confirming that removing `/dev/ptmx` from the profile reproduces `EPERM`, and S3 includes negative controls for external `/dev/ttysNNN` and forbidden file writes.
	- *Planned acceptance scenarios cover every requirement and pass real tests* (`**`): Every quoted requirement maps to S1 through S5 with runnable assertions and a recorded pre-implementation baseline.
5. **Reopen a closed view with stale cached data:** Not applicable because this change touches no React Query cache or UI view.
6. **One month of data (300 finished Workers, 30,000 messages, 50,000 step logs):** Not applicable because `readonlySeatbeltDeviceRules()` emits a constant 4-line array independent of ledger size.
7. **Corrupt formats, half-written records, older-version data, and abnormal vendor CLI events:** Covered in S1 and S3 by validating that malformed or adversarial paths (`dataDir`, secret globs, external `/dev/ttysNNN`, `/dev/tty.*`) cannot bypass the Seatbelt rule order.
8. **All registered vendors and prompt-cache impact:** Covered in S4 across all eight vendors. This change modifies zero system prompts, zero tool lists, zero MCP definitions, and zero message prefixes, so `TokenUsage.cacheRead` is unaffected across every vendor.
9. **macOS, Windows, and Linux:** Covered in S2, S3 (macOS), and S5 (Linux and Windows).
10. **Wide and narrow desktop layouts, touch mobile, Feishu, `hub` CLI, and multi-computer mesh:** `hub` CLI execution (`hub status`) inside read-only `agy` is directly covered in real-environment verification; web layouts, touch mobile, Feishu, and mesh are unchanged by macOS Seatbelt device rules.

### Real-environment acceptance plan

- **macOS real `sandbox-exec` verification (Step 2 and real-environment review):** Run `pnpm exec vitest run src/daemon/driver/readonly-pty.acceptance.test.ts src/daemon/driver/write-scope.test.ts src/shared/write-scope.test.ts` outside a nested macOS sandbox (on the unsandboxed macOS host or macOS CI runner) so `canRunSandboxExec` is `true` and every real `sandbox-exec` assertion executes rather than skipping.
- **Real read-only `agy` executing `hub status` (Step 2 and real-environment review):** Start an isolated Bellwood daemon in a temporary `AGENT_HUB_HOME`, open a read-only `agy` side chat (or read-only `agy` Worker) against a temporary project directory, run two consecutive turns invoking `run_command` with `hub status` (and `hub graph list`), and record a Playwright screenshot sequence or video plus daemon logs proving `hub status` exits 0 without `failed to create PTY: operation not permitted`, while a write attempt inside the project directory is blocked with `EPERM`.
- **Prompt-cache hard gate:** Zero session prompt, message, tool, or MCP changes; no prompt-cache regression is possible.
- **Linux and Windows real OS sandboxes:** Verified by cloud CI (`ubuntu-latest` running `readonly-pty.acceptance.test.ts` and `write-scope.linux.test.ts`, and `windows.yml` running Windows sandbox tests). Live Win11 24H2+ MXC ConPTY verification on a macOS workstation is recorded as `not verified` locally (covered by Windows CI when available).

### Commands and visual checks

- Automated tests:
	- `pnpm typecheck`
	- `pnpm lint`
	- `pnpm exec vitest run src/daemon/driver/readonly-pty.acceptance.test.ts src/daemon/driver/write-scope.test.ts src/shared/write-scope.test.ts src/docs-guard.test.ts src/code-hygiene.test.ts`
	- `pnpm test:related` and `pnpm verify` before final push in Step 2.
- Cloud CI: wait for macOS, Linux, and Windows PR checks via `node scripts/wait-checks.ts <PR>` whenever nested `sandbox-exec` causes local skips in `pnpm test:related`.
- Visual evidence (real-environment review): Playwright start-to-finish screenshot sequence or MP4 recording of a read-only `agy` side chat in an isolated temporary Bellwood instance successfully running `hub status` via `run_command`.
