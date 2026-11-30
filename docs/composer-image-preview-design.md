# Chat composer staged image thumbnails and pre-send preview

> Snapshot: 2026-11-30 (commit `e923808a`)

Users who attach, paste, or drop images into the Bellwood chat composer currently see only a generic file icon and filename bar until after the message is sent. This plan adds compact inline image thumbnails to the composer's pending tray and connects them to the existing `FilePreview` modal before upload, with bounded browser object-URL ownership inside `useStagingStore`.

## Plan review and decisions

### Files to review

- [docs/composer-image-preview-design.md](composer-image-preview-design.md): This plan covering the current-state audit, design trade-offs, memory bounds, deletions, skeleton contracts, and acceptance scenarios.
- [docs/ui-standard.md](ui-standard.md): Documents the `ImageOff` icon, staged image thumbnail tile layout, non-overlapping remove button, broken-image chip fallback, and `blob:` support in `FilePreview`.
- [docs/README.md](README.md): Indexes `docs/composer-image-preview-design.md`.
- [src/web/limits.ts](../src/web/limits.ts): Adds `STAGED_IMAGE_PREVIEW_CACHE_MAX` and `STAGED_SLOTS_MAX`.
- [src/web/ui/icons.ts](../src/web/ui/icons.ts): Exports smooth-line `ImageOff` for broken staged-image fallback.
- [src/web/staged-preview.ts](../src/web/staged-preview.ts): Exports MIME classification (`stagedFileMime`, `isStagedImageFile`), the bounded `LRUCache`-backed `createStagedPreviewPool`, and `stagedPreviewFileOf`.
- [src/web/upload.ts](../src/web/upload.ts): Extends `StagedFile` with optional `previewUrl`, extends `StagedFiles` with `ensurePreviews`, and adds `retain` to `useStagingStore` so one store owns all staged files and their `blob:` URLs.
- [src/web/shell-actions.ts](../src/web/shell-actions.ts) and [src/web/shell-model.ts](../src/web/shell-model.ts): Passes `staging` into `usePruneStaleDrafts` so deleting a conversation revokes its staged `blob:` URLs alongside its draft text.
- [src/web/components/FilePreview.tsx](../src/web/components/FilePreview.tsx): Preserves `blob:` and `data:` URLs in `inlineUrl`, shows an inline error state when an image fails to decode, and prints file size in the existing status slot for image previews.
- [src/web/components/Composer.tsx](../src/web/components/Composer.tsx): Renders staged image thumbnail tiles, degrades unreadable images to an error chip, opens shared `FilePreview` on click, and adds `title` to truncated non-image filenames.
- [src/web/staged-preview.test.ts](../src/web/staged-preview.test.ts) and [src/web/composer-image-preview.test.tsx](../src/web/composer-image-preview.test.tsx): Executable acceptance and regression tests mapped one-to-one to Section 8.

### Project Manager plan review

Confirm before implementation starts that every quoted user sentence in Section 1 maps to an acceptance scenario in Section 8, that every category in Section 8 has a scenario or a one-sentence non-applicability explanation, that Section 3 compares structurally distinct candidates with cited source evidence for extending `FilePreview` and `useStagingStore` while not extending `FileCard`, and that `StagedFile` keeps clean type boundaries across image and non-image items.

### Decisions needed

User-visible interface change requiring sign-off before implementation:

- **Staged image tile geometry and remove button placement.** Each staged image renders inside the existing composer tray as a flat PM-tinted tile (`rounded-sm bg-bubble-me p-1`, inheriting the active Project Manager's soft accent background via `AccentScope`, or warm sand in Router) pairing a `56x56px` (`size-14` at `Compact`, scaling with interface scale) `rounded-xs` clickable thumbnail preview button with a top-aligned non-overlapping `24x24px` `X` remove button (`.touch-target` for `44x44px` touch hits). Clicking the thumbnail opens the shared `FilePreview` dialog whose image stage also uses `bg-bubble-me` (automatically scoped through `DialogContent`'s `AccentScope` portal). Unreadable or corrupt images degrade to a flat `bg-danger-soft` chip showing the filename and `Can't preview`. Concrete 2x prototype screenshots covering resting, hover, open preview dialog, multi-image mixed chips, corrupt-image error state, quota popover context, and `390x844` touch layout are attached in the Step 1 Worker report.

## For Workers and reviewers

### 1. User goal

> "我觉得有几个问题可以优化的，各种文件的浏览不方便，终端命令还要切出去运行，放到聊天框里面的图无法预览"
> "总体要极为克制，绝对不能做成ide，只在有必要的时候出现作为备选项，绝对不影响主线，绝对符合现在风格并且极为美观大方好用，按照流程出图"

This task solves the third issue in the quote: staged images placed into the chat composer cannot be previewed before sending. The user should see restrained inline image thumbnails that match Bellwood's warm paper style, click any thumbnail to inspect the full image in the existing preview dialog before sending, and remove or send images cleanly on both desktop and touch screens without disturbing the resting composer.

### 2. Current state and history

#### Design history

- [Measured] Composer staging (`src/web/upload.ts` and `src/web/components/Composer.tsx`) was originally designed for generic file uploads where files stay client-side until Send triggers `uploadFiles` (`POST /api/uploads`). Commit `05bc0d04` added first-frame video thumbnails and image thumbnails to sent `FileCard` (`src/web/components/Attachments.tsx`), while `ComposerChips` (`src/web/components/Composer.tsx:71-111`) received only a `Video` versus `FileText` icon swap. Read from `git log` and source.
- [Measured] Subsequent commits (`9dd20f40`, `8ea09acb`, `12ecc502`) unified the composer frame, two-row layout, warm-paper chips, and focus outlines, and enforced `machine:overlap`, `machine:box-in-box`, and `machine:composer-row` in `test/ui-polish/in-page.ts` and `src/web/ui/ui-standard.test.tsx`. The current `ComposerChips` code is clean rather than heavily patched, but it lacks two foundational pieces: local preview URL ownership in `useStagingStore`, and `blob:` URL support in `FilePreview`.

#### Core concepts

- **Staged files per conversation (`useStagingStore` in `src/web/upload.ts:184-241`).** One shell-level instance in `src/web/shell-model.ts:160` serves all three composer entry points: PM conversations (`src/web/WorkbenchSurfaces.tsx:122`), Worker threads (`src/web/components/WorkPanelShell.tsx:49`), and the Router workbench (`src/web/WorkbenchSurfaces.tsx:222`). Write authority belongs to `StagedFiles` methods (`add`, `remove`, `removeSent`, `dismissNotice`, `track`). Currently `slots` and `cacheRef` have no upper bound and no `retain` hook when conversations are deleted, unlike the sibling `useDraftStore` (`src/web/upload.ts:271-374`, pruned by `usePruneStaleDrafts` in `src/web/shell-actions.ts:42-83`).
- **Sent attachment cards (`FileCard` and `AttachmentList` in `src/web/components/Attachments.tsx:27-106`) and deliverables (`MediaThumb` in `src/web/components/Deliverables.tsx:42-74`).** Both share the same preview viewer (`FilePreview`), but operate on daemon-persisted HTTP URLs (`/api/uploads/...` and `/api/sent-files/...`) with 14-to-30-day retention and HTTP 404 expiry handling (`useFileExpired`, `FILE_EXPIRED_TEXT`).
- **Full-size file viewer (`FilePreview` in `src/web/components/FilePreview.tsx:210-316`).** Renders a Radix `Dialog` (`90vw x 90vh` for images) with `Download`, optional daemon actions (`Show in Finder`, `Open` when `file.target !== null`), and `object-contain` image rendering. Two defects currently block local `blob:` image reuse: `inlineUrl` (`FilePreview.tsx:35`) unconditionally appends `?inline=1`, which breaks `blob:` URL lookup in browsers, and the `image` branch (`FilePreview.tsx:271-276`) has no `onError` handler for corrupt or undecodable images.
- **MIME classification (`src/shared/attachments.ts:36-44`, `src/shared/sent-files.ts:30-58`, `src/shared/preview.ts:60-70`).** `Composer.tsx:97` calls `sentFileMime(file.name)` and ignores `file.type`, so an extensionless pasted clipboard screenshot with `file.type === "image/png"` is misclassified as `application/octet-stream`.
- **Missing concept.** There is no bounded browser object-URL pool (`StagedPreviewPool`) tied to the staging store lifecycle, and no shared staged-file MIME resolver that checks `file.type` before falling back to `sentFileMime(file.name)`.

#### Verified evidence

- [Measured] `ComposerChips` renders `<ul aria-label="Files to send">` with `Video` or `FileText` icons, filename, byte size, and `CHIP_CLOSE_CLASS` (`src/web/components/Composer.tsx:71-115`). Filename `<span>` uses `truncate` without a `title` attribute (`Composer.tsx:101`). Read from source.
- [Measured] `FilePreview.tsx:35,243` computes `const inlineUrl = (url: string) => `${url}?inline=1`` and assigns `<img src={src} ... />` without an `onError` fallback (`FilePreview.tsx:274`). Read from source.
- [Measured] `src/web/ui/ui-standard.test.tsx:303-304` asserts `Composer.tsx` defines `const CHIP_CLOSE_CLASS = "touch-target ...";` and binds `className={CHIP_CLOSE_CLASS} onClick={() => onRemoveFile...}`. Line `315` forbids `group-hover:(opacity|visible)` and `opacity-0` in `Composer.tsx`. Read from source.
- [Measured] `test/ui-polish/in-page.ts:139-152` flags `machine:overlap` whenever two visible sibling buttons intersect by more than `2x2px`, and `in-page.ts:278-279` exempts `<button>` controls and single-child media wrappers from `machine:box-in-box`. Read from source.
- [Measured] `src/web/uploads.test.tsx:110,171,204` queries `within(pendingList()).getByText(...)` / `getAllByText(...)` for staged image filenames (`image.png`, `拖来的.png`) and `getAllByRole("button", { name: "Remove image.png" })`. Read from source.
- [Measured] `Composer.tsx:284-305` ignores global `Escape` stop/rewind whenever `hasOpenOverlay()` finds an open `[role="dialog"]` or `[data-slot="dialog-content"]`, and `src/web/auto-reload.ts:13,177` defers page reloads while any `[role="dialog"]` is open. Read from source.
- [Measured] `lucide-react` exports `ImageOff` (`node -e "import('lucide-react').then(...)"` printed `ImageOff: object`). Measured with Node command.

### 3. Reference designs and approach comparison

#### Reference designs

- **Claude web and desktop composer** (`https://claude.ai`): Displays staged images in a compact wrapping tray above the input as rounded square thumbnails with a corner dismiss control and click-to-open centered modal preview, keeping non-image files as compact chips alongside them.
- **ChatGPT web composer** (`https://chatgpt.com`): Shows square rounded image previews with a hairline outline above the prompt input and opens a full-resolution lightbox on click, leaving the text input untouched when no images are attached.
- **Slack message composer** (`https://slack.com`): Places compact square thumbnails in the attachment strip above the message field with immediate click-to-preview modal inspection and per-item removal.

#### Candidate comparison

| Dimension | Candidate A: Staging-store `LRUCache` preview pool + square `size-14` tile with adjacent `X` + extended `FilePreview` (Recommended) | Candidate B: Component-local `useEffect` object URLs + overlapping corner `X` badge + new image lightbox | Candidate C: Extend `FileCard` (`Attachments.tsx`) with removable prop inside `ComposerChips` |
| --- | --- | --- | --- |
| Object-URL ownership | Single owner (`useStagingStore` + `StagedPreviewPool` backed by `lru-cache`). Survives conversation switches without flicker and revokes on remove, send, delete prune, LRU eviction, or unmount. | Split ownership between `useStagingStore` and `Composer`. Unmount on route switch revokes and re-creates URLs on every tab switch; deleted conversations leak until reload. | Still requires separate URL lifecycle management because `FileCard` only accepts server URLs. |
| Visual density and restraint | Compact `~90x64px` PM-tinted tile (`bg-bubble-me`, `56x56px` image + top-aligned `X`). Fits 6+ per row on desktop and 3 to 4 on `390px` mobile. Zero visual change when no images are staged. | Slightly narrower (`56x56px`), but overlapping `X` triggers `machine:overlap` (`in-page.ts:150`) and risks accidental deletes on touch screens. | Each image takes `~200px` wide with repeated `"image.png"` text and a small `40px` preview; 4 pasted screenshots wrap onto multiple tall rows on mobile. |
| Reuse and invariants | Extends `FilePreview` (single modal for sent and staged files) and `useStagingStore` (single staging owner). | Builds a parallel lightbox modal (violates "two ways to do one task"). | Violates `FileCard` invariants (nested `<button>` inside `<button data-file-card>`, HTTP `HEAD` expiry probing, and `"文件已过期"` error copy). |
| Automated guard compliance | Passes `machine:overlap`, `machine:box-in-box`, `machine:thick-line`, `machine:touch-target`, `ui-standard.test.tsx`, `ui-scale.test.tsx`, and `streaming.test.tsx`. | Fails `machine:overlap` (`in-page.ts:150`) and duplicates preview dialog logic. | Fails HTML button nesting and `FileCard` expiry semantics. |

#### Evaluating existing concepts before adding anything new

- **Extended `FilePreview` (`src/web/components/FilePreview.tsx`).** We reuse `FilePreview` directly by making `inlineUrl` skip `?inline=1` for `blob:` and `data:` URLs and adding an image `onError` state. Both staged and sent previews share one dialog shell, keyboard focus trap, and `Download` button.
- **Extended `useStagingStore` (`src/web/upload.ts`).** We extend the existing staging store with `StagedPreviewPool`, `ensurePreviews`, and `retain` instead of creating a parallel preview store or component-level URL map.
- **Why `FileCard` (`src/web/components/Attachments.tsx:27-87`) is not extended.** Source evidence shows three incompatible invariants: (1) `FileCard` wraps its entire body in one `<button data-file-card>` (`Attachments.tsx:76-83`), so adding a per-item remove button creates invalid nested interactive `<button>` elements; (2) `FileCard` calls `useFileExpired` (`Attachments.tsx:41`) and maps `img onError` to `FILE_EXPIRED_TEXT` (`"文件已过期"`), which is wrong for local browser files that have never been uploaded; (3) `FileCard` always renders a wide two-line text column (`max-w-50`) suited to sent message bubbles, not a dense multi-screenshot composer tray.

#### Model boundaries

- `StagedFile` keeps `key`, `file`, and optional `previewUrl?: string | null`.
- `stagedFileMime` and `isStagedImageFile` (`src/web/staged-preview.ts`) define the single classification boundary between image attachments and non-image attachments.
- `StagedPreviewPool` owns `URL.createObjectURL` and `URL.revokeObjectURL` calls behind one deep interface (`acquire`, `release`, `has`, `clear`, `size`). No React component calls `URL.createObjectURL` or `URL.revokeObjectURL` directly.
- `stagedPreviewFileOf(item)` constructs the typed `PreviewFile` (`target: null`) passed to `FilePreview`, guaranteeing local staged files never invoke daemon `reveal` or `open` endpoints.

#### Design red-flag screening

- **Shallow module.** `src/web/staged-preview.ts` concentrates MIME normalization, `LRUCache` eviction and revocation, unavailable-API safety, and `PreviewFile` construction behind four focused exports.
- **Information leakage.** `Composer.tsx` never touches `LRUCache`, `URL.createObjectURL`, or `blob:` query rules; `FilePreview.tsx` never imports staging types.
- **Temporal decomposition.** Creation, reuse, LRU eviction, explicit release, and teardown all live together inside `createStagedPreviewPool`.
- **Split ownership.** `useStagingStore` is the single writer for both `StagedFile[]` and their object URLs.
- **Two ways to do one task.** Sent images and staged images share one `FilePreview` dialog and one `isImageMime` / `previewKindOf` pipeline.
- **Hand-synced list.** Image MIME detection derives from `file.type` plus existing `sentFileMime` (which wraps `IMAGE_MIME_BY_EXTENSION` and `SENT_FILE_MIME_BY_EXTENSION`).

### 4. Performance and bounds

1. **Invalidation.** Every `blob:` URL is revoked immediately on `remove(fileKey)`, `removeSent(sent)`, `retain(keep)` when a conversation is deleted, LRU eviction past `STAGED_IMAGE_PREVIEW_CACHE_MAX`, and store unmount. Failed image decodes are tracked only as per-key error state inside the open composer and never pollute the URL pool; removing or replacing the key clears its error state automatically.
2. **Upper bounds.** Over one month of continuous browser tab use across 300 finished Workers, 30,000 messages, and 50,000 step logs, `useStagingStore` bounds stored idle conversation slots to `STAGED_SLOTS_MAX = 64` (evicting oldest non-busy slots and revoking their URLs) and `StagedPreviewPool` uses `LRUCache` (`lru-cache`) capped at `STAGED_IMAGE_PREVIEW_CACHE_MAX = 64` live object URLs (more than six full 10-image drafts). If an inactive slot's preview URLs were evicted while switching across more than six image-heavy drafts, `ensurePreviews` transparently re-mints fresh URLs when that conversation becomes active again. Each message remains capped at `MAX_ATTACHMENTS_PER_MESSAGE = 10` and `MAX_UPLOAD_BYTES = 100 MB`.
3. **Stable front-end references.** `useStagingStore.of(key)` keeps its per-slot reference cache (`cached.slot === slot`), so `DraftComposer` and `Composer` skip re-renders during streaming text frames and background Worker `session.status` pulses. `ensurePreviews` runs only when an active slot actually contains an image with `previewUrl === null`, causing zero extra renders in the common case.
4. **Measured verification.** Verify zero re-renders of `DraftComposer` during streaming (`src/web/streaming.test.tsx`, `src/web/components/Composer.test.tsx`), verify exact `createObjectURL` and `revokeObjectURL` call counts under 100+ staged images across 80+ slots in `src/web/staged-preview.test.ts`, and run headless Chromium machine checks (`measureInPage`, `collectStructureInPage`).

| Constant | File | Value | Sizing |
| --- | --- | --- | --- |
| `STAGED_IMAGE_PREVIEW_CACHE_MAX` | `src/web/limits.ts` | `64` | Holds 6+ simultaneous full 10-image drafts (`MAX_ATTACHMENTS_PER_MESSAGE = 10`) without flicker while bounding native browser Blob URLs across a month-long tab session. |
| `STAGED_SLOTS_MAX` | `src/web/limits.ts` | `64` | Bounds inactive conversation staging slots and `cacheRef` entries across 300+ Workers over a month; never evicts a `busy` uploading slot. |
| `MAX_ATTACHMENTS_PER_MESSAGE` | `src/shared/limits.ts` (existing) | `10` | Existing per-message attachment cap enforced by `stageFiles`. |
| `MAX_UPLOAD_BYTES` | `src/shared/limits.ts` (existing) | `100 MB` | Existing per-file upload size cap enforced by `stageFiles`. |

### 5. Cross-vendor and cross-platform unification

- **Vendors (`src/shared/vendors.ts`).** Staged image thumbnails and pre-send previews run entirely in the vendor-neutral web client before `uploadFiles` and `POST /api/conversations/:id/messages` (or `POST /api/router/commands`). No vendor driver, protocol adapter, prompt, tool list, or MCP definition changes. A future vendor implements nothing here (it only registers in `src/vendors/<vendor>/spec.ts`).
- **Platforms (`macOS`, `Windows`, `Linux`).** All changes live in standard Web Platform APIs (`URL.createObjectURL`, `URL.revokeObjectURL`, `<img>`, Radix `Dialog`) under `src/web/`, working identically across macOS `WKWebView`, Windows WebView2 (Tauri), and desktop or mobile browsers on Linux, iOS, and Android. Unsupported platform codecs (such as `.heic` on Chromium Linux or Windows) degrade cleanly through the `<img onError>` fallback chip.

### 6. Deletions

Deleted or replaced in the implementation PR so old and new paths never coexist:

- Inline `const FileIcon = previewKindOf(file.name, sentFileMime(file.name)) === "video" ? Video : FileText;` branch for images inside `ComposerChips` (`src/web/components/Composer.tsx:97`), replaced by `isStagedImageFile(file)` rendering the thumbnail tile for images and keeping `Video`/`FileText` only for non-image files.
- Unconditional `?inline=1` concatenation in `inlineUrl` (`src/web/components/FilePreview.tsx:35`), replaced by the `blob:`/`data:`-safe `inlineUrl`.
- Outdated pending-chip wording in `docs/ui-standard.md` Section 7 (updated in this planning commit).

### 7. Skeleton files

- `docs/composer-image-preview-design.md`: This design document.
- `docs/README.md`: Indexes `docs/composer-image-preview-design.md`.
- `docs/ui-standard.md`: Updates Sections 5, 7, and 10 for `ImageOff`, staged image thumbnail tiles, broken-image chips, and `blob:` previews.
- `src/web/limits.ts`: Declares `STAGED_IMAGE_PREVIEW_CACHE_MAX` and `STAGED_SLOTS_MAX`.
- `src/web/ui/icons.ts`: Exports `ImageOff`.
- `src/web/staged-preview.ts`: Compilable skeleton for `stagedFileMime`, `isStagedImageFile`, `createStagedPreviewPool`, and `stagedPreviewFileOf`.
- `src/web/upload.ts`: Updates `StagedFile`, `StagedFiles`, and `useStagingStore` types to include `previewUrl`, `ensurePreviews`, and `retain`.
- `src/web/shell-actions.ts` and `src/web/shell-model.ts`: Wires `staging` into `usePruneStaleDrafts` so deleted conversations prune both drafts and staged files.
- `src/web/staged-preview.test.ts`: Runnable acceptance tests for MIME classification, `LRUCache` URL lifecycle, bounds, malformed inputs, and `useStagingStore` revocation and re-hydration.
- `src/web/composer-image-preview.test.tsx`: Runnable component and integration acceptance tests for thumbnails, click-to-preview, `Escape` isolation, mixed files, broken-image errors, consecutive turns, conversation switching, and unchanged-rule regressions.

### 8. Verification plan

#### Acceptance scenarios

Every quoted user requirement and settled rule maps to an executable scenario below:

1. **Stage and preview an image before sending (maps to "放到聊天框里面的图无法预览" and "极为克制... 绝对符合现在风格").**
   - First: Open a PM conversation and attach or paste a real PNG screenshot into the composer.
   - Next: Inspect the pending tray and click the thumbnail button.
   - See: A compact `56x56px` (`size-14`) rounded thumbnail renders inside a flat PM-tinted `bg-bubble-me` tile beside an always-visible non-overlapping `X` button. Clicking opens the shared `FilePreview` modal showing the full uncropped image over a `bg-bubble-me` stage from its `blob:` URL (with no `?inline=1`), the filename in the title, file size in the status slot, `Download`, and no `Show in Finder` or `Open` buttons.
2. **Two consecutive turns in the same conversation (category: two consecutive turns).**
   - First: Stage image A in a conversation, preview it, close the preview, and send Turn 1.
   - Next: Stage image B in the same conversation, preview it, and send Turn 2.
   - See: Turn 1 revokes image A's `blob:` URL on send and renders the uploaded server thumbnail in the message bubble. Turn 2 creates a fresh `blob:` URL for image B, previews it cleanly, and revokes image B's `blob:` URL on send with zero leaked URLs.
3. **Restart or page reload mid-operation (category: restart mid-operation).**
   - First: Stage an image and open `FilePreview` while an auto-reload boot change arrives; then close `FilePreview` and reload the page.
   - Next: Observe auto-reload gating while the preview dialog is open, then observe fresh boot state after reload.
   - See: `auto-reload.ts` defers reload while `FilePreview` is open (`[role="dialog"]`). After reload, staging starts empty cleanly (browser `File` handles do not persist across reloads) and the resting composer renders cleanly with no broken URLs.
4. **State or configuration change while work or a notice waits in a queue (category: queued state/config change).**
   - First: Stage two images while an agent turn is active (or while an upload is `busy`), or open `FilePreview` and trigger `Escape` or upload completion.
   - Next: Press `Escape` while `FilePreview` is open; then start sending (making `staging.busy = true`) and complete upload (`removeSent`).
   - See: Pressing `Escape` closes `FilePreview` only and never triggers Composer's stop or rewind action. While `busy`, `Remove` buttons are disabled. When `removeSent` clears the staged file while `FilePreview` is open, the dialog closes cleanly without rendering a revoked `blob:` URL.
5. **Reopening a closed view after cache eviction (category: stale cache / reopened view).**
   - First: Stage images in Conversation 1, then switch through enough other conversations to push total staged images beyond `STAGED_IMAGE_PREVIEW_CACHE_MAX = 64` so Conversation 1's `blob:` URLs are evicted and revoked.
   - Next: Switch back to Conversation 1.
   - See: `ensurePreviews` immediately re-mints fresh `blob:` URLs for Conversation 1's still-staged files so thumbnails render cleanly rather than showing dead revoked URLs. (Note: staged files are client-local browser `File` objects and do not read any remote HTTP query cache.)
6. **Large data volume sized for one month of use (category: one-month scale).**
   - First: Simulate 300 Worker conversations over a month, staging 10 images in 80 different slots and pruning deleted conversations with `retain`.
   - Next: Measure live pool size, stored slot count, and `DraftComposer` re-render count during message streaming.
   - See: Live `blob:` URLs never exceed `STAGED_IMAGE_PREVIEW_CACHE_MAX` (`64`), idle slots never exceed `STAGED_SLOTS_MAX` (`64`), deleted conversations immediately revoke all of their URLs, and streaming causes zero `DraftComposer` re-renders.
7. **Malformed or dirty data (category: malformed/dirty data).**
   - First: Stage a corrupt `.png` containing non-image bytes, an extensionless clipboard paste with `type: "IMAGE/PNG; charset=utf-8"`, an uppercase `"PHOTO.JPG"` with empty `type: ""`, two duplicate-named `"image.png"` files, and run in an environment where `URL.createObjectURL` is missing.
   - Next: Trigger `<img onError>` on the corrupt image, click it to open `FilePreview`, and remove one of the two `"image.png"` files.
   - See: Extensionless and uppercase images render thumbnails; duplicate `"image.png"` files have independent keys and removing one revokes only its own URL; missing `createObjectURL` degrades without throwing; the corrupt image degrades to a flat `bg-danger-soft` error chip showing `broken.png` and `Can't preview`, and clicking it shows `Can't preview this image` in `FilePreview`. (Note: half-written SQLite records, older-version ledger rows, and abnormal vendor CLI events do not apply because staged previews exist purely in browser memory prior to upload and never touch SQLite or vendor protocols.)
8. **Cross-vendor coverage and prompt-cache preservation (category: cross-vendor).**
   - First: Inspect every registered vendor in `src/shared/vendors.ts`.
   - Next: Confirm that staged preview code never alters system prompts, tool or MCP lists, or sent message formatting.
   - See: All registered vendors share the exact same web `Composer` and `/api/uploads` flow. Because zero prompt, message, tool, or MCP code is modified, `TokenUsage.cacheRead` across all vendors is structurally unaffected.
9. **Cross-platform coverage (category: cross-platform).**
   - First: Check browser and webview compatibility across macOS (`WKWebView`), Windows (`WebView2`), and Linux browsers, including codec gaps like `.heic`.
   - Next: Exercise real Chromium rendering and verify error fallback for undecodable formats.
   - See: Standard `URL.createObjectURL`, `<img>`, and Radix `Dialog` work uniformly across all three platforms, and unsupported codecs degrade to the readable error chip.
10. **Cross-entry-point and layout coverage (category: entry points and layouts).**
    - First: Test PM conversation, Worker detail composer in `WorkPanel`, and Router workbench composer (`#/router`) at wide desktop (`1440x900`), narrow desktop (`960x800`), and touch mobile (`390x844`, `pointer: coarse`), including mixed images, non-image chips, `workerPick` chip, and open `QuotaPopover`.
    - Next: Run `measureInPage` and `collectStructureInPage` in headless Chromium.
    - See: Zero `clipped`, `page-overflow`, `overlap`, `touch-target`, `off-scale-font`, `truncated-no-title`, `thick-line`, `box-in-box`, or `composer-row` findings. (Note: Feishu and `hub` CLI do not have a browser composer; remote multi-computer conversations route through the same `DraftComposer` and `useStagingStore` keyed by `deviceKey/conversationId`.)

#### Matching `REVIEW.md` rules from `origin/main`

Every rule in `git show origin/main:REVIEW.md` whose `Trigger:` matches a file in this plan is satisfied as follows:

- **Growing data has a cap in `limits.ts`** (`src/web/limits.ts`): `STAGED_IMAGE_PREVIEW_CACHE_MAX = 64` and `STAGED_SLOTS_MAX = 64` live in `src/web/limits.ts` and cap the `LRUCache` and staging slot map for one-month use.
- **Front-end selectors return stable references** (`src/web/shell-model.ts`): `useStagingStore.of(key)` preserves its `cached.slot === slot` reference cache; `DraftComposer` stays `memo` with zero streaming re-renders.
- **Stale in-flight queries never overwrite fresh mutations** (`src/web/**`): No React Query cache writes or daemon mutations are added; staging state is purely local.
- **Interface changes come with a real-browser render** (`src/web/components/**`): Step 1 attaches 2x Chromium prototype screenshots across all 7 required states (`1440x900` and `390x844`), and implementation/review run real Chromium verification and recordings on an isolated local Bellwood instance.
- **A rewrite keeps what the old code guaranteed** (`src/web/**`): Keeps `CHIP_CLOSE_CLASS`, `.touch-target`, `uploads.test.tsx` filename queries, zero `opacity-0` / hover-only actions, `data-multiline`, two-step `Escape` isolation, IME safety, and existing `FilePreview` HTTP actions.
- **Tests wait for events, not for time** (`**/*.test.ts`, `**/*.test.tsx`): All new tests are deterministic event-driven assertions with zero fixed sleeps or wall-clock timing checks.
- **A result is matched to its request by an id both carry** (`src/web/**`): No new async requests are added; `FilePreview` tracks its open staged file strictly by `StagedFile.key` so removing or sending closes the dialog cleanly.
- **A guard detects changes to the behavior it protects** (`**/*.test.ts`, `**/*.test.tsx`): Every new behavior test fails on the Step 1 skeleton and passes only when production code implements the contract.
- **Planned acceptance scenarios cover every requirement and pass real tests** (`**`): All 10 scenarios above map to runnable tests in `src/web/staged-preview.test.ts` and `src/web/composer-image-preview.test.tsx` with a recorded pre-implementation baseline.

#### Real-environment and real-CLI verification

- **Web flows (run locally in an isolated temporary Bellwood instance with Playwright).** Every runnable web scenario (1 through 7, 9, and 10) runs in a real headless Chromium browser against an isolated temporary Bellwood daemon (`AGENT_HUB_HOME` in a fresh temp directory) producing a Playwright screen recording (H.264 MP4) or start-to-finish screenshot sequence covering: staging real PNG/JPEG/SVG images via file picker and paste, hovering thumbnails, opening and dismissing `FilePreview` via click and `Escape`, mixing multiple images with PDF/text/video chips and `workerPick`, triggering corrupt-image error fallback and upload error notice, sending across two consecutive turns, switching conversations, opening `QuotaPopover`, and testing `390x844` touch layout.
- **Real CLI and prompt-cache preservation.** Because this change touches zero vendor drivers, system prompts, tools, MCP definitions, or message wire formats, no real vendor CLI behavior changes and `TokenUsage.cacheRead` is unaffected (no vendor prompt-cache gate applies).
- **Feishu, multi-computer mesh, and desktop shells.** Feishu and `hub` CLI do not render a web composer (not applicable); macOS `WKWebView` and Windows Tauri WebView2 render the identical web bundle verified in Chromium and WebKit (`pnpm verify`).

#### Commands and visual checks

- **Plan step (Step 1):**
  - `pnpm typecheck` (must exit 0).
  - `pnpm exec vitest run src/web/staged-preview.test.ts src/web/composer-image-preview.test.tsx` (confirm every new-behavior test fails against the skeleton and every unchanged-rule regression test passes).
  - `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts src/web/web-guard.test.ts src/web/ui-scale.test.tsx src/web/ui/ui-standard.test.tsx src/web/components/Composer.test.tsx src/web/uploads.test.tsx src/web/file-preview.test.tsx` (confirm zero regressions).
  - 2x Chromium prototype screenshots covering resting, hover, open preview dialog, multi-image mixed layout, corrupt/error state, quota popover, and `390x844` touch state, verified with `measureInPage` and `collectStructureInPage`.
- **Implementation and review steps:**
  - `pnpm lint`, `pnpm typecheck`, `pnpm test:related`, `pnpm verify`.
  - Isolated local Bellwood Playwright start-to-finish recording / screenshot sequence across desktop (`1440x900`), narrow (`960x800`), and touch mobile (`390x844`).
