# Unified right-hand pure-white preview, project file browser, and composer image thumbnails

> Snapshot: 2026-11-30 (commit `81837fbe`)

Bellwood currently handles file previews and project files across disconnected surfaces: sent attachments, deliverables, inline Markdown links, and Worker report chips each open a separate modal dialog (`FilePreview`) over a dark scrim with a `bg-muted` image stage, staged composer images show only a generic filename chip with no thumbnail or pre-send preview, a floating red `NoticeBar` hovers above the composer on staging or upload errors, and `Info -> Folders` is a static path list with no way to browse or read project files. This plan unifies all three into one restrained architecture: compact PM-tinted (`bg-bubble-me`) image thumbnail tiles inside the chat composer with no floating top error banner, one pure-white (`bg-background`) side-by-side preview and read-only project file surface in the right-hand `WorkPanel` backed by one shared `FileViewerBody`, and on-demand `Expand` into the full-size pure-white `FilePreview` dialog.

## Plan review and decisions

### Files to review

- [docs/unified-files-and-preview-design.md](unified-files-and-preview-design.md): This unified plan covering codebase history, first-principles candidate comparison, color and model boundaries, security and memory bounds, deletions, skeleton contracts, and numbered acceptance scenarios `S1` through `S12`.
- [docs/ui-standard.md](ui-standard.md): Updates sections 5, 7, 8, 10, 12.2, and 16 for the `Folder` and `ImageOff` icons, composer-only `bg-bubble-me` staged image tiles, inline bottom-row composer error status replacing the top error banner, quiet header `Folder` entry button, unified pure-white `WorkPanel` preview and `Files` modes, pure-white expanded `FilePreview`, and `#/pm/<id>/files` route.
- [docs/README.md](README.md): Indexes [docs/unified-files-and-preview-design.md](unified-files-and-preview-design.md) under Standards.
- [src/shared/limits.ts](../src/shared/limits.ts), [src/shared/project-files.ts](../src/shared/project-files.ts), [src/shared/api.ts](../src/shared/api.ts), [src/shared/ledger.ts](../src/shared/ledger.ts), and [src/shared/index.ts](../src/shared/index.ts): Shared numeric caps, project-file wire types and relative-path validators, `API_PATHS` builders, and optional `Ledger.pmProjectFolders`.
- [src/daemon/ui-server/file-stream.ts](../src/daemon/ui-server/file-stream.ts), [src/daemon/project-files.ts](../src/daemon/project-files.ts), and [src/daemon/ui-server/routes-project-files.ts](../src/daemon/ui-server/routes-project-files.ts): Compiling daemon skeleton for shared RFC 9110 byte-range streaming and sandbox CSP, bound-folder path security and `openRegularFileNoFollow` reading, and Fastify HTTP routes.
- [src/web/limits.ts](../src/web/limits.ts), [src/web/ui/icons.ts](../src/web/ui/icons.ts), [src/web/route.ts](../src/web/route.ts), [src/web/side-panel.ts](../src/web/side-panel.ts), [src/web/client.ts](../src/web/client.ts), and [src/web/upload.ts](../src/web/upload.ts): Web limits, `Folder` and `ImageOff` icons, `#/pm/<id>/files` route type, five-variant `WorkPanelContent` union (`tab`, `info`, `worker`, `files`, `preview`), `project` file-action target, and `StagedFile.previewUrl` plus `retain` / `ensurePreviews` contracts.
- [src/web/staged-preview.ts](../src/web/staged-preview.ts), [src/web/file-preview-host.tsx](../src/web/file-preview-host.tsx), [src/web/project-files-model.ts](../src/web/project-files-model.ts), [src/web/useProjectFiles.ts](../src/web/useProjectFiles.ts), [src/web/components/FileViewerBody.tsx](../src/web/components/FileViewerBody.tsx), [src/web/components/WorkPanelFilePreview.tsx](../src/web/components/WorkPanelFilePreview.tsx), and [src/web/components/ProjectFilesPanel.tsx](../src/web/components/ProjectFilesPanel.tsx): Compiling frontend skeleton for bounded `LRUCache` object-URL ownership, workbench right-panel preview context, `WeakMap`-cached selectors, generation-guarded React Query hooks, shared pure-white `FileViewerBody`, unified right-panel file preview, and on-demand project file browser.
- [src/daemon/project-files.acceptance.test.ts](../src/daemon/project-files.acceptance.test.ts), [src/daemon/ui-server/project-files-routes.acceptance.test.ts](../src/daemon/ui-server/project-files-routes.acceptance.test.ts), and [src/web/unified-files-and-preview.acceptance.test.tsx](../src/web/unified-files-and-preview.acceptance.test.tsx): Executable acceptance tests with real SQLite ledgers, real Fastify injection, real filesystems, and real React / `QueryClient` trees mapped to `S1` through `S12`.

### Project Manager plan review

Confirm before implementation starts that:

1. Every quoted user sentence in Section 1 maps to at least one numbered acceptance scenario in Section 8.
2. Section 3 compares structurally distinct architectures from first principles, cites exact `path:line` evidence for every extension and rejection, and establishes clean discriminated-union boundaries across `ScopedRoute`, `WorkPanelContent`, `WorkPanelPreview`, `FileActionTarget`, and `StagedFile`.
3. Section 8 covers all ten verification categories and every matching rule from `git show origin/main:REVIEW.md`, with real SQLite, Fastify, filesystem, and React / `QueryClient` fixtures and zero `{}` casts or `it.todo` placeholders.
4. All ten 2x Chromium prototype screenshots attached in Step 1's report visually verify the color boundary (`bg-bubble-me` inside composer thumbnails only, pure white `bg-background` in every right-hand preview and file view), complete removal of the floating top error banner above `.composer-frame`, non-IDE restraint, and `390x844` touch ergonomics.

### Decisions needed

User approval is required before implementation starts because this plan introduces user-visible layout, color, and interaction changes across the composer and right-hand panel:

1. **Unified right-hand pure-white preview surface and color boundary (Recommended: Option A).** Move all image and file previews (clicked composer staged images, sent attachments, deliverables, inline Markdown links, Worker report chips, and project files) into the right-hand `WorkPanel` on pure white (`bg-background`, `#ffffff`) side by side with the conversation, keeping an on-demand `Expand` button to open the full-size pure-white `FilePreview` dialog and full-page `WorkPanel` on `390x844` touch screens. Use the PM tint (`bg-bubble-me`, falling back to warm sand on `#/router`) exclusively on staged image thumbnail tiles inside the composer tray (`56x56px` thumbnail paired with an adjacent non-overlapping `24x24px` `X` button). See attached 2x prototypes `02`, `03`, `04`, `05`, `06`, and `10`.
2. **Removal of the floating top composer error banner (Recommended: Option A).** Delete `NoticeBar` above `.composer-frame` completely. Render transient staging rejections and upload or slash-command failures inline inside the composer's existing empty bottom-row grid cell (`col-start-2 row-start-2`, between `+` and `Send`, matching the existing `Message too long` and `Couldn't stop` pattern) as single-line truncated text with full detail on `title`, zero extra height, and zero floating chrome above the composer. Corrupt staged images keep their flat `bg-danger-soft` `Can't preview` chip inside the tray. See attached 2x prototype `02`.
3. **Quiet on-demand read-only project file browser (Recommended: Option A).** Place one `32px` ghost `Folder` icon button (`Browse project files`, hidden when no project folder is attached and hidden on `#/router`) beside `WorkPanelToggle` in the conversation header, opening `#/pm/<id>/files` in `WorkPanel` without adding a 4th tab or a 5th column. Keep browsing strictly read-only with no editor, create, rename, delete, or git controls. See attached 2x prototypes `01`, `05`, `06`, `07`, and `08`.

## For Workers and reviewers

### 1. User goal

> 「总体要极为克制，绝对不能做成ide，只在有必要的时候出现作为备选项，绝对不影响主线，绝对符合现在风格并且极为美观大方好用，按照流程出图」
> 「这个的上面的错误提示不要了」
> 「图片预览啊什么的也放到那个地方，只有在输入框里面才是项目经理背景色其他时候就白色，因为后面都要放在一起的，预览放在右边的，这两个最好一起做」

Unify pre-send composer image thumbnails, conversation file previews, and on-demand read-only project file browsing into one restrained right-hand pure-white (`bg-background`) `WorkPanel` surface sharing a single `FileViewerBody`. Keep the PM soft accent background (`bg-bubble-me`) strictly inside the composer's staged image thumbnails, remove the floating error banner above `.composer-frame`, and never turn Bellwood into an IDE.

### 2. Current state and history

#### Original structure and history

Bellwood's UI evolved along three separate tracks whose original premises now conflict with a unified file and preview workflow:

1. **Modal-only chat file previews (`src/web/components/FilePreview.tsx`, `Attachments.tsx`, `Deliverables.tsx`, `Markdown.tsx`, `WorkerReportText.tsx`).** When Bellwood only had a two-column chat layout, every clickable attachment, deliverable, Markdown file link, and Worker report chip mounted its own local `useState(false)` plus `<FilePreview>` Radix `Dialog` modal (`Attachments.tsx:40,84`, `Deliverables.tsx:29,37,43,71`, `Markdown.tsx:91,99,105,111`, `WorkerReportText.tsx:12,45`). That premise broke once commit `05492157` (`docs/work-panel-design.md`) consolidated the right side into one resizable white `WorkPanel` sheet: modal previews cover the conversation with a `30%` scrim instead of sitting beside it, duplicate modal state across six leaf components, and paint `bg-muted` behind images (`FilePreview.tsx:273`).
2. **Generic file-chip staging and floating `NoticeBar` (`src/web/upload.ts`, `src/web/components/Composer.tsx`).** Commit `05bc0d04` added image and video thumbnails to sent `FileCard` items (`Attachments.tsx:47-55`), but left `ComposerChips` (`Composer.tsx:96-108`) rendering every staged image as a generic `FileText` filename chip with no thumbnail and no `blob:` URL support. Staging and upload errors rendered in a standalone `NoticeBar` floating above `.composer-frame` (`Composer.tsx:140-156,356`), while `tooLong` and `stop.failed` rendered quietly inside `.composer-frame`'s bottom action row (`Composer.tsx:445-446`). The floating `NoticeBar` visually disrupts the chat stream and blocks `ComposerMenu` (`Composer.tsx:351`).
3. **No read-only project file browser (`src/daemon/workspace-files.ts`, `src/web/components/InfoTab.tsx`).** `workspace-files.ts` returns up to 50 flat relative path strings for `@` autocomplete via `git ls-files`, hiding gitignored outputs and omitting directory hierarchy, sizes, mtimes, and strict `dataHome` exclusion. `Info -> Folders` (`InfoTab.tsx:429-453`) renders static `<li>` paths with no browse action.

The code in each area is clean, but the **structure itself** splits one user activity ("inspect images and files alongside this conversation") across two disconnected containers (modal `Dialog` vs right-hand `WorkPanel`) and two error placements (floating `NoticeBar` vs inline composer footer).

#### Core concepts

Inventory of existing concepts and containers sharing the same inspection lifecycle:

- **Right-hand workbench sheet (`WorkPanel` in `src/web/components/WorkPanel.tsx:123-141`, `src/web/side-panel.ts:8-46`, `src/web/App.tsx:128-141,224-260`).** Owns desktop resizable sheet geometry (`18rem` to `50rem`, default `28rem`, `4px` frame-wood gap via `PaneHandle seam="gap"`), `AccentScope` inheritance, `layout="page"` full-screen mobile switching, and close/back exit transitions (`workPanelExitsOf`). Currently holds three content variants: `tab` (`active` or `completed`), `info` (`pmId`, `page`), and `worker` (`workerId`). Write authority over panel route lives in `useWorkbenchNav` (`src/web/workbench-nav.ts`); write authority over open/tab state lives in `useShellModel` (`src/web/shell-model.ts:172-178`).
- **Multi-format file viewer (`FilePreview.tsx:43-316`, `src/shared/preview.ts:3-119`).** Already classifies and renders Markdown (with `Preview`/`Source` toggle and `72ch` column), 40+ Shiki-highlighted code languages with `Copy`, sticky-header CSV/TSV tables capped at `MAX_PREVIEW_CSV_ROWS` (`1,000`), PDF iframes, sandboxed HTML iframes, native video/audio, images, and binary fallback. Currently coupled to Radix `Dialog`, breaks `blob:` URLs by unconditionally appending `?inline=1` (`FilePreview.tsx:35`), lacks `<img onError>` fallback (`FilePreview.tsx:274`), and paints `bg-muted` instead of `bg-background` (`FilePreview.tsx:273`).
- **Per-conversation staging store (`useStagingStore` in `src/web/upload.ts:184-241`).** Single shell-level owner in `shell-model.ts:160` shared by PM conversations (`WorkbenchSurfaces.tsx:122`), Worker detail (`WorkPanelShell.tsx:49`), and Router (`WorkbenchSurfaces.tsx:222`). Currently unbounded across deleted conversations (unlike `useDraftStore`, which exposes `retain` called by `usePruneStaleDrafts` in `shell-actions.ts:42-83`) and owns no `blob:` URL pool.
- **Bound project folders (`project_folders` SQLite table via `src/daemon/ledger/projects.ts:77-80,139-226`).** Single write authority for active project folders (`removed_at IS NULL`), emitting `folders.updated` WebSocket changes. `Ledger` currently exposes only `pmProjectMainFolder(pmId)` (`src/shared/ledger.ts:318`), not all active folders for a PM.
- **File security and streaming (`src/daemon/sent-files.ts:37-39,104-127`, `src/daemon/platform/win32/fs-safe.ts:48-179`, `src/daemon/ui-server/stored-files.ts:18-65`, `src/daemon/peers/proxy.ts:19-24,103-180`).** `SENSITIVE_HOME_PATHS`, `SENSITIVE_SYSTEM_PATHS`, `.git` blocking, `openRegularFileNoFollow`, Windows device/ADS rejection, RFC 9110 `Range` streaming, sandbox CSP headers, and Mesh mTLS proxying already exist. Missing: a strict bound-folder-only `ProjectFilesService` with zero `dataExceptions`, and a shared `file-stream.ts` helper so stored files and project files share one range and CSP implementation.
- **Missing concepts.** (1) Workbench-level `FilePreviewHost` context directing every file click to the right-hand pure-white `WorkPanel`; (2) bounded `StagedPreviewPool` (`LRUCache`) owned by `useStagingStore`; (3) strict read-only `ProjectFilesService` and `#/pm/<id>/files` route; (4) unified inline composer status slot inside `ROW_CLASS` replacing `NoticeBar`.

#### Verified evidence

- `[Measured]` `DesktopWorkbench` (`src/web/App.tsx:83-145`, `src/web/shell-layout.ts:53-72`, `src/web/limits.ts:12-21`) enforces the four-column floor (`4.5rem` rail, `11.5rem` list, `20rem` chat, `18rem` panel) and renders `#/router` as a single sheet when `c.routerActive` is true. Verified by reading source.
- `[Measured]` `WorkPanelHeader` (`src/web/components/WorkPanel.tsx:27-73`, `src/web/styles.css:1590-1602`) fits `Active N`, `Completed N`, `Info` with `gap-5` and a `28px` close button inside `18rem` min-width and already shrinks padding below `22rem`. Verified by reading source.
- `[Measured]` Six call sites mount separate `<FilePreview>` modal dialogs: `Attachments.tsx:84`, `Deliverables.tsx:37,71`, `Markdown.tsx:99,111`, and `WorkerReportText.tsx:45`. Verified via `git grep -n "FilePreview" src/web/`.
- `[Measured]` `FilePreview.tsx:35` hardcodes ``const inlineUrl = (url: string) => `${url}?inline=1` ``, line `273` uses `bg-muted`, and line `274` renders `<img>` with no `onError` handler. Verified by reading source.
- `[Measured]` `Composer.tsx:49` defines `ROW_CLASS = "relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-y-0.5 px-1.5 pt-1 pb-1.5"` where `col-start-1` holds `+`, `col-start-2` is currently unused, and `col-start-3` holds `tooLong`, `stop.failed`, and `Send`/`Stop` (`Composer.tsx:444-461`). `NoticeBar` renders outside `.composer-frame` at `Composer.tsx:356` and blocks `ComposerMenu` at `Composer.tsx:351`. Verified by reading source.
- `[Measured]` `src/web/styles.css:61,224` defines `--color-bubble-me: color-mix(in srgb, var(--primary) var(--mix-bubble-me), #ffffff)` with `--mix-bubble-me: 12%`, passing `>= 4.5:1` contrast across all 24 slime colors (`src/web/lib/palette.test.ts:116`). Verified via `git grep` and reading source.
- `[Measured]` `src/web/ui/ui-standard.test.tsx:303-315` enforces `CHIP_CLOSE_CLASS = "touch-target ..."`, `className={CHIP_CLOSE_CLASS} onClick={() => onRemoveFile...}`, `pointer-coarse:min-h-11` on right-panel rows, `right-rail-scroll`, `[contain:layout_style]`, and zero `opacity-0` / `group-hover:opacity`. Verified by reading source.
- `[Measured]` `test/ui-polish/in-page.ts:139-152,278-279` flags `machine:overlap` when visible sibling buttons intersect by more than `2x2px`, and `machine:box-in-box` for framed boxes inside framed boxes. Verified by reading source.
- `[Measured]` `src/daemon/ui-server/entry.ts:52` and `src/daemon/peers/proxy.ts:19-24,103-180` automatically proxy any `/api/*` route outside `ENTRY_ONLY_API_PREFIXES` over Mesh mTLS, forwarding `Range`, `Content-Range`, `Accept-Ranges`, `ETag`, and enforcing sandbox CSP. Verified by reading source.
- `[Measured]` `lucide-react` exports `Folder` and `ImageOff` as icon objects (`node -e "import('lucide-react')..."`). Measured via Node command.

### 3. Reference designs and approach comparison

#### Mature product references

1. **Claude web and desktop workbench** ([Anthropic Artifacts overview](https://support.anthropic.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)): Places compact rounded square image thumbnails in the composer tray above the draft input and opens rich previews and documents side by side in a single clean right-hand sheet so the conversation stays visible and uninterrupted.
2. **GitHub repository tree and blob viewer** ([GitHub source view](https://github.com/facebook/react)): Uses a single-column folders-first directory list with clickable path breadcrumbs, instant filename filtering, and a read-only blob viewer with Markdown `Preview`/`Source` toggle, syntax-highlighted code, CSV tables, images, and PDFs.
3. **macOS Quick Look** ([Apple Quick Look guide](https://support.apple.com/guide/mac-help/view-and-edit-files-with-quick-look-mh14119/mac)): Keeps read-only file inspection completely separate from editing tools, offering fast side-by-side or full-screen inspection plus explicit handoff to Finder or the system app without injecting IDE toolbars or file mutation controls.

#### Candidate designs

We compare three structurally distinct architectures, including what we would build from day one:

| Dimension | Candidate A: Unified right-hand pure-white `WorkPanel` (`files` + `preview`) + shared `FileViewerBody` + composer-only `bg-bubble-me` tiles + inline bottom-row error status (Recommended, day-one design) | Candidate B: Separate modal `FilePreview` for chat and staged images + separate `Files` mode in `WorkPanel` + keep floating `NoticeBar` | Candidate C: Persistent 5th IDE file-tree column + 4th `WorkPanel` `Files` tab + toast notification stack |
| --- | --- | --- | --- |
| User intent and color boundary | Exact match: `bg-bubble-me` only on composer staged image tiles; every preview and project file renders side by side on pure white `bg-background` in `WorkPanel`; zero floating top error banner. | Splits previews across two containers (modal for chat/staged, right sheet for project files), leaves floating top red banner, and tints modal image stage with `bg-bubble-me` or `bg-muted`. | Breaks restraint and non-IDE rule, breaks four-column `960x560` floor, and adds permanent chrome. |
| Side-by-side reading with chat | Every staged image, sent attachment, deliverable, and project file sits beside the conversation across the `4px` wood gap, with one-click `Expand` to full-size pure-white dialog. | Chat attachments and staged images cover the conversation behind a `30%` dark scrim. | Squeezes chat below `20rem` on normal laptops and crowds `WorkPanelHeader` at `18rem`. |
| Reuse and single-path simplicity | One `FileViewerBody`, one `WorkPanel` resizable container, one `useStagingStore` URL pool, one `file-stream.ts`, one inline composer error slot (`row-start-2`). | Two preview hosts (`Dialog` vs `WorkPanel`) and two composer error placements (`NoticeBar` vs `row-start-2`). | Adds parallel column resize logic, a 4th tab that clips at `18rem`, and a new toast stack. |
| Mobile (`390x844`) ergonomics | `WorkPanel layout="page"` renders every preview and file view as a clean full-screen white page with `Back` and `44px` touch rows; composer stays compact. | Nested modal dialogs on top of mobile pages; floating error bar shifts messages above soft keyboard. | Unusable multi-drawer IDE navigation on phones. |
| Complexity and risk | Low: cleanly extends `WorkPanelContent`, `ScopedRoute`, `useStagingStore`, and `FileViewerBody` with zero parallel containers. | Medium: ongoing drift between modal previews and side-panel previews. | High: conflicts with `desktop-shell-squeeze-design.md` and `work-panel-design.md`. |

Candidate A is the architecture we would build from day one. Its premises hold directly on top of Bellwood's `WorkPanel`, `AccentScope`, `useStagingStore`, and Mesh proxy without needing a foundation rebuild.

#### Extending existing concepts

- **Extend `WorkPanelContent` (`src/web/side-panel.ts:8-11`) instead of adding a 4th tab to `WorkPanelHeader` or a 5th column.**
  - Source evidence rejecting a 4th tab: `WorkPanelHeader` (`src/web/components/WorkPanel.tsx:45-57`) already places `Active N`, `Completed N`, and `Info` with `gap-5` (`20px`) plus a `28px` close button inside an `18rem` (`288px` at `Compact`) minimum pane (`src/web/limits.ts:14`), and `src/web/styles.css:1594-1600` already shrinks padding and gaps below `22rem` just to fit three tabs. A 4th tab overflows `18rem`, triggers `machine:clipped`, and adds permanent tab noise to every Worker visit.
  - Source evidence rejecting a 5th column: `DesktopWorkbench` (`src/web/App.tsx:113-143`, `src/web/shell-layout.ts:62-67`) locks the four-column desktop floor (`874px` at `Compact`, `955px` at `Default`, inside the `960x560` native minimum window). A 5th column breaks the `960px` floor.
  - Extending `WorkPanelContent` with `{ kind: "files"; pmId: PmId }` and `{ kind: "preview"; preview: WorkPanelPreview }` reuses the exact resizable `Pane`, `PaneHandle seam="gap"`, `layout="page"` mobile switch, and pure-white `.shell-sheet` surface. On `#/router`, when `preview` is open, `DesktopWorkbench` splits `.shell-frame` with the exact same `PaneGroup` + `PaneHandle seam="gap"` + white `WorkPanel` sheet (`DesktopShellMode` adds `"router-panel"`).
- **Extract shared `FileViewerBody` from `FilePreview.tsx` instead of writing a second viewer.** Both right-hand `WorkPanelFilePreview` / `ProjectFilesPanel` and the on-demand `Expand` `FilePreview` dialog render through `FileViewerBody` on pure white `bg-background`.
- **Extend `useStagingStore` (`src/web/upload.ts:184-241`) instead of component-local object URLs.** `useStagingStore` already owns per-conversation staged files across PM, Worker, and Router composers. Owning `StagedPreviewPool` inside `useStagingStore` prevents flicker on conversation switches and guarantees revocation on remove, send, prune, LRU eviction, and unmount.
- **Why `FileCard` (`src/web/components/Attachments.tsx:27-87`) is not extended for composer staged thumbnails.** Source evidence: (1) `FileCard` wraps its body in one `<button data-file-card>` (`Attachments.tsx:76-83`), so adding a per-item `X` remove button creates invalid nested interactive `<button>` elements; (2) `FileCard` invokes `useFileExpired` (`Attachments.tsx:41`) and maps `img onError` to `FILE_EXPIRED_TEXT` ("File expired"), which is wrong for local pre-upload browser files; (3) `FileCard` takes `~200px` wide with two text lines suited to sent bubbles, not a dense multi-screenshot composer tray.
- **Why `Composer`'s existing `col-start-2 row-start-2` grid cell replaces `NoticeBar` (`Composer.tsx:49,140-156,444-461`).** `Composer.tsx` already puts `tooLong` and `stop.failed` inside `row-start-2` inside `.composer-frame`. Consolidating `staging.notice` into that same bottom row removes the floating top banner completely while keeping `role="alert"` accessibility and zero height jump.
- **Why `src/daemon/project-files.ts` sits beside `workspace-files.ts`.** `src/daemon/workspace-files.ts:17,41-97` serves `@` autocomplete via `git ls-files`, omitting gitignored outputs, directory hierarchy, byte sizes, mtimes, and strict `dataHome` exclusion. `project-files.ts` owns live directory listing, bounded search, and safe file streaming while reusing `fileScore` from `workspace-files.ts`, `SENSITIVE_HOME_PATHS` and `sensitivePathsOf` from `sent-files.ts`, `openRegularFileNoFollow` and path helpers from `src/daemon/platform/index.ts`, and the shared `file-stream.ts` helper extracted from `stored-files.ts`.

#### Model boundaries

Every variant is named in the type system and enforced at the boundary so common transitions share one lifecycle:

- **Route union (`src/web/route.ts`).** `ScopedRoute` adds `{ view: "files"; pmId: PmId }` (`#/pm/<id>/files`, `#/d/<deviceId>/pm/<id>/files`). `INFO_PAGES` remains strictly PM settings pages.
- **Panel union (`src/web/side-panel.ts`).** `WorkPanelContent` becomes a five-variant union:
  - `{ kind: "tab"; tab: Exclude<WorkPanelTab, "info"> }`
  - `{ kind: "info"; pmId: PmId; page: InfoPage | null }`
  - `{ kind: "worker"; workerId: ConversationId }`
  - `{ kind: "files"; pmId: PmId }`
  - `{ kind: "preview"; preview: WorkPanelPreview }`
- **Preview origin union (`src/web/file-preview-host.tsx`).** `WorkPanelPreview` discriminates cleanly by `origin`:
  - `{ origin: "staged"; file: PreviewFile; stagedKey: string; conversationKey: string; returnLabel: string | null }` (always `file.target === null`, auto-closes if `stagedKey` is removed/sent or conversation changes)
  - `{ origin: "conversation"; file: PreviewFile; returnLabel: string | null }` (opened from sent `FileCard`, deliverable `MediaThumb`/`DocumentLink`, inline Markdown `InlineSentImage`/`SentFileLink`, or Worker `ReportFileChip`)
- **File action target union (`src/web/client.ts`).** `FileActionTarget` adds `{ kind: "project"; pmId: PmId; folderId: ProjectFolderId; relPath: string }` beside `sent` and `upload`.
- **Staged file boundary (`src/web/upload.ts`, `src/web/staged-preview.ts`).** `StagedFile` adds optional `previewUrl?: string | null`. `stagedFileMime` and `isStagedImageFile` classify image vs non-image files (`file.type` first, then `sentFileMime(file.name)`). Only `StagedPreviewPool` calls `URL.createObjectURL` / `URL.revokeObjectURL`.
- **Daemon security boundary (`src/daemon/project-files.ts`).** Every list, search, content read, and desktop action passes through one internal path-resolution boundary that validates `pmId`, reads active `project_folders` (`removed_at IS NULL`) from `Ledger.pmProjectFolders`, rejects invalid POSIX `relPath` / NUL / Windows device names / ADS colons, resolves symlinks via `realpath`, blocks `.git`, `dataHome` (with zero exceptions), `SENSITIVE_HOME_PATHS`, `SENSITIVE_SYSTEM_PATHS`, and any escape outside the bound folder root, and opens regular files via `openRegularFileNoFollow` with post-open `fstat`/`lstat`/`realpath` TOCTOU verification.

#### Design red-flag screening

- **Shallow module.** Avoided. `src/daemon/project-files.ts` concentrates path normalization, symlink/TOCTOU defense, `dataHome` isolation, binary sniffing, stat-keyed caching, and I/O slot accounting behind four methods (`listDir`, `searchFiles`, `openFile`, `resolveActionTarget`). `src/web/staged-preview.ts` concentrates MIME classification, `LRUCache` object-URL pooling, and `PreviewFile` construction behind four exports.
- **Information leakage.** Avoided. HTTP endpoints accept and return `folderId` plus normalized POSIX `relPath`; raw host filesystem paths never appear in request parameters, `ETag` headers, or error messages. `Composer.tsx` never touches `LRUCache` or `URL.createObjectURL`; `FileViewerBody.tsx` never imports staging or routing types.
- **Temporal decomposition.** Avoided. Path validation, symlink checking, and `openRegularFileNoFollow` live together in `project-files.ts`; URL creation, reuse, LRU eviction, explicit release, and teardown live together in `createStagedPreviewPool`.
- **Pass-through method.** Avoided. `routes-project-files.ts` parses HTTP inputs and delegates directly to `ProjectFilesService` and `sendSafeFileStream`.
- **Split ownership.** Avoided. `useStagingStore` is the single writer for staged files and `blob:` URLs; `Ledger.pmProjectFolders` is the single reader of bound project folders; `FilePreviewHostProvider` is the single owner of active right-panel preview state.
- **Two ways to do one task.** Avoided. All previews (staged, chat, deliverable, Markdown, Worker report, project file, and expanded modal) render through one `FileViewerBody` on pure white `bg-background`. All HTTP file range and sandbox CSP streaming goes through one `file-stream.ts`. All composer errors go through one inline bottom-row status slot. Distinct typed variants of `WorkPanelContent` share one `WorkPanel` lifecycle.
- **Importable internals.** Avoided. Internal helpers (canonicalizer, binary sniffer, I/O slot tracker, cache entry validator) stay unexported inside their owning modules.
- **Hand-synced list.** Avoided. Preview kinds and MIME types derive solely from `src/shared/preview.ts` and `src/shared/sent-files.ts`; sensitive paths import `SENSITIVE_HOME_PATHS` and `sensitivePathsOf` from `src/daemon/sent-files.ts`.

#### Synthesis of prior split designs

Two prior split designs existed as drafts: one for composer staged image thumbnails (`prior-composer-image-preview-design.md`) and one for the on-demand project file browser (`prior-project-file-browser-design.md`). This plan takes the bounded `StagedPreviewPool` / `useStagingStore` lifecycle and `size-14` `bg-bubble-me` composer tile geometry from the first draft, and takes the `WorkPanel` `Files` mode, `FileViewerBody` extraction, and strict daemon `ProjectFilesService` security model from the second draft, then resolves the structural conflict between them by: (1) routing ALL previews (composer staged images, sent attachments, deliverables, inline Markdown files, Worker report chips, and project files) into the right-hand pure-white `WorkPanel` instead of keeping modal-only chat previews or `bg-bubble-me` modal stages; (2) deleting `NoticeBar` above `.composer-frame` in favor of the inline bottom-row status slot; and (3) extending `#/router` to open the same pure-white side panel on preview clicks.

### 4. Performance and bounds

1. **Invalidation.**
   - **Staged object-URL pool (`StagedPreviewPool`).** Every `blob:` URL is revoked immediately on `remove(fileKey)`, `removeSent(sent)`, `retain(keep)` when a conversation is deleted, LRU eviction past `STAGED_IMAGE_PREVIEW_CACHE_MAX`, and store unmount. Failed image decodes stay in per-key local UI state and never pollute the URL pool.
   - **Daemon directory cache (`ProjectFilesService`).** An `LRUCache` capped at `PROJECT_FILES_CACHE_MAX_DIRS = 64` caches sorted directory listings keyed by `folderRealPath + relPath` alongside the directory's `stat` identity (`dev`, `ino`, `mtimeNs`, `ctimeNs`). Before serving a cached entry, the service runs `stat` on the directory; any `mtime`, `ctime`, `ino`, or `dev` change misses immediately. Errors (`ENOENT`, `EACCES`, `ELOOP`) are never cached.
   - **Frontend React Query cache (`useProjectFiles.ts`).** Uses keys `["project-files-dir", deviceKey, pmId, folderId, relPath]` and `["project-files-search", deviceKey, pmId, folderId, query]` with `staleTime: PROJECT_FILES_STALE_MS` (`10_000`), `refetchOnMount: "always"`, and `retry: false`. Manual `Refresh` and incoming `folders.updated` WebSocket events advance the per-`(deviceKey, pmId)` monotonic counter via `queryGenerationOf` (`src/web/query-client.ts`) and read through `guardedQueryFn` so stale in-flight GET responses never overwrite fresh data.
   - **Cleanup on close.** Closing `WorkPanel` aborts in-flight React Query fetches via `AbortSignal` and clears preview text state on unmount. Daemon `close()` aborts in-flight file operations and releases open `FileHandle` slots before SQLite closes.
2. **Upper bounds (one-month sizing: 300 finished Workers, 30,000 messages, 50,000 step logs).**
   - `useStagingStore` bounds idle slots to `STAGED_SLOTS_MAX = 64` (never evicting a `busy` uploading slot) and `StagedPreviewPool` caps live `blob:` URLs at `STAGED_IMAGE_PREVIEW_CACHE_MAX = 64` (over six full 10-image drafts). If an inactive slot's preview URLs were evicted, `ensurePreviews` re-mints fresh URLs when that conversation becomes active again.
   - Project directory listings page at `PROJECT_FILES_LIST_PAGE_SIZE = 200` and cap at `PROJECT_FILES_MAX_DIR_ENTRIES = 500` entries per directory (`truncated: true`), virtualized in the web UI with `@tanstack/react-virtual`.
   - Recursive filename search scans at most `PROJECT_FILES_SEARCH_MAX_SCAN = 20_000` entries within `PROJECT_FILES_SEARCH_TIMEOUT_MS = 5_000` and returns at most `PROJECT_FILES_SEARCH_MAX_RESULTS = 50` hits.
   - Text preview requests send `Range: bytes=0-1048575` (`MAX_PREVIEW_TEXT_BYTES = 1 MB`), CSV caps at `MAX_PREVIEW_CSV_ROWS = 1_000`, binary sniffing reads at most `PROJECT_FILES_BINARY_SNIFF_BYTES = 8_192`, un-ranged full downloads cap at `PROJECT_FILES_MAX_STREAM_BYTES = 100 MB`, and concurrent open streams cap at `PROJECT_FILES_MAX_INFLIGHT = 16`.
   - JSON list and search responses flow through `@fastify/compress` (`application/json` is in `isCompressibleType`). Project file browsing writes zero SQLite rows and zero disk copies (`uploads/` and `sent-files/` stay untouched).
3. **Stable front-end references.**
   - `useStagingStore.of(key)` keeps its `cached.slot === slot` reference cache so `DraftComposer` and `Composer` skip re-renders during streaming text frames and background Worker `session.status` pulses. `ensurePreviews` runs only when an active slot has an image with `previewUrl === null`.
   - `projectFileRowsOf`, `breadcrumbSegmentsOf`, and `projectFilePreviewOf` memoize derived arrays and objects in `WeakMap`s keyed on input objects (guarded by `src/web/selectors-cache.test.ts`).
   - `FilePreviewHostProvider` exposes a stable `useMemo` callback object (`openPreview`, `closePreview`) so clicking or closing a preview never re-renders `MessageList`, `DraftComposer`, or `ProjectList` when unrelated props stay constant. `App.tsx` memoizes the conversation header `toolbar` (`FilesEntryButton` + `WorkPanelToggle`).
4. **Measured verification.**
   - Implementation runs `src/web/streaming.test.tsx`, `src/web/components/Composer.test.tsx`, and `src/web/selectors-cache.test.ts` verifying zero extra streaming re-renders and exact `WeakMap` reference identity, verifies exact `createObjectURL` / `revokeObjectURL` counts across 80+ slots, and runs headless Chromium `measureInPage` and `collectStructureInPage` machine checks with zero warnings.

| Constant | File | Value | One-month sizing rationale |
| --- | --- | --- | --- |
| `PROJECT_FILES_LIST_PAGE_SIZE` | `src/shared/limits.ts` | `200` | Keeps each compressed JSON page under ~25 KB with instant rendering |
| `PROJECT_FILES_MAX_DIR_ENTRIES` | `src/shared/limits.ts` | `500` | Caps one directory response even in huge generated folders while guiding users to filter |
| `PROJECT_FILES_SEARCH_MAX_SCAN` | `src/shared/limits.ts` | `20_000` | Bounds CPU and I/O on monorepos; aligns with `MAX_WORKSPACE_FILES = 25_000` |
| `PROJECT_FILES_SEARCH_MAX_RESULTS` | `src/shared/limits.ts` | `50` | Matches `MAX_FILE_RESULTS = 50` for snappy list rendering |
| `PROJECT_FILES_SEARCH_TIMEOUT_MS` | `src/shared/limits.ts` | `5_000` | Prevents slow network drives from stalling daemon requests |
| `PROJECT_FILES_MAX_STREAM_BYTES` | `src/shared/limits.ts` | `100 * 1024 * 1024` | Matches `MAX_UPLOAD_BYTES` (`100 MB`) for full downloads while ranged text previews stay at `1 MB` |
| `PROJECT_FILES_BINARY_SNIFF_BYTES` | `src/shared/limits.ts` | `8_192` | Standard 8 KB prefix check for NUL-byte binary detection with negligible read cost |
| `PROJECT_FILES_MAX_INFLIGHT` | `src/shared/limits.ts` | `16` | Bounds concurrent open file descriptors across local and Mesh browsers |
| `PROJECT_FILES_CACHE_MAX_DIRS` | `src/shared/limits.ts` | `64` | Bounds in-memory stat-validated directory listings across active projects |
| `STAGED_IMAGE_PREVIEW_CACHE_MAX` | `src/web/limits.ts` | `64` | Holds 6+ full 10-image drafts without flicker while bounding native browser Blob URLs |
| `STAGED_SLOTS_MAX` | `src/web/limits.ts` | `64` | Bounds inactive conversation staging slots across 300+ Workers over a month; never evicts a `busy` slot |
| `PROJECT_FILES_SEARCH_DEBOUNCE_MS` | `src/web/limits.ts` | `180` | Debounces search typing while keeping local directory filtering immediate |
| `PROJECT_FILES_STALE_MS` | `src/web/limits.ts` | `10_000` | Balances fast back-and-forth folder navigation with fresh disk visibility |

### 5. Cross-vendor and cross-platform unification

- **Vendors (`src/shared/vendors.ts`).** Staged image thumbnails, unified right-hand file previews, and read-only project file browsing run entirely in the vendor-neutral web client and daemon file routes. Zero vendor drivers, protocol adapters, system prompts, tool lists, MCP configs, or message wire formats change. Every vendor in `VENDOR_LIST` works identically, and a future vendor implements nothing here (it registers only in `src/vendors/<vendor>/spec.ts`).
- **Platforms (`macOS`, `Windows`, `Linux`).**
  - Daemon symlink-safe file opening (`openRegularFileNoFollow`), case-insensitive path containment (`normalizePathForComparison`, `isPathInsideOrEqual`), and Windows device-path / ADS colon rejection (`hasUnsafeWindowsColonSyntax`) route through `src/daemon/platform/index.ts` and `src/shared/write-scope.ts`.
  - Wire `relPath` values normalize strictly to POSIX `/` separators and convert safely through `node:path` on the daemon.
  - Desktop actions (`Show in Finder` / `Open`) delegate to `src/daemon/open-file.ts` (`runOpenCommand`) and are gated by `serverInfo.fileActions` (hidden on headless Linux and remote Mesh browsers).
  - Browser previews use standard Web Platform APIs (`URL.createObjectURL`, `URL.revokeObjectURL`, `<img>`, Radix `Dialog`/`Popover`) across macOS `WKWebView`, Windows WebView2 (Tauri), and Linux/mobile browsers, degrading unsupported codecs (such as `.heic` on Linux Chromium) cleanly via `<img onError>`.

### 6. Deletions

Deleted or replaced in the implementation PR so old and new paths never coexist:

- `NoticeBar` component and its render slot above `.composer-frame` in `src/web/components/Composer.tsx:140-156,356` (along with the `notice === null ? suggest.menu : null` menu suppression at `Composer.tsx:351`), replaced by the single-line inline bottom-row status slot inside `ROW_CLASS` (`col-start-2 row-start-2`). Existing `Composer.test.tsx` assertion checking `alert.closest(".composer-frame") === null` updates to assert the alert renders inside `.composer-frame` with zero floating banner above it.
- Inline `Video`/`FileText` image-chip branch in `ComposerChips` (`src/web/components/Composer.tsx:97`), replaced by `isStagedImageFile(file)` rendering the `bg-bubble-me` thumbnail tile for images and keeping `Video`/`FileText` for non-image files.
- Unconditional `?inline=1` concatenation (`FilePreview.tsx:35`), `bg-muted` image stage (`FilePreview.tsx:273`), and private preview body (`useFileText`, `CodeView`, `CsvView`, `usePreviewBody`, `OtherInfo`, media switch) inside `src/web/components/FilePreview.tsx`, replaced by the shared pure-white `FileViewerBody.tsx` and `resolveInlinePreviewUrl`.
- Local modal-only `<FilePreview>` state wiring inside `Attachments.tsx`, `Deliverables.tsx`, `Markdown.tsx`, and `WorkerReportText.tsx`, replaced by `useFilePreviewHost()` opening the right-hand pure-white `WorkPanel` when mounted inside the workbench (retaining standalone `<FilePreview>` fallback only when no workbench host context is mounted). Corresponding `uploads.test.tsx:240-245` assertion updates from `dialog` to the right-hand `WorkPanel` preview plus `Expand` dialog.
- Private `parseRange`, `STORED_FILE_CSP`, `SVG_CSP`, `HTML_PREVIEW_CSP`, and stream response assembly inside `src/daemon/ui-server/stored-files.ts`, replaced by shared `src/daemon/ui-server/file-stream.ts` consumed by both `stored-files.ts` and `routes-project-files.ts`.
- Dead-end static `<li>` rows in `FoldersPage` (`src/web/components/InfoTab.tsx:429-453`), replaced by interactive Info rows that open each folder directly in `#/pm/<id>/files`.

### 7. Skeleton files

- `docs/unified-files-and-preview-design.md`: This unified design document.
- `docs/ui-standard.md`: Updated sections 5, 7, 8, 10, 12.2, and 16 specifying composer-only `bg-bubble-me` image tiles, removal of the top error banner, quiet header `Folder` entry, and unified pure-white right-hand `WorkPanel` preview and file browser rules.
- `docs/README.md`: Indexes `docs/unified-files-and-preview-design.md`.
- `src/shared/limits.ts`: Declares the nine `PROJECT_FILES_*` backend and cross-layer caps.
- `src/shared/project-files.ts`: Shared wire types (`ProjectFileKind`, `ProjectFileEntry`, `ProjectDirPage`, `ProjectFileSearchHit`, `ProjectFileSearchResponse`, `ProjectFileActionRequest`, `ProjectFileErrorCode`) and path validator skeletons (`normalizeProjectRelPath`, `isDisallowedProjectSegment`).
- `src/shared/api.ts` and `src/shared/index.ts`: Adds `API_PATHS.pmFilesList`, `pmFilesSearch`, `pmFilesContent`, and `pmFilesAction`, and re-exports `project-files.ts`.
- `src/shared/ledger.ts`: Adds optional `pmProjectFolders?(pmId: PmId): ProjectFolder[] | null` to `Ledger`.
- `src/daemon/ui-server/file-stream.ts`: Shared RFC 9110 byte-range parser, sandbox CSP selector, and safe file-handle streaming skeleton (`parseByteRange`, `contentSecurityPolicyFor`, `sendSafeFileStream`).
- `src/daemon/project-files.ts`: Deep daemon service skeleton (`ProjectFilesError`, `ProjectFilesService`, `createProjectFilesService`) enforcing bound-folder access, `dataHome` and `.git` isolation, symlink and TOCTOU safety, stat-keyed caching, binary sniffing, and I/O slot accounting.
- `src/daemon/ui-server/routes-project-files.ts`: Fastify route registration skeleton (`registerProjectFileRoutes`) for list, search, content, and local-only desktop actions.
- `src/web/limits.ts`: Declares `STAGED_IMAGE_PREVIEW_CACHE_MAX`, `STAGED_SLOTS_MAX`, `PROJECT_FILES_SEARCH_DEBOUNCE_MS`, and `PROJECT_FILES_STALE_MS`.
- `src/web/ui/icons.ts`: Exports smooth-line `Folder` and `ImageOff`.
- `src/web/route.ts`: Adds `{ view: "files"; pmId: PmId }` to `ScopedRoute`.
- `src/web/side-panel.ts`: Extends `WorkPanelContent` with `{ kind: "files"; pmId: PmId }` and `{ kind: "preview"; preview: WorkPanelPreview }` and extends `WorkPanelInput` with optional `preview`.
- `src/web/client.ts`: Extends `FileActionTarget` with `{ kind: "project"; pmId: PmId; folderId: ProjectFolderId; relPath: string }`.
- `src/web/upload.ts`: Extends `StagedFile` with optional `previewUrl?: string | null` and `StagedFiles` with optional `ensurePreviews?: () => void`.
- `src/web/staged-preview.ts`: Skeleton for `stagedFileMime`, `isStagedImageFile`, `createStagedPreviewPool`, and `stagedPreviewFileOf`.
- `src/web/file-preview-host.tsx`: Skeleton for `WorkPanelPreview`, `FilePreviewHostProvider`, and `useFilePreviewHost`.
- `src/web/project-files-model.ts`: Skeleton for `WeakMap`-cached `breadcrumbSegmentsOf`, `projectFileRowsOf`, `projectFilePreviewOf`, and `projectFilesGenId`.
- `src/web/useProjectFiles.ts`: Generation-guarded React Query hook skeleton (`useProjectDir`, `useProjectFileSearch`, `invalidateProjectFiles`).
- `src/web/components/FileViewerBody.tsx`: Shared pure-white multi-format viewer skeleton (`FileViewerBody`, `resolveInlinePreviewUrl`).
- `src/web/components/WorkPanelFilePreview.tsx`: Unified right-hand pure-white preview sheet skeleton (`WorkPanelFilePreview`).
- `src/web/components/ProjectFilesPanel.tsx`: On-demand right-hand `WorkPanel` `Files` browser and side-by-side reader skeleton (`ProjectFilesPanel`).
- `src/daemon/project-files.acceptance.test.ts`: Real SQLite + real filesystem acceptance tests covering `S4`, `S5`, `S6`, `S7`, `S8`, `S11`, and unchanged-rule regressions.
- `src/daemon/ui-server/project-files-routes.acceptance.test.ts`: Real SQLite + real Fastify + Mesh proxy acceptance tests covering `S4`, `S5`, `S7`, `S8`, `S11`, `S12`, and unchanged-rule regressions.
- `src/web/unified-files-and-preview.acceptance.test.tsx`: Real React + real `QueryClient` + real `useStagingStore` acceptance tests covering `S1` through `S12` and unchanged-rule regressions.

### 8. Verification plan

#### Acceptance scenarios

Every quoted user sentence, settled rule, and applicable category from `docs/plan-standard.md` maps to a numbered scenario below:

- **S1. Composer staged image thumbnails, pure-white right-hand preview, and zero floating top error banner** (maps to "图片预览啊什么的也放到那个地方，只有在输入框里面才是项目经理背景色其他时候就白色", "这个的上面的错误提示不要了", and "极为克制... 绝对符合现在风格").
  - First: Open a PM conversation and attach or paste two PNG screenshots, one non-image file (`notes.md`), and one oversized file (`> 100 MB`) into the composer.
  - Next: Inspect the composer tray, confirm there is no floating error banner above `.composer-frame`, then click one staged image thumbnail tile and click `Expand` in the right-hand preview header.
  - User sees: Staged image tiles render inside the composer tray with the active PM's soft background (`bg-bubble-me`, warm sand on `#/router`), pairing a `56x56px` (`size-14`) clickable thumbnail with an adjacent non-overlapping `24x24px` `X` button. No floating `NoticeBar` renders above `.composer-frame`; the oversized-file skipped notice appears quietly inline inside the composer's bottom row (`col-start-2 row-start-2`) with full text in `title`. Clicking the thumbnail opens the right-hand `WorkPanel` on pure white (`bg-background`, never `bg-bubble-me` or `bg-muted`) displaying the full `blob:` image with no `?inline=1` query string, file size in the status slot, `Download`, `Expand`, `Close`, and no `Show in Finder` or `Open`. Clicking `Expand` opens the pure-white full-size `FilePreview` dialog.

- **S2. Unified right-hand pure-white preview for conversation attachments, deliverables, Markdown links, Worker report chips, and Router** (maps to "图片预览啊什么的也放到那个地方... 预览放在右边的，这两个最好一起做").
  - First: Open a PM conversation containing a sent image/PDF `FileCard`, a decision card with media and document deliverables, an inline Markdown `[report.md](...)` link, and a Worker report file chip; also open `#/router` with a staged image and a Router deliverable.
  - Next: Click each attachment, deliverable, inline link, and report chip, then click `Expand` and `Close`.
  - User sees: Every click opens the file side by side in the right-hand pure-white `WorkPanel` (`bg-background`) through the shared `FileViewerBody` without covering the conversation in a dark scrim (including splitting `#/router` cleanly across the `4px` wood gap while open and returning `#/router` to a single sheet on `Close`). Clicking `Expand` opens the full-size pure-white `FilePreview` dialog, and clicking `Back` from a Worker report preview returns to the Worker detail thread.

- **S3. Resting zero-noise header and on-demand read-only project file browsing and reading** (maps to "总体要极为克制，绝对不能做成ide，只在有必要的时候出现作为备选项，绝对不影响主线，绝对符合现在风格并且极为美观大方好用").
  - First: Open a PM conversation with bound project folders while `WorkPanel` is closed; also inspect a PM without folders and `#/router`.
  - Next: Click the quiet `32px` ghost `Folder` button beside `WorkPanelToggle` (or click a folder row in `Info -> Folders`), navigate into a subdirectory via click and back via breadcrumb, switch folders on a multi-folder project, filter by filename, and read a Markdown file (`Preview`/`Source`), a TypeScript file (Shiki + `Copy`), a CSV file (sticky table), an image, and a PDF.
  - User sees: At rest, the four-column shell, rail, PM list, chat stream, and composer stay unchanged apart from one muted `Folder` icon button (hidden when no folder is bound and on `#/router`). Opening `#/pm/<id>/files` shows the calm pure-white single-column directory list (folders above files, zero IDE tabs or edit/create/delete/git controls) and side-by-side reader without adding a 4th tab to `Active`, `Completed`, `Info`. Closing returns cleanly to `#/c/<id>`.

- **S4. Two consecutive turns in the same conversation** (category 1: two consecutive turns).
  - First: Open a project file (`README.md`) in the right-hand pure-white `WorkPanel`, stage image A in the composer, preview it, close the staged preview back to `README.md`, and send Turn 1.
  - Next: Stage image B in the same conversation, preview it in the right-hand `WorkPanel`, and send Turn 2.
  - User sees: Turn 1 revokes image A's `blob:` URL immediately on send and renders the uploaded thumbnail in chat; Turn 2 mints a fresh `blob:` URL for image B and revokes it on send with zero leaked URLs; sending two consecutive turns while reading a project file keeps the right-hand file reader intact without resetting state or causing `DraftComposer` re-render storms.

- **S5. Daemon restart and page reload mid-operation** (category 2: restart mid-operation).
  - First: Open `#/pm/<id>/files` inside a subdirectory with an active file read in flight, and stage an image with the right-hand preview or expanded `FilePreview` dialog open when a boot change triggers auto-reload.
  - Next: Restart the daemon mid-request (closing SQLite and aborting in-flight file reads) and reload the browser after closing the dialog.
  - User sees: Daemon shutdown aborts in-flight reads cleanly and closes every open `FileHandle` before SQLite closes; the UI shows a retryable error instead of hanging and reloads `#/pm/<id>/files` cleanly after the daemon returns. `auto-reload.ts` defers page reload while expanded `FilePreview` (`[role="dialog"]`) is open; after reload, staged files start empty with zero broken `blob:` URLs.

- **S6. State or configuration change while work or a request is in flight** (category 3: queued state or config change).
  - First: Open `Files` on an attached secondary folder with a directory refresh in flight, and also stage two images with the right-hand staged preview open during an active turn or upload (`busy = true`).
  - Next: Detach the secondary folder (`hub project detach`, emitting `folders.updated`) or archive the PM; press `Escape` while an expanded `FilePreview` dialog is open; start sending (`busy = true`) and complete `removeSent`.
  - User sees: The daemon rejects subsequent reads of the detached folder with `404`/`403`, and `queryGenerationOf` / `guardedQueryFn` prevents the stale in-flight directory listing from overwriting the refreshed folder state. Pressing `Escape` inside an open dialog never triggers Composer stop or rewind; `Remove` buttons lock while `busy`; removing or sending the previewed staged image closes the right-hand preview cleanly so a revoked `blob:` URL is never rendered.

- **S7. Reopening a closed view with stale cached data** (category 5: stale cache on reopen).
  - First: Open `Files` on a project directory, close `WorkPanel`, then create a new file and delete an existing file on disk; separately, stage images in Conversation 1 and stage images across enough other conversations to exceed `STAGED_IMAGE_PREVIEW_CACHE_MAX = 64` so Conversation 1's `blob:` URLs are evicted.
  - Next: Reopen `Files` while holding the refresh HTTP response open to inspect the intermediate state, then release it; also switch back to Conversation 1.
  - User sees: The daemon directory `LRUCache` detects the directory `stat` change and serves fresh entries; the UI shows a refreshing state while the held GET is in flight and renders the added/deleted files once it resolves, while a stale slower response cannot overwrite a newer manual refresh. Returning to Conversation 1 triggers `ensurePreviews` to re-mint fresh `blob:` URLs immediately.

- **S8. One-month scale volume and large files/directories** (category 6: 300 finished Workers, 30,000 messages, 50,000 step logs).
  - First: Seed a one-month workbench dataset (300 finished Workers, 30,000 messages, 50,000 step logs), stage 10 images across 80 conversations and prune deleted slots with `retain`, and create a bound project directory containing 650 entries, a 2 MB log file, a 2,500-row CSV, and a 120 MB binary file.
  - Next: Measure `StagedPreviewPool` size, idle slot count, `WeakMap` selector reference identity, streaming re-render count, directory pagination/cap, ranged text read, CSV row cap, and non-ranged 120 MB download.
  - User sees: Live `blob:` URLs stay `<= 64`, idle staging slots stay `<= 64`, deleted conversations revoke all URLs immediately, `WeakMap` selectors return identical object references on unchanged inputs with zero `DraftComposer` streaming re-renders, the 650-entry directory caps at `500` with `truncated: true`, the 2 MB log sends `Range: bytes=0-1048575` (`206`) and prints `Large file, showing the first 1 MB`, the CSV renders `1,000` rows, and the un-ranged 120 MB request returns `413 too_large`.

- **S9. Malformed, corrupt, and hostile security inputs** (category 7: corrupt formats, half-written records, older-version data, hostile paths).
  - First: Place symlinks to `dataHome/state/hub.sqlite` and `~/.ssh/id_rsa`, a symlink loop, `.git/config`, a broken symlink, an unreadable `0o000` file, an empty 0-byte file, and a NUL-byte binary file named `dump.txt` inside a bound project folder; in the composer, stage a corrupt `.png`, an extensionless paste with `type: "IMAGE/PNG; charset=utf-8"`, uppercase `"PHOTO.JPG"` with empty `type: ""`, duplicate `"image.png"` files, and run with `URL.createObjectURL` missing.
  - Next: Request project listings, searches, and content reads using `../`, `%2e%2e`, NUL bytes, Windows device names (`CON`, `\\.\pipe\x`), ADS colons (`a.txt:stream`), and the symlinks; trigger `<img onError>` on the corrupt staged image and remove one duplicate `"image.png"`.
  - User sees: Directory listings hide `.git`, `dataHome`, and escaping symlinks; direct reads return `403 forbidden` or `400 invalid` with sandbox CSP, `nosniff`, and zero host-path leakage; `dump.txt` degrades to binary info + `Download`; `0o000` shows a clean `text-danger` error with `Back`/`Retry`; 0-byte files render empty cleanly. In the composer, extensionless and uppercase images show thumbnails, duplicate `"image.png"` files revoke independently, missing `createObjectURL` never throws, and the corrupt image degrades to the flat `bg-danger-soft` `Can't preview` chip whose right-hand pure-white preview displays `Can't preview this image`. (Note: half-written SQLite records, older-version ledger rows, and abnormal vendor CLI events do not apply because this feature adds no SQLite tables or migrations and never touches vendor CLI protocols.)

- **S10. Cross-vendor coverage and prompt-cache preservation** (category 8: all registered vendors).
  - First: Inspect all registered vendors in `src/shared/vendors.ts`.
  - Next: Verify no system prompt, tool list, MCP definition, or session message format changes.
  - User sees: Every vendor in `VENDOR_LIST` shares the identical web composer, unified right-hand preview, and project file routes. Because zero prompt, tool, MCP, or message wire code changes, `TokenUsage.cacheRead` across all vendors is structurally unaffected and no live per-vendor prompt-cache A/B comparison applies.

- **S11. Cross-platform coverage across macOS, Windows, and Linux** (category 9: macOS, Windows, Linux).
  - First: Exercise `normalizeProjectRelPath`, `isDisallowedProjectSegment`, `openRegularFileNoFollow`, `isPathInsideOrEqual`, `normalizePathForComparison`, and `hasUnsafeWindowsColonSyntax` across POSIX and Windows path inputs, and check `serverInfo.fileActions` gating for macOS, Windows, and headless Linux.
  - Next: Verify desktop action buttons and unsupported codec (`<img onError>`) fallback.
  - User sees: Path security holds uniformly across macOS, Windows, and Linux; `Show in Finder` and `Open` appear only when `serverInfo.fileActions` is true and `file.target !== null`; unsupported codecs degrade cleanly on every platform.

- **S12. Cross-entry-point, responsive layout, and multi-computer Mesh coverage** (category 10: wide/narrow desktop, touch mobile, Feishu, `hub` CLI, Mesh).
  - First: Test PM conversation, Worker detail composer/report chips, and `#/router` across wide desktop (`1440x900`), narrow desktop (`960x560` and `18rem` panel), all four interface scales (`Compact`, `Default`, `Large`, `XL`), open `QuotaPopover`, touch mobile (`390x844`, `pointer: coarse`), and Mesh proxy routes (`/d/<deviceId>/api/pms/:pmId/files/*`).
  - Next: Run `measureInPage` and `collectStructureInPage` in headless Chromium and run `proxyHttp` integration checks over `/d/<deviceId>/api/pms/:pmId/files/*`.
  - User sees: Zero `clipped`, `page-overflow`, `overlap`, `touch-target`, `off-scale-font`, `truncated-no-title`, `thick-line`, `box-in-box`, `dot-joined`, or `composer-row` findings; Mesh proxies `Range`, `Content-Range`, `Accept-Ranges`, `ETag`, and sandbox CSP while hiding local `Show in Finder`/`Open`. (Note: Feishu and `hub` CLI do not apply because this task changes only the interactive Web Workbench preview and read-only project file browsing surfaces while preserving existing Feishu and `hub` file-delivery contracts unchanged.)

#### Matching `REVIEW.md` rules from `origin/main` (category 4)

Every rule in `git show origin/main:REVIEW.md` whose `Trigger:` matches a changed path in this plan is addressed as follows:

- **Async work stops touching the ledger after shutdown starts** (`src/daemon/**`): `ProjectFilesService` checks `AbortSignal` around every `await`, tracks active handles in its bounded I/O slot set, and closes all open handles in `close()` before daemon shutdown closes SQLite.
- **Caches key on identity, have a limit, and retry failures soon** (`src/shared/limits.ts`, `src/web/*-model.ts`, `src/daemon/project-files.ts`): Daemon directory `LRUCache` (`max: PROJECT_FILES_CACHE_MAX_DIRS`) validates `(dev, ino, mtimeNs, ctimeNs)` via `stat` and never caches failures; `StagedPreviewPool` caps at `STAGED_IMAGE_PREVIEW_CACHE_MAX` (`64`); React Query uses `retry: false` and `refetchOnMount: "always"` so failures recover immediately on reopen or `Retry`.
- **Growing data has a cap in `limits.ts`** (`src/shared/limits.ts`, `src/web/limits.ts`, `src/daemon/ui-server/**`): All 9 backend caps live in `src/shared/limits.ts`, all 4 web UI constants live in `src/web/limits.ts`, and JSON responses compress through `@fastify/compress`.
- **Front-end selectors return stable references** (`src/web/App.tsx`, `src/web/shell-model.ts`, `src/web/**/use*.ts`): `projectFileRowsOf`, `breadcrumbSegmentsOf`, and `projectFilePreviewOf` use `WeakMap` caches tested in `src/web/selectors-cache.test.ts`; `useStagingStore.of(key)` keeps its slot reference cache; `App.tsx` memoizes the header `toolbar` and `FilePreviewHostProvider` value.
- **Stale in-flight queries never overwrite fresh mutations** (`src/web/**`): `useProjectFiles.ts` uses `queryGenerationOf` and `guardedQueryFn` from `src/web/query-client.ts` on manual `Refresh` and `folders.updated` events, keeping `gen` and `latest` strictly monotonic.
- **Interface changes come with a real-browser render** (`src/web/components/**`, `src/web/ui/**`, `src/web/styles.css`, `src/web/mobile/**`): Step 1 attaches ten 2x headless Chromium prototype screenshots verified visually and via `measureInPage` / `collectStructureInPage`; implementation runs `pnpm verify` and `pnpm ui:polish` across desktop and `390x844` touch viewports.
- **A rewrite keeps what the old code guaranteed** (`src/web/**`): Preserves `CHIP_CLOSE_CLASS`, `.touch-target`, `uploads.test.tsx` filename and upload-failure guarantees, zero `opacity-0` hover-only actions, `data-multiline`, two-step `Escape` isolation, IME safety, and standalone `FilePreview` dialog tests (`file-preview.test.tsx`). Explicitly documents the two user-directed changes: moving `NoticeBar` errors into the inline composer footer row, and opening workbench chat file clicks in the right-hand pure-white `WorkPanel` with `Expand` to modal `FilePreview`.
- **Tests wait for events, not for time** (`**/*.test.ts`, `**/*.test.tsx`): Every acceptance test uses deterministic event/DOM `waitFor`, deferred promises, or fake timers with zero fixed sleeps.
- **A result is matched to its request by an id both carry** (`src/web/**`, `src/daemon/**`): Project file listings and viewers match explicit `(folderId, relPath)` identity; staged previews match explicit `StagedFile.key` so removing or sending closes only that preview.
- **A guard detects changes to the behavior it protects** (`**/*.test.ts`, `**/*.test.tsx`): Every new-behavior acceptance test fails on the Step 1 skeleton and passes only when production code satisfies the contract; security tests verify hostile inputs fail closed.
- **Planned acceptance scenarios cover every requirement and pass real tests** (`**`): All twelve scenarios (`S1` through `S12`) map to executable assertions in the three `*.acceptance.test.*` files using real SQLite, real Fastify, real filesystems, and real React / `QueryClient` trees.

#### Real-environment acceptance plan

- **Web flows (local Playwright against an isolated temporary Bellwood instance):** Run `S1` through `S9`, `S11` (local platform), and `S12` (desktop `1440x900`, narrow `960x560`, and touch `390x844`) in headless Chromium against an isolated temporary `AGENT_HUB_HOME` daemon, capturing a Playwright H.264 MP4 recording or complete start-to-finish screenshot sequence covering: resting zero-noise screen, staging real PNG/JPEG/corrupt/oversized files with zero top error banner, clicking a staged thumbnail to open pure-white `WorkPanel` preview and `Expand` dialog, sending across two consecutive turns, clicking sent attachments/deliverables/inline links/Worker report chips to preview in pure-white `WorkPanel`, opening `#/pm/<id>/files` to browse folders and read Markdown/code/CSV/image/PDF, viewing a >1 MB truncated file and `0o000` access-denied error, opening `QuotaPopover` alongside the preview, reloading after daemon restart, and verifying `390x844` touch layout. Web-only flows cannot claim `not verified`.
- **Multi-computer Mesh proxy flow:** Verified automatically via real `proxyHttp` Fastify integration tests in `src/daemon/ui-server/project-files-routes.acceptance.test.ts` and on the two-computer resident test bench when available; if a second physical machine is unavailable locally during review, record the live two-machine portion with the reason and `not verified`.
- **Real vendor CLI and prompt-cache gate:** Not applicable because zero vendor CLI drivers, system prompts, tool definitions, MCP lists, or session wire formats change (`S10`).
- **Scheduling and review:** Follow [docs/review-and-merge.md](review-and-merge.md) for parallel independent logic and real-environment review.

#### Commands and visual checks

- **Plan step (Step 1):**
  - `pnpm typecheck` (must exit `0`).
  - `node scripts/lint.ts src/shared/project-files.ts src/shared/limits.ts src/shared/api.ts src/shared/ledger.ts src/shared/index.ts src/daemon/project-files.ts src/daemon/ui-server/file-stream.ts src/daemon/ui-server/routes-project-files.ts src/web/limits.ts src/web/ui/icons.ts src/web/route.ts src/web/side-panel.ts src/web/client.ts src/web/upload.ts src/web/staged-preview.ts src/web/file-preview-host.tsx src/web/project-files-model.ts src/web/useProjectFiles.ts src/web/components/FileViewerBody.tsx src/web/components/WorkPanelFilePreview.tsx src/web/components/ProjectFilesPanel.tsx` (oxlint clean on all touched and skeleton files).
  - `pnpm exec vitest run src/daemon/project-files.acceptance.test.ts src/daemon/ui-server/project-files-routes.acceptance.test.ts src/web/unified-files-and-preview.acceptance.test.tsx` (confirm every new-behavior test fails and every unchanged-rule regression test passes).
  - `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts src/web/web-guard.test.ts src/web/query-write-guard.test.ts src/web/ui-scale.test.tsx src/web/ui/ui-standard.test.tsx src/web/work-panel.test.tsx src/web/file-preview.test.tsx src/web/components/Composer.test.tsx src/web/uploads.test.tsx` (confirm zero regressions).
  - Ten 2x headless Chromium prototype screenshots in `/tmp/unified-files-preview/proto/`, visually inspected and checked with `measureInPage` and `collectStructureInPage`.
- **Implementation and review steps (Step 2+):**
  - `pnpm lint`, `pnpm typecheck`, `pnpm test:related`, `pnpm verify`, and `pnpm ui:polish` (`0` machine warnings).
  - Isolated local Bellwood Playwright start-to-finish recording or screenshot sequence covering `S1` through `S12`.
