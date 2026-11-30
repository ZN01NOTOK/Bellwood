# On-demand project file browser and reader

> Snapshot: 2026-11-30 (commit `e923808a`)

Bellwood's workbench lets you chat with a Project Manager while inspecting active Task Graphs, completed work, and PM settings inside one optional right-hand sheet (`WorkPanel`). Today, however, browsing the files inside a project's bound folders requires leaving Bellwood, because `Info -> Folders` is a static path list and `FilePreview` only opens modal snapshots of files already sent in chat. This plan adds a calm, read-only, on-demand `Files` mode to `WorkPanel` backed by a strict project-folder file API so you can browse directories and read Markdown, code, tables, images, PDFs, HTML, audio, and video beside the conversation without turning Bellwood into an IDE.

## Plan review and decisions

### Files to review

- [docs/project-file-browser-design.md](project-file-browser-design.md): Full design plan covering codebase history, reference product analysis, structurally distinct candidates, security and performance bounds, deletions, skeleton inventory, and verification plan.
- [docs/ui-standard.md](ui-standard.md) sections 5, 8, 12.2, and 16: Visual rules for the quiet header entry button, the on-demand `Files` mode of `WorkPanel`, the in-panel file reader, empty and error states, mobile full-page layout, and the `#/pm/<id>/files` route.
- [docs/README.md](README.md): Indexes this design document under Standards.
- [src/shared/project-files.ts](../src/shared/project-files.ts), [src/shared/limits.ts](../src/shared/limits.ts), [src/shared/api.ts](../src/shared/api.ts), and [src/shared/ledger.ts](../src/shared/ledger.ts): Shared types, API path builders, numeric caps, and the `Ledger.pmProjectFolders` contract.
- [src/daemon/project-files.ts](../src/daemon/project-files.ts) and [src/daemon/ui-server/routes-project-files.ts](../src/daemon/ui-server/routes-project-files.ts): Compiling daemon file-boundary service and Fastify route skeleton enforcing bound-folder access, data-directory exclusion, symlink and TOCTOU safety, byte-range streaming, and sandbox CSP headers.
- [src/web/project-files-model.ts](../src/web/project-files-model.ts), [src/web/useProjectFiles.ts](../src/web/useProjectFiles.ts), [src/web/components/FileViewerBody.tsx](../src/web/components/FileViewerBody.tsx), [src/web/components/ProjectFilesPanel.tsx](../src/web/components/ProjectFilesPanel.tsx), [src/web/components/ProjectFileViewer.tsx](../src/web/components/ProjectFileViewer.tsx), and [src/web/limits.ts](../src/web/limits.ts): Compiling frontend state selectors, guarded React Query hooks, shared multi-format viewer skeleton, and on-demand `WorkPanel` files UI skeleton.
- [src/daemon/project-files.acceptance.test.ts](../src/daemon/project-files.acceptance.test.ts), [src/daemon/ui-server/project-files-routes.acceptance.test.ts](../src/daemon/ui-server/project-files-routes.acceptance.test.ts), and [src/web/project-files.acceptance.test.tsx](../src/web/project-files.acceptance.test.tsx): Executable acceptance tests with real filesystem fixtures, HTTP injection, and DOM assertions covering every scenario in Section 8.

### Project Manager plan review

Before implementation starts, verify that:

1. Every quoted user sentence in Section 1 maps to at least one acceptance scenario in Section 8.
2. Section 8 covers every applicable verification category and gives a one-sentence explanation for each non-applicable category.
3. Section 3 compares genuinely different structures, cites exact source lines for rejecting a 4th `WorkPanel` tab and a persistent 5th column, and defines clear discriminated-union type boundaries.
4. The 2x prototype screenshots attached to Step 1's report cover all required visual states (resting desktop, entry hover, active browse, active side-by-side preview, empty state, large-file truncation and access-error states, `QuotaPopover` coexistence, and `390x844` touch layout) and conform to `docs/ui-standard.md`.

### Decisions needed

User approval is required before implementation starts because this plan adds a user-visible optional entry point and a new side-by-side browsing mode:

1. **Entry point and zero-noise resting chrome (Recommended: Option A).** Place one quiet `32px` ghost `Folder` icon button (`Browse project files`, muted ink `#6f6862` at rest, `#f6f2e9` hover fill) in the conversation header directly beside the existing work-panel note sprite, hidden whenever the PM has no attached project folder and hidden on `#/router`. See the attached 2x resting and hover prototype screenshots.
2. **Container placement and strict read-only scope (Recommended: Option A).** Open project files on demand inside the existing right-hand `WorkPanel` sheet (`#/pm/<id>/files`, `18rem` to `50rem` on desktop and full-page on `390x844` touch screens) as a dedicated mode instead of adding a 4th tab to `Active`, `Completed`, `Info` or adding a 5th column. Keep browsing strictly read-only with no inline editor, file creation, rename, delete, or git staging controls, and provide one-click `Expand` to open the full `FilePreview` dialog when wide canvas space is needed. See the attached 2x browse, preview, empty, error, and mobile prototype screenshots.

## For Workers and reviewers

### 1. User goal

> 「我觉得有几个问题可以优化的，各种文件的浏览不方便，终端命令还要切出去运行，放到聊天框里面的图无法预览」
> 「总体要极为克制，绝对不能做成ide，只在有必要的时候出现作为备选项，绝对不影响主线，绝对符合现在风格并且极为美观大方好用，按照流程出图」

This plan addresses the first pain point: making it convenient to browse project folders and read different file types side by side with the conversation. The UI must stay restrained, appear only as an optional on-demand view, never turn into an IDE, never disturb the main four-column workbench order, and match the warm visual language in `docs/ui-standard.md`.

### 2. Current state and history

#### Design history

Bellwood's workbench began with a two-column chat plus an optional right rail (`Pieces`) and a separate PM settings drawer. In commit `05492157` (`docs/work-panel-design.md`), Bellwood consolidated the right side into one unified white sheet (`WorkPanel`) holding three tabs (`Active`, `Completed`, `Info`) and Worker detail, separated from the conversation by a `4px` frame-wood gap. Later, `docs/desktop-shell-squeeze-design.md` locked the four-column desktop shell floor (`960x560` minimum native window) and touch-only mobile shell switching.

File handling evolved separately along two narrow paths:

1. **Chat file delivery (`src/daemon/sent-files.ts`, `src/daemon/ui-server/stored-files.ts`, `src/web/components/FilePreview.tsx`)**: When an agent links a local file or attaches a deliverable, the daemon copies it into `sent-files/` after checking `isShareable`, and the web UI opens it inside a modal `FilePreview` dialog.
2. **Composer `@` autocomplete (`src/daemon/workspace-files.ts`, `src/daemon/composer.ts`)**: `GET /api/conversations/:id/files?q=` returns up to 50 flat relative paths using `git ls-files` (or `walkFiles`) for inserting mentions into the draft box.

Neither path lets a user browse a project directory or read live files in the project's bound folders. The `Info -> Folders` page (`src/web/components/InfoTab.tsx:429-453`) displays static folder names and truncated paths with no click action. The codebase is not a broken stack of patches here; rather, a clean read-only project file browsing capability was never built.

#### Core concepts

- **Bound project folders (write authority: SQLite `project_folders` via `src/daemon/ledger/projects.ts:77-80`, `139-226`)**: Each PM owns at most one active project, which has one main folder (`is_main = 1`) and zero or more attached folders (`removed_at IS NULL`). Changes emit `folders.updated` WebSocket events. No other store has write authority over folder membership.
- **Data-directory and sensitive-path protection (authority: `src/daemon/sent-files.ts:37-39`, `104-127`, `src/shared/write-scope.ts:12-35`, `src/daemon/platform/win32/fs-safe.ts:48-179`)**: `SENSITIVE_HOME_PATHS`, `SENSITIVE_SYSTEM_PATHS`, `.git` blocking, `dataHome` exclusion, Windows device and ADS colon rejection, and `openRegularFileNoFollow` already protect file sharing. What is missing is a strict bound-folder-only reader that never grants `dataExceptions` (such as `uploadsDir` or `worktrees`) or `privateDataExceptions` when browsing project folders.
- **Optional right-hand workbench sheet (authority: `src/web/side-panel.ts:8-46`, `src/web/components/WorkPanel.tsx:123-295`, `src/web/App.tsx:224-260`)**: `WorkPanel` already owns the exact lifecycle needed for on-demand side-by-side inspection: optional desktop `Pane` (`18rem` to `50rem`) with persisted width in `agent-hub.paneWidths`, `AccentScope` inheritance, `PaneHandle seam="gap"`, full-page mobile `layout="page"`, and clean dismissal back to `#/c/<id>`. Its discriminated union `WorkPanelContent` currently holds `tab` (`active` or `completed`), `info` (`pmId`, `page`), and `worker` (`workerId`).
- **Multi-format file viewer (authority: `src/shared/preview.ts:3-119`, `src/web/components/FilePreview.tsx:43-316`)**: `previewKindOf`, `codeLanguageOf`, `canOpenWithDefault`, and `FilePreview`'s body already handle Markdown (with Preview and Source toggle), 40+ code languages with lazy Shiki highlighting, CSV and TSV sticky-header tables, PDF, sandboxed HTML, video, audio, images, and binary fallback. Currently, that rendering body is coupled directly to a modal `Dialog` wrapper inside `FilePreview.tsx:210-219`.
- **HTTP byte-range streaming and Mesh proxying (authority: `src/daemon/ui-server/stored-files.ts:18-65`, `src/daemon/ui-server/entry.ts:52`, `src/daemon/peers/proxy.ts:19-24`, `103-180`)**: `sendStoredFile` already implements RFC 9110 `Range` (`206` and `416`), `X-Content-Type-Options: nosniff`, and format-specific sandbox CSP headers (`STORED_FILE_CSP`, `SVG_CSP`, `HTML_PREVIEW_CSP`). `entry.ts` and `proxy.ts` automatically proxy any `/api/*` route outside `ENTRY_ONLY_API_PREFIXES` over Mesh mTLS while forwarding `Range`, `Content-Range`, `Accept-Ranges`, `ETag`, and enforcing sandbox CSP.

#### Verified evidence

- `[Measured]` `DesktopWorkbench` enforces a four-column floor (`AppRail` `4.5rem`, `ProjectList` `11.5rem`, `Conversation` `20rem`, optional `WorkPanel` `18rem`) in `src/web/App.tsx:83-143` and `src/web/limits.ts:12-21`. Read from source.
- `[Measured]` `Conversation` header (`h-11`, `border-b border-border`) renders the PM title button on the left and a single `toolbar` slot (`WorkPanelToggle`, `size-8` ghost button) on the right in `src/web/components/Conversation.tsx:140-176` and `src/web/App.tsx:258-260`. Read from source.
- `[Measured]` `WorkPanelHeader` fits three tabs (`Active N`, `Completed N`, `Info`) with `gap-5` and `pl-5 pr-3` plus a `28px` close button (`src/web/components/WorkPanel.tsx:27-73`). Below `22rem` (`352px` at Compact), it already tightens padding and gaps (`docs/ui-standard.md:244`). Read from source.
- `[Measured]` `FoldersPage` (`src/web/components/InfoTab.tsx:429-453`) renders static `<li>` items with `folderBaseName(f.path)` and `shortPath(f.path)` and has no click handler. Read from source.
- `[Measured]` `createWorkspaceFiles` (`src/daemon/workspace-files.ts:17-219`) runs `git ls-files` (or `walkFiles`), skips `node_modules` and `.git`, caps at `MAX_WORKSPACE_FILES = 25_000`, and returns only flat path strings with no directory entries, sizes, mtimes, or content streaming. Read from source.
- `[Measured]` `sent-files.ts:109-127` (`isShareable`) blocks `.git`, `SENSITIVE_HOME_PATHS`, and `SENSITIVE_SYSTEM_PATHS`, and checks `dataHome` against `DATA_DIR_READABLE_ENTRIES` plus `dataExceptions`. `openRegularFileNoFollow` (`src/daemon/platform/win32/fs-safe.ts:123-179`) uses `O_NOFOLLOW | O_NONBLOCK` on POSIX and `lstat` plus `fstat` plus `realpath` verification on Windows, rejecting Windows device paths (`CON`, `NUL`, `\\.\pipe`). Read from source.
- `[Measured]` `stored-files.ts:18-65` parses RFC 9110 byte ranges and applies `STORED_FILE_CSP`, `SVG_CSP`, and `HTML_PREVIEW_CSP`. `proxy.ts:19-20` and `:150-154` forward range and cache headers across Mesh peers and re-apply sandbox CSP on every proxied response. Read from source.
- `[Measured]` `FilePreview.tsx:132-316` already enforces `MAX_PREVIEW_TEXT_BYTES` (`1 MB`), `MAX_PREVIEW_CSV_ROWS` (`1000`), `canOpenWithDefault`, and `serverInfo.fileActions` gating, verified by `src/web/file-preview.test.tsx:1-293`. Read from source.
- `[Measured]` `src/web/query-write-guard.test.ts:184-204` fails any new web module that calls `setQueryData` without `queryGenerationOf` or `guardedQueryFn`, and `src/web/ui/ui-standard.test.tsx:307-362` enforces `pointer-coarse:min-h-11`, `right-rail-scroll`, `[contain:layout_style]`, no `opacity-0` hover-gated actions, and no hardcoded `px` widths or font sizes. Read from source.

### 3. Reference designs and approach comparison

#### Mature product references

1. **Claude Artifacts side sheet** ([Anthropic Artifacts overview](https://support.anthropic.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)): Keeps the chat stream central and opens one optional right-hand reading pane only when the user wants to inspect a document, code snippet, or visual output alongside the conversation. Dismissing the sheet restores the uncluttered chat.
2. **GitHub repository tree and blob viewer** ([GitHub source view](https://github.com/facebook/react)): Uses a single-column directory listing (directories first, then files, with smooth type icons and compact metadata), clickable path breadcrumbs, instant file filtering, and a read-only blob viewer with Markdown preview/source toggle, syntax-highlighted code, CSV tables, images, and PDFs.
3. **macOS Quick Look** ([Apple Quick Look guide](https://support.apple.com/guide/mac-help/view-and-edit-files-with-quick-look-mh14119/mac)): Separates lightweight read-only inspection from editing tools. Files open quickly for reading and verification, offer an explicit handoff to full-screen zoom or the system app, and never pull editor toolbars or file mutation menus into the host workspace.

#### Candidate comparison

| Dimension | Candidate A: Persistent IDE file-tree sidebar + multi-tab drawer | Candidate B: Centered modal quick-open dialog | Candidate C: On-demand `files` mode in `WorkPanel` + shared `FileViewerBody` (Recommended) |
| --- | --- | --- | --- |
| Resting visual impact | Permanent 5th column or rail icon; breaks four-column shell floor (`960x560`) | Quiet header button, zero layout change | One quiet `32px` ghost `Folder` button beside `WorkPanelToggle` (hidden without folders); zero change to chat or rail |
| Side-by-side reading with chat | Yes, but squeezes chat below `20rem` on normal laptops | No; modal `30%` scrim covers and blocks the conversation | Yes; reuses `WorkPanel`'s `18rem` to `50rem` resizable sheet and `4px` wood gap, plus one-click `Expand` to full `FilePreview` dialog |
| Restraint (non-IDE rule) | Fails; invites editor tabs, file mutations, and permanent tree chrome | Moderate, but heavy modal overlay interrupts flow | High; strictly read-only, single-column list into single-file reader, zero tabs, zero editor controls |
| Reuse of existing containers | Adds a parallel column and resize logic | Adds a parallel preview dialog container | Extends `WorkPanelContent` (`side-panel.ts`), reuses `WorkPanel`, `FileViewerBody`, `SearchField`, `Select`, `Popover`, and `sendFileStream` |
| Mobile (`390x844`) ergonomics | Poor; extra drawer or cramped split | Awkward nested modal-in-modal | Native fit; `WorkPanel layout="page"` renders full-screen with Back arrow and `44px` touch rows |
| Complexity and risk | High; conflicts with `desktop-shell-squeeze-design.md` | Medium; duplicates preview toolbar | Low; clean typed extension built on day-one Bellwood abstractions |

Candidate C is the design we would build from day one.

#### Evaluating extension vs parallel containers

1. **Extending `WorkPanelContent` instead of adding a 4th tab to `WorkPanelHeader`**:
   - We evaluated adding `"files"` to `WorkPanelTab` (`src/web/work-panel-model.ts:20`).
   - Source evidence rejecting a 4th tab: `WorkPanelHeader` (`src/web/components/WorkPanel.tsx:45-57`) already places `Active N`, `Completed N`, and `Info` with `gap-5` (`20px`) plus a `28px` close button inside a pane whose minimum width is `18rem` (`src/web/limits.ts:14`, `288px` at `Compact`). `docs/ui-standard.md:244` already notes that below `22rem` the header must shrink padding and gaps just to fit three tabs. Adding a 4th tab breaks narrow-panel header fit, violates `machine:clipped` at `18rem`, and adds permanent tab noise to every Worker or Info visit even when files are irrelevant.
   - Instead, we extend `WorkPanelContent` (`src/web/side-panel.ts:8-11`) with a named variant `{ kind: "files"; pmId: PmId }` mapped from a distinct `ScopedRoute` variant `{ view: "files"; pmId: PmId }` (`#/pm/<id>/files`). This shares `WorkPanel`'s exact resizable `Pane`, `AccentScope`, `layout="page"` mobile full-screen transition, and `workPanelExitsOf` close semantics while preserving the three-tab `WorkPanelHeader` untouched.
2. **Extracting shared `FileViewerBody` from `FilePreview.tsx`**:
   - Rather than writing a second Markdown/code/CSV/image/PDF renderer for project files, we extract `FileViewerBody` (and its `useFilePreviewBody` hook) from `src/web/components/FilePreview.tsx:43-280`. Both `FilePreview` (modal dialog) and `ProjectFileViewer` (in-panel side-by-side reader) render through `FileViewerBody`, keeping one preview implementation across the entire app.
3. **Why a dedicated `src/daemon/project-files.ts` alongside `workspace-files.ts`**:
   - `src/daemon/workspace-files.ts:17,41-97` serves `@` mention autocomplete via `git ls-files` and intentionally hides gitignored outputs (build logs, rendered PDFs, screenshots) while omitting directories, byte sizes, mtimes, and strict `dataHome` exclusion. `src/daemon/project-files.ts` owns live directory listing, bounded search, and safe file streaming while reusing `fileScore` from `workspace-files.ts`, `SENSITIVE_HOME_PATHS` and `SENSITIVE_SYSTEM_PATHS` from `sent-files.ts`, `openRegularFileNoFollow` and path helpers from `src/daemon/platform/index.ts`, and `parseRange` plus CSP constants extracted from `src/daemon/ui-server/stored-files.ts`.

#### Model boundaries

- **Route boundary (`src/web/route.ts`)**: `ScopedRoute` adds `{ view: "files"; pmId: PmId }` (`#/pm/<id>/files`, or `#/d/<deviceId>/pm/<id>/files`). `INFO_PAGES` stays strictly for PM settings pages.
- **Panel boundary (`src/web/side-panel.ts`)**: `WorkPanelContent` becomes a four-variant union (`tab`, `info`, `worker`, `files`). `workPanelOf` returns `{ kind: "files", pmId: route.pmId }` for `route.view === "files"`, and `workPanelExitsOf` returns `{ close: conversation, back: null }` at the directory root (with in-panel back navigation handled cleanly inside `ProjectFilesPanel` from file viewer -> directory -> parent directory).
- **File target boundary (`src/shared/project-files.ts`, `src/web/client.ts`)**: `FileActionTarget` extends cleanly with `{ kind: "project"; pmId: PmId; folderId: ProjectFolderId; relPath: string }` so `FilePreview` and `ProjectFileViewer` share one `postFileAction` path and one local-only `Show in Finder` / `Open` policy.
- **Security boundary (`src/daemon/project-files.ts`)**: Every list, search, content read, and desktop action passes through one function (`resolveBoundProjectTarget`) that validates `pmId`, looks up active `project_folders` (`removed_at IS NULL`), rejects invalid relative paths and Windows device/ADS syntax, resolves symlinks via `realpath`, and denies `.git`, `dataHome`, `SENSITIVE_HOME_PATHS`, `SENSITIVE_SYSTEM_PATHS`, and any escape outside the bound folder root.

#### Design red-flag screening

- **Shallow module**: Avoided. `src/daemon/project-files.ts` encapsulates path normalization, symlink/TOCTOU defense, `dataHome` isolation, binary sniffing, bounded pagination, and I/O slot accounting behind four methods (`listDir`, `searchFiles`, `openFile`, `resolveActionTarget`).
- **Information leakage**: Avoided. HTTP endpoints accept and return `folderId` plus normalized POSIX `relPath`; raw host filesystem paths never appear in request parameters, `ETag` values, or error responses.
- **Temporal decomposition**: Avoided. Validation, symlink checking, and `openRegularFileNoFollow` stay inside one boundary module rather than splitting path checking in the route handler from file opening in a utility.
- **Pass-through method**: Avoided. `routes-project-files.ts` only parses HTTP params/headers and delegates directly to `ProjectFilesService` and the shared stream sender.
- **Split ownership**: Avoided. Active folders are read solely from `Ledger.pmProjectFolders(pmId)` on each request; no second copy of folder bindings exists.
- **Two ways to do one task**: Avoided. `FileViewerBody` is the single multi-format file renderer for both modal `FilePreview` and side-by-side `ProjectFileViewer`; `sendSafeFileStream` is the single byte-range + CSP streamer for both stored files and project files.
- **Importable internals**: Avoided. Internal helpers (path canonicalizer, binary sniffer, I/O slot tracker, LRU cache) stay unexported inside `src/daemon/project-files.ts`.
- **Hand-synced list**: Avoided. File preview kinds and MIME types come solely from `src/shared/preview.ts` and `src/shared/sent-files.ts`; sensitive paths import `SENSITIVE_HOME_PATHS` and `sensitivePathsOf` from `src/daemon/sent-files.ts`.

### 4. Performance and bounds

1. **Invalidation.**
   - **Daemon directory cache**: An `LRUCache` capped at `PROJECT_FILES_CACHE_MAX_DIRS = 64` caches sorted directory listings keyed by `folderRealPath + relPath` alongside the directory's `stat` identity (`dev`, `ino`, `mtimeNs`, `ctimeNs`). Before serving a cached listing, the service runs `stat` on the directory; any `mtime`/`ctime`/`ino`/`dev` change or deletion misses immediately. Failed lookups (`ENOENT`, `EACCES`, `ELOOP`) are never cached.
   - **Frontend React Query cache**: Uses keys `["project-files-dir", deviceKey, pmId, folderId, relPath]` and `["project-files-search", deviceKey, pmId, folderId, query]` with `staleTime: PROJECT_FILES_STALE_MS` (`10_000`), `refetchOnMount: "always"`, and `retry: false`. Manual `Refresh` and incoming `folders.updated` WebSocket changes advance the per-`(deviceKey, pmId)` monotonic counter via `queryGenerationOf` (`src/web/query-client.ts`) and read through `guardedQueryFn` so stale in-flight GET responses never overwrite a newer refresh or a detached-folder update. Failed fetches are never kept as normal cached data.
   - **Cleanup on close**: Closing the panel cancels in-flight fetch signals via React Query's `AbortSignal` and releases preview object/text state on unmount. Daemon `close()` aborts in-flight file operations and releases open `FileHandle` slots.
2. **Upper bounds.**
   - Directory listings page at `PROJECT_FILES_LIST_PAGE_SIZE = 200` and cap at `PROJECT_FILES_MAX_DIR_ENTRIES = 500` entries per directory (`truncated: true` with a single-line notice when exceeded). The web list virtualizes rows with `@tanstack/react-virtual`.
   - Recursive filename search scans at most `PROJECT_FILES_SEARCH_MAX_SCAN = 20_000` entries within `PROJECT_FILES_SEARCH_TIMEOUT_MS = 5_000` and returns at most `PROJECT_FILES_SEARCH_MAX_RESULTS = 50` hits.
   - Text preview requests send `Range: bytes=0-1048575` (`MAX_PREVIEW_TEXT_BYTES = 1 MB`), CSV caps at `MAX_PREVIEW_CSV_ROWS = 1_000`, binary sniffing reads at most `PROJECT_FILES_BINARY_SNIFF_BYTES = 8_192`, un-ranged full downloads cap at `PROJECT_FILES_MAX_STREAM_BYTES = 100 MB`, and concurrent open streams cap at `PROJECT_FILES_MAX_INFLIGHT = 16`.
   - JSON directory and search responses flow through `@fastify/compress` (existing `isCompressibleType` covers `application/json`).
   - One-month sizing check: project file browsing adds zero SQLite rows and zero disk persistence (`uploads/` and `sent-files/` are untouched), so 300 finished Workers, 30,000 messages, and 50,000 step logs do not grow any file-browser collection.
3. **Stable front-end references.**
   - `projectFileRowsOf`, `breadcrumbSegmentsOf`, and `projectFilePreviewOf` in `src/web/project-files-model.ts` memoize derived arrays and objects in `WeakMap`s keyed on input objects.
   - The `FilesEntryButton` in `Conversation` header receives a memoized `onToggleFiles` callback from `App.tsx`, keeping `Conversation`, `DraftComposer`, and `ProjectList` immune to background Worker pulses (`src/web/streaming.test.tsx`).
4. **Measured verification.**
   - Implementation records `src/web/selectors-cache.test.ts` benchmarks for `projectFileRowsOf` and `breadcrumbSegmentsOf` alongside the 300-Worker / 30,000-message fixture, measures virtualized 500-row directory scroll in Chromium, and verifies `0` re-renders in `src/web/streaming.test.tsx`.

| Constant | File | Value | One-month sizing rationale |
| --- | --- | --- | --- |
| `PROJECT_FILES_LIST_PAGE_SIZE` | `src/shared/limits.ts` | `200` | Keeps each JSON response under ~25 KB compressed and renders instantaneously |
| `PROJECT_FILES_MAX_DIR_ENTRIES` | `src/shared/limits.ts` | `500` | Caps one directory response even in huge generated folders while encouraging filter search |
| `PROJECT_FILES_SEARCH_MAX_SCAN` | `src/shared/limits.ts` | `20_000` | Bounds CPU and I/O on monorepos; aligns with `MAX_WORKSPACE_FILES = 25_000` |
| `PROJECT_FILES_SEARCH_MAX_RESULTS` | `src/shared/limits.ts` | `50` | Matches `MAX_FILE_RESULTS = 50` for fast rendering |
| `PROJECT_FILES_SEARCH_TIMEOUT_MS` | `src/shared/limits.ts` | `5_000` | Prevents slow network drives from stalling daemon worker threads |
| `PROJECT_FILES_MAX_STREAM_BYTES` | `src/shared/limits.ts` | `100 * 1024 * 1024` | Matches `MAX_UPLOAD_BYTES` (`100 MB`) for full downloads while ranged previews stay at `1 MB` |
| `PROJECT_FILES_BINARY_SNIFF_BYTES` | `src/shared/limits.ts` | `8_192` | Standard 8 KB prefix check for NUL-byte binary detection with negligible read cost |
| `PROJECT_FILES_MAX_INFLIGHT` | `src/shared/limits.ts` | `16` | Bounds concurrent file handles across local and Mesh browsers |
| `PROJECT_FILES_CACHE_MAX_DIRS` | `src/shared/limits.ts` | `64` | Bounds in-memory stat-validated directory listings across active projects |
| `PROJECT_FILES_SEARCH_DEBOUNCE_MS` | `src/web/limits.ts` | `180` | Debounces search typing while keeping local directory filtering snappy |
| `PROJECT_FILES_STALE_MS` | `src/web/limits.ts` | `10_000` | Balances rapid back-and-forth folder navigation with fresh disk visibility |

### 5. Cross-vendor and cross-platform unification

- **Vendors (`src/shared/vendors.ts`)**: Project file browsing reads bound project folders from the vendor-neutral `project_folders` table and streams bytes directly from disk. It makes zero changes to agent system prompts, tool lists, MCP configs, or vendor drivers. Every registered vendor in `VENDOR_LIST` works identically, and a future vendor implements nothing in `src/vendors/<vendor>/`.
- **Platforms (`macOS`, `Windows`, `Linux`)**:
  - Symlink-safe regular file opening, Windows device-path rejection (`CON`, `NUL`, `\\.\pipe`), case-insensitive path comparison (`normalizePathForComparison`, `isPathInsideOrEqual`), and drive-letter safety live behind `src/daemon/platform/index.ts` and `src/shared/write-scope.ts` (`hasUnsafeWindowsColonSyntax`).
  - All API `relPath` values normalize to POSIX `/` separators on the wire and convert back safely with `node:path` on the daemon.
  - Desktop actions (`Show in Finder` / `Reveal in Explorer`, `Open`) delegate to `src/daemon/open-file.ts` (`runOpenCommand` handles macOS `open` and Windows `explorer.exe /select,`), automatically gated by `serverInfo.fileActions` (disabled on headless Linux and remote Mesh browsers).

### 6. Deletions

Deleted or replaced in the same implementation PR so old and new code paths never coexist:

- Private inline preview body (`useFileText`, `CodeView`, `CsvView`, `usePreviewBody`, `OtherInfo`, and media switch) inside `src/web/components/FilePreview.tsx`, replaced by the shared `src/web/components/FileViewerBody.tsx` used by both `FilePreview` and `ProjectFileViewer`.
- Private `parseRange`, `STORED_FILE_CSP`, `SVG_CSP`, `HTML_PREVIEW_CSP`, and `sendStoredFile` duplication inside `src/daemon/ui-server/stored-files.ts`, replaced by a shared `src/daemon/ui-server/file-stream.ts` helper consumed by both `stored-files.ts` and `routes-project-files.ts`.
- Dead-end static `<li>` rows in `FoldersPage` (`src/web/components/InfoTab.tsx:429-453`), replaced by interactive Info rows that open each folder directly in `#/pm/<id>/files`.

### 7. Skeleton files

- `docs/project-file-browser-design.md`: This design document.
- `docs/ui-standard.md`: Updated sections 5, 8, 12.2, and 16 defining the project file browser UI standard.
- `docs/README.md`: Indexes `docs/project-file-browser-design.md`.
- `src/shared/limits.ts`: Adds the 9 backend and cross-layer `PROJECT_FILES_*` limit constants.
- `src/web/limits.ts`: Adds `PROJECT_FILES_SEARCH_DEBOUNCE_MS` and `PROJECT_FILES_STALE_MS`.
- `src/shared/project-files.ts`: Shared domain and wire types (`ProjectFileEntry`, `ProjectDirPage`, `ProjectFileSearchHit`, `ProjectFileSearchResponse`, `ProjectFileActionRequest`, `ProjectFileErrorCode`) plus pure relative-path normalization and validation contracts.
- `src/shared/api.ts` and `src/shared/index.ts`: Adds `API_PATHS.pmFilesList`, `API_PATHS.pmFilesSearch`, `API_PATHS.pmFilesContent`, and `API_PATHS.pmFilesAction`, and re-exports `project-files.ts`.
- `src/shared/ledger.ts`: Adds optional `pmProjectFolders?(pmId: PmId): ProjectFolder[] | null` on `Ledger` (wired in `src/daemon/ledger/ledger.ts` and `src/daemon/ui-server/fake-ledger.ts` during implementation).
- `src/daemon/project-files.ts`: Deep daemon module skeleton for bound-folder path security, stat-keyed directory listing, bounded filename search, binary sniffing, and `openRegularFileNoFollow` file streaming with I/O slot and `AbortSignal` accounting.
- `src/daemon/ui-server/routes-project-files.ts`: Fastify route registration skeleton for `list`, `search`, `content`, and local-only `action` endpoints.
- `src/web/project-files-model.ts`: Pure selector and state helper skeleton (`breadcrumbSegmentsOf`, `projectFileRowsOf`, `projectFilePreviewOf`, `projectFilesGenId`) with `WeakMap` reference-stability contracts.
- `src/web/useProjectFiles.ts`: Guarded React Query hook skeleton (`useProjectDir`, `useProjectFileSearch`) using `queryGenerationOf` and `guardedQueryFn`.
- `src/web/components/FileViewerBody.tsx`: Shared multi-format viewer skeleton consumed by both `FilePreview` and `ProjectFileViewer`.
- `src/web/components/ProjectFilesPanel.tsx`: On-demand `WorkPanel` `Files` directory list, folder switcher, breadcrumbs, filter bar, empty, loading, and error UI skeleton.
- `src/web/components/ProjectFileViewer.tsx`: In-panel side-by-side file reader header (`Back`, filename, `Source`/`Preview`, `Copy`, `Expand`, `⋯`, `Close`) and body wrapper skeleton.
- `src/daemon/project-files.acceptance.test.ts`: Real-filesystem acceptance tests for directory listing, search, symlink escape, `dataHome` and `.git` blocking, Windows path checks, large-file truncation, binary sniffing, and malformed inputs.
- `src/daemon/ui-server/project-files-routes.acceptance.test.ts`: Fastify HTTP acceptance tests for range requests, CSP headers, Mesh proxy compatibility, local-only actions, detached-folder revocation, concurrency caps, and shutdown abort.
- `src/web/project-files.acceptance.test.tsx`: Frontend acceptance tests for resting zero-noise chrome, on-demand `WorkPanel` opening/closing, directory drill-down, multi-format side-by-side preview, `Expand` to `FilePreview`, empty and error states, stale-reopen refresh, `WeakMap` selector stability, and existing `FilePreview`/`WorkPanel` regressions.

### 8. Verification plan

#### Acceptance scenarios

Every quoted user sentence and settled rule maps to concrete scenarios below:

1. **Resting zero-noise main screen ("总体要极为克制，绝对不能做成ide，只在有必要的时候出现作为备选项，绝对不影响主线")**:
   - First: Open a PM conversation that has an attached project folder while `WorkPanel` is closed.
   - Next: Inspect the desktop workbench at rest and hover over the quiet `Folder` icon button in the conversation header; also open a PM with no project folder and open `#/router`.
   - User sees: The four-column shell order, `AppRail`, `ProjectList`, chat stream, and composer stay visually identical to today, with only one muted `32px` ghost `Folder` button beside `WorkPanelToggle` (which highlights smoothly with `bg-hover` on hover, and disappears entirely when no folder is attached or on `#/router`).
2. **On-demand side-by-side directory browse and multi-format reading ("各种文件的浏览不方便", "极为美观大方好用")**:
   - First: Click the quiet `Folder` button in the conversation header (or click a folder row in `Info -> Folders`).
   - Next: Browse directories (folders sorted above files), drill into a nested subfolder via click and return via breadcrumb, switch folders on a multi-folder project, filter by filename, and open a Markdown file (toggle `Source`/`Preview`), a TypeScript file (Shiki highlighted + `Copy`), a CSV file (sticky table), an image, and a PDF; then click `Expand` to pop into the full `FilePreview` modal and click `Close` to return to the clean chat.
   - User sees: `WorkPanel` opens beside the conversation across the `4px` wood gap without touching `Active`, `Completed`, or `Info` tabs; every file format renders cleanly in warm Bellwood styling; closing the panel restores the quiet resting screen.
3. **Two consecutive turns in the same conversation**:
   - First: Open `Files` mode and preview `README.md` beside an active PM conversation.
   - Next: Send two consecutive user messages in the PM conversation while keeping `README.md` open in the right sheet.
   - User sees: Both turns stream and settle normally without closing or resetting the open file preview, and `ProjectFilesPanel` does not break `DraftComposer` or trigger background re-render storms.
4. **Daemon restart mid-operation**:
   - First: Open `#/pm/<id>/files` inside a subfolder and view a file.
   - Next: Restart the daemon mid-browse (closing active HTTP requests and reopening the SQLite ledger).
   - User sees: Any in-flight request fails cleanly with a retryable error instead of hanging, open file handles close before shutdown completes, and once the daemon returns, clicking `Retry` or reconnecting reloads the exact `#/pm/<id>/files` folder cleanly.
5. **State or configuration change while queued or open (folder detach / PM archive)**:
   - First: Open `Files` mode on an attached secondary folder while a directory refresh is in flight.
   - Next: Detach that folder (`hub project detach`, emitting `folders.updated`) or archive the PM.
   - User sees: The daemon rejects subsequent reads of the detached folder with `404`/`403`, the generation guard prevents the stale in-flight listing from overwriting the refreshed state, and the UI falls back cleanly to the remaining main folder (or an empty/error message) without stale data.
6. **Reopening a closed view after cached data becomes stale**:
   - First: Open `Files`, view a directory, close the panel, and add a new file plus delete an old file on disk.
   - Next: Reopen `Files` while holding the refresh HTTP response open long enough to inspect intermediate UI state, then release the response.
   - User sees: While refreshing, the panel does not present stale cached entries as final without an active refresh signal, and as soon as the response lands, the new file appears and the deleted file disappears.
7. **Large data volume (one-month sizing + large directories and files)**:
   - First: Seed a one-month workbench state (300 finished Workers, 30,000 messages, 50,000 step logs) plus a project directory with 650 entries, a 2 MB log file, a 2,500-row CSV, and a 120 MB binary artifact.
   - Next: Browse the 650-entry directory, open the 2 MB log file, open the 2,500-row CSV, and attempt a non-ranged download of the 120 MB file.
   - User sees: The directory caps at `500` entries with a clear truncation notice and smooth virtual scrolling; the 2 MB log fetches only the first `1 MB` via `Range` and displays `Large file, showing the first 1 MB` with a `Download` option; the CSV shows the first `1,000` rows; the 120 MB non-ranged download returns `413 too_large` cleanly without exhausting daemon memory.
8. **Malformed, dirty, and hostile data (security boundary)**:
   - First: Place a symlink pointing to `dataHome/state/hub.sqlite`, a symlink pointing to `~/.ssh/id_rsa`, a symlink loop, a `.git/config` file, a broken symlink, an unreadable `0o000` file, an empty 0-byte file, and a NUL-byte binary file named `dump.txt` inside a bound project folder.
   - Next: Request listings, searches, and direct content reads using `../`, `%2e%2e`, NUL bytes, Windows device names (`CON`, `\\.\pipe\x`), ADS colons (`a.txt:stream`), and the symlink paths.
   - User sees: Listings omit `.git`, `dataHome`, and escaping symlinks; direct reads to any disallowed or escaping path return `403 forbidden` or `400 invalid` with zero host-path leakage; binary `dump.txt` degrades to binary info + `Download`; unreadable `0o000` files show a clean `text-danger` error with `Retry` / `Back`; 0-byte files render cleanly as empty.
9. **Existing rules and `REVIEW.md` boundary audit**:
   Every matching rule from `git show origin/main:REVIEW.md` is satisfied as follows:
   - *Async work stops touching the ledger after shutdown starts*: `ProjectFilesService` checks `AbortSignal` before/after each `await`, tracks active handles in its bounded I/O slot set, and closes all handles before daemon shutdown closes SQLite.
   - *Caches key on identity, have a limit, and retry failures soon*: Daemon directory `LRUCache` (`max: PROJECT_FILES_CACHE_MAX_DIRS`) validates `(dev, ino, mtimeNs, ctimeNs)` via `stat` and never caches failures; React Query uses `retry: false` and `refetchOnMount: "always"` so failures recover on next open or `Retry`.
   - *Growing data has a cap in limits.ts*: All 9 backend caps live in `src/shared/limits.ts` and 2 web UI constants live in `src/web/limits.ts`; JSON responses compress via `@fastify/compress`.
   - *Front-end selectors return stable references*: `projectFileRowsOf`, `breadcrumbSegmentsOf`, and `projectFilePreviewOf` use `WeakMap` caches tested in `src/web/selectors-cache.test.ts`; `App.tsx` memoizes the `FilesEntryButton` toolbar slot.
   - *Stale in-flight queries never overwrite fresh mutations*: `useProjectFiles.ts` uses `queryGenerationOf` and `guardedQueryFn` from `src/web/query-client.ts` on `Refresh` and `folders.updated`.
   - *Interface changes come with a real-browser render*: Step 1 delivers 2x Playwright prototype renders across desktop and `390x844` touch viewports; implementation runs `pnpm verify` and `pnpm ui:polish` with `0` machine warnings.
   - *A rewrite keeps what the old code guaranteed*: Refactoring `FilePreview.tsx` onto `FileViewerBody` preserves every assertion in `src/web/file-preview.test.tsx`.
   - *Tests wait for events, not for time*: All acceptance tests use event/DOM `waitFor`, deferred promises, or `vi.useFakeTimers()` with zero fixed sleeps.
   - *A result is matched to its request by an id both carry*: Directory listings and content responses carry explicit `(folderId, relPath)` identity checked against the active view before rendering, never inferred from arrival order or timestamps.
   - *A guard detects changes to the behavior it protects*: Security and selector acceptance tests include negative controls (removing a path check or mutating a fixture breaks the assertion).
   - *Planned acceptance scenarios cover every requirement and pass real tests*: Every scenario here has executable assertions in the three `*.acceptance.test.*` files with zero `it.todo` placeholders.
10. **Cross-vendor coverage and prompt-cache preservation**:
    - Every vendor in `src/shared/vendors.ts` works identically because project file browsing never touches system prompts, tool definitions, MCP lists, or session messages. Therefore prompt-cache `TokenUsage.cacheRead` is structurally unaffected across all eight registered vendors, and no live per-vendor prompt-cache A/B comparison is triggered by this change.
11. **Cross-platform coverage (`macOS`, `Windows`, `Linux`)**:
    - `openRegularFileNoFollow`, `isPathInsideOrEqual`, `normalizePathForComparison`, `hasUnsafeWindowsColonSyntax`, and `isWindowsDevicePath` run across all three platforms; `fileActions` hides `Show in Finder` and `Open` on headless Linux while enabling Finder on macOS and Explorer on Windows.
12. **Cross-entry-point and layout coverage**:
    - Desktop wide (`1440x900`), narrow desktop (`960x560` and `18rem` panel), all four interface scales (`Compact`, `Default`, `Large`, `XL`), `QuotaPopover` coexistence on `AppRail`, touch mobile (`390x844`, `pointer: coarse`, `min-h-11` rows, `16px` filter input, zero horizontal overflow), and multi-computer Mesh proxy (`/d/<deviceId>/api/pms/:id/files/*`, forwarding `Range` and sandbox CSP, hiding local `Show in Finder` / `Open`).
    - Feishu and `hub` CLI do not apply because this task adds an interactive Web Workbench browsing surface while agents and Feishu users keep their existing file-delivery flows unchanged.

#### Real-environment and real-CLI verification

- **Web flows (run locally in an isolated temporary Bellwood instance with Playwright)**: Capture start-to-finish screenshot sequences or MP4 recordings for Scenarios 1 through 8 and Scenario 12 across `1440x900`, `960x560`, and `390x844` viewports (including resting zero-noise state, hover state, folder browse, Markdown/code/CSV/image/PDF preview, `Expand` modal, empty folder, >1 MB large file truncation, access error, `QuotaPopover` open, stale-reopen refresh, and two consecutive conversation turns). Web-only flows cannot claim `not verified`.
- **Multi-computer Mesh proxy flow**: Verified automatically in HTTP proxy integration tests (`proxyHttp` with `/d/<deviceId>/api/pms/:id/files/*`) and on the two-computer resident test bench when available; if the second physical machine is unavailable locally during review, record the live two-machine portion with the reason and `not verified`.
- **Real CLI and prompt-cache checks**: Not applicable because no vendor CLI driver, prompt, tool, or MCP definition changes (documented explicitly in Section 8.10).
- **Local load**: Run at most one local verification browser session at a time.

#### Commands and visual checks

- Pre-implementation baseline (Step 1):
  - `pnpm typecheck` (must exit `0`).
  - `pnpm exec vitest run src/daemon/project-files.acceptance.test.ts src/daemon/ui-server/project-files-routes.acceptance.test.ts src/web/project-files.acceptance.test.tsx` (every new-behavior test must fail; every unchanged-rule regression test must pass).
  - `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts src/web/web-guard.test.ts src/web/ui-scale.test.tsx` (must pass).
  - Real Chromium 2x prototype screenshots covering resting, hover, active browse, active preview, empty, large file, access error, `QuotaPopover`, and `390x844` touch layout.
- Post-implementation gate (Step 2+):
  - `pnpm lint`, `pnpm typecheck`, `pnpm test:related`, `pnpm verify`, and `pnpm ui:polish` (`0` machine warnings).
  - Full passing runs of `src/daemon/project-files.acceptance.test.ts`, `src/daemon/ui-server/project-files-routes.acceptance.test.ts`, `src/web/project-files.acceptance.test.tsx`, `src/web/file-preview.test.tsx`, `src/web/work-panel.test.tsx`, `src/web/selectors-cache.test.ts`, and `src/web/streaming.test.tsx`.
