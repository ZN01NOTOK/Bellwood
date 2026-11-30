# Desktop side-by-side squeeze layout and minimum window width

> Snapshot: 2026-11-30 (commit `626df6eb`)
>
> **Superseded in part by [Desktop zero-clip floor and dynamic native minimum window width](desktop-zero-clip-floor-design.md):** The `.desktop-viewport` horizontal-scroll overflow fallback, inline `minWidth` push-out, and static `960x560` native minimum window width below have been retired because they clipped the right work panel under `Large`/`XL` scales and narrow browser viewports. See `desktop-zero-clip-floor-design.md` for dynamic per-scale native `minSize` sync (`876 / 960 / 1040 / 1120 x 560`) and the zero-overflow responsive fallback (auto-collapse `ProjectList` first to preserve side-by-side `Conversation + WorkPanel`, and full `.shell-frame` sheet below the chat-plus-panel floor).

Opening the right work panel on a desktop computer should squeeze the adjacent columns down to readable minimums instead of replacing the conversation, and shrinking a desktop window should never morph the workbench into the phone layout.

## Plan review and decisions

### Files to review

- [docs/desktop-shell-squeeze-design.md](desktop-shell-squeeze-design.md): Root-cause audit, approach comparison, column width math across all four interface scales, deletions, and verification plan.
- [docs/README.md](README.md): Indexes this design document under Standards.
- [src/web/limits.ts](../src/web/limits.ts): Adds `DESKTOP_WINDOW_MIN_PX` (`960x560`) alongside the existing shell width constants.
- [src/web/shell-layout.ts](../src/web/shell-layout.ts): Exports the typed `DesktopShellMode`, `DesktopShellFloor`, `desktopMinWidthPx`, and `useDesktopShellFloor` skeleton contracts.
- [src/web/desktop-squeeze.test.tsx](../src/web/desktop-squeeze.test.tsx): Executable acceptance tests (failing against the pre-implementation skeleton for new and changed behavior, passing for unchanged regression rules).
- Prototype screenshots in `/tmp/desktop-squeeze-context/prototypes/`: Headless Chromium 2x renders of the current 1084px overlay defect versus the new side-by-side layout at 1084px, 960px (panel closed, panel open, Worker detail, and all four interface scales), 1036px (Large 4-column floor), 1117px (XL 4-column floor), 1440px, and 700px narrow desktop browser fallback.

### Project Manager plan review

- **Quoted user sentence coverage**: Every clause in Section 1 maps to executable scenarios in Section 8 (no overlay on opening the right panel at 1084px or 960px, side-by-side squeeze down to readable minimums, native desktop minimum window size, and desktop browser narrowing never turning into the phone shell).
- **Verification category completeness**: Section 8 covers all ten categories required by `docs/plan-standard.md`, including every `REVIEW.md` rule whose `Trigger:` matches a planned file, and states one-sentence non-applicability reasons where a category does not apply (prompt-cache `TokenUsage.cacheRead`, Feishu cards, and `hub` CLI).
- **Structurally distinct candidates**: Section 3 compares three structurally different architectures (patching the existing `stack` tier, replacing `stack` and width-driven mobile switching with a unified side-by-side desktop floor, and adding a dynamic native-window IPC bridge).

### Decisions needed

Four user-visible behavior and geometry rules need sign-off before implementation begins (rendered in `/tmp/desktop-squeeze-context/prototypes/`):

1. **Remove desktop overlay stacking completely.** Clicking the top-right work panel toggle, clicking a PM header to open `Info`, or opening a Worker detail view on desktop always squeezes the PM list, conversation, and work panel side by side. It never hides or covers the conversation pane (`01-before-1084-stack-bug.png` versus `02-after-1084-side-by-side.png`).
2. **Raise native desktop window minimum from `860x560` to `960x560` (superseded by dynamic per-scale sync in [desktop-zero-clip-floor-design.md](desktop-zero-clip-floor-design.md)).** Native macOS and Windows apps now synchronize `minSize` dynamically per interface scale (`876x560` Compact, `960x560` Default, `1040x560` Large, `1120x560` XL).
3. **Never switch desktop pointers to the phone shell; keep zero horizontal overflow below the four-column floor (superseded by auto-collapsed `ProjectList` + full-sheet compact mode in [desktop-zero-clip-floor-design.md](desktop-zero-clip-floor-design.md)).** Narrow desktop browsers stay in `data-shell="desktop"` without `.desktop-viewport` horizontal scrolling: between the chat-plus-panel floor (`690 / 754 / 818 / 882px`) and the four-column floor, opening `WorkPanel` auto-collapses `ProjectList` into a header toggle so `Conversation` and `WorkPanel` remain 100% side by side; only below the chat-plus-panel floor does `WorkPanel` take the full `.shell-frame` sheet beside `AppRail` (`data-layout="sheet"`) with zero partial-overlay text slicing. Real touch phones (`pointer: coarse` with short edge under `600px`) keep the mobile shell unchanged.
4. **Compact minimum and balanced default widths.** `SHELL_LIST_REM.min` lowers from `13.75rem` to `11.5rem` (keeping `default: 16.5rem`, `max: 25rem`), `SHELL_CHAT_MIN_REM` lowers from `30rem` to `20rem`, and `SHELL_PANEL_REM` updates from `{ min: 22.5, default: 40, max: 50 }` to `{ min: 18, default: 28, max: 50 }` so the 1440px view splits cleanly between chat (`573px`) and work panel (`490px`) while users can still drag the panel up to `50rem` (`10-regular-1440-panel-open.png`, `11-min-960-default-worker-detail.png`).

---

## For Workers and reviewers

### 1. User goal

> 「有问题，在我的页面这么大的时候，点击右上角worker，就会完全吧这个聊天页面覆盖了，很奇怪，并且我不希望在电脑上缩小了就变成手机形状
> 不可以点击左上角结果吧这个聊天页面覆盖，压一下就好了，然后压缩有最小的限制和slack一样就行，最小的时候，界面也都能显示」

Opening the right work panel on desktop must squeeze the visible columns side by side down to clean minimum widths instead of covering the chat pane. Shrinking a desktop window must stop at a usable desktop minimum on native apps (or hold readable desktop columns in a browser) and must never morph into the phone layout.

### 2. Current state and history

#### Design history

The current desktop shell layout is a stack of four incremental patches built on two conflicting premises:

1. **PR #407 (`9dd20f40`) and PR #439 (`8ea09acb`)** built the four-region wood workbench (`AppRail`, `ProjectList`, `Conversation`, and a `22.5rem` minimum side panel) with a `stack` fallback tier whenever all four columns did not fit beside a `30rem` conversation minimum.
2. **PR #445 (`596b5b1c`)** replaced the Pieces rail with the wide work panel and set `SHELL_PANEL_REM = { min: 22.5, default: 40, max: 50 }` (`src/web/limits.ts:14`) while leaving `SHELL_CHAT_MIN_REM = 30` (`src/web/limits.ts:15`).
3. **PR #448 (`f6ab7798`)** shifted the `Default` root font size up from `16px` to `17.5px` (`src/web/ui-scale.ts:9`), kept `ProjectList` open at every width, and changed `useMobileShell()` (`src/web/shell-layout.ts:165-170`) from touch-phone detection alone to `touch || narrow`, switching mouse windows narrower than `sideBySideMinPx(remPx)` (`676px` at Default, `791px` at XL) into `MobileWorkbench`. Shifting `Default` to `17.5px` simultaneously pushed the four-column `stack` threshold from `1142px` to `1249px` (`src/web/shell-layout.test.ts:62-65`).
4. **PR #452 (`3542ab5e`)** added `Surface` and `SurfaceOutlet` (`src/web/shell-surfaces.tsx`) to keep drafts and editors mounted across the width-driven desktop-to-mobile flip, and **PR #465 (`12ecc502`)** added `preserveWidth` on `<Pane>` (`src/web/ui/resizable.tsx:21`, `src/web/App.tsx:122`) to stop `ProjectList` from jumping in width whenever entering `stack` unmounted `<Pane id="chat">`.

The original premise that the side panel needed a `22.5rem` minimum beside a `30rem` chat minimum broke down once `Default` moved to `17.5px`. Any desktop window under `1249px`, including half-screen windows and the user's `1084x742` native macOS window, now triggers `stack` and hides the conversation behind the work panel.

#### Core concepts

- **Active state and writers**:
  - `agent-hub.uiScale` (`src/web/ui-scale.ts`): Written by `saveUiScale`; read by `styles.css` (`html[data-ui-scale]`) and `readRootRemPx` (`src/web/shell-layout.ts:56`).
  - `agent-hub.paneWidths` (`src/web/pane-widths.ts`): Written by `usePaneWidths.commit` / `reset` on user drag or separator double-click; clamped to `SHELL_LIST_REM` and `SHELL_PANEL_REM`.
  - `agent-hub.rightRail` (`src/web/shell-model.ts`): Tracks whether the user explicitly closed the work panel; `workPanelOf` (`src/web/side-panel.ts`) derives whether `desktopPanel` is open.
  - Native window minimum bounds: Hardcoded independently in `apps/macos/MainWindowController.swift:120` (`860x560`) and `apps/windows/crates/fusa-desktop/src/lib.rs:265` (`860.0x560.0`), and duplicated in `scripts/verify-shell-widths.ts:10`, `scripts/verify-settings-keyboard.ts:12`, and `test/ui-polish/limits.ts:9`.
- **Duplicated facts**:
  - Conversation minimum exists in two constants (`SHELL_CHAT_MIN_REM = 30` and `SHELL_CHAT_USABLE_REM = 20` in `src/web/limits.ts:15-18`) because `chatMinRemOf` (`src/web/shell-layout.ts:119-126`) dynamically relaxes `30rem` toward `20rem` only when the panel is closed, whereas `shellTierOf` (`src/web/shell-layout.ts:105-110`) insists on the full `30rem` when the panel is open.
- **Missing concept**:
  - There is no single `DesktopShellFloor` (`desktopMinWidthPx(remPx, mode)`) that computes the exact whole-pixel minimum width for the active desktop column set (`"router"`, `"chat"`, `"chat-panel"`) and enforces it both in the CSS desktop viewport and in the native window-minimum guard test.

#### Verified evidence

- `[Measured]` Inspecting `/tmp/desktop-squeeze-context/user-shot.png` with `sharp` showed a `3456x2234` Retina screenshot (`1728x1117` logical points) with the native macOS Bellwood window sized to `2168x1483` pixels (`1084x742` logical points).
- `[Measured]` Reading `src/web/shell-layout.ts:105-110` and `src/web/limits.ts:12-22` confirmed that at `Default` (`17.5px`), `shellTierOf` computes `4.5*17.5 + 6 + 13.75*17.5 + 30*17.5 + 4 + 22.5*17.5 = 1248.125px`. At `1084px`, `shellTierOf` returns `"stack"`.
- `[Measured]` Reading `src/web/App.tsx:128-155` and `src/web/WorkbenchSurfaces.tsx:231-232` confirmed that when `stackPanel` is true, `<Pane id="chat">` is not rendered and `<Surface id="conversation">` receives `visible={false}`, hiding the conversation inside `<Activity mode="hidden">` while `<Pane id="panel">` fills the entire area beside `ProjectList`.
- `[Measured]` Reading `src/web/shell-layout.ts:133-170` confirmed that `useMobileShell()` returns `useMediaQuery(MOBILE_SHELL_QUERY) || useMediaQuery(narrowShellQueryOf(remPx))`, flipping desktop mouse windows into `MobileWorkbench` below `618px` (`Compact`), `676px` (`Default`), `733px` (`Large`), and `791px` (`XL`).
- `[Measured]` Reading `src/web/ui/resizable.tsx:87-105` confirmed two constraints in `computePaneLayout`: bounded panes (`list`, `panel`) claim their `defaultRem` before flexible panes (`chat`) receive surplus above `minRem`, and any negative `remainingPx` (even `-0.01px` from subpixel rounding) returns `null` and aborts layout reconciliation. Lowering `SHELL_CHAT_MIN_REM` from `30` to `20` without also lowering `SHELL_PANEL_REM.default` from `40` would let the work panel claim `700px` at `1440px` and compress chat down to `362px`.
- `[Measured]` Reading `src/web/components/WorkPanel.tsx:34-72` and `src/web/styles.css:1587-1649` showed `WorkPanelHeader` renders `pl-5` (`20px`) + `Active 99` (`58px`) + `gap-5` (`20px`) + `Completed 300` (`93px`) + `gap-5` (`20px`) + `Info` (`25px`) + `gap-2` (`8px`) + `Close` (`28px`) + `pr-3` (`12px`) = `284px` at a `16px` root (`17.75rem`). At `18rem` (`288px` at Compact), tightening header padding to `1rem 0.625rem` and tab gap to `1rem` under `@container work-panel (max-width: 22rem)` reduces required width to `270px` (`16.875rem`), leaving `18px` of margin even with three-digit counts.
- `[Measured]` Reading `apps/macos/MainWindowController.swift:120` and `apps/windows/crates/fusa-desktop/src/lib.rs:265` confirmed both native shells hardcode `860x560` as the minimum window size. Reading `apps/windows/crates/fusa-desktop/src/lib.rs:41-49` confirmed `ensure_bootstrap_caller` intentionally blocks the daemon web origin from invoking Tauri commands.

### 3. Reference designs and approach comparison

#### Reference designs

1. **Slack Desktop and Web** ([Slack accessibility layout overview](https://slack.com/help/articles/115003483207-Accessibility-in-Slack)): Enforces a hard OS minimum window width on the native desktop client so workspace rail, channel list, main message stream, and right thread pane squeeze smoothly down to compact column minimums without breaking typography or turning a desktop window into the mobile tab-bar interface.
2. **Discord Desktop and Web** ([Discord desktop layout architecture](https://support.discord.com/hc/en-us/articles/216140987)): Sets a desktop minimum window floor around `940px` so server rail (`72px`), channel sidebar, central chat stream, and right side panel sit side by side cleanly; shrinking a desktop browser narrower than the floor keeps desktop chrome instead of morphing into a phone navigation bar.
3. **VS Code Desktop** ([VS Code User Interface](https://code.visualstudio.com/docs/getstarted/userinterface)): Assigns explicit minimum widths to the Activity Bar, Primary Sidebar, Editor Group, and Secondary Sidebar, shrinking flexible space first and bounding native windows rather than replacing the primary editor when opening a secondary panel.

#### Candidate comparison

| Dimension | Candidate A: Lower `stack` threshold only (patch) | Candidate B: Unified always-side-by-side desktop shell + `960x560` native floor + CSS horizontal-scroll fallback (Recommended, day-one design) | Candidate C: Dynamic native window `minSize` IPC bridge + Candidate B web floor |
| --- | --- | --- | --- |
| Opening right panel at `1084px` (`Default`) | Side by side, but still covers chat below `955px` or under `Large`/`XL` | Always side by side at every desktop width and scale; zero overlay | Always side by side, but forces OS window to jump outward when opening panel under `Large`/`XL` |
| Shrinking desktop browser below floor | Still flips into phone shell with bottom `TabBar` | Stays in desktop shell; locks columns at readable `min-width` with horizontal pan | Same web fallback as Candidate B |
| Native window minimum | `860x560` | `960x560` (fits all 4 columns with zero scroll at `Compact` `874px` and `Default` `955px`) | Dynamically mutates `NSWindow.minSize` and Tauri `set_min_size` over IPC |
| Codebase complexity | Retains `stack`, `preserveWidth`, `sideBySideMinPx`, `narrowShellQueryOf`, and dual chat minimums | Deletes `stack`, `preserveWidth`, `sideBySideMinPx`, `narrowShellQueryOf`, and `SHELL_CHAT_USABLE_REM` | Adds macOS `WKScriptMessageHandler` plus a new Windows Tauri command bypassing `ensure_bootstrap_caller` |
| Security boundary | Unchanged | Unchanged; zero new native IPC surface | Widens daemon-origin IPC permissions on Windows |

**Recommendation**: Candidate B is the day-one design. It fixes both root causes directly, removes the `stack` and `preserveWidth` workaround layers, keeps macOS and Windows aligned on a single `960x560` minimum with no window-size jumping, and requires zero new native IPC privileges.

#### Design red flags screen

Checked against `.agents/skills/architect/references/design-red-flags.md`:

- **Two ways to do one task**: Eliminated by deleting `stack` on desktop and removing width-based mobile shell switching, leaving one desktop column layout and one touch-phone shell rule (`MOBILE_SHELL_QUERY`).
- **Split ownership / Hand-synced list**: `SHELL_*` constants in `src/web/limits.ts` and `desktopMinWidthPx` in `src/web/shell-layout.ts` own all column minimums; `DESKTOP_WINDOW_MIN_PX` is guarded against `MainWindowController.swift` and `fusa-desktop/src/lib.rs` by an automated test that fails on drift.
- **Shallow module / Pass-through method**: `desktopMinWidthPx` and `useDesktopShellFloor` encapsulate scale tracking, mode-dependent chrome sums (`frame`, `gap`), and reference memoization behind two exports instead of exposing separate `shellTierOf`, `chatMinRemOf`, `sideBySideMinPx`, and `narrowShellQueryOf` helpers.
- **Information leakage**: `App.tsx` and `WorkPanel.tsx` no longer branch on `"stack"` or pass `preserveWidth` into `Pane` to compensate for internal `react-resizable-panels` unmount jumps.

#### Column width table across all four interface scales

Formula:

- `router`: `rail (4.5rem) + chatMin (20rem) + frame (6px) = 24.5rem + 6px`
- `chat` (work panel closed): `rail (4.5rem) + list.min (11.5rem) + chatMin (20rem) + frame (6px) = 36rem + 6px`
- `chat-panel` (work panel open): `rail (4.5rem) + list.min (11.5rem) + chatMin (20rem) + panel.min (18rem) + frame (6px) + gap (4px) = 54rem + 10px`

| Scale | Root px | Rail (`4.5rem`) | List min (`11.5rem`) | Chat min (`20rem`) | Panel min (`18rem`) | `router` floor | `chat` floor | `chat-panel` floor | Behavior in `960px` native window |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Compact (`sm`) | `16.0` | `72.0` | `184.0` | `320.0` | `288.0` | `398px` | `582px` | `874px` | Superseded by dynamic native `876x560` floor in `desktop-zero-clip-floor-design.md` |
| Default (`md`) | `17.5` | `78.75` | `201.25` | `350.0` | `315.0` | `435px` | `636px` | `955px` | Dynamic native `960x560` floor in `desktop-zero-clip-floor-design.md` |
| Large (`lg`) | `19.0` | `85.5` | `218.5` | `380.0` | `342.0` | `472px` | `690px` | `1036px` | Superseded by dynamic native `1040x560` floor and browser zero-clip fallback in `desktop-zero-clip-floor-design.md` |
| XL (`xl`) | `20.5` | `92.25` | `235.75` | `410.0` | `369.0` | `509px` | `744px` | `1117px` | Superseded by dynamic native `1120x560` floor and browser zero-clip fallback in `desktop-zero-clip-floor-design.md` |

At `1440px` (`Default` `17.5px`), opening the work panel with `SHELL_LIST_REM.default = 16.5` (`288.75px`) and `SHELL_PANEL_REM.default = 28` (`490px`) gives `Conversation` `572.5px` (`32.7rem`). At `1084px` (`Default`, matching `/tmp/desktop-squeeze-context/user-shot.png`), `ProjectList` stays at `288.75px` with zero jump, `Conversation` takes `350px` (`20rem`), and `WorkPanel` takes `356.5px` (`20.4rem`).

### 4. Performance and bounds

1. **Invalidation**: `useDesktopShellFloor` subscribes to `subscribeUiScale` and a `MutationObserver` on `document.documentElement` (`data-ui-scale`, `style`), disconnecting both on unmount. No failed or empty lookup is cached.
2. **Upper bounds**: This change adds no growing in-memory collection or API payload. `agent-hub.paneWidths` in `localStorage` remains a two-key object (`{ list, panel }`) clamped to `[min, max]`. One-month volume sizing (300 finished Workers in `Completed`, 30,000 messages, 50,000 step logs) is verified against `WorkPanelHeader` (`Active 99`, `Completed 300`, `Info`, `Close`) at `18rem` minimum width.
3. **Stable front-end references**: `useDesktopShellFloor(mode)` memoizes its returned `DesktopShellFloor` object with `useMemo(() => ({ minWidthPx, chatMinRem, remPx }), [minWidthPx, chatMinRem, remPx])`, so `DesktopWorkbench` and `memo` children (`Conversation`, `ProjectList`, `ActiveTab`) receive stable props and `src/web/streaming.test.tsx` keeps zero extra re-renders on background Worker pulses.
4. **Measured verification**: Before-and-after Playwright measurements confirm zero horizontal scroll at `>= desktopMinWidthPx(remPx, mode)`, zero column overlap, composer alignment (`<= 0.5px` top/bottom/height delta between main chat and Worker detail at `960px` and `1440px`), and zero extra re-renders in `src/web/streaming.test.tsx`.

| Constant | File | Old value | New value | Rationale |
| --- | --- | --- | --- | --- |
| `SHELL_LIST_REM` | `src/web/limits.ts` | `{ min: 13.75, default: 16.5, max: 25 }` | `{ min: 11.5, default: 16.5, max: 25 }` | Fits ~9 CJK or ~18 Latin chars plus avatar at minimum; keeps wide default and max |
| `SHELL_CHAT_MIN_REM` | `src/web/limits.ts` | `30` (with `SHELL_CHAT_USABLE_REM = 20`) | `20` | Single source of truth for usable conversation minimum (~42 Latin or ~22 CJK chars per line) |
| `SHELL_PANEL_REM` | `src/web/limits.ts` | `{ min: 22.5, default: 40, max: 50 }` | `{ min: 18, default: 28, max: 50 }` | Fits `Active 99`, `Completed 300`, `Info`, and `Close` cleanly at minimum; balanced 54/46 split at `1440px` |
| `DESKTOP_WINDOW_MIN_PX` | `src/web/limits.ts` | None (`860x560` hardcoded in Swift/Rust) | `{ width: 960, height: 560 }` | Fits 4 columns with zero scroll at `Compact` (`874px`) and `Default` (`955px`) |

### 5. Cross-vendor and cross-platform unification

- **Cross-vendor**: Shell geometry, pane squeezing, and viewport floors are completely vendor-neutral. All eight registered vendors in `src/shared/vendors.ts` (`claude`, `codex`, `pi`, `agy`, `cursor`, `opencode`, `kimi`, `deepseek`) render through the same `Conversation`, `WorkPanel`, and `InfoTab` components. A future vendor implements nothing here.
- **Cross-platform**:
  - **macOS** (`apps/macos/MainWindowController.swift:120`): Updates `window.minSize = NSSize(width: 960, height: 560)`.
  - **Windows** (`apps/windows/crates/fusa-desktop/src/lib.rs:265`): Updates `.min_inner_size(960.0, 560.0)`.
  - **Linux and desktop browsers**: Browser windows cannot enforce OS `minSize`; `.desktop-viewport` horizontal scroll was retired in [desktop-zero-clip-floor-design.md](desktop-zero-clip-floor-design.md) in favor of zero-overflow responsive fallbacks (auto-collapsing `ProjectList` first to preserve side-by-side `Conversation + WorkPanel`, and using a full `.shell-frame` sheet below the chat-plus-panel floor) that keep `scrollWidth <= innerWidth` without switching to the phone shell.
  - A structural unit test in `src/web/desktop-squeeze.test.tsx` (and updated `src/web/shell-layout.test.ts`) reads both `MainWindowController.swift` and `fusa-desktop/src/lib.rs` and fails if either diverges from `DESKTOP_WINDOW_MIN_PX`.

### 6. Deletions

Deleted in the implementation step so superseded overlay and narrow-mouse-mobile code paths never coexist with the new layout:

- `src/web/limits.ts`: Delete `SHELL_CHAT_USABLE_REM` (merged into `SHELL_CHAT_MIN_REM = 20`).
- `src/web/shell-layout.ts`: Delete `ShellTier`, `ShellFit`, `ShellFitInput`, `shellTierOf`, `chatMinRemOf`, `sideBySideMinPx`, `narrowShellQueryOf`, and `useShellFit`; simplify `useMobileShell()` to `useMediaQuery(MOBILE_SHELL_QUERY)`.
- `src/web/App.tsx`: Delete `stackPanel`, the `{!stackPanel && ...}` guard around `<Pane id="chat">`, the `stackPanel` conditional props on `<Pane id="panel">`, and `preserveWidth={stackPanel}` on `<Pane id="list">`.
- `src/web/WorkbenchSurfaces.tsx`, `src/web/components/WorkPanel.tsx`, `src/web/components/WorkPanelShell.tsx`: Narrow `panelLayout` / `layout` from `"side" | "stack" | "page"` to `"side" | "page"`; remove `visible={chrome.panelLayout !== "stack"}` on `<Surface id="conversation">` and `else if (layout === "stack") toggleRail(false)` in `PmWorkPanel`.
- `src/web/ui/resizable.tsx`: Delete `preserveWidth` on `PaneProps` / `PaneSpec` and the `liveRem` carryover workaround in `reconcile`.
- `test/ui-polish/limits.ts` and `test/ui-polish/screens.ts`: Update `VIEWPORTS.narrow.width` from `860` to `960`; remove `shell.stack`, the `[data-layout="stack"]` selector in `OPENED`, and `m-settings.w700-xl-*` phone-width mouse expectations.
- `docs/ui-standard.md`: Update sections 0, 12, 16, and 20 to remove `stack` tier, `SHELL_CHAT_USABLE_REM`, `sideBySideMinPx()`, and width-driven desktop-to-mobile switching, replacing them with the side-by-side squeeze rules, `960x560` minimum, and desktop browser horizontal-scroll floor.

### 7. Skeleton files

- `docs/desktop-shell-squeeze-design.md`: This design plan and verification specification.
- `docs/README.md`: Indexes `desktop-shell-squeeze-design.md` under Standards.
- `src/web/limits.ts`: Exports `DESKTOP_WINDOW_MIN_PX` (`960x560`) as the shared desktop window minimum constant (retaining current runtime `SHELL_*` values until implementation).
- `src/web/shell-layout.ts`: Exports `DesktopShellMode`, `DesktopShellFloor`, `desktopMinWidthPx`, and `useDesktopShellFloor` skeleton contracts with `throw new Error("Not implemented");` bodies.
- `src/web/desktop-squeeze.test.tsx`: Runnable acceptance and regression test suite covering every requirement, scale, dirty-data case, and native-bounds guard.

Files to modify during implementation (Step 2): `src/web/limits.ts`, `src/web/shell-layout.ts`, `src/web/ui/resizable.tsx`, `src/web/App.tsx`, `src/web/WorkbenchSurfaces.tsx`, `src/web/components/WorkPanel.tsx`, `src/web/components/WorkPanelShell.tsx`, `src/web/styles.css`, `apps/macos/MainWindowController.swift`, `apps/windows/crates/fusa-desktop/src/lib.rs`, `docs/ui-standard.md`, `scripts/verify-shell-widths.ts`, `scripts/verify-settings-keyboard.ts`, `test/ui-polish/limits.ts`, `test/ui-polish/screens.ts`, and existing layout tests (`src/web/shell-layout.test.ts`, `src/web/pane-widths.test.ts`, `src/web/ui/resizable.test.tsx`, `src/web/m3.test.tsx`, `src/web/mobile-shell.test.tsx`, `src/web/layout-switch.test.tsx`).

### 8. Verification plan

#### Acceptance scenarios

Every quoted user requirement and every required category from `docs/plan-standard.md` maps to executable scenarios below:

1. **Opening WorkPanel at user's window width (`1084x742`, Default) squeezes side by side without covering chat** (maps to: "点击右上角worker，就会完全吧这个聊天页面覆盖了", "压一下就好了"):
   - First: Open a PM conversation at `1084x742` (`Default` scale) with the work panel closed.
   - Next: Click the top-right `Show work panel` button (and also test clicking the PM header to open `Info`, and clicking a Worker row).
   - User sees: `AppRail`, `ProjectList` (width unchanged at `289px`), `Conversation` (`350px`), and `WorkPanel` (`357px`, `data-layout="side"`) all visible side by side with zero overlay and zero horizontal scroll.
2. **Minimum desktop window (`960x640`, Default and Compact) fits all four columns cleanly** (maps to: "压缩有最小的限制和slack一样就行，最小的时候，界面也都能显示"):
   - First: Open a PM conversation at `960x640` at `Default` (`17.5px`) and `Compact` (`16px`) with the work panel closed, then click `Show work panel`.
   - Next: Inspect `Active` (graph switches to vertical list automatically), `Completed`, `Info`, and Worker detail, and click an ask step inside `Active`.
   - User sees: All four columns fit inside `960px` with zero horizontal scroll (`scrollWidth <= 960`), zero clipping in `WorkPanelHeader`, aligned chat and Worker composers (`<= 0.5px` vertical delta), and clicking an ask step focuses the visible chat ask card without closing the panel.
3. **Desktop browser narrowed below the floor (`700px`, `480px`) never becomes a phone shell** (maps to: "我不希望在电脑上缩小了就变成手机形状"):
   - First: Open a PM conversation on a desktop pointer (`pointer: fine`) at `1280x800` with the work panel closed, then open the work panel.
   - Next: Narrow the browser viewport to `700x740` and `480x740` (both panel closed and panel open) across `Compact`, `Default`, `Large`, and `XL`.
   - User sees: `data-shell="desktop"` stays active at every width (no bottom phone `TabBar`), `[data-shell="desktop"]` holds `minWidth = desktopMinWidthPx(remPx, mode)`, every pane remains readable and uncrushed, and `.desktop-viewport` provides horizontal scroll only when viewport width is below the floor.
4. **Two consecutive turns in the same conversation**:
   - First: At `960x640` (`Default`) with `WorkPanel` open side by side, type and send turn 1 in the PM composer and wait for the reply.
   - Next: Type and send turn 2 in the same squeezed composer while `WorkPanel` remains open.
   - User sees: Both user bubbles and agent replies render inside the `350px` conversation pane with readable wrapping and zero overlap against `WorkPanel`.
5. **Restart in the middle of the operation**:
   - First: Drag `ProjectList` to `19rem` and `WorkPanel` to `34rem` at `1440px`, shrink the window to `960px`, and type an unsent draft in chat.
   - Next: Reload the page (and verify daemon restart in `pnpm verify`) while at `960px`, then widen back to `1440px`.
   - User sees: Saved `agent-hub.paneWidths` survives reload unmodified, `960px` opens cleanly side by side at squeezed widths, and widening to `1440px` restores the remembered `19rem` and `34rem` widths.
6. **State or configuration change while work or a notice waits in a queue**:
   - First: At `960x640` (`Default`) with an active Worker and a queued notice or open `QuotaPopover`, open `Settings` and change `Interface scale` from `Default` to `Large`, then `XL`, then `Compact`.
   - Next: Close `Settings` and observe the live workbench and incoming Worker update.
   - User sees: `useDesktopShellFloor` updates `[data-shell="desktop"]` `minWidth` immediately (`955px -> 1036px -> 1117px -> 874px`) without switching to mobile, dropping drafts, or hiding chat.
7. **Reopening a closed view after cached data becomes stale**:
   - First: Open `WorkPanel` (`Completed` tab) and `QuotaPopover` at `960x640`, then close both.
   - Next: Hold the subsequent refresh response open briefly and reopen `WorkPanel` and `QuotaPopover`.
   - User sees: Previously cached entries remain visible until the delayed response resolves, and pane widths stay stable with zero layout jump.
8. **Large data volume (one-month sizing)**:
   - First: Load the stress dataset / 300 finished Workers, long PM names, and multi-branch Task Graphs at `960x640` (`Default`, `WorkPanel` open).
   - Next: Inspect `ProjectList` (`11.5rem`), `WorkPanelHeader` (`Active 99`, `Completed 300`, `Info`, `Close` at `18rem`), virtualized `CompletedTab`, and `Conversation` Markdown/code blocks.
   - User sees: Zero header wrapping or clipping on three-digit counts, clean text truncation in `ProjectList`, horizontal scrolling confined inside code blocks and tables, and smooth scrolling across all columns.
9. **Malformed or dirty data**:
   - First: Seed `localStorage` with corrupt `agent-hub.paneWidths` (`"{broken"`, `[1, 2]`, `{"list": 5, "panel": 99}`, `{"list": null, "panel": "bad"}`), legacy widths (`{"list": 13.75, "panel": 40}`), and invalid `agent-hub.uiScale` (`"huge"`).
   - Next: Boot the workbench at `960x640` and call `desktopMinWidthPx(0, "chat-panel")` and `computePaneLayout` with subpixel shortfall (`availablePx = minSum - 0.5`).
   - User sees: Invalid values clamp or fall back to defaults without throwing, legacy widths stay valid and squeeze cleanly at `960px`, and subpixel rounding never aborts `computePaneLayout`.
10. **Cross-vendor coverage and prompt-cache preservation**:
    - First: Verify all eight registered vendors in `src/shared/vendors.ts` share the identical vendor-neutral shell layout (`Conversation`, `WorkPanel`, `InfoTab`).
    - Next: Confirm diff touches no agent prompt, message format, tool schema, or MCP definition.
    - Prompt-cache note: This UI-only layout change never modifies system prompts, tool/MCP lists, or sent messages, so the `TokenUsage.cacheRead` hard gate does not apply.
11. **Cross-platform coverage (macOS, Windows, Linux)**:
    - First: Run unit guard asserting `apps/macos/MainWindowController.swift` (`NSSize(width: 960, height: 560)`) and `apps/windows/crates/fusa-desktop/src/lib.rs` (`.min_inner_size(960.0, 560.0)`) both equal `DESKTOP_WINDOW_MIN_PX`.
    - Next: Verify macOS CI, Windows CI (including Cargo tests for `fusa-desktop`), and Linux Chromium browser fallback (`700px` narrow viewport).
    - User sees: Identical `960x560` native minimum on macOS and Windows, and clean non-morphing desktop browser behavior on Linux.
12. **Cross-entry-point and layout coverage**:
    - First: Check wide (`1440px`), user's medium (`1084px`), desktop minimum (`960px` closed and open across `Compact` through `XL`), narrow browser (`700px` closed and open), hover state on `ProjectList` row and `PaneHandle`, `QuotaPopover` at `960px`, empty state (`fresh` scenario), error state (`chat.failed` and `shell.load-error`), multi-computer rail (`two-devices` at `960px`), and real touch phone (`390x844`, `pointer: coarse`).
    - Next: Verify each surface renders cleanly with zero clipping and real touch phone keeps `MobileWorkbench` + bottom `TabBar`.
    - Non-applicable entry points: Feishu cards and the `hub` CLI do not render web shell panes, so desktop column squeezing cannot apply to them.
13. **Existing `REVIEW.md` rules from `origin/main` matched by planned paths**:
    - `Growing data has a cap in limits.ts` (`src/web/limits.ts`): All updated column limits and `DESKTOP_WINDOW_MIN_PX` live in `src/web/limits.ts` with no new unbounded collection.
    - `Front-end selectors return stable references` (`src/web/App.tsx`, `src/web/shell-layout.ts`): `useDesktopShellFloor` memoizes its return object by value fields and `App.tsx` keeps existing memoized slots (`toolbar`, `leading`, `notices`), verified by `src/web/desktop-squeeze.test.tsx` and `src/web/streaming.test.tsx`.
    - `Stale in-flight queries never overwrite fresh mutations` (`src/web/**`): No React Query cache writes are added or altered; existing `guardedQueryFn` paths remain untouched.
    - `Interface changes come with a real-browser render` (`src/web/components/**`, `src/web/ui/**`, `src/web/styles.css`): Plan includes 2x headless Chromium prototype screenshots now, and implementation runs full Playwright real-browser verification across `1440px`, `1084px`, `960px`, `700px`, and `390px` touch viewports.
    - `A rewrite keeps what the old code guaranteed` (`src/web/**`): Saved pane widths, drag/keyboard resize, double-click reset, composer alignment, keyboard focus rings, touch-phone shell, and multi-surface state preservation all survive; `stack` overlay and mouse-narrow-to-phone switching are explicitly retired per user request.
    - `A result is matched to its request by an id both carry` (`src/web/**`): No request/event matching logic is modified.
    - `Tests wait for events, not for time` (`**/*.test.ts`, `**/*.test.tsx`): Every acceptance test awaits DOM state or RAF-settled layout without fixed sleeps or wall-clock assertions.
    - `A guard detects changes to the behavior it protects` (`**/*.test.ts`, `**/*.test.tsx`, `scripts/**`): The native `DESKTOP_WINDOW_MIN_PX` guard reads the live `MainWindowController.swift` and `fusa-desktop/src/lib.rs` statements directly (failing right now against `860` as its own negative control).
    - `Planned acceptance scenarios cover every requirement and pass real tests` (`**`): Every scenario above maps to executable assertions in `src/web/desktop-squeeze.test.tsx` and Playwright checks in `scripts/verify-shell-widths.ts` / `scripts/verify-settings-keyboard.ts`.

#### Real-environment and real-CLI verification

- **Web flows (runnable locally on isolated daemon + headless Playwright)**: Every web scenario (1 through 9, and 12) runs against an isolated temporary `AGENT_HUB_HOME` seeded with `test/ui-polish/seed.ts` in Playwright Chromium (plus WebKit composer check in `pnpm verify --composer-layout`), capturing a start-to-finish screenshot sequence or MP4 recording of: `960px` closed, opening `WorkPanel`, switching `Active`, `Completed`, `Info`, and Worker detail, sending two turns, opening `QuotaPopover`, hover states, empty and error states, scale switch across `Compact`, `Default`, `Large`, and `XL`, narrow desktop browser `700px`, and real touch phone `390x844` (`hasTouch: true`, `pointer: coarse`). None of these web flows may claim `not verified`.
- **Real vendor CLI**: Not applicable to shell layout geometry; no vendor driver or CLI behavior changes.
- **Native desktop OS window resize handles (macOS `NSWindow` / Windows Tauri)**: Native Swift/Rust compilation and unit guards run in cloud macOS and Windows CI; interactive OS window-border dragging via Computer Use is recorded as `not verified` if no interactive macOS/Windows desktop GUI runner is attached during review.

#### Acceptance fixture corrections

The desktop acceptance fixture waits for the workbench control before locating the conversation landmark. Its jsdom geometry places the resize separators outside the composer, and its observer reports box sizes for the elements it observes. All 13 scenarios retain their original assertions. The stress fixture puts the first pending decision’s question on its own line and keeps the long rationale in the body so the Router can expand it.

#### Commands and visual checks

- **Planning step (Step 1) baseline commands**:
  - `pnpm typecheck` (exits 0)
  - `pnpm lint` (exits 0)
  - `pnpm exec vitest run src/web/desktop-squeeze.test.tsx` (confirms every new/changed-behavior acceptance test fails and every unchanged-rule regression test passes)
  - `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts src/web/shell-layout.test.ts src/web/pane-widths.test.ts src/web/ui/resizable.test.tsx` (confirms existing guards and tests pass untouched)
- **Implementation step (Step 2) verification commands**:
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm exec vitest run src/web/desktop-squeeze.test.tsx src/web/shell-layout.test.ts src/web/pane-widths.test.ts src/web/ui/resizable.test.tsx src/web/m3.test.tsx src/web/mobile-shell.test.tsx src/web/layout-switch.test.tsx src/web/streaming.test.tsx src/web/ui-scale.test.tsx src/docs-guard.test.ts src/code-hygiene.test.ts`
  - `pnpm test:related`
  - `pnpm verify`
  - `pnpm verify --composer-layout`
  - `node scripts/wait-checks.ts <PR>` (required because implementation modifies `apps/macos/` and `apps/windows/`)
