# Project Manager memory budget and review dates

> Snapshot: 2026-12-01 (commit `2350879e`)

Every Bellwood user's Project Manager (PM) keeps long-term memory in its persona. After a few weeks of heavy use, that memory grows without bound and keeps facts that stopped being true. This document explains why, and proposes a product mechanism that keeps memory small and current for any project, any language, and any vendor. It stops before implementation. The rules it proposes are already runnable in `experiments/pm-memory-budget/audit-persona.mjs`.

## What we observed

One PM on the maintainers' machine, measured on 2026-12-01 before a manual cleanup:

- The persona was 13,238 bytes in 26 entries. It loads in full into every PM session.
- The longest entry was 1,626 bytes. Ten entries were longer than 512 bytes.
- Nine entries used the `**为什么：** ... **怎么用：** ...` form. The text from `**为什么：**` to the end of those nine entries is 7,380 bytes, which is 56% of the persona.
- Three entries described finished or replaced work: a release that shipped on 2026-11-29, a submission made on 2026-11-30, and a model choice that a newer decision replaced.
- Several entries repeated rules that already live in the PM system prompt, the PM's own workflow file, or the repository `AGENTS.md`.
- The PM memory directory held about 240,000 characters. One register file was 106,000 characters, and 39,000 of those described items already fixed. Nine files and several directories were not mentioned by the persona or by any other file.
- The PM had created its own weekly memory check with `hub schedule add`, with a 6 KB target. The run on 2026-11-25 failed. In the next 6 days the persona grew to 13 KB.
- A manual cleanup brought the persona to 4,496 bytes in 22 entries.

To rerun the proposed checks on a persona, run `node experiments/pm-memory-budget/audit-persona.mjs <persona.md> 2026-12-01`. On the persona above it reports 1 over-budget finding, 10 entries over 512 bytes, and 5 undated `project` entries. The persona itself is private and is not in the repository.

## How memory works today

The persona is the PM's only always-loaded memory. The ledger stores it in `pms.persona`. `createLedgerPersona` in `src/daemon/ledger/persona.ts` writes every change to `persona_changes` with an actor (`user`, `pm`, or `file`) and a reason, then mirrors the text to `state/pm-memory/<pmId>/MEMORY.md`. `reconcilePmMemoryIndex` reads that file back, so a hand edit becomes a `file` change.

Three writers change the persona:

1. The PM runs `hub persona edit --reason <why> --stdin` with the full new text. `src/hub/registry.ts` defines the command, and `MAX_PERSONA_BYTES` (32 KB) is the only size check.
2. The user saves the persona in the web `Info` tab (`src/web/pm-persona.ts`).
3. Anyone edits `MEMORY.md` on disk.

At launch, `buildLaunchPrompt` in `src/daemon/prompt.ts` places the persona last in the PM system prompt. Before that, `truncatePmMemoryForPrompt` in `src/daemon/pm-memory.ts` cuts the text at 200 lines or 25 KB (`PM_MEMORY_MAX_LINES`, `PM_MEMORY_MAX_BYTES`) and appends a hint. When the PM edits its own persona mid-session, `personaUpdateNote` only says that the edit took effect. The system prompt does not change, so the prompt cache holds.

The memory directory `state/pm-memory/<pmId>/` is a PM-private folder. `withPmMemoryAddDir` in `src/daemon/driver/pm-memory-dirs.ts` adds it to the PM session's writable directories, so the PM writes topic files there with its own file tools. `writePmMemoryFile` enforces 50 files, 64 KB per file, and 1 MB in total, but only the web API calls it. The PM's own writes skip every check.

`PM_MEMORY_PROMPT` in `src/daemon/prompt.ts` tells the PM how to remember. It asks for one typed entry per fact, and it asks every `feedback` and `project` entry to carry `**为什么：**` and `**怎么用：**`. It asks the PM to update an entry instead of adding a duplicate, and to delete wrong entries. It says nothing about size, about when a `project` fact stops being true, or about what belongs in the memory directory.

The web `Info` tab warns the user at 80% of the 25 KB load limit (`personaLoadHint`). The PM never sees its persona size.

## Why it bloats

Each symptom traces back to a decision in Bellwood, not to one PM's habits.

1. **Our prompt template makes entries long.** `PM_MEMORY_PROMPT` requires a why and a how on every `feedback` and `project` entry. The PM follows it, and adds the date and story of each correction. Those tails are 56% of the measured persona. The ledger already stores a reason for every change in `persona_changes.reason`, so the why has a home that does not load into every session.
2. **Nothing limits size where the PM writes.** The 25 KB load limit is about five times the size the PM and the user chose for themselves (6 KB target, 4.5 KB after cleanup). It is also a cut at load time, not feedback at write time. The PM writes 13 KB and gets no signal.
3. **Facts about progress carry no end date.** A `project` entry such as "release X is pending" is true for days. Nothing in the entry says when to check it again, and nothing in Bellwood ever brings it back for review. Removal depends on the PM noticing during an unrelated turn.
4. **The memory directory has no rules for the PM's own writes.** Caps exist only on the web path. No rule says that a topic file must be reachable from the persona, so files that nothing points to stay forever. Register files keep finished items because nothing says they should leave.
5. **The only safety net is user-built.** The weekly check was a schedule that the PM created for itself. When it failed, nothing in the product noticed or retried.

### The premise that failed

Two earlier fixes shared one premise. The premise is that the PM keeps memory lean if it is told to. The shipped prompt says "update, do not duplicate, delete wrong entries". The PM's own weekly check said "stay under 6 KB". Both failed, and the measured persona shows how. The largest entries follow the shipped template exactly, and growth went unnoticed for six days after one failed run. The evidence contradicts the premise. More prompt text would be a third fix on the same premise, so this design moves the rules into the daemon, where they run every time and do not depend on the model remembering them.

## Usage

This section shows what a PM, a user, and the daemon see once the mechanism ships. The type sketch in [Shape](#shape) follows from it.

A PM tries to save a persona that breaks the rules. Nothing is saved, and the error lists each problem:

```text
$ hub persona edit --reason "记下发版结论" --stdin < persona.md
性格设定没有保存，请改完再写回：
- 全文 12.9 KB，上限 6 KB
- 第 6 条 1.6 KB，单条上限 512 字节（为什么写进 --reason，细节挪到记忆目录子文件）
- 第 22 条是 project，缺复查日，写成 - [project YYYY-MM-DD] ...，最多 30 天后
```

A compliant persona looks like this. A `project` entry carries the day on which the PM must check it again:

```markdown
- [user] Co-maintainer of the product. Wants root-cause fixes, not patches.
- [feedback] Discuss before building. Ask before writing code.
- [project 2026-12-15] Release v0.6 is frozen until the demo.
- [reference] Release steps live in release.md in the memory directory.
```

When a review date arrives, a persona is over budget after an upgrade, or the memory directory drifts, the daemon wakes the PM with one system note:

```text
【系统】记忆体检：
- 第 3 条 project 到了复查日 2026-12-15
- 记忆目录 product-gaps.md 104 KB，单个文件上限 64 KB；已办完的条目删掉
- 记忆目录 old-notes.md、drafts/ 没有被性格设定提到；有用就在性格设定里加一条 reference 指向它，没用就删掉
处理完用 hub persona edit 写回。
```

In the web `Info` tab, the persona editor shows `4.4 KB of 6 KB` and the same list of problems. The user can still save. The user owns the PM, so the editor warns and does not block.

The daemon calls one pure function at each point:

```ts
// persona.ts, inside editPersonaIn when editor.actor === "pm"
const audit = auditPmMemory({ persona: next.text, dir: null, today: localDay(now()) });
const blocking = audit.findings.filter((f) => PM_MEMORY_RULES[f.kind].blocksPmWrite);
if (blocking.length > 0) throw fail("invalid", formatPmMemoryFindings(blocking));

// pm-memory-audit-loop.ts, on its own hourly tick
for (const pm of activePms(db)) {
	const audit = auditPmMemory({ persona: pm.persona, dir: listMemoryDir(pmMemoryDir, pm.id), today });
	if (audit.findings.length > 0) enqueueMemoryNoticeIn(ctx, p, pm, audit);
}
```

## Shape

### Data

The persona stays plain Markdown, so the user's editor, the file mirror, and vendor handover keep working. `auditPmMemory` parses it at the write boundary into typed entries, per boundary-discipline. A line that starts with `- [kind]` or `- [project YYYY-MM-DD]` starts an entry. Following non-blank, non-heading lines belong to that entry. Other text counts toward the budget only. The kind tags and ISO dates are already ASCII, so the parser works for a persona in any language.

```ts
// src/shared/pm-memory-audit.ts
export type PmMemoryKind = "user" | "feedback" | "project" | "reference";
export type LocalDay = string & { readonly __brand: "LocalDay" };

export type PmMemoryEntry =
	| { kind: Exclude<PmMemoryKind, "project">; line: number; bytes: number }
	| { kind: "project"; line: number; bytes: number; reviewBy: LocalDay | null };

export interface PmMemoryDirItem {
	name: string;
	bytes: number;
	isDir: boolean;
}

export type PmMemoryFinding =
	| { kind: "over_budget"; bytes: number }
	| { kind: "entry_too_long"; line: number; bytes: number }
	| { kind: "project_undated"; line: number }
	| { kind: "review_too_far"; line: number; reviewBy: LocalDay }
	| { kind: "review_due"; line: number; reviewBy: LocalDay }
	| { kind: "file_unreferenced"; name: string }
	| { kind: "file_too_large"; name: string; bytes: number }
	| { kind: "dir_over_total"; bytes: number };

export const PM_MEMORY_RULES = {
	over_budget: { blocksPmWrite: true },
	entry_too_long: { blocksPmWrite: true },
	project_undated: { blocksPmWrite: true },
	review_too_far: { blocksPmWrite: true },
	review_due: { blocksPmWrite: true },
	file_unreferenced: { blocksPmWrite: false },
	file_too_large: { blocksPmWrite: false },
	dir_over_total: { blocksPmWrite: false },
} as const satisfies Record<PmMemoryFinding["kind"], { blocksPmWrite: boolean }>;

export interface PmMemoryAudit {
	personaBytes: number;
	findings: readonly PmMemoryFinding[];
	digest: string;
}

export function auditPmMemory(input: {
	persona: string;
	dir: readonly PmMemoryDirItem[] | null;
	today: LocalDay;
}): PmMemoryAudit {
	throw new Error("not implemented");
}

export function formatPmMemoryFindings(findings: readonly PmMemoryFinding[]): string {
	throw new Error("not implemented");
}
```

New constants go in `src/shared/limits.ts`:

| Constant | Value | Why this value |
| --- | --- | --- |
| `PM_PERSONA_BUDGET_BYTES` | 6 KB | The PM and the user picked 6 KB as their own target, and the cleaned persona fits at 4.5 KB. |
| `PM_MEMORY_ENTRY_MAX_BYTES` | 512 | The cleaned persona averages about 204 bytes per entry, if its 4,496 figure uses the same unit as the 13,238 figure, which measures as bytes. 512 bytes holds about 170 CJK characters or about 80 English words. |
| `PM_MEMORY_REVIEW_MAX_DAYS` | 30 | Every progress fact gets checked at least monthly. A fact that stays true gets a new date. |
| `PM_MEMORY_AUDIT_TICK_MS` | 1 hour | Review dates have day resolution. |
| `PM_MEMORY_NOTICE_REPEAT_MS` | 7 days | An unchanged problem reminds again weekly, not every hour. |

The limits count UTF-8 bytes, not characters. A CJK character is 3 bytes and usually close to one token. An English word is about 5 bytes and about one token. Bytes therefore track context cost within roughly a third across languages, which characters do not (inferred from typical tokenizer ratios, not measured here). The existing caps already use bytes.

### Load-bearing decisions

- **One pure function owns every rule.** The hub gate, the hourly check, and the web meter call `auditPmMemory`. `PM_MEMORY_RULES` is the one table that says which findings block a PM write, per model-the-domain. Adding a rule adds a union member, and the `satisfies Record<...>` clause fails the build until the rule has a policy.
- **The gate sits where the PM writes.** `editPersonaIn` rejects a PM write that leaves any blocking finding, so the PM sees the problem in the same turn it creates it, per encode-lessons-in-structure. A PM write must produce a clean persona. A user write and a file write are recorded as today and surface in the next hourly check.
- **The why moves to `--reason`.** `persona_changes.reason` already stores each reason, and the `persona.changed` system message shows it in the conversation. The persona keeps only the rule.
- **The daemon owns the reminder.** `startMemoryAuditLoop` follows `startAgendaReminderLoop` in `src/daemon/ledger/pm-agenda-reminders.ts`. It wakes the PM through `enqueueSystemWakeupIn` with a new subject `{ kind: "pm.memory", digest }` in `src/shared/pm-notice.ts`. The dedupe ref is `pm-memory:<pmId>:<digest>:<repeat window>`. A second tick with the same findings finds the ref and does nothing, per make-operations-idempotent. Changed findings get a new digest and a new note.
- **The prompt cache is untouched.** The note is an appended conversation message. The system prompt changes only at the next session start, as today.
- **The daemon never deletes memory.** It reports. The PM decides what to delete. Persona deletions stay revertible through `persona_changes`.
- **A topic file must be reachable from the persona.** A new session does not list the memory directory, so a file the persona does not name is never read. The check is a plain substring match of each top-level name in the persona text, so it works in any language.

### What we delete

Per subtract-before-you-add, the same change removes:

- The `**为什么：**` and `**怎么用：**` requirement in `PM_MEMORY_PROMPT`.
- `truncatePmMemoryForPrompt`, `PM_MEMORY_TRUNCATION_HINT`, `PM_MEMORY_MAX_LINES`, and `PM_MEMORY_MAX_BYTES`. The PM can no longer write past the budget, and `MAX_PERSONA_BYTES` already caps user and file writes at 32 KB, which `ACP_FIRST_TURN_SYSTEM_PROMPT_RESERVE_BYTES` already reserves. Two size rules for one text would drift.
- `personaLoadHint` in `src/web/pm-persona.ts`, replaced by the audit meter.

### New memory prompt

`PM_MEMORY_PROMPT` becomes the text below. It stays Chinese, like every PM prompt, and the limits come from `src/shared/limits.ts`.

```text
# 怎么记事情

你有一份跨厂商的持久记忆，存在性格设定里，每次会话加载在提示词最后面（对话里后来有【系统】说明更新了性格设定或模式的，以最新的为准）。要记的事一律写进性格设定，不要只写进你自带的记忆。性格设定只放以后每次会话都用得上的结论，一条一行：

- [user | feedback | reference] <一句结论>
- [project YYYY-MM-DD] <一句结论>；日期是复查日，最多 ${PM_MEMORY_REVIEW_MAX_DAYS} 天后

- user：用户是谁（角色、专长、偏好）。
- feedback：用户对你干活方式的纠正或明确认可。
- project：没法从代码或 git 历史看出来的目标、进展或限制条件。到了复查日还成立就改日期，不成立就删。
- reference：外部资源入口，或记忆目录里某个子文件是干什么的。

为什么这么记、哪次纠正的，写进 --reason，改动历史里查得到，不写进条目。细节、清单和长流程放记忆目录的子文件，在性格设定里留一条 reference 指向它。登记类子文件只留没办完的。系统提示词、项目规矩文件和代码里已经有的不记。

改的时候先跑 hub persona show 看最新原文，在上面增删，再用 hub persona edit --reason "<为什么改>" --stdin 写回完整内容。写回时系统会检查：全文不超过 ${PM_PERSONA_BUDGET_BYTES / 1024} KB，每条不超过 ${PM_MEMORY_ENTRY_MAX_BYTES} 字节，project 带复查日且没过期。不合格不保存，报错会列出要改哪几条。到了复查日、超了上限或记忆目录有没人引用的文件时，系统会发【系统】提醒你整理。
```

The Worker-rules sentence ("长期项目规矩写进项目已有的规矩文件") and the "check that old files still exist" sentence stay as they are today.

## Synthesis decision

The brief for this step forbids subagents, so I wrote the candidates myself and skipped the cross-judge. The rubric:

1. The rules hold for any project, any language, and any vendor.
2. A violation reaches the writer at write time, not as a silent cut at load time.
3. Detection does not depend on a model call that can fail without anyone noticing.
4. The prompt cache holds.
5. No user data is deleted without a decision.
6. The public interface is small, and one owner holds each rule.

| Candidate | Shape | 1 | 2 | 3 | 4 | 5 | 6 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A. Write gate and daemon check | `auditPmMemory` blocks bad PM writes. An hourly check wakes the PM about due dates and directory drift. | Yes | Yes | Yes | Yes | Yes | One function, one table |
| B. Scheduled rewrite by a model | The daemon starts a periodic turn that asks a model to compact memory. | Yes | No | No, the same failure as the user's weekly schedule | Yes | No, a model rewrite can drop entries | A new session type and its own prompt |
| C. Load-time selection | Keep everything. At launch, load only the top entries by recency or relevance. | Needs embeddings or heuristics per language | No | Yes | No, the loaded set changes every session | Yes | A ranker and a store |
| D. Age-out by last edit | Drop entries untouched for N days. | Yes | No | Yes | Yes | No | Per-entry identity across full-text rewrites |

A is the base. From B, A takes the idea that the product, not the user, owns the trigger, but A keeps detection deterministic and leaves the edit to the PM. From D, A takes lifetimes by kind, but only `project` gets one, and the PM sets it explicitly. Durable user preferences never age out.

## Tradeoffs accepted

- We accept that a PM must clean an over-budget persona before it can save any new fact. In exchange, the persona cannot grow quietly. The error lists exactly which entries to fix, and one `persona edit` fixes all of them.
- We accept that a user can save an over-budget persona. In exchange, the owner of the PM is never blocked. The hourly check still asks the PM to clean it.
- We accept a substring match for "the persona mentions this file". A false match keeps a file that nothing really points to. We do not parse links, because the persona is free text in any language.
- We accept that old reasons leave with old history. `PERSONA_CHANGES_LIMIT` keeps the last 50 changes. A reason older than that is gone, while the rule it explains stays in the persona.
- We accept that duplication with the system prompt or `AGENTS.md` is not detected. The budget forces the PM to choose, and the prompt says not to record those rules. A text-similarity check would be a guess at meaning, and subtract-before-you-add rules out speculative validators.
- We accept one wakeup per week while a problem stays unresolved. In exchange, a failed cleanup cannot go silent.

## Alternatives considered

- **Lower `MAX_PERSONA_BYTES` to 6 KB and stop there.** It blocks growth but rejects user and file writes too, and it never surfaces stale facts. A persona of 6 KB that is half out of date is still the problem.
- **Keep load-time truncation and lower the limit.** Truncation hides the bloat from the PM and drops whatever happens to be last. The PM would lose recent entries without knowing.
- **Ship a built-in memory check as a default `hub schedule`.** It is the user's failed mechanism made default. A schedule runs a model turn even when nothing is wrong, and nobody notices its failures.

## Throughput checkpoint

- **Blocking first steps.** `src/shared/pm-memory-audit.ts`, the new constants in `src/shared/limits.ts`, and their unit tests. Every other piece calls `auditPmMemory`.
- **Independent workstreams.** After the blocking step, four slices touch disjoint files. The write gate is in `src/daemon/ledger/persona.ts`. The hourly check is a new `src/daemon/ledger/pm-memory-audit-loop.ts`, plus the notice subject in `src/shared/pm-notice.ts` and wiring in `src/daemon/daemon.ts`. The prompt rewrite and truncation removal are in `src/daemon/prompt.ts`, `src/daemon/pm-memory.ts`, and `src/daemon/launch.ts`. The web meter is in `src/web/pm-persona.ts`.
- **Shared mutable state.** At build time, `src/shared/limits.ts` and the shared index exports are shared, and the blocking step owns them. At runtime, three writers already serialize persona writes through the ledger `write()` transaction. The hourly check only reads the persona and appends wakeups keyed by a dedupe ref, so it adds no shared write.
- **Smallest safe decomposition.** One implementation Worker owns all four slices in one PR. The work is code-coupled, about a dozen files, and every slice tests against the same function. Logic review and real-environment review run in parallel after the push. The PR changes the PM system prompt, so real-environment review must compare `TokenUsage.cacheRead` before and after.

## Acceptance scenarios

1. A PM saves a 13 KB persona with `hub persona edit`. Nothing is saved, and the error names the size, each entry over 512 bytes, and each undated `project` entry.
2. A PM saves a compliant 4.5 KB persona. It is saved and takes effect.
3. A `project` entry reaches its review day. Within one hourly tick, the PM gets one system note that names the entry. A second tick with no change sends nothing.
4. The memory directory has a 104 KB file and a file the persona never names. Both appear in the same note.
5. A user saves an over-budget persona in the web `Info` tab. It is saved, and the editor shows the meter and the list of problems.
6. After an upgrade, a PM whose stored persona is 13 KB starts a session. The persona loads in full, and the first hourly tick sends a cleanup note.
7. A PM edits its persona in the middle of a session. The next turn's `TokenUsage.cacheRead` matches the turn before the edit.

## Open questions and risks

- Is 6 KB the right budget for every user, or should the user be able to raise it per PM? A setting adds surface. I recommend the fixed constant until a second user hits it.
- Should a user's own web save also be blocked? I recommend a warning only. The user is the PM's owner.
- Should `review_due` block an unrelated PM write? This design says yes, so a PM cannot postpone cleanup forever. The cost is one extra edit when the PM wants to save something urgent.
- The user's PM still has its own weekly memory schedule. After this ships, that schedule duplicates the product check. Deleting it is a user decision, not part of this change.

## Next implementation step

Write `auditPmMemory` and its tests against the scenarios above, with `experiments/pm-memory-budget/audit-persona.mjs` as the reference behavior.
