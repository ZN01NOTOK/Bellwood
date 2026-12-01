# Desktop zero-clip floor and dynamic native minimum window width

> Snapshot: 2026-11-30 (commit `e575118b`)

Shrinking the desktop workbench must never push the right work panel outside the window or cover the active conversation when chat and work panel can sit side by side, and the native macOS and Windows apps must lock and dynamically adjust their minimum window width to match the active interface scale so all four columns stay 100% visible at minimum size.

## Plan review and decisions

### Files to review

- [docs/desktop-zero-clip-floor-design.md](desktop-zero-clip-floor-design.md): Root-cause audit of the PR #538 right-panel clipping bug, approach comparison including auto-collapsing `ProjectList` first to preserve side-by-side chat and work panel, four-scale DPI-safe window minimum math, narrow-browser responsive tiers, native bridge security boundaries, deletions, and verification plan.
- [docs/desktop-shell-squeeze-design.md](desktop-shell-squeeze-design.md): Retires the obsolete `.desktop-viewport` horizontal-scroll fallback and static `960px` native floor clauses, pointing to this document.
- [docs/ui-standard.md](ui-standard.md): Syncs sections 0, 12, 16, and 20 with dynamic per-scale native minimum window sizes and the zero-clipping three-tier desktop layout (`all-columns`, `chat-panel`, `compact`).
- [docs/README.md](README.md): Indexes `desktop-zero-clip-floor-design.md` under Standards.
- [src/shared/limits.ts](../src/shared/limits.ts) and [src/shared/api.ts](../src/shared/api.ts): Adds cross-layer window minimum validation bounds, bridge timeout, `API_PATHS.desktopWindowMinSize`, `ENTRY_ONLY_API_PREFIXES` entry `"/api/desktop/"`, and request/response types.
- [src/web/limits.ts](../src/web/limits.ts), [src/web/shell-layout.ts](../src/web/shell-layout.ts), [src/web/desktop-window-bridge.ts](../src/web/desktop-window-bridge.ts), [src/web/client.ts](../src/web/client.ts), and [src/web/shell-model.ts](../src/web/shell-model.ts): Typed compiling skeletons for `DesktopViewportFit`, `DesktopPanePresentation`, `nativeWindowMinSizePx`, `desktopChatPanelMinWidthPx`, `desktopViewportFitOf`, `desktopPanePresentationOf`, `useDesktopViewportFit`, and the native `windowMinSize` sync bridge.
- [src/daemon/desktop-window.ts](../src/daemon/desktop-window.ts) and `src/daemon/ui-server/` (`schemas.ts`, `types.ts`, `context.ts`, `routes-session.ts`): Typed compiling skeleton for the loopback Windows bridge relay and `POST /api/desktop/window-min-size`.
- [src/web/desktop-zero-clip-floor.acceptance.test.tsx](../src/web/desktop-zero-clip-floor.acceptance.test.tsx) and [src/daemon/desktop-window.acceptance.test.ts](../src/daemon/desktop-window.acceptance.test.ts): Executable acceptance tests using real components and a real loopback HTTP bridge fixture (failing against the pre-implementation skeleton for new and changed behavior, passing for unchanged regression rules).
- 2x headless Chromium prototype screenshots in `/tmp/desktop-clip-fix/proto/`: Side-by-side before/after evidence covering Default (`960px`), Large (`960px` before versus `1040px` after), XL (`960px` before versus `1120px` after), `839px` narrow browser before (clipped) versus after (auto-collapsed `ProjectList` with `Show project list` button and `Conversation + WorkPanel` 100% side by side), `640px` ultra-narrow browser full-sheet `WorkPanel` and full-sheet `Conversation` (zero partial-drawer text slicing), `QuotaPopover`, and `390x844` touch mobile non-regression.

### Project Manager plan review

- **Root-cause verification**: Traces the `839px` clipping screenshot and `Large`/`XL` native-window clipping directly to two structural defects introduced in PR #538: `.desktop-viewport { overflow-x: auto }` + inline `minWidth` pushing `WorkPanel` past the right edge of the window, and static `960x560` native bounds that ignore `Large` (`1036px`) and `XL` (`1117px`) scales and stale saved macOS frames.
- **First-principles degradation order**: In narrow desktop browsers between the chat-plus-panel floor (`690 / 754 / 818 / 882px`) and the four-column floor (`874 / 955 / 1036 / 1117px`), automatically collapsing the static `ProjectList` first (into a header `Show project list` toggle) preserves 100% side-by-side `Conversation + WorkPanel` reading with zero overlap and zero clipping (`839px` Default has `85px` spare; `960px` Large and XL have `142px` and `78px` spare). `WorkPanel` only switches to a full `.shell-frame` sheet (`data-layout="sheet"`, `showChatColumn: false`) beside `AppRail` when the viewport is physically narrower than `AppRail + Chat.min + WorkPanel.min`, eliminating partial-drawer text slicing completely.
- **Quoted user sentence coverage**: Every quoted clause in Section 1 maps to executable acceptance scenarios in Section 8 and rendered 2x prototype comparisons.
- **Verification completeness**: Section 8 covers all ten categories in `docs/plan-standard.md` and every matching rule from `git show origin/main:REVIEW.md`, with real fixtures and zero dummy empty casts.

### Decisions needed

Three user-visible behavior rules need sign-off before implementation begins (each paired with 2x rendered prototypes in `/tmp/desktop-clip-fix/proto/`):

1. **Dynamic per-scale native window minimum with smooth auto-expansion.** Native macOS and Windows apps lock `minSize` to the active interface scale's four-column DPI-safe floor: `876x560` (`Compact`), `960x560` (`Default`), `1040x560` (`Large`), and `1120x560` (`XL`). Switching to a larger scale while the window is narrower than the new floor smoothly expands the window to the new minimum (clamped to the current monitor's visible frame) so all four columns stay 100% visible with zero clipping (`01-default-min-960-after.png`, `02-large-min-960-before-clipped.png` versus `03-large-min-1040-after.png`, `04-xl-min-960-before-clipped.png` versus `05-xl-min-1120-after.png`).
2. **In narrow browsers between the chat-plus-panel floor (`690 / 754 / 818 / 882px`) and the four-column floor (`874 / 955 / 1036 / 1117px`), auto-collapse `ProjectList` first when `WorkPanel` is open.** At `839px` (`Default`) or `960px` (`Large`/`XL`), keeping `WorkPanel` closed displays `AppRail + ProjectList + Conversation` untouched; opening `WorkPanel` automatically folds `ProjectList` into a conversation-header `Show project list` button (opening a left wood-rings drawer on demand) so `AppRail`, `Conversation`, and `WorkPanel` (`data-layout="side"`) stay 100% side by side with zero overlap, zero clipping, and zero horizontal overflow (`06-browser-839-before-clipped.png` versus `07-browser-839-after-side-by-side.png`).
3. **Below the chat-plus-panel floor (`< 690 / 754 / 818 / 882px`, e.g. `640px` or `480px` Default), fold `ProjectList` into the header button and give `WorkPanel` the full `.shell-frame` sheet beside `AppRail`.** Only when the viewport physically cannot fit `AppRail + Chat.min + WorkPanel.min` side by side does opening `WorkPanel` expand cleanly to 100% of `.shell-frame` (`data-layout="sheet"`) while keeping `Conversation` mounted hidden underneath (preserving drafts and scroll position), so zero half-sliced chat text ever peeks out behind a partial drawer. `AppRail` stays visible on the left, `scrollWidth <= innerWidth` holds, and desktop pointers never morph into the touch-phone bottom `TabBar` shell (`10-browser-640-after-sheet.png`, `11-browser-640-chat-after.png`, `08-quota-popover-960-after.png`, `09-mobile-390x844-after.png`).

---

## For Workers and reviewers

### 1. User goal

> 「压缩的时候肯定不能像这样内容遮挡啊，要么就不要压缩了，怎么可以这样遮挡呢，这个是谁出的方案，为什么会这样肯定有问题」（现场截图：`/tmp/desktop-clip-fix/user-clipped-screenshot.png`，Retina 1678px / 逻辑 839px 窗口下右栏 Info、关闭按钮与卡片右半截被窗口右边缘切掉）
>
> 「slack收到最小的样子依旧可以显示所有的」（对照截图：`/tmp/desktop-clip-fix/slack-min-window-reference.png`，Retina 1994px / 逻辑 997px 最小窗口下四栏完整展示、零裁切、零横向滚动）

Eliminate desktop right-panel clipping and chat occlusion completely by dynamically synchronizing the native macOS and Windows minimum window width with the active interface scale's four-column floor (so all four columns stay 100% visible at minimum window size) and replacing horizontal-overflow push-out in narrow browsers with a zero-overflow responsive layout that collapses `ProjectList` first to keep `Conversation` and `WorkPanel` side by side, and gives `WorkPanel` the full `.shell-frame` sheet beside `AppRail` (with zero partial-overlay text slicing) only when chat and panel physically cannot fit together.

### 2. Current state and history

#### Original structure and history

1. **Before PR #538 (`f6ab7798`, `8ea09acb`)**: `shellTierOf` fell back to a `stack` overlay whenever four columns did not fit beside a `30rem` chat minimum (`1249px` at `Default`), and `useMobileShell()` flipped narrow mouse windows into `MobileWorkbench`.
2. **PR #538 (`e923808a`, `docs/desktop-shell-squeeze-design.md`)**: Deleted `stack` and width-based mobile switching, tightened column minimums to `11.5rem / 20rem / 18rem`, raised native `minSize` statically from `860x560` to `960x560`, and introduced `<div className="desktop-viewport">` (`overflow-x: auto; overflow-y: hidden`) wrapping `[data-shell="desktop"]` with inline `style={{ minWidth: minWidthPx }}`.
3. **Why PR #538's structure directly causes the clipping defect**:
   - The premise "a static `960x560` native minimum plus CSS `overflow-x: auto` prevents clipping" fails in three real-world situations:
     - **Scale mismatch in the native app**: `Large` (`19px`) requires `1036px` and `XL` (`20.5px`) requires `1117px`, so dragging even an up-to-date `960px` native app to its minimum clips `76px` (`Large`) or `157px` (`XL`) of `WorkPanel` past the right window border.
     - **Stale saved frames or older macOS builds**: `MainWindowController.swift:120-126` sets `window.minSize = NSSize(width: 960, height: 560)` before `window.setFrameUsingName("AgentHubMainWindow")` without enforcing frame expansion after restore, and an `839px` window (like the user's screenshot) gets `955px` of desktop shell pushed `116px` outside the window, cutting off `Info`, `Close`, and the right half of every Task Graph card.
     - **Narrow desktop browsers**: Any browser window narrowed below `minWidthPx` clips the right side of `WorkPanel` off-screen; macOS hides overlay scrollbars at rest, so the clipped content looks broken rather than scrollable.
   - Worse, `scripts/verify-shell-widths.ts:103,122,157,159` checked `document.documentElement.scrollWidth <= width` (which missed `.desktop-viewport`'s internal horizontal overflow) and explicitly asserted `widths.shellPx === Math.max(width, widths.floorPx)`, certifying off-screen overflow as passing.

#### Core concepts

- **Active state and writers**:
  - `agent-hub.uiScale` (`src/web/ui-scale.ts`): Written by `saveUiScale`; read by `styles.css` (`html[data-ui-scale]`) and `readRootRemPx` (`src/web/shell-layout.ts:18-29`).
  - `agent-hub.paneWidths` (`src/web/pane-widths.ts`): Persists user-dragged `list` and `panel` widths in `rem`, clamped to `SHELL_LIST_REM` and `SHELL_PANEL_REM`.
  - `agent-hub.rightRail` (`src/web/shell-model.ts:66`): Tracks whether the desktop work panel is open or closed.
  - Native window bounds: Hardcoded independently in `apps/macos/MainWindowController.swift:120` (`NSSize(width: 960, height: 560)`) and `apps/windows/crates/fusa-desktop/src/lib.rs:265` (`.min_inner_size(960.0, 560.0)`), with no runtime update path when `uiScale` changes.
- **Existing bridges and containers with shared lifecycles**:
  - **macOS `WKWebView` bridge (`apps/macos/MainWindowController.swift:28-114,273-310`)**: Already injects a `WKUserScript` at document start and handles `hubStatus`, `windowDrag`, `authNeeded`, `sendNotification`, and `activateWindow` via `WKScriptMessageHandler`. Note: `apps/macos/WebBridge.swift` does not exist; all WKWebView message handling lives in `MainWindowController.swift`.
  - **Windows loopback desktop bridge (`apps/windows/crates/fusa-desktop/src/dialog_bridge.rs`)**: Already runs an authenticated `127.0.0.1` HTTP bridge with a per-launch Bearer token (`AGENT_HUB_DESKTOP_DIALOG_URL`, `AGENT_HUB_DESKTOP_DIALOG_TOKEN`), zero CORS headers, and `AppHandle<R>` access, keeping `withGlobalTauri: false` and zero Tauri IPC on `127.0.0.1` (`capabilities/default.json:4`, `lib.rs:41-49,677-679`).
  - **Kept-warm shell surfaces (`src/web/shell-surfaces.tsx`, `src/web/WorkbenchSurfaces.tsx`)**: `Surface` and `SurfaceOutlet` already move `list`, `conversation`, `panel`, and `worker` between outlets without unmounting drafts or resetting scroll positions.
- **Missing concepts**:
  1. `nativeWindowMinSizePx(remPx)`: Single DPI-safe calculation mapping each interface scale to its exact native window minimum width.
  2. `desktopChatPanelMinWidthPx(remPx)`: Minimum width for `AppRail + Conversation.min + WorkPanel.min` side by side (`690 / 754 / 818 / 882px`), strictly separating the auto-collapse-list band from the full-sheet compact band.
  3. `DesktopViewportFit` (`"all-columns" | "chat-panel" | "compact"`) and `desktopPanePresentationOf(fit, panelOpen)`: Single pure presentation resolver replacing `.desktop-viewport` overflow push-out.
  4. Native `windowMinSize` sync protocol: One unified web bridge (`src/web/desktop-window-bridge.ts`) feeding macOS `WKScriptMessageHandler` directly and Windows `DesktopDialogBridge` through local daemon `POST /api/desktop/window-min-size`.

#### Verified evidence

- `[Measured]` Reading image headers via Node showed `/tmp/desktop-clip-fix/user-clipped-screenshot.png` is `1678x1602` (`839x801` logical points at 2x Retina) and `/tmp/desktop-clip-fix/slack-min-window-reference.png` is `1994x794` (`997x397` logical points at 2x Retina). Visually inspecting both images confirmed `user-clipped-screenshot.png` clips `WorkPanel`'s `Info` tab, `Close` button, and the right half of Task Graph cards at the window's right edge, while `slack-min-window-reference.png` displays all four columns completely with zero clipping.
- `[Measured]` Reading `src/web/App.tsx:83-89,266` and `src/web/styles.css:1583-1588` confirmed `DesktopWorkbench` renders inside `<div className="desktop-viewport">` (`overflow-x: auto; overflow-y: hidden`) with inline `style={{ minWidth: minWidthPx }}` (`874 / 955 / 1036 / 1117px`), which pushes `WorkPanel` off-screen whenever viewport width is below `minWidthPx`.
- `[Measured]` Reading `scripts/verify-shell-widths.ts:103,122,157,159` and `src/web/desktop-squeeze.test.tsx:220-240,278` confirmed both checks asserted `.desktop-viewport` and `shellPx === Math.max(width, floorPx)` while only checking `document.documentElement.scrollWidth <= width`, masking `.desktop-viewport` right-edge clipping.
- `[Measured]` Running `ls apps/macos` and reading `apps/macos/MainWindowController.swift:28-131,273-310` confirmed `apps/macos/WebBridge.swift` does not exist; `MainWindowController.swift` owns the `WKUserScript`, `WKScriptMessageHandler`, and hardcoded `window.minSize = NSSize(width: 960, height: 560)` at line 120.
- `[Measured]` Reading `apps/windows/crates/fusa-desktop/src/lib.rs:41-49,234-266,673-679`, `capabilities/default.json:1-14`, and `dialog_bridge.rs:116-348` confirmed Windows hardcodes `.min_inner_size(960.0, 560.0)`, intentionally grants zero Tauri IPC to `127.0.0.1`, and already exposes an authenticated loopback `DesktopDialogBridge` holding `AppHandle<R>`.
- `[Measured]` Reading `apps/windows/crates/fusa-supervisor/src/contract.rs:10-37` confirmed `DesktopContract` uses `#[serde(rename_all = "camelCase", deny_unknown_fields)]`, so adding canonical window minimum fields to `apps/desktop/contract.json` requires synchronized updates to `contract.rs`, `DaemonSupervisor.swift`, `SupervisorTests.swift`, and `apps/windows/crates/fusa-desktop/resources/contract.json`.
- `[Measured]` Reading `src/daemon/ui-server/entry.ts:52,118` confirmed prefixes in `ENTRY_ONLY_API_PREFIXES` (`src/shared/api.ts:472`) automatically reject Mesh peers with `403 forbidden_peer`, ensuring remote browsers can never resize a local desktop window.

### 3. Reference designs and approach comparison

#### Reference designs

1. **Slack Desktop and Web** ([Slack accessibility and zoom overview](https://slack.com/help/articles/115003483207-Accessibility-in-Slack)): Enforces an OS minimum window width around `997px` on native desktop so workspace rail, channel list, message stream, and right thread pane stay 100% visible side by side; when narrowed in a web browser, collapses the left channel sidebar behind a toggle first so the active conversation and right thread pane remain side by side without covering each other.
2. **Linear Desktop and Web** ([Linear workspace layout](https://linear.app/docs/conceptual/navigation)): Auto-collapses the navigation sidebar first when a secondary detail inspector is open in a medium-narrow window so the active work surface and detail panel remain side by side with zero overlap; only overlays the detail inspector on ultra-narrow viewports where both cannot fit.
3. **VS Code Desktop and Web** ([VS Code User Interface](https://code.visualstudio.com/docs/getstarted/userinterface)): Keeps the Activity Bar visible, collapses the Primary Sidebar before covering the active editor when a Secondary Sidebar opens in tighter windows, and ensures header controls never clip past the right edge of the window.

#### Candidate designs

| Dimension | Candidate A: Static `1120px` floor + keep `.desktop-viewport` scroll | Candidate B: Dynamic per-scale native `minSize` + collapse `ProjectList` first to preserve side-by-side `Chat + WorkPanel`, drawer only below `chat+panel` floor (Recommended, day-one design) | Candidate C: Dynamic per-scale native `minSize` + immediate `WorkPanel` overlay drawer below 4-col floor | Candidate D: Expose Tauri IPC to `127.0.0.1` + crush columns proportionally below floor |
| --- | --- | --- | --- | --- |
| Compact / Default / Large / XL native minimum | Forces Compact (`874px`) and Default (`955px`) into a bloated `1120px` window | Exact per-scale 4px-aligned floor: `876 / 960 / 1040 / 1120 x 560`, auto-expanding smoothly on scale-up | Same dynamic floor | Same dynamic floor, but weakens Windows webview isolation |
| `839px` Default / `960px` Large & XL browser with `WorkPanel` open | Clips `Info`, `Close`, and right half of cards off-screen | Auto-collapses `ProjectList` into header `Show project list` button; `AppRail + Conversation + WorkPanel (data-layout="side")` stay 100% side by side with zero occlusion and zero clipping (`85px / 142px / 78px` spare) | Keeps static `201px` `ProjectList` while floating `WorkPanel` over ~70% of active chat and composer, reintroducing the chat-coverage defect | Crushes `WorkPanelHeader` below `16.9rem`, clipping tabs and violating `frontend-rules` |
| `839px` Default with `WorkPanel` closed | Fits 3 columns | Fits all 3 columns (`AppRail + ProjectList + Conversation`) with zero collapsing | Fits all 3 columns | Fits all 3 columns |
| Ultra-narrow browser (`< 690 / 754 / 818 / 882px`, e.g. `640px`, `480px`) | Severe horizontal overflow | `ProjectList` folds into header toggle; when `WorkPanel` opens where `Chat.min + Panel.min` physically cannot fit, `WorkPanel` fills 100% of `.shell-frame` (`data-layout="sheet"`) beside `AppRail` with zero sliced chat text peeking out; `scrollWidth <= innerWidth`, stays `data-shell="desktop"` | Partial overlay drawer slices underlying chat lines down the middle (`Recommen`, `Reply or add a not`) | Crushes chat and panel unreadable |
| Native security boundary | Unchanged | Unchanged: macOS uses existing `WKScriptMessageHandler` with `isMainFrame` + origin check; Windows extends Bearer-authenticated loopback `DesktopDialogBridge` with `withGlobalTauri: false` | Same as Candidate B | Violates `capabilities/default.json` and `lib.rs:677-679` |
| ResizeObserver render cost | N/A | Zero React re-renders for same-tier resizes and streaming; discrete 3-tier transitions only | Same as Candidate B | Continuous per-pixel recalculation |

**Recommendation**: Candidate B is the day-one design. It fixes the root cause from first principles: native macOS and Windows apps never shrink below the active scale's four-column floor (`876 / 960 / 1040 / 1120 x 560`), narrow browsers (`839px` Default, `960px` Large/XL) prioritize the active reading pair (`Conversation + WorkPanel`) side by side by auto-collapsing the static `ProjectList` first with one-click access, and only ultra-narrow viewports where `Chat.min + Panel.min` physically cannot coexist (`< 690 / 754 / 818 / 882px`) switch `.shell-frame` cleanly to a full-width `WorkPanel` sheet (`data-layout="sheet"`) beside `AppRail` so zero partial-overlay text slicing ever appears. Candidate C is explicitly rejected because floating a partial drawer over `Conversation` slices lines down the middle and contradicts the user's zero-truncation rule.

#### Extend existing concepts

- **Windows native bridge**: Extends `DesktopDialogBridge` (`apps/windows/crates/fusa-desktop/src/dialog_bridge.rs`) with `POST /window-min-size` instead of introducing a second loopback server or exposing Tauri IPC to `127.0.0.1`. Rejecting Tauri IPC is required by `apps/windows/crates/fusa-desktop/capabilities/default.json:4` and `lib.rs:41-49,677-679`.
- **Work panel layout variant**: Extends `WorkPanelProps["layout"]` (`src/web/components/WorkPanel.tsx:116`) from `"side" | "page"` to `"side" | "sheet" | "page"` so `WorkPanel`, `PmWorkPanel`, and `WorkerWorkPanel` share one component and lifecycle across side-by-side columns (`all-columns` and `chat-panel`), ultra-narrow desktop full sheets (`compact`), and mobile pages.
- **Conversation header `leading` slot and kept-warm outlets**: Reuses `Conversation`'s existing `leading` header slot (`src/web/App.tsx:251-255`) for the desktop `Show project list` button when `showListToggle` is true, and reuses `Surface` / `SurfaceOutlet` (`src/web/shell-surfaces.tsx`, `<Activity mode="hidden">`) for `list`, `conversation`, `panel`, and `worker` so crossing tiers or toggling full-sheet `WorkPanel` never unmounts drafts or resets scroll positions.

#### Model boundaries

- `DesktopViewportFit = "all-columns" | "chat-panel" | "compact"` in `src/web/shell-layout.ts` is the single discrete 3-tier union emitted by `useDesktopViewportFit`.
- `desktopPanePresentationOf(fit, panelOpen): DesktopPanePresentation` maps `(fit, panelOpen)` exhaustively to `{ showListColumn, showListToggle, showChatColumn, workPanelLayout }`:
  - `"all-columns"`: `{ showListColumn: true, showListToggle: false, showChatColumn: true, workPanelLayout: "side" }`
  - `"chat-panel"`: `{ showListColumn: !panelOpen, showListToggle: panelOpen, showChatColumn: true, workPanelLayout: "side" }`
  - `"compact"`: `{ showListColumn: false, showListToggle: true, showChatColumn: !panelOpen, workPanelLayout: "sheet" }`
- `WorkPanelProps["layout"] = "side" | "sheet" | "page"` enforces valid panel presentations at the component type boundary.
- `DesktopShellHost = "macos" | "windows" | "browser"` in `src/web/desktop-window-bridge.ts` encapsulates host detection and transport selection so `App.tsx` never touches `window.webkit` or `fetch` directly.

#### Design red flags

Checked against `.agents/skills/architect/references/design-red-flags.md`:

- **Two ways to do one task**: Eliminated by deleting `.desktop-viewport` horizontal scroll and inline `minWidth`; one `DesktopViewportFit` + `desktopPanePresentationOf` model governs all desktop presentations, and one `syncNativeWindowMinSize` boundary governs native window sync.
- **Hand-synced list**: `apps/desktop/contract.json` (bundled identically to `apps/windows/crates/fusa-desktop/resources/contract.json`) owns the canonical default minimum (`960x560`) and safety bounds (`[800, 1600] x [480, 1200]`), checked against `src/shared/limits.ts`, `MainWindowController.swift`, and `fusa-desktop/src/lib.rs` by automated tests.
- **Information leakage**: `App.tsx` passes only `NativeWindowMinSize` to `useNativeWindowMinSizeSync`; WKWebView message handler shapes and `/api/desktop/window-min-size` HTTP details remain private to `desktop-window-bridge.ts` and `desktop-window.ts`.
- **Split ownership**: `src/web/shell-layout.ts` is the sole owner of scale-to-floor and viewport-fit math; `src/daemon/desktop-window.ts` is the sole daemon owner of clamping and relaying to `DesktopDialogBridge`.

#### Four-scale geometry and DPI-safe native window floor table

Formulas (all derived from `SHELL_RAIL_REM = 4.5`, `SHELL_LIST_REM.min = 11.5`, `SHELL_CHAT_MIN_REM = 20`, `SHELL_PANEL_REM.min = 18`, `SHELL_FRAME_PX = 6`, `SHELL_GAP_PX = 4`):

- **3-column list + chat (`chat`)**: `ceil((4.5 + 11.5 + 20) * remPx + 6) = ceil(36 * remPx + 6)`
- **3-column chat + work panel (`desktopChatPanelMinWidthPx`)**: `ceil((4.5 + 20 + 18) * remPx + 6 + 4) = ceil(42.5 * remPx + 10)`
- **4-column full (`chat-panel`)**: `ceil((4.5 + 11.5 + 20 + 18) * remPx + 6 + 4) = ceil(54 * remPx + 10)`
- **DPI-safe native `minSize` (`nativeWindowMinSizePx`)**: `ceil((fourColFloor + DESKTOP_WINDOW_DPI_MARGIN_PX) / 4) * 4` (`DESKTOP_WINDOW_DPI_MARGIN_PX = 2`), divisible by `4` for zero fractional truncation across 125% to 250% DPI scaling.

Note the strict ordering invariant across every scale: `3-col list+chat < 3-col chat+panel < 4-col full < native minSize`. Therefore whenever `showListColumn` is true (`all-columns`, or `chat-panel` with `WorkPanel` closed), `AppRail + ProjectList.min + Conversation.min` ALWAYS fits with at least `108px` to spare, and whenever `chat-panel` has `WorkPanel` open, `AppRail + Conversation.min + WorkPanel.min` ALWAYS fits side by side with zero clipping.

| Scale | Root px | Rail (`4.5rem`) | List min (`11.5rem`) | Chat min (`20rem`) | Panel min (`18rem`) | List+Chat (`36rem+6`) | Chat+Panel (`42.5rem+10`) | 4-col floor (`54rem+10`) | Native `minSize` (`W x H`) | Spare in `839px` / `960px` (`Chat+Panel`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Compact (`sm`) | `16.0` | `72.0` | `184.0` | `320.0` | `288.0` | `582px` | `690px` | `874px` | `876 x 560` | `+149px` at 839 (`chat-panel`) / 4 cols at 960 |
| Default (`md`) | `17.5` | `78.75` | `201.25` | `350.0` | `315.0` | `636px` | `754px` | `955px` | `960 x 560` | `+85px` at 839 (`chat-panel`) / 4 cols at 960 |
| Large (`lg`) | `19.0` | `85.5` | `218.5` | `380.0` | `342.0` | `690px` | `818px` | `1036px` | `1040 x 560` | `+21px` at 839 (`chat-panel`) / `+142px` at 960 (`chat-panel`) |
| XL (`xl`) | `20.5` | `92.25` | `235.75` | `410.0` | `369.0` | `744px` | `882px` | `1117px` | `1120 x 560` | `compact` at 839 / `+78px` at 960 (`chat-panel`) |

### 4. Performance and bounds

1. **Invalidation**: `useDesktopViewportFit` observes `document.documentElement` via `ResizeObserver` (with `window` `resize` fallback) and disconnects cleanly on unmount. `useNativeWindowMinSizeSync` deduplicates posted sizes via a ref and ignores stale async bridge responses on unmount or rapid scale switches without caching failures (a subsequent scale change retries immediately).
2. **Upper bounds**: No growing in-memory collection or unbounded cache is introduced. Loopback HTTP requests to `/window-min-size` enforce the existing `8 KiB` body cap in `DesktopDialogBridge` and `DESKTOP_WINDOW_BRIDGE_TIMEOUT_MS` (`2_000ms`), and window bounds are strictly clamped to `[800, 1600] x [480, 1200]`. One-month volume sizing (300 finished Workers in `Completed 300`, 30,000 messages, 50,000 step logs) fits cleanly inside `18rem` `WorkPanelHeader` at every scale.
3. **Stable front-end references and ResizeObserver zero re-renders**: `useDesktopViewportFit` compares the computed 3-value `DesktopViewportFit` enum (`"all-columns" | "chat-panel" | "compact"`) against a ref inside the `ResizeObserver` callback and never calls `setState` when the tier is unchanged, yielding `0` React re-renders across continuous same-tier window drags and `0` re-renders during streaming or background Worker pulses (`src/web/streaming.test.tsx`).
4. **Measured verification**: Playwright checks verify `document.documentElement.scrollWidth <= window.innerWidth`, every visible panel and `WorkPanelHeader` control (`Active`, `Completed`, `Info`, `Close`) has `rect.right <= window.innerWidth`, zero overlap between `Conversation` and `WorkPanel` in `all-columns` and `chat-panel` tiers, and composer vertical alignment within `0.5px`.

| Constant | File | Value | Rationale |
| --- | --- | --- | --- |
| `DESKTOP_WINDOW_MIN_WIDTH_BOUNDS_PX` | `src/shared/limits.ts` | `{ min: 800, max: 1600 }` | Cross-layer validation cap covering `Compact` (`876px`) through `XL` (`1120px`) with safe headroom while rejecting malformed payloads |
| `DESKTOP_WINDOW_MIN_HEIGHT_BOUNDS_PX` | `src/shared/limits.ts` | `{ min: 480, max: 1200 }` | Cross-layer height cap matching `560px` native minimum |
| `DESKTOP_WINDOW_BRIDGE_TIMEOUT_MS` | `src/shared/limits.ts` | `2_000` | Short non-blocking loopback timeout for Windows `DesktopDialogBridge` window-size sync |
| `DESKTOP_WINDOW_DPI_MARGIN_PX` | `src/web/limits.ts` | `2` | Minimum margin rounded up to a 4px grid so 125% to 250% DPI scaling never truncates a native window below the 4-column floor |

### 5. Cross-vendor and cross-platform unification

- **Cross-vendor**: Shell layout, auto-collapsing list / full-sheet fallbacks, and native minimum window sizing are completely vendor-neutral across all eight registered vendors in `src/shared/vendors.ts` (`claude`, `codex`, `pi`, `agy`, `cursor`, `opencode`, `kimi`, `deepseek`). A future vendor implements nothing here.
- **Cross-platform**:
  - **macOS (`apps/macos/MainWindowController.swift`)**: Injects `data-desktop-shell="macos"` alongside `data-macos-app="true"`, registers `WKScriptMessageHandler` `windowMinSize` (checking `isMainFrame` and `ShellNavigationPolicy`), clamps to `DesktopContract` bounds and `window.screen?.visibleFrame`, sets `window.minSize`, smoothly animates frame expansion if narrower, and enforces default `minSize` after `setFrameUsingName("AgentHubMainWindow")` on launch.
  - **Windows (`apps/windows/crates/fusa-desktop/src/lib.rs`, `dialog_bridge.rs`)**: Injects `data-desktop-shell="windows"` via `WebviewWindowBuilder::initialization_script`, extends `DesktopDialogBridge` with `POST /window-min-size` (same loopback listener, Bearer auth, no CORS, non-blocking relative to `/pick-folder`), clamps to `DesktopContract` bounds and current monitor logical size, calls `set_min_size` and expands `set_size` if current logical inner size is narrower, while keeping `withGlobalTauri: false` and zero Tauri IPC on `127.0.0.1`.
  - **Linux and desktop browsers**: `detectDesktopShellHost()` returns `"browser"` (zero native sync calls), and `DesktopViewportFit` + `desktopPanePresentationOf` guarantee `scrollWidth <= innerWidth`, side-by-side `Conversation + WorkPanel` down to `690 / 754 / 818 / 882px`, and a clean full `.shell-frame` sheet (`data-layout="sheet"`) below that without partial-drawer text slicing or switching to the phone shell.
  - **Shared contract (`apps/desktop/contract.json`)**: Carries canonical `windowMinWidth`, `windowMinHeight`, `windowMinWidthBounds`, and `windowMinHeightBounds`, copied identically into `apps/windows/crates/fusa-desktop/resources/contract.json`.

### 6. Deletions

Deleted in the implementation step so old horizontal-overflow clipping paths and misleading assertions never coexist with the zero-clip design:

- `src/web/styles.css`: Delete `.desktop-viewport { width: 100%; height: 100%; overflow-x: auto; overflow-y: hidden; }`.
- `src/web/App.tsx`: Delete the `<div className="desktop-viewport">` wrapper and inline `style={{ minWidth: minWidthPx }}` on `[data-shell="desktop"]`.
- `src/web/desktop-squeeze.test.tsx`: Delete the obsolete assertions expecting `.desktop-viewport` horizontal overflow and inline `minWidth` push-out (lines 220-240 and `.desktop-viewport` check on line 278), migrating all valid side-by-side and regression checks onto the zero-clip contract.
- `scripts/verify-shell-widths.ts`: Delete `assert.equal(widths.shellPx, Math.max(width, widths.floorPx))` (lines 122 and 159) that blessed off-screen overflow, replacing it with strict zero-clip assertions (`scrollWidth <= width`, every visible pane and `WorkPanelHeader` control within `[0, width]`, and non-overlapping `Conversation + WorkPanel` in `all-columns` and `chat-panel` tiers) across all four scales and narrow browser widths (`839px`, `640px`, `480px`).
- `docs/desktop-shell-squeeze-design.md` and `docs/ui-standard.md`: Already updated in Step 1 to remove horizontal-scroll desktop viewport clauses.

### 7. Skeleton files

Created or updated in Step 1 (all passing `pnpm typecheck` and `pnpm lint`):

- `docs/desktop-zero-clip-floor-design.md`: This design plan and verification specification.
- `docs/desktop-shell-squeeze-design.md`: Cleans up superseded horizontal-scroll and static-`960px` clauses and links here.
- `docs/ui-standard.md`: Syncs sections 0, 12, 16, and 20 with dynamic per-scale native floors and the three-tier zero-overflow desktop layout.
- `docs/README.md`: Indexes `desktop-zero-clip-floor-design.md` under Standards.
- `src/shared/limits.ts`: Exports `DESKTOP_WINDOW_MIN_WIDTH_BOUNDS_PX`, `DESKTOP_WINDOW_MIN_HEIGHT_BOUNDS_PX`, and `DESKTOP_WINDOW_BRIDGE_TIMEOUT_MS`.
- `src/shared/api.ts`: Adds `API_PATHS.desktopWindowMinSize`, `"/api/desktop/"` in `ENTRY_ONLY_API_PREFIXES`, `DesktopWindowMinSizeRequest`, and `DesktopWindowMinSizeResponse`.
- `src/web/limits.ts`: Exports `DESKTOP_WINDOW_DPI_MARGIN_PX`.
- `src/web/shell-layout.ts`: Exports `DesktopViewportFit`, `DesktopPanePresentation`, `NativeWindowMinSize`, `nativeWindowMinSizePx`, `desktopChatPanelMinWidthPx`, `desktopViewportFitOf`, `desktopPanePresentationOf`, and `useDesktopViewportFit` skeleton contracts.
- `src/web/desktop-window-bridge.ts`: Exports `DesktopShellHost`, `DesktopWindowMinSizeBridgeResult`, `DesktopWindowMinSizeTransport`, `detectDesktopShellHost`, `syncNativeWindowMinSize`, and `useNativeWindowMinSizeSync` skeleton contracts.
- `src/web/shell-model.ts`: Extends `Window.webkit.messageHandlers` typing with optional `windowMinSize`.
- `src/web/client.ts`: Exports `postDesktopWindowMinSize` for local same-origin Windows bridge relay.
- `src/daemon/desktop-window.ts`: Exports `DesktopWindowBridge`, `deriveWindowMinSizeBridgeUrl`, `clampDesktopWindowMinSize`, `createDesktopWindowBridge`, and `createNoopDesktopWindowBridge` skeleton contracts.
- `src/daemon/ui-server/schemas.ts`, `types.ts`, `context.ts`, `routes-session.ts`: Wires typed `POST /api/desktop/window-min-size` route and schema onto `UiCtx.desktopWindow`.
- `src/web/desktop-zero-clip-floor.acceptance.test.tsx`: Runnable web acceptance tests (failing for new behavior, passing for unchanged regression rules).
- `src/daemon/desktop-window.acceptance.test.ts`: Runnable daemon and loopback bridge acceptance tests (failing for new behavior).

Files to implement in Step 2: `src/web/shell-layout.ts`, `src/web/desktop-window-bridge.ts`, `src/web/App.tsx`, `src/web/WorkbenchSurfaces.tsx`, `src/web/components/WorkPanel.tsx`, `src/web/components/WorkPanelShell.tsx`, `src/web/ui/icons.ts`, `src/web/styles.css`, `src/daemon/desktop-window.ts`, `src/daemon/entry.ts`, `src/daemon/daemon.ts`, `apps/desktop/contract.json`, `apps/macos/DaemonSupervisor.swift`, `apps/macos/MainWindowController.swift`, `apps/macos/Tests/TrafficLightTests.swift`, `apps/macos/Tests/SupervisorTests.swift`, `apps/windows/crates/fusa-supervisor/src/contract.rs`, `apps/windows/crates/fusa-desktop/resources/contract.json`, `apps/windows/crates/fusa-desktop/src/dialog_bridge.rs`, `apps/windows/crates/fusa-desktop/src/lib.rs`, `scripts/verify-shell-widths.ts`, `src/web/desktop-squeeze.test.tsx`, `src/daemon/ui-server/auth-status.test.ts`.

### 8. Verification plan

#### Acceptance scenarios

Every quoted user sentence, settled rule, and applicable `docs/plan-standard.md` category maps to executable scenarios below:

1. **All four interface scales at minimum native window width show all four columns with zero clipping** (maps to: "slack收到最小的样子依旧可以显示所有的", "压缩的时候肯定不能像这样内容遮挡啊"):
   - First: Open a PM conversation with `WorkPanel` open at each scale's native minimum width: `Compact` (`876px`), `Default` (`960px`), `Large` (`1040px`), and `XL` (`1120px`).
   - Next: Switch across `Active` (with active Task Graphs), `Completed` (300 items), `Info`, and Worker detail, measuring bounding rects of `AppRail`, `ProjectList`, `Conversation`, `WorkPanel`, and every `WorkPanelHeader` tab and `Close` button.
   - User sees: `desktopViewportFitOf` is `"all-columns"`, `WorkPanel` has `data-layout="side"`, `document.documentElement.scrollWidth <= window.innerWidth`, zero horizontal scrollbars, and every column and header control (`Active`, `Completed`, `Info`, `Close`) sits strictly inside `[0, window.innerWidth]`.
2. **Narrow desktop browser (`839px` Default, `960px` Large/XL) auto-collapses `ProjectList` when `WorkPanel` opens so `Conversation` and `WorkPanel` stay 100% side by side with zero occlusion and zero clipping** (maps to: "压缩的时候肯定不能像这样内容遮挡啊，要么就不要压缩了"):
   - First: Open a PM conversation in an `839x801` desktop browser viewport at `Default` scale (`17.5px`) with `WorkPanel` closed.
   - Next: Confirm `ProjectList` and `Conversation` both display side by side; then click `Show work panel`, inspect `Show project list` left drawer on demand (`Escape` closes it), inspect `Active`, `Completed`, `Info`, and `Close`, and finally close `WorkPanel`.
   - User sees: `data-shell="desktop"` stays active with zero `.desktop-viewport` and zero inline `minWidth`; with `WorkPanel` open, `ProjectList` auto-collapses into the conversation header's `Show project list` button while `AppRail`, `Conversation`, and `WorkPanel` (`data-layout="side"`) sit 100% side by side with zero chat occlusion and `scrollWidth <= 839`; closing `WorkPanel` restores `ProjectList` side by side automatically.
3. **Ultra-narrow desktop browser (`640px` and `480px` Default, `700px` XL — below `chat+panel` floor `690 / 754 / 818 / 882px`) folds `ProjectList`, opens `WorkPanel` as a clean 100% `.shell-frame` sheet (`data-layout="sheet"`) beside `AppRail` with zero sliced text, preserves drafts, and sends two consecutive turns**:
   - First: Narrow a desktop browser to `640x760` and `480x740` (`Default`), toggle `Show project list` and close it with `Escape`, then open and close `WorkPanel`.
   - Next: Type and send turn 1 in the conversation composer, wait for the request, then type and send turn 2; verify an unsent draft survives `1440px -> 839px -> 640px -> 480px -> 1440px` and survives opening/closing full-sheet `WorkPanel` at `640px`.
   - User sees: `data-shell="desktop"` stays active (never mobile bottom `TabBar`), `scrollWidth <= window.innerWidth` at every width, `WorkPanel` opens as a full-width sheet (`data-layout="sheet"`) beside `AppRail` with `Active`, `Completed`, `Info`, and `Close` 100% inside the viewport and zero sliced chat text peeking out, both consecutive turns send cleanly, and the unsent draft survives every transition without remounting.
4. **Dynamic native `minSize` sync protocol on macOS, Windows, browsers, and older hosts**:
   - First: Boot with `data-desktop-shell="macos"` (real `window.webkit.messageHandlers.windowMinSize` recorder), `data-desktop-shell="windows"` (real `createUiServer` + real loopback HTTP bridge fixture), ordinary browser (`undefined`), older macOS (`data-macos-app="true"` without `windowMinSize` handler), and older Windows (loopback bridge returning `404`).
   - Next: Change `Interface scale` in Settings through `Default -> Large -> XL -> Compact` while work is active and verify native Swift (`MainWindowController.swift`) and Rust (`dialog_bridge.rs`, `lib.rs`) clamping, smooth expansion when current window is narrower, and screen `visibleFrame` clamping.
   - User sees: macOS posts `{ width: 960/1040/1120/876, height: 560 }`; Windows sends `POST /api/desktop/window-min-size` relayed with Bearer auth to loopback `/window-min-size`; ordinary browsers make zero IPC/HTTP calls; older macOS and Windows hosts degrade silently without errors; Mesh peers calling `/api/desktop/window-min-size` receive `403 forbidden_peer`.
5. **ResizeObserver zero re-renders and stable front-end references**:
   - First: Mount `useDesktopViewportFit` and `App` with `Conversation`, `ProjectList`, `DraftComposer`, and `ActiveTab` render spies.
   - Next: Fire continuous `ResizeObserver` width updates within `"all-columns"` (`1440px -> 960px`), within `"chat-panel"` (`940px -> 760px`), and within `"compact"` (`740px -> 480px`), plus background Worker `session.status` pulses.
   - User sees: `0` re-renders during same-tier `ResizeObserver` events and `0` re-renders on background Worker pulses; only crossing `fourColFloor` (`955px`) or `chatPanelFloor` (`754px`) triggers a single tier transition.
6. **Restart mid-operation**:
   - First: Save `agent-hub.uiScale = "lg"` (`Large`) and custom `agent-hub.paneWidths` in `localStorage`, then reload the workbench (and restart the daemon in `pnpm verify`).
   - Next: Observe boot hydration and native `minSize` sync.
   - User sees: On boot, the workbench immediately syncs `1040x560` to the native host (expanding any stale narrower saved window frame), restores saved pane widths when wide, and renders zero-clipping layouts when narrow.
7. **State or configuration change while work or a notice is queued**:
   - First: With an active Worker and open `QuotaPopover` or queued notice at `960x800` (`Default`), switch `Interface scale` to `Large` and `XL` in Settings, then close Settings.
   - Next: Verify both the native `windowMinSize` update and the browser fallback transition (`"all-columns" -> "chat-panel"`, collapsing `ProjectList` while keeping `Conversation + WorkPanel` side by side at `960px` under `Large`/`XL`).
   - User sees: Live Worker updates continue without dropping state, `QuotaPopover` remains unclipped, and no horizontal overflow occurs at any transition step.
8. **Reopening a closed view with stale cached data**:
   - First: Open `QuotaPopover` and `WorkPanel` (`Completed`) at `960px` and `839px`, close both, advance timers past freshness, and hold the next fetch open.
   - Next: Reopen `QuotaPopover` and `WorkPanel` while the refresh request is pending.
   - User sees: Cached readings stay visible without layout jump or clipping until the fresh response settles, and existing `guardedQueryFn` paths remain intact.
9. **One-month data volume (300 finished Workers, 30,000 messages, 50,000 step logs)**:
   - First: Load the stress dataset (`Completed 300`, long PM titles, multi-branch Task Graphs, wide code blocks) at `Compact` (`876px`), `Default` (`960px`), `Large` (`1040px`), `XL` (`1120px`), `839px`, and `640px`.
   - Next: Inspect `WorkPanelHeader`, `Active`, `Completed`, `Info`, and `Conversation`.
   - User sees: `Active 99`, `Completed 300`, `Info`, and `Close` fit on one clean line with zero clipping, horizontal scrolling stays confined inside code blocks and Markdown tables, and `document.documentElement.scrollWidth <= window.innerWidth`.
10. **Malformed or dirty data and older-version data**:
    - First: Feed non-positive/NaN/out-of-range dimensions (`{ width: -1, height: 0 }`, `{ width: 99999, height: 99999 }`, non-JSON, missing fields) to `nativeWindowMinSizePx`, `desktopChatPanelMinWidthPx`, `desktopViewportFitOf`, `clampDesktopWindowMinSize`, `POST /api/desktop/window-min-size`, Swift `resolveWindowMinSize`, and Rust `/window-min-size`; also feed non-loopback URLs (`http://evil.example/pick-folder`) and `302` redirects to `createDesktopWindowBridge`, and corrupt `localStorage` for `paneWidths` and `uiScale`.
    - Next: Exercise each boundary.
    - User sees: Invalid inputs clamp or fail closed (`400` / `null` / default fallback) without throwing or redirecting; corrupt storage never crashes boot.
11. **Cross-vendor coverage and prompt-cache impact**:
    - First: Confirm all eight vendors in `src/shared/vendors.ts` share the identical vendor-neutral desktop shell and bridge.
    - Prompt-cache note: This UI and desktop-shell window-bounds change never modifies system prompts, tool/MCP lists, or sent messages, so the `TokenUsage.cacheRead` hard gate does not apply.
12. **Cross-platform and cross-entry-point coverage (macOS, Windows, Linux, mobile, mesh, Feishu, `hub` CLI)**:
    - First: Verify macOS Swift tests (`TrafficLightTests.swift` / window minSize tests), Windows Rust `cargo test -p fusa-desktop -p fusa-supervisor`, Linux Chromium narrow-browser viewports (`839px`, `640px`, `480px`), `QuotaPopover` at `960px` and `839px`, real touch phone (`390x844`, `pointer: coarse`, keeping `MobileWorkbench` + bottom `TabBar`), and multi-computer mesh rejection (`403 forbidden_peer` on `/api/desktop/window-min-size`).
    - Non-applicable entry points: Feishu cards and the `hub` CLI do not render desktop web windows or control native OS window bounds, so desktop clipping and `minSize` sync cannot apply to them.
13. **Existing `REVIEW.md` rules from `origin/main` matched by planned paths**:
    - `Growing data has a cap in limits.ts` (`src/shared/limits.ts`, `src/web/limits.ts`): All new window-min bounds and timeout constants live in `src/shared/limits.ts` and `src/web/limits.ts`; no unbounded collection is added.
    - `Front-end selectors return stable references` (`src/web/App.tsx`, `src/web/shell-layout.ts`, `src/web/desktop-window-bridge.ts`): `useDesktopViewportFit` returns a primitive enum with ref-guarded updates (`0` same-tier re-renders), `useDesktopShellFloor` memoizes its object, and `src/web/streaming.test.tsx` continues to assert zero background re-renders.
    - `Stale in-flight queries never overwrite fresh mutations` (`src/web/**`): No React Query cache writes are added; `useNativeWindowMinSizeSync` uses a latest-request sequence check so stale async bridge replies are ignored.
    - `Interface changes come with a real-browser render` (`src/web/components/**`, `src/web/ui/**`, `src/web/styles.css`): Step 1 provides 2x headless Chromium before/after prototypes in `/tmp/desktop-clip-fix/proto/`, and Step 2 runs Playwright verification across `876px`, `960px`, `1040px`, `1120px`, `839px`, `640px`, `480px`, and `390x844` touch.
    - `A rewrite keeps what the old code guaranteed` (`src/web/**`): Saved pane widths, drag/keyboard resize, double-click reset, composer row alignment, keyboard focus rings, touch-phone shell, `QuotaPopover`, and `Surface` draft preservation all survive; `.desktop-viewport` horizontal overflow is explicitly retired per user request.
    - `A result is matched to its request by an id both carry` (`src/web/**`, `src/daemon/**`): `POST /api/desktop/window-min-size` is an idempotent state-sync POST matching the latest requested `{ width, height }`; no async turn/command settlement logic is altered.
    - `Tests wait for events, not for time` (`**/*.test.ts`, `**/*.test.tsx`): Every acceptance test awaits DOM state, HTTP responses, or `ResizeObserver` callbacks without fixed sleeps.
    - `A guard detects changes to the behavior it protects` (`**/*.test.ts`, `**/*.test.tsx`, `scripts/**`): The native bridge, contract, and CSS guards read live source files and fail right now against the unimplemented codebase as their own negative control.
    - `Planned acceptance scenarios cover every requirement and pass real tests` (`**`): Every scenario maps to runnable assertions in `src/web/desktop-zero-clip-floor.acceptance.test.tsx`, `src/daemon/desktop-window.acceptance.test.ts`, and `scripts/verify-shell-widths.ts`.

#### Real-environment acceptance plan

- **Web flows (Playwright against an isolated temporary `AGENT_HUB_HOME`)**: Run all web scenarios (1 through 3, 5 through 10, and 12) in headless Playwright Chromium (`pnpm verify` + `scripts/verify-shell-widths.ts`) capturing start-to-finish screenshot sequences at 2x scale covering: `Compact` (`876px`), `Default` (`960px`), `Large` (`1040px`), `XL` (`1120px`) with `WorkPanel` open (`Active`, `Completed`, `Info`, Worker detail), `839px` narrow browser (panel closed showing `ProjectList`, panel open auto-collapsing `ProjectList` with `Conversation + WorkPanel` side by side and `Show project list` left drawer), `640px` / `480px` ultra-narrow full-sheet `WorkPanel` and full-sheet `Conversation` open/close, `QuotaPopover`, and `390x844` touch mobile. None of these web flows may claim `not verified`.
- **Real vendor CLI**: Not applicable to shell layout and native window bounds; no vendor driver or prompt changes.
- **Native macOS and Windows OS window handles**: macOS Swift compilation and `TrafficLightTests.swift` / window-minSize unit tests run locally and on macOS CI; Windows Rust `cargo test` and build run on Windows CI (`node scripts/wait-checks.ts <PR>`). Interactive desktop GUI window-border dragging via Computer Use is recorded as `not verified` only if no interactive macOS/Windows GUI runner is attached during review.

#### Commands and visual checks

- **Step 1 (Planning) baseline commands**:
  - `pnpm typecheck` (exits 0)
  - `pnpm lint` (exits 0)
  - `pnpm exec vitest run src/web/desktop-zero-clip-floor.acceptance.test.tsx src/daemon/desktop-window.acceptance.test.ts` (confirms every new/changed-behavior acceptance test fails and every unchanged-rule regression test passes)
  - `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts src/web/desktop-squeeze.test.tsx src/web/shell-layout.test.ts src/web/streaming.test.tsx src/daemon/ui-server/auth-status.test.ts` (confirms existing guards and tests remain green)
- **Step 2 (Implementation) verification commands**:
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm exec vitest run src/web/desktop-zero-clip-floor.acceptance.test.tsx src/daemon/desktop-window.acceptance.test.ts src/web/desktop-squeeze.test.tsx src/web/shell-layout.test.ts src/web/streaming.test.tsx src/daemon/ui-server/auth-status.test.ts src/docs-guard.test.ts src/code-hygiene.test.ts`
  - `pnpm test:related`
  - `pnpm verify`
  - `pnpm verify --composer-layout`
  - macOS Swift test compilation and run (`swiftc ... TrafficLightTests.swift`)
  - `node scripts/wait-checks.ts <PR>` (required because implementation edits `apps/macos/` and `apps/windows/`)
