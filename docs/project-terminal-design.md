# On-demand project terminal

> Snapshot: 2026-11-30 (commit `e923808a`)

Bellwood keeps the workbench calm by putting conversation first and hiding tooling until it is needed. This plan adds a single on-demand interactive terminal per project, summoned from one quiet icon in the conversation header and hosted in a warm-paper floating sheet (`DialogContent`), backed by a platform-isolated PTY driver with zero orphan processes across macOS, Windows, and Linux.

## Plan review and decisions

### Files to review

- [docs/project-terminal-design.md](project-terminal-design.md): Full design plan covering first-principles critique, reference designs, candidate trade-offs, performance caps, cross-platform unification, and verification.
- [docs/ui-standard.md](ui-standard.md) sections 8 and 27: Conversation header terminal trigger rules, warm-paper terminal palette with WCAG AA contrast guarantees, floating sheet geometry, exited/error strip, and mobile touch accessory bar.
- [docs/README.md](README.md): Indexes this design document.
- [src/shared/terminal.ts](../src/shared/terminal.ts): Shared terminal domain types, discriminated WebSocket client/server frame unions, shell status transitions, and frame/dimension validation contracts.
- [src/shared/limits.ts](../src/shared/limits.ts) and [src/web/limits.ts](../src/web/limits.ts): Bounded concurrency, scrollback ring buffer, idle TTL, backpressure, resize clamps, and desktop sheet dimensions.
- [src/shared/api.ts](../src/shared/api.ts) and [src/shared/index.ts](../src/shared/index.ts): Terminal HTTP and WebSocket paths (`API_PATHS.pmTerminals`, `API_PATHS.terminal`, `API_PATHS.terminalWs`) and shared exports.
- [src/daemon/platform/pty.ts](../src/daemon/platform/pty.ts), [src/daemon/platform/process-tag.ts](../src/daemon/platform/process-tag.ts), and [src/daemon/platform/index.ts](../src/daemon/platform/index.ts): Cross-platform interactive shell resolution, PTY driver abstraction, and `makeTerminalOwnerTag` (`term<id>:<nonce>`).
- [src/daemon/terminal/manager.ts](../src/daemon/terminal/manager.ts) and [src/daemon/terminal/manager.test.ts](../src/daemon/terminal/manager.test.ts): Daemon terminal lifecycle manager (per-PM singleton, daemon-wide cap, UTF-8 ring buffer replay, backpressure pause/resume, idle TTL, `ProcessLedger` and tagged-grandchild reaping) and runnable acceptance tests.
- [src/daemon/ui-server/routes-terminals.ts](../src/daemon/ui-server/routes-terminals.ts) and [src/daemon/ui-server/routes-terminals.test.ts](../src/daemon/ui-server/routes-terminals.test.ts): Authenticated HTTP and WebSocket routes, CWD validation strictly against the PM's attached project folders, session revocation socket tracking, mesh proxy support, and runnable acceptance tests.
- [src/web/terminal-model.ts](../src/web/terminal-model.ts), [src/web/terminal-model.test.ts](../src/web/terminal-model.test.ts), [src/web/components/ProjectTerminalDialog.tsx](../src/web/components/ProjectTerminalDialog.tsx), and [src/web/terminal.test.tsx](../src/web/terminal.test.tsx): Pure client state machine, warm-paper ANSI theme definition, lazy-loaded floating terminal sheet component, and runnable UI acceptance tests.

### Project Manager plan review

Before implementation begins, confirm all five checks:

1. Every quoted user sentence in Section 1 maps to concrete acceptance scenarios in Section 8 (`T1` through `T12`).
2. Section 8 covers all nine verification categories from `docs/plan-standard.md` and addresses every matching `REVIEW.md` rule from `origin/main` item by item.
3. Section 3 compares genuinely distinct structures for both UI presentation (bottom IDE dock, `WorkPanel` tab extension, floating `DialogContent` sheet) and backend execution (pipe-only runner, raw `node-pty`, platform-isolated `PtyDriver` backed by `@lydell/node-pty`).
4. Rejecting `WorkPanel` extension cites exact source locations (`src/web/components/WorkPanel.tsx:45-57`, `src/web/limits.ts:14`, `src/web/side-panel.ts:6`) and the concrete invariants it would break.
5. Terminal lifecycle states (`starting`, `running`, `exited`), frame unions (`TerminalClientFrame`, `TerminalServerFrame`), and error codes are enforced at TypeScript boundaries with one shared lifecycle owner (`TerminalManager`).

### Decisions needed

User approval is required on the four user-visible behavior and interface choices below. Six 2x prototype screenshots rendered in real Chromium accompany the Worker handoff report for review:

1. **Quiet conversation header entry (see `01-desktop-resting.png` and `02-desktop-entry-hover.png`).**
   - **Recommended:** Place one monochrome `>_` (`Terminal`) ghost icon button (`32px`) beside the work-panel toggle on the right of the conversation header, plus a `Ctrl+\`` keyboard toggle. Render it only for unarchived PMs that have at least one attached project folder; hide it completely on `#/router` and on folderless PMs. Show an `8px` green status dot on the icon only while a shell stays alive in the background.
   - **Alternative:** Place the entry inside the `Info` tab's `Folders` page (adds two clicks every time and hides running status).

2. **Warm-paper floating sheet instead of an IDE bottom dock (see `03-desktop-terminal-active.png` and `06-mobile-terminal-390x844.png`).**
   - **Recommended:** Open the terminal in a centered floating `DialogContent` sheet (`57.5rem` wide by `35rem` tall, clamped to `92vw` by `72dvh`) on desktop and a `fullScreen` `DialogContent` with a single-row touch accessory bar (`Ctrl+C`, `Tab`, `Esc`, `↑`, `↓`, `Clear`) on touch phones (`390x844`). Render the canvas on Bellwood's warm paper (`--panel`, `#f7f4ed`) with warm ink (`#1c1917`) and WCAG AA >= 4.5:1 ANSI colors (`minimumContrastRatio: 4.5`), keeping `0px` resting footprint and preserving `machine:composer-row` alignment.
   - **Alternative:** A dark-background bottom dock inside the chat column (turns the workbench into an IDE, breaks side-by-side composer row alignment, and crushes the message list at the `560px` minimum window height).

3. **Hide-keeps-alive vs explicit `End`, with restrained concurrency caps (see `04-desktop-terminal-exited-error.png` and `05-desktop-quota-popover.png`).**
   - **Recommended:** Closing the sheet (`X`, outside click, or `Ctrl+\``) hides the terminal while keeping the running shell alive for `15` minutes of idle detachment (`TERMINAL_IDLE_TTL_MS`), so glancing at a PM message never kills a build or `cd` directory. Clicking `End` (or typing `exit`) terminates the process tree at once. Cap at `1` terminal per PM (no multi-tab sprawl) and `4` concurrent terminals per computer. Inside the canvas, `Escape` passes through to the shell (`\x1b`) instead of closing the sheet.
   - **Alternative:** Kill the shell immediately whenever the sheet closes (breaks checking chat mid-command).

4. **Remote computer support over the existing trusted mesh.**
   - **Recommended:** Allow opening a project's terminal on an online trusted remote computer by proxying its WebSocket over the existing mTLS mesh link (`/d/:device/api/terminals/:id/ws`). Disable the trigger when the remote computer is offline.
   - **Alternative:** Restrict terminals to the local computer only.

## For Workers and reviewers

### 1. User goal

> 「我觉得有几个问题可以优化的，各种文件的浏览不方便，终端命令还要切出去运行，放到聊天框里面的图无法预览」「总体要极为克制，绝对不能做成ide，只在有必要的时候出现作为备选项，绝对不影响主线，绝对符合现在风格并且极为美观大方好用，按照流程出图」

This plan addresses the terminal half of that request: running interactive shell commands inside a project's folder without switching out of Bellwood. The terminal must stay invisible at rest, never turn the workbench into an IDE, match Bellwood's warm wood-and-paper design system, and leave zero orphan processes across macOS, Windows, and Linux.

### 2. Current state and history

#### Design history

Bellwood was built around a three-column conversational workbench: a left wood rail (`AppRail`), a year-ring project manager list (`ProjectList`), a white conversation sheet (`Conversation`), and an optional right work sheet (`WorkPanel`) for Task Graphs, Workers, and PM settings. The original premise assumed that only agents run shell commands (through vendor CLIs, `SetupRunner` for worktree setup commands, and `WatchRunner` for condition probes), while humans switch to an external terminal emulator whenever they need to inspect git state, run tests, or interact with local tools.

Later changes strengthened the shell geometry and process lifecycle:

- PR #439 and `docs/work-panel-design.md` unified the right side into `WorkPanel` (`Active`, `Completed`, `Info`, and Worker detail) and locked the `machine:composer-row` invariant so the chat composer and Worker composer share one level bottom edge.
- PR #538 (`docs/desktop-shell-squeeze-design.md`) locked always-side-by-side desktop panes with a `960x560` native minimum window size and touch-only mobile shell switching.
- `docs/router-topbar-design.md` added the centered translucent `RouterTopBar` in the `40px` wood top bar and established the pattern of summoning a quiet overlay on demand without disrupting the active conversation.
- `docs/probe-teardown-cleanup-design.md` and `docs/resource-lifecycle-design.md` introduced `ProcessLedger.shutdown()`, `ENV_SESSION_OWNER_TAG` (`s<id>:<nonce>` and `watch<id>:<nonce>`), and `SessionProcessReaper` so daemon crashes and shutdowns leave zero orphan children.

The existing codebase is clean and well-factored, not a patch stack. However, three existing assumptions must be extended cleanly rather than bypassed:

1. `src/daemon/peers/routes.ts:217-231` registers a WebSocket proxy route only for `/d/:id/api/ws`, so any new device-scoped WebSocket endpoint would fall into `proxyHttp` and fail to upgrade.
2. `src/daemon/platform/process-tag.ts:73-95` and `src/daemon/resources/session-processes.ts:58-99` recognize only `s<id>:<nonce>` (agent sessions) and `watch<id>:<nonce>` (watches) tags.
3. `scripts/stage-runtime-common.ts:261-263` and `:396` assemble desktop installers using `pnpm install --frozen-lockfile --ignore-scripts` and explicitly delete transitive `node-pty` directories pulled in by `@microsoft/mxc-sdk`.

#### Core concepts

- **Project folder authority:** `project_folders` in SQLite (owned by `Ledger`) holds each PM project's attached local directories (`is_main`, `removed_at`). No client-supplied filesystem path is ever trusted for execution.
- **UI authentication and socket revocation:** `src/daemon/ui-server/entry.ts:103-138` enforces `Host`, `Origin`, and `HttpOnly; SameSite=Strict` cookie auth for local loopback requests (including WebSocket upgrades) and mTLS certificate + trust-table auth for mesh peers. `src/daemon/ui-server/context.ts:94-100` and `:125-135` (`trackSocket`, `closeSockets`) own immediate WebSocket termination when a browser session is revoked or logged out.
- **Process tracking and reaping:** `ProcessLedger` (`src/daemon/process-ledger.ts:102-250`) records `(pid, startTime, purpose, ownsGroup)` atomically on disk and runs `reapStale()` at daemon startup and `shutdown()` at daemon exit. `SessionProcessReaper` (`src/daemon/resources/session-processes.ts:61-108`) scans `ENV_SESSION_OWNER_TAG` across macOS `ps eww` and Linux `/proc/<pid>/environ` (while Windows relies on Job Objects and `killWin32ProcessTree`).
- **Missing concept:** Bellwood has no `TerminalSession` domain model, no `TerminalManager` daemon service, and no platform-isolated interactive `PtyDriver` boundary (`src/daemon/platform/pty.ts`).
- **Existing containers with overlapping lifecycles:** `DialogContent` (`src/web/ui/dialog.tsx:29-124`) hosts transient on-demand overlays (`FilePreview`, `TaskGraphDialog`) on desktop and `fullScreen` sheets on mobile, and is already recognized by `Composer.tsx`'s `OPEN_OVERLAY_SELECTOR` (`src/web/components/Composer.tsx:21-27`) and `test/ui-polish/in-page.ts:236-237`. `WorkPanel` (`src/web/components/WorkPanel.tsx:123-141`) hosts persistent agent-progress tabs.

#### Verified evidence

- `[Measured]` `Conversation.tsx:140-176` renders the `44px` (`h-11`) conversation header with the PM avatar button on the left and `{toolbar}` on the right. `App.tsx:258-260` currently passes only `<WorkPanelToggle />` as `toolbar`. Verified by reading `src/web/components/Conversation.tsx` and `src/web/App.tsx`.
- `[Measured]` `WorkPanel.tsx:45-57` renders three tabs (`Active`, `Completed`, `Info`) inside a sheet with `SHELL_PANEL_REM = { min: 18, default: 28, max: 50 }` (`src/web/limits.ts:14`) and `workPanelOf` remembers `Active` or `Completed` globally in `localStorage` (`src/web/side-panel.ts:6-26`, `src/web/shell-model.ts:67-84`). Verified by reading source files.
- `[Measured]` `DESKTOP_WINDOW_MIN_PX` is `{ width: 960, height: 560 }` (`src/web/limits.ts:21`) and `machine:composer-row` (`docs/ui-standard.md` Section 7) asserts that the conversation composer and open Worker composer match in top, bottom, and height within `0.5px`. Verified by reading `src/web/limits.ts` and `docs/ui-standard.md`.
- `[Measured]` `node-pty@1.1.0` (currently present transitively via `@microsoft/mxc-sdk@1.0.1` in `pnpm-lock.yaml:5116`) ships prebuilds only for `darwin-arm64`, `darwin-x64`, `win32-arm64`, and `win32-x64`, with zero Linux prebuilds, non-executable `spawn-helper` (`-rw-r--r--`) on `darwin-arm64`, and `58 MB` of files including `.pdb` symbols and legacy `winpty` on `win32-x64`. Verified with `ls -la` on `node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/prebuilds/`.
- `[Measured]` `scripts/stage-runtime-common.ts:261-263` and `:396` install staged desktop dependencies with `--ignore-scripts` and delete `node-pty/{deps,src,prebuilds}`. `scripts/build-mac-app.sh:201` already signs all staged executables (`-perm -u+x`), `*.node`, and `*.dylib` files before bundle signing. Verified by reading packaging scripts.
- `[Measured]` `src/daemon/peers/routes.ts:217-231` proxies WebSocket upgrades only for `/d/:id${API_PATHS.ws}` (`/d/:id/api/ws`). `src/shared/api.ts:472` lists `ENTRY_ONLY_API_PREFIXES`, which excludes device-scoped APIs from mesh blocking. Verified by reading `src/daemon/peers/routes.ts`, `src/daemon/ui-server/entry.ts:52`, and `src/shared/api.ts`.
- `[Measured]` `src/daemon/daemon.ts:251-325` runs teardown sequentially, closing UI server (`ui.close()`) at line 302 and draining `processLedger.shutdown()` at line 321 before closing SQLite at line 322. Verified by reading `src/daemon/daemon.ts`.
- `[Measured]` Contrast calculation against `--panel` (`#f7f4ed`) using the WCAG 2.1 relative luminance formula confirms all 18 warm-paper ANSI colors pass AA: foreground `#1c1917` (`15.92:1`), cursor `#4a2e00` (`11.37:1`), brightBlack `#6b635b` (`5.37:1`), red `#b91c1c` (`5.89:1`), brightRed `#c4281c` (`5.21:1`), green `#15733a` (`5.39:1`), brightGreen `#15803d` (`4.57:1`), yellow `#8a5200` (`5.82:1`), brightYellow `#945700` (`5.28:1`), blue `#1d5bbf` (`5.79:1`), brightBlue `#2563eb` (`4.71:1`), magenta `#7e22ce` (`6.36:1`), brightMagenta `#8b2fc9` (`5.71:1`), cyan `#0e7474` (`5.07:1`), brightCyan `#0f766e` (`4.98:1`), white `#5c544d` (`6.75:1`), brightWhite `#4a423b` (`8.96:1`). Measured via Node script against `src/web/styles.css` hex values.

### 3. Reference designs and approach comparison

#### Mature reference products

1. **Visual Studio Code Integrated Terminal and xterm.js** ([VS Code Terminal Basics](https://code.visualstudio.com/docs/terminal/basics), [xterm.js](https://github.com/xtermjs/xterm.js)): Pairs `@xterm/xterm` + `@xterm/addon-fit` on the client with a real PTY host, resize synchronization, flow control (`pause`/`resume`), and `minimumContrastRatio: 4.5` for light themes. Bellwood adopts the PTY + xterm engine and contrast floor while explicitly rejecting VS Code's permanent bottom dock, split-pane tabs, and IDE status bar.
2. **JupyterLab and GitHub Codespaces Web Terminals** ([JupyterLab Terminal docs](https://jupyterlab.readthedocs.io/en/stable/user/terminal.html), [GitHub Codespaces](https://docs.github.com/en/codespaces)): Stream a real server-side shell over an authenticated WebSocket with bounded scrollback replay on reconnect and explicit session kill versus view hide.
3. **Linear and Raycast On-Demand Utility Overlays** ([Linear Method](https://linear.app/method), [Raycast](https://www.raycast.com/)): Keep the primary workspace completely free of resting utility chrome, summoning focused tools in a calm floating sheet via a single shortcut or subtle icon and disappearing without residue on dismiss.

#### UI container candidates

| Candidate | Structure | Main-line impact at rest | Terminal usability (cols x rows) | Mobile `390x844` story | Verdict |
| --- | --- | --- | --- | --- | --- |
| U1. Bottom dock inside `.chat-main` | Vertical `PaneGroup` split under `Conversation` composer | Adds IDE chrome/resize seam, breaks `machine:composer-row`, and crushes chat on `560px` tall windows | Wide, but only 8 to 12 rows tall on `560px` windows | Crushed by virtual keyboard; unusable | Rejected |
| U2. Extend `WorkPanel` with a 4th `Terminal` tab | Add `"terminal"` to `WorkPanelTab` in `src/web/work-panel-model.ts` | Pollutes every WorkPanel header (even folderless PMs); hides `Active` graphs and `Worker` detail while running commands | Narrow `18rem` to `28rem` column (~36 to 55 cols) wraps `git diff` and test output unreadably | Full-page tab, but competes with `Active`/`Completed`/`Info` navigation | Rejected (breaks invariants below) |
| U3. On-demand floating `DialogContent` sheet + quiet header `>_` button (day-one design) | Single monochrome `>_` button in `Conversation` header opens a `57.5rem x 35rem` warm-paper `DialogContent` (`fullScreen` + touch key bar on mobile) | `0px` layout impact at rest; hidden on Router and folderless PMs; preserves `machine:composer-row` and `WorkPanel` | ~96 to 110 cols x 24 to 28 rows; comfortable for `git diff`, tests, and interactive CLIs | Native `DialogContent fullScreen` with `44px` touch keys (`Ctrl+C`, `Tab`, `Esc`, `↑`, `↓`, `Clear`) | **Recommended** |

#### Rejecting `WorkPanel` extension (source evidence)

Extending `WorkPanel` (`src/web/components/WorkPanel.tsx:45-57`, `src/web/side-panel.ts:6-26`) is rejected because it breaks three concrete invariants:

1. **Header and column width invariant (`src/web/limits.ts:14`, `src/web/components/WorkPanel.tsx:45-57`).** `WorkPanel` shrinks to `18rem` (`288px` at Compact) where `Active N`, `Completed N`, `Info`, and `Close` already require reduced header gaps below `22rem` (`docs/ui-standard.md` Section 12). A fourth tab overflows narrow headers and yields ~36 monospace columns, breaking normal CLI output.
2. **Global remembered tab and auto-open invariant (`src/web/side-panel.ts:6-26`, `src/web/shell-model.ts:67-84`).** `WorkPanel` persists the selected tab in `localStorage` across conversations and auto-opens when a Task Graph needs user input. A terminal is a transient, project-scoped OS process that must never carry across conversations or auto-open on navigation.
3. **Simultaneous observation invariant (`src/web/App.tsx:224-230`).** `WorkPanel` shows `Active` graphs and `Worker` detail. Making the terminal mutually exclusive with `WorkPanel` prevents a user from keeping an eye on agent progress while opening a quick shell.

Instead, we **extend existing concepts** where invariants align:

- **UI shell:** Reuse `DialogContent` (`src/web/ui/dialog.tsx:29-124`, desktop modal sheet and mobile `fullScreen`), `Select variant="plain"` (multi-folder selector only when a project has `>= 2` folders), `.info-action` / `.info-action-danger` header actions, and the `WorkPanelToggle` `8px` green dot halo recipe (`src/web/components/WorkPanel.tsx:167-171`).
- **Process lifecycle:** Extend `ProcessLedger.track()` (`src/daemon/process-ledger.ts:44`), `process-tag.ts` (`makeTerminalOwnerTag` alongside `makeSessionOwnerTag` and `makeWatchOwnerTag`), and `SessionProcessReaper.listEnded()` (`src/daemon/resources/session-processes.ts:80-100`).
- **Mesh transport:** Extend `peers/routes.ts` (`proxyWebSocket` + `trackSocket`) to forward `/d/:id/api/terminals/:terminalId/ws`.

#### Backend PTY and packaging candidates

| Candidate | Engine | Real TTY (`isatty`, Ctrl+C, colors, `vim`) | macOS + Windows + Linux packaging (`--ignore-scripts`) | Zero-orphan teardown | Verdict |
| --- | --- | --- | --- | --- | --- |
| B1. Pipe-only command runner (`spawnOwnedProcess`) | Reuse `src/daemon/setup/setup.ts` | No: no `cd` persistence without emulation, no colors/pagers, no `Ctrl+C` job control, no interactive CLIs | Works with zero new deps | Already uses `ProcessLedger` and Job Objects | Rejected (fails usability) |
| B2. `microsoft/node-pty` direct dependency | `node-pty@1.1.0` | Yes | Broken on Linux (no prebuilds, needs C++ toolchain) and broken under `--ignore-scripts` on macOS (`spawn-helper` lacks `+x`); adds 58 MB on Windows | Needs custom `ProcessLedger` + tag wrapper | Rejected |
| B3. Platform-isolated `PtyDriver` (`src/daemon/platform/pty.ts`) backed by `@lydell/node-pty` + lazy `@xterm/xterm` (day-one design) | Prebuilt `optionalDependencies` for all 6 OS/arch targets (`darwin/linux/win32` x `x64/arm64`) behind Bellwood's own `PtyDriver` interface | Full real PTY across macOS (`forkpty`), Linux (`forkpty`), and Windows (`ConPTY`) | Works with `pnpm install --ignore-scripts`; `stage-runtime-common.ts` keeps only the target `@lydell/node-pty-*` package; `build-mac-app.sh` already signs `*.node` and executable helpers | Adapts PTY PID into `ProcessLedger.track(..., { detached: true })`, injects `ENV_SESSION_OWNER_TAG=term<id>:<nonce>`, reaps process groups on exit/shutdown/restart | **Recommended** |

#### Model boundaries

- `TerminalSessionStatus` is a closed union: `"starting" | "running" | "exited"`. Transitions are enforced strictly inside `TerminalManager` (`starting -> running -> exited`, or `starting -> exited` on spawn failure).
- WebSocket wire traffic uses explicit discriminated unions (`TerminalClientFrame`: `input | resize | ping`, `TerminalServerFrame`: `ready | output | exited | error | pong`) parsed and validated by pure functions in `src/shared/terminal.ts`.
- Third-party `@lydell/node-pty` types stay private inside `src/daemon/platform/pty.ts`; third-party `@xterm/xterm` types stay private inside `src/web/components/ProjectTerminalDialog.tsx` (loaded lazily via dynamic `import()` so users who never open the terminal download zero terminal-emulator JS).

#### Design red flags screening

- **Shallow module:** Avoided. `TerminalManager` concentrates concurrency admission, folder-to-CWD resolution, UTF-8 ring-buffer replay, flow-control backpressure, idle TTL, and process-tree cleanup behind four methods (`open`, `get`, `attach`, `close`/`shutdown`).
- **Information leakage:** Avoided. Neither `@lydell/node-pty` nor raw `ws.WebSocket` types leak into `src/shared/terminal.ts` or `TerminalManager`'s domain interface.
- **Temporal decomposition:** Avoided. `TerminalManager` owns a session's full lifecycle from open through resize/replay to teardown instead of splitting start, stream, and reap across separate stateful maps.
- **Pass-through method:** Avoided. `routes-terminals.ts` handles HTTP/WS auth, Zod validation, and socket tracking, then calls `TerminalManager` directly without intermediary wrapper classes.
- **Split ownership:** Avoided. `TerminalManager` is the sole authority for active/exited terminal sessions on the daemon; the web store (`src/web/terminal-model.ts`) mirrors daemon state keyed strictly by server-issued `terminalId` and never invents local session IDs.
- **Two ways to do one task:** Avoided. One trigger in the conversation header (plus `Ctrl+\`` calling the same handler) opens the single floating sheet; no duplicate terminal tab in `WorkPanel` or hidden entry in `Info`.
- **Importable internals:** Avoided. Internal ring-buffer, timer, and PTY adapter details remain unexported inside `src/daemon/terminal/manager.ts` and `src/daemon/platform/pty.ts`.
- **Hand-synced list:** Avoided. Terminal error codes live in `src/shared/errors.ts`, limits live in `src/shared/limits.ts` and `src/web/limits.ts`, and API routes derive from `API_PATHS` in `src/shared/api.ts`.

### 4. Performance and bounds

1. **Invalidation.** Active terminal metadata is held in memory by `TerminalManager` keyed by `terminalId` and indexed by `pmId` (1 per PM). When a PM is archived, its project folder is removed, the user clicks `End`, the shell exits and passes `TERMINAL_EXIT_RETAIN_MS`, or the daemon shuts down, the entry is evicted immediately. Failed spawn attempts are never cached. On the client, `ProjectTerminalDialog` is lazy-loaded only on first open and tears down its `@xterm/xterm` instance on close while keeping only lightweight summary metadata (`terminalId`, `status`, `folderId`) so the header green dot stays accurate.
2. **Upper bounds.** Sized for one month of continuous use (300 finished Workers, 30,000 messages, 50,000 step logs): terminal sessions are transient and never persisted to SQLite, so zero database growth occurs over a month. Worst-case daemon RAM across all active and retained exited terminals is strictly bounded below `1.5 MB` (`4 active x 128 KB + 8 retained exited x 128 KB = 1,536 KB`). WebSocket backpressure pauses PTY reads above `TERMINAL_WS_BACKPRESSURE_MAX_BYTES` (`2 MB`) and resumes on drain so runaway output (`yes`) cannot OOM the daemon or starve the main chat WebSocket.
3. **Stable front-end references.** Terminal open state and the lightweight per-PM running status map live in an isolated Zustand store (`src/web/terminal-model.ts`), and `Conversation`'s header toolbar reads a primitive boolean (`terminalRunning`) for the active PM only. Opening, typing in, streaming output to, or closing the terminal triggers zero re-renders in `ProjectList`, `MessageList`, `DraftComposer`, or `WorkPanel`.
4. **Measured verification.** Implementation measures initial web bundle diff (confirming `@xterm/xterm` splits into an async chunk with `0 KB` added to the initial entry chunk), verifies zero `MessageList`/`DraftComposer` re-renders during active terminal streaming (`src/web/streaming.test.tsx`), and runs `pnpm ui:polish` confirming `0` machine warnings across wide and narrow viewports.

| Constant | File | Value | Sizing rationale |
| --- | --- | --- | --- |
| `TERMINAL_MAX_PER_PM` | `src/shared/limits.ts` | `1` | Restrained single shell per PM; reopening reattaches instead of spawning tabs |
| `TERMINAL_MAX_CONCURRENT` | `src/shared/limits.ts` | `4` | Caps simultaneous PTY processes and file descriptors across the daemon |
| `TERMINAL_MAX_EXITED_RETAINED` | `src/shared/limits.ts` | `8` | Bounds retained exited scrollback entries awaiting user inspection |
| `TERMINAL_SCROLLBACK_MAX_BYTES` | `src/shared/limits.ts` | `128 * 1024` | UTF-8-safe ring buffer per session (~1,500 lines); worst-case total `<= 1.5 MB` |
| `TERMINAL_IDLE_TTL_MS` | `src/shared/limits.ts` | `15 * 60_000` | Auto-reaps detached hidden shells after 15 minutes of inactivity |
| `TERMINAL_EXIT_RETAIN_MS` | `src/shared/limits.ts` | `5 * 60_000` | Keeps exited status and final output inspectable for 5 minutes before GC |
| `TERMINAL_KILL_GRACE_MS` | `src/shared/limits.ts` | `2_000` | Graceful `SIGHUP`/`SIGTERM` window before `forceKillTree` escalation |
| `TERMINAL_WS_INPUT_MAX_BYTES` | `src/shared/limits.ts` | `64 * 1024` | Caps a single client paste/input WebSocket frame |
| `TERMINAL_WS_BACKPRESSURE_MAX_BYTES` | `src/shared/limits.ts` | `2 * 1024 * 1024` | Pauses PTY reads when client/relay socket buffer exceeds 2 MB |
| `TERMINAL_COLS_MIN` / `TERMINAL_COLS_MAX` | `src/shared/limits.ts` | `20` / `400` | Prevents invalid zero or huge column resize ioctls |
| `TERMINAL_ROWS_MIN` / `TERMINAL_ROWS_MAX` | `src/shared/limits.ts` | `5` / `150` | Prevents invalid zero or huge row resize ioctls |
| `TERMINAL_XTERM_SCROLLBACK_LINES` | `src/web/limits.ts` | `2_000` | Caps client-side xterm.js scrollback memory |
| `TERMINAL_SHEET_MAX_WIDTH_REM` | `src/web/limits.ts` | `57.5` | `920px` at Compact (`16px` root), scaling with interface scale |
| `TERMINAL_SHEET_HEIGHT_REM` | `src/web/limits.ts` | `35` | `560px` at Compact, further clamped to `72dvh` on shorter windows |

### 5. Cross-vendor and cross-platform unification

- **Vendors (`src/shared/vendors.ts`).** The project terminal is strictly a human workbench tool. It never injects content into agent prompts, never modifies `src/daemon/prompt.ts` or any `src/vendors/*` module, and never touches tool or MCP definitions. All eight registered vendors continue unchanged, prompt caching (`TokenUsage.cacheRead`) is completely unaffected, and a future vendor implements nothing for this feature.
- **Platforms (`macOS`, `Windows`, `Linux` via `src/daemon/platform/index.ts`).** All OS branching stays inside `src/daemon/platform/pty.ts` and `src/daemon/platform/process-tag.ts`:
  - **Shell selection (`resolveInteractiveShell`):** macOS uses `env.SHELL` or `/bin/zsh` (fallback `/bin/sh`) with `-l`; Linux uses `env.SHELL` or `/bin/bash` (fallback `/bin/sh`); Windows prefers PowerShell 7 (`pwsh.exe`), then Windows PowerShell (`powershell.exe`), then `ComSpec` (`cmd.exe`) with interactive flags (not `-NonInteractive`).
  - **Environment hygiene (`buildTerminalEnv`):** Preserves the user's normal shell environment (`PATH`, `HOME`, `LANG`, SSH/git tools), sets `TERM=xterm-256color` and `COLORTERM=truecolor`, strips Bellwood daemon internals (`HUB_*`, `AGENT_HUB_*`), and injects `ENV_SESSION_OWNER_TAG=term<id>:<nonce>`.
  - **Packaging:** Step 2 adds `@lydell/node-pty`, `@xterm/xterm`, and `@xterm/addon-fit` to `package.json` and `docs/dependencies.md`, updates `pruneStagedNodeModules()` in `scripts/stage-runtime-common.ts` to keep only the target OS/arch `@lydell/node-pty-*` prebuild (pruning unused platform packages and any `.pdb` symbols), and verifies `scripts/build-mac-app.sh` signs the staged `.node` and executable helper binaries.

### 6. Deletions

Deleted or replaced in the implementation PR so old and new paths never coexist:

- Hardcoded single-path WebSocket proxy registration (`/d/:id${API_PATHS.ws}` only) in `src/daemon/peers/routes.ts:218`, replaced by a shared proxy WebSocket helper covering both `/d/:id${API_PATHS.ws}` and `/d/:id/api/terminals/:terminalId/ws`.
- Blind deletion of all `node-pty` prebuilds in `scripts/stage-runtime-common.ts:261-263`, replaced by target-OS pruning for `@lydell/node-pty-*` (matching the existing `@koromix/koffi-*` pattern at lines 277-285).
- Outdated single-button conversation header description in `docs/ui-standard.md` Section 8 (updated in this planning PR).

### 7. Skeleton files

- `docs/project-terminal-design.md`: This design plan.
- `docs/ui-standard.md`: Updates Section 8 (conversation header toolbar) and adds Section 27 (on-demand project terminal palette, geometry, controls, error bar, and touch accessory strip).
- `docs/README.md`: Indexes `docs/project-terminal-design.md`.
- `src/shared/terminal.ts`: Shared terminal types (`TerminalId`, `TerminalSessionStatus`, `TerminalSessionSummary`, `TerminalClientFrame`, `TerminalServerFrame`), dimension clamp, and frame parser/serializer contracts.
- `src/shared/limits.ts`: Adds backend and cross-layer `TERMINAL_*` bounds from Section 4.
- `src/shared/api.ts`: Adds `API_PATHS.pmTerminals`, `API_PATHS.terminal`, `API_PATHS.terminalWs`, and HTTP request/response types.
- `src/shared/index.ts`: Re-exports `./terminal.ts`.
- `src/web/limits.ts`: Adds `TERMINAL_XTERM_SCROLLBACK_LINES`, `TERMINAL_SHEET_MAX_WIDTH_REM`, and `TERMINAL_SHEET_HEIGHT_REM`.
- `src/daemon/platform/process-tag.ts`: Adds `makeTerminalOwnerTag(terminalId, nonce, parentTag?)` matching `s<id>:<nonce>` and `watch<id>:<nonce>`.
- `src/daemon/platform/pty.ts`: Platform-neutral `PtyProcess` and `PtyDriver` interfaces plus `resolveInteractiveShell`, `buildTerminalEnv`, and `createDefaultPtyDriver` contracts.
- `src/daemon/platform/index.ts`: Re-exports `makeTerminalOwnerTag` and `./pty.ts`.
- `src/daemon/terminal/manager.ts`: `TerminalManager` contract owning per-PM singleton sessions, daemon concurrency limits, UTF-8 ring buffer replay, backpressure, idle TTL, and zero-orphan shutdown.
- `src/daemon/ui-server/routes-terminals.ts`: Fastify HTTP (`GET/POST /api/pms/:id/terminals`, `DELETE /api/terminals/:id`) and WebSocket (`/api/terminals/:id/ws`) route registration contract.
- `src/web/terminal-model.ts`: Warm-paper WCAG AA terminal theme constants (`TERMINAL_WARM_THEME`), pure client state reducer, folder-eligibility selector, and keyboard shortcut policy.
- `src/web/components/ProjectTerminalDialog.tsx`: Floating on-demand terminal dialog component contract (desktop modal sheet + mobile `fullScreen` with touch key bar).
- `src/daemon/terminal/manager.test.ts`: Runnable acceptance tests for `TerminalManager` lifecycle, concurrency, UTF-8 scrollback, backpressure, idle TTL, restart/shutdown reaping, and malformed input.
- `src/daemon/ui-server/routes-terminals.test.ts`: Runnable acceptance tests for auth, Origin/CSRF, session revocation, CWD folder boundary, archived PM rejection, and mesh proxy routing.
- `src/web/terminal-model.test.ts`: Runnable acceptance tests for theme contrast, eligibility, state transitions, and shortcut/Escape rules.
- `src/web/terminal.test.tsx`: Runnable UI acceptance tests for resting header, hover, active sheet, exited/error recovery, multi-folder picker, and `390x844` touch controls.

### 8. Verification plan

#### Acceptance scenarios

Every quoted user sentence, settled rule, and all nine required verification categories map to runnable tests below:

- **T1 (Resting restraint and eligibility, maps to "极度克制，绝不做成 IDE，只在有必要的时候出现").**
  - First: Open a PM with an attached folder, a folderless PM, an archived PM, and `#/router`.
  - Next: Inspect the conversation header and `WorkPanel`.
  - Expected: Only the active PM with folders shows the single quiet monochrome `>_` button beside `WorkPanelToggle`; `WorkPanel` keeps only `Active`, `Completed`, `Info`; no bottom dock or terminal chrome renders at rest.
- **T2 (Interactive session across two consecutive commands in one conversation; category: two consecutive turns in the same conversation).**
  - First: Click `>_` (or press `Ctrl+\``) on a project PM to open the terminal sheet.
  - Next: Run `cd subdir` in command 1, then hide the sheet (`X`), send a normal chat turn to the PM, reopen the terminal (`>_`), and run `pwd` in command 2.
  - Expected: Command 2 prints `.../subdir`, prior scrollback replays intact without mangled UTF-8, the header showed the `8px` green dot while hidden, and the PM chat turn succeeded without interference.
- **T3 (Daemon restart mid-session and zero-orphan cleanup; category: restart in the middle of the operation).**
  - First: Open a terminal and launch a long-running child process (and a detached grandchild inside the project folder).
  - Next: Shut down or crash-restart the daemon and start a fresh daemon against the same `AGENT_HUB_HOME`.
  - Expected: On clean shutdown, `TerminalManager.shutdown()` terminates the PTY and process group before `ProcessLedger.shutdown()` completes; on crash restart, `ProcessLedger.reapStale()` kills the recorded PID/group and `SessionProcessReaper` identifies any tagged survivor (`term<id>:<nonce>`), leaving zero orphan processes, while the browser shows a clean disconnected state with `Restart`.
- **T4 (PM archived or folder detached while terminal runs; category: state or configuration change while work waits).**
  - First: Open a running terminal bound to folder A of PM 1.
  - Next: Archive PM 1 (or detach folder A from the project) while the terminal is running or hidden.
  - Expected: `TerminalManager` terminates the terminal bound to that archived PM or removed folder, closes attached WebSockets with a clear reason, removes the green dot, and rejects new open requests with `conflict`.
- **T5 (Reopening a closed terminal view while refresh is in flight; category: reopening a closed view after cached data becomes stale).**
  - First: Hide a running terminal while the shell exits or produces new output in the background; hold the reopen `POST`/`GET` or WebSocket attach response open.
  - Next: Reopen the terminal sheet and let the response land.
  - Expected: The sheet shows a calm `Connecting…` state (never stale exited banners or duplicate scrollback), then replays the bounded daemon ring buffer cleanly once attached and renders the current status (`running` or `exited`).
- **T6 (One-month volume and runaway output backpressure; category: large data volume sized for one month of continuous use).**
  - First: Seed a daemon alongside one month of ledger data (300 finished Workers, 30,000 messages, 50,000 step logs) and open up to `TERMINAL_MAX_CONCURRENT` (`4`) terminals.
  - Next: Attempt to open a 5th terminal, and stream `> 1 MB` of rapid output on an active terminal with a slow WebSocket consumer.
  - Expected: The 5th terminal returns HTTP `429` (`busy`); the daemon ring buffer stays strictly `<= 128 KB` per terminal; PTY reads pause above `2 MB` `bufferedAmount` and resume on drain; SQLite adds zero terminal rows; `MessageList` and `DraftComposer` stay responsive with zero extra re-renders.
- **T7 (Malformed frames, bad dimensions, missing folders, and bad UTF-8; category: malformed or dirty data).**
  - First: Send malformed JSON, unknown frame types, oversized input (`> 64 KB`), negative or `99999` resize cols/rows, invalid `folderId` or raw path traversal payloads, and split multi-byte UTF-8 chunks across ring-buffer wrap boundaries.
  - Next: Observe daemon and client behavior.
  - Expected: Invalid HTTP payloads return `400`/`404` without spawning; resize values clamp to `[20..400] x [5..150]`; malformed WS frames emit a typed `error` frame without crashing the daemon; wrapped scrollback trims leading UTF-8 continuation bytes so no replacement garbage corrupts the replay.
- **T8 (Auth, CSRF, session revocation, and CWD boundary; category: existing rules or boundaries).**
  - First: Test local cookie auth, wrong `Origin` header, revoked browser session while a terminal WS is open, untrusted mesh peer, and crafted request attempting to specify a folder outside the PM's attached `project_folders`.
  - Next: Observe HTTP and WebSocket enforcement.
  - Expected: Wrong `Origin` gets `403 forbidden_origin`; unauthenticated requests get `401 unauthorized`; revoking the browser session immediately closes the terminal WebSocket (`1008`); untrusted mesh peers get `401 peer_unauthorized`; CWD always resolves strictly from the PM's `project_folders` rows.
- **T9 (Cross-vendor and prompt-cache preservation; category: cross-vendor coverage across all registered vendors).**
  - First: Verify every registered vendor in `src/shared/vendors.ts`.
  - Next: Confirm the terminal subsystem imports zero vendor modules and never modifies agent prompts, messages, tools, or MCP definitions.
  - Expected: Prompt caching (`TokenUsage.cacheRead`) is strictly unaffected across all 8 vendors (zero prompt/tool/MCP changes; no vendor-specific code path exists).
- **T10 (Cross-platform shell and packaging consistency; category: cross-platform coverage across macOS, Windows, and Linux).**
  - First: Run `resolveInteractiveShell`, `buildTerminalEnv`, `makeTerminalOwnerTag`, and PTY spawn/resize/teardown tests across platform specs (`darwin`, `linux`, `win32`).
  - Next: Verify `stage-runtime-common.ts` keeps only target `@lydell/node-pty-*` prebuilds under `--ignore-scripts` and `apps/windows` / `apps/macos` packaging succeeds.
  - Expected: Interactive shell resolution, resize, exit code propagation, and zero-orphan teardown hold across macOS, Windows, and Linux.
- **T11 (Multi-computer mesh, Feishu, `hub` CLI, and responsive viewports; category: cross-entry-point and layout coverage).**
  - First: Test wide desktop (`1440x900`), minimum desktop (`960x560`), all four UI scales (`Compact`, `Default`, `Large`, `XL`), mobile touch (`390x844`), and a remote mesh computer (`/d/:device/api/terminals/...`).
  - Next: Verify layout, touch targets, remote proxy streaming, and offline read-only gating.
  - Expected: Desktop keeps `0` `ui:polish` machine warnings and `QuotaPopover` does not collide with the header trigger; mobile renders `fullScreen` with `>= 44px` touch keys and zero horizontal overflow; remote mesh proxies interactively when online and disables cleanly when offline. Feishu and `hub` CLI do not host interactive terminals because Feishu cards are asynchronous chat surfaces and `hub` CLI already runs inside an agent shell.

#### Matching `REVIEW.md` rules from `origin/main`

Every rule in `git show origin/main:REVIEW.md` whose `Trigger:` matches a file in this plan is addressed below:

1. **`Child processes are tracked and gone before cleanup`** (`src/daemon/process-ledger.ts`, `src/daemon/driver/**`, `src/daemon/platform/**`): Every PTY process is registered via `trackChild(..., { detached: true })`; `TerminalManager.shutdown()` stops all PTYs and awaits exit before resolving, and runs before `processLedger.shutdown()` in `src/daemon/daemon.ts`.
2. **`Detached child processes and temp dirs stay inside the session boundary`** (`src/daemon/platform/process-tag.ts`, `src/daemon/resources/**`): Every terminal PTY inherits `ENV_SESSION_OWNER_TAG=term<id>:<nonce>` built via `makeTerminalOwnerTag` using the persisted daemon nonce, and `SessionProcessReaper.listEnded` recognizes `term<id>` tags while excluding live terminals.
3. **`Restart recovery finishes what the last run left`** (`src/daemon/daemon.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/process-ledger.ts`): Terminal PIDs and start times are persisted in `ProcessLedger` and tagged with the persisted data-directory nonce so `reapStale()` kills crash leftovers on the next daemon start.
4. **`Async work stops touching the ledger after shutdown starts`** (`src/daemon/daemon.ts`, `src/daemon/resources/**`): `TerminalManager.shutdown()` sets a `closing` flag immediately, rejects new `open()` calls with `shutting_down`, cancels all idle/kill timers, and awaits exit before daemon database close.
5. **`Growing data has a cap in limits.ts`** (`src/shared/limits.ts`, `src/web/limits.ts`, `src/daemon/ui-server/**`): All 14 terminal bounds live in `src/shared/limits.ts` (backend/cross-layer) and `src/web/limits.ts` (web-only); scrollback, concurrency, input frames, and backpressure are strictly bounded.
6. **`Front-end selectors return stable references`** (`src/web/App.tsx`, `src/web/selectors.ts`, `src/web/shell-model.ts`): Terminal state lives in a dedicated Zustand store; `Conversation` toolbar props are memoized and receive primitive booleans, guarded by `src/web/streaming.test.tsx`.
7. **`Stale in-flight queries never overwrite fresh mutations`** (`src/web/**`): Terminal actions correlate strictly by server-issued `terminalId` and monotonic request sequence in `src/web/terminal-model.ts`, never wall-clock timestamps.
8. **`A result is matched to its request by an id both carry`** (`src/web/**`, `src/daemon/**`): Every `open`, `attach`, `resize`, `exit`, and `close` event carries `terminalId`; `POST /api/pms/:id/terminals` accepts a client idempotency key or idempotently reattaches to the PM's single active session.
9. **`Interface changes come with a real-browser render`** (`src/web/components/**`, `src/web/styles.css`, `src/web/ui/**`): Both planning (6 rendered 2x Chromium prototype PNGs) and implementation (`pnpm verify`, `pnpm ui:polish`, and Playwright start-to-finish sequences across desktop and `390x844`) verify real browser rendering.
10. **`A rewrite keeps what the old code guaranteed`** (`src/web/**`): `WorkPanel`, `Conversation`, `AppRail`, `QuotaPopover`, and `Composer` `Escape` shortcuts keep every existing guarantee; `Escape` inside the terminal canvas is explicitly scoped to `[data-terminal-surface]` while `DialogContent` stays in `OPEN_OVERLAY_SELECTOR`.
11. **`Tests wait for events, not for time`** (`**/*.test.ts`, `**/*.test.tsx`): All terminal tests use fake timers (`vi.useFakeTimers`) for idle TTL and event promises for PTY output/exit, with zero fixed sleeps or wall-clock duration assertions.
12. **`Planned acceptance scenarios cover every requirement and pass real tests`** (`**`): Every scenario `T1` through `T11` has executable tests with real fixtures in the four acceptance test files, with recorded pre-implementation baseline failures.

#### Real-environment and real-CLI verification

- **Web and local PTY flows (`T1`, `T2`, `T3`, `T4`, `T5`, `T6`, `T7`, `T8`, `T11`):** Run in an isolated local Bellwood daemon with a temporary `AGENT_HUB_HOME` and Playwright headless Chromium capturing start-to-finish screenshot sequences or H.264 MP4 recordings covering resting state, hover, opening a real shell, running `cd` + `pwd` across hide/reopen, non-zero exit + `Restart`, `QuotaPopover` coexistence, `390x844` touch controls, and daemon restart recovery.
- **Multi-computer mesh (`T11` remote portion):** Run against two isolated local Bellwood daemons paired over loopback mesh (`allowLoopback: true`) with Playwright recording the browser opening a terminal on the peer computer via `/d/:device/api/terminals/...`.
- **Cross-platform (`T10`):** macOS runs locally and in `.github/workflows/macos.yml`; Linux and Windows run in cloud CI (`.github/workflows/ci.yml`, `.github/workflows/windows.yml`, `.github/workflows/windows-desktop.yml`). Because Windows native packaging and Linux PTY cannot run on a macOS developer machine, the implementation Worker waits for cloud CI via `node scripts/wait-checks.ts <PR>` before handoff.
- **Prompt-cache preservation (hard gate):** Not triggered because this change makes zero edits to session prompts, messages, tools, or MCP definitions. If any later edit touches those paths, full real-session `TokenUsage.cacheRead` comparisons become mandatory.

#### Commands and visual checks

- **Planning step baseline (Step 1):**
  - `pnpm typecheck`
  - `pnpm exec vitest run src/daemon/terminal/manager.test.ts src/daemon/ui-server/routes-terminals.test.ts src/web/terminal-model.test.ts src/web/terminal.test.tsx src/docs-guard.test.ts src/code-hygiene.test.ts src/direct-dependencies.test.ts`
  - 6 rendered 2x Chromium prototype PNGs inspected visually: resting workbench, entry hover, active terminal, exited/error state, `QuotaPopover` with background running dot, and `390x844` mobile touch terminal.
- **Implementation verification gate (Steps 2 to 5):**
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm test:related`
  - `pnpm verify`
  - `pnpm ui:polish shots` (confirming `0` machine warnings across desktop and `390x844`)
  - `node scripts/wait-checks.ts <PR>` (required because cross-platform PTY and packaging run on Linux and Windows CI)
