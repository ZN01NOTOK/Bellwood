# Turn progress and live status below reply text

> Snapshot: 2026-11-30 (commit `20c3f373`)

## Plan review and decisions

### Files to review

- [Design](turn-progress-below-text-design.md): First-principles audit of single-turn reading order across PM, Worker, and Router surfaces, structural approach comparison, model boundaries, `REVIEW.md` rule mapping, and verification plan.
- [UI standard](ui-standard.md): Updates Section 17 (`Message stream`) to place `TurnProgress` directly below the reply body and align PM, Worker, and Router single-turn reading order.
- [Documentation index](README.md): Indexes this design document under Standards.
- [Turn progress model](../src/web/turn-progress.ts): Adds the `TurnProgressInput` and `TurnProgressView` discriminated union plus the compiling skeleton for `resolveTurnProgressView`.
- [Turn progress component](../src/web/components/TurnProgress.tsx): Extends `TurnProgressProps` with the optional `running` flag while leaving current runtime behavior intact for the pre-implementation baseline.
- [Acceptance tests](../src/web/turn-progress-placement.test.tsx): Runnable acceptance and regression test suite using real components and test fixtures covering below-text ordering, interleaved multi-segment turns, ended collapse and expansion, error and rate-limit states, `resolveTurnProgressView` contracts, and unchanged-rule regressions.

### Project Manager plan review

Verify four checks before implementation begins:

1. The design questions the existing top-slot structure from first principles and identifies the root cause of layout jump and split running/ended ownership.
2. Every quoted user sentence in Section 1 maps to concrete acceptance scenarios in Section 8.
3. Section 3 compares three structurally distinct candidates (stacked below-body slot, merged single footer bar, and chronological interleaved timeline), cites source lines for rejecting parallel structures, and defines explicit `TurnProgressView` type boundaries.
4. Section 8 covers every applicable verification category, explains each omission in one sentence, and backs every scenario with runnable tests using real fixtures and zero dummy empty casts.

### Decisions needed

One user-visible layout decision needs user approval with the attached 2x before/after prototype screenshots:

1. **Completed turn bottom metadata stacking (Recommended: Candidate A, stacked below-body slot).**
   - **Recommended (Candidate A):** Keep one `TurnProgress` block directly below the reply body in both running and ended states, with `[Copy] HH:MM` stacked directly underneath it in a tight `gap-1` bottom metadata group (`AgentHead` -> reply prose -> `TurnProgress` -> `[Copy] HH:MM`).
     - Running: checklist rows + live action line sit at the bottom frontier; expanding active tool logs opens downward.
     - Ended: `Worked for 2m 41s >` stays at the left baseline (`x = 0`) with zero horizontal jump on turn completion; expanding opens the checklist downward without shifting reply text; `[Copy]` and `Worked for` keep separate `44px` touch rows on `390px` screens.
     - Matches `RouterTurnRow`'s existing top-to-bottom order (`AgentHead` -> destinations and reply -> status or error -> `[Copy] HH:MM`).
   - **Alternative (Candidate B):** Merge `Worked for 2m 41s >` and `[Copy] HH:MM` onto one horizontal footer line when the turn ends. Saves roughly `22px` of vertical height per finished turn, but mixes `13.5px` and `12px` controls on one row, couples `TurnProgress` to copy and timestamp state, and risks touch-target crowding at `390px`.
   - **Prototype evidence:** 2x before/after screenshots covering pure thinking with no text, text plus running checklist, multi-segment text interleaved with tools, ended collapsed, ended expanded with hover and focus, error and interrupted states, rate-limited status and usage popover, and `390x844` touch mobile are delivered in the Worker report `文件` list.

## For Workers and reviewers

### 1. User goal

> 这个图以及你的状态画在文字下面比较好
>
> 这两个需求还是走完整流程

Place a turn's step progress checklist and live agent status below the reply text instead of above it. Preserve clean reading order and consistent single-turn behavior across no-text thinking, streaming, interleaved multi-segment text and tools, ended collapse and expansion, error or rate-limit interruptions, and PM, Worker, and Router conversations.

### 2. Current state and history

#### Original structure and history

| Change | Original premise and what broke it |
| --- | --- |
| Pre-#441 (`src/web/components/Messages.tsx` before `25fa8da4`) | `TurnView` rendered two separate `WorkLine` elements: ended `Worked for` above `turn.parts`, and running `status` below `turn.parts` and `liveText`. Splitting running and ended states into opposite ends of a turn caused the status indicator to teleport from bottom to top when a turn finished. |
| `#441` (`25fa8da4`, `docs/progress-checklist-design.md`) | Introduced vendor progress checklists and consolidated running and ended states into one `TurnProgress` block. To remove the duplicate status row (`上面和下面怎么都有`), `#441` deleted the bottom running `WorkLine` and put both the checklist and live status into the old top `Worked for` slot above `turn.parts` (`Messages.tsx:274-283`, `TurnProgress.tsx:15`). |
| `#453` (`265f82e4`) | Added per-turn checklist scoping and mid-turn `pm.wakeup` system notices inside `turn.parts`. When an agent outputs prose, reads a mid-turn wakeup, and updates its checklist, the user must scan upward past the prose and wakeup to find the live status. |
| `#449` (`08ee5151`) | Extracted `RouterTurnRow` (`src/web/components/RouterTurnRow.tsx:130-185`), which placed `AgentHead` -> `destinations` -> `Markdown` reply -> `Working...` or failure -> `[Copy] HH:MM`. Router therefore already puts live status and failure below reply text, diverging from PM and Worker turns. |
| `#480` (`194a9314`) | Added `TurnSummary` (`turnId`, `durationMs`) and `showDuration={tracked}` (`Messages.tsx:263-283`, `TurnProgress.tsx:175,201-203`). Every tracked turn now renders `Worked for Xs` even with zero tools, making top-slot displacement visible on every reply and introducing two edge-case bugs in the duplicated running/ended conditions. |

Putting `TurnProgress` above `turn.parts` causes the layout defect even though the component code looks clean:

1. **Backwards reading order:** Users read an agent's reply from top to bottom under its avatar. Placing a multi-row checklist above the prose forces the eye to skip operational scaffolding before reaching the answer (visible in `/tmp/turn-status-below-text/user-screenshot.png`).
2. **Vertical jump while reading:** Every time a checklist grows from 1 to 4 rows, a user expands live tool logs, or the turn finishes and collapses the checklist into one `Worked for` line, the reply text underneath teleports vertically.
3. **Cross-surface inconsistency:** `RouterTurnRow` renders live status and failure below reply text, whereas `TurnView` (used by PM and Worker conversations) renders `TurnProgress` above reply text.

#### Core concepts

| Concept or container | Current owner and lifecycle | Writers and readers | Structural issues |
| --- | --- | --- | --- |
| `TurnItem` (`work`, `checklists`, `parts`, `turnId`, `durationMs`) | `groupMessages` in `src/web/selectors.ts:745-952`; one item per model turn. | Read by `MessageList.tsx:34-50` and `TurnView` in `Messages.tsx:240-324`. | Clean single-turn grouping; no structural defect in `groupMessages`. |
| `TurnProgressModel` (`steps`, `unassigned`) | `turnProgress` in `src/web/turn-progress.ts:41-49`; `WeakMap`-cached by first message. | Read by `TurnView` (`Messages.tsx:269`) and passed to `TurnProgress`. | Clean pure attribution model; missing a unified `TurnProgressView` render-state resolver. |
| `TurnView` (PM and Worker conversations) | `src/web/components/Messages.tsx:240-324`; renders `AgentHead`, `TurnProgress`, `turn.parts`, `liveText`, and ended footer. | Used by `MessageList.tsx:38,211` for both `Conversation.tsx:180` and `WorkerConversation.tsx:218`. | Renders `TurnProgress` above `turn.parts` and `liveText`; duplicates running/ended gating with `TurnProgress.tsx`. |
| `TurnProgress` | `src/web/components/TurnProgress.tsx:169-222`; owns running checklist + action line and ended `Worked for` disclosure. | Mounted only by `TurnView` (`Messages.tsx:275`). | Re-derives running mode (`workedForMs === null || status !== null`); emits an empty `<div data-turn-progress="running">` when `workedForMs === null && status === null && !hasSteps`. |
| `RouterTurnRow` (Router page and top-bar popover) | `src/web/components/RouterTurnRow.tsx:84-204`; renders `AgentHead`, `destinations`, `Markdown` reply, `Working...`, failure, and `[Copy] HH:MM`. | Used by `RouterStream.tsx:690` and `RouterTopBarPopover.tsx:72`. | Already puts status and errors below reply text and above `[Copy] HH:MM`. |
| `ForwardReply` (forwarded PM reply in Router) | `src/web/components/ForwardReply.tsx:14-62`; renders `AgentHead`, then `Working...`, `AgentText` + `[Copy] HH:MM`, or error/`Stopped`. | Used by `RouterTurnRow.tsx:190`. | Matches below-body order, but `ForwardReply.tsx:32` omits `working={state.kind === "waiting"}` on `AgentHead`, so the forwarded PM avatar does not animate while waiting. |
| `WorkerFailureStrip` | `src/web/components/WorkerConversation.tsx:34-51,191-194`; passed as `MessageList` `footer`. | Rendered at `MessageList.tsx:214` below all turns. | Already sits below the last turn; placing `TurnProgress` below text keeps progress directly above the failure strip. |

#### Verified evidence

1. `[Measured]` `src/web/components/Messages.tsx:272-303` renders `<TurnProgress>` immediately after `<AgentHead>` and before `turn.parts.map(...)` and `liveText`. Confirmed by reading `Messages.tsx` and checking `/tmp/turn-status-below-text/user-screenshot.png`, where the checklist sits directly under the PM avatar above reply text.
2. `[Measured]` `src/web/components/TurnProgress.tsx:15` states `// Invariant: a turn shows exactly one progress block, in the slot above its reply text, and only one elapsed time.` Confirmed via `read_file`.
3. `[Measured]` `src/web/components/Messages.tsx:274` gates `<TurnProgress>` with `{(!running || status != null || (tracked && liveText === ""))}`. When a tracked running turn has checklist steps, non-empty `liveText`, and a momentary `status === null` (for example after reconnect before `session.status` arrives), `Messages.tsx` hides the checklist. Conversely, when `running && status === null && tracked && liveText === ""` and `progress.steps` is empty, `TurnProgress.tsx:177-198` renders an empty `<div className="flex flex-col" data-turn-progress="running" />`, adding a phantom `10px` flex gap. Confirmed by inspecting `Messages.tsx:263-283` and `TurnProgress.tsx:175-199`.
4. `[Measured]` `src/web/components/RouterTurnRow.tsx:130-185` already renders `AgentHead`, `destinations`, `showReply` Markdown, `isRunning` `StatusShimmer`, `isFailed` error and `Retry`, and finally `[Copy] HH:MM` in that exact order. Confirmed via `read_file`.
5. `[Measured]` `src/web/components/ForwardReply.tsx:32` renders `<AgentHead identity={identity} onClick={...} />` without `working={state.kind === "waiting"}`, unlike `TurnView` (`Messages.tsx:272`) and `RouterTurnRow` (`RouterTurnRow.tsx:130`). Confirmed via `read_file`.
6. `[Measured]` `git grep` across `src/web/` and `test/` found only two existing test files asserting the old above-text DOM order: `src/web/components/TurnProgress.test.tsx:157,160-177` and `src/web/agent-status.test.tsx:96,115-122`. All other tests assert single-block presence, timer behavior, or expansion below `Worked for`.
7. `[Measured]` `src/web/components/AgentStatus.tsx:13-17,33-59` renders `Usage limit reached, resets HH:MM` (without shimmer or `ActionElapsed`) when `isWaitingForQuota(session)` is true, and `<RetryNotice>` when `session.apiRetry` is present. Both flow into `TurnProgress` via `status`, so moving `TurnProgress` below reply text moves API retry and rate-limit indicators below reply text automatically.

### 3. Reference designs and approach comparison

#### Reference designs

1. **VS Code Chat progress and response parts** (`https://code.visualstudio.com/api/extension-guides/ai/chat`): Places the agent header at the top of the response, streams readable Markdown immediately below it, and anchors active progress and collapsible step logs below the narrative so already-read text stays stationary.
2. **Vercel AI SDK UI tool-part chat stream** (`https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-tool-usage`): Renders assistant text parts directly beneath the speaker label and appends ongoing tool execution states at the live bottom frontier of the turn above the composer.
3. **Radix Collapsible disclosure** (`https://www.radix-ui.com/primitives/docs/components/collapsible`): Keeps one disclosure trigger at a fixed anchor whose content expands downward below the trigger without displacing preceding prose.

#### Candidate designs

| Criterion | Candidate A: Stacked below-body `TurnProgress` slot with `TurnProgressView` union (Recommended, day-one design) | Candidate B: Merged bottom footer row when ended (`[Copy] HH:MM` + `Worked for` inline) | Candidate C: Chronological interleaved timeline (`Text 1` -> `Tools 1` -> `Text 2` -> `Tools 2` -> `Checklist`) |
| --- | --- | --- | --- |
| Turn structure | `AgentHead` -> `turn.parts` + `liveText` -> bottom group (`TurnProgress` + ended `[Copy] HH:MM` with `gap-1`). | Running uses stacked below-body `TurnProgress`; ended merges `Worked for` and `[Copy] HH:MM` on one horizontal row, expanding checklist below. | Replaces `TurnItem` (`work`, `checklists`, `parts`) with interleaved `text` and `tool_group` segments plus a bottom checklist. |
| Reading stability | Reply prose never shifts when checklist rows grow, active tools expand, turn ends, or `Worked for` expands. | Prose stays stable, but `Worked for` shifts horizontally if placed after `[Copy] HH:MM` when the turn ends. | Interleaved tool rows fragment multi-step answers and push later paragraphs down when expanded. |
| Single-turn consistency | Exact match across PM, Worker, and Router (`AgentHead` -> body -> status/progress -> `[Copy] HH:MM`). | Diverges from `RouterTurnRow` and changes layout when `lastText` is absent (tool-only turns). | Breaks the user-settled rule of one progress block per turn (`docs/progress-checklist-design.md:32`) and splits step-attributed tools across paragraphs. |
| Touch and type hygiene | Keeps `text-minor` (`13.5px`) on `TurnProgress` and `text-xs` (`12px`) on `[Copy] HH:MM` on separate rows with safe `44px` touch targets at `390px`. | Mixes `13.5px` and `12px` controls on one row and risks `44px` `.touch-target` overlap at `390px`. | Adds multiple collapsible touch targets inside one turn. |
| Code ownership | Extends existing `src/web/turn-progress.ts` and `TurnProgress.tsx`; deletes scattered conditionals in `Messages.tsx` and `TurnProgress.tsx`. | Couples `TurnProgress` to `CopyButton` and `lastText.createdAt`, or splits `Collapsible` across two components. | Requires rewriting `groupMessages`, `turnProgress` attribution, virtualizer row keys, and checklist retention coupling. |

**Recommendation:** Choose **Candidate A**. It is the day-one architecture we would build from scratch: one speaker header, one continuous reply body, one `TurnProgress` block below the body (resolved through one pure `TurnProgressView` discriminated union), and one compact footer row underneath.

#### Extend existing concepts

This design extends `src/web/turn-progress.ts` (`TurnProgressModel` + `turnProgress`) and the existing `TurnProgress` component rather than introducing a second status bar or parallel turn container. Candidate C (a parallel interleaved `TurnSegment[]` model) is rejected because `src/web/turn-progress.ts:26-37` attributes every tool row in a turn to a single evolving checklist snapshot across the whole turn; splitting `work` between paragraphs breaks step-level process grouping and violates the one-progress-block-per-turn invariant in `docs/ui-standard.md:301`. Candidate B is rejected because `src/web/components/TurnProgress.tsx:206-220` encapsulates Radix `Collapsible` state for `Worked for`; merging `[Copy] HH:MM` into that row would either leak copy/timestamp props into `TurnProgress` or split the collapsible root across `Messages.tsx`.

#### Model boundaries

`src/web/turn-progress.ts` defines the four mutually exclusive states of a turn's progress block as a discriminated union:

```ts
export type TurnProgressView =
  | { kind: "hidden" }
  | {
      kind: "running";
      steps: readonly ChecklistStepView[] | null;
      activeProcess: readonly Message[];
      hasStatus: boolean;
    }
  | { kind: "ended_summary"; workedForMs: number }
  | {
      kind: "ended_expandable";
      workedForMs: number;
      steps: readonly ChecklistStepView[] | null;
      unassigned: readonly Message[];
    };
```

- `resolveTurnProgressView(input: TurnProgressInput): TurnProgressView` is the single owner of visibility and mode selection.
- `TurnView` computes `running` once and passes `{ progress, running, status, stepStartedAt, workedForMs, showDuration, onOpenWorker }` to `TurnProgress` directly below `turn.parts` and `liveText`, eliminating the outer conditional in `Messages.tsx:274` and the duplicate running check in `TurnProgress.tsx:175`.
- Because `"hidden"` is an explicit variant, `TurnProgress` returns `null` when `running && !hasStatus && no steps` (eliminating the empty `<div data-turn-progress="running">` gap) and returns `"running"` whenever `running && hasSteps` even if `status` is temporarily `null` while `liveText` streams.
- Inside `TurnView`, `TurnProgress` and the ended `[Copy] HH:MM` footer sit inside a compact bottom container (`flex flex-col gap-1` when both exist, `gap-2.5` below the reply body), giving `10px` separation between prose and progress and avoiding the double-padded `18px` gap between `Worked for` and `CopyButton`.

#### Design red flags

Checked against `.agents/skills/architect/references/design-red-flags.md`:

- **Shallow module / Pass-through method:** Avoided. `resolveTurnProgressView` lives inside the existing `src/web/turn-progress.ts` module alongside `turnProgress` and owns the complete visibility and mode policy; no wrapper module is created.
- **Information leakage / Split ownership:** Avoided. `Messages.tsx` no longer duplicates `TurnProgress`'s visibility predicates (`(!running || status != null || (tracked && liveText === ""))`); `resolveTurnProgressView` is the single owner.
- **Temporal decomposition:** Avoided. Turn grouping (`selectors.ts`), progress model and view-state resolution (`turn-progress.ts`), and rendering (`TurnProgress.tsx`, `Messages.tsx`) stay grouped by domain knowledge.
- **Two ways to do one task:** Avoided. One `TurnProgress` component renders in one slot below the body for every turn state; the old above-text slot is deleted in the same PR.
- **Importable internals / Hand-synced list:** Avoided. Only public types and `resolveTurnProgressView` are exported; status labels and icons continue to derive from `CHECKLIST_WORK_STATUS` and `WorkStatusIcon`.

#### Patch rationale and synthesis

None. Candidate A addresses the layout and ownership causes directly without adding a patch layer.

### 4. Performance and bounds

None of the changes introduce new caches, stored collections, API fields, or timers. All four `AGENTS.md` cache and state-bound rules remain satisfied:

1. **Invalidation:** `TurnProgress` local disclosure state (`actionOpen`, `endedOpen`, per-row `open`) lives on the turn component instance keyed by `turn.key` and cleans up automatically when unmounted or replaced.
2. **Upper bounds:** No new `src/shared/limits.ts` or `src/web/limits.ts` constants are needed. Existing bounds (`CHECKLIST_MAX_ITEMS = 50`, `CHECKLIST_TITLE_MAX_CHARS = 200`, `SECOND_TICK_MS = 1000`, `TURN_HISTORY_MAX_PER_CONV = 5000`) continue to govern one-month volume (300 finished Workers, 30,000 messages, 50,000 step logs).
3. **Stable front-end references:** `turnProgress` keeps its `WeakMap` cache keyed on the first message; `TurnView` keeps its custom `memo` comparator (`Messages.tsx:308-323`); `useAgentStatusNode` keeps its `statusKey` memoization so streaming text deltas never re-create the status element or re-render historical `TurnView` rows (`src/web/streaming.test.tsx`).
4. **Measured verification:** `src/web/selectors-cache.test.ts` and `src/web/streaming.test.tsx` verify zero re-render regressions on background Worker pulses and streaming frames; `pnpm ui:polish shots` verifies zero machine-check warnings on all affected chat targets.

### 5. Cross-vendor and cross-platform unification

- **All eight vendors (`src/shared/vendors.ts`):** Checklist-capable vendors (Claude Code, Codex, Cursor, DeepSeek Harness, Kimi Code, OpenCode), action-line-only vendors (Antigravity, Pi), and unknown vendors all render through the same `TurnView` and `TurnProgress` components. A future vendor needs zero UI changes and implements only its `src/vendors/<vendor>/spec.ts`.
- **Cross-platform (`macOS`, `Windows`, `Linux`):** Pure React DOM order and existing Tailwind/CSS classes (`styles.css:1510-1581`) behave identically on Chromium (Linux, Windows WebView2) and WebKit (macOS `WKWebView`), with no changes under `src/daemon/platform/` or `apps/`.
- **Prompt cache:** Zero changes to system prompts, tool lists, MCP definitions, or session message contents; `TokenUsage.cacheRead` is structurally unaffected across all vendors.

### 6. Deletions

Deleted or replaced in the implementation PR so old and new paths never coexist:

- The above-text `<TurnProgress>` mount and outer visibility condition `{(!running || status != null || (tracked && liveText === ""))}` in `src/web/components/Messages.tsx:274-283`.
- The duplicate running/ended and empty-state branching in `src/web/components/TurnProgress.tsx:175-204`, replaced by `resolveTurnProgressView`.
- The stale above-text invariant comment in `src/web/components/TurnProgress.tsx:15`.
- The two superseded above-text DOM-order assertions in `src/web/components/TurnProgress.test.tsx:157,160-177` and `src/web/agent-status.test.tsx:96,115-122` (updated to below-text assertions matching `src/web/turn-progress-placement.test.tsx`).
- The top-slot placement sentences in `docs/progress-checklist-design.md:3,38,80` (updated with a pointer note to this design doc).

### 7. Skeleton files

| File | Responsibility |
| --- | --- |
| `docs/turn-progress-below-text-design.md` | Design specification, first-principles audit, candidate comparison, and verification plan. |
| `docs/ui-standard.md` | Updates Section 17 (`Message stream`) for below-text `TurnProgress` placement and PM/Worker/Router consistency. |
| `docs/README.md` | Indexes `docs/turn-progress-below-text-design.md` under Standards. |
| `src/web/turn-progress.ts` | Exports `TurnProgressInput`, `TurnProgressView`, and the `resolveTurnProgressView` skeleton with JSDoc contracts and module invariants. |
| `src/web/components/TurnProgress.tsx` | Adds optional `running?: boolean` to `TurnProgressProps` without altering current runtime behavior. |
| `src/web/turn-progress-placement.test.tsx` | Runnable pre-implementation acceptance and unchanged-rule regression test suite using real components and fixtures. |

### 8. Verification plan

#### Acceptance scenarios

Every quoted user sentence, settled rule, and applicable verification category maps to runnable assertions in `src/web/turn-progress-placement.test.tsx`:

| ID and category | First | Next | User sees | Automated test |
| --- | --- | --- | --- | --- |
| S1 Thinking or tools before any text | User sends a prompt; agent starts thinking or running a checklist with no reply text yet (`parts: []`, `liveText: ""`). | A checklist update and tool call arrive while still running. | `AgentHead` at top followed immediately by `TurnProgress` (checklist + live action line + `ActionElapsed`) with zero empty gap above it. | `turn-progress-placement.test.tsx` (unchanged-rule control) |
| S2 Text plus running checklist and live status | User sends a prompt; agent outputs text and maintains a running checklist and active tool. | Streaming text arrives alongside the active checklist. | `AgentHead` -> committed text -> streaming text -> `TurnProgress` (checklist rows + shimmer action line + live timer) below the text; never a second status block above the text. | `turn-progress-placement.test.tsx` |
| S3 Multi-segment text interleaved with tools | Agent outputs Text 1, runs tools under step 1, outputs Text 2, runs tools under step 2, and streams Text 3. | User opens the action-line chevron while running. | One `AgentHead`, Text 1 -> Text 2 -> streaming Text 3 in order, then one `TurnProgress` below all text; active step process expands downward below the action line without preceding any text. | `turn-progress-placement.test.tsx` |
| S4 Ended turn collapsed and expanded with hover and focus | A multi-step turn with text finishes (`workedForMs` settled, `status: null`). | User clicks `Worked for 2m 41s >`, focuses/hovers step rows, and opens step 2's process. | `Worked for 2m 41s >` sits below the reply text and above `[Copy] HH:MM`. Opening it reveals the checklist below `Worked for` without moving reply text; opening step 2 shows only step 2's process below that row; keyboard focus outlines stay visible. | `turn-progress-placement.test.tsx` |
| S5 Two consecutive turns in one conversation | Turn 1 finishes with a checklist and reply text; user sends a follow-up starting Turn 2. | Turn 2 emits text while its checklist and tool run, then finishes. | Two separate turn cards; each turn places its own `TurnProgress` below its own reply text (Turn 1 collapsed below Turn 1 text; Turn 2 running, then collapsed, below Turn 2 text). | `turn-progress-placement.test.tsx` |
| S6 Restart mid-operation and stale cache reopen | A browser holds a running turn with text and checklist; daemon restarts or page reloads against persisted state while a stale refresh is held. | The ended `TurnSummary` lands, followed by a stale running summary. | Running turn remains live below its text until the ended summary lands, then collapses in place to `Worked for Xs` below text; stale running summary never overwrites the ended summary. | `turn-progress-placement.test.tsx`, `turn-duration.test.tsx` |
| S7 State or config change while queued or running | A turn is running with text and checklist while a `pm.wakeup` arrives queued, or the user switches interface scale (`Compact` to `XL`). | The queued notice sits waiting while live timer ticks; a mid-turn wakeup is read inside the turn. | Queued notice waits below the running turn without resetting `ActionElapsed`; a mid-turn wakeup stays above the running `TurnProgress`; all four interface scales preserve below-text order. | `turn-progress-placement.test.tsx`, `message-flow.test.tsx` |
| S8 Error, interruption, and rate-limit states | (a) Session enters `apiRetry`; (b) Session hits `rateLimit.status === "rejected"` with `resetsAt`; (c) Turn stops early mid-checklist; (d) Worker turn fails with `WorkerFailureStrip`; (e) Router turn fails. | User inspects the turn and opens the interrupted checklist. | Retry notice, `Usage limit reached, resets HH:MM`, and interrupted `Worked for` checklist (preserving `in_progress`/`pending`/`cancelled` verbatim) all render below any partial text; Worker failure strip sits below Worker turn progress; Router error and `Retry` stay below Router text; `QuotaPopover` opens cleanly alongside chat without conflict. | `turn-progress-placement.test.tsx` |
| S9 `resolveTurnProgressView` contract and no empty shell | Tracked running turn with `status === null` and no steps; tracked running turn with `status === null`, steps, and `liveText`; ended tracked turn with no work; ended untracked turn with no work. | Resolve view state via `resolveTurnProgressView`. | Empty running turn returns `{ kind: "hidden" }` (no phantom gap div); tracked running turn with steps stays `{ kind: "running" }` even when `status === null` and `liveText !== ""`; tracked ended turn without work returns `{ kind: "ended_summary" }`; untracked ended turn returns `{ kind: "hidden" }`. | `turn-progress-placement.test.tsx` |
| S10 PM, Worker, and Router consistency | Render equivalent running and completed turns in PM `Conversation`, `WorkerConversation`, `RouterTurnRow`, and `ForwardReply`. | Compare speaker header, body, status/progress, and footer order. | All surfaces share `AgentHead` -> body -> status/progress -> `[Copy] HH:MM`; `ForwardReply` passes `working={state.kind === "waiting"}` so waiting avatars animate consistently. | `turn-progress-placement.test.tsx` |
| S11 One-month volume (300 Workers, 30,000 messages, 50,000 step logs) | Seed 300 finished Workers and 30,000 messages in `monthState`, plus 8 streaming text deltas. | Run `groupMessages`, `turnProgress`, and `resolveTurnProgressView`. | Reference stability holds (`===`), streaming updates re-render only the active `TurnView` (`0` re-renders on historical turns, composer, sidebar, or work panel). | `turn-progress-placement.test.tsx`, `selectors-cache.test.ts`, `streaming.test.tsx` |
| S12 Malformed or dirty data | Empty checklist `[]`, missing `stepStartedAt`, legacy turn with `turnId: null`, long unbroken 200-char step titles, missing `meta`. | Render at desktop and `390px` mobile widths. | Degrades cleanly without crashes, wraps long titles with `[overflow-wrap:anywhere]`, and keeps zero horizontal overflow. | `turn-progress-placement.test.tsx` |
| S13 Cross-vendor and prompt cache | Vendors with checklists (Claude, Codex, Cursor, DeepSeek, Kimi, OpenCode), action-only vendors (Antigravity, Pi), and unknown vendor string. | Render running and ended turns for each. | Checklist vendors show checklist + action line below text; action-only and unknown vendors show action line below text; prompt-cache CLI diff is not applicable because no prompt, tool list, MCP definition, or driver message changes. | `turn-progress-placement.test.tsx` |
| S14 Cross-platform and cross-entry-point | Wide desktop (`1440x900`), narrow desktop, and touch mobile (`390x844`, `pointer: coarse`), across Chromium (Linux/Windows) and WebKit (macOS). | Inspect rendered layout and touch hit targets. | Below-text order, `44px` coarse-pointer step rows, and zero horizontal overflow hold at every viewport; Feishu and `hub` CLI do not apply because Feishu uses native interactive cards and `hub` CLI outputs terminal text without web turn layout. | Playwright verification + `pnpm ui:polish shots` |

User-quote mapping: `这个图以及你的状态画在文字下面比较好` -> S1, S2, S3, S4, S5, S8, S10, S14; `这两个需求还是走完整流程` -> full Section 8 test and real-browser verification gate.

#### Matching `REVIEW.md` rules from `origin/main`

Checked against `git show origin/main:REVIEW.md`:

- **Stale in-flight queries never overwrite fresh mutations (`src/web/**`):** No React Query cache writes are added or modified; `applyTurnUpdate` continues to reject stale running summaries over ended turns (S6).
- **Interface changes come with a real-browser render (`src/web/components/**`, `src/web/styles.css`):** Plan step delivers 2x before/after Playwright screenshots for all 8 visual states (including `390x844` touch and `QuotaPopover`); implementation step captures start-to-finish Playwright evidence on an isolated daemon and runs `pnpm verify` plus `pnpm ui:polish shots`.
- **A rewrite keeps what the old code guaranteed (`src/web/**`):** Preserves single progress block per turn, single elapsed timer, `ActionElapsed` ticking inside `useNow`, verbatim unfinished step statuses on ended turns, per-step process grouping, keyboard focus rings, legacy untracked turn duration estimates, and zero re-render blast radius in `streaming.test.tsx`.
- **Tests wait for events, not for time (`**/*.test.tsx`):** Every test uses synchronous DOM assertions, fake timers (`vi.setSystemTime`), or event-driven waits with zero fixed sleeps or wall-clock duration checks.
- **A result is matched to its request by an id both carry (`src/web/**`):** Existing `turnId`, `activeTurnId`, and `message.id` matching in `selectors.ts` and `MessageList.tsx` stays intact.
- **Planned acceptance scenarios cover every requirement and pass real tests (`**`):** Every user quote, settled rule, `REVIEW.md` rule, and applicable category has runnable assertions in `src/web/turn-progress-placement.test.tsx` with a recorded pre-implementation failing baseline.
- **Paths that require a review stamp:** None of the changed paths (`docs/**`, `src/web/**`, `test/ui-polish/**`) match stamp-required paths in `REVIEW.md`.

#### Real-environment acceptance plan

All scenarios are web UI flows that execute locally against an isolated temporary Bellwood instance and headless Chromium via Playwright (none may claim `not verified`):

- Run an isolated local daemon with a fresh temporary data directory and seed real conversations covering:
  1. Pure thinking and tool activity with no text yet (`1440x900`).
  2. Text plus running checklist and live action timer (`1440x900`).
  3. Multi-segment text interleaved with tools and streaming text (`1440x900`).
  4. Ended turn collapsed to `Worked for` below text (`1440x900`).
  5. Ended turn expanded with step hover, keyboard focus, and opened step process (`1440x900`).
  6. Error and interrupted states: API retry, early stop mid-checklist, Worker failure strip, and Router failed turn (`1440x900`).
  7. Rate-limited status below text and `QuotaPopover` open alongside chat (`1440x900`).
  8. Mobile touch layout (`390x844`, `hasTouch: true`, `pointer: coarse`) verifying `44px` hit areas and zero horizontal overflow.
- Capture a complete start-to-finish screenshot sequence (or H.264 MP4 recording) demonstrating running -> streaming -> ended collapse -> expand -> step open transitions without vertical text jump.

#### Commands and visual checks

- **Plan step (Step 1):**
  - `pnpm typecheck` (exits 0).
  - `pnpm exec vitest run src/docs-guard.test.ts src/web/web-guard.test.ts src/code-hygiene.test.ts src/web/components/TurnProgress.test.tsx src/web/agent-status.test.tsx src/web/turn-duration.test.tsx` (passes).
  - `pnpm exec vitest run src/web/turn-progress-placement.test.tsx` (pre-implementation baseline: all new/changed-behavior tests fail, all unchanged-rule regression tests pass).
  - 2x before/after prototype screenshots rendered in Chromium and visually inspected.
- **Implementation step (Step 2):**
  - Re-run `pnpm exec vitest run src/web/turn-progress-placement.test.tsx` before editing production code to confirm baseline, then implement `resolveTurnProgressView`, `TurnProgress.tsx`, `Messages.tsx`, and `ForwardReply.tsx` until every planning test passes unchanged.
  - Update the two superseded above-text assertions in `src/web/components/TurnProgress.test.tsx` and `src/web/agent-status.test.tsx` and the pointer note in `docs/progress-checklist-design.md`.
  - Run `pnpm ui:polish shots --only chat.progress-running,chat.progress-done,chat.progress-open,chat.progress-step-open,chat.progress-hover,chat.progress-two-turns,chat.progress-unfinished,chat.progress-wakeup-waiting,chat.busy,chat.streaming,chat.failed,quota.normal` and inspect every screenshot.
  - Run the final local gate once all edits are final: `pnpm lint`, `pnpm typecheck`, `pnpm test:related`, and `pnpm verify`.
