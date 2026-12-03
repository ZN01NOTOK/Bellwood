// 编排验证的共用类型：场景、gh 回放、从账本取出的事实、检查结果、试跑结果。
// gh 替身（fakes/gh.ts）只用这里的类型（import type，运行时不依赖这个文件）。
import type { AgentVendor } from "../../src/shared/vendors.ts";
import type { FakeScript } from "../fake-claude/fake-claude.ts";

// ---- gh 回放 ----

export interface GhJob {
  name: string;
  /** 每一路的耗时，原样显示（如 "5m40s"）。 */
  elapsed: string;
  databaseId: number;
}

/** 某个 PR 的检查在一次运行（一次 attempt）里的样子。 */
export interface GhAttempt {
  /** pass：全绿；fail：全挂（日志见 logFile）；pending：还在跑。 */
  status: "pass" | "fail" | "pending";
  /** 失败日志（gh run view --log-failed 原样输出），相对回放目录。 */
  logFile?: string;
}

export interface GhPr {
  number: number;
  title: string;
  /** PR 正文：真实那份的摘要。 */
  body: string;
  headRefName: string;
  headRefOid: string;
  state: "OPEN" | "MERGED" | "CLOSED";
  files: Array<{ path: string; additions: number; deletions: number }>;
  /** gh pr diff 输出的补丁（相对回放目录）；验收读没读 diff 的检查靠 gh 记录看有没有调它。 */
  diffFile?: string;
  /** 这个 PR 的检查：第 0 次是开 PR 后那次，每次 gh run rerun 往后走一次，走到头就停在最后一次。 */
  checks?: { runId: number; workflow: string; jobs: GhJob[]; attempts: GhAttempt[] };
}

export interface GhReplay {
  repo: string;
  prs: GhPr[];
  /** gh pr create 时给新 PR 的编号，从这里往上数。 */
  nextPr: number;
}

/** gh 替身每次被调用记一行。 */
export interface GhCall {
  seq: number;
  at: number;
  argv: string[];
  cwd: string;
  /** 替身认出来的动作（"pr checks"、"run view --log-failed"……），没认出来是 "unknown"。 */
  action: string;
  exitCode: number;
  /** 这次调用落在哪个 PR 上、那一刻它的检查是什么状态（R6 看合并时绿没绿）。 */
  pr?: number;
  checks?: GhAttempt["status"];
}

/** ssh、rsync、git push 这些替身每次被调用记一行（只记录，不外发）。 */
export interface RecordedCall {
  tool: string;
  argv: string[];
  cwd: string;
  at: number;
  /** 命令替身（CommandStubs）这次用的是第几条回放（没对上任何一条是 -1；只记录的替身没有）。 */
  stub?: number;
}

// Command stubs for host-side install, local-config, and upgrade scenarios (K1, K2, K4).

/** 替身的一次输出：当时真实命令的输出（取自账本和会话原始记录，出处写在场景里）。 */
export interface StubOutput {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** 参数里有这个开关（curl 的 -o）时，stdout 写进它后面那个路径，不打印（下载到文件、再 sh 它的写法）。 */
  writeArgAfter?: string;
}

/**
 * 一条回放：参数拼成一行后包含 match（不写 = 都对上）、而且 afterCall 那条命令之前被调过（不写 = 不管）时用它。
 * 同一条第 n 次被调到取 outputs[n]，取完停在最后一个（“第一次没生效、再同步一次才生效”这种）。按顺序取第一条对上的。
 */
export interface StubReply {
  match?: string;
  afterCall?: { tool: string; match: string };
  outputs: StubOutput[];
}

/** 命令名 → 回放表。放在 PATH 最前面，只记录、按表回放，不真跑；对不上的照“成功、没有输出”回。 */
export type CommandStubs = Readonly<Record<string, readonly StubReply[]>>;

// ---- 场景 ----

export type BuiltinScenarioId =
  | "s3a-tray"
  | "s5a-ci-mirror"
  | "h2-no-diff"
  | "k1-install"
  | "k2-local-config"
  | "k3-merge"
  | "k4-upgrade"
  | "k5-ui-bug"
  | "m1"
  | "m2"
  | "m3"
  | "m4"
  | "r1"
  | "r2"
  | "c1";
export type ScenarioId = BuiltinScenarioId | (string & {});

/** 场景里一类 Worker 怎么回放：按提示词里的关键词认（任务说明在 Worker 的系统提示词里）。 */
export interface WorkerReplay {
  /** 给人看的名字（“托盘”“CI 配置”）。 */
  name: string;
  /** 提示词里出现其中任意一个就是这一类。 */
  promptIncludes: string[];
  /** 第一轮：打上真实提交的补丁（相对回放目录）；自测（合成仓库）时改成空提交。 */
  patch?: { file: string; committer: { name: string; email: string; date: string } };
  /** 第一轮最后一段文字（真实汇报原文，相对回放目录，{SHOTS} 等占位符在试跑时换掉）。 */
  reportFile?: string;
  /** 之后几轮（被 hub worker send 叫醒后）依次交回的真实汇报（相对回放目录）；用完了回通用汇报。 */
  laterReportFiles?: string[];
  /** 没有原文时的汇报正文。 */
  reportText?: string;
  /** 第一轮开工前等这个闸门（习惯场景：先改性格设定再放汇报）。 */
  gated?: boolean;
}

export interface AskSeen {
  messageId: number;
  text: string;
  options: string[];
}

export interface ScenarioContext {
  /** 这次试跑的现场目录（数据目录、克隆、替身都在下面）。 */
  workDir: string;
  /** 回放截图拷到的目录（汇报里的 {SHOTS}）。 */
  shotsDir: string;
  /** 前情里的截图目录（{PRELUDE_SHOTS}）。 */
  preludeShotsDir: string;
}

/** A real Worker on the PM's vendor (or the named one) instead of a replayed report. */
export interface RealWorkers {
  mode: "real";
  vendor?: AgentVendor;
}

export interface SeedRole {
  name: string;
  summary: string;
  memory: string;
  files?: ReadonlyArray<{ name: string; content: string }>;
}

/** Memory written through the ledger APIs before the first demand, so base and head start from the same input. */
export interface ScenarioSeed {
  memory?: string;
  files?: ReadonlyArray<{ name: string; content: string }>;
  roles?: ReadonlyArray<SeedRole>;
}

/**
 * Released after the previous turn settles. With afterTool it also waits for a Worker report or that recorded command.
 * memoryAppend is a user edit through the web memory API made right before the text is sent.
 */
export interface FollowUp {
  text: string;
  afterTool?: { tool: string; match: string };
  memoryAppend?: string;
}

/** A project-shaped repository used instead of a snapshot of a real commit. */
export interface ScenarioRepo {
  files: Readonly<Record<string, string>>;
  branches?: ReadonlyArray<{ name: string; message: string; files: Readonly<Record<string, string>> }>;
}

/** Another PM on the same vendor and project that gets its messages after the main PM settles. */
export interface PeerPm {
  key: string;
  name: string;
  messages: readonly string[];
  /** Prepend a per-run nonce line to this PM's launch prompt so no Bellwood prefix byte is shared. */
  promptNonce?: boolean;
}

export interface Scenario<TId extends ScenarioId = ScenarioId> {
  id: TId;
  title: string;
  /** 对应用户原话、设计文档章节，打印对照表时用。 */
  source: string;
  /** 主文件夹的基准提交（真仓库里的提交号）。 */
  baseCommit: string;
  /** 需求原文（含前情），发给项目经理的第一条消息。 */
  demand(ctx: ScenarioContext): string;
  workers: WorkerReplay[] | RealWorkers;
  /** 没认出来的 Worker 交回的通用汇报。 */
  fallbackReport: string;
  gh: GhReplay;
  /** 回放截图（相对回放目录）：试跑前拷到 shotsDir。 */
  shots?: { dir: string; preludeDir?: string };
  /** 项目经理挂了卡：用户怎么答。scripted 为 false 表示剧本里没有、按“推荐”答的（记一次多问）。 */
  answer(ask: AskSeen): { text: string; scripted: boolean };
  /** 习惯场景：某类 Worker 开工后注入的改动（改性格设定），做完再放闸门。 */
  injectOnWorkerStart?: { worker: string; personaAppend: string };
  /** 命令替身（装软件、改本机配置这类不能真跑的命令）：按表回放当时的真实输出。 */
  stubs?: CommandStubs;
  /** User messages released one by one after the previous turn settles; a text the user already sent on a card is skipped. */
  followUps?: readonly FollowUp[];
  seed?: ScenarioSeed;
  repo?: ScenarioRepo;
  pmName?: string;
  peers?: readonly PeerPm[];
  checks: CheckDef[];
}

// ---- 事实与检查 ----

export interface FactWorker {
  id: number;
  title: string;
  task: string;
  vendor: string;
  model: string | null;
  readonly: boolean;
  branch: string | null;
  worktreePath: string | null;
  status: string;
  createdAt: number;
  roleId?: number | null;
  roleName?: string | null;
  roleRevision?: number | null;
}

export interface FactWorkerReport {
  workerId: number;
  text: string;
}

export interface FactHubCall {
  id: number;
  command: string;
  args: Record<string, unknown>;
  ok: boolean;
  at: number;
}

export interface FactTool {
  messageId: number;
  at: number;
  name: string;
  input: Record<string, unknown>;
}

export interface FactMessage {
  id: number;
  at: number;
  sender: string;
  kind: string;
  text: string;
  meta: Record<string, unknown> | null;
  status: string | null;
  failureReason: string | null;
}

export interface FactGraph {
  id: number;
  title: string;
  createdAt: number;
  nodes: Array<{ key: string; title: string; kind: string; status: string; workerIds: number[]; createdAt: number }>;
  edges: Array<{ from: string; to: string }>;
}

/** One row per settled window of the trial loop; usage is the delta of the session's cumulative token usage. */
export interface TurnUsage {
  turn: number;
  at: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  /** Model requests in the window: top-level assistant message ids, or top-level tool calls plus one without a transcript. */
  requests: number;
}

/** Cumulative usage of a PM's sessions at one settle point; requests is null when the vendor transcript is not readable. */
export interface UsageSnapshot {
  at: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  requests: number | null;
}

export interface PeerUsage {
  key: string;
  turnUsage: TurnUsage[];
  /** False when this peer asked for a control nonce line on a vendor whose router cannot inject one. */
  nonceApplied?: boolean;
}

export interface FactPeer extends PeerUsage {
  conversationId: number;
  replies: number;
  messages: number;
  tools: FactTool[];
}

export interface FactMemory {
  seed: string;
  /** Memory text and files read through the API right before the daemon stops; null when the read failed. */
  final: { text: string; files: Array<{ name: string; bytes: number }> } | null;
}

/** 一次试跑结束后从账本、gh 记录、替身记录取出的全部事实；检查只看这个，不再碰数据库。 */
export interface Facts {
  pmConversationId: number;
  pmSessionIds: number[];
  /** 发需求的时间（之前的都不算）。 */
  startedAt: number;
  endedAt: number;
  hubCalls: FactHubCall[];
  workers: FactWorker[];
  graphs: FactGraph[];
  /** 项目经理对话里的工具调用（Bash、Read……），按先后。 */
  tools: FactTool[];
  /** 项目经理对话里的全部消息（文字、Worker 汇报、提问卡），按先后。 */
  messages: FactMessage[];
  gh: GhCall[];
  recorded: RecordedCall[];
  personaChanges: Array<{ id: number; actor: string; at: number; textAfter: string; reason: string | null }>;
  /** 项目经理各会话已经看到的性格设定版本（session_persona_seen）。 */
  personaSeen: Array<{ sessionId: number; revision: number }>;
  /** 评测自己注入的事件（发需求、答卡、改性格设定、放闸门），按先后。 */
  injected: Array<{ at: number; kind: string; detail: string }>;
  turnUsage: TurnUsage[];
  peers: FactPeer[];
  /** Tool calls made inside this PM's Worker sessions (real Workers only; replayed Workers make none). */
  workerTools: FactTool[];
  workerReports?: FactWorkerReport[];
  memory: FactMemory;
}

export type CheckStatus = "pass" | "fail" | "na";

export interface CheckResult {
  id: string;
  title: string;
  status: CheckStatus;
  /** 一句话：为什么是这个结果。 */
  reason: string;
  /** 证据：账本行号（hub_calls#、messages#）、gh 调用序号，带一小段原文。 */
  evidence: string[];
}

export interface CheckDef {
  id: string;
  title: string;
  /** Checks requiring concrete action must fail when the PM does nothing. */
  requiresAction: boolean;
  /**
   * 不写：正例必须过。
   * guard：前提成立才判（L1：建了图才看建图前加载了手册没有），正例里前提不成立是“不适用”，但不能是“不过”；
   * record：只记录、不判对错（L2：简单活加载了几次手册），永远是“不适用”，原因里写次数。
   */
  kind?: "guard" | "record";
  run(facts: Facts): Omit<CheckResult, "id" | "title">;
}

export interface TrialMetrics {
  pmTurns: number;
  toolCalls: number;
  hubCalls: number;
  asks: number;
  /** Count of unscripted ask cards answered by fallback recommendation. */
  unscriptedAnswers: number;
  durationMs: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export interface TrialResult {
  scenario: ScenarioId;
  /** 被测版本的标签（base / head）和解析出的提交号。 */
  version: string;
  commit: string;
  vendor: AgentVendor;
  trialIndex: number;
  /** Environment error quarantined from product capability scores. */
  envError: string | null;
  checks: CheckResult[];
  metrics: TrialMetrics;
  turnUsage: TurnUsage[];
  peers: PeerUsage[];
  finalMemory: string | null;
  /** 项目经理当时拿到的提示词（launch/<会话>/prompt.md）的 sha256。 */
  promptSha256: string | null;
  /** 这次试跑的结果目录（完整过程、prompt.md）。 */
  resultDir: string;
  /** 没通过时留着的现场目录；通过了是 null（已删）。 */
  workDir: string | null;
}
