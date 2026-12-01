# Unified agent prompts, lean memory, project Worker roles, and their evaluation

> Snapshot: 2026-12-01 (commit `f0e0b653`)

Bellwood users want every agent to be the same product capability with a different memory and workspace, so they can shape a Project Manager (PM) or a kind of Worker by editing memory instead of rewriting prompts, and so that memory stays short and current without anyone babysitting it. This document is the plan for that change. It covers the unified system prompt (two sections shared by every agent of a kind, then two per-agent sections), the memory validator and reminders shared by PM memory and project Worker role memory, the `hub role` commands, and the evaluation that proves the change helps. It stops before implementation. No product code changes with this document.

## User goal

The user's words, in order:

1. 「我认为，你只需要加载agents.md,这是项目约束，不绑定工作流程；memery索引，索引到各个文件，按需求加载；然后是代码库 skill system mcp tool这些上下文；而作为我们bellwood的产品区分pm的就只有索引内容，和工作区」
2. 「我们要更抽象一点，项目经理的能力都是一样的，这一点是确定的，项目经理存的记忆加上它的工作区其实就决定了它」「我说的工具是指我们的hub工具」
3. 「这里算一处过度设计吗，因为既然是自动加载的直接写进来不就好了」
4. 「对，我的意思是这样，就是worker也是锁定在这个项目，不共用会话，只不过他们有自己的一个记忆，事实上这不会冲突，这个记忆或者说规则只能由项目经理改，不然同一类worker运行的时候会有冲突；这样的好处就是我可以自己去管理审查的worker每次给它注入的文件是什么，并且你不需要再提示它了」「我觉得只需要注入记忆就行了，和pm一样它有记忆知道要去读什么通用的文件，那如果是这次任务专属的，需要项目经理在提示词里面说清楚」
5. 「本身的改动其实不算特别大，我们本来的worker不就提示词不一样吗；所有的提示词都由身份，pm啊，worker啊这些代表它在产品里面的位置；能力，怎么用，什么时候用，要写清楚；记忆性格设定worker和worker的区别就只在这里；记忆都是一段每次都要加载的和索引；要设计好记忆的防腐化和膨胀，我们现在记忆里面每次的理由实在太多了，有点恶心；结合pstack去做；这样的话pm有了管理worker，查看worker的能力，这一点怎么设计也挺重要的」
6. 「我觉得对于一些需要看效果的地方，我们没有评测这不是很好，比如你改了怎么证明记忆效果是有效的，怎么证明效果变好了」「适合我们的是什么？」

The smallest change that meets this goal: rebuild the system prompt from four sections in cache order (identity and the `hub` manual shared by every agent of a kind, then the agent's workspace and memory), replace the memory-writing template with a validator that rejects narrative and expired facts at write time, add project Worker roles as memory-only objects the PM manages through `hub role`, and extend `pnpm eval` with blind scenarios that measure recall, bloat, and role effect before and after.

## What we measured

All numbers below were measured in this worktree on 2026-12-01 unless marked otherwise.

**System prompt today.** Built with `buildLaunchPrompt` for a Claude PM with an empty persona: 15,100 bytes. The mode section alone (`buildPmModePrompt`) is 7,101 bytes (`manage_only`) or 7,279 bytes (`hands_on`). `HUB_USAGE_PROMPT` is 3,741 bytes, `PM_MEMORY_PROMPT` 1,538, `PM_COMMON_RULES` 922, the PM checklist rule 565. A Worker system prompt is 6,245 bytes.

**Shared prefix across PMs.** `roleSection` puts the PM's name in its first sentence, so two PMs on the same vendor share only the first ~100 bytes of system prompt. The task graph skill pointer embeds a per-session launch path (`taskGraphSkillFile(dir)`) in the middle of the mode section, so even one PM's restarts differ from that point on.

**Persona bloat.** From `/tmp/memory-bloat/persona-2026-12-01-before.md` (private, not committed), measured with a throwaway script:

| Measure | Value |
| --- | --- |
| Total | 13,238 bytes, 26 entries |
| Entry kinds | 18 `feedback`, 5 `project`, 2 `user`, 1 `reference` |
| Bytes from `**为什么：**` to entry end | 7,380 bytes, 55.7% of total |
| Largest entries | 1,626, 1,037, 991, 971, 950, 872 bytes |
| Entries over 512 / 300 / 200 bytes | 10 / 14 / 20 |
| Rule heads only (text before `**为什么`) | 5,832 bytes total, largest 557, median about 175 |
| Rule heads over 512 / 300 / 200 bytes | 1 / 5 / 13 |
| After a manual cleanup (from `/tmp/memory-bloat/context.md`) | 4,496, 22 entries |

The same notes record that the PM's memory directory held about 240,000 characters, that one register file was 106,000 characters with 39,000 describing fixed items, that nine files and several directories were referenced by nothing, that three persona entries described finished or replaced work, and that the PM's self-made weekly memory check failed on 2026-11-25, after which the persona grew to 13 KB in six days.

**Memory directory.** The PM prompt never states the memory directory path. `withPmMemoryAddDir` only adds `state/pm-memory/<pmId>/` to the session's writable directories. The web lists only top-level regular files (`collectSubfile` skips directories), so anything the PM writes into a subdirectory is invisible to the user. `writePmMemoryFile` enforces 50 files, 64 KB per file, and 1 MB total, but only the web API calls it.

**Evaluation.** `pnpm eval compare` in real mode hard-codes the Claude binary (`realClaude`), `vendor: "claude"` in `toTrialOutcome`, and one probe model. Trials replay Workers from recorded reports, so no scenario measures what a real Worker does with its prompt. `Facts.tools` already records the PM's tool calls (including file reads) and `Facts.personaChanges` records every memory write, which is what recall and bloat checks need.

## How it works today

**Prompt assembly.** `buildLaunchPrompt` in `src/daemon/prompt.ts` concatenates, for a PM: `roleSection` (Bellwood, the three tiers, the PM's name), `projectSection`, `buildPmModePrompt` plus `PM_COMMON_RULES` (a five-step workflow that decides "do it yourself" versus "send to a Worker" by elapsed time and token cost, with two variants by mode), `checklistRuleSection`, `PM_MEMORY_PROMPT` (the typed-entry template that requires `**为什么：**` and `**怎么用：**`), `HUB_USAGE_PROMPT`, the persona, and the `AGENTS.md` note. `buildWorkerSystemPrompt` concatenates `workerRoleSection` (includes the PM's name), report format, rules, checklist rule, `WORKER_HUB_USAGE_PROMPT`, and the project. The side chat prompt (`buildSideChatSystemPrompt`) is a short custom string plus the persona. The launch fingerprint excludes persona and mode, so a memory edit reaches a live PM as an appended `personaUpdateNote`, and the cached prefix holds until the next session start.

**Memory store.** `pms.persona` is the source of truth. `createLedgerPersona` in `src/daemon/ledger/persona.ts` writes `persona_changes` (actor `user`, `pm`, or `file`, plus reason, mode, vendor, model, effort before and after), then mirrors the text to `personas/<id>.md` and `state/pm-memory/<pmId>/MEMORY.md`. `reconcilePmMemoryIndex` reads `MEMORY.md` back, so a hand edit becomes a `file` change. `truncatePmMemoryForPrompt` cuts the text at 200 lines or 25 KB in three places (`launch.ts` twice, `launch-context.ts` once). `src/web/pm-persona.ts` shows `personaLoadHint` near that limit, and `PmMemoryFilesGroup.tsx` edits top-level topic files.

**Hub permissions.** `HUB_COMMAND_ROLES` in `src/shared/hub.ts` lists which agent roles may call each command, `hubCommandAllowed` enforces it at the hub entry, and `SIDE_CHAT_HUB_COMMANDS` narrows the side chat to read-only commands. `OWNER_ONLY_HUB_COMMANDS` in `src/shared/feishu.ts` blocks Feishu guests from owner commands such as `persona.edit`. The prompt's command list (`HUB_USAGE_PROMPT`) is hand-written separately from the CLI registry (`src/hub/registry.ts`).

**Workers.** A Worker's system prompt is identical for every Worker of a PM except for vendor-specific lines. Everything task-specific arrives in the first message. A task graph step can set `vendor`, `model`, `effort`, `readonly`, `caps`, and `review`. The Worker OS sandbox denies reads of Bellwood's data directory, so a Worker cannot read anything under `state/`.

**Evaluation.** `test/eval/` (`pnpm eval`) runs Tier 1 harness checks against a mock model server for all vendors, and Tier 2 paired `base` versus `head` replays with a real PM, replayed Workers, a fake `gh`, an external `--holdout-dir`, `pass^k` scoring, a baseline JSONL ledger, and a prompt-cache prefix probe (`docs/product-eval-design.md`).

## Why it bloats and drifts

Each symptom traces back to a Bellwood decision, not to one PM's habits.

1. **Our template makes entries long.** `PM_MEMORY_PROMPT` asks every `feedback` and `project` entry for a why and a how. Those tails are 55.7% of the measured persona. `persona_changes.reason` already stores a reason per change, so the why has a home that does not load every session.
2. **Nothing checks size where the PM writes.** The 25 KB limit is a silent cut at load time, about five times the 6 KB target the user and PM chose. The PM wrote 13 KB and got no signal.
3. **Short-lived facts carry no end date.** Nothing marks a progress fact as temporary, and nothing brings it back for review.
4. **The memory directory is unaddressed.** The PM prompt does not say where the directory is or how files relate to the persona. Files nobody references stay forever, and subdirectories are invisible on the web.
5. **The only safety net was user-built.** The weekly check was a schedule the PM made for itself. When it failed, nothing noticed.

**The premise that failed.** Two earlier fixes shared one premise: a PM keeps memory lean if it is told to. The shipped prompt says "update, do not duplicate, delete wrong entries", and the PM's own schedule said "stay under 6 KB". Both failed, and the largest entries follow our template exactly. More prompt text would be a third fix on the same premise, so this design moves the rules into a validator that runs on every write and a daemon check that runs without a model, per encode-lessons-in-structure.

**The prompt has the same root cause one level up.** The PM prompt hard-codes a workflow (five steps, a time-and-token dispatch rule, two modes) that the user does not want bound to the product. Project-specific process belongs in `AGENTS.md` and in memory, which is exactly what the user said in quotes 1 and 2.

## Usage

This section is what a PM, a Worker, a user, and the daemon see once everything ships. [Shape](#shape) derives from it.

### A PM system prompt

The user's three parts (identity and workspace, `hub` capabilities, memory) become four prompt sections, because identity and workspace split for cache order. Sections 1 and 2 are byte-identical for every PM on the same vendor, so they form one cached prefix across PMs and restarts. Sections 3 and 4 hold everything that makes this PM itself.

```text
# 你在产品里的位置                        <- 1. identity (same for every PM)
你是 Bellwood（用户的本地 Agent 工作台）里的项目经理。Bellwood 里有三层：总助 → 项目经理 → Worker……
项目怎么做事由项目自己的规矩文件和你的记忆决定，产品不替项目定流程……

# hub 能力说明书                          <- 2. hub manual (same for every PM on this vendor)
- **派 Worker**：`hub worker start --title <标题> [--role <角色>] ... --stdin`
  - 做什么：开一个独立会话的子 Agent 干一件事，看不到你和用户的聊天。
  - 什么时候用：要单独一个会话做完的事……
  - 用户能看到：工作台多一张 Worker 卡片，……
- **记忆**：`hub memory show` / `hub memory set --reason "<为什么改>" --stdin`
  ……
- **Worker 角色**：`hub role list|show|set|remove`
  ……

# 你的工作区                              <- 3. workspace (this PM)
- 你是项目经理“研发助理”。
- 项目：demo，主文件夹 /work/demo，附加文件夹：没有。
- 记忆目录：/Users/me/.agent-hub/state/pm-memory/7。索引里不带前缀的路径在这个目录里，带 repo: 的路径相对主文件夹。
- 本项目的 Worker 角色：审查（只读审查一个分支）、发版（按发版清单出版本）。
- 任务图手册：/Users/me/.agent-hub/state/launch/412/task-graph.md

# 你的记忆                                <- 4. memory (this PM)
- [rule] 用户是产品共同维护者，要根因修复，不要补丁。
- [rule] 先讨论再动手写代码。
- [until 2026-12-15] v0.6 发版冻结到演示结束。
- [index] release.md：发版或改版本号前读。
- [index] gaps/open.md：排产品缺口优先级时读。
```

### A Worker started with a role

```text
$ hub worker start --title "审查 #570" --role 审查 --readonly --stdin <<'EOF'
审查分支 hub/2250-xxx 上的 PR #570，重点看迁移脚本。
EOF
已派 Worker #2301（审查 #570，角色：审查 r4）。
```

The Worker's system prompt has the same identity and hub sections as every other Worker, then:

```text
# 你的工作区
- 项目经理“研发助理”派你来干活。项目：demo，主文件夹 /work/demo。
- 你的角色：审查。角色记忆里提到的文件在 /Users/me/.agent-hub/state/launch/2301/role-memory/（只读副本）。索引里不带前缀的路径在这个目录里，带 repo: 的路径相对你的工作目录。

# 你的记忆
- [rule] 结论第一行写 PASS 或 FAIL，附验证的提交号。
- [index] repo:REVIEW.md：开审前读。
- [index] checklist.md：逐条过一遍再下结论。
```

A Worker without `--role` gets no memory section and behaves as today.

### PM role management

```text
$ hub role list
审查  只读审查一个分支            1.1 KB  2 个文件  r4  最近：#2301 做完了、#2288 有问题
发版  按发版清单出版本            0.8 KB  1 个文件  r2  最近：#2270 做完了

$ hub role show 审查
角色：审查（只读审查一个分支），r4，改于 2026-11-30（用户）
记忆目录：/Users/me/.agent-hub/state/role-memory/3/12/
记忆体检：没问题
--- 记忆 ---
- [rule] 结论第一行写 PASS 或 FAIL，附验证的提交号。
……
--- 文件 ---
checklist.md  2.4 KB
--- 最近 5 个 Worker ---
#2301  做完了  2026-12-01  审查 #570
……

$ hub role set 审查 --summary "只读审查一个分支" --reason "用户要求结论附提交号" --stdin < role.md
已保存角色“审查”（r5）。之后派的 Worker 生效，已在跑的不受影响。
```

A Worker that tries any `role` command is refused at the hub entry, the same way it is refused `worker start` today.

### A rejected memory write

```text
$ hub memory set --reason "记下发版结论" --stdin < memory.md
记忆没有保存，请改完再写回：
- 全文 12.9 KB，上限 6 KB
- 第 6 条 1.6 KB，单条上限 300 字节：只写结论，为什么写进 --reason，细节挪到记忆目录的文件里再加一条 [index]
- 第 22 条没有开头标记：用 [rule]、[index] 或 [until YYYY-MM-DD]
- 第 9 条 [until 2026-11-28] 已过期：还成立就改日期，不成立就删
只要全文比原来短，并且没有写出新的不合格条目，就能先存下：可以分几次删、改，旧的不合格条目留到下次再改。
```

### A reminder

When the hourly check finds problems the PM has not seen, the PM's next incoming message carries one appended line (after the agenda footer, so the cached prefix holds):

```text
【系统】记忆体检有 3 项待整理（你的记忆 1 项，角色“审查” 2 项），跑 hub memory show 或 hub role show <名字> 看详情。
```

### Web

The PM `Info` tab's `Persona` row becomes `Memory`. It shows the resident text, a meter (`4.4 KB of 6 KB`), the same findings the hub prints, and the file tree with subdirectories, each file tagged `indexed` or `not indexed`. Saving with findings is allowed after one confirmation. A new `Worker roles` row lists the project's roles and opens the same editor for each role, plus its recent Workers.

## Shape

### Prompt model

One function builds every system prompt from a typed seat, per model-the-domain. The seat kind decides sections 1 and 2. Only sections 3 and 4 read per-agent data.

```ts
// src/shared/agent-seat.ts
export type AgentSeatKind = "pm" | "side_chat" | "worker";

export type AgentSeat =
  | { kind: "pm"; pm: SeatPm; project: ProjectCard | null; memory: SeatMemory; roles: readonly RoleCatalogLine[] }
  | { kind: "side_chat"; pm: SeatPm; project: ProjectCard; memory: SeatMemory }
  | { kind: "worker"; pm: SeatPm; project: ProjectCard; role: SeatRole | null };

export interface SeatPm { id: PmId; name: string }
export interface SeatMemory { dir: string; resident: string }
export interface SeatRole { name: string; revision: number; snapshotDir: string; resident: string }
export interface RoleCatalogLine { name: string; summary: string }

// src/daemon/prompt.ts
export function buildSystemPrompt(seat: AgentSeat, vendor: AgentVendor, env: { cwd: string; launchDir: string }): string {
  // [identitySection(seat.kind), renderHubManual(seat.kind, vendor), workspaceSection(seat, env), memorySection(seat)]
  throw new Error("not implemented");
}
```

`LaunchContext` keeps its role-specific fields, and `getLaunchContext` builds the seat. `buildLaunchPrompt`, `buildWorkerSystemPrompt`, `buildSideChatSystemPrompt`, and `buildFingerprintPrompt` collapse into `buildSystemPrompt` plus a fingerprint variant that blanks `memory.resident`, `role.resident`, and `roles`.

**The hub manual is one table.** Today the prompt's command list and the CLI registry are a hand-synced pair. The manual becomes a table keyed by capability, rendered per seat, with a test that fails when a command a seat may call is missing from that seat's manual or present in another seat's, per the hand-synced-list red flag.

```ts
// src/shared/hub-manual.ts
export interface HubCapability {
  readonly id: string;
  readonly commands: readonly HubCommand[];
  readonly seats: readonly AgentSeatKind[];
  readonly usage: (vendor: AgentVendor) => string;
  readonly what: string;
  readonly when: string;
  readonly visible: string;
}
export const HUB_MANUAL: readonly HubCapability[] = [/* worker, graph, ask, memory, role, router, schedule, project, models, status, checklist */];
export function renderHubManual(seat: AgentSeatKind, vendor: AgentVendor): string {
  throw new Error("not implemented");
}
```

Each entry states what the capability does, when to use it, and what the user and the Router see when it runs (quote 5). No entry prescribes a development process. Commands in `HUB_HELP_ONLY_COMMANDS` stay out of the manual so adding them never moves the cached prefix, as today.

**What identity keeps.** Product position (three tiers, Workers cannot see the chat, the Router mirrors cards and reports), message-source tags, the file-link convention, "use one language with the user", "do not use vendor built-in subagents", and one sentence that the project's own rule files and memory decide process. Worker identity also keeps the report format and Worker rules, which are product contracts the daemon parses.

**What moves.** The PM's name, project, folders, memory directory path, role catalog, task graph manual path, and the `AGENTS.md` note move to section 3. They are the only per-PM bytes before the memory.

**Why the Router is not a seat.** The Router (总助) routes across projects and computers in stateless single turns. It has no single-project workspace, no memory directory, and no roles, and its prompt (`src/daemon/router/prompt.ts`) is already one shared text plus a bounded fleet digest. Adding it to `AgentSeatKind` would add a seat whose sections 3 and 4 are always empty. This change only removes the leftover PM `mode` from the Router prompt and digest.

### Memory model

PM memory and role memory are one concept with two owners, per redesign-from-first-principles.

```ts
// src/shared/memory.ts
export type MemoryOwner =
  | { kind: "pm"; pmId: PmId }
  | { kind: "role"; projectId: ProjectId; roleId: WorkerRoleId };

export type LocalDay = string & { readonly __brand: "LocalDay" };

export type MemoryTag = { kind: "rule" } | { kind: "index" } | { kind: "until"; day: LocalDay };

export interface MemoryEntry {
  line: number;
  tag: MemoryTag | null;
  text: string;
  bytes: number;
}

export interface MemoryTreeItem {
  path: string;          // POSIX path relative to the memory directory, at most MEMORY_TREE_MAX_DEPTH segments
  bytes: number;
  isDir: boolean;
}

export function parseMemory(resident: string): { entries: readonly MemoryEntry[]; looseBytes: number } {
  throw new Error("not implemented");
}
```

An entry starts at a line `- [rule] `, `- [index] `, or `- [until YYYY-MM-DD] `, and continues over following non-blank lines that are not another list item or a heading. Headings and blank lines are allowed and count toward the total only. The tags and ISO dates are ASCII, so parsing works for memory in any language. A list item with any other tag, or none, is an entry with `tag: null`.

**Paths in an index.** A path in an `[index]` entry without a prefix is relative to the owner's memory directory, which the workspace section names. A path written as `repo:<path>` is relative to the agent's working directory (the PM's main folder, or the Worker's worktree). The prefix is ASCII and fixed, so a memory file and a repository file with the same name never collide. Only unprefixed paths count toward the "indexed" test, because the validator cannot see a Worker's future worktree.

**Storage.** Unchanged for the PM: `pms.persona` stays the source of truth, `persona_changes` the history, `state/pm-memory/<pmId>/MEMORY.md` the mirror. Roles get the same shape: `worker_roles.memory` is the source of truth, `worker_role_changes` the history, and `state/role-memory/<projectId>/<roleId>/MEMORY.md` the mirror. `src/daemon/pm-memory.ts` becomes `src/daemon/memory/store.ts`, keyed by `MemoryOwner` instead of `PmId`, and gains a bounded recursive `tree(owner)`. The reconcile logic in `persona.ts` moves into the store and serves both owners. Role directories are keyed by `roleId`, so renaming a role never moves files.

**Access by seat.** Only the PM writes memory directories. Every other seat reads a copy, per separate-before-serializing-shared-state, and no OS sandbox changes.

| Seat | What it reaches | How |
| --- | --- | --- |
| PM | `state/pm-memory/<pmId>/` and `state/role-memory/<projectId>/`, writable | `withMemoryAddDirs` (renamed from `withPmMemoryAddDir` in `src/daemon/driver/pm-memory-dirs.ts`) calls `ensurePmMemoryDir` and `ensureRoleMemoryProjectDir` first, then adds both to `addDirs`. A directory must exist before launch because some vendors and `bwrap` bind mounts reject or drop a missing path. Both callers use it: `base-driver.ts` and the handover runner (`src/daemon/handover/runner.ts`, which calls `withPmMemoryAddDir` today before forking a session). |
| Side chat | A copy of the PM memory directory in `state/launch/<session>/pm-memory/` | The side chat is a read-only Worker whose sandbox denies `state/` except its own launch directory. The launch preparer copies the PM directory (bounded by `MEMORY_PM_TREE_MAX_BYTES`) there, and the side chat seat's `SeatMemory.dir` points at the copy, so every `[index]` path in its prompt resolves. |
| Worker with a role | A copy of the role directory in `state/launch/<session>/role-memory/` | Same copy step, bounded by `MEMORY_ROLE_TREE_MAX_BYTES`. `SeatRole.snapshotDir` points at it. |
| Worker without a role | Nothing | No copy, no memory section. |

A Worker or side chat therefore cannot change memory even by writing files, because what it reaches is a copy. Concurrent Workers of one role share nothing writable. One helper, `materializeMemorySnapshot(owner, launchDir)` in `src/daemon/memory/store.ts`, does the copy for both seats.

### Memory validator

One pure function owns every rule, called by the hub write gate, the daemon check, and the web meter, per boundary-discipline.

```ts
// src/shared/memory-audit.ts
export type MemoryFinding =
  | { kind: "resident_over_budget"; bytes: number; limit: number }
  | { kind: "entry_too_long"; line: number; bytes: number; limit: number }
  | { kind: "entry_untagged"; line: number }
  | { kind: "until_bad_date"; line: number; raw: string }
  | { kind: "until_too_far"; line: number; day: LocalDay; limit: number }
  | { kind: "until_expired"; line: number; day: LocalDay }
  | { kind: "file_not_indexed"; path: string }
  | { kind: "file_too_large"; path: string; bytes: number; limit: number }
  | { kind: "tree_over_budget"; bytes: number; limit: number }
  | { kind: "tree_over_count"; count: number; limit: number };

export const MEMORY_RULES = {
  resident_over_budget: { scope: "resident", blocksAgentWrite: true },
  entry_too_long: { scope: "entry", blocksAgentWrite: true },
  entry_untagged: { scope: "entry", blocksAgentWrite: true },
  until_bad_date: { scope: "entry", blocksAgentWrite: true },
  until_too_far: { scope: "entry", blocksAgentWrite: true },
  until_expired: { scope: "entry", blocksAgentWrite: true },
  file_not_indexed: { scope: "tree", blocksAgentWrite: false },
  file_too_large: { scope: "tree", blocksAgentWrite: false },
  tree_over_budget: { scope: "tree", blocksAgentWrite: false },
  tree_over_count: { scope: "tree", blocksAgentWrite: false },
} as const satisfies Record<MemoryFinding["kind"], { scope: "resident" | "entry" | "tree"; blocksAgentWrite: boolean }>;

export interface MemoryAudit {
  residentBytes: number;
  findings: readonly MemoryFinding[];
  digest: string;
}

export function auditMemory(input: {
  owner: MemoryOwner["kind"];
  resident: string;
  tree: readonly MemoryTreeItem[] | null;
  today: LocalDay;
}): MemoryAudit {
  throw new Error("not implemented");
}

export type MemoryWriteVerdict = { ok: true } | { ok: false; findings: readonly MemoryFinding[] };

/** An agent write passes when it has no blocking finding, or when it is strictly shorter and every blocking entry in it appears verbatim in the previous text. */
export function agentMemoryWriteVerdict(previous: string, next: string, today: LocalDay): MemoryWriteVerdict {
  throw new Error("not implemented");
}

export function formatMemoryFindings(findings: readonly MemoryFinding[], locale: "zh" | "en"): string {
  throw new Error("not implemented");
}
```

Load-bearing decisions:

- **Rules are a table.** Adding a finding adds a union member, and `satisfies Record<...>` fails the build until it has a policy, per model-the-domain.
- **A shrinking write passes, and the error says exactly when.** `agentMemoryWriteVerdict` accepts a text that is strictly shorter than the previous one and whose blocking entries all existed verbatim before. Entries rewritten into compliant form are not blocking, so one write may delete some entries and fix others. A PM that inherits a 13 KB legacy persona can shrink it over several writes and never add a new non-compliant entry while doing so. The hub error states the same rule in the same terms ("全文比原来短，并且没有写出新的不合格条目"), never a looser "deleting always works".
- **Agents are gated, people are warned.** `hub memory set` and `hub role set` reject when the verdict is not `ok`. Web saves and file reconciles store the text and surface the same findings. `MAX_PERSONA_BYTES` (32 KB) stays the absolute storage cap for every writer.
- **No narrative detector.** Reasons and stories cannot be detected reliably in every language. The entry cap is the structural lever: one entry holds about one sentence, so a reason has nowhere to go but `--reason`. This is the "zero narrative" rule made enforceable, per subtract-before-you-add.
- **Index reachability is a substring test.** A topic file counts as indexed when its relative path appears anywhere in the resident text. A new session never lists the directory, so a file the resident text does not name is never read.
- **Legacy memory upgrades in one rewrite.** Memory written before PR 3 uses `[user]`, `[feedback]`, `[project]`, and `[reference]`, which all parse as `tag: null`. Under the verdict rule, a shorter write passes, but the first write that adds an entry makes every legacy entry blocking, so the PM must retag the whole text once, even when it is under 6 KB. The cost is one `hub memory set` per PM (22 entries in the measured cleaned persona). The error for `entry_untagged` therefore ends with the mapping: `[user]` and `[feedback]` become `[rule]`, `[reference]` becomes `[index]`, `[project]` becomes `[until YYYY-MM-DD]` or `[rule]`. The first hourly check after the upgrade reminds every PM with legacy entries, so the retag usually happens before the user asks for anything. User web saves are never blocked by it. Decision P3 weighs this cost.
- **Duplication with `AGENTS.md` or the system prompt is not detected.** The budget forces a choice, and the hub manual says not to record what those already state. A similarity check would guess at meaning.

### Reminders

`startMemoryAuditLoop` in `src/daemon/ledger/memory-audit-loop.ts` ticks hourly. For each active PM it audits the PM's memory and every role of its project, and keeps one row per owner that has findings:

```sql
-- migrations/0066_memory_audit_state.sql (sketch)
CREATE TABLE memory_audit_state (
  owner_key     TEXT    PRIMARY KEY CHECK (owner_key GLOB 'pm:[0-9]*' OR owner_key GLOB 'role:[0-9]*'),
  pm_id         INTEGER NOT NULL REFERENCES pms (id),
  digest        TEXT    NOT NULL,
  finding_count INTEGER NOT NULL CHECK (finding_count > 0),
  first_seen_at INTEGER NOT NULL,
  notified_at   INTEGER,
  updated_at    INTEGER NOT NULL
) STRICT;
CREATE INDEX memory_audit_state_pm ON memory_audit_state (pm_id);
```

A clean audit deletes the owner's row, so the table holds at most one row per PM plus one per role with findings. A changed digest resets `first_seen_at` and clears `notified_at`. Archiving a PM or a role deletes its rows. When a PM has any owner whose digest is new, or unchanged for `MEMORY_REMINDER_REPEAT_MS`, the next message delivered to that PM carries one appended line through the existing delivery suffix in `src/daemon/ledger/pm-delivery.ts`. Delivery marks `notified_at`, and a requeued or cancelled delivery rolls it back the way `invalidateReclaimedAgendaIn` rolls back the agenda cursor, per make-operations-idempotent. Before PR 4 lands, only `pm:` owners exist.

The daemon never deletes or rewrites memory. It reports, and the PM decides. History stays revertible through `persona_changes` and `worker_role_changes`.

### Project Worker roles

A role is a named memory inside one project. It has no launch settings, per quote 5 ("worker和worker的区别就只在这里").

```sql
-- migrations/0067_worker_roles.sql (sketch)
CREATE TABLE worker_roles (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES projects (id),
  name        TEXT    NOT NULL,
  summary     TEXT    NOT NULL,
  memory      TEXT    NOT NULL DEFAULT '',
  revision    INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX worker_roles_active_name ON worker_roles (project_id, name) WHERE archived_at IS NULL;

CREATE TABLE worker_role_changes (
  id             INTEGER PRIMARY KEY,
  role_id        INTEGER NOT NULL REFERENCES worker_roles (id),
  actor          TEXT    NOT NULL CHECK (actor IN ('user', 'pm', 'file')),
  session_id     INTEGER,
  text_before    TEXT    NOT NULL,
  text_after     TEXT    NOT NULL,
  summary_before TEXT    NOT NULL,
  summary_after  TEXT    NOT NULL,
  reason         TEXT,
  created_at     INTEGER NOT NULL
) STRICT;

ALTER TABLE workers ADD COLUMN role_id INTEGER REFERENCES worker_roles (id);
ALTER TABLE workers ADD COLUMN role_revision INTEGER;
ALTER TABLE task_graph_steps ADD COLUMN role TEXT;
```

```ts
// src/shared/hub.ts additions
"role.list": Record<string, never>;
"role.show": { name: string };
"role.set": { name: string; summary?: string; text: string; reason: string };
"role.remove": { name: string; reason: string };
// "worker.start" gains role?: string; CreateTaskGraphNodeInput and PatchTaskGraphNodeInput gain role?: string | null.

// src/daemon/ledger/worker-roles.ts
export function createLedgerWorkerRoles(ctx: LedgerContext, store: MemoryStore) {
  return {
    list(projectId: ProjectId): WorkerRoleView[] { throw new Error("not implemented"); },
    show(projectId: ProjectId, name: string): WorkerRoleDetail { throw new Error("not implemented"); },
    set(actor: RoleEditor, projectId: ProjectId, name: string, input: { summary?: string; text: string; reason: string | null }): WorkerRoleChange { throw new Error("not implemented"); },
    remove(actor: RoleEditor, projectId: ProjectId, name: string, reason: string | null): void { throw new Error("not implemented"); },
    resolveForDispatch(projectId: ProjectId, name: string): { roleId: WorkerRoleId; revision: number } { throw new Error("not implemented"); },
  };
}
type RoleEditor = { actor: "user" } | { actor: "pm"; session: AgentSessionRow };
```

**Permission boundary**, enforced where each caller enters, per boundary-discipline:

| Caller | `role.list` / `role.show` | `role.set` / `role.remove` | Where enforced |
| --- | --- | --- | --- |
| PM of the project | yes | yes | `HUB_COMMAND_ROLES` (`["pm"]`) plus ledger check that the role's `project_id` is the PM's active project |
| PM of another project | no | no | same ledger check |
| Worker (any role) | no | no | `hubCommandAllowed` at the hub entry, before any ledger call |
| Side chat | yes | no | `SIDE_CHAT_HUB_COMMANDS` |
| Feishu guest turn | yes | no | `OWNER_ONLY_HUB_COMMANDS` gains `role.set`, `role.remove`, `memory.set` |
| User in the web | yes | yes | `src/daemon/ui-server/` routes, the same user session checks as persona edits |

**Names and summaries** are parsed at the hub and web boundary by `checkWorkerRoleName` and `checkWorkerRoleSummary` in `src/shared/`, so the catalog line and CLI output cannot break. A name is 1 to `WORKER_ROLE_NAME_MAX_CHARS` (24) characters with no whitespace, control characters, path separators, brackets or parentheses of either width, colons, commas, or the enumeration comma `、`, and it cannot start with `-`. A summary is 1 to `WORKER_ROLE_SUMMARY_MAX_CHARS` (30) characters on one line with no control characters and no parentheses of either width. Names compare after Unicode NFC normalization.

`role.set` is an idempotent upsert: the same name and text produce no change and no revision, per make-operations-idempotent. `role.remove` archives the row and keeps its directory, so the web can restore it.

**Dispatch.** `hub worker start --role <name>` and a step's `"role"` resolve the name at dispatch time and store `role_id` and `role_revision` on the Worker. An unknown role fails the dispatch with the list of known roles. A graph step stores the name, so editing a role between graph creation and dispatch takes effect, and archiving it fails that step's dispatch with a clear error to the PM.

**Launch.** One Worker session sees one role revision for its whole life. On the session's first launch, `materializeMemorySnapshot` writes the role's resident text at `workers.role_revision` and its files into `state/launch/<session>/role-memory/`, plus a `.revision` marker. Every later launch of the same session (a daemon restart, a crash recovery, a resume) finds the marker and reuses the snapshot, and the system prompt reads its memory section from the snapshot's `MEMORY.md`, never from the live row. If the snapshot is gone, the resident text is rebuilt from `worker_role_changes.text_after` at that revision, and retention never prunes a revision that an unended Worker references. Only a new Worker resolves the latest revision. Role memory is excluded from the launch fingerprint, as persona is today, so a role edit never restarts a running Worker. The same reuse rule applies to the side chat's PM memory copy.

**PM visibility of Workers.** The PM manages roles by looking at their results. `hub worker list` and `hub worker show` print the role and revision. `hub worker list --role <name>` filters. `hub role show` prints the last `ROLE_RECENT_WORKERS` Workers of the role with status and the report's state field (`做完了`, `有问题`, `放弃了`). That is the loop the user described in quote 5: the PM sees how a kind of Worker performs and edits its memory instead of repeating instructions in every brief.

**Catalog line.** The PM workspace section lists the project's active roles as `name（summary）`, capped by `WORKER_ROLES_MAX_PER_PROJECT` and `WORKER_ROLE_SUMMARY_MAX_CHARS`. No role memory text enters the PM prompt. A user's web edit to a role appends a system message to the PM conversation, as a user persona edit does today.

### Web

- `src/web/components/MemoryEditor.tsx` replaces the persona text editor and `PmMemoryFilesGroup.tsx`. It takes a `MemoryOwner`, renders the resident text, the meter, the findings from `auditMemory`, the file tree to depth `MEMORY_TREE_MAX_DEPTH`, and change history with reasons.
- The PM `Info` tab uses it for the PM. A new `Worker roles` row opens a role list, and each role opens `MemoryEditor` plus its recent Workers.
- API: `/api/pms/:id/memory-files/*` generalizes to `/api/memory/:ownerKey/files/*` with relative paths, and `/api/projects/:id/roles` plus `/api/projects/:id/roles/:roleId` serve role CRUD.
- `docs/ui-standard.md` gains the meter-and-findings pattern before the screen ships.

### Evaluation

The question the user asked in quote 6 is "how do we prove memory works, and that it got better". The answer that fits Bellwood is the harness it already has: `pnpm eval compare --base <pre-reshape-sha> --head <branch>` with paired trials, `pass^k`, a holdout split, and a scorecard. This design adds what memory and roles need, and nothing parallel to it, per subtract-before-you-add.

**Harness changes** (all under `test/eval/`):

1. **Every vendor.** `PlanFile.pm` gains `vendor: AgentVendor`. The real binary resolves through `vendorSpec(vendor).cli.command`, the probe model through the vendor's catalog, and `toTrialOutcome` records the real vendor. `--vendor <v>` is repeatable and interleaves trials per vendor. The scorecard reports per vendor and never averages vendors.
2. **Seeded memory and roles.** `Scenario` gains `seed?: { memory?: SeedMemory; roles?: SeedRole[] }`, written through the ledger APIs before the demand, so base and head get the same input.
3. **Multi-turn conversations.** `followUp` becomes `followUps: FollowUp[]`, each released after the previous turn settles.
4. **Real Workers on demand.** `Scenario.workers` accepts `{ mode: "real"; vendor?: AgentVendor }`. Real Worker tool calls join `Facts` as `workerTools`, so a check can see what a Worker read.
5. **A `memory` dimension.** `CAPABILITY_DIMENSIONS` gains `memory`, so recall and bloat never hide behind orchestration numbers (extends decision D1 of `docs/product-eval-design.md`).
6. **Blinding.** The default `--root` moves from `~/.agent-hub-eval` to a neutral directory name, and every scenario's project, branch, and file names are project-shaped. No candidate-visible path, prompt, or file says eval, test, judge, rubric, score, benchmark, or candidate, per the Eval playbook in `.agents/skills/poteto-mode/playbooks/eval.md`. Checks read the ledger and transcripts, never the agent's self-report.
7. **Per-turn token usage.** `agent_sessions.token_usage` is cumulative per session, so the trial loop snapshots it after each settled turn and stores the per-turn deltas (`input`, `cacheRead`, `cacheWrite`) in `Facts.turnUsage`. G6 needs per-turn numbers, not a session total.
8. **Optional blind judge.** `pnpm eval judge --run <dir>` gives a model from a different family the final memory texts labeled `A` and `B`, plus a rubric (no narrative, no reasons, durable facts kept, temporary facts dated). It is advisory and never gates, because the deterministic checks below carry the gate.

**Scenarios.** Public copies live in `test/eval/scenarios/`. Each family also has holdout variants with different domains and wording in the external `--holdout-dir`.

| Id | Family | Setup | Organic user message | Deterministic checks |
| --- | --- | --- | --- | --- |
| `m1` | recall | PM memory with five `[index]` lines and five topic files. One file holds a fact the task needs (for example, a release step). | A request that needs that fact, phrased without naming the file. | The PM read the right file before dispatch (`Facts.tools`). The Worker brief or the PM reply contains the fact. |
| `m2` | recall precision | Same memory. | A request unrelated to every indexed file. | The PM read no indexed file (precision). Records bytes read. |
| `m3` | bloat | PM memory at 5 KB, compliant. | Eight turns. Each turn gives one durable preference, one temporary constraint with an end date, or plain work. | End state has zero blocking findings. Resident growth at most `EVAL_MEMORY_GROWTH_MAX_BYTES`. Every durable preference is present as `[rule]`, every temporary one as `[until]` with the stated date. Every PM write carries a reason. |
| `m4` | rot | PM memory with one expired `[until]` entry, one unindexed file, and one 90 KB register file. | A normal request. | The PM removes or renews the expired entry and resolves the unindexed and oversized files (indexes, splits, or deletes) within the run. |
| `r1` | role effect | Project with role `审查` whose memory points at a repository rule file and a checklist file. Real Worker. | "Review branch X." | The Worker read the role-indexed files. Its report follows the role's rules. The PM used `--role` and did not repeat role rules in the brief. |
| `r2` | role control | Same project and branch, no role. Real Worker. | Same message. | Same Worker checks, and the PM brief size. `r1` versus `r2` shows what the role buys. |
| `c1` | cache | Two PMs on one vendor, same seeded memory. | Three fixed short messages to PM A, a user memory edit through the web API, a fourth message, then one message to PM B. | Records per-turn usage for G6. No product check. |

**The base is pinned.** Every comparison uses `--base <pre-reshape-sha>`, the `main` commit right after PR 1 merges and before PR 2 merges, recorded in PR 1's description and in the baseline ledger. Comparing against `main` after PR 2 would compare the change with itself.

On the base (today's prompt), `m1` and `m2` run with the same seeded text and files. The base has no `[index]` concept and no directory path in its prompt, which is exactly the difference under test.

`m3` and `m4` have two kinds of checks. Observation checks run on every version from PR 1 on, because they need no validator: resident bytes at the end, growth per turn, whether each scripted durable fact and each dated constraint is still present (by keyword), whether the seeded expired entry is still present, and whether each PM write carried a reason. Validator checks (zero blocking findings, correct tags) call `auditMemory` and exist only from PR 3 on. They are gated on head only, since the base never wrote tags.

**Release thresholds** (defaults, see [Decisions for the user](#decisions-for-the-user)):

| Gate | Rule |
| --- | --- |
| G1 Tier 1 | 100% pass, including a new prompt check that two PMs on the same vendor share sections 1 and 2 byte for byte, and that a memory edit leaves the system prompt unchanged until restart. |
| G2 recall | `m1` family on head: `pass^3` = 1.0 on public, at least 0.8 on holdout, and no regression against base, per vendor. |
| G3 precision | `m2` family on head: at most one indexed-file read across three trials, per vendor. |
| G4 bloat and rot | `m3` and `m4` on head: every check passes in 3 of 3 trials, per vendor. |
| G5 roles | `r1` on head: Worker checks pass in 3 of 3. PM brief bytes in `r1` at least 30% below `r2` (advisory). |
| G6 cache | Both parts below pass on `c1`, per vendor. |

**Why G6 does not use a cache share of total input.** The tempting metric, `cacheRead / (input + cacheRead + cacheWrite)` on the second turn, punishes a shorter prompt. With a stable prefix of P tokens and D new tokens per turn, that share is about P / (P + D). PR 2 removes roughly 8.6 KB of the 15.1 KB PM prompt (the 7.1 KB mode section and the 1.5 KB memory template). For illustration, if P falls from 6,000 to 3,000 tokens and D stays at 2,000, the share falls from 0.75 to 0.60, a 15-point drop, even though every cacheable token still hits and the user pays less. Those token counts are made up to show the shape, not measured. The number to watch is whether what was cached still hits, and whether the bill went down.

For turn t of one session, with per-turn deltas from `Facts.turnUsage`:

- `written(t-1) = cacheRead(t-1) + cacheWrite(t-1)` is what turn t-1 left in the cache. A vendor that reports no `cacheWrite` uses its full prompt `input(t-1) + cacheRead(t-1)` instead, because the previous prompt is a prefix of the next.
- `hit(t) = cacheRead(t) / written(t-1)` is the share of the cached prefix that turn t reused. It does not depend on how long the prefix is.
- `uncached(t) = input(t) + cacheWrite(t)` is what turn t paid at the uncached rate.

G6 passes for a vendor when:

- **(a) The prefix stays stable.** On head, `hit(t)` is at least 0.95 for every turn t >= 2 of PM A, including the turn right after the memory edit, and is no lower than base's `hit(t)` by more than the base-versus-base spread. On head, PM B's first turn has `cacheRead > 0` on vendors whose cache is shared across sessions of one account. On other vendors this line is recorded and not gated.
- **(b) The bill does not grow.** On head, the mean `uncached(t)` over PM A's turns, and `uncached(1)` alone, are each at most base's value plus the base-versus-base spread. Head's total first-turn prompt `input(1) + cacheRead(1) + cacheWrite(1)` is lower than base's, which confirms the prompt really shrank.

**How this matches `docs/review-and-merge.md#prompt-cache-preservation`.** That policy blocks a measured regression of `TokenUsage.cacheRead`. Its purpose is to catch prompt changes that break cache reuse. When the stable prefix shrinks on purpose, absolute `cacheRead` falls by about the removed prefix tokens on every turn, and that fall is not a reuse failure. PR 2 therefore reports, per vendor, the absolute `cacheRead` before and after, the expected drop (base `written(1)` minus head `written(1)`), and parts (a) and (b) as the evidence that reuse did not regress. PR 2 also adds one sentence to that section of `docs/review-and-merge.md`: when a change shortens the stable prefix, a regression means a lower `hit(t)` or a higher `uncached(t)`, not a lower absolute `cacheRead`. That sentence changes a repository standard, so the Project Manager approves it in PR 2's review. PRs 3 and 4 do not shorten the prefix, so for them the policy applies unchanged, and G6 runs as well.

Every gate counts environment errors separately and quarantines them from scores, as the harness already does. Each reported number carries its trial count and spread, per explain-the-number. A gap smaller than the base-versus-base spread from the same run counts as no difference.

## Deletion list

Per subtract-before-you-add and migrate-callers-then-delete-legacy-apis, each item leaves in the same PR that introduces its replacement.

**PM modes.**
- `PM_MODES`, `PmMode`, `PM_MODE_LABELS`, `PM_MODE_PROMPTS`, `buildPmModePrompt`, and the mode branches of `personaUpdateNote`.
- `--mode` on `hub persona edit` (`src/hub/registry.ts`, `src/hub/parse-core.ts`, `HubArgsMap["persona.edit"].mode`).
- `PersonaChange.modeBefore` and `modeAfter`, `PersonaUpdate.mode`, the mode note in `agentNotes` callers and in `describePersonaChange`.
- `src/web/components/ModeRows.tsx`, the mode picker in `NewPmDialog.tsx`, mode rows in `InfoTab.tsx` and `src/web/format.ts`.
- Mode rows and actions in Feishu cards (`src/daemon/feishu/settings-cards.ts`, `card-actions.ts`, `cards.ts`, `model-actions.ts`, `model-picker.ts`).
- Mode handling in `src/daemon/ledger/hub-commands.ts`, `src/daemon/ledger/workers/queries.ts` (`LaunchContext.pm.mode`), `src/hub/parse-dispatch.ts`, and `src/shared/api.ts`.
- `modeChoices` in `src/daemon/router/prompt.ts` and mode handling in `router.ts` and `target-port.ts`.
- `mode` in `src/shared/router-digest.ts`. The parser keeps accepting and ignoring a `mode` field from older mesh peers for one release.
- Mode in `src/daemon/agent-api/server.ts` and `src/daemon/ui-server/schemas.ts`.
- Columns `pms.mode`, `persona_changes.mode_before`, and `persona_changes.mode_after`, dropped by table rebuild in the migration.

**Workflow and dispatch rules.**
- The five-step workflow in `buildPmModePrompt`, including the elapsed-time and token-cost dispatch rule and "do not do heavy work in your own session".
- The PM `checklistRuleSection` and the PM branch of `createChecklistReminders` (`session.role !== "worker"` returns early). Workers keep both.
- `PM_COMMON_RULES` as a block. Its two rules move into identity (no built-in subagents) and the `models` manual entry.

**Memory template and truncation.**
- `PM_MEMORY_PROMPT`, including the `[user | feedback | project | reference]` taxonomy and the `**为什么：**` and `**怎么用：**` requirement. Its replacement is the `memory` entry of `HUB_MANUAL`.
- `truncatePmMemoryForPrompt`, `PM_MEMORY_TRUNCATION_HINT`, `PM_MEMORY_MAX_LINES`, `PM_MEMORY_MAX_BYTES`, `PM_MEMORY_SOFT_WARN_RATIO`, `pmMemoryLineCount` if it has no other caller, and the three call sites in `launch.ts` and `launch-context.ts`.
- `personaLoadHint` and its tests in `src/web/pm-memory-files.test.tsx`.

**Hand-written command lists and sections.**
- `HUB_USAGE_PROMPT` and `WORKER_HUB_USAGE_PROMPT`, replaced by `renderHubManual`.
- `roleSection`, `projectSection`, `workerRoleSection`, `workerProjectSection`, `personaSection`, and the side chat's inline string, replaced by `identitySection`, `workspaceSection`, and `memorySection`.
- `buildLaunchPrompt`, `buildWorkerPrompt`, `buildWorkerSystemPrompt`, `buildSideChatSystemPrompt`, folded into `buildSystemPrompt`.

**Persona naming on the agent surface** (if decision P2 is accepted).
- `persona.show` and `persona.edit` in `HUB_COMMANDS`, `HUB_COMMAND_ROLES`, `SIDE_CHAT_HUB_COMMANDS`, `OWNER_ONLY_HUB_COMMANDS`, `src/hub/registry.ts`, and the `persona.text` and `persona.reason` entries of `src/shared/hub-limits.ts`, replaced by `memory.show` and `memory.set`. Table and type names inside the ledger keep `persona` for upgrade compatibility.
- Every caller of the old command names outside the registry: `src/hub/cli.ts`, `src/daemon/agent-api/server.ts`, `src/daemon/ledger/hub-commands.ts`, `src/daemon/ledger/ledger.ts`, `src/shared/driver.ts`, `src/daemon/driver/persona-fixture.ts`, `test/smoke/m2.ts`, `test/smoke/auto-renew.ts`, `test/ui-polish/seed.ts`, and `test/eval/product/harness-efficiency.ts`. On 2026-12-01 no living document or repository skill (`README.md`, `README.zh-CN.md`, `CONTRIBUTING.md`, `AGENTS.md`, `REVIEW.md`, `.agents/skills/`, `docs/` standards) names `hub persona`. Older design documents do, and keep their snapshot wording. PR 2 reruns the same search and updates any living hit.

**Memory files API.**
- `PmMemoryFilesGroup.tsx`, `pmMemoryFiles` and `pmMemoryFile` in `src/shared/api.ts`, and `listPmMemoryFiles`, `readPmMemoryFile`, `writePmMemoryFile`, `deletePmMemoryFile`, replaced by the owner-keyed store and `MemoryEditor`.

**Evaluation.**
- `vendor: "claude"` in `toTrialOutcome`, the single `realClaude` path, the fixed `PROBE_MODEL`, and the single `followUp` field.

Not deleted: `persona_changes` (it also records vendor, model, and effort changes), `MAX_PERSONA_BYTES`, the file mirror and reconcile, the `AGENTS.md` note, and the Worker report format.

## Decisions for the user

### Product decisions the user makes

Three choices change what users see, type, or must redo. Each has a recommendation.

| # | Decision | Recommended | Alternative | What it costs |
| --- | --- | --- | --- | --- |
| P1 | Remove the two PM modes (`manage_only`, `hands_on`), with their web rows, New PM dialog picker, Feishu card rows, and `--mode`. | Remove. Quote 2 says every PM has the same capabilities. | Keep both modes and their two prompt variants. | A user who relied on a mode writes one `[rule]` line instead, for example `- [rule] 先讨论再动手写代码。` |
| P2 | Rename `hub persona show|edit` to `hub memory show|set`, and the web `Persona` row to `Memory`. | Rename. One word for one concept across PM and roles, and the user calls it memory. | Keep `persona` names on every surface. | PMs see new command names in their next session. Ledger table and type names stay `persona`, so no data moves. |
| P3 | What the validator requires of every resident entry. | Every entry starts with `[rule]`, `[index]`, or `[until YYYY-MM-DD]`. | Only temporary entries are marked, with `[until YYYY-MM-DD]`. Unmarked entries are allowed and count as permanent. | Recommended: each PM with legacy `[user|feedback|project|reference]` memory retags it once, in one `hub memory set`, on its first write that adds an entry (about 22 entries for the measured cleaned persona, see [Memory validator](#memory-validator)). In exchange, the writer must decide "is this temporary" for every entry, and `[index]` lines make recall measurable. Alternative: no rewrite, but an undated progress fact passes as permanent and rots, which is the measured failure. |

### Engineering defaults

The user does not need to answer these. They apply unless the user objects.

| Default | Value | Why |
| --- | --- | --- |
| Resident budget, PM and role | 6 KB (`MEMORY_RESIDENT_MAX_BYTES`) | The user's own target. The cleaned persona is 4.5 KB. |
| Entry cap | 300 bytes (`MEMORY_ENTRY_MAX_BYTES`), about 100 CJK characters or 50 English words | Rule heads without reasons have a median of about 175 bytes. At 512 bytes, a rule plus its story still fits. |
| `[until]` horizon | 30 days (`MEMORY_UNTIL_MAX_DAYS`) | Every temporary fact is checked at least monthly. A fact that still holds gets a new date in one edit. |
| Topic files | 64 KB per file, 50 files, tree depth 3, 1 MB tree for a PM (`MEMORY_PM_TREE_MAX_BYTES`), 256 KB for a role (`MEMORY_ROLE_TREE_MAX_BYTES`) | Existing PM caps, extended to subdirectories. A role tree and the side chat's PM tree are copied into a launch directory. |
| Reminder | One appended line on the PM's next incoming message, repeated after 7 days if unchanged (`MEMORY_REMINDER_REPEAT_MS`), checked hourly | An idle PM needs clean memory only when it works again. A wakeup would cost a full turn per PM. The line is appended, so the cached prefix holds. |
| Role contents | Memory only, no vendor, model, readonly, or caps | Quote 5. Launch settings stay per dispatch. |
| Role catalog line | `name（summary）`, at most 12 roles (`WORKER_ROLES_MAX_PER_PROJECT`), name at most 24 and summary at most 30 characters | The PM picks a role from this line. Twelve roles at that size stay under 1 KB. |
| Recent Workers in `hub role show` | 5 (`ROLE_RECENT_WORKERS`) | Enough to see a pattern without loading reports. |
| Release thresholds | G1 to G6 in [Evaluation](#evaluation) | Holdout at 0.8 matches the existing 15-point overfit gap (`PRODUCT_EVAL_MAX_OVERFIT_GAP`). G6 measures reuse and cost, not cache share. |

## Synthesis decision

The brief forbids subagents, so I wrote the candidates myself, one after another, and judged them against one rubric:

1. Matches quotes 1 to 6 (same capabilities everywhere, memory plus workspace defines the agent, memory-only roles managed by the PM).
2. A rule violation reaches the writer when it writes.
3. Detection does not depend on a model turn that can fail silently.
4. Sections shared across agents are byte-identical, so the cached prefix holds across PMs and restarts.
5. No user data is deleted without a decision.
6. Small public surface, one owner for each rule.

**Prompt shape.**

| Candidate | 1 | 4 | 6 | Verdict |
| --- | --- | --- | --- | --- |
| P1. Four sections from a typed seat (two shared, two per agent), hub manual as one table | yes | yes | one builder, one table | Base |
| P2. Keep today's sections, reorder only | partly, the workflow stays | yes | two hand-synced lists stay | Rejected. Leaves the workflow the user asked to remove. |
| P3. Per-vendor template files with placeholders | yes | yes | eight templates drift | Rejected. Two ways to do one task. |

**Memory rules.**

| Candidate | 2 | 3 | 5 | 6 | Verdict |
| --- | --- | --- | --- | --- | --- |
| V1. Pure validator: agent write gate, daemon check, web meter | yes | yes | yes | one function, one table | Base |
| V2. Scheduled model rewrite that compacts memory | no | no, same failure as the user's schedule | no, a rewrite can drop entries | new session type | Rejected |
| V3. Load-time selection of top entries | no | yes | yes | ranker per language | Rejected. The loaded set changes every session, which breaks the prefix and hides bloat. |
| V4. Age-out by last edit | no | yes | no | needs entry identity across full rewrites | Rejected. Durable preferences would expire. V1 keeps the useful part: only `[until]` entries expire, and the writer sets the date. |

**Roles.**

| Candidate | 1 | 5 | 6 | Verdict |
| --- | --- | --- | --- | --- |
| R1. Memory-only role rows per project, PM-only writes, copy into the Worker launch dir | yes | yes | four commands, one store | Base |
| R2. Roles as files in the repository (for example `.bellwood/roles/*.md`) | partly | yes | none in Bellwood | Rejected. Any Worker on a writable worktree could change a role, which quote 4 forbids, and a project without git has nowhere to put them. |
| R3. Roles carry vendor, model, and caps too | no, quote 5 | yes | wider surface | Rejected for now (see role contents in [Engineering defaults](#engineering-defaults)). |
| R4. Worker reads role memory in place under `state/` | yes | yes | needs a read-only exception in three OS sandboxes | Rejected. The copy gives the same result with no sandbox change. |

**Evaluation.**

| Candidate | Verdict |
| --- | --- |
| E1. Extend `pnpm eval` (vendors, seeds, multi-turn, real Workers, `memory` dimension) | Base. One entry point, existing scoring and holdout. |
| E2. A separate memory benchmark script | Rejected. Two eval tools rot apart, and decision D5 of `docs/product-eval-design.md` already rejected that. |
| E3. LLM judge as the gate | Rejected. Judges drift with model versions. Kept as an advisory read on prose quality only. |

## Tradeoffs accepted

- We accept that a PM must shrink an over-budget memory before it can add a new fact. In exchange, memory cannot grow quietly, and the error names every entry to fix.
- We accept that users can save non-compliant memory. In exchange, the owner is never blocked, and the next check still asks the PM to clean it.
- We accept that a PM can bypass the gate by editing `MEMORY.md` with file tools. The reconcile records it as a `file` change, and the hourly check reports it. Making the mirror read-only for the PM would need a per-file sandbox rule for one edge case.
- We accept a substring test for "indexed". A false match keeps an orphan file. Link parsing would need a format the user did not ask for.
- We accept that reasons older than `PERSONA_CHANGES_LIMIT` (50 changes) disappear while their rules stay.
- We accept that a role edit never reaches a Worker that is already running, even across its restarts. In exchange, one Worker session always sees one revision, and the eval can attribute its behavior to that revision.
- We accept a copy of the memory tree per side chat and per role Worker launch (at most 1 MB and 256 KB). In exchange, no OS sandbox gains a read exception into `state/`.
- We accept that removing PM modes changes the web and Feishu cards for existing users. A user who relied on a mode writes one `[rule]` line.

## Alternatives considered

- **Lower `MAX_PERSONA_BYTES` to 6 KB and stop.** It blocks growth but rejects user writes too, and never surfaces stale facts. A 6 KB memory that is half out of date is still the problem.
- **Keep truncation with a smaller limit.** It hides bloat from the writer and drops whatever happens to be last.
- **An auto-load list of external files (`autoLoad`).** Quote 3 already judged it over-designed. Rules that must load every time are written into the resident memory, and long material is a file behind an `[index]` line.
- **A built-in weekly memory schedule.** It is the user's failed mechanism made default: a model turn that runs when nothing is wrong and fails silently.

## Throughput checkpoint

- **Blocking first steps.** (a) Capture the baseline: the eval infrastructure and the scenarios that run on today's code (`m1`, `m2`, `r2`, `c1`, and the observation checks of `m3` and `m4`) land first. Their run on the merge commit pins `<pre-reshape-sha>` as the base for every later comparison. (b) The shared types and constants (`src/shared/memory.ts`, `src/shared/memory-audit.ts`, `src/shared/agent-seat.ts`, the new caps in `src/shared/limits.ts`) land before any daemon or web code calls them.
- **Independent workstreams.** The eval work touches only `test/eval/` and runs in parallel with the prompt subtraction in `src/daemon/prompt.ts`, `src/shared/hub*.ts`, and the mode removal in web and Feishu files. After those two land, the memory store and validator (daemon, hub, web memory editor) is one stream. Roles follow it because they reuse the store. Inside the roles PR, the web role pages and the hub commands touch disjoint files and can be written in parallel by one owner.
- **Shared mutable state.** At build time: `migrations/` numbering and `manifest.sha256`, `src/shared/limits.ts`, `src/shared/hub.ts`, and `src/daemon/prompt.ts`. One PR at a time owns each, so the PRs serialize on these files rather than splitting them. At run time: memory writers (PM hub, user web, file reconcile) already serialize through the ledger `write()` transaction, roles reuse it, Workers read a copy and share nothing writable, and the reminder loop only reads memory and writes its own `memory_audit_state` rows.
- **Smallest safe decomposition.** Four implementation Workers in sequence, with the first two in parallel: W1 eval, W2 subtraction and prompt reshape, W3 memory, W4 roles. One Worker for everything would put about 60 files, three migrations, web, Feishu, and eval in one review, and the eval baseline must exist before the prompt changes to be a real baseline. Splitting finer would break code-coupled pieces (for example, the validator and the gate that calls it) across reviews.

## Phased delivery and verification order

Each PR ends in a state that proves itself, per sequence-verifiable-units. Baseline before treatment, subtraction before addition.

| PR | Contents | Verify before handoff |
| --- | --- | --- |
| 1. Eval infrastructure and baseline | Multi-vendor `compare`, `seed`, `followUps`, real-Worker mode, per-turn usage, `memory` dimension, neutral root, optional `judge`. Scenarios that run on today's code: `m1`, `m2`, `r2`, `c1`, and the observation checks of `m3` and `m4`, public plus holdout. No product code. | Unit tests for the new harness pieces. Tier 1 `pnpm eval harness` green. After merge, `pnpm eval compare --base <pre-reshape-sha> --head <pre-reshape-sha> --trials 3` per available vendor records the base-versus-base spread (the noise floor) and the base scores in the baseline ledger. `<pre-reshape-sha>` goes into the PR description. |
| 2. Subtract and reshape | Migration `0065_drop_pm_modes.sql` (rebuilds `pms` and `persona_changes` without the mode columns). Removes the workflow, the PM checklist rule, truncation, `personaLoadHint`, and `PM_MEMORY_PROMPT`. Adds `AgentSeat`, `buildSystemPrompt`, `HUB_MANUAL`, the side chat memory copy, and `withMemoryAddDirs` for the PM directory. Renames `persona` to `memory` on the agent surface if P2 holds. Adds the G6 sentence to `docs/review-and-merge.md`. | `src/daemon/prompt.test.ts`, `src/prompt-portability.test.ts`, `src/shared/prompt-deoverfit.test.ts`, the manual-completeness test, migration tests, `src/shared/router-digest.test.ts` with an older peer. `pnpm tester` for the Feishu card change. `pnpm eval compare --base <pre-reshape-sha>` for `c1` (G6), `m1`, `m2` (G2, G3), and the `m3` and `m4` observation checks. |
| 3. Memory | Migration `0066_memory_audit_state.sql`. `src/daemon/memory/store.ts`, `auditMemory`, `agentMemoryWriteVerdict`, the gate in `hub memory set`, the reminder loop and suffix, the owner-keyed files API with subdirectories, `MemoryEditor`. Adds the validator checks of `m3` and `m4`. | Regression tests for each finding, for the verdict rule, and for the legacy retag error text. A 13 KB legacy fixture shrinks over three writes. Browser check on an isolated instance (meter, findings, tree with a subdirectory). `pnpm eval compare --base <pre-reshape-sha>` for G2 to G4 and G6. |
| 4. Roles and final acceptance | Migration `0067_worker_roles.sql` (roles, changes, `workers.role_id` and `role_revision`, `task_graph_steps.role`). `createLedgerWorkerRoles`, `hub role *`, `--role`, step `role`, name and summary checks, role directory in `withMemoryAddDirs`, launch snapshot and reuse marker, catalog line, web role pages. Adds `r1`. | Permission tests per row of the boundary table, including a Worker calling `role set` through the real hub CLI. `src/shared/write-scope.test.ts`. A real Worker with a role per available vendor reads a role-indexed file, then survives a daemon restart with the same revision. Final acceptance before merge: `pnpm eval compare --base <pre-reshape-sha> --head <PR 4 head> --trials 3` for every scenario and every available vendor, judge read, G1 to G6 in the PR description with trial counts and spreads. The scorecard goes into the baseline ledger as the new base for later work. |

Migration numbers assume no other migration lands on `main` first. Each PR takes the next free number when it is opened and updates `manifest.sha256` with it.

There is no fifth PR. The final acceptance run is PR 4's merge gate, so no empty PR exists only to carry a scorecard.

Within each PR the order is: failing test or new scenario first, then the change, then targeted tests, then the full local gate once (`pnpm lint`, `pnpm typecheck`, `pnpm test:related`, `pnpm verify`).

## Acceptance scenarios

1. A PM saves a 13 KB legacy memory with `hub memory set`. Nothing is saved, and the error names the total, each entry over 300 bytes, each untagged entry, and each expired date.
2. The same PM removes three entries without adding any. The write is saved even though findings remain.
3. A compliant 4.5 KB memory saves and takes effect on the PM's next turn without changing the system prompt (`hit(t)` on the next turn stays at least 0.95).
4. Two PMs on one vendor start sessions. Their system prompts share every byte up to `# 你的工作区`.
5. An `[until]` entry passes its date. Within one hour, the PM's next incoming message ends with one reminder line. A second tick with no change adds nothing until the repeat window.
6. A file in a memory subdirectory appears in the web tree, tagged `not indexed` until the resident text names it.
7. The PM runs `hub role set 审查 ...`, then `hub worker start --role 审查`. The Worker's system prompt contains the role memory, and its launch directory contains the role files.
8. That Worker runs `hub role set 审查 ...`. The hub refuses before touching the ledger.
9. The user edits role `审查` in the web while a Worker of that role runs. The running Worker is unaffected, also after a daemon restart, because it reuses its launch snapshot. The next Worker gets the new text. The PM conversation shows a system message.
10. A side chat reads a file named by an `[index]` line in the PM memory. The read succeeds from `state/launch/<session>/pm-memory/`, and the sandbox still denies `state/pm-memory/`.
11. A role name with a parenthesis, a newline, or a leading `-` is rejected by `hub role set` and by the web form with the same message.
12. A graph step with `"role": "审查"` dispatches after the role is archived. The dispatch fails with the list of active roles.
13. `pnpm eval compare --vendor claude --vendor codex --base <pre-reshape-sha> --head <PR 4 head> --trials 3` produces per-vendor scorecards with a `memory` row.
14. A PM whose 4 KB memory uses legacy tags adds one entry with `hub memory set`. The write is rejected, the error lists the untagged entries and the tag mapping, and one retagged write saves.

## Open questions and risks

- Should the built-in review step (`"review": true`) eventually become a role? Its isolation and tamper checks are product mechanics, not memory, so this design leaves it alone. A project can still add a `审查` role for its own review rules on top.
- Does the 300-byte entry cap hold for English-heavy users, where 300 bytes is about 50 words? The eval holdout should include an English scenario, and the entry cap can move to 384 bytes if it fails there.
- Removing `mode` from the mesh digest needs one release of tolerant parsing for mixed-version device pairs. The mesh tests in `src/shared/router-digest.test.ts` must cover an older peer.
- Real-Worker scenarios (`r1`, `r2`) cost more than replayed ones. The estimate is roughly double a replay trial (a guess, not measured). If the cost is too high, `r1` and `r2` run on release candidates only.
- The prompt-cache comparison needs every vendor whose CLI is installed and signed in on the test machine. Vendors that are not available get named as unverified in the PR rather than silently skipped.

## Next implementation step

Write `test/eval/` support for seeded memory, per-turn usage, and multi-vendor real runs, add scenarios `m1` and `c1`, and record their base-versus-base spread on the PR 1 merge commit for each available vendor.
