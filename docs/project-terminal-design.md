# On-demand project terminal

> Snapshot: 2026-11-30 (commit `0658259c`)

Bellwood puts conversation first and keeps utility tooling out of sight until the user asks for it. Following user decision #616, this plan adds a single on-demand interactive terminal per project as a collapsible, vertically resizable warm-paper bottom pane below the chat area on desktop (and a full-screen sheet with a 44px touch keybar on mobile), summoned from one quiet icon in the conversation header and backed by a platform-isolated PTY driver with zero orphan processes across macOS, Windows, and Linux.

## Plan review and decisions

### Files to review

- [docs/project-terminal-design.md](project-terminal-design.md): Full design plan covering first-principles layout tracing, reference designs, candidate trade-offs, height clamping across 560px windows and all four interface scales, performance bounds, cross-platform unification, and verification.
- [docs/ui-standard.md](ui-standard.md) sections 7, 8, and 27: Conversation header terminal trigger rules beside side chat and work panel toggles, `machine:composer-row` split-pane boundary, warm-paper bottom pane geometry and vertical resize handle, WCAG AA warm-paper ANSI palette, exited or error recovery strip, and 390x844 mobile touch accessory bar.
- [docs/README.md](README.md): Indexes this design document.
- [src/shared/terminal.ts](../src/shared/terminal.ts): Shared terminal domain types, discriminated WebSocket client and server frame unions, shell status transitions, and frame and dimension validation contracts.
- [src/shared/limits.ts](../src/shared/limits.ts) and [src/web/limits.ts](../src/web/limits.ts): Bounded concurrency, scrollback ring buffer, idle TTL, backpressure, resize clamps, and bottom-pane height and chat-floor bounds.
- [src/shared/api.ts](../src/shared/api.ts) and [src/shared/index.ts](../src/shared/index.ts): Terminal HTTP and WebSocket paths (`API_PATHS.pmTerminals`, `API_PATHS.terminal`, `API_PATHS.terminalWs`) and shared exports.
- [src/daemon/platform/pty.ts](../src/daemon/platform/pty.ts), [src/daemon/platform/process-tag.ts](../src/daemon/platform/process-tag.ts), and [src/daemon/platform/index.ts](../src/daemon/platform/index.ts): Cross-platform interactive shell resolution, PTY driver abstraction, and `makeTerminalOwnerTag` (`term<id>:<folderId>:<nonce>`).
- [src/daemon/terminal/manager.ts](../src/daemon/terminal/manager.ts) and [src/daemon/terminal/manager.test.ts](../src/daemon/terminal/manager.test.ts): Daemon terminal lifecycle manager (per-PM singleton, daemon-wide cap, UTF-8 ring buffer replay, backpressure pause and resume, idle TTL, `ProcessLedger` and tagged-grandchild reaping) and runnable acceptance tests.
- [src/daemon/ui-server/routes-terminals.ts](../src/daemon/ui-server/routes-terminals.ts) and [src/daemon/ui-server/routes-terminals.test.ts](../src/daemon/ui-server/routes-terminals.test.ts): Authenticated HTTP and WebSocket routes, CWD validation strictly against the PM's attached project folders, session revocation socket tracking, mesh proxy support, and runnable acceptance tests.
- [src/web/terminal-model.ts](../src/web/terminal-model.ts), [src/web/terminal-model.test.ts](../src/web/terminal-model.test.ts), [src/web/components/ProjectTerminalPane.tsx](../src/web/components/ProjectTerminalPane.tsx), and [src/web/terminal.test.tsx](../src/web/terminal.test.tsx): Pure client state machine, responsive bottom-pane height clamping across all four interface scales and 560px windows, warm-paper ANSI theme definition, lazy-loaded bottom pane and mobile full-screen sheet component, and runnable UI acceptance tests.

### Project Manager plan review

Before implementation begins, confirm all five checks:

1. Every quoted user sentence and card #616 decision in Section 1 maps to concrete acceptance scenarios in Section 8 (`T1` through `T12`).
2. Section 8 covers all ten verification categories from `docs/plan-standard.md` and addresses every matching `REVIEW.md` rule from `origin/main` item by item.
3. Section 3 compares structurally distinct UI containers (rejected centered modal sheet, rejected `WorkPanel` 4th tab, recommended collapsible resizable warm-paper bottom pane below chat) and backend execution engines (pipe runner, raw `node-pty`, platform-isolated `PtyDriver` backed by `@lydell/node-pty`).
4. Rejecting `WorkPanel` extension cites exact source locations (`src/web/components/WorkPanel.tsx:45-57`, `src/web/limits.ts:14`, `src/web/side-panel.ts:6-26`) and the concrete invariants it would break.
5. Terminal lifecycle states (`starting`, `running`, `exited`), frame unions (`TerminalClientFrame`, `TerminalServerFrame`), and bottom-pane height clamping are enforced at TypeScript boundaries with one shared daemon owner (`TerminalManager`) and zero leftover centered-modal paths.

### Decisions needed

Card #616 settled the primary desktop UI architecture: a collapsible, vertically resizable warm-paper bottom pane below the chat area with zero resting footprint, simultaneous visibility of upper chat and right `WorkPanel`, background keep-alive on collapse, and explicit `End` termination. Eight new 2x Chromium prototype screenshots accompany the Worker handoff report for visual sign-off, along with two secondary policy confirmations if not yet locked:

1. **Hide-keeps-alive vs immediate kill on close (see `07-desktop-collapsed-keepalive-quota.png`).**
   - **Recommended:** Collapsing the bottom pane (`X` or `Ctrl+\``) removes it from layout (`0px` height) while keeping the running shell alive for `15` minutes of idle detachment (`TERMINAL_IDLE_TTL_MS`) and showing an `8px` green status dot on the header `>_` button. Clicking `End` (or typing `exit`) terminates the process tree at once. Cap at `1` terminal per PM and `4` concurrent terminals per computer.
   - **Alternative:** Kill the shell immediately whenever the bottom pane collapses.

2. **Remote computer support over the existing trusted mesh.**
   - **Recommended:** Allow opening a project's terminal on an online trusted remote computer by proxying its WebSocket over the existing mTLS mesh link (`/d/:device/api/terminals/:id/ws`). Disable the trigger when the remote computer is offline.
   - **Alternative:** Restrict terminals to the local computer only.

## For Workers and reviewers

### 1. User goal

> 「我觉得有几个问题可以优化的，各种文件的浏览不方便，终端命令还要切出去运行，放到聊天框里面的图无法预览」
> 「总体要极为克制，绝对不能做成ide，只在有必要的时候出现作为备选项，绝对不影响主线，绝对符合现在风格并且极为美观大方好用，按照流程出图」
> 「终端也要做成界面中一栏，像claude desktop而不是这样，这样根本就不方便用啊」
> 卡 #616 定案：「聊天区下方可收起暖纸底栏（上下分栏可拖拽调高，边看上方对话与右侧任务图边敲命令，关掉后零残留）」

This plan solves running interactive shell commands inside a project's folder without switching out of Bellwood. The terminal stays completely absent at rest (`0px` footprint), opens on demand as a warm-paper bottom pane directly below the chat area with a draggable vertical divider so the user can read chat and the right `WorkPanel` while typing commands, leaves zero residue when collapsed, degrades cleanly on `960x560` windows and `390x844` phones, and reaps all PTY processes cleanly across macOS, Windows, and Linux.

### 2. Current state and history

#### Original structure and history

Bellwood was built around a three-column conversational workbench: a left wood rail (`AppRail`), a year-ring project manager list (`ProjectList`), a white conversation sheet (`Conversation`), and an optional right work sheet (`WorkPanel`) for Task Graphs, Workers, and PM settings. The original premise assumed that only agents run shell commands (through vendor CLIs, `SetupRunner`, and `WatchRunner`), while humans switch to an external terminal emulator whenever they need to inspect git state, run tests, or check local logs.

Recent commits shaped the exact layout constraints this feature must respect:

- PR #439 and `docs/work-panel-design.md` unified the right sheet into `WorkPanel` (`Active`, `Completed`, `Info`, and Worker detail) and locked the `machine:composer-row` alignment check when PM and Worker composers rest side by side.
- PR #538 (`docs/desktop-shell-squeeze-design.md`) locked always-side-by-side desktop columns with a `960x560` native minimum window size (`DESKTOP_WINDOW_MIN_PX`) and four interface scales (`16px`, `17.5px`, `19px`, `20.5px` root font sizes).
- PR #541 (`docs/pm-side-chat-design.md`) added `<SideChatHeaderButton />` in the conversation header right cluster (`src/web/components/Conversation.tsx:184-187`), directly left of `{toolbar}` (`<WorkPanelToggle />`), spaced with `gap-2`.
- `docs/probe-teardown-cleanup-design.md` and `docs/resource-lifecycle-design.md` introduced `ProcessLedger.shutdown()`, `ENV_SESSION_OWNER_TAG` (`s<id>:<nonce>` and `watch<id>:<nonce>`), and `SessionProcessReaper` so crashes and shutdowns leave zero orphan children.

An earlier planning revision proposed a centered modal `DialogContent` sheet to avoid touching `.chat-main` height. That design failed the user's real workflow: a modal scrim obscured the conversation and blocked simultaneous reading of chat messages, the composer, and `WorkPanel` while running commands. Card #616 rejected the modal sheet in favor of a collapsible, vertically resizable warm-paper bottom pane inside the conversation sheet.

Four existing codebase assumptions must be extended cleanly rather than bypassed:

1. `Conversation.tsx:192-230` places `<MessageList />` and `.composer-dock` as direct flex children of `<FileDropZone className="chat-text flex min-h-0 flex-1 flex-col">`. Mounting a sibling bottom pane directly below a stable chat-body wrapper keeps `MessageList` and `DraftComposer` mounted across open and collapse transitions without losing scroll position, virtualizer measurements, or focus.
2. `src/web/components/Composer.tsx:288-309` registers a global `window` `Escape` handler that stops an active PM turn or rewinds the draft unless `hasOpenOverlay()` or `isOtherEditable()` returns true. Because the desktop terminal pane is inline (not a `[role="dialog"]`), `Composer.tsx` must also ignore `Escape` whenever focus sits inside `[data-terminal-pane]` so pressing `Escape` in a shell or terminal header never interrupts the PM.
3. `src/daemon/peers/routes.ts:217-231` proxies WebSocket upgrades only for `/d/:id/api/ws`, so device-scoped terminal WebSockets (`/d/:id/api/terminals/:terminalId/ws`) need a shared proxy WebSocket registration.
4. `src/daemon/platform/process-tag.ts:73-95` recognizes only `s<id>:<nonce>` and `watch<id>:<nonce>`, and `scripts/stage-runtime-common.ts:261-263` installs desktop dependencies with `--ignore-scripts` and blindly deletes transitive `node-pty` directories.

#### Core concepts

- **Conversation sheet vertical stack (`src/web/App.tsx:125-127`, `src/web/WorkbenchSurfaces.tsx:236`, `src/web/components/Conversation.tsx:148-231`):** `.shell-sheet` fills the desktop height minus `.shell-topbar` (`40px`) and `.shell-frame` vertical padding (`6px` top plus `6px` bottom, `12px` total). Inside it, `<Conversation>` renders its `h-11` (`2.75rem`) header and then the vertical body (`B`). When collapsed, the terminal renders `null` (`0px`). When expanded, the body splits vertically into the upper chat region (`flex-1 min-h-0`, containing `MessageList` and `.composer-dock`) and the lower warm-paper terminal pane (`shrink-0`, clamped pixel height derived from persisted `rem`), separated by a `1px` `--border` hairline with an overlaid `6px` vertical resize seam.
- **Project folder authority:** `project_folders` in SQLite (owned by `Ledger`) holds each PM project's attached local directories (`is_main`, `removed_at`). Clients send only `folderId`; raw paths are rejected.
- **UI authentication and socket revocation:** `src/daemon/ui-server/entry.ts:103-138` enforces `Host`, `Origin`, and `HttpOnly; SameSite=Strict` cookie auth for local loopback HTTP and WebSocket upgrades, and mTLS certificate plus trust-table auth for mesh peers. `src/daemon/ui-server/context.ts:94-100` (`trackSocket`, `closeSockets`) closes active sockets immediately when a browser session is revoked.
- **Process tracking and reaping:** `ProcessLedger` (`src/daemon/process-ledger.ts:102-250`) records `(pid, startTime, purpose, ownsGroup)` atomically on disk and runs `reapStale()` on startup and `shutdown()` on exit. `SessionProcessReaper` (`src/daemon/resources/session-processes.ts:61-108`) scans `ENV_SESSION_OWNER_TAG` on macOS and Linux while Windows uses Job Objects and `killWin32ProcessTree`.
- **Missing concepts:** `TerminalSession` domain model (`src/shared/terminal.ts`), `TerminalManager` daemon service (`src/daemon/terminal/manager.ts`), platform-isolated `PtyDriver` (`src/daemon/platform/pty.ts`), and responsive bottom-pane layout model (`src/web/terminal-model.ts` + `src/web/components/ProjectTerminalPane.tsx`).

#### Verified evidence

- `[Measured]` `src/web/styles.css:141,149,1400-1402` sets `--topbar-height: 40px` and `.shell-frame { padding: 6px 6px 6px 0; }`, giving a conversation sheet height of `H - 52px` (`848px` at `H = 900px`, `508px` at `DESKTOP_WINDOW_MIN_PX.height = 560px`). Subtracting `<header className="h-11">` (`2.75rem`) leaves body height `B`:
  - At `H = 900px`: `804px` (`Compact` 16px), `800px` (`Default` 17.5px), `796px` (`Large` 19px), `792px` (`XL` 20.5px).
  - At `H = 560px`: `464px` (`Compact` 16px), `460px` (`Default` 17.5px), `456px` (`Large` 19px), `452px` (`XL` 20.5px).
- `[Measured]` `src/web/components/Composer.tsx:51-60` and `src/web/styles.css:953-956` give a resting single-line `.composer-dock` total height of `~104px` (`Compact`), `~114px` (`Default`), `~123px` (`Large`), and `~133px` (`XL`), overlapping `.messages` by `1.625rem` (`-mt-6.5`). Enforcing a chat-area floor of `TERMINAL_CHAT_MIN_REM = 12.5` (`200px`, `219px`, `238px`, `256px`) and a terminal minimum of `TERMINAL_PANE_HEIGHT_REM.min = 9.5` (`152px`, `166px`, `181px`, `195px`) sums to `22rem` (`352px`, `385px`, `418px`, `451px`), which stays strictly `<= B` even on a `560px` window at `XL` (`451px <= 452px`).
- `[Measured]` `src/web/components/Conversation.tsx:184-187` renders `<div className="flex shrink-0 items-center gap-2">` containing `<SideChatHeaderButton />` and `{toolbar}` (`<WorkPanelToggle />`). Adding one `32px` ghost `Terminal` button between them gives three `32px` buttons with `8px` (`gap-2`) gaps (`112px` total), leaving `> 170px` for the truncated PM title on `390px` phones.
- `[Measured]` `test/ui-polish/structure-checks.ts:44-70,107-129` verifies `thick-line` (borders or inset rings `> 1.5px`), `box-in-box` (4-sided framed non-control box inside another 4-sided frame), and `composer-row` (resting side-by-side composers differing by `> 0.5px`). Because the bottom pane uses only a `1px` top border (`border-t border-border`, never a 4-sided box) and renders `null` at rest, it triggers zero `thick-line` or `box-in-box` warnings and preserves `machine:composer-row` identically at rest.
- `[Measured]` `src/web/components/WorkPanel.tsx:45-57`, `src/web/limits.ts:14`, and `src/web/side-panel.ts:6-26` confirm `WorkPanel` shrinks to `18rem` (`288px` at Compact), persists `Active` or `Completed` globally in `localStorage`, and auto-opens for waiting Task Graphs.
- `[Measured]` `node-pty@1.1.0` (currently present transitively via `@microsoft/mxc-sdk@1.0.1` in `pnpm-lock.yaml`) lacks Linux prebuilds, ships non-executable `spawn-helper` (`-rw-r--r--`) on `darwin-arm64`, and adds `58 MB` on `win32-x64`. `scripts/stage-runtime-common.ts:261-263` uses `--ignore-scripts` and deletes transitive `node-pty` prebuilds. `scripts/build-mac-app.sh:201` already signs staged executables, `*.node`, and `*.dylib`.
- `[Measured]` WCAG 2.1 contrast calculation against `--panel` (`#f7f4ed`) confirms all 18 warm-paper ANSI colors pass AA (`>= 4.5:1`): foreground `#1c1917` (`15.92:1`), cursor `#4a2e00` (`11.37:1`), brightBlack `#6b635b` (`5.37:1`), red `#b91c1c` (`5.89:1`), brightRed `#c4281c` (`5.21:1`), green `#15733a` (`5.39:1`), brightGreen `#15803d` (`4.57:1`), yellow `#8a5200` (`5.82:1`), brightYellow `#945700` (`5.28:1`), blue `#1d5bbf` (`5.79:1`), brightBlue `#2563eb` (`4.71:1`), magenta `#7e22ce` (`6.36:1`), brightMagenta `#8b2fc9` (`5.71:1`), cyan `#0e7474` (`5.07:1`), brightCyan `#0f766e` (`4.98:1`), white `#5c544d` (`6.75:1`), brightWhite `#4a423b` (`8.96:1`).

### 3. Reference designs and approach comparison

#### Mature reference products

1. **Claude Desktop Code Workbench** ([Claude Desktop](https://claude.ai/download)): Opens an optional, collapsible, vertically resizable terminal pane directly below the main conversation pane without a modal scrim, so the user reads agent replies and side task context while typing commands and collapses it back to zero footprint when finished. Bellwood adopts this exact split-below-chat spatial model while matching Bellwood's warm paper palette (`#f7f4ed`), `1px` warm-ink hairlines, and single-shell restraint.
2. **Visual Studio Code Integrated Terminal and xterm.js** ([VS Code Terminal Basics](https://code.visualstudio.com/docs/terminal/basics), [xterm.js](https://github.com/xtermjs/xterm.js)): Pairs `@xterm/xterm` and `@xterm/addon-fit` on the client with a real PTY host, resize synchronization, flow control (`pause`/`resume`), and `minimumContrastRatio: 4.5` for light themes. Bellwood adopts the PTY engine, fit resizing, and contrast floor while rejecting permanent bottom bars, split terminal tabs, and IDE status bars.
3. **JupyterLab and GitHub Codespaces Web Terminals** ([JupyterLab Terminal docs](https://jupyterlab.readthedocs.io/en/stable/user/terminal.html), [GitHub Codespaces](https://docs.github.com/en/codespaces)): Stream a real server-side shell over an authenticated WebSocket with bounded scrollback replay on reconnect and clear separation between hiding a view and killing the process.

#### UI container candidates

| Candidate | Structure | Resting footprint | Simultaneous chat and WorkPanel | 560px window and 4 UI scales | Mobile 390x844 | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| U1. Centered floating `DialogContent` sheet | Modal dialog with 30% dark scrim over workbench | `0px` | No: scrim blocks reading and scrolling chat, composer, and `WorkPanel` | Fixed centered box obscures full window | Full-screen dialog | Rejected by user (card #616) |
| U2. 4th `Terminal` tab in `WorkPanel` | Add `"terminal"` to `WorkPanelTab` | Pollutes every WorkPanel header | No: hides `Active` graphs and `Worker` detail while running commands | Narrow `18rem` column wraps CLI output to ~36 cols | Competes with `Active`/`Completed`/`Info` | Rejected (breaks invariants below) |
| U3. Collapsible, vertically resizable warm-paper bottom pane below chat (day-one design, card #616) | Edge-to-edge `#f7f4ed` pane below `.composer-dock` inside `.shell-sheet` with `1px` top hairline and `6px` drag handle; `DialogContent fullScreen` + 44px touch keybar on mobile | `0px` (renders `null`, zero seam, preserves `machine:composer-row`) | Yes: chat messages, composer, terminal, and full-height `WorkPanel` stay readable and interactive together | Dynamic clamping guarantees `>= 12.5rem` chat floor and `>= 9.5rem` terminal (`42%` default cap, `65%` drag cap) across `Compact` to `XL` even at `560px` | Full-screen sheet with single-row `44px` keys (`Ctrl+C`, `Tab`, `Esc`, `↑`, `↓`, `Clear`) above `--bottom-inset` | **Recommended** |

#### Rejecting `WorkPanel` extension (source evidence)

Extending `WorkPanel` (`src/web/components/WorkPanel.tsx:45-57`, `src/web/side-panel.ts:6-26`) is rejected because it breaks three invariants:

1. **Header and column width invariant (`src/web/limits.ts:14`, `src/web/components/WorkPanel.tsx:45-57`).** `WorkPanel` shrinks to `18rem` (`288px` at Compact), where `Active N`, `Completed N`, `Info`, and `Close` already compress header gaps below `22rem`. A fourth tab overflows narrow headers and leaves ~36 monospace columns.
2. **Global remembered tab and auto-open invariant (`src/web/side-panel.ts:6-26`, `src/web/shell-model.ts:67-84`).** `WorkPanel` remembers the active tab globally across conversations and auto-opens for waiting Task Graphs. A terminal is a transient project-scoped OS process that must never carry across conversations or auto-open on navigation.
3. **Simultaneous observation invariant (`src/web/App.tsx:224-230`).** Users need to watch Task Graphs and Workers in `WorkPanel` while running commands in the terminal.

We extend existing concepts where invariants align:

- **UI shell:** Reuse the `Conversation` header right icon cluster (`Conversation.tsx:184-187`), the `WorkPanelToggle` `8px` green dot halo recipe (`WorkPanel.tsx:166-171`), the horizontal sibling of `.pane-handle[data-seam="joint"]` (`styles.css:1436-1493`), `Select variant="plain"` for multi-folder projects, `.info-action` and `.info-action-danger` for `Clear` and `End`, and `DialogContent fullScreen` (`src/web/ui/dialog.tsx`) on touch phones where split height would be crushed by the virtual keyboard.
- **Process lifecycle:** Extend `ProcessLedger.track()` (`src/daemon/process-ledger.ts:44`), `process-tag.ts` (`makeTerminalOwnerTag`), and `SessionProcessReaper.listEnded()` (`src/daemon/resources/session-processes.ts:80-100`).
- **Mesh transport:** Extend `peers/routes.ts` (`proxyWebSocket` and `trackSocket`) to forward `/d/:id/api/terminals/:terminalId/ws`.

#### Backend PTY and packaging candidates

| Candidate | Engine | Real TTY (`isatty`, Ctrl+C, colors, `vim`) | macOS, Windows, and Linux packaging (`--ignore-scripts`) | Zero-orphan teardown | Verdict |
| --- | --- | --- | --- | --- | --- |
| B1. Pipe-only runner (`spawnOwnedProcess`) | Reuse `src/daemon/setup/setup.ts` | No: no stateful `cd`, no job control, no interactive CLIs | Zero new deps | Uses `ProcessLedger` and Job Objects | Rejected (fails usability) |
| B2. `microsoft/node-pty` direct dependency | `node-pty@1.1.0` | Yes | Missing Linux prebuilds; non-executable macOS `spawn-helper` under `--ignore-scripts`; `58 MB` on Windows | Needs custom wrapper | Rejected |
| B3. Platform-isolated `PtyDriver` (`src/daemon/platform/pty.ts`) backed by `@lydell/node-pty` + lazy `@xterm/xterm` (day-one design) | Prebuilt `optionalDependencies` for all 6 OS/arch targets behind Bellwood's `PtyDriver` interface | Full real PTY across macOS (`forkpty`), Linux (`forkpty`), and Windows (`ConPTY`) | Works with `pnpm install --ignore-scripts`; `stage-runtime-common.ts` keeps only the target `@lydell/node-pty-*` package; `build-mac-app.sh` already signs `*.node` and executable helpers | Adapts PTY PID into `ProcessLedger.track(..., { leaderOnly: true })`, injects `ENV_SESSION_OWNER_TAG=term<id>:<folderId>:<nonce>`, reaps tagged processes inside the recorded project folder on exit, shutdown, and restart | **Recommended** |

#### Model boundaries

- `TerminalSessionStatus` is a closed union: `"starting" | "running" | "exited"`. Transitions happen strictly inside `TerminalManager` (`starting -> running -> exited`, or `starting -> exited` on spawn failure).
- WebSocket wire traffic uses discriminated unions (`TerminalClientFrame`: `input | resize | ping`, `TerminalServerFrame`: `ready | output | exited | error | pong`) parsed and validated by pure functions in `src/shared/terminal.ts`.
- Bottom-pane layout clamping lives in one pure function (`clampTerminalPaneHeightPx` in `src/web/terminal-model.ts`) parameterized by `(preferredRem, bodyHeightPx, remPx, isUserDragged)`, so desktop drag, window resize, and scale switches share one height invariant.
- `@lydell/node-pty` stays private inside `src/daemon/platform/pty.ts`; `@xterm/xterm` and `@xterm/addon-fit` stay private inside `src/web/components/ProjectTerminalPane.tsx` via lazy dynamic `import()`.

#### Design red flags screening

- **Shallow module:** Avoided. `TerminalManager` concentrates concurrency admission, folder-to-CWD resolution, UTF-8 ring-buffer replay, flow-control backpressure, idle TTL, and process-tree cleanup behind `open`, `list`, `get`, `attach`, `end`, `onPmArchived`, `onFolderDetached`, and `shutdown`.
- **Information leakage:** Avoided. Neither `@lydell/node-pty` nor `ws.WebSocket` types leak into `src/shared/terminal.ts` or `TerminalManager`.
- **Temporal decomposition:** Avoided. `TerminalManager` owns a session's complete lifecycle from spawn through replay to teardown in one module.
- **Pass-through method:** Avoided. `routes-terminals.ts` handles HTTP and WS auth, Zod validation, and socket tracking, then calls `TerminalManager` directly.
- **Split ownership:** Avoided. `TerminalManager` is the sole authority for active and exited terminal sessions on the daemon; `src/web/terminal-model.ts` mirrors daemon state keyed strictly by server-issued `terminalId` and `requestSeq`.
- **Two ways to do one task:** Avoided. The centered modal dialog is deleted completely; desktop always opens the collapsible bottom pane from the single conversation-header `>_` button (or `Ctrl+\``), while touch mobile (`useMobileShell()`) uses the full-screen sheet for the same session.
- **Importable internals:** Avoided. Ring-buffer, timer, and PTY adapter internals stay unexported.
- **Hand-synced list:** Avoided. Limits live in `src/shared/limits.ts` and `src/web/limits.ts`, error codes live in `src/shared/errors.ts`, and API routes derive from `API_PATHS` in `src/shared/api.ts`.

### 4. Performance and bounds

1. **Invalidation.** Active terminal metadata is held in memory by `TerminalManager` keyed by `terminalId` and indexed by `pmId` (`1` per PM). Entries evict immediately when a PM is archived, its project folder is detached, the user clicks `End`, the shell exits and passes `TERMINAL_EXIT_RETAIN_MS`, or the daemon shuts down. Failed spawns are never cached. On the client, `ProjectTerminalPane` lazy-loads `@xterm/xterm` on first open and disposes its xterm instance when collapsed while keeping lightweight summary metadata (`terminalId`, `status`, `folderId`) so the header green dot stays accurate.
2. **Upper bounds.** Sized for one month of continuous use (300 finished Workers, 30,000 messages, 50,000 step logs): terminal sessions are transient and write zero SQLite rows. Worst-case daemon RAM across all active and retained exited terminals stays below `1.5 MB` (`4 active x 128 KB + 8 retained exited x 128 KB = 1,536 KB`). WebSocket backpressure pauses PTY reads above `TERMINAL_WS_BACKPRESSURE_MAX_BYTES` (`2 MB`) and resumes on drain.
3. **Stable front-end references.** Terminal state and persisted pane height live in an isolated Zustand store (`src/web/terminal-model.ts`). `Conversation` reads primitive booleans (`terminalOpen`, `terminalRunning`) for the active PM only, and keeps `<MessageList>` and `<DraftComposer>` inside a stable flex wrapper above the conditional `<ProjectTerminalPane>` so opening, streaming, dragging, or collapsing the terminal triggers zero remounts and zero extra re-renders in `ProjectList`, `MessageList`, `DraftComposer`, or `WorkPanel`.
4. **Measured verification.** Implementation verifies that `@xterm/xterm` splits into an async chunk (`0 KB` added to the initial entry bundle), confirms zero `MessageList` and `DraftComposer` re-renders during terminal streaming (`src/web/streaming.test.tsx`), and runs `pnpm ui:polish` confirming `0` machine warnings across wide, narrow, `960x560`, and `390x844` viewports.

| Constant | File | Value | Sizing rationale |
| --- | --- | --- | --- |
| `TERMINAL_MAX_PER_PM` | `src/shared/limits.ts` | `1` | Restrained single shell per PM; reopening reattaches instead of spawning tabs |
| `TERMINAL_MAX_CONCURRENT` | `src/shared/limits.ts` | `4` | Caps simultaneous PTY processes and file descriptors across the daemon |
| `TERMINAL_MAX_EXITED_RETAINED` | `src/shared/limits.ts` | `8` | Bounds retained exited scrollback entries awaiting user inspection |
| `TERMINAL_SCROLLBACK_MAX_BYTES` | `src/shared/limits.ts` | `128 * 1024` | UTF-8-safe ring buffer per session (~1,500 lines); worst-case total `<= 1.5 MB` |
| `TERMINAL_IDLE_TTL_MS` | `src/shared/limits.ts` | `15 * 60_000` | Auto-reaps detached hidden shells after 15 minutes of inactivity |
| `TERMINAL_EXIT_RETAIN_MS` | `src/shared/limits.ts` | `5 * 60_000` | Keeps exited status and final output inspectable for 5 minutes before GC |
| `TERMINAL_KILL_GRACE_MS` | `src/shared/limits.ts` | `2_000` | Graceful `SIGHUP`/`SIGTERM` window before `forceKillTree` escalation |
| `TERMINAL_WS_INPUT_MAX_BYTES` | `src/shared/limits.ts` | `64 * 1024` | Caps a single client paste or input WebSocket frame |
| `TERMINAL_WS_BACKPRESSURE_MAX_BYTES` | `src/shared/limits.ts` | `2 * 1024 * 1024` | Pauses PTY reads when client or relay socket buffer exceeds 2 MB |
| `TERMINAL_COLS_MIN` / `TERMINAL_COLS_MAX` | `src/shared/limits.ts` | `20` / `400` | Prevents invalid zero or huge column resize ioctls |
| `TERMINAL_ROWS_MIN` / `TERMINAL_ROWS_MAX` | `src/shared/limits.ts` | `5` / `150` | Prevents invalid zero or huge row resize ioctls |
| `TERMINAL_XTERM_SCROLLBACK_LINES` | `src/web/limits.ts` | `2_000` | Caps client-side xterm.js scrollback memory |
| `TERMINAL_PANE_HEIGHT_REM` | `src/web/limits.ts` | `{ min: 9.5, default: 16.5, max: 36 }` | Scales with all four UI scales (`152px..576px` at Compact, `195px..738px` at XL) |
| `TERMINAL_CHAT_MIN_REM` | `src/web/limits.ts` | `12.5` | Preserves composer plus readable chat lines (`200px` Compact to `256px` XL, `<= 452px` at `560px` XL with `min` pane) |
| `TERMINAL_PANE_DEFAULT_MAX_RATIO` | `src/web/limits.ts` | `0.42` | Keeps initial open height at `<= 42%` of conversation body so `560px` windows stay chat-first |
| `TERMINAL_PANE_DRAG_MAX_RATIO` | `src/web/limits.ts` | `0.65` | Caps dragged height at `65%` of conversation body so chat stays readable on tall windows |
| `TERMINAL_PANE_KEY_STEP_PX` | `src/web/limits.ts` | `24` | Vertical resize step per `ArrowUp` or `ArrowDown` key on the separator |

### 5. Cross-vendor and cross-platform unification

- **Vendors (`src/shared/vendors.ts`).** The project terminal is strictly a human workbench tool. It never injects content into agent prompts, never edits `src/daemon/prompt.ts` or any `src/vendors/*` module, and never changes tool or MCP definitions. All eight registered vendors remain untouched, prompt caching (`TokenUsage.cacheRead`) is completely unaffected, and a future vendor implements nothing for this feature.
- **Platforms (`macOS`, `Windows`, `Linux` via `src/daemon/platform/index.ts`).** All OS branching stays inside `src/daemon/platform/pty.ts` and `src/daemon/platform/process-tag.ts`:
  - **Shell selection (`resolveInteractiveShell`):** macOS uses `env.SHELL` or `/bin/zsh` (fallback `/bin/sh`) with `-l`; Linux uses `env.SHELL` or `/bin/bash` (fallback `/bin/sh`); Windows prefers PowerShell 7 (`pwsh.exe`), then Windows PowerShell (`powershell.exe`), then `ComSpec` (`cmd.exe`) without `-NonInteractive`.
  - **Environment hygiene (`buildTerminalEnv`):** Preserves user shell tooling (`PATH`, `HOME`, `LANG`, SSH, git), sets `TERM=xterm-256color` and `COLORTERM=truecolor`, strips Bellwood daemon internals (`HUB_*`, `AGENT_HUB_*`), and injects `ENV_SESSION_OWNER_TAG=term<id>:<folderId>:<nonce>`.
  - **Packaging:** Step 2 adds `@lydell/node-pty`, `@xterm/xterm`, and `@xterm/addon-fit` to `package.json` and `docs/dependencies.md`, updates `pruneStagedNodeModules()` in `scripts/stage-runtime-common.ts` to keep only the target OS/arch `@lydell/node-pty-*` prebuild (pruning unused platform packages and `.pdb` symbols), and verifies `scripts/build-mac-app.sh` signs staged `.node` and executable helper binaries.

### 6. Deletions

Deleted in this planning revision so old modal paths never coexist with the bottom pane:

- `src/web/components/ProjectTerminalDialog.tsx` (replaced by `src/web/components/ProjectTerminalPane.tsx`).
- `TERMINAL_SHEET_MAX_WIDTH_REM` and `TERMINAL_SHEET_HEIGHT_REM` in `src/web/limits.ts` (replaced by `TERMINAL_PANE_HEIGHT_REM`, `TERMINAL_CHAT_MIN_REM`, `TERMINAL_PANE_DEFAULT_MAX_RATIO`, `TERMINAL_PANE_DRAG_MAX_RATIO`, and `TERMINAL_PANE_KEY_STEP_PX`).
- Centered modal sheet specification in `docs/ui-standard.md` Section 27 (replaced by the collapsible, resizable warm-paper bottom pane specification).

Deleted or replaced in the implementation PR:

- Hardcoded single-path WebSocket proxy registration (`/d/:id${API_PATHS.ws}` only) in `src/daemon/peers/routes.ts:218`, replaced by a shared proxy WebSocket helper covering both `/d/:id${API_PATHS.ws}` and `/d/:id/api/terminals/:terminalId/ws`.
- Blind deletion of all `node-pty` prebuilds in `scripts/stage-runtime-common.ts:261-263`, replaced by target-OS pruning for `@lydell/node-pty-*`.

### 7. Skeleton files

- `docs/project-terminal-design.md`: This design plan.
- `docs/ui-standard.md`: Updates sections 7, 8, and 27 for the conversation header trigger, `machine:composer-row` split-pane boundary, collapsible resizable warm-paper bottom pane, ANSI contrast palette, exited/error strip, and `390x844` mobile full-screen touch keybar.
- `docs/README.md`: Indexes `docs/project-terminal-design.md`.
- `src/shared/terminal.ts`: Shared terminal types (`TerminalId`, `TerminalSessionStatus`, `TerminalSessionSummary`, `TerminalClientFrame`, `TerminalServerFrame`), dimension clamp, and frame parser/serializer contracts.
- `src/shared/limits.ts`: Backend and cross-layer `TERMINAL_*` bounds from Section 4.
- `src/shared/api.ts`: `API_PATHS.pmTerminals`, `API_PATHS.terminal`, `API_PATHS.terminalWs`, and HTTP request/response types.
- `src/shared/index.ts`: Re-exports `./terminal.ts`.
- `src/web/limits.ts`: Web-only bottom-pane height, chat-floor, drag-ratio, keyboard-step, and xterm scrollback constants.
- `src/daemon/platform/process-tag.ts`: `makeTerminalOwnerTag(terminalId, nonce, parentTag?)` matching `s<id>:<nonce>` and `watch<id>:<nonce>`.
- `src/daemon/platform/pty.ts`: Platform-neutral `PtyProcess` and `PtyDriver` interfaces plus `resolveInteractiveShell`, `buildTerminalEnv`, and `createDefaultPtyDriver` contracts.
- `src/daemon/platform/index.ts`: Re-exports `makeTerminalOwnerTag` and `./pty.ts`.
- `src/daemon/terminal/manager.ts`: `TerminalManager` contract owning per-PM singleton sessions, daemon concurrency limits, UTF-8 ring buffer replay, backpressure, idle TTL, and zero-orphan shutdown.
- `src/daemon/ui-server/routes-terminals.ts`: Fastify HTTP (`GET/POST /api/pms/:id/terminals`, `DELETE /api/terminals/:id`) and WebSocket (`/api/terminals/:id/ws`) route registration contract.
- `src/web/terminal-model.ts`: Warm-paper WCAG AA terminal theme (`terminalWarmTheme`), pure client state reducer (`TerminalPaneState`), responsive bottom-pane height clamping (`clampTerminalPaneHeightPx`, `readTerminalPaneHeightRem`), folder-eligibility selector, and keyboard/Escape rules.
- `src/web/components/ProjectTerminalPane.tsx`: Quiet header trigger (`ProjectTerminalTrigger`) and on-demand terminal container (`ProjectTerminalPane`: desktop collapsible resizable warm-paper bottom pane + mobile `fullScreen` sheet with 44px touch keybar).
- `src/daemon/terminal/manager.test.ts`: Runnable acceptance tests for `TerminalManager` lifecycle, concurrency, UTF-8 scrollback, backpressure, idle TTL, restart/shutdown reaping, and malformed input.
- `src/daemon/ui-server/routes-terminals.test.ts`: Runnable acceptance tests for auth, Origin/CSRF, session revocation, CWD folder boundary, archived PM rejection, and mesh proxy routing.
- `src/web/terminal-model.test.ts`: Runnable acceptance tests for theme contrast, eligibility, state transitions, responsive height clamping across `560px` and all four UI scales, and keyboard/Escape rules.
- `src/web/terminal.test.tsx`: Runnable UI acceptance tests for resting header, inline desktop bottom pane with zero dialog/scrim, vertical resize separator (drag, keyboard, double-click reset), exited/error recovery strip, and `390x844` touch controls.

### 8. Verification plan

#### Acceptance scenarios

Every quoted user sentence, card #616 decision, and all ten verification categories map to runnable scenarios below:

- **T1 (Resting restraint and eligibility, maps to "极度克制，绝不做成 IDE，只在有必要的时候出现，关掉后零残留").**
  - First: Open an unarchived PM with an attached folder, a folderless PM, an archived PM, and `#/router`.
  - Next: Inspect the conversation header, the bottom of `.chat-main`, and `WorkPanel`.
  - User sees: Only the active PM with folders renders one quiet monochrome `>_` button beside `SideChatHeaderButton` and `WorkPanelToggle`; `WorkPanel` keeps only `Active`, `Completed`, and `Info`; the bottom of the conversation renders `0px` terminal chrome and preserves `machine:composer-row` alignment.
- **T2 (Simultaneous bottom-pane split, drag resize, and consecutive commands across collapse/reopen; category: two consecutive turns in the same conversation).**
  - First: Click `>_` (or press `Ctrl+\``) on a project PM while `WorkPanel` shows an active Task Graph.
  - Next: Run `cd subdir` in command 1 while reading the chat above and the Task Graph on the right, drag the horizontal divider upward (and press `ArrowUp`/`ArrowDown` on the separator, then double-click to reset), collapse the pane (`X`), send a normal chat turn to the PM, reopen the terminal (`>_`), and run `pwd` in command 2.
  - User sees: No modal scrim appears; chat messages, the composer, the warm-paper bottom pane, and `WorkPanel` remain simultaneously readable and interactive; collapsing leaves `0px` residue with an `8px` green dot on `>_`; reopening restores the saved height, replays UTF-8 scrollback cleanly, and command 2 prints `.../subdir` while the PM chat turn completes normally.
- **T3 (Minimum `960x560` window height and all four interface scales; maps to card #616 height-clamping requirement).**
  - First: Open the terminal bottom pane at `960x560` across `Compact` (`16px`), `Default` (`17.5px`), `Large` (`19px`), and `XL` (`20.5px`), and try dragging the divider to extreme top and bottom positions.
  - Next: Inspect chat height, terminal height, and page horizontal scroll width.
  - User sees: Initial open caps at 42% after reserving the 12.5rem chat floor and 9.5rem terminal minimum (43.18% at 960x560 XL); dragging respects `TERMINAL_PANE_HEIGHT_REM` (`9.5rem..36rem`), `TERMINAL_PANE_DRAG_MAX_RATIO` (`65%`), and `TERMINAL_CHAT_MIN_REM` (`12.5rem`) so chat messages, composer, and at least 5 terminal rows remain simultaneously readable with zero clipping and zero horizontal overflow.
- **T4 (Daemon restart mid-session and zero-orphan cleanup; category: restart the daemon mid-operation).**
  - First: Open a terminal and launch a long-running child process and detached grandchild inside the project folder.
  - Next: Shut down or crash-restart the daemon and start a fresh daemon against the same `AGENT_HUB_HOME`.
  - User sees: Clean shutdown terminates the PTY and its project-scoped descendants before `ProcessLedger.shutdown()` finishes; crash restart reaps recorded PIDs via `ProcessLedger.reapStale()` and identifies tagged survivors (`term<id>:<folderId>:<nonce>`) via `SessionProcessReaper`, leaving processes outside the recorded folder for a decision in Resources, while the browser displays a clean disconnected strip with `Restart`.
- **T5 (PM archived or folder detached while terminal runs; category: change state or configuration while work waits).**
  - First: Open a running terminal bound to folder A of PM 1.
  - Next: Archive PM 1 or detach folder A while the terminal runs open or collapsed.
  - User sees: `TerminalManager` terminates the terminal, sends an `exited` frame (`pm_archived` or `folder_detached`), clears the header green dot, and rejects subsequent open requests with HTTP `409` (`conflict`).
- **T6 (Reopening a collapsed terminal view while refresh is in flight; category: reopen a closed view with stale cached data).**
  - First: Collapse a running terminal while the shell exits or produces new output in the background; hold the reopen response open.
  - Next: Reopen the bottom pane and let the response settle, verifying an older `requestSeq` response cannot overwrite a newer open request.
  - User sees: The pane shows a calm `Connecting…` state without stale banners or duplicate scrollback, then replays the bounded daemon ring buffer cleanly and shows the current status (`running` or `exited`).
- **T7 (One-month volume and runaway output backpressure; category: one month of data with 300 finished Workers, 30,000 messages, and 50,000 step logs).**
  - First: Seed a daemon with one month of ledger data and open `TERMINAL_MAX_CONCURRENT` (`4`) terminals.
  - Next: Attempt to open a 5th terminal, and stream `> 1 MB` of rapid output on an active terminal with a slow WebSocket consumer.
  - User sees: The 5th terminal returns HTTP `429` (`busy`); each ring buffer stays `<= 128 KB`; PTY reads pause above `2 MB` `bufferedAmount` and resume on drain; SQLite adds zero terminal rows; `MessageList` and `DraftComposer` remain smooth with zero extra re-renders.
- **T8 (Malformed frames, bad dimensions, corrupt saved height, missing folders, and split UTF-8; category: corrupt formats and abnormal events).**
  - First: Send malformed JSON, unknown WS frame types, `> 64 KB` input, negative or `99999` resize cols/rows, raw `cwd` path traversal payloads, corrupt `localStorage` `agent-hub.terminalHeight` strings, and split multi-byte UTF-8 ring-buffer wraps.
  - Next: Observe daemon and client handling.
  - User sees: Invalid HTTP payloads return `400`/`404` without spawning; corrupt `localStorage` height falls back to `TERMINAL_PANE_HEIGHT_REM.default`; resize values clamp to `[20..400] x [5..150]`; malformed WS frames emit a typed `error` frame without crashing; wrapped UTF-8 replay drops leading continuation bytes cleanly.
- **T9 (Auth, CSRF, session revocation, CWD boundary, and Escape isolation; category: existing boundaries).**
  - First: Test local cookie auth, wrong `Origin`, revoked browser session while a terminal WS is open, untrusted mesh peer, raw `cwd` payload, and pressing `Escape` inside `[data-terminal-pane]` while the PM is mid-turn.
  - Next: Observe HTTP, WebSocket, and keyboard enforcement.
  - User sees: Wrong `Origin` receives `403`, unauthenticated receives `401`, revoked session closes the terminal WS immediately, untrusted mesh peers receive `401`, CWD resolves strictly from `project_folders`, and `Escape` inside `[data-terminal-pane]` forwards `\x1b` to the running shell without stopping the PM's turn or collapsing the pane.
- **T10 (Cross-vendor and prompt-cache preservation; category: every registered vendor).**
  - First: Inspect all eight vendors in `src/shared/vendors.ts`.
  - Next: Confirm the terminal subsystem imports zero vendor modules and never modifies agent prompts, messages, tools, or MCP definitions.
  - User sees: Prompt caching (`TokenUsage.cacheRead`) is completely unaffected across all eight vendors (no vendor-specific code path exists).
- **T11 (Cross-platform shell and packaging consistency; category: macOS, Windows, and Linux).**
  - First: Run `resolveInteractiveShell`, `buildTerminalEnv`, `makeTerminalOwnerTag`, and PTY spawn, resize, and teardown tests across `darwin`, `linux`, and `win32`.
  - Next: Verify `stage-runtime-common.ts` preserves only the target `@lydell/node-pty-*` prebuild under `--ignore-scripts` and desktop packaging succeeds.
  - User sees: Interactive shell resolution, resize, exit code propagation, and zero-orphan teardown behave consistently across macOS, Windows, and Linux.
- **T12 (Wide and narrow desktop, `QuotaPopover` coexistence, `390x844` touch mobile, multi-computer mesh, Feishu, and `hub` CLI; category: cross-entry-point and layout coverage).**
  - First: Test `1440x900`, `960x560`, all four UI scales, `QuotaPopover` while a terminal runs collapsed in background, `390x844` touch mobile, and a remote mesh computer (`/d/:device/api/terminals/...`).
  - Next: Verify layout, touch targets, remote proxy streaming, and offline read-only gating.
  - User sees: Desktop keeps `0` `ui:polish` machine warnings and `QuotaPopover` floats cleanly without colliding with the header trigger; mobile renders `DialogContent fullScreen` with `>= 44px` touch keys (`Ctrl+C`, `Tab`, `Esc`, `↑`, `↓`, `Clear`) above `--bottom-inset` and zero horizontal overflow; remote mesh proxies interactively when online and disables cleanly when offline. Feishu and `hub` CLI omit interactive terminals because Feishu cards are asynchronous chat surfaces and `hub` CLI already executes inside an agent shell.

#### Matching `REVIEW.md` rules from `origin/main`

Every rule in `git show origin/main:REVIEW.md` whose `Trigger:` matches a changed path is satisfied as follows:

1. **`Child processes are tracked and gone before cleanup`** (`src/daemon/process-ledger.ts`, `src/daemon/platform/**`): Every PTY PID is tracked via `ProcessLedger.track(..., { leaderOnly: true })`; `TerminalManager.shutdown()` stops all PTYs and awaits exit before `processLedger.shutdown()` in `src/daemon/daemon.ts`.
2. **`Detached child processes and temp dirs stay inside the session boundary`** (`src/daemon/platform/process-tag.ts`, `src/daemon/resources/**`): Every PTY inherits `ENV_SESSION_OWNER_TAG=term<id>:<folderId>:<nonce>` from `makeTerminalOwnerTag`, and `SessionProcessReaper` recognizes `term<id>` tags while excluding `TerminalManager.activeTagIds()`.
3. **`Restart recovery finishes what the last run left`** (`src/daemon/daemon.ts`, `src/daemon/platform/process-tag.ts`, `src/daemon/process-ledger.ts`): Terminal PIDs and start times persist in `ProcessLedger` and carry the persisted data-directory nonce so `reapStale()` kills crash leftovers on startup.
4. **`Async work stops touching the ledger after shutdown starts`** (`src/daemon/daemon.ts`, `src/daemon/resources/**`): `TerminalManager.shutdown()` marks `closing` immediately, rejects new `open()` calls with `shutting_down`, cancels idle and kill timers, and awaits exit before SQLite closes.
5. **`Growing data has a cap in limits.ts`** (`src/shared/limits.ts`, `src/web/limits.ts`, `src/daemon/ui-server/**`): All 17 terminal constants live in `src/shared/limits.ts` and `src/web/limits.ts`; scrollback, concurrency, input frames, backpressure, and pane heights are strictly bounded.
6. **`Front-end selectors return stable references`** (`src/web/App.tsx`, `src/web/selectors.ts`, `src/web/shell-model.ts`): Terminal state lives in an isolated Zustand store; `Conversation` receives primitive booleans and keeps `MessageList` and `DraftComposer` mounted across terminal toggles, verified in `src/web/streaming.test.tsx`.
7. **`Stale in-flight queries never overwrite fresh mutations`** (`src/web/**`): Terminal actions correlate strictly by server-issued `terminalId` and monotonic `requestSeq` in `src/web/terminal-model.ts`, never wall-clock timestamps.
8. **`A result is matched to its request by an id both carry`** (`src/web/**`, `src/daemon/**`): Every `open`, `attach`, `resize`, `exit`, and `close` event carries `terminalId`, and `POST /api/pms/:id/terminals` carries optional `clientId` and idempotently reattaches to the PM's active session. The client generates a new ID for an explicit open. After exit, the daemon rejects completed IDs for five minutes and caps the request cache at 4,096 entries.
9. **`Interface changes come with a real-browser render`** (`src/web/components/**`, `src/web/styles.css`, `src/web/ui/**`): Both planning (8 rendered 2x Chromium prototype PNGs in `/tmp/bellwood-terminal-bottom-pane/proto/`) and implementation (`pnpm verify`, `pnpm ui:polish`, and Playwright start-to-finish sequences across `1440x900`, `960x560`, and `390x844`) verify real browser rendering.
10. **`A rewrite keeps what the old code guaranteed`** (`src/web/**`): `WorkPanel`, `Conversation`, `SideChatHeaderButton`, `AppRail`, `QuotaPopover`, `machine:composer-row` at rest, and `Composer` `Escape` shortcuts keep every existing guarantee, with `Escape` explicitly scoped out of `[data-terminal-pane]`.
11. **`Tests wait for events, not for time`** (`**/*.test.ts`, `**/*.test.tsx`): All terminal tests use fake timers (`vi.useFakeTimers`) for idle TTL and event promises for PTY output and exit, with zero fixed sleeps.
12. **`Planned acceptance scenarios cover every requirement and pass real tests`** (`**`): Every scenario `T1` through `T12` has runnable real-fixture tests in the four acceptance test files and a recorded pre-implementation failing baseline.

#### Real-environment acceptance plan

- **Local isolated Bellwood instance + Playwright (desktop `1440x900`, `960x560`, all four UI scales, and mobile `390x844`):** Start a real daemon in a temporary `AGENT_HUB_HOME` with a real git project folder, record start-to-finish screenshot sequences and video proving resting `0px` footprint, header hover, bottom-pane expansion alongside chat and `WorkPanel`, vertical drag resize and double-click reset, `960x560` readability at `Compact` and `XL`, live `cd` + `pwd` across collapse/reopen with green background dot, `QuotaPopover` coexistence, non-zero exit recovery with `Restart`, `End` zero-orphan teardown (`ps` verification), and `390x844` full-screen touch keybar.
- **Prompt-cache hard gate:** Because this feature adds zero prompt, message, tool, or MCP changes across all eight vendors, no vendor prompt-cache regression path exists; implementation verifies via `git diff` that `src/daemon/prompt.ts` and `src/vendors/` remain untouched.
- **Multi-computer mesh and cross-platform packaging:** Run the mesh proxy terminal test on the resident two-computer test bench (`pnpm tester`, `.agents/skills/tester/SKILL.md`), and verify Linux and Windows native PTY + desktop installer jobs via cloud CI (`node scripts/wait-checks.ts <PR>`).

#### Commands and visual checks

- **Planning baseline commands:**
  - `pnpm typecheck`
  - `pnpm lint`
  - `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts src/direct-dependencies.test.ts src/web/web-guard.test.ts src/web/ui-scale.test.tsx` (all unchanged guards must pass)
  - `pnpm exec vitest run src/daemon/terminal/manager.test.ts src/daemon/ui-server/routes-terminals.test.ts src/web/terminal-model.test.ts src/web/terminal.test.tsx` (all new behavior tests must fail at skeleton `Not implemented`)
- **Implementation verification commands:**
  - `pnpm lint && pnpm typecheck && pnpm test:related && pnpm verify`
  - `pnpm ui:polish shots` (confirm `0` machine warnings across desktop and mobile, including `960x560` and all four scales)
  - `node scripts/wait-checks.ts <PR>` (required because implementation adds platform-specific native PTY and desktop packaging rules for macOS, Windows, and Linux)
- **Planning 2x visual prototype set (`/tmp/bellwood-terminal-bottom-pane/proto/`):**
  1. `01-desktop-resting.png`: Resting desktop workbench (`1440x900`, Default scale) showing `0px` terminal footprint, quiet monochrome `>_` header icon beside `SideChatHeaderButton` and `WorkPanelToggle`, and level `machine:composer-row`.
  2. `02-desktop-entry-hover.png`: Header `>_` trigger hovered with subtle `--hover` fill and crisp `Terminal (Ctrl+\`)` tooltip.
  3. `03-desktop-bottom-pane-active.png`: Expanded warm-paper (`#f7f4ed`) bottom pane below chat composer (`~35%` height) with chat stream, composer, terminal, and right `WorkPanel` Task Graph all simultaneously readable and interactive with zero modal scrim.
  4. `04-desktop-bottom-pane-dragged-tall.png`: Bottom pane dragged taller (`~58%` height) showing active horizontal resize pill on the `1px` divider, extended `git diff` / test output, and intact readable chat + composer above.
  5. `05-desktop-min-height-560.png`: Minimum `960x560` desktop window with bottom pane expanded, proving clamped height keeps upper chat, composer, 5+ terminal rows, and right `WorkPanel` readable with zero clipping or horizontal overflow.
  6. `06-desktop-bottom-pane-exited-error.png`: Non-zero exit (`Shell exited with code 1`) with readable scrollback above a full-bleed `--danger-soft` recovery strip and small primary `Restart` button.
  7. `07-desktop-collapsed-keepalive-quota.png`: Bottom pane collapsed back to `0px` with zero residue while the shell stays alive in background (`8px` green dot on header `>_`) alongside an open `QuotaPopover`.
  8. `08-mobile-terminal-390x844.png`: `390x844` touch screen rendering `DialogContent fullScreen` with warm-paper canvas and single-row `44px` touch accessory keys (`Ctrl+C`, `Tab`, `Esc`, `↑`, `↓`, `Clear`) above the safe bottom inset.
