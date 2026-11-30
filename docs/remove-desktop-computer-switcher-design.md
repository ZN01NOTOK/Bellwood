# Remove the desktop project list computer switcher

> Snapshot: 2026-11-30 (commit `e923808a`)

On desktop screens, `AppRail` already lists every linked computer on the far left of the window, while `ProjectList` (`layout="column"`) renders a second computer switcher button and popover in its column header that clips status text and count badges at narrow widths. This plan removes the desktop project list computer switcher, deletes the dead popover branch in `ComputerSwitcher` and the duplicate `allDevices` array in `useShellModel`, enforces the desktop versus touch-phone boundary in `ProjectListProps`, and keeps the touch-phone bottom drawer intact because phones have no `AppRail`.

## Plan review and decisions

### Files to review

- [docs/remove-desktop-computer-switcher-design.md](remove-desktop-computer-switcher-design.md): Root-cause trace, design history, candidate comparison, deletions, `REVIEW.md` rule mapping, and verification plan.
- [docs/ui-standard.md](ui-standard.md): Updates Section 16 so desktop `ProjectList` (`layout="column"`) specifies a static computer-name heading beside the New PM slot, while Section 20 retains the touch-phone `ComputerSwitcher` bottom drawer.
- [docs/README.md](README.md): Indexes this design document under Standards.
- [src/web/project-list.ts](../src/web/project-list.ts): Adds the typed `ProjectListLayout`, `ProjectListHeaderMode`, `ProjectListComputerSwitcher`, and `projectListHeaderModeOf` skeleton contract.
- [src/web/desktop-computer-switcher.test.tsx](../src/web/desktop-computer-switcher.test.tsx): Executable real-fixture acceptance tests (failing against the pre-implementation skeleton and current code for new and changed behavior, passing for unchanged regression rules).
- Prototype screenshots in `/tmp/remove-desktop-computer-switcher/prototypes/`: 2x headless Chromium before and after renders covering the clipped desktop popover defect, the desktop static header resting state, desktop computer switching via `AppRail`, and the preserved touch-phone (`390x844`) `ComputerSwitcher` bottom drawer.

### Project Manager plan review

Confirm five checks before implementation begins:

1. Every quoted user sentence in Section 1 maps to at least one executable acceptance scenario in Section 8.
2. Section 8 covers every applicable verification category and states in one sentence why each inapplicable category does not apply, including an item-by-item check against every matching `REVIEW.md` rule from `origin/main`.
3. Section 3 compares structurally distinct candidates (patching the popover CSS, tightening the existing `ProjectList` component with discriminated layout variants and deleting desktop popover code, and splitting into parallel `DesktopProjectList` and `MobileProjectList` components).
4. Section 3 cites exact source evidence (`src/web/WorkbenchSurfaces.tsx:195-212` and `src/web/shell-surfaces.tsx`) explaining why parallel components are rejected in favor of extending the existing `<Surface id="list">` `ProjectList` container.
5. The desktop `column` and touch-phone `page` header behaviors are enforced at the TypeScript type boundary (`ProjectListColumnProps` versus `ProjectListPageProps` and `projectListHeaderModeOf`) while sharing one list lifecycle.

### Decisions needed

None. The user explicitly decided to remove the desktop header computer switcher instead of fixing its popover width and to use the left `AppRail` for switching computers on desktop. Touch phones (`pointer: coarse` with short viewport edge under `600px`) have no `AppRail` and keep the bottom `Drawer` switcher unchanged. Prototype screenshots in `/tmp/remove-desktop-computer-switcher/prototypes/` show the exact desktop and touch-phone states for confirmation.

---

## For Workers and reviewers

### 1. User goal

> 「这里显示不全，不用修复，删除这个入口，就用左边的就行」

Remove the redundant computer switcher button and popover from the desktop `ProjectList` header so desktop users switch computers solely through the persistent left `AppRail` and manage computers through `AppRail` `Account` or `Settings`. Keep the touch-phone `ProjectList` bottom drawer computer switcher and its `Manage computers...` entry working because phones do not render `AppRail`.

### 2. Current state and history

#### Design history

The duplicate desktop computer switcher is an artifact of incremental shell redesigns whose original premise no longer holds:

1. **PR #407 (`9dd20f40`)** replaced the old single sidebar with `AppRail`, `ProjectList`, and `ComputerSwitcher` (`variant: "popover" | "drawer"`). At that time, `railComputersOf` returned an empty list on single-computer setups, `shell-model.ts` created a separate `allDevices` array for `ProjectList`, and `ProjectList` rendered a clickable computer-name trigger in both `column` (desktop popover) and `page` (phone bottom drawer) layouts.
2. **PR #439 (`8ea09acb`)** rebuilt the workbench in the wood shell and changed `railComputersOf` (`src/web/rail-model.ts:35-60`) to always render one cell per computer on `AppRail`, even on single-computer setups, while `AppRail`'s footer `Account` cell (`src/web/components/AppRail.tsx:240-242`, `accountSettingsTarget` in `src/web/shell-actions.ts:148-151`) and `Settings` gear already open Settings on `Computers`. That change made `allDevices` in `src/web/shell-model.ts:480-483` an exact duplicate of `railComputers` and made the desktop `ProjectList` header popover redundant.
3. **PR #444 (`c999c5b9`)** patched long computer names in the `ProjectList` header so the `Switch computer (...)` button and `ChevronDown` would not overlap the New PM `+` button, and added `scripts/verify-list-header.ts` to assert desktop switchable header geometry.
4. **PR #469 (`9e7a7f1e`)** restyled `ComputerSwitcher` rows with `.info-row` (`h-7.5`, `-mx-2` bleed) inside a fixed `w-72` (`18rem`) `PopoverContent` (`src/web/components/ComputerSwitcher.tsx:141`). Long computer names combined with `PlatformIcon`, `StatusDot`, `Online`, an ask count badge, and a trailing `Check` icon overflow `w-72` and clip at the right edge of the popover, as captured in `/tmp/remove-desktop-computer-switcher/user-screenshot.png`.
5. **PR #538 (`e923808a`)** removed width-driven switching from desktop mouse windows into `MobileWorkbench` (`src/web/shell-layout.ts:48-50`, `src/web/useMediaQuery.ts:19`). Desktop mouse windows now always render `DesktopWorkbench` with `AppRail` visible at every width, while `MobileWorkbench` (no `AppRail`, 3-tab bottom `TabBar`) activates only on real touch phones (`MOBILE_SHELL_QUERY`: `(pointer: coarse) and (max-width: 599px), (pointer: coarse) and (max-height: 599px)`).

Because `AppRail` is now unconditionally present on desktop and never present on touch phones, the desktop `ComputerSwitcher` popover is pure duplication and dead weight, while the touch-phone `ComputerSwitcher` drawer remains required.

#### Core concepts

- **Active computer and route state**: Owned by `useShellModel` (`src/web/shell-model.ts:139-242`). `pickedDevice` and `nav.page` are mutated only by `selectComputer`, `select`, and `selectRouter`. Both desktop `AppRail` (`src/web/App.tsx:100`) and touch-phone `ComputerSwitcher` (`src/web/WorkbenchSurfaces.tsx:210`) invoke the exact same `c.selectComputer` callback.
- **Linked computer list**: Owned by `useDevices()` (`src/web/device-hub.ts`) and derived into `RailComputer[]` by `railComputersOf(railInputs, reminders.asking)` (`src/web/rail-model.ts:35-60`, cached in a `WeakMap`).
- **Duplicated facts and competing paths**:
  - `allDevices` (`src/web/shell-model.ts:480-483`) rebuilds the identical `RailComputer[]` already computed by `railComputers` using an O(n^2) `.find()` scan with no `WeakMap` cache.
  - Desktop computer switching exists in two competing UI controls: `AppRail` (`ComputerCell` in `src/web/components/AppRail.tsx:80-106`) and `ProjectList` header `ComputerSwitcher variant="popover"` (`src/web/components/ProjectList.tsx:184-198`, `src/web/components/ComputerSwitcher.tsx:138-152`).
- **Existing concepts and containers with the same lifecycle**:
  - `ProjectList` (`src/web/components/ProjectList.tsx:133-319`) renders inside a single persistent `<Surface id="list">` (`src/web/WorkbenchSurfaces.tsx:195-212`, `src/web/shell-surfaces.tsx`) for both desktop `column` and touch-phone `page` layouts. Both layouts share search `query`, `archivedOpen`, `projectListOf` / `filterProjectList`, `ProjectRow`, `Pinned`, `Project managers`, and `Archived`.
  - `ComputerSwitcher` (`src/web/components/ComputerSwitcher.tsx:105-153`) renders the linked computer list and `Manage computers...` action; once desktop stops using it, only its touch-phone `Drawer` container remains alive.
- **Missing concept**: An explicit header-mode rule (`projectListHeaderModeOf`) and discriminated prop boundary (`ProjectListColumnProps` versus `ProjectListPageProps`) that makes desktop `ProjectList` switching unrepresentable at compile time while keeping one shared `ProjectList` component.

#### Verified evidence

- `[Measured]` Visual inspection of `/tmp/remove-desktop-computer-switcher/user-screenshot.png` confirms the desktop `ComputerSwitcher` popover clips the right half of the `1` ask badge on `Yuxin Zhang's MacBook Pro` and clips `Offline` down to `O` on `Tokyo` over the year-ring project list column.
- `[Measured]` Reading `src/web/App.tsx:88-105` and `src/web/components/AppRail.tsx:162-246` confirms `DesktopWorkbench` always renders `AppRail` with `computers={c.railComputers}`, `onSelectComputer={c.selectComputer}`, `Settings`, and `Account` (`accountSettingsTarget` opens Settings on `Computers` whenever `fleet.managed && devices.length >= 1` per `src/web/shell-actions.ts:148-151`).
- `[Measured]` Reading `src/web/App.tsx:161-197` and `src/web/mobile/TabBar.tsx:33-102` confirms `MobileWorkbench` renders no `AppRail`; its bottom `TabBar` has only three tabs (`Router`, `Projects`, `Settings`), so `ProjectList layout="page"` is the only quick computer switcher on touch phones.
- `[Measured]` Running `git grep -n "ComputerSwitcher" -- src/ test/ scripts/` confirms `ComputerSwitcher` is imported only in `src/web/components/ProjectList.tsx:14` and `src/web/components/ComputerSwitcher.test.tsx:7`. Removing desktop usage leaves zero production callers for `variant="popover"`.
- `[Measured]` Running `git grep -n "allDevices" -- src/` confirms `allDevices` appears only in `src/web/shell-model.ts:480,504` and `src/web/WorkbenchSurfaces.tsx:200`, and produces the same elements as `railComputersOf(railInputs, reminders.asking)` (`src/web/rail-model.ts:35-60`).
- `[Measured]` Reading `src/web/shell-actions.ts:11,22-34` confirms `useWindowDrag` ignores `mousedown` inside `button` elements (`DRAG_INTERACTIVE_SELECTOR`), so replacing the desktop header `button` with a plain `<h1>` also restores full header drag behavior on multi-computer desktop setups.
- `[Measured]` Running `git grep -n "Switch computer" -- src/ scripts/ test/` identifies every test and verification script expecting the old desktop button: `src/web/components/ProjectList.test.tsx:218,237,255`, `src/web/devices.test.tsx:190`, `scripts/verify-list-header.ts:56,175`, and `test/ui-polish/screens.ts:177-178,394-408`.

### 3. Reference designs and approach comparison

#### Reference designs

1. **Slack Desktop and Mobile** ([Slack navigation overview](https://slack.com/help/articles/115003483207-Accessibility-in-Slack)): On desktop, the persistent left workspace rail owns workspace switching while the channel sidebar header shows the workspace title and primary actions without repeating a workspace list. On phones, where the rail does not exist, tapping the workspace header opens a mobile workspace switcher sheet.
2. **Discord Desktop and Mobile** ([Discord interface overview](https://support.discord.com/hc/en-us/articles/216140987)): The fixed left server rail (`72px`) is the sole desktop server switcher; the adjacent channel list header displays the active server name without duplicating server selection. Mobile exposes server switching in its dedicated touch sheet.
3. **VS Code Desktop** ([VS Code User Interface](https://code.visualstudio.com/docs/getstarted/userinterface)): The leftmost Activity Bar owns top-level view switching while the Primary Sidebar header remains a clean non-switching title beside view-specific action buttons.

#### Candidate comparison

| Dimension | Candidate A: Fix desktop popover width (patch) | Candidate B: Extend `ProjectList` with discriminated layout variants, strip `ComputerSwitcher` popover, and delete `allDevices` (Recommended, day-one design) | Candidate C: Split into parallel `DesktopProjectList` and `MobileProjectList` components |
| --- | --- | --- | --- |
| User intent | Contradicts the user ("不用修复，删除这个入口，就用左边的就行"). | Matches the user directly: removes desktop switcher entry, uses left `AppRail`, keeps touch phone working. | Matches the user on screen, but introduces structural duplication. |
| Single ownership of desktop switching | Fails: keeps two competing desktop switchers (`AppRail` and header popover). | Passes: `AppRail` is the sole desktop computer switcher; `ProjectList` `column` forbids `switcher` at compile time. | Passes on desktop, but duplicates the list implementation. |
| `<Surface id="list">` lifecycle preservation | Preserved. | Preserved: one `ProjectList` stays mounted in `<Surface id="list">`, keeping search `query` and `archivedOpen` across layout changes. | Broken: `src/web/WorkbenchSurfaces.tsx:195-212` and `src/web/shell-surfaces.tsx` mount one `Surface id="list"` node; two separate components cannot share one mounted React tree across layout switches without unmounting and losing `query` and `archivedOpen`. |
| Dead code removed | Zero dead code removed; adds more popover CSS workarounds. | Deletes `ComputerSwitcher` `variant="popover"`, `Popover` imports, `ProjectList` legacy `switchable`/`computers`/`onOpenComputers` bag, `allDevices`, and desktop `sidebar.switcher-hover`. | Deletes popover, but duplicates `ProjectRow`, `SearchField`, `Pinned`, `Project managers`, and `Archived`. |

**Recommendation**: Choose **Candidate B**. It is the design we would build from day one. We extend the existing `ProjectList` component rather than creating parallel desktop and mobile list components because `src/web/WorkbenchSurfaces.tsx:195-212` and `src/web/shell-surfaces.tsx` rely on a single persistent `<Surface id="list">` mount so search state and archived expansion survive layout switches; splitting `ProjectList` into parallel components would break that single-mount invariant and duplicate every list row and section.

#### Model and type boundaries

- `src/web/project-list.ts` exports `ProjectListLayout`, `ProjectListHeaderMode`, `ProjectListComputerSwitcher`, and `projectListHeaderModeOf(layout, computerCount)`.
- `src/web/components/ProjectList.tsx` enforces the two layouts at the TypeScript boundary with a discriminated union:
  - `ProjectListColumnProps`: `{ layout: "column"; switcher?: never; ...ProjectListBaseProps }`
  - `ProjectListPageProps`: `{ layout: "page"; switcher?: ProjectListComputerSwitcher | null; ...ProjectListBaseProps }`
- `ProjectList` shares one implementation for search, `Pinned`, `Project managers`, `Archived`, and `ProjectRow`, and closes `switcherOpen` whenever `projectListHeaderModeOf` resolves to `"heading"` (preventing a stale open mobile drawer from reappearing after flipping `page` -> `column` -> `page`).
- `src/web/components/ComputerSwitcher.tsx` drops `variant` and `Popover` completely so it has one single responsibility: the touch-phone bottom `Drawer`.

#### Design red flags screen

Checked against `.agents/skills/architect/references/design-red-flags.md`:

- **Two ways to do one task**: Eliminated on desktop by removing the `ProjectList` header computer switcher so `AppRail` is the sole desktop computer switcher. Distinct typed variants (`column` versus `page`) share one `ProjectList` lifecycle without competing paths for the same operation.
- **Split ownership / Hand-synced list**: Eliminated by deleting `allDevices` in `src/web/shell-model.ts` so `railComputers` (`railComputersOf`) is the single source of truth for linked computers in both `AppRail` and touch-phone `ComputerSwitcher`, and `projectListHeaderModeOf` is the single rule deciding `"heading"` versus `"switcher"`.
- **Information leakage / Pass-through method**: `WorkbenchSurfaces` no longer passes four separate optional switching props (`switchable`, `computers`, `onOpenComputers`, `onSelectComputer`) into `ProjectList` on desktop; desktop passes no switcher props at all, and mobile passes one memoized `ProjectListComputerSwitcher | null`.
- **Shallow module**: `projectListHeaderModeOf` lives in the existing `src/web/project-list.ts` domain module alongside `projectListOf` and `filterProjectList`, avoiding a separate micro-file.

### 4. Performance and bounds

1. **Invalidation**: Deleting `allDevices` removes a redundant derived array that rebuilt on every `railInputs` or `railComputers` change. `railComputers` continues to invalidate automatically whenever `fleet.devices` or `reminders.asking` changes.
2. **Upper bounds**: No new cache, queue, API payload, or growing collection is introduced. No new constants in `src/shared/limits.ts` or `src/web/limits.ts` are needed.
3. **Stable front-end references**: `c.railComputers` is WeakMap-cached by `railComputersOf` (`src/web/rail-model.ts:7,35-60`). In `src/web/WorkbenchSurfaces.tsx`, `listSwitcher` is memoized with `useMemo` (and omitted on desktop `layout="column"`), preserving `ProjectList`'s `React.memo` boundary and keeping zero re-renders during streaming and background Worker pulses (`src/web/streaming.test.tsx`).
4. **Measured verification**: `src/web/streaming.test.tsx` and `src/web/selectors-cache.test.ts` verify zero extra re-renders and stable selector references.

### 5. Cross-vendor and cross-platform unification

- **Cross-vendor (`src/shared/vendors.ts`)**: `AppRail`, `ProjectList`, and `ComputerSwitcher` are completely vendor-neutral. All eight registered vendors (`claude`, `codex`, `pi`, `agy`, `cursor`, `opencode`, `kimi`, `deepseek`) share the same shell navigation; a future vendor implements nothing here (only `src/vendors/<vendor>/spec.ts`).
- **Cross-platform (`macOS`, `Windows`, `Linux`)**: Desktop web views on macOS (`WKWebView`), Windows (`WebView2`), and Linux/browser Chromium all render `DesktopWorkbench` with `AppRail` and `ProjectList layout="column"`. Removing the desktop header `<button>` restores plain `<h1>` drag-window behavior across the full column header on native macOS (`data-window-drag` in `src/web/shell-actions.ts:22-34`). Touch phones (`iOS` Safari and `Android` Chrome matching `MOBILE_SHELL_QUERY`) keep `ProjectList layout="page"` with the `ComputerSwitcher` bottom `Drawer`. Zero daemon platform files under `src/daemon/platform/` change.

### 6. Deletions

Deleted in the implementation step so old and new logic never coexist:

- `src/web/components/ComputerSwitcher.tsx`: Delete `variant: "popover" | "drawer"` from `ComputerSwitcherProps` and `SwitcherList`, delete `Popover` / `PopoverContent` / `PopoverTrigger` imports, delete the `Popover` JSX branch, and make `min-h-11` unconditional on touch-drawer rows.
- `src/web/components/ProjectList.tsx`: Delete flat `switchable`, `computers`, `onOpenComputers`, and `onSelectComputer` props; delete the legacy fallback `onClick={computers === undefined ? onOpenComputers : undefined}` branch; replace with discriminated `ProjectListColumnProps | ProjectListPageProps`.
- `src/web/shell-model.ts`: Delete the redundant `allDevices` `useMemo` (`lines 480-483`) and its `content.allDevices` field (`line 504`), reducing `useShellModel` size below its `src/code-hygiene.baseline.json` baseline.
- `test/ui-polish/screens.ts`: Delete `sidebar.switcher-hover` (desktop popover hover screen) and narrow `sidebar.switcher` from `DM` (`["desktop", "mobile"]`) to `M` (`["mobile"]`).
- `scripts/verify-list-header.ts`: Delete desktop `Switch computer (...)` button and `ChevronDown` assertions; assert desktop multi-computer static `<h1>` truncation, absence of any `Switch computer` button or chevron, and `AppRail` computer switching instead.
- `src/web/components/ComputerSwitcher.test.tsx`, `src/web/components/ProjectList.test.tsx`, `src/web/devices.test.tsx`, `src/web/sidebar-layout.test.tsx`, `src/web/slime-cohesion.test.tsx`: Delete desktop popover test cases and legacy `switchable` / `onOpenComputers` props on desktop `ProjectList` tests, replacing desktop switching coverage with static header plus `AppRail` assertions.
- `docs/ui-standard.md`: Updated in this planning step to remove desktop `ComputerSwitcher` trigger wording from Section 16.

### 7. Skeleton files

- [src/web/project-list.ts](../src/web/project-list.ts): Defines `ProjectListLayout`, `ProjectListHeaderMode`, `ProjectListComputerSwitcher`, and the `projectListHeaderModeOf` skeleton function (`throw new Error("Not implemented")`).
- [src/web/desktop-computer-switcher.test.tsx](../src/web/desktop-computer-switcher.test.tsx): Executable real-fixture acceptance and regression test suite covering every scenario in Section 8.
- [docs/ui-standard.md](ui-standard.md): Updated Section 16 specifying static desktop `ProjectList` headers and `AppRail` computer switching while keeping Section 20 touch-phone `ComputerSwitcher` drawer rules.
- [docs/README.md](README.md): Adds this design document to the Standards index.

### 8. Verification plan

#### Acceptance scenarios

Every quoted user phrase ("这里显示不全，不用修复，删除这个入口，就用左边的就行") and every settled rule maps to an executable scenario below:

1. **S1: Desktop multi-computer header is static with no switcher trigger or popover (maps to "删除这个入口").**
   - First: Boot `<App />` on desktop with two linked computers (`Mac` and `东京`) and click `Mac` on `AppRail`.
   - Next: Inspect the `ProjectList` header and click the computer name heading.
   - User sees: A static `<h1>` showing `Mac` beside the `shrink-0` `New project manager` `+` button, zero `Switch computer` button, zero `ChevronDown` icon in `<header>`, and zero `Computers` popover dialog.
2. **S2: Desktop computer switching works solely through left `AppRail` across two consecutive turns and manages computers from `AppRail` (maps to "就用左边的就行" and category "Two consecutive turns in the same conversation").**
   - First: Boot `<App />` on desktop with `Mac` and `东京`, select `Mac` on `AppRail`, and send two consecutive messages in `Mac`'s PM conversation.
   - Next: Click `东京` on `AppRail`, verify `ProjectList` heading updates to `<h1>东京</h1>` with `东京`'s PMs and route `#/d/<id>/c/1`, switch back to `Mac` via `AppRail`, and click `Account` on `AppRail`.
   - User sees: Both consecutive turns post to `Mac`, `AppRail` switches cleanly between `Mac` and `东京` (including offline read-only computers), and `Account` opens `Settings` on the `Computers` tab.
3. **S3: Desktop long computer name truncates cleanly without switcher chrome (maps to "这里显示不全，不用修复，删除这个入口").**
   - First: Boot `<App />` on desktop at default and narrow (`11.5rem` / `13.75rem`) list widths with local computer named `Yuxin Zhang's MacBook Pro` and a second linked computer `Tokyo Mini`.
   - Next: Inspect `<header>` inside `ProjectList`.
   - User sees: `<h1 title="Yuxin Zhang's MacBook Pro">` truncates with ellipsis, keeps positive clearance before the `shrink-0` `+` button, has zero `ChevronDown`, and preserves `data-window-drag` on `<header>`.
4. **S4: Touch-phone `ProjectList` keeps `ComputerSwitcher` bottom drawer and `Manage computers...` intact (maps to cross-entry-point and layout coverage).**
   - First: Boot `<App />` under touch-phone `MOBILE_SHELL_QUERY` (`390x844`, `pointer: coarse`) with `Studio Mac` (online, 1 ask badge) and `Tokyo Mini` (offline, 3 ask badges).
   - Next: Tap `Switch computer (Studio Mac)`, inspect the bottom `Drawer` (`[data-slot="drawer-content"]`, never popover), switch to `Tokyo Mini`, open a conversation and tap `Back`, reopen the drawer, and tap `Manage computers...`.
   - User sees: Every computer row renders its platform icon, name, status dot, visible status word (`Online` / `Offline`), ask count badge, and selected check; switching updates the Projects list and survives `Back`; `Manage computers...` closes the drawer and opens `#/settings/computers`.
5. **S5: Switching layout while the mobile drawer is open closes the drawer and prevents desktop popover leakage (maps to "A state or configuration change while work or a notice waits in a queue" and layout transition safety).**
   - First: Boot `<App />` in touch-phone layout with two computers and open the `Computers` bottom drawer while a PM ask badge is active.
   - Next: Flip the viewport media query from touch phone to desktop, then back to touch phone.
   - User sees: On desktop, the drawer closes immediately, `ProjectList` shows static `<h1>` with zero switcher button, and `AppRail` shows both computers; flipping back to touch phone keeps the drawer closed until tapped again.
6. **S6: Restart / reload mid-session preserves active computer and static desktop header (maps to "A restart in the middle of the operation").**
   - First: Switch to remote computer `东京` via `AppRail` on desktop (`#/d/<id>/c/1`).
   - Next: Remount / reload the app at `#/d/<id>/c/1` (simulating a browser or daemon restart).
   - User sees: Desktop restores `东京` directly with `AppRail` highlighting `东京` and `ProjectList` displaying static `<h1>东京</h1>` with zero switcher popover.
7. **S7: Reopening a closed or stale view after device list changes (maps to "Reopening a closed view after cached data becomes stale").**
   - First: Boot desktop with a single computer (`Mac`), open `Mac`'s project list, then push a `resync` / `account.updated` event while `/api/devices` returns `[Mac, 东京]` (including a deferred `/api/devices` response).
   - Next: Wait for the refreshed device list to settle.
   - User sees: `东京` appears in `AppRail` immediately while `ProjectList` header remains a static `<h1>Mac</h1>` without morphing into a switcher button.
8. **S8: Large data volume (maps to one-month sizing: 300 finished Workers, 30,000 messages, 50,000 step logs).**
   - First: Render `ProjectList` with 25+ active/pinned/archived PMs and multiple linked computers, alongside the existing `stress` seed and `streaming.test.tsx` re-render guard.
   - Next: Switch computers via `AppRail`, filter PMs, and stream messages.
   - User sees: Instant header rendering, zero `ProjectList` re-renders during streaming or background Worker pulses, and no clipping or lag.
9. **S9: Malformed or dirty device data (maps to "Malformed or dirty data").**
   - First: Boot `<App />` when `GET /api/devices` returns 404 (older daemon) or returns a device with an unknown `platform` string or empty/long name, and call `projectListHeaderModeOf` with `0` or negative counts.
   - Next: Navigate to the computer's project list on desktop and touch phone.
   - User sees: Safe fallback to static `<h1>` (`"heading"`), zero crashes, and working `AppRail` selection.
10. **S10: Dead-code and contract guard (maps to Section 6 deletions and `REVIEW.md` guard rules).**
    - First: Inspect `ComputerSwitcher.tsx`, `ProjectList.tsx`, `shell-model.ts`, `WorkbenchSurfaces.tsx`, and `test/ui-polish/screens.ts`.
    - Next: Assert `ComputerSwitcher.tsx` has zero `Popover` imports or `"popover"` variant, `ProjectList.tsx` forbids `switcher` on `layout: "column"` and delegates header mode to `projectListHeaderModeOf`, `shell-model.ts` has no `allDevices`, and `screens.ts` scopes `sidebar.switcher` strictly to `mobile` with `sidebar.switcher-hover` removed.
    - User sees: Zero dead desktop switcher code left behind.

**Inapplicable categories:**

- **Cross-vendor prompt-cache preservation (`TokenUsage.cacheRead`)**: Does not apply because this change edits only React layout components and web tests (`src/web/`) and never touches session prompts, messages, tools, or MCP definitions across any vendor in `src/shared/vendors.ts`.
- **Feishu and `hub` CLI entry points**: Do not apply because neither Feishu cards nor the `hub` CLI render the web `ProjectList` header or `ComputerSwitcher` component.
- **Cross-platform native binaries (`src/daemon/platform/`, `apps/macos/`, `apps/windows/`)**: Web shell chrome is identical across macOS `WKWebView`, Windows `WebView2`, and Linux Chromium, and native `data-window-drag` handling is already tested in `src/web/shell.test.tsx`; no native code changes.

#### `REVIEW.md` rules from `origin/main`

Every rule in `git show origin/main:REVIEW.md` whose `Trigger:` matches a file in this plan:

1. **`Front-end selectors return stable references`** (`src/web/shell-model.ts`): Satisfied by deleting the un-cached `allDevices` array, reusing WeakMap-cached `c.railComputers`, and memoizing `listSwitcher` in `WorkbenchSurfaces.tsx` (omitted on desktop) so `ProjectList` keeps zero re-renders in `src/web/streaming.test.tsx`.
2. **`Stale in-flight queries never overwrite fresh mutations`** (`src/web/**`): Satisfied because zero React Query cache writes or mutation guards are altered; `src/web/query-write-guard.test.ts` remains green.
3. **`Interface changes come with a real-browser render`** (`src/web/components/**`): Satisfied by 2x headless Chromium prototype screenshots in planning and full before/after real-browser Playwright verification across wide desktop (`1280px`), narrow desktop (`960px` and `11.5rem` list), and touch phone (`390x844`) in implementation and review.
4. **`A rewrite keeps what the old code guaranteed`** (`src/web/**`): Only the user-rejected desktop `ProjectList` switcher popover is dropped; long computer name truncation, `shrink-0` `+` button clearance, `data-window-drag` on `<header>`, `AppRail` switching and `Account`/`Settings` -> `Computers`, touch-phone bottom `Drawer` switching and `Manage computers...`, offline read-only selection, and zero re-renders during streaming all survive with updated automated coverage.
5. **`Tests wait for events, not for time`** (`**/*.test.tsx`, `test/**`): Every new and updated test awaits DOM roles or `waitFor` conditions with zero fixed sleeps or wall-clock duration assertions.
6. **`Planned acceptance scenarios cover every requirement and pass real tests`** (`**`): Every quoted user phrase, settled rule, matching `REVIEW.md` rule, and applicable category is mapped above to executable real-fixture tests in `src/web/desktop-computer-switcher.test.tsx` with recorded pre-implementation failing baseline and post-implementation real-browser Playwright sequences.
7. **`A result is matched to its request by an id both carry`** (`src/web/**`): No asynchronous request/result correlation logic changes; computer switching remains synchronous local selection/route state.
8. **`A guard detects changes to the behavior it protects`** (`scripts/**`, `**/*.test.tsx`): Pre-implementation tests fail against the un-fixed code (positive detection), and `scripts/verify-list-header.ts` measures real browser DOM geometry for both desktop static `<h1>` and touch-phone `Switch computer` header controls.

#### Real-environment and real-CLI verification

- **Web flows (run locally in an isolated temporary `AGENT_HUB_HOME` with Playwright + Chromium)**:
  - Start an isolated Bellwood daemon, build `src/web/`, and run a Playwright script capturing start-to-finish screenshot sequences (never a single static frame) for:
    1. Wide (`1280x800`) and narrow (`960x680` with `11.5rem` list width) desktop with two computers (`Yuxin Zhang's MacBook Pro` + `Tokyo Mini`): initial static `<h1>` header resting state -> hover over `<h1>` (confirming no button chrome or popover) -> click `Tokyo Mini` in left `AppRail` (confirming switched list and static `<h1>Tokyo Mini</h1>`) -> click `Account` in `AppRail` (confirming `Settings` -> `Computers` opens).
    2. Touch phone (`390x844`, `hasTouch: true, isMobile: true`) with two computers: initial Projects header with `Switch computer (...)` -> tap header to open `Computers` bottom drawer -> select `Tokyo Mini` and confirm switched list -> reopen drawer and tap `Manage computers...` to confirm `#/settings/computers` opens.
  - Also run `pnpm verify` (which executes the updated `scripts/verify-list-header.ts` in headless Chromium) and `pnpm ui:polish shots --only sidebar.devices,sidebar.switcher,sidebar.narrow`.
- **Real CLI scenarios**: None apply (pure web UI shell change).
- **Prompt-cache preservation (hard gate)**: Not applicable (zero prompt, message, tool, or MCP changes).
- **Feishu, multi-computer mesh, and desktop app flows**: Web multi-computer switching is exercised locally via Playwright route fixtures (`scripts/verify-list-header.ts` and `test/ui-polish` `two-devices` scenario); native macOS/Windows packaging is untouched, and real two-computer mesh transport is unchanged (if a real-environment reviewer does not run live multi-host mesh, record that transport-only portion as unchanged/not applicable to this web header edit).
- **Local load**: Run at most one local real-environment verification session at a time.

#### Commands and visual checks

- Planning baseline:
  - `pnpm typecheck` (exits 0)
  - `pnpm exec vitest run src/web/desktop-computer-switcher.test.tsx src/docs-guard.test.ts` (all new/changed tests in `desktop-computer-switcher.test.tsx` fail; all unchanged-rule regression tests and `docs-guard.test.ts` pass)
  - 2x headless Chromium prototype screenshots in `/tmp/remove-desktop-computer-switcher/prototypes/`
- Implementation gate:
  - `pnpm exec vitest run src/web/desktop-computer-switcher.test.tsx src/web/project-list.test.ts src/web/components/ProjectList.test.tsx src/web/components/ComputerSwitcher.test.tsx src/web/devices.test.tsx src/web/mobile-shell.test.tsx src/web/streaming.test.tsx test/ui-polish/screens.test.ts`
  - Fast local gate once edits are final: `pnpm lint`, `pnpm typecheck`, `pnpm test:related`, `pnpm verify`
  - Real-browser start-to-finish screenshot sequences for desktop (`1280x800` and `960x680`) and touch phone (`390x844`) attached in the Worker report `文件` field
