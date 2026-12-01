# Project Manager side chat UX redesign

> Snapshot: 2026-11-30 (commit `7ae8af77`)

## Plan review and decisions

### Files to review

- [docs/pm-side-chat-ux-redesign.md](pm-side-chat-ux-redesign.md): User stories, root-cause trace, candidate comparison, typed draft and return-target state machine, performance bounds, deletions, and ten-category verification plan for the side chat UX redesign.
- [docs/README.md](README.md): Indexes `docs/pm-side-chat-ux-redesign.md`.
- [docs/pm-side-chat-design.md](pm-side-chat-design.md): Removes superseded eager-creation, bare-icon trigger, and split close-control interaction clauses while keeping the backend `WorkerKind` architecture.
- [docs/ui-standard.md](ui-standard.md): Syncs Section 8, Section 10, and Section 12 for the labeled `Side chat` header button, no-centered-modal workbench rule, client-only draft view with PM intro message, unified side-chat action bar with inline `Send to PM` panel, return-target navigation, and inline `Side chats` list close button.
- [src/shared/side-chat.ts](../src/shared/side-chat.ts) and [src/shared/index.ts](../src/shared/index.ts): Adds `buildSideChatIntroMessage` and `hasSideChatInitialInput` pure contracts for the client-rendered PM intro message and non-empty first-message gating.
- [src/web/limits.ts](../src/web/limits.ts): Adds `MAX_SIDE_CHAT_RETURN_TARGETS` to bound in-memory return-target history.
- [src/web/side-panel.ts](../src/web/side-panel.ts): Extends `WorkPanelContent` with the `side_chat_draft` variant, adds `WorkPanelReturnTarget`, and declares `captureSideChatReturnTarget` and `resolveSideChatExit`.
- [src/web/side-chat-draft.ts](../src/web/side-chat-draft.ts): Declares the scoped client-only side-chat draft store, refresh and PM-switch isolation helpers, bounded return history, and lazy first-message submission skeleton.
- [src/web/components/SideChatDraftPane.tsx](../src/web/components/SideChatDraftPane.tsx): Declares the uncreated draft pane and reusable client-rendered `SideChatIntroMessage` component.
- [src/web/components/SideChatActionBar.tsx](../src/web/components/SideChatActionBar.tsx): Declares the unified `Send to PM` and `Close without sending` action bar plus the inline embedded `SideChatReturnPanel` summary editor (zero modal dialog, zero scrim).
- [src/web/components/SideChatTriggers.tsx](../src/web/components/SideChatTriggers.tsx): Updates `SideChatHeaderButtonProps` to carry `pmName`, `pmBusy`, and `active` for the labeled header button and hover tooltip.
- [src/web/components/ActiveTab.tsx](../src/web/components/ActiveTab.tsx): Adds optional `onCloseSideChat` and `closingSideChatIds` props for one-click list-row closing.
- [src/daemon/ledger/workers/side-chat-ux.acceptance.test.ts](../src/daemon/ledger/workers/side-chat-ux.acceptance.test.ts) and [src/web/side-chat-ux.acceptance.test.tsx](../src/web/side-chat-ux.acceptance.test.tsx): Runnable real-SQLite, real-Fastify, and jsdom acceptance tests covering all five UX defects, inline non-modal `Send to PM` expansion (asserting zero `role="dialog"`), zero-row draft exit, refresh and PM-switch isolation, prompt-cache zero pollution, and existing read-only boundaries.

### Project Manager plan review

1. Every quoted user sentence in Section 1 maps to a user story in Section 1 and at least one runnable acceptance scenario in Section 8.
2. Section 3 compares four structurally distinct candidates from first principles, evaluates extending `WorkPanelContent` before adding parallel containers, and enforces every draft and return-target rule at the TypeScript type boundary.
3. Section 8 covers all ten verification categories from `docs/plan-standard.md` and every matching `origin/main:REVIEW.md` rule item by item.
4. All acceptance tests use real SQLite ledgers, real Fastify side-chat routes, and real React components with zero dummy empty casts and zero growth in `src/code-hygiene.baseline.json`.

### Decisions needed

Confirm the following user-visible interface details with the rendered 2x Chromium prototypes in `/tmp/side-chat-ux/proto/` before implementation starts:

1. **Top-right conversation header entry (`01-header-entry-rest.png`, `02-header-entry-hover.png`).**
   - **Option A (Recommended):** Replace the bare icon button with a compact `h-8` ghost button carrying the speech-bubble icon and visible `Side chat` text label (plus bare tabular open count when open side chats exist), and show a single-line hover and focus tooltip (`Chat with a read-only copy of <PM> without interrupting work`) on desktop. Works identically on touch screens (`07-mobile-390x844.png`) where hover does not exist.
   - **Option B:** Keep an icon-only button and rely on a hover tooltip alone (unusable on touch screens and unclear at a glance).
2. **Unified `Send to PM` and close controls (`04-active-side-chat-actions.png`, `09-return-to-pm-dialog.png`, `10-mobile-inline-return-390x844.png`).**
   - **Option A (Recommended):** Place a compact single-row hairline action bar directly under the active side-chat detail header with **`Send to PM`** and **`Close without sending`** side by side, remove the buried `End side chat` item from the `⋯` menu, keep the far-right `X` strictly for **`Hide work panel`**, and delete the centered `ReturnToPmDialog` modal completely. Clicking **`Send to PM`** expands an inline `SideChatReturnPanel` directly inside the right side-chat pane below the action bar (no dimmed scrim, no centered `role="dialog"`), holding the editable summary, **`Close side chat after sending`** switch (default on), **`Cancel`**, and **`Send to PM & close`** (or **`Send to PM`** when toggled off) while keeping both the side-chat messages below and the main conversation on the left visible and scrollable. Bottom composer alignment stays untouched (`<= 0.5px`).
   - **Option B:** Keep a single button in the header that opens a menu containing both actions (adds an extra click to close without sending and still crowds the title at `18rem`).
3. **Exiting side chat when `WorkPanel` was closed prior to entry (`05-back-to-worker-panel.png`).**
   - **Option A (Recommended):** Returning (`←`) or closing a side chat always returns to the prior Worker detail or `Info` page when entered from one, and otherwise returns to the `Active` or `Completed` list with `WorkPanel` kept open, leaving `Hide work panel` (`X`) as the sole control that collapses the right pane.
   - **Option B:** Collapse `WorkPanel` whenever the user originally opened side chat from a closed panel.

---

## For Workers and reviewers

### 1. User goal

Original user request verbatim:

> "side chat有很严重的问题，这可能暴露出来我们完全不关注用户体验，在方案里面加入用户故事
> 我给你讲一下我的体验为什么差，你右上角一个标，用户很容易去看这是什么，但是在点进去之前它完全不知道？
> 只要一点，我不发消息也创建了一个sidechat，很麻烦，从side chat推出应该直接就是到那个worker的页面，而不是直接关了，
> sidechat 关闭很麻烦，还要点进去，关闭应该和sent to pm一个，并且这里最好说明白一点，
> 点进去不创建，发消息才创建，并且点进去的时候，里面的pm是有消息的状态，消息的内容大概就是告诉用户，这是干嘛的，你可以在这里聊天不打断工作之类的"

Intended outcome: make Project Manager side chat understandable before clicking, free of accidental empty sessions, welcoming on entry without touching LLM prompt caches, predictable when returning to the right panel, and effortless to send back or close both inside the chat and from the active list.

#### User stories

- **US1. Understand the entry before clicking.** A user sees their Project Manager running a long turn and notices the top-right **`Side chat`** button in the conversation header. Before clicking, the visible icon and `Side chat` label explain what the button opens on both desktop and touch screens. On desktop, hovering or focusing the button shows one plain line (`Chat with a read-only copy of <PM> without interrupting work`) without crowding the header.
- **US2. Click out of curiosity and leave with zero created records.** Curious about side chat, the user clicks **`Side chat`**. The right `WorkPanel` opens into a client-only draft state (`side_chat_draft`) and sends zero HTTP requests. Zero rows are inserted into `workers`, `worker_side_chats`, `conversations`, or `agent_sessions`. If the user clicks Back, hides the panel, switches to another PM, or refreshes the browser without sending, no empty side chat exists anywhere in the ledger or `Active` list.
- **US3. See a clear greeting from the side-chat PM on entry.** The instant the draft opens, the message area already shows a message from the side-chat PM (rendered with the PM's slime avatar and name) explaining in natural Chinese that this is a read-only copy of the PM where the user can discuss ideas or check progress without interrupting the main conversation, that a session is created only after sending the first message, and that afterward they can send conclusions back to the main PM or close the chat directly. Because the greeting is purely client-rendered, zero bytes change in the main PM system prompt, side-chat system prompt, or fork preamble, keeping `TokenUsage.cacheRead` untouched across all vendors.
- **US4. Lazily create the side chat on the first real message.** After reading the greeting, the user types a question (or attaches a file) and presses Send. Only then does the client send one idempotent `POST /api/pms/:pmId/side-chats` request with `clientId`, `initialText`, and uploaded `attachmentIds`. The ledger atomically creates the read-only `side_chat` Worker, derives its title from the first message, and enqueues turn 1. The right panel transitions seamlessly from `side_chat_draft` to `#/w/<conversationId>`, keeping the greeting at the top of the thread above the user's first bubble with no jarring disappearance and preserving the return target.
- **US5. Return to the previous Worker or panel list instead of closing the whole right panel.** Suppose the user was reading Worker `#42` (or browsing `Active` or `Completed`) when they opened the side chat. Clicking `←` Back in the side-chat header, or finishing the side chat, returns the right panel directly to Worker `#42` (or to `Active` / `Completed` if no Worker detail was open) and keeps `WorkPanel` open. Clicking the distinct far-right **`Hide work panel`** (`X`) button collapses `WorkPanel` back to the main conversation.
- **US6. Choose clearly between sending to PM and closing inline, and quick-close from the list.** Inside an active created side chat, a single compact action strip right under the header places **`Send to PM`** and **`Close without sending`** side by side with plain copy. Clicking **`Send to PM`** expands an inline return editor directly inside the right side-chat pane below the action bar (zero dimmed scrim, zero centered modal dialog) with an editable summary, a **`Close side chat after sending`** switch (default on), **`Cancel`**, and a matching primary button (**`Send to PM & close`** when on, **`Send to PM`** when off). While editing the summary, the user can still scroll the side-chat messages below and read the main conversation on the left uninterrupted. When the user sees an unneeded open side chat in `Active -> Side chats`, they click the inline **`Close side chat`** button directly on that list row (always visible on both mouse and touch) and close it in place without opening it first.

### 2. Current state and history

#### Original structure and history

PR #541 (`461d110a`) built the backend foundation for Project Manager side chats by extending `Worker` with `WorkerKind = "task" | "side_chat"`, adding `worker_side_chats` and `worker_side_chat_returns` in migration `0063`, sharing read-only OS sandboxes and `pm-context-snapshot.ts` across all eight vendors, and reusing `WorkPanel` and `WorkerConversation`.

That backend architecture holds up cleanly, including read-only isolation, `hub` allowlists, retention bounds, and prompt-cache separation. However, PR #541 treated the web entry and navigation as a thin wrapper around existing task-Worker primitives, which created five structural UX defects even though the code looked concise:

1. **Eager creation on click.** `SideChatHeaderButton` triggers `start(false)` (`src/web/components/Conversation.tsx:185`), which immediately posts `POST /api/pms/:id/side-chats` with empty `initialText` (`src/web/use-side-chat.ts:24-35`), writing four SQLite rows before the user sends a single character.
2. **Mystery icon trigger.** `SideChatHeaderButton` renders only a generic `MessageSquare` inside `size="icon-sm"` (`src/web/components/SideChatTriggers.tsx:19-22`) with a browser-native `title="New side chat"`. On first glance (and on all touch screens), users have no visible label indicating what it is.
3. **Blank empty state.** Newly opened side chats render `EmptyConversation` (`src/web/components/MessageList.tsx:194`, `src/web/components/Messages.tsx:867-876`), displaying only a giant avatar and `No messages yet`.
4. **Stateless exit route.** `workPanelExitsOf` hardcodes `{ close: conversation, back: conversation }` for every `worker` view (`src/web/side-panel.ts:39-41`). `WorkerWorkPanel` (`src/web/components/WorkPanelShell.tsx:258-266`) never remembers the Worker detail or tab the user came from, `mobileBack` returns straight to main chat while clearing `drawerOpen` (`src/web/App.tsx:220-238`), and ending a side chat never navigates back.
5. **Split and hidden closing controls.** `Send to PM` sits alone in the header (`src/web/components/WorkPanelShell.tsx:115`), `End side chat` is buried inside the `⋯` popover (`src/web/components/WorkerDetail.tsx:200-211`), the header `X` hides the panel without closing the side chat (`src/web/components/WorkPanel.tsx:100-110`), and `ActiveTab` rows under `Side chats` provide no inline close button (`src/web/components/ActiveTab.tsx:134-154`).

#### Core concepts

| State or fact | Storage and owner | Write authority | Duplicated facts or missing concept |
| --- | --- | --- | --- |
| Uncreated side-chat draft view | Client-only React state scoped by `(deviceKey, pmId, pmConversationId)` in `src/web/side-chat-draft.ts` | `useSideChatDraft` | Previously missing; clicking entry jumped straight to persisted SQLite `workers` rows. |
| Side-chat draft composer text and staged files | `DraftSlot` and `StagedFiles` under dedicated key `side-chat-draft:<deviceKey>:<pmId>` | `useDraftStore`, `useStagingStore` | Previously absent; no draft existed before creation. |
| Side-chat return target | Client-only `WorkPanelReturnTarget` captured on entry (`draft.returnTarget` and bounded history of panel visits) | `src/web/side-chat-draft.ts`, `src/web/side-panel.ts` | Previously missing; `workPanelExitsOf` always collapsed back to `#/c/<id>`. |
| Client-rendered PM intro message | Pure string from `buildSideChatIntroMessage(pmName)` rendered by `SideChatIntroMessage` | `src/shared/side-chat.ts`, `src/web/components/SideChatDraftPane.tsx` | Previously missing; blank `EmptyConversation` gave zero orientation. |
| Persisted side-chat session | SQLite `conversations(worker)`, `workers`, `worker_side_chats`, `agent_sessions` | `src/daemon/ledger/workers/side-chat.ts` | Unchanged; created lazily only when the user submits message 1 (or moves a non-empty busy draft). |

Existing concepts and containers with the same lifecycle:

- **`WorkPanelContent` in `src/web/side-panel.ts`**: Owns what renders inside the single right-hand `WorkPanel` sheet (`tab`, `info`, `worker`). Adding `side_chat_draft` keeps one right-panel state machine and one sheet container.
- **`DraftComposer`, `useDraftStore`, and `useStagingStore` (`src/web/upload.ts`, `src/web/components/Composer.tsx`)**: Own composer draft text, attachment staging, and bottom alignment (`composer-dock` / `machine:composer-row`).
- **`AgentHead` and `MessageList` (`src/web/components/Messages.tsx`, `src/web/components/MessageList.tsx`)**: Own agent message presentation so the client-rendered PM greeting matches real PM turns visually without touching SQLite or LLM prompts.
- **`CompletedItemRow` split-row pattern (`src/web/components/CompletedTab.tsx:87-126`)**: Establishes how a `WorkPanel` list row pairs a primary clickable trigger with a sibling right-side interactive control without nested `<button>` elements.

#### Verified evidence

1. `[Measured]` `src/web/components/SideChatTriggers.tsx:18-23` renders `<Button variant="ghost" size="icon-sm" aria-label="New side chat" title="New side chat">` with `<MessageSquare className="size-4" />` and no visible text label. Verified by direct source read.
2. `[Measured]` `src/web/components/Conversation.tsx:185` calls `onStartSideChat={() => void start(false)}` and `src/web/use-side-chat.ts:24-35` sends `client.startSideChat(pmId, { clientId: id, initialText: "", attachmentIds: [] })` immediately on click. Verified by direct source read.
3. `[Measured]` `src/daemon/ledger/workers/side-chat.ts:74-85` inserts `conversations`, `workers`, `worker_side_chats`, and `agent_sessions` rows even when `initialText` is empty and `attachments` is empty. Verified by direct source read.
4. `[Measured]` `src/web/components/MessageList.tsx:194` and `src/web/components/Messages.tsx:867-876` render `EmptyConversation` (`No messages yet`) whenever `items.length === 0`. Verified by direct source read.
5. `[Measured]` `src/web/side-panel.ts:39-41` hardcodes `if (content.kind === "worker") return { close: conversation, back: conversation };` and `src/web/components/WorkPanelShell.tsx:258-266` never tracks the prior Worker or tab view. Verified by direct source read.
6. `[Measured]` `src/web/components/WorkPanelShell.tsx:115` mounts `<ReturnToPmAction>` alone in the detail header while `src/web/components/WorkerDetail.tsx:200-211` hides `End side chat` inside the `⋯` popover. Verified by direct source read.
7. `[Measured]` `src/web/components/ActiveTab.tsx:134-154` renders each `Side chats` row as a single open button with no quick-close control. Verified by direct source read.
8. `[Measured]` `src/web/ui/ui-standard.test.tsx:313-317` forbids `group-hover:opacity`, `group-hover:visible`, and `opacity-0` across web components, so quick-close controls and tooltips must never rely on CSS opacity hiding. Verified by direct source read.
9. `[Measured]` `src/code-hygiene.baseline.json:14,36,40` freezes `src/web/shell-model.ts#useShellModel` at 474 lines, `src/web/components/Composer.tsx#Composer` at 315 lines, and `src/web/selectors.ts` at 1237 lines, requiring new draft and return-target state to live in dedicated modules. Verified by direct source read.
10. `[Measured]` `src/daemon/prompt.ts:398-427` keeps `buildLaunchPrompt` (main PM) and `buildSideChatSystemPrompt` static; `src/daemon/ledger/pm-context-snapshot.ts:183-203` injects `buildSideChatPreamble` once on turn 1. Keeping the intro message strictly client-side yields a 0-byte diff to all prompt and preamble builders. Verified by direct source read.

### 3. Reference designs and approach comparison

#### Reference designs

1. **Slack Threads and Huddle/Canvas side pane** (<https://slack.com/help/articles/115000769927-Use-threads-to-organize-discussions>): Keeps side-pane entry clearly labeled, opens a lightweight client-side reply state without creating persisted thread state until the first message is sent, and offers an explicit "Also send to channel" choice when sharing back.
2. **Linear issue detail and side-panel navigation** (<https://linear.app/docs/conceptual/views>): Preserves the prior detail or list context when stepping into a secondary right-panel view so Back always restores where the user was working, distinct from dismissing the panel.
3. **Notion AI and Raycast AI side-pane chat** (<https://www.notion.com/help/guides/category/ai>): Displays an immediate assistant greeting inside an unpersisted draft thread explaining scope and capabilities before the first prompt is sent, creating a saved conversation only on first submission.

#### Candidate comparison

| Dimension | Candidate A (Recommended): Extend `WorkPanelContent` with client-only `side_chat_draft`, `WorkPanelReturnTarget`, client PM intro, unified `SideChatActionBar`, and Active list quick-close | Candidate B: Server-side `draft` status in `worker_side_chats` with periodic garbage collection | Candidate C: Separate floating drawer or modal outside `WorkPanel` | Candidate D (Day-1 rebuild): Multi-pane tabbed right-side workspace with arbitrary split stack |
| --- | --- | --- | --- | --- |
| Zero DB rows on curiosity click | Yes, guaranteed (0 HTTP calls, 0 SQLite writes until first send) | No (writes rows on click and relies on background GC; refresh leaves ghost drafts) | Yes | Yes |
| Prompt-cache safety | 0-byte change to main PM prompt, side-chat prompt, and fork preamble | Risk of persisting greeting in `messages` table and leaking into context snapshots | 0-byte change | 0-byte change |
| Preserves `machine:composer-row` and `WorkPanel` reuse | Yes, reuses one `WorkPanel` sheet and `composer-dock` (`<= 0.5px`) | Yes | No (breaks side-by-side composer alignment and duplicates mobile stack) | Rewrites `App.tsx`, `WorkPanel.tsx`, `resizable.tsx`, and mobile navigation |
| Return to prior Worker or list | Exact restoration via typed `WorkPanelReturnTarget` | Needs separate server navigation state | Modal dismiss hides context instead of integrating with Worker list | Works, but 5x scope |
| Code-hygiene and maintenance | High: isolated modules (`side-chat-draft.ts`, `SideChatDraftPane.tsx`, `SideChatActionBar.tsx`); 0 growth in baseline-capped functions | Adds migration, retention sweep, and race conditions on concurrent discard | Duplicates focus traps, `AccentScope`, and `FileDropZone` | Multi-thousand-line shell rewrite |

#### Extend existing concepts

Before proposing a separate panel or server draft table, we audited `WorkPanelContent` (`src/web/side-panel.ts:8-11`) and `WorkPanel` (`src/web/components/WorkPanel.tsx`). `WorkPanelContent` already models every view inside the right sheet (`tab`, `info`, `worker`) and `WorkPanelShell.tsx` already renders `AccentScope`, `FileDropZone`, `MessageList`, and `DraftComposer` with bottom-aligned `composer-dock`. Extending `WorkPanelContent` with `side_chat_draft` reuses the exact sheet, resize handle, mobile full-page layout, and `composer-dock` with zero parallel containers.

We reject Candidate B because writing empty draft rows into `workers` (`migrations/0004_workers.sql:45`) and `worker_side_chats` (`migrations/0063_worker_side_chats.sql:1`) directly violates the user's requirement that clicking without sending creates nothing and forces retention cleanup for phantom rows. We reject Candidate C because `docs/work-panel-design.md` and `docs/ui-standard.md` Section 7 (`machine:composer-row`) require side-by-side conversations to share one `WorkPanel` sheet and bottom composer dock. We reject Candidate D because `WorkPanel` already handles `Active`, `Completed`, `Info`, and `Worker` views cleanly; replacing the shell layout multiplies scope without solving any user pain point Candidate A leaves open.

#### Model boundaries

Every UX state is modeled as an explicit TypeScript variant instead of boolean flags or scattered conditionals:

| Boundary | Draft (`side_chat_draft`) | Active created (`side_chat`, `!ended`) | Ended (`side_chat`, `ended`) | Task Worker (`task`) |
| --- | --- | --- | --- | --- |
| Persistence | Client-only; 0 DB rows, 0 HTTP requests | Persisted in `workers` + `worker_side_chats` | Persisted, `status = 'ended'` | Persisted in `workers` |
| Intro message | `SideChatIntroMessage` rendered in stream | `SideChatIntroMessage` kept at top when `!hasMore` | `SideChatIntroMessage` kept at top when `!hasMore` and not purged | Never shown |
| Action bar | Hidden (nothing created yet) | `SideChatActionBar` (`Send to PM` + `Close without sending`) directly under detail header | Hidden (`Completed` status bar at bottom) | Never shown (`⋯` keeps task Worker `End`) |
| `⋯` menu | Hidden | Model, Duration, Access (`Read-only`), `Rename`, `Stop` (when running); no duplicate `End` | Model, Duration, Access (`Read-only`) | Model, Duration, Branch, `Stop`, `End` |
| Back (`←`) exit | Clears draft, navigates to `returnTarget` with `WorkPanel` open | Navigates to `returnTarget` (prior Worker, Info, or `Active`/`Completed` tab) with `WorkPanel` open | Navigates to `returnTarget` with `WorkPanel` open | Navigates to `Active`/`Completed` tab with `WorkPanel` open |
| `Hide work panel` (`X`) | Clears draft, collapses `WorkPanel` | Collapses `WorkPanel` (side chat stays open in `Active -> Side chats`) | Collapses `WorkPanel` | Collapses `WorkPanel` |
| Active list row | Not listed (does not exist) | Listed under `Side chats` with inline always-visible `Close side chat` button | Listed under `Completed` | Listed under `Workers` without quick-close |

#### Design red flags

Screening against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module.** Avoided by concentrating draft scoping, PM-switch and refresh isolation, return-target tracking, and lazy creation submission inside `src/web/side-chat-draft.ts`.
- **Information leakage.** Avoided by exposing typed `SideChatDraftView` and `WorkPanelReturnTarget` in `src/web/side-panel.ts` while keeping draft storage keys and return-target eviction internal to `src/web/side-chat-draft.ts`.
- **Temporal decomposition.** Avoided by grouping draft entry, message submission, return-target transfer, and exit resolution around the single side-chat session lifecycle.
- **Pass-through method.** Avoided by reusing existing `client.startSideChat`, `client.postEndWorker`, `client.draftSideChatSummary`, and `client.returnSideChat` directly.
- **Split ownership.** Avoided because `useSideChatDraft` is the sole owner of client-only draft state and `returnTargets`; `Conversation`, `WorkPanelShell`, and `App` read and invoke its explicit transitions.
- **Two ways to do one task.** Avoided by deleting the old eager `start(false)` header path, deleting the buried `End side chat` menu item inside `⋯`, and replacing header-only `ReturnToPmAction` with the single unified `SideChatActionBar`.
- **Importable internals.** Avoided by keeping return history and draft key formatting encapsulated behind exported functions.
- **Hand-synced list.** Avoided by deriving intro copy from one pure function `buildSideChatIntroMessage` in `src/shared/side-chat.ts` and reusing `SideChatIntroMessage` in both draft and created side-chat views.

#### Patch rationale

Candidate A is not a patch. It fixes the missing domain states (`side_chat_draft` and `WorkPanelReturnTarget`) at the type boundary of `WorkPanelContent`, deletes eager empty creation and split close controls, and keeps the proven PR #541 backend intact with zero schema churn.

### 4. Performance and bounds

Every cache, snapshot, and growing collection follows the four rules in `AGENTS.md`:

1. **Invalidation.** `SideChatDraftView` clears immediately on Back, `Hide work panel`, PM switch, device switch, or navigation to another Worker or Info page. Back consumes one visit at a time. Leaving the chain discards the abandoned visits. Return targets are checked on exit and fall back to the remembered tab if the Worker no longer exists. Failed lazy creation preserves the user's draft text and staged files so retrying reuses the same `clientId` without caching failure state.
2. **Upper bounds (`src/web/limits.ts`).**

| Constant | Value | One-month sizing rationale |
| --- | --- | --- |
| `MAX_SIDE_CHAT_RETURN_TARGETS` | `64` | Bounds the client-only return history across a month of browser sessions (at most 5 open side chats per PM; oldest entry evicted on insert beyond 64). |

Backend limits in `src/shared/limits.ts` (`MAX_OPEN_SIDE_CHATS_PER_PM = 5`, `SIDE_CHAT_RETURN_MAX_CHARS = 8_000`, `SIDE_CHAT_RETURN_MAX_BYTES = 32_768`, `SIDE_CHAT_MAX_RETURNS_PER_SESSION = 50`) remain unchanged.

3. **Stable front-end references.** Existing `WeakMap`-cached selectors in `src/web/side-chat-selectors.ts` (`partitionActiveWorkers`, `openSideChatsOfPm`) stay unchanged. New memoized props (`onOpenSideChatDraft`, `onCloseSideChat`, `sideChatDraft`) are stabilized with `useCallback` and `useMemo` so `src/web/streaming.test.tsx` keeps 0 rerenders in untouched panes during streaming and `src/web/selectors-cache.test.ts` preserves `===` references at one-month scale (300 Workers, 30,000 messages).
4. **Measured verification.** Implementation will run `src/web/selectors-cache.test.ts` and `src/web/streaming.test.tsx` to verify selector latency stays under 10 ms and background streaming triggers 0 rerenders.

### 5. Cross-vendor and cross-platform unification

- **All eight registered vendors (`src/shared/vendors.ts`).** `claude`, `codex`, `agy`, `pi`, `deepseek`, `cursor`, `opencode`, and `kimi` all share the exact same client-side draft view, client-rendered intro message, lazy `POST /api/pms/:pmId/side-chats` creation on turn 1, and read-only `Worker` runtime from PR #541. Zero vendor-specific branches exist in the UX layer.
- **Prompt-cache preservation (hard gate).** `buildLaunchPrompt` (main PM), `buildSideChatSystemPrompt`, and `buildSideChatPreamble` change by **0 bytes**. Because `SideChatIntroMessage` is never persisted to SQLite `messages` and never passed to any vendor driver, turn 1 and turn 2+ payloads sent to every vendor CLI are byte-for-byte identical to PR #541, preserving `TokenUsage.cacheRead` on both main PM and side-chat sessions.
- **All three platforms (macOS, Windows, Linux).** Read-only sandbox fail-closed checks (`checkReadonlyWorkerSandbox` via `src/daemon/platform/index.ts`) remain completely untouched and trigger on lazy creation when the user sends message 1.
- **Future vendor contract.** A future vendor implements only its standard `src/vendors/<vendor>/spec.ts`, `daemon.ts`, and `driver.ts`. Zero side-chat UX code is required per vendor.

### 6. Deletions

In the implementation PR, delete these superseded paths and doc text so old and new behavior never coexist:

- Delete `src/web/components/ReturnToPmDialog.tsx` completely (centered dimmed modal dialog for editing and sending side-chat summaries) along with the superseded `ReturnToPmDialog` assertions in `src/web/side-chat.acceptance.test.tsx`, replaced by the inline non-modal `SideChatReturnPanel` inside `src/web/components/SideChatActionBar.tsx`.
- Delete the icon-only mystery `SideChatHeaderButton` markup in `src/web/components/SideChatTriggers.tsx` (replaced by the labeled `Side chat` button with hover/focus tooltip).
- Delete eager empty creation (`start(false)` with empty `initialText: ""`) from `src/web/components/Conversation.tsx` and `src/web/use-side-chat.ts` (keep busy-composer non-empty draft handoff only, routed through the same non-empty validation and return-target capture).
- Delete the split header `ReturnToPmAction` slot in `src/web/components/WorkPanelShell.tsx` and the buried `End side chat` button inside the `⋯` popover in `src/web/components/WorkerDetail.tsx` (replaced by the unified `SideChatActionBar` and inline `SideChatReturnPanel`).
- Delete the superseded eager-creation and icon-only interaction bullets in `docs/pm-side-chat-design.md` (already updated in this planning commit).

### 7. Skeleton files

- `docs/pm-side-chat-ux-redesign.md`: Full UX redesign specification, user stories, candidate comparison, state machine, and verification plan.
- `docs/README.md`: Adds the index entry for `docs/pm-side-chat-ux-redesign.md`.
- `docs/pm-side-chat-design.md`: Updates superseded UX clauses to point to `docs/pm-side-chat-ux-redesign.md`.
- `docs/ui-standard.md`: Documents the no-centered-modal workbench rule, labeled `Side chat` header entry, draft pane with PM intro message, unified side-chat action bar with inline `Send to PM` panel, return-target navigation, and inline `Side chats` list close button.
- `src/shared/side-chat.ts`: Adds `buildSideChatIntroMessage` and `hasSideChatInitialInput` skeletons with explicit precondition and postcondition contracts.
- `src/web/limits.ts`: Adds `MAX_SIDE_CHAT_RETURN_TARGETS = 64`.
- `src/web/side-panel.ts`: Extends `WorkPanelContent` with `side_chat_draft`, defines `WorkPanelReturnTarget` and `SideChatDraftView`, and exports `captureSideChatReturnTarget` and `resolveSideChatExit` skeletons.
- `src/web/side-chat-draft.ts`: Exports scoped draft helpers (`activeSideChatDraftFor`, `sideChatDraftKey`, `createReturnTargetStore`, `submitSideChatDraft`) as compiling skeletons.
- `src/web/components/SideChatDraftPane.tsx`: Exports `SideChatIntroMessage` and `SideChatDraftPane` component skeletons.
- `src/web/components/SideChatActionBar.tsx`: Exports the unified `SideChatActionBar` (`Send to PM` and `Close without sending`) and inline non-modal `SideChatReturnPanel` component skeletons.
- `src/web/components/SideChatTriggers.tsx`: Extends `SideChatHeaderButtonProps` with optional `pmName`, `pmBusy`, and `active` fields while preserving compilation of existing callers.
- `src/web/components/ActiveTab.tsx`: Extends `ActiveTabProps` with optional `onCloseSideChat` and `closingSideChatIds` props.
- `src/daemon/ledger/workers/side-chat-ux.acceptance.test.ts`: Runnable Node acceptance tests using real SQLite and real Fastify routes for zero-row draft exit, lazy creation, refresh/PM/device isolation, return-target caps, prompt-cache zero pollution, and read-only boundaries.
- `src/web/side-chat-ux.acceptance.test.tsx`: Runnable jsdom acceptance tests for labeled header entry with hover tooltip, `SideChatDraftPane` and `SideChatIntroMessage`, return-target navigation, `SideChatActionBar` and inline `SideChatReturnPanel` (asserting zero `role="dialog"`), and `ActiveTab` inline quick-close.
- Run `pnpm test:side-chat-browser` with the test browser installed. The tests tap the switch edges at 390 x 844, check persisted return messages and Worker state, and trace two nested side chats back to the original Worker. Previewing a side-chat attachment and going back preserves the unsent text and PNG. When a side chat opens from the main conversation's PNG reader, the first Back restores the same image and the second restores the original Worker. For a PNG opened from a project subdirectory, the two Back actions restore the same image and its directory. Deleting the PNG during the side chat returns the user directly to that directory. The suite checks both origins before sending (zero creation requests) and after sending the first message (one request).

### 8. Verification plan

#### Acceptance scenarios

Every scenario states what happens first, what happens next, and what the user sees.

##### Mapping user quotes, user stories, and settled rules

- **U1. Entry button is self-explanatory before click at rest and on hover (User quote 1; US1).**
  - First: A PM with a connected project is actively running a turn (`pmBusy: true`).
  - Next: The user looks at the top-right of the conversation header, then hovers or focuses the side-chat entry button on desktop (and views it at `390x844` on touch).
  - User sees: The button visibly reads **`Side chat`** with a speech-bubble icon (and bare open count when open side chats exist) at rest on both desktop and mobile. Hovering or focusing on desktop reveals a single-line tooltip explaining that it opens a read-only copy of the PM without interrupting current work.
- **U2. Clicking entry enters draft without creating any backend row; exiting leaves zero rows (User quote 2, 5; US2).**
  - First: The database has zero `worker_side_chats` and zero `workers` rows for the PM.
  - Next: The user clicks **`Side chat`** in the header, views the right panel, and clicks Back (or hides the panel) without sending any message.
  - User sees: The right panel opens into `side_chat_draft` and then returns cleanly. Zero HTTP requests are sent to `POST /api/pms/:pmId/side-chats`, and SQLite contains 0 rows in `workers`, `worker_side_chats`, `conversations(kind = 'worker')`, and `agent_sessions(role = 'worker')`.
- **U3. PM intro message appears immediately on entry with zero prompt-cache pollution (User quote 5; US3; Category 8: Cross-vendor and prompt cache).**
  - First: The user clicks **`Side chat`** for PM `Lin`.
  - Next: The draft pane renders before any message is sent, and after message 1 is sent the created side chat opens. We also inspect `buildLaunchPrompt`, `buildSideChatSystemPrompt`, and `buildSideChatPreamble` across all 8 vendors.
  - User sees: Immediately on entry, the message stream shows `Lin`'s slime avatar and name with a clear Chinese greeting explaining what side chat is for, that chatting here does not interrupt the main PM, that creation happens only on first send, and how to send conclusions back or close. After sending turn 1, the greeting stays cleanly at the top when `!hasMore`, zero greeting rows exist in SQLite `messages`, and all LLM system prompts and preambles have a 0-byte diff.
- **U4. Sending the first message lazily creates the side chat and supports two consecutive turns (User quote 5; US4; Category 1: Two consecutive turns).**
  - First: The user is in `side_chat_draft` for PM `Lin`.
  - Next: The user enters a first question and clicks Send (hitting real `POST /api/pms/:pmId/side-chats` backed by SQLite), then sends a second follow-up message in the created side chat.
  - User sees: Blank whitespace cannot submit. Sending message 1 creates exactly one `side_chat` Worker with `readonly = 1`, `workspace = 'main'`, auto-derived title, and initial user message, transitions to `#/w/<conversationId>`, and preserves `returnTarget`. Turn 2 appends to the same session without re-injecting the preamble, keeping `TokenUsage.cacheRead` positive.
- **U5. Refresh and PM-switch isolation for uncreated drafts (Settled rule; Category 3: State or config change while queued).**
  - First: The user opens `side_chat_draft` on PM A (`pmId = 1`), optionally types unsent text, and either switches to PM B (`pmId = 2`), archives PM A, or refreshes the page.
  - Next: The UI evaluates `activeSideChatDraftFor` for PM B or remounts fresh on reload.
  - User sees: PM A's draft never bleeds into PM B's WorkPanel, refreshing clears ephemeral draft state without leaving any SQLite side-chat rows, and archiving PM A closes the draft cleanly.
- **U6. Returning or exiting from side chat restores the prior Worker detail or WorkPanel list instead of closing the whole panel (User quote 3; US5).**
  - First: Case A: The user is viewing task Worker `#42` in `WorkPanel` and clicks **`Side chat`**. Case B: The user is viewing the `Active` or `Completed` tab (or had `WorkPanel` closed) and clicks **`Side chat`**.
  - Next: In both draft state and created active side-chat state, the user clicks `←` Back, clicks **`Close without sending`**, or submits **`Send to PM & close`**. Separately, the user clicks the far-right **`Hide work panel`** (`X`) button.
  - User sees: In Case A, returning or closing the side chat navigates straight back to Worker `#42` with `WorkPanel` open. In Case B, returning or closing navigates to the `Active` or `Completed` list with `WorkPanel` open (never collapsing `WorkPanel`). Clicking **`Hide work panel`** (`X`) collapses `WorkPanel` without ending an open side chat.
- **U7. Unified `Send to PM` inline return panel and `Close without sending` controls plus one-click Active list quick-close (User quote 4; US6).**
  - First: A created side chat is open and listed under `Active -> Side chats`.
  - Next: Inside the side chat, the user inspects the action bar directly under the header, clicks **`Send to PM`** to expand the inline `SideChatReturnPanel` directly inside the right side-chat pane (verifying zero `role="dialog"` modal or scrim is rendered), edits the summary, toggles **`Close side chat after sending`** to verify the primary button label switches between **`Send to PM & close`** and **`Send to PM`**, checks `Cancel` collapses the inline panel, and tests **`Close without sending`**. Then from `Active -> Side chats`, the user clicks the inline **`Close side chat`** button on a second open side chat row without opening it.
  - User sees: **`Send to PM`** and **`Close without sending`** sit side by side with plain copy; expanding **`Send to PM`** keeps both the side-chat messages below and the main conversation on the left visible and scrollable with no centered modal dialog; `⋯` no longer hides `End side chat`; clicking the list row's **`Close side chat`** button immediately ends that side chat via `POST /api/conversations/:id/end` without navigating into it, moving it out of `Active` into `Completed`.
- **U8. Daemon restart mid-operation and stale cache reopen (Category 2: Restart mid-operation; Category 5: Stale cache reopen).**
  - First: A side chat is created on first send and either the daemon restarts mid-turn, or the user quick-closes a side chat from `Active` and reopens `Completed` while a stale `Completed` GET is held open.
  - Next: Startup runs `recoverAfterRestart()`, and the held `Completed` query resolves after the fresh invalidation.
  - User sees: Restart leaves zero phantom rows from uncreated drafts and recovers created side chats per PR #541 (`resumesAfterShutdown` is `false` for side-chat user turns, while queued `side_chat_returned` PM messages replay cleanly). Held stale `Completed` responses never overwrite the fresh mutation (`guardedQueryFn`).
- **U9. One-month scale bounds, malformed data resilience, and existing read-only security boundaries (Category 6: Large data volume; Category 7: Malformed or dirty data; Category 9: Cross-platform).**
  - First: Populate 300 finished Workers, 30,000 messages, 50,000 step logs, insert more than `MAX_SIDE_CHAT_RETURN_TARGETS` return targets, and test a stale/deleted return-target Worker ID, blank or over-limit summaries, and `osSandboxed: false` / `readonlyKernelSandboxed: false` across `darwin`, `linux`, and `win32`.
  - Next: Resolve exits, run selectors, and attempt lazy creation under failed sandbox checks or write `hub` commands.
  - User sees: Return-target store stays capped at `MAX_SIDE_CHAT_RETURN_TARGETS` (64), deleted target Workers fall back cleanly to the `Active` tab without crashing, selectors preserve `===` references under 10 ms, and existing OS read-only fail-closed checks and `SIDE_CHAT_HUB_COMMANDS` write blocks hold identically on macOS, Linux, and Windows.
- **U10. Responsive layouts, touch mobile, Feishu, `hub` CLI, and multi-computer mesh (Category 10: Cross-entry-point and layout).**
  - First: Render wide desktop (`1440x900`), narrow desktop (`18rem` WorkPanel), and touch mobile (`390x844`), plus remote device route `#/d/<deviceId>/...`.
  - Next: Verify header button legibility, composer alignment (`machine:composer-row <= 0.5px`), zero horizontal overflow, `>= 44px` tap targets on mobile (including list quick-close), and remote device scoping for `side_chat_draft`.
  - User sees: Wide and narrow desktop keep main and side-chat composers aligned within `0.5px`, `390x844` has zero horizontal overflow and always-accessible tap targets without hover gating, Feishu and `hub` CLI behavior stays unchanged (zero draft traffic ever leaves the browser), and switching remote computers isolates drafts by `deviceKey`.

##### Matching `REVIEW.md` rules from `origin/main:REVIEW.md` (Category 4: Existing rules and boundaries)

Every rule in `origin/main:REVIEW.md` whose `Trigger:` matches a path this plan touches:

1. **Growing data has a cap in limits.ts** (`src/web/limits.ts`, `src/web/side-chat-draft.ts`): `MAX_SIDE_CHAT_RETURN_TARGETS = 64` lives in `src/web/limits.ts` (web-only UI cap) and bounds the in-memory return history.
2. **Front-end selectors return stable references** (`src/web/App.tsx`, `src/web/shell-model.ts`, `src/web/side-chat-selectors.ts`, `src/web/side-chat-draft.ts`): Existing `WeakMap` selectors remain intact; new callbacks and memoized slots preserve child `memo` boundaries (`src/web/streaming.test.tsx` asserts 0 rerenders on background pulses).
3. **Stale in-flight queries never overwrite fresh mutations** (`src/web/**`): Quick-closing a side chat from `Active` invalidates `Completed` through the existing `guardedQueryFn` / `queryGenerationOf` pipeline.
4. **Interface changes come with a real-browser render** (`src/web/components/**`, `src/web/styles.css`): Planning delivers 7 headless Chromium 2x prototypes under `/tmp/side-chat-ux/proto/` covering wide desktop, hover, draft, active actions, back-to-worker, list quick-close, and `390x844` mobile; implementation verifies live Playwright flows and `pnpm ui:polish`.
5. **A rewrite keeps what the old code guaranteed** (`src/web/**`): Busy-composer draft handoff (`Move draft to side chat`), summary validation and `clientId` deduplication (moved intact from the deleted `ReturnToPmDialog` into inline `SideChatReturnPanel`), `ThreadCard` rendering, task-Worker `⋯` menu (`Stop`, `End`), and `rounded-sm` user bubbles all stay intact and guarded by tests.
6. **Tests wait for events, not for time** (`**/*.test.ts`, `**/*.test.tsx`): Acceptance tests await DOM/state assertions and HTTP promises, never fixed sleeps or wall-clock durations.
7. **Planned acceptance scenarios cover every requirement and pass real tests** (`**`): All five user pain points, six user stories, ten categories, matching `REVIEW.md` rules, real-fixture failing baseline, and prompt-cache zero-pollution checks are covered.
8. **A result is matched to its request by an id both carry** (`src/web/**`): Lazy first-message creation and inline `SideChatReturnPanel` submission both reuse a client-generated `clientId` echoed and deduplicated by SQLite `UNIQUE` constraints.

#### Real-environment acceptance plan

- **Web flows (local isolated Bellwood + Playwright):** Run an isolated temporary `AGENT_HUB_HOME` daemon with Playwright capturing start-to-finish screenshot sequences or H.264 MP4 recordings for U1, U2, U3, U4, U5, U6, U7, U8 (stale Completed hold), and U10 (`1440x900`, narrow desktop, and `390x844` touch plus `pnpm ui:polish shots` verifying `machine:composer-row <= 0.5px`, `machine:box-in-box = 0`, `machine:thick-line = 0`, `machine:ragged-edge = 0`). Web-only flows never claim `not verified`.
- **Real CLI and prompt-cache preservation (hard gate):** Because this redesign changes 0 bytes of `buildLaunchPrompt`, `buildSideChatSystemPrompt`, `buildSideChatPreamble`, tools, or MCP definitions, implementation will still verify a real 2-turn side chat against locally available real vendor CLIs with isolated config to confirm lazy turn-1 creation and positive turn-2 `TokenUsage.cacheRead` (and record `not verified` with reason only for vendors unavailable on both local machine and resident testbed).
- **Feishu and multi-computer mesh:** Run U10 multi-computer route scoping locally or on the resident testbed; record `not verified` with reason only if a second computer is unavailable.

#### Commands and visual checks

- Planning baseline commands:
  - `pnpm typecheck`
  - `pnpm lint`
  - `pnpm exec vitest run src/docs-guard.test.ts src/code-hygiene.test.ts src/web/web-guard.test.ts src/web/ui/ui-standard.test.tsx src/web/side-panel.test.ts src/shared/side-chat.test.ts src/daemon/ledger/workers/side-chat.acceptance.test.ts src/web/side-chat.acceptance.test.tsx`
  - `pnpm exec vitest run src/daemon/ledger/workers/side-chat-ux.acceptance.test.ts src/web/side-chat-ux.acceptance.test.tsx` (records pre-implementation failing baseline for new UX assertions and passing baseline for unchanged regression rules)
- Implementation gate commands:
  - `pnpm lint`
  - `pnpm typecheck`
  - `pnpm test:related`
  - `pnpm verify`
  - `pnpm ui:polish shots`
- 2x Chromium prototype screenshots (rendered and visually inspected in `/tmp/side-chat-ux/proto/`):
  - `01-header-entry-rest.png`: Main PM busy, top-right labeled `Side chat` button at rest beside `WorkPanelToggle`.
  - `02-header-entry-hover.png`: Top-right `Side chat` button hovered with concise single-line tooltip explaining read-only non-interrupting side chat.
  - `03-draft-with-pm-intro.png`: Uncreated `side_chat_draft` pane showing `←` Back, `Hide work panel` (`X`), side-chat PM slime avatar and Chinese intro greeting, zero action bar, and bottom-aligned composer.
  - `04-active-side-chat-actions.png`: Active created side chat after turn 1 showing intro message continuity, user bubble, PM reply, unified `Send to PM` and `Close without sending` action strip directly below the header, and bottom-aligned composer.
  - `05-back-to-worker-panel.png`: Right panel after clicking Back or closing side chat, restored directly to the previous Worker detail page with `WorkPanel` still open.
  - `06-list-quick-close.png`: `Active` tab showing `Side chats` rows with inline always-visible `Close side chat` button aligned cleanly with `Workers` rows below.
  - `07-mobile-390x844.png`: Touch mobile `390x844` PM conversation showing readable `Side chat` entry, `>= 44px` tap targets, and zero horizontal overflow.
  - `08-mobile-active-side-chat-390x844.png`: Touch mobile `390x844` active side chat showing `←` Back, unified `Send to PM` and `Close without sending` action strip, PM intro continuity, `>= 16px` composer input, and zero horizontal overflow.
  - `09-return-to-pm-dialog.png`: Desktop (`1440x900`) inline `Send to PM` return panel expanded inside the right side-chat pane below the action bar (zero modal dialog, zero scrim), showing editable summary, `Close side chat after sending` switch, `Cancel`, `Send to PM & close`, scrollable side-chat messages below, unobscured main conversation on the left, and bottom-aligned composers (`0.00px` delta).
  - `10-mobile-inline-return-390x844.png`: Touch mobile (`390x844`) inline `Send to PM` return panel expanded inside the full-page side-chat view with `>= 16px` editable summary, `Close side chat after sending` switch, `Cancel`, `Send to PM & close`, visible side-chat messages below, and zero horizontal overflow.
