# Bounded and self-expiring Project Manager memory

> Snapshot: 2026-12-01 (commit `2350879e`)

## Plan review and decisions

### Files to review

- [This document](pm-memory-bounds-design.md): root cause of the bloated PM memory and the bounded, self-expiring design that replaces it.
- [`src/shared/pm-memory-budget.ts`](../src/shared/pm-memory-budget.ts): the one parser and rule set for memory entries, the loaded-memory budget, the write check, and dated-note expiry, shared by the daemon and the web.
- [`src/daemon/pm-memory-review.ts`](../src/daemon/pm-memory-review.ts): the memory directory audit and the pure planner that decides when a PM must review its memory.
- [`src/daemon/ledger/pm-memory-reviews.ts`](../src/daemon/ledger/pm-memory-reviews.ts): the ledger pass that turns a review plan into one `Memory` system wakeup per PM.
- [`src/daemon/prompt.ts`](../src/daemon/prompt.ts): skeleton signatures for the rewritten memory prompt, the write rejection text, and the review wakeup text.
- [`src/web/pm-persona.ts`](../src/web/pm-persona.ts): skeleton signature for the budget hint under the persona editor.
- Acceptance tests: [`src/shared/pm-memory-budget.test.ts`](../src/shared/pm-memory-budget.test.ts), [`src/daemon/pm-memory-review.test.ts`](../src/daemon/pm-memory-review.test.ts), [`src/daemon/ledger/pm-memory-reviews.test.ts`](../src/daemon/ledger/pm-memory-reviews.test.ts), [`src/daemon/pm-memory-prompt.test.ts`](../src/daemon/pm-memory-prompt.test.ts), [`src/web/pm-memory-budget.acceptance.test.tsx`](../src/web/pm-memory-budget.acceptance.test.tsx).
- Prototype screenshots: `docs/screenshots/pm-memory-bounds/` (persona page states and the `Memory` row in chat).

### Project Manager plan review

Apply the three checks in [the plan standard](plan-standard.md#plan-review-and-decisions). For this plan in particular:

1. Section 2 must show that the bloat comes from the structure (one undated always-loaded blob, a prompt that asks for narratives, caps far above the working size, no owner for cleanup), not from one PM's habits.
2. Section 1 quotes three user sentences. Each maps to scenarios in Section 8.
3. Section 3 compares a prompt patch, the recommended bounded design, and a new per-entry memory table.

### Decisions needed

User-visible behavior changes, so one decision card covers four rules. Each option shows what the user would see.

| # | Rule | Options | Recommendation |
|---|---|---|---|
| D1 | Size of the memory loaded into every session | A: 8 KB. B: 10 KB (about 3,400 Chinese characters or 10,000 English characters, about 2,500 tokens). C: 12 KB. | B. The persona before cleanup was 13,238 bytes and is rejected for growth. The hand-cleaned persona (4,496 characters, estimated 9.3 KB at the measured 2.1 bytes per character) fits (`persona-under-budget.png`). |
| D2 | How long a dated project note loads before it must be confirmed again | A: 7 days. B: 14 days. C: 30 days. | B. Example: a note `[project 2026-11-29] v0.5.0 released` stops loading on 2026-12-13 unless the PM re-dates it (`persona-near-budget-expired.png`). |
| D3 | Where the memory review runs | A: in the PM's own conversation, as a collapsed `Memory` row that opens to the review request. B: in a hidden background session that rewrites memory without the conversation. | A. The PM has the conversation and `hub` access to decide what is finished or superseded, every vendor already handles system wakeups, and the user can see and undo each change on the persona page (`chat-memory-review-collapsed.png`, `chat-memory-review-open.png`). |
| D4 | What happens when the PM saves memory over the budget | A: `hub persona edit` refuses growth past the budget and says what to shorten or move. B: accept and only warn. | A. A warning is what the persona page already showed, and memory still grew. Edits that shrink an over-budget memory are always accepted, so an existing large persona can be cleaned up. Users editing on the persona page see the budget hint but are not blocked (`persona-over-budget-user-edit.png`). |

## For Workers and reviewers

### 1. User goal

The user's words (2026-12-01):

> 「我们来仔细看看遇到的问题，为什么你的记忆这么膨胀，每次都要记这么多东西，并且过时内容好多」
>
> 「我们要想一个好办法，防止记忆膨胀」
>
> 「记忆防止膨胀做成产品机制」

Outcome: for every Bellwood user, a Project Manager's long-term memory stays within a fixed working size however long it runs, and notes about finished or superseded work stop loading on their own and get removed. This holds for any language, project, and vendor, and does not depend on the PM remembering to clean up or on a schedule the user created.

#### User stories

1. **Memory stays small while the PM works.** The user asks the PM to remember a long correction. The PM saves it with `hub persona edit`. If the save would push loaded memory past the budget, or one note is longer than the per-note limit, the command refuses and lists what to shorten and where the details can go (a topic file in the memory directory). The PM retries with a one-line rule plus a topic file. On the persona page the user sees `Loaded at session start: 6.1 of 10 KB`.
2. **Finished work stops loading by itself.** The PM noted `[project 2026-11-29] v0.5.0 released, upgrade fixture PR pending`. Fourteen days later, without anyone touching memory, new sessions no longer load that note. The persona page lists it under the hint as `1 dated note expired and is not loaded`.
3. **The PM tidies its memory when it is due.** While the PM is idle, a collapsed `Memory` row appears in the conversation: `Memory review due`. Opening it shows the reasons (near the budget, two expired notes, three files in the memory directory nothing points to, one file over the size cap). The PM deletes or re-dates notes, links or deletes the files, and the turn ends. Each persona change appears in the persona history, where the user can undo it.
4. **Nothing nags when nothing changed.** If the PM reviews and decides everything is still valid, no new review arrives for the same state. Reviews never arrive more than once a day.

Prototype screenshots, in `docs/screenshots/pm-memory-bounds/`:

- `persona-under-budget.png`: persona page with `Loaded at session start: 6.1 of 10 KB`.
- `persona-near-budget-expired.png`: persona page near the budget with one expired dated note listed.
- `persona-over-budget-user-edit.png`: the user typed past the budget; the hint says only the first 10 KB load, Save stays enabled.
- `chat-memory-review-collapsed.png` and `chat-memory-review-open.png`: the `Memory` row in the conversation, closed and open.

The four moments the plan standard asks about:

- **Before clicking.** The hint is plain text under the persona editor. The `Memory` row uses the same bell row as `Task graph` and `Router` wakeups, with a `Memory` tag, so it reads as a system notice.
- **Open and leave.** Opening the persona page or expanding the `Memory` row changes nothing. Only `Save` writes.
- **Core task alongside ongoing work.** Reviews are queued only when the PM's session has been idle for `PM_MEMORY_REVIEW_IDLE_MS`, and they queue below an active turn like any wakeup, so a conversation with the user is never interrupted.
- **Close and return.** The `Memory` row stays in the conversation history as a closed row. The persona page always shows the current size and expired notes.

### 2. Current state and history

#### Original structure and history

- PR #97 (`e9c004a9`) rewrote the PM memory prompt after a reference product's auto-memory prompt and chose to store everything in the persona text, one note per line with a type tag. The premise: a short list of durable facts that the model curates well.
- PR #100 (deleted design `docs/persona-updates.md`, last at `3437df1f^`) made persona edits take effect mid-session through an appended system note, so the persona became the PM's only cross-session, cross-vendor memory that survives without the model reading anything.
- `2716d2cf` and `cad91bcb` added the PM memory directory (`state/pm-memory/<pmId>/`), the `MEMORY.md` mirror of the persona, and the reference product's 200-line and 25 KB load limits. The directory is mounted into PM sessions as an extra writable folder (`src/daemon/driver/pm-memory-dirs.ts:4-9`).

Which premise broke: the PM uses the persona as the place for everything that must survive a session renewal, including progress and incident stories, and nothing ever removes a note. The design assumed the model would prune by itself. The 25 KB load limit and 32 KB storage cap are safety caps, not a working size, so nothing pushes back until memory is three times larger than useful. The PM's own weekly cleanup schedule was the only counterforce, and one failed run let the persona double in six days.

The structure causes the problem: one undated free-text blob has no way to tell a durable rule from a status line, so expiry and budget can only be enforced by the model's discretion.

#### Core concepts

| Concept | Where | Who writes it | Lifecycle today |
|---|---|---|---|
| Persona text (`pms.persona`) | `src/daemon/ledger/persona.ts:311`, loaded by `src/daemon/prompt.ts:423` | PM via `hub persona edit`, user via the persona page, anyone via the `MEMORY.md` or `personas/pm-<id>.md` mirrors (`persona.ts:384-432`, `468-512`) | Lives forever. Hard cap `MAX_PERSONA_BYTES` 32 KiB on write; truncated at 200 lines or 25 KB on load. |
| Persona history (`persona_changes`) | `persona.ts:338-372` | every persona write | Capped at 50 rows per PM (`src/daemon/ledger/db-table-retention.ts:64`). |
| Memory directory files | `src/daemon/pm-memory.ts` | PM through its own file tools (no cap, no index); user through the web API (`writePmMemoryFile`, capped) | Live forever. No reference tracking. |
| System wakeup (`pm.wakeup` message) | `src/daemon/ledger/system-wakeups.ts:19-45` | daemon | Deduplicated by `dedupe_key = (conversation, source, ref)`; persists in `messages`. |
| User schedule (`schedules`) | `src/daemon/ledger/schedules.ts` | PM or user | A failed run posts `定时任务没跑成` (`schedules.ts:255`) and waits for the next period. |

Duplicated facts: the persona text exists in the database, in `personas/pm-<id>.md`, and in `pm-memory/<id>/MEMORY.md`, reconciled by hash. This plan does not change that.

Missing concepts: a memory entry with a type and a date, a working budget, and an owner for cleanup.

Concepts with the same lifecycle as a memory review: Task Graph, Router, and watch notices are all "the daemon noticed something, wake the PM once, deduplicate by subject". A memory review is a new `PmWakeupSource` of the same kind.

#### Verified evidence

Facts from the field (`/tmp/memory-bloat/context.md`, measured with `wc -c` and a Python entry count on `persona-2026-12-01-before.md`):

- [Measured] The persona before cleanup was 13,238 UTF-8 bytes and 6,282 characters in 26 entries. The field note called it 13,238 characters; it is bytes. The PM's own target of "6KB" never named a unit.
- [Measured] Ten entries carry the `**为什么：** … **怎么用：**` structure. They hold 9,144 bytes, 69% of the persona. All eight largest entries (800 to 1,626 bytes) are `feedback` entries in that shape, each with an incident story and one or more dated "corrected again" stamps.
- [Measured] Five `project` entries hold 1,488 bytes. Three are stale: a release done on 2026-11-29, a review submitted on 2026-11-30, and a model choice that a later entry overrode.
- [Measured] The memory prompt tells the PM to write everything to the persona and to give `feedback` and `project` notes a why and a how: `src/daemon/prompt.ts:124-127`. It defines `project` as goals, progress, or constraints (`prompt.ts:131`), which invites status lines with no end date.
- [Measured] The prompt never names the memory directory or tells the PM when to use it. The only mention is the truncation hint `src/daemon/pm-memory.ts:41-42`, which the PM sees only after memory is already over 25 KB.
- [Measured] A PM write is checked only against `MAX_PERSONA_BYTES` (32 KiB, `src/shared/limits.ts:52`, `src/shared/hub-limits.ts:85`). The success reply `src/daemon/ledger/hub-commands.ts:285` reports no size. The load limit is 25 KB or 200 lines (`limits.ts:458-459`), and the web hint warns at 80% of that, 20 KB (`src/web/pm-persona.ts:278-289`). A 13 KB persona trips nothing.
- [Measured] Entries carry no date or expiry anywhere in the data model: `pms.persona` is plain text, and nothing in `src/daemon/` parses individual entries.
- [Measured] Nothing in the product reviews memory. The only cleanup was the PM's own weekly schedule. A failed run is reported once and not retried (`schedules.ts:240-256`).
- [Measured] PM file writes to the memory directory bypass the size caps, which only the web API enforces (`pm-memory.ts:341-376`); the PM writes through its own tools because the directory is an extra writable folder (`pm-memory-dirs.ts:4-9`). [Inferred] This is how `product-gaps.md` reached about 106,000 characters, above `PM_MEMORY_MAX_SUBFILE_BYTES` (64 KiB).
- [Measured] Nothing records which memory files the persona refers to; the field count is nine unreferenced files and several directories.
- [Measured] The persona's own instruction "修复合并后把对应条目移到「已修」" makes the gap register append-only; the fixed section was 39,000 characters.
- [Inferred] Persona entries that restate the PM system prompt (the checklist rule, the reply rules) or the repository instruction file come from the same "write everything to the persona" instruction; nothing compares the persona with the prompt it is appended to.
- [Measured] `truncatePmMemoryForPrompt` runs twice on one launch: in `src/daemon/ledger/launch-context.ts:25` and again in `src/daemon/launch.ts:204`.
- [Measured] The PM can change its persona by writing `MEMORY.md` directly; `reconcilePmMemoryIndex` (`persona.ts:384-432`) imports it as an edit by `file`, so any write-time rule must be paired with a load-time bound.

Root cause, in one sentence: Bellwood gives the PM one undated, always-loaded memory, asks it to record narratives and progress there, enforces only safety caps far above a useful size, and leaves all cleanup to the model, so memory can only grow and stale notes can only stay.

### 3. Reference designs and approach comparison

- **Letta (MemGPT) memory blocks and sleep-time agents** (<https://docs.letta.com/guides/agents/memory-blocks>, <https://docs.letta.com/guides/agents/architectures/sleeptime>). Core memory is a set of blocks, each with a character limit that the edit tool enforces by returning an error. Larger material goes to archival memory that the agent searches. A separate sleep-time agent reorganizes memory in the background.
- **Claude Code memory** (<https://docs.claude.com/en/docs/claude-code/memory>). Instruction files plus an auto-memory directory whose `MEMORY.md` index loads at start, cut at 200 lines, with topic files read on demand. Cleanup is manual (`/memory`).
- **ChatGPT memory** (<https://help.openai.com/en/articles/8590148-memory-faq>). Saved memories have a capacity. When full, the product either asks the user to delete or manages memories automatically, keeping recent and frequently used ones.
- **Mem0** (<https://docs.mem0.ai/core-concepts/memory-operations>). Each new fact is compared with existing memories and turned into add, update, delete, or no-op, so a superseded fact replaces the old one instead of piling up.

What carries over: a hard limit enforced at the write tool with an error the model can act on (Letta), a small always-loaded index plus on-demand files (Claude Code), recency as a signal for what to drop (ChatGPT), and update-in-place instead of append (Mem0).

#### Candidate designs

| | A. Prompt patch | B. Bounded, dated persona with daemon-owned review (recommended) | C. Per-entry memory table |
|---|---|---|---|
| Shape | Rewrite `PM_MEMORY_PROMPT`; lower `MAX_PERSONA_BYTES` to 10 KiB. | Keep the persona as the always-loaded memory. Add a typed entry parser, a working budget checked on PM writes and enforced on load, dated `project` notes that stop loading after a TTL, a memory directory audit, and a `Memory` system wakeup the daemon queues when review is due. | New `pm_memories` table, one row per note with type, created, expires; `hub memory add/update/delete`; the persona is rendered from rows. |
| Bloat | Bounded by the cap only. When the cap bites, notes move to files, which already bloated to 240,000 characters. | Loaded memory never exceeds the budget on any write path. Directory size and orphans are surfaced to the PM. | Bounded per row and in total. |
| Stale notes | Depends on the model. | Expired dated notes stop loading without the model; the review removes them from storage. | Expiry enforced per row. |
| Cost | Small. | Medium: one shared module, one daemon module, one ledger pass, prompt rewrite, one web hint. No schema change. | Large: migration from free text, new commands, persona editor rewrite, revert semantics per row, three mirrors to retire. |
| Risks | Repeats today's failure. | Parsing free text: guarded by a tolerant parser and tests on corrupt input. | The model must make many small calls; users lose the one editable text they have now. |

Recommendation: B. It removes each cause from Section 2 at its boundary (prompt, write check, load, cleanup owner) while keeping the one editable text that users, mirrors, history, and undo already share. C is the cleaner data model from day one, but B's parser gives entries the same typed shape at the code boundary without a migration. If B's free-text parsing proves unreliable in real use, C is the follow-up.

#### Extend existing concepts

- The persona stays the only always-loaded memory. No second store.
- The review is a new `PmWakeupSource` value, `"memory"`, delivered through `enqueueSystemWakeupIn` (`system-wakeups.ts:19`), which already persists, deduplicates by `ref`, and queues below active turns.
- Review state is read from the existing `messages` rows of past `memory` wakeups (time, status), so no table or column is added.
- The write check runs inside the existing `editPersonaChecked` (`persona.ts:438-456`) for `actor: "pm"`; the load bound replaces `truncatePmMemoryForPrompt` at its call sites.

#### Model boundaries

- `PmMemoryEntry` is the typed note: `type` is one of `PM_MEMORY_ENTRY_TYPES` or `null` for legacy and prose blocks, and `date` is an ISO day or `null`. Only `parsePmMemoryEntries` reads the raw text format.
- `PmMemoryWriteProblem` and `PmMemoryReviewTrigger` are discriminated unions. Prompt text renders from them in `prompt.ts`; no caller builds its own message.
- `PmMemoryReviewPlan.fingerprint` identifies the reviewed state (near the budget or not, the expired and undated notes, the orphan and oversize names). `ref` is `review:<fingerprint>:<planned at>`, unique per attempt, and `pmMemoryReviewFingerprintOf` reads the fingerprint back from a stored wakeup, so the last review's state and outcome come from its own message.

#### Design red flags

- **Two ways to do one task.** Load-time truncation today has two call sites applying the same cut twice (`launch-context.ts:25`, `launch.ts:204`); the implementation keeps one (`launch-context.ts`) and deletes the other.
- **Hand-synced list.** The entry types are listed once in `PM_MEMORY_ENTRY_TYPES`; the prompt renders them from that list.
- **Split ownership.** The daemon owns when a review is due; the PM owns what changes. The user's own schedules are untouched.
- **Information leakage.** The note syntax (`- [type YYYY-MM-DD]`) is known only to `pm-memory-budget.ts` and the prompt text rendered from its constants.
- **Shallow module.** `planPmMemoryReview` takes one input object and returns one plan or `null`; callers never assemble triggers.

#### Patch rationale and synthesis

Not a patch. Single design, no synthesis.

### 4. Performance and bounds

| Constant | Value | One-month reasoning |
|---|---|---|
| `PM_MEMORY_CORE_BUDGET_BYTES` | 10 KiB | Loaded into every PM session. Bytes, not characters, because bytes track tokens similarly across scripts (about 3 bytes per CJK token, about 4 per English token). Replaces `PM_MEMORY_MAX_BYTES` (25 KB) and `PM_MEMORY_MAX_LINES` (200). |
| `PM_MEMORY_ENTRY_MAX_BYTES` | 768 | A rule plus one short reason. The hand-cleaned persona averages about 430 bytes per note. Checked only on new or changed PM notes. |
| `PM_MEMORY_PROJECT_TTL_DAYS` | 14 | A dated `project` note stops loading 14 days after its date unless re-dated. |
| `PM_MEMORY_REVIEW_INTERVAL_DAYS` | 7 | A review is due a week after the last one if memory changed since. |
| `PM_MEMORY_REVIEW_MIN_GAP_MS` | 24 h | At most 31 memory wakeups per PM per month, inside the existing message retention. |
| `PM_MEMORY_REVIEW_RETRY_MS` | 6 h | A failed review retries after 6 hours, not after a week. |
| `PM_MEMORY_REVIEW_IDLE_MS` | 10 min | A review is queued only when the PM's session has been idle this long. |
| `PM_MEMORY_SOFT_WARN_RATIO` (existing) | 0.8 | Reused: memory at 80% of the budget (8 KB) is near the budget and triggers a review. |
| `PM_MEMORY_REVIEW_TICK_MS` | 10 min | The daemon's review pass interval; one pass also runs at startup. Each pass reads at most `PM_MEMORY_MAX_DIR_SCAN` (256) directory entries per PM. |

Existing caps that still apply: `MAX_PERSONA_BYTES` (32 KiB storage cap for user edits), `PERSONA_CHANGES_LIMIT` (50 history rows), `PM_MEMORY_MAX_SUBFILE_BYTES`, `PM_MEMORY_MAX_SUBFILES`, `PM_MEMORY_MAX_TOTAL_BYTES` (now also reported when the PM's own file writes exceed them). No cache is added. The directory audit runs outside `db.transaction`; only the wakeup insert runs inside it.

### 5. Cross-vendor and cross-platform unification

- One definition for every vendor in `src/shared/vendors.ts`: the persona reaches every vendor through `buildLaunchPrompt` and `personaUpdateNote`, and the review through the shared system wakeup queue. No vendor file changes. A future vendor implements nothing new for this feature; its `src/vendors/<vendor>/spec.ts` already decides how system wakeups and the launch prompt are delivered.
- Language: the budget and per-note limit are in UTF-8 bytes, the parser keys on Markdown list structure and ASCII tags, and the prompt asks for notes in whatever language the user speaks.
- Platforms: the directory audit uses `lstat` and never follows links, and joins paths through `pmMemoryDirPath` in `src/shared/paths.ts`. Reference matching ignores case on every platform, so a note that names `Workflow.md` keeps `workflow.md` referenced on case-insensitive Windows and macOS volumes and on Linux alike.

### 6. Deletions

Delete in the implementation PR:

- `PM_MEMORY_MAX_LINES`, `PM_MEMORY_MAX_BYTES`, `PM_MEMORY_TRUNCATION_HINT`, `truncatePmMemoryForPrompt`, and their tests; replaced by `PM_MEMORY_CORE_BUDGET_BYTES` and `loadablePmMemory`.
- The second truncation at `src/daemon/launch.ts:204` and the one at `launch.ts:366` (the update path uses `loadablePmMemory` once in the ledger).
- `personaLoadHint` in `src/web/pm-persona.ts`; replaced by `personaBudgetHint`.
- In `PM_MEMORY_PROMPT`: "要记的事一律写进性格设定", the mandatory `**为什么：**`/`**怎么用：**` for `feedback` and `project`, and "进展" as an undated `project` kind.
- The `wakeupTag` fallthrough that labels non-graph wakeups `Task graph` gets an explicit `Memory` branch (and `app_approval` keeps its current label; out of scope).

### 7. Skeleton files

- `src/shared/limits.ts`: adds the constants in Section 4.
- `src/shared/pm-memory-budget.ts`: entry parser, usage, write check, expiry, and expired-entry listing for daemon and web.
- `src/shared/pm-memory-budget.test.ts`: acceptance tests for parsing, budget, write check, and expiry on English, Chinese, legacy, and malformed text.
- `src/shared/domain.ts`: adds `"memory"` to `PM_WAKEUP_SOURCES`.
- `src/daemon/pm-memory.ts`: adds `loadablePmMemory`, the single load-time bound that drops expired notes and cuts at the budget.
- `src/daemon/pm-memory-review.ts`: `auditPmMemoryDir` and `planPmMemoryReview`.
- `src/daemon/pm-memory-review.test.ts`: acceptance tests for the audit on a real temporary directory, for every trigger, the minimum gap, retry backoff, and deduplication, and for `loadablePmMemory`.
- `src/daemon/ledger/pm-memory-reviews.ts`: `createLedgerPmMemoryReviews`, whose `runPmMemoryReviews` audits each unarchived PM and queues at most one `memory` wakeup.
- `src/daemon/ledger/ledger.ts` and `src/shared/ledger.ts`: expose `runPmMemoryReviews` on the ledger. The daemon tick in `src/daemon/daemon.ts` is wired in the implementation.
- `src/daemon/ledger/pm-memory-reviews.test.ts`: ledger acceptance tests for the PM write gate, the usage reply, launch-time expiry, wakeup queueing, deduplication, archive, failure retry, and reopening the database.
- `src/daemon/prompt.ts`: `pmMemoryPrompt`, `pmMemoryWriteRejectionText`, `pmMemoryUsageText`, and `pmMemoryReviewWakeupText`.
- `src/daemon/pm-memory-prompt.test.ts`: acceptance tests for the prompt contract and the launch prompt.
- `src/shared/ledger.ts`: `LaunchContext.pm.memoryDir` so the prompt can name the PM's memory directory.
- `src/web/pm-persona.ts`: `personaBudgetHint`.
- `src/web/pm-memory-budget.acceptance.test.tsx`: the persona hint strings and the `Memory` tag on the chat row.

Skeleton parameters carry a `_` prefix so the unused-parameter lint passes; the implementation drops the prefix.

### 8. Verification plan

#### User story coverage

| Story | Runnable test | Real-environment walkthrough |
|---|---|---|
| 1 Memory stays small | `pm-memory-reviews.test.ts` "rejects a PM write that grows past the budget…" and "replies with usage"; `pm-memory-budget.test.ts` write check cases | Ask the PM to remember a 1,500-byte correction on an isolated instance; record the rejection, the retry, and the persona page hint. |
| 2 Finished work stops loading | `pm-memory-budget.test.ts` expiry; `pm-memory-reviews.test.ts` "launch context leaves out expired dated notes" | Seed a persona with a note dated 20 days ago; start a new session and ask the PM what it remembers about it; screenshot the persona page. |
| 3 PM tidies when due | `pm-memory-review.test.ts` triggers; `pm-memory-reviews.test.ts` "queues one Memory wakeup" | Seed a near-budget persona with an orphan file; wait for the startup pass; record the `Memory` row, the PM's edits, and the persona history. |
| 4 No nagging | `pm-memory-review.test.ts` dedup and minimum gap; `pm-memory-reviews.test.ts` second pass | After the review in story 3, restart the daemon and confirm no second row appears. |

#### Acceptance scenarios

| # | Quote or rule | First | Next | User sees | Test |
|---|---|---|---|---|---|
| S1 | 「为什么你的记忆这么膨胀，每次都要记这么多东西」 | The PM's memory is 9.5 KB. | The PM saves a version that is 10.5 KB. | `hub persona edit` fails with the size and the budget, and nothing changes. | `pm-memory-reviews.test.ts` |
| S2 | same | One new note is 1,600 bytes. | The PM saves it. | Rejected; the reply names the note and the 768-byte limit and points to a topic file. | `pm-memory-budget.test.ts`, `pm-memory-reviews.test.ts` |
| S3 | same | A persona over the budget from before the upgrade (13 KB). | The PM saves a shorter version that is still 11 KB. | Accepted, because it shrinks. | `pm-memory-budget.test.ts`, `pm-memory-reviews.test.ts` |
| S4 | 「并且过时内容好多」 | A note `[project <today-15d>] …`. | A new session starts. | The note is not in the launch prompt; `hub persona show` still shows it until the review deletes it. | `pm-memory-budget.test.ts`, `pm-memory-review.test.ts` (`loadablePmMemory`), `pm-memory-reviews.test.ts` |
| S5 | same | A `project` note without a date. | The PM saves a change that adds it. | Rejected with the expected format. Legacy undated notes already saved still load and trigger a review. | `pm-memory-budget.test.ts`, `pm-memory-review.test.ts` |
| S6 | 「防止记忆膨胀」 | Memory directory with a file nothing points to and one over 64 KiB. | The review pass runs. | One `Memory` wakeup listing both. | `pm-memory-review.test.ts`, `pm-memory-reviews.test.ts` |
| S7 | 「记忆防止膨胀做成产品机制」 | No user schedule exists. | Memory reaches 80% of the budget and the PM has been idle 10 minutes. | The daemon queues the review by itself. | `pm-memory-reviews.test.ts` |
| S8 | same | The last review's turn failed. | 6 hours pass. | The review is queued again (not after a week). | `pm-memory-review.test.ts`, `pm-memory-reviews.test.ts` |
| S9 | same (any project, language) | English-only and Chinese-only personas of the same byte size. | Usage is computed. | Same budget percentage. | `pm-memory-budget.test.ts` |
| S10 | prompt contract | A new PM session. | The launch prompt is built. | The memory section names the budget, the note format with a date for `project`, the memory directory path, and no mandatory why/how narrative. | `pm-memory-prompt.test.ts` |

Applicable categories:

1. **Two consecutive turns.** Turn 1 saves a valid note and gets the usage reply; turn 2 tries to grow past the budget and is refused while turn 1's change stays. `pm-memory-reviews.test.ts`.
2. **Daemon restart.** A queued `memory` wakeup survives in `messages`; reopening the ledger on the same database and running the pass again queues nothing new. `pm-memory-reviews.test.ts`.
3. **State change while queued.** The PM edits memory while a review is queued: no second wakeup while one is open. The PM is archived before the pass: no wakeup. `pm-memory-reviews.test.ts`.
4. **`REVIEW.md` rules on changed paths.**
   - *Text shipped to agents holds in any project* (`src/daemon/prompt.ts`, `src/daemon/ledger/**`): the prompt names no tool, file, or language; the memory directory path is injected from data; `src/prompt-portability.test.ts` runs.
   - *Persisted fields have a reader and dual retention bounds* and *Growing data has a cap in limits.ts* (`src/daemon/ledger/**`): no new persisted field; wakeups are bounded by `PM_MEMORY_REVIEW_MIN_GAP_MS` and existing message retention.
   - *PM-owned queues and background jobs handle archive, unarchive, and owner teardown* (`src/daemon/ledger/pm-*.ts`): archived PMs are skipped; unarchive needs no restore because no state is held outside `messages`. Tested.
   - *Ledger state invariants hold across every transition and reader path* (`src/daemon/ledger/**`): the write check sits in `editPersonaChecked`, the one path for PM edits; file-mirror and user edits are covered by the load-time bound. Tested.
   - *Database transactions stay synchronous* (`src/daemon/ledger/**`): the directory audit runs before `write()`. Reviewed in code.
   - *Async work stops touching the ledger after shutdown starts* and *Restart recovery finishes what the last run left* (`src/daemon/daemon.ts`): the tick checks the closing signal before calling the ledger; the startup pass is idempotent through the wakeup `ref`.
   - *A result is matched to its request by an id both carry* (`src/daemon/**`): a review's outcome is read from the wakeup message it queued, matched by `ref`.
   - *Interface changes come with a real-browser render*, *A rewrite keeps what the old code guaranteed*, *Stale in-flight queries never overwrite fresh mutations* (`src/web/**`): the hint replaces `personaLoadHint` and keeps its guarantee (warn before the load limit); it is a pure function of the saved or draft text and writes no cache.
   - *Caches key on identity…* (`src/shared/limits.ts`): no cache added.
   - *Tests wait for events, not for time* and *A guard detects changes…* (`**/*.test.ts`): tests pin dates and use the ledger's injected clock.
   - *Planned acceptance scenarios cover every requirement and pass real tests* (`**`): this table.
5. **Reopen a closed view with stale cached data.** Omitted as a new case: the hint is derived from the persona text already guarded by `usePersonaText` and its existing tests; nothing new is cached.
6. **One month of data.** 30 days of daily PM edits near the budget queue at most 30 `memory` wakeups; a directory with 300 entries is audited up to `PM_MEMORY_MAX_DIR_SCAN` and reports the scan as truncated. `pm-memory-review.test.ts`, `pm-memory-reviews.test.ts`.
7. **Corrupt and older data.** Prose with no list items, CRLF endings, nested bullets, headings, malformed dates (`2026-13-45`), unknown tags, and a legacy persona without any dates all parse without throwing; malformed dates count as undated. A symbolic link in the memory directory is reported but not followed. `pm-memory-budget.test.ts`, `pm-memory-review.test.ts`.
8. **Every vendor and prompt cache.** The persona and the memory prompt are part of the launch prompt only; mid-session changes still go through the appended `personaUpdateNote`; the review is an appended system wakeup. Expiry changes the loaded text only at the next launch, never mid-session. Hard gate: compare `TokenUsage.cacheRead` on the second turn of a fresh PM session before and after the prompt rewrite for each vendor available on the test bench, same model and warm-up. A resumed Claude or Codex session keeps its original system prompt (see the deleted `docs/persona-updates.md`), so an expired note stays visible there until the next renewal; the review wakeup removes it from storage meanwhile.
9. **macOS, Windows, Linux.** Pure string logic plus one `lstat`-based audit; the audit test runs on all three CI platforms, including a case-only name difference that counts as referenced everywhere. The symbolic-link case runs where the test process may create links and is skipped with the reason logged otherwise.
10. **Surfaces.** Wide and narrow desktop and the phone settings page render the same persona hint component; the `Memory` row renders through the shared message list. Feishu: system wakeups are not forwarded, so no card appears (checked in the real-environment run). `hub` CLI: S1, S2, S5. Mesh: the hint is computed from the persona text the remote ledger returns, so a remote PM shows its own usage.

#### Real-environment acceptance plan

- Environment: an isolated Bellwood instance with a temporary data directory, real vendor CLIs with config isolation, Playwright against the local web UI. Vendors without quota on the day are recorded as `not verified` with the reason.
- Seed: a synthetic bloated persona of the same shape as the field case (long why/how notes, finished project notes, an undated project note) and a memory directory with an orphan file and an oversized file. No real user memory is copied.
- Story 1: screen recording of the PM receiving a long correction, the rejection, and the shorter retry; screenshots of the persona page hint before and after.
- Story 2: start a fresh session and ask the PM about the expired note; screenshot the persona page expired line.
- Story 3 and 4: record the `Memory` row arriving after the startup pass, the PM's edits, the persona history entries, then a daemon restart with no second row.
- First-time user goal for the screenshot-guided reviewer: "Find out how big your PM's memory is and whether anything in it is out of date." Start on the PM conversation; the reviewer chooses each action.
- Prompt cache: the `cacheRead` comparison in category 8.

#### Commands and visual checks

```sh
pnpm exec vitest run src/shared/pm-memory-budget.test.ts src/daemon/pm-memory-review.test.ts src/daemon/ledger/pm-memory-reviews.test.ts src/daemon/pm-memory-prompt.test.ts src/web/pm-memory-budget.acceptance.test.tsx
pnpm typecheck
pnpm verify
```

Capture: the vitest summary, the recordings and screenshot sequences above, the per-vendor `cacheRead` table. Anticipated `not verified`: vendors without quota on the day of the run.

#### Pre-implementation baseline

Recorded on the skeleton commit with `pnpm typecheck` (exit 0) and the vitest command above: 5 files, 54 tests, 53 failed and 1 passed.

- Every test for new behavior fails: `Not implemented` from the skeleton, or an assertion on today's behavior (the `hub persona edit` reply has no usage line, over-limit and undated PM writes are accepted, the launch context still loads expired notes and has no `memoryDir`, and a `memory` wakeup is labelled `Task graph`).
- The one passing test guards an unchanged rule: a PM edit that shrinks an over-budget persona is accepted (`pm-memory-reviews.test.ts`, S3).
