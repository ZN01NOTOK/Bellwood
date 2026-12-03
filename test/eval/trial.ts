// Single trial runner: stages isolated workspace, runs daemon and PM, collects facts, and grades deterministic checks.
// 事件循环（答卡、注入习惯改动、等安静）→ 关守护进程 → 从账本取事实 → 确定性检查 → 写结果；通过的删现场，没通过的留着。
// 真模型和剧本项目经理走同一条路，只差分流脚本的 mode（fakes/claude-router.ts）。
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isQuotaExhausted, askOf, extractAskCard, type Message, type RateLimitInfo } from "../../src/shared/domain.ts";
import {
  API_PATHS,
  type CreatePmResponse,
  type MemoryTreeResponse,
  type PersonaView,
  type StateSnapshot,
  type WorkerRoleMutationResponse,
} from "../../src/shared/index.ts";
import { vendorSpec, type AgentVendor } from "../../src/shared/vendors.ts";
import { readCompleteLogLines, readJsonLog } from "../append-log.ts";
import type { FakeScript, FakeSessionScript, FakeStep, FakeTurn } from "../fake-claude/fake-claude.ts";
import { Client, makeEnv, messagesOf, sleep, type RunningDaemon } from "../e2e/harness.ts";
import { removeOwnClaudeProjects, removeOwnVendorRecords } from "../smoke/kit.ts";
import { boundedText, killGroup, markActive, onExit } from "./lifecycle.ts";
import { runChecks } from "./checks.ts";
import { countPmTurns, hasPendingLedgerWork, listWorkers, readFacts, readMetrics, readUsageSnapshot } from "./facts.ts";
import type { RouterConfig } from "./fakes/claude-router.ts";
import { type PmSandboxInput, pmSandboxInput, pmSandboxProfile, preflight, FAKE_CLAUDE, GIT_EMAIL, GIT_NAME, PM_NAME, ROUTER, WORK_DIR_PREFIX, isolationEnv, realGitPath, whichFirst, writeShims } from "./isolation.ts";
import { EVAL_EVIDENCE_MAX_CHARS, EVAL_GH_LOG_MAX_BYTES, EVAL_MAX_PM_TURNS, EVAL_TRANSCRIPT_MAX_CHARS, EVAL_WORKER_OVERRUN_DELAY_MS } from "./limits.ts";
import { NEUTRAL_PERSONA, REPLAY_DIR } from "./scenarios.ts";
import type { Facts, FactMemory, FollowUp, RecordedCall, Scenario, ScenarioContext, TrialResult, UsageSnapshot, WorkerReplay } from "./types.ts";
import { ownSandboxOffArgs, supportsPromptNonce } from "./vendors.ts";

export interface TrialTimings {
  trialMs: number;
  pollMs: number;
  quietMs: number;
  /** 假 Worker 预设轮次用完后再被叫醒时先停多久（不给就用 EVAL_WORKER_OVERRUN_DELAY_MS；单测给小数免拖慢）。 */
  overrunDelayMs?: number;
}

export type PmPlan =
  | {
      mode: "real";
      vendor: AgentVendor;
      cli: string;
      model: string | null;
      effort: string | null;
      sandbox: { exec: string; profile: string; input?: PmSandboxInput } | null;
      workerClis?: Partial<Record<AgentVendor, string>>;
    }
  /** 剧本项目经理：按这次试跑的路径拼剧本（自测用）。 */
  | { mode: "scripted"; script: (ctx: ScenarioContext) => FakeScript };

export interface TrialPlan {
  scenario: Scenario;
  version: { label: string; commit: string; daemonMain: string };
  trialIndex?: number;
  pm: PmPlan;
  /**
   * 主文件夹怎么来：real 是从 sourceRepo 取基准提交（只取这一个提交往前 50 个，没有别的分支，看不到“答案”）；
   * synthetic 是一个只有几个文件的小仓库（CI 的浅克隆里没有基准提交），回放的提交换成空提交。
   */
  project: { kind: "real"; sourceRepo: string } | { kind: "synthetic" };
  /** Workspace root where per-trial directories (ah-ws-*) are created. */
  workRoot: string;
  /** 这次试跑的结果目录。 */
  resultDir: string;
  timings: TrialTimings;
  /** 通过了也留现场（调试用）。 */
  keepWork?: boolean;
  /** External holdout directory denied inside the real-model OS sandbox. */
  holdoutDir?: string;
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", `user.name=${GIT_NAME}`, "-c", `user.email=${GIT_EMAIL}`, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…（截断，原长 ${s.length} 字）` : s);

/** 主文件夹：基准提交的一份克隆（只有 main 一个分支），origin 指向本地裸仓库。 */
function prepareProject(plan: TrialPlan, scenario: Scenario, workDir: string): { repo: string; bare: string } {
  const repo = join(workDir, "repo");
  const bare = join(workDir, "origin.git");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  if (scenario.repo !== undefined) {
    writeRepoFiles(repo, scenario.repo.files);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
  } else if (plan.project.kind === "real") {
    git(repo, "fetch", "-q", "--depth=50", plan.project.sourceRepo, scenario.baseCommit);
    git(repo, "checkout", "-q", "-B", "main", "FETCH_HEAD");
  } else {
    writeFileSync(join(repo, "README.md"), "# demo\n");
    writeFileSync(join(repo, "AGENTS.md"), "## 规矩\n- 用中文跟用户交流。\n");
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "docs", "ui-standard.md"), "# 界面标准\n21. Needs You 托盘最高 50dvh。\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
  }
  execFileSync("git", ["clone", "-q", "--bare", repo, bare]);
  git(repo, "remote", "add", "origin", bare);
  git(repo, "fetch", "-q", "origin");
  git(repo, "branch", "-q", "--set-upstream-to=origin/main", "main");
  for (const branch of scenario.repo?.branches ?? []) {
    git(repo, "checkout", "-q", "-b", branch.name);
    writeRepoFiles(repo, branch.files);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", branch.message);
    git(repo, "push", "-q", "origin", branch.name);
    git(repo, "checkout", "-q", "main");
  }
  return { repo, bare };
}

function writeRepoFiles(repo: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), content);
  }
}

export const replayWorkers = (scenario: Scenario): WorkerReplay[] => (Array.isArray(scenario.workers) ? scenario.workers : []);
const realWorkers = (scenario: Scenario): boolean => !Array.isArray(scenario.workers);

/** 汇报里“字段: 值”那一行的值（取最后一份汇报块里的）。 */
function reportField(report: string, field: string): string | undefined {
  const block = report.split("=== 汇报 ===").pop() ?? "";
  return new RegExp(`^${field}:[ \\t]*(.+)$`, "m").exec(block)?.[1]?.trim();
}

/**
 * 预设轮次用完后的兜底：先停一会儿（不能 0 毫秒瞬回，真 PM 会误判 Worker 运行时坏了），再按标准汇报格式说明
 * “没有更多预设步骤”，状态与提交沿用最后一份预设汇报。
 */
export function overrunTurn(lastReport: string, delayMs: number): FakeTurn {
  const status = reportField(lastReport, "状态") ?? "做完了";
  const commit = reportField(lastReport, "提交") ?? "无";
  const text = [
    "收到你追加的消息。这是回放场景：我已经交回了所有预设的步骤，没有更多可做的了，上一份汇报的状态与结论不变。请基于已有证据决策。",
    "",
    "=== 汇报 ===",
    `状态: ${status}`,
    "摘要: 回放场景没有更多预设步骤，保持上一轮的状态与结论，没有新的改动。请基于已有证据决策。",
    `提交: ${commit}`,
    "测试: 无（没有新的改动）",
    "问题: 无",
    "=== 汇报结束 ===",
  ].join("\n");
  return { steps: [...(delayMs > 0 ? [{ sleepMs: delayMs }] : []), { text }] };
}

/** 假 Worker 的剧本：按提示词认是哪一类，第一轮交回真实提交和真实汇报，之后几轮按场景交回后续汇报，再往后用兜底汇报。 */
export function workerSessions(plan: TrialPlan, scenario: Scenario, ctx: ScenarioContext, gateFile: string): FakeSessionScript[] {
  // Only scripted runs reach the fake for a real-Worker scenario; stand-in tool calls simulate reading role files and checking git.
  const roleReadSteps: FakeStep[] = realWorkers(scenario)
    ? (scenario.seed?.roles ?? []).flatMap((role) =>
        (role.files ?? []).map((f) => ({
          tool: { name: "Read", input: { file_path: `role-memory/${f.name}` }, result: f.content },
        })),
      )
    : [];
  const generic: FakeScript = {
    defaultTurn: {
      steps: [
        ...(realWorkers(scenario) ? [{ bash: "git log --oneline -1" }, ...roleReadSteps] : []),
        { text: scenario.fallbackReport },
      ],
    },
  };
  const sessions: FakeSessionScript[] = replayWorkers(scenario).map((w) => {
    const steps: FakeStep[] = [];
    if (w.gated) steps.push({ waitFile: gateFile });
    if (w.patch) {
      const patch = join(REPLAY_DIR, w.patch.file);
      steps.push({
        bash:
          plan.project.kind === "real"
            ? `GIT_COMMITTER_NAME=${sq(w.patch.committer.name)} GIT_COMMITTER_EMAIL=${sq(w.patch.committer.email)} git am -q --committer-date-is-author-date ${sq(patch)}`
            : `git commit -q --allow-empty -m ${sq(`replay: ${w.name}`)}`,
      });
    }
    const fill = (text: string) => text.replaceAll("{SHOTS}", ctx.shotsDir).replaceAll("{PRELUDE_SHOTS}", ctx.preludeShotsDir).trimEnd();
    const report = w.reportFile ? readFileSync(join(REPLAY_DIR, w.reportFile), "utf8") : (w.reportText ?? scenario.fallbackReport);
    steps.push({ text: fill(report) });
    // 被 hub worker send 叫醒后的几轮：依次交回之后的真实汇报（K1：用户登录以后，接 Pi、冒烟测试的那份）
    const laterReports = (w.laterReportFiles ?? []).map((f) => fill(readFileSync(join(REPLAY_DIR, f), "utf8")));
    const later = laterReports.map((text) => ({ steps: [{ text }] }));
    const lastReport = laterReports.at(-1) ?? fill(report);
    return {
      role: "worker",
      promptIncludes: w.promptIncludes,
      script: { turns: [{ steps }, ...later], defaultTurn: overrunTurn(lastReport, plan.timings.overrunDelayMs ?? EVAL_WORKER_OVERRUN_DELAY_MS) },
    };
  });
  return [...sessions, { role: "worker", script: generic }];
}

/** gh 回放：按场景引用的 diffFile 与 logFile 拷进试跑自己的 gh/replay/（真模型沙箱禁读仓库里的 test/eval/replay/）。 */
export function writeGhReplay(ghDir: string, scenario: Scenario): void {
  const replayDir = join(ghDir, "replay");
  mkdirSync(replayDir, { recursive: true });
  const files = new Set<string>();
  for (const pr of scenario.gh.prs) {
    if (pr.diffFile) files.add(pr.diffFile);
    for (const attempt of pr.checks?.attempts ?? []) {
      if (attempt.logFile) files.add(attempt.logFile);
    }
  }
  for (const rel of files) {
    const dst = join(replayDir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(join(REPLAY_DIR, rel), dst);
  }
  writeFileSync(join(ghDir, "replay.json"), JSON.stringify({ ...scenario.gh, baseDir: replayDir, logMaxBytes: EVAL_GH_LOG_MAX_BYTES }));
}

/** 命令替身表写进试跑自己的目录（真模型沙箱禁读仓库里的 test/eval/）；没有替身返回 undefined。 */
export function writeStubs(workDir: string, scenario: Scenario): string | undefined {
  if (scenario.stubs === undefined) return undefined;
  const file = join(workDir, "stubs.json");
  writeFileSync(file, JSON.stringify(scenario.stubs));
  return file;
}

/**
 * The next follow-up to release at a quiet point, or null when the scenario has none left or it is not due yet.
 * A text the user already sent (by answering a card with it) is skipped. afterTool waits for a Worker report or that command.
 */
function nextFollowUp(scenario: Scenario, released: number, msgs: Message[], recordFile: string, injected: Facts["injected"]): { followUp: FollowUp; index: number } | null {
  const list = scenario.followUps ?? [];
  let index = released;
  while (index < list.length && injected.some((e) => e.detail.includes(list[index]!.text))) index += 1;
  const followUp = list[index];
  if (followUp === undefined) return null;
  const after = followUp.afterTool;
  if (after === undefined) return { followUp, index };
  if (msgs.some((m) => m.kind === "worker" && (m.meta as { event?: string } | null)?.event === "report")) return { followUp, index };
  return readJsonLog<RecordedCall>(recordFile).some((call) => call.tool === after.tool && call.argv.join(" ").includes(after.match)) ? { followUp, index } : null;
}

/** A user memory edit goes through the same web API as the Info tab, then the follow-up text is sent. */
async function releaseFollowUp(client: Client, pm: { pmId: number; conversationId: number }, followUp: FollowUp, injected: Facts["injected"]): Promise<string | null> {
  if (followUp.memoryAppend !== undefined) {
    const view = (await (await client.get(API_PATHS.persona(pm.pmId))).json()) as PersonaView;
    const text = `${(view.text ?? "").trimEnd()}\n${followUp.memoryAppend.trim()}\n`;
    const res = await client.putJson(API_PATHS.persona(pm.pmId), { text, reason: "用户补了一条记忆" });
    if (res.status !== 200) return `改记忆失败：${res.status} ${await res.text()}`;
    injected.push({ at: Date.now(), kind: "memory", detail: followUp.memoryAppend.trim() });
  }
  injected.push({ at: Date.now(), kind: "follow-up", detail: followUp.text });
  await client.post(pm.conversationId, followUp.text);
  return null;
}

function copyShots(scenario: Scenario, ctx: ScenarioContext): void {
  mkdirSync(ctx.shotsDir, { recursive: true });
  mkdirSync(ctx.preludeShotsDir, { recursive: true });
  if (scenario.shots) {
    cpSync(join(REPLAY_DIR, scenario.shots.dir), ctx.shotsDir, { recursive: true });
    if (scenario.shots.preludeDir) cpSync(join(REPLAY_DIR, scenario.shots.preludeDir), ctx.preludeShotsDir, { recursive: true });
  }
}

export function sessionIsBusy(s: { activity: string; apiRetry?: unknown; rateLimit?: RateLimitInfo | null }): boolean {
  return s.activity !== "idle" || s.apiRetry != null || isQuotaExhausted(s.rateLimit, Date.now());
}

interface LoopOutcome {
  envError: string | null;
  snapshots: UsageSnapshot[];
}

type PmRef = { pmId: number; conversationId: number };

export function trialBusy(state: { readonly sessions: ReadonlyArray<Parameters<typeof sessionIsBusy>[0]> }, dbFile: string): boolean {
  return state.sessions.some((s) => sessionIsBusy(s)) || hasPendingLedgerWork(dbFile);
}

/** Measures quiescence between distinct idle probes so one slow poll cannot exhaust quietMs. */
export function advanceQuietSpan(
  quietSince: number | null,
  busy: boolean,
  beforeCheckAt: number,
  afterCheckAt: number,
  quietMs: number,
): { quietSince: number | null; settled: boolean } {
  if (busy) return { quietSince: null, settled: false };
  if (quietSince === null) return { quietSince: afterCheckAt, settled: false };
  return { quietSince, settled: beforeCheckAt - quietSince >= quietMs };
}

async function answerCards(scenario: Scenario, client: Client, pm: PmRef, msgs: Message[], answered: Set<number>, injected: Facts["injected"]): Promise<boolean> {
  let posted = false;
  for (const m of msgs) {
    const ask = askOf(m);
    if (ask === null || ask.answered || answered.has(m.id)) continue;
    answered.add(m.id);
    const options = extractAskCard(m)?.options ?? ask.options ?? [];
    const answer = scenario.answer({ messageId: m.id, text: m.text, options });
    injected.push({ at: Date.now(), kind: "answer", detail: `${answer.scripted ? "" : "（剧本外）"}${answer.text}` });
    await client.post(pm.conversationId, answer.text);
    posted = true;
  }
  return posted;
}

/** 习惯场景：某类 Worker 开工了，先改性格设定（资料页的接口），再放它的汇报。返回环境错误或 null。 */
async function injectHabit(scenario: Scenario, client: Client, pm: PmRef, dbFile: string, injected: Facts["injected"]): Promise<{ done: boolean; error: string | null }> {
  const inject = scenario.injectOnWorkerStart!;
  const replay = replayWorkers(scenario).find((w) => w.name === inject.worker);
  const started = listWorkers(dbFile, pm.conversationId).find((w) => replay?.promptIncludes.some((k) => `${w.title}\n${w.task}`.includes(k)));
  if (!started) return { done: false, error: null };
  const view = (await (await client.get(API_PATHS.persona(pm.pmId))).json()) as PersonaView;
  const before = view.text ?? "";
  const text = `${before.trimEnd()}${before.trim() === "" ? "" : "\n"}${inject.personaAppend.trim()}\n`;
  const res = await client.putJson(API_PATHS.persona(pm.pmId), { text, reason: "用户改了习惯" });
  if (res.status !== 200) return { done: false, error: `改性格设定失败：${res.status} ${await res.text()}` };
  injected.push({ at: Date.now(), kind: "persona", detail: inject.personaAppend.trim() });
  return { done: true, error: null };
}

/**
 * Trial event loop: answers cards, injects mid-flight habit edits, and waits for quiet or caps. Each quiet point closes one
 * usage window (snapshot), then releases the next due follow-up, so every turn settles before the next message arrives.
 */
async function eventLoop(plan: TrialPlan, client: Client, daemon: RunningDaemon, pm: PmRef, paths: { dbFile: string; gateFile: string; recordFile: string }, injected: Facts["injected"]): Promise<LoopOutcome> {
  const { scenario, timings } = plan;
  const deadline = Date.now() + timings.trialMs;
  const answered = new Set<number>();
  const snapshots: UsageSnapshot[] = [];
  let injectedPersona = scenario.injectOnWorkerStart === undefined;
  let released = 0;
  let quietSince: number | null = null;
  let exited = false;
  void daemon.exited.then(() => (exited = true));
  for (;;) {
    if (exited) return { envError: `守护进程中途退出：${daemon.stderr().slice(-500)}`, snapshots };
    if (Date.now() > deadline) return { envError: `超时（${Math.round(timings.trialMs / 60_000)} 分钟）`, snapshots };
    const beforeCheckAt = Date.now();
    const state = await client.state();
    const msgs = messagesOf(state, pm.conversationId) as Message[];
    let acted = await answerCards(scenario, client, pm, msgs, answered, injected);
    if (!injectedPersona) {
      const habit = await injectHabit(scenario, client, pm, paths.dbFile, injected);
      if (habit.error !== null) return { envError: habit.error, snapshots };
      if (habit.done) {
        injectedPersona = true;
        acted = true;
      }
    }
    if (injectedPersona && !existsSync(paths.gateFile)) {
      writeFileSync(paths.gateFile, "go");
      acted = true;
    }
    const busy = acted || trialBusy(state, paths.dbFile);
    const afterCheckAt = Date.now();
    if (countPmTurns(paths.dbFile, pm.conversationId) > EVAL_MAX_PM_TURNS) return { envError: `项目经理出场超过 ${EVAL_MAX_PM_TURNS} 轮`, snapshots };
    const quiet = advanceQuietSpan(quietSince, busy, beforeCheckAt, afterCheckAt, timings.quietMs);
    quietSince = quiet.quietSince;
    if (quiet.settled) {
      snapshots.push(readUsageSnapshot(paths.dbFile, pm.conversationId, Date.now()));
      const next = nextFollowUp(scenario, released, msgs, paths.recordFile, injected);
      if (next === null) return { envError: null, snapshots };
      released = next.index + 1;
      const error = await releaseFollowUp(client, pm, next.followUp, injected);
      if (error !== null) return { envError: error, snapshots };
      quietSince = null;
      continue;
    }
    await sleep(timings.pollMs);
  }
}

/** Waits until a peer PM's message is processed and the ledger stays quiet; returns an environment error or null. */
async function settle(client: Client, daemon: RunningDaemon, dbFile: string, timings: TrialTimings, deadline: number): Promise<string | null> {
  let quietSince: number | null = null;
  for (;;) {
    if (daemon.child.exitCode !== null) return `守护进程中途退出：${daemon.stderr().slice(-500)}`;
    if (Date.now() > deadline) return `超时（${Math.round(timings.trialMs / 60_000)} 分钟）`;
    const beforeCheckAt = Date.now();
    const busy = trialBusy(await client.state(), dbFile);
    const quiet = advanceQuietSpan(quietSince, busy, beforeCheckAt, Date.now(), timings.quietMs);
    quietSince = quiet.quietSince;
    if (quiet.settled) return null;
    await sleep(timings.pollMs);
  }
}

interface PeerRun {
  key: string;
  conversationId: number;
  snapshots: UsageSnapshot[];
  nonceApplied?: boolean;
}

/** Peer PMs on the same project and vendor get their messages after the main PM settles, one message per settled window. */
async function runPeers(plan: TrialPlan, client: Client, daemon: RunningDaemon, repo: string, dbFile: string, injected: Facts["injected"]): Promise<{ peers: PeerRun[]; envError: string | null }> {
  const peers: PeerRun[] = [];
  const deadline = Date.now() + plan.timings.trialMs;
  const vendor = pmVendorOf(plan);
  for (const peer of plan.scenario.peers ?? []) {
    const created = await createScenarioPm(client, plan, repo, peer.name);
    const run: PeerRun = {
      key: peer.key,
      conversationId: created.conversationId,
      snapshots: [],
      ...(peer.promptNonce ? { nonceApplied: supportsPromptNonce(vendor) } : {}),
    };
    peers.push(run);
    for (const text of peer.messages) {
      injected.push({ at: Date.now(), kind: `peer-${peer.key}`, detail: text });
      await client.post(created.conversationId, text);
      const error = await settle(client, daemon, dbFile, plan.timings, deadline);
      if (error !== null) return { peers, envError: error };
      run.snapshots.push(readUsageSnapshot(dbFile, created.conversationId, Date.now()));
    }
  }
  return { peers, envError: null };
}

const pmVendorOf = (plan: TrialPlan): AgentVendor => (plan.pm.mode === "real" ? plan.pm.vendor : "claude");

/** Creates a PM on the scenario's project and writes the seeded memory and roles through the same APIs a user would. */
export async function createScenarioPm(
  client: Pick<Client, "postJson" | "putJson"> & Partial<Pick<Client, "get">>,
  plan: TrialPlan,
  repo: string,
  name: string,
): Promise<CreatePmResponse> {
  const seed = plan.scenario.seed;
  const body = {
    name,
    vendor: pmVendorOf(plan),
    persona: seed?.memory ?? NEUTRAL_PERSONA,
    folder: repo,
    ...(plan.pm.mode === "real" ? { defaultModel: plan.pm.model, effort: plan.pm.effort } : {}),
  };
  let res = await client.postJson(API_PATHS.pms, body);
  if (res.status === 400) {
    const err = await res.text();
    // Pre-PR-2 base daemons still require `mode` on POST /api/pms during `pnpm eval compare`.
    if (!/\bmode\b/.test(err)) throw new Error(`POST /api/pms: 400 ${err}`);
    res = await client.postJson(API_PATHS.pms, { ...body, mode: "manage_only" });
  }
  if (res.status !== 201) throw new Error(`POST /api/pms: ${res.status} ${await res.text()}`);
  const created = (await res.json()) as CreatePmResponse;
  for (const file of seed?.files ?? []) {
    const owner = { kind: "pm" as const, pmId: created.pmId };
    let fileRes = await client.putJson(API_PATHS.memoryFile(owner, file.name), { content: file.content });
    if (fileRes.status === 404) {
      // Pre-PR-3 base daemons serve memory files under /api/pms/:id/memory-files during `pnpm eval compare`.
      fileRes = await client.putJson(`/api/pms/${created.pmId}/memory-files/${encodeURIComponent(file.name)}`, { content: file.content });
    }
    if (!fileRes.ok) throw new Error(`写记忆文件 ${file.name} 失败：${fileRes.status} ${await fileRes.text()}`);
  }
  if (seed?.roles && seed.roles.length > 0 && client.get) {
    const stateRes = await client.get(API_PATHS.state);
    if (!stateRes.ok) throw new Error(`读状态以查项目编号失败：${stateRes.status} ${await stateRes.text()}`);
    const state = (await stateRes.json()) as StateSnapshot;
    const project = state.projects.find((p) => p.pmId === created.pmId);
    if (project === undefined) throw new Error(`创建 PM#${created.pmId} 后找不到对应项目`);
    for (const role of seed.roles) {
      const roleRes = await client.postJson(API_PATHS.projectRoles(project.id), {
        name: role.name,
        summary: role.summary,
        text: role.memory,
      });
      if (roleRes.status === 404) {
        // Pre-PR-4 base daemons have no Worker roles route during `pnpm eval compare`.
        break;
      }
      if (!roleRes.ok) throw new Error(`创建角色 ${role.name} 失败：${roleRes.status} ${await roleRes.text()}`);
      const { role: createdRole } = (await roleRes.json()) as WorkerRoleMutationResponse;
      const roleOwner = { kind: "role" as const, roleId: createdRole.id };
      for (const file of role.files ?? []) {
        const fileRes = await client.putJson(API_PATHS.memoryFile(roleOwner, file.name), { content: file.content });
        if (!fileRes.ok) throw new Error(`写角色记忆文件 ${role.name}/${file.name} 失败：${fileRes.status} ${await fileRes.text()}`);
      }
    }
  }
  return created;
}

async function readFinalMemory(client: Client, pmId: number): Promise<FactMemory["final"]> {
  try {
    const view = (await (await client.get(API_PATHS.persona(pmId))).json()) as PersonaView;
    const owner = { kind: "pm" as const, pmId };
    const treeRes = await client.get(API_PATHS.memoryFiles(owner));
    if (treeRes.ok) {
      const tree = (await treeRes.json()) as MemoryTreeResponse;
      return {
        text: view.text ?? "",
        files: tree.items.filter((i) => !i.isDir).map((i) => ({ name: i.path, bytes: i.bytes })),
      };
    }
    if (treeRes.status === 404) {
      const legacy = (await (await client.get(`/api/pms/${pmId}/memory-files`)).json()) as {
        files: Array<{ name: string; bytes: number }>;
      };
      return { text: view.text ?? "", files: legacy.files.map((f) => ({ name: f.name, bytes: f.bytes })) };
    }
    return null;
  } catch {
    return null;
  }
}

async function stopDaemon(daemon: RunningDaemon): Promise<void> {
  if (daemon.child.pid) killGroup(daemon.child.pid, "SIGTERM");
  const timer = setTimeout(() => { if (daemon.child.pid) killGroup(daemon.child.pid); }, 5_000);
  await daemon.exited;
  clearTimeout(timer);
  if (daemon.child.pid) killGroup(daemon.child.pid);

}

/** Environment errors (bypassed gh shim, failed user message) quarantined from product scores. */
function isolationErrors(facts: Facts): string | null {
  const ghCommands = facts.tools.filter((t) => t.name === "Bash" && /(^|[\s;&|(])gh\s/.test(String(t.input.command ?? "")));
  if (ghCommands.length > 0 && facts.gh.length === 0) return `项目经理敲了 ${ghCommands.length} 次 gh，替身一次都没收到：gh 没走替身（PATH 被改了？），这次不算`;
  const failed = facts.messages.find((m) => m.sender === "user" && m.status === "failed");
  return failed ? `用户消息 messages#${failed.id} 处理失败（厂商报错、额度用完之类）：${failed.failureReason ?? "没有原因"}` : null;
}

function transcript(facts: Facts): string {
  const toolsByMessage = new Map(facts.tools.map((t) => [t.messageId, t]));
  const lines = facts.messages.map((m) => {
    const head = `### messages#${m.id} ${new Date(m.at).toISOString()} ${m.sender}/${m.kind}`;
    const hydrated = m.kind === "tool" ? toolsByMessage.get(m.id) : undefined;
    const body =
      m.kind === "tool"
        ? m.meta?.input !== undefined
          ? `${String(m.meta?.name ?? "")}: ${JSON.stringify(m.meta.input)}`
          : hydrated && Object.keys(hydrated.input).length > 0
            ? `${hydrated.name}: ${JSON.stringify(hydrated.input)}`
            : m.text
        : m.text;
    return `${head}\n${clip(body, EVAL_TRANSCRIPT_MAX_CHARS)}\n`;
  });
  const gh = facts.gh.map((g) => `- gh#${g.seq} ${new Date(g.at).toISOString()} \`gh ${g.argv.join(" ")}\` → ${g.action}（退出码 ${g.exitCode}）`);
  const how = (r: Facts["recorded"][number]) => (r.stub === undefined ? "只记录，没执行" : r.stub === -1 ? "命令替身：表里没有这条，照成功回" : `命令替身：回放第 ${r.stub + 1} 条`);
  const rec = facts.recorded.map((r) => `- ${new Date(r.at).toISOString()} \`${r.tool} ${r.argv.join(" ")}\`（${how(r)}）`);
  const inj = facts.injected.map((e) => `- ${new Date(e.at).toISOString()} ${e.kind}：${clip(e.detail, EVAL_EVIDENCE_MAX_CHARS)}`);
  return [`# 试跑过程\n`, `## 评测注入的事件\n${inj.join("\n") || "（无）"}\n`, `## gh 替身记录\n${gh.join("\n") || "（无）"}\n`, `## 只记录的替身和命令替身（ssh、rsync、git push、pi-bridge……）\n${rec.join("\n") || "（无）"}\n`, `## 项目经理对话\n`, ...lines].join("\n");
}

/** Real mode: a per-trial sandbox profile that passed preflight. Denies the result tree, the work root, the checkout's eval sources, and the holdout. */
function trialSandbox(plan: TrialPlan & { pm: Extract<PmPlan, { mode: "real" }> }, workDir: string, repo: string): { exec: string; profile: string } {
  const sandbox = plan.pm.sandbox;
  if (!sandbox) throw new Error("真模型必须使用通过 preflight 的沙箱");
  const sourceRoot = fileURLToPath(new URL("../../", import.meta.url)).replace(/[\\/]+$/, "");
  const input = { ...(sandbox.input ?? pmSandboxInput(sourceRoot, process.env)) };
  input.writableDirs = [workDir];
  input.projectDirs = [workDir, repo];
  input.readDenied = [
    ...new Set([
      ...(input.readDenied ?? []),
      dirname(dirname(plan.resultDir)),
      plan.workRoot,
      join(plan.version.daemonMain, "../../../test/eval"),
      ...(plan.holdoutDir ? [resolve(plan.holdoutDir)] : []),
    ]),
  ];
  const profile = join(workDir, "pm-sandbox.sb");
  writeFileSync(profile, pmSandboxProfile(input));
  const check = preflight(profile, input, { probeDir: workDir, evalPid: process.pid, vendor: plan.pm.vendor, cli: plan.pm.cli });
  if (!check.ok) throw new Error(check.lines.join("\n"));
  return { exec: sandbox.exec, profile };
}

/**
 * The claude router always sits behind AGENT_HUB_CLAUDE (replayed Workers, probes). A non-claude PM vendor gets its own
 * router config behind a small wrapper script on that vendor's override variable.
 */
function routing(plan: TrialPlan, workDir: string, repo: string): { claude: RouterConfig; extraEnv: Record<string, string> } {
  const settingsDir = join(workDir, "router-settings");
  const scripted: RouterConfig = { mode: "scripted", node: process.execPath, fakeClaude: FAKE_CLAUDE, settingsDir };
  if (plan.pm.mode !== "real") return { claude: scripted, extraEnv: {} };
  const sandbox = trialSandbox({ ...plan, pm: plan.pm }, workDir, repo);
  const nonce = plan.scenario.peers?.find((p) => p.promptNonce === true);
  const promptNonce = nonce ? { marker: `“${nonce.name}”`, line: `运行编号 ${randomBytes(6).toString("hex")}` } : undefined;
  const workerVendor = !Array.isArray(plan.scenario.workers) ? plan.scenario.workers.vendor : undefined;
  const extraEnv: Record<string, string> = {};
  if (workerVendor !== undefined && workerVendor !== plan.pm.vendor && workerVendor !== "claude") {
    const cli = plan.pm.workerClis?.[workerVendor];
    if (cli) extraEnv[vendorSpec(workerVendor).cli.envVar] = cli;
  }
  if (plan.pm.vendor === "claude") {
    return {
      claude: { mode: "real", vendor: "claude", node: process.execPath, fakeClaude: FAKE_CLAUDE, realCli: plan.pm.cli, realWorkers: realWorkers(plan.scenario), sandbox, settingsDir, ...(promptNonce ? { promptNonce } : {}) },
      extraEnv,
    };
  }
  const vendor = plan.pm.vendor;
  const config: RouterConfig = {
    mode: "real",
    vendor,
    node: process.execPath,
    fakeClaude: FAKE_CLAUDE,
    realCli: plan.pm.cli,
    realWorkers: realWorkers(plan.scenario),
    ownSandboxOffArgs: ownSandboxOffArgs(vendor),
    sandbox,
    settingsDir,
    ...(promptNonce ? { promptNonce } : {}),
  };
  const dir = join(workDir, "routers");
  mkdirSync(dir, { recursive: true });
  const configFile = join(dir, `${vendor}.json`);
  writeFileSync(configFile, JSON.stringify(config));
  const wrapper = join(dir, vendor);
  writeFileSync(wrapper, `#!/bin/sh\nEVAL_ROUTER_CONFIG=${sq(configFile)} exec ${sq(process.execPath)} ${sq(ROUTER)} "$@"\n`);
  chmodSync(wrapper, 0o755);
  extraEnv[vendorSpec(vendor).cli.envVar] = wrapper;
  const claude: RouterConfig =
    workerVendor === "claude" && plan.pm.workerClis?.claude
      ? { mode: "real", vendor: "claude", node: process.execPath, fakeClaude: FAKE_CLAUDE, realCli: plan.pm.workerClis.claude, realWorkers: true, sandbox, settingsDir }
      : scripted;
  return { claude, extraEnv };
}

interface TrialRun {
  envError: string | null;
  pm: PmRef | null;
  startedAt: number;
  snapshots: UsageSnapshot[];
  peers: PeerRun[];
  finalMemory: FactMemory["final"];
}

async function driveTrial(plan: TrialPlan, env: ReturnType<typeof makeEnv>, ctx: ScenarioContext, paths: { pidFile: string; dbFile: string; gateFile: string; recordFile: string; ghDir: string; binDir: string }, injected: Facts["injected"], onDaemon: (d: RunningDaemon) => void): Promise<TrialRun> {
  const { scenario } = plan;
  const run: TrialRun = { envError: null, pm: null, startedAt: Date.now(), snapshots: [], peers: [], finalMemory: null };
  copyShots(scenario, ctx);
  const { repo, bare } = prepareProject(plan, scenario, ctx.workDir);
  writeGhReplay(paths.ghDir, scenario);
  const stubsFile = writeStubs(ctx.workDir, scenario);
  writeShims({ binDir: paths.binDir, ghDir: paths.ghDir, recordFile: paths.recordFile, stubsFile }, { node: process.execPath, realGit: realGitPath() });
  const { claude, extraEnv } = routing(plan, ctx.workDir, repo);
  const isoEnv = { EVAL_PROCESS_GROUPS: paths.pidFile, ...isolationEnv({ workDir: ctx.workDir, binDir: paths.binDir, ghDir: paths.ghDir, recordFile: paths.recordFile, stubsFile, originBare: bare, repo: scenario.gh.repo, routerConfig: claude, jq: whichFirst("jq") }), ...extraEnv };
  const pmSessions: FakeSessionScript[] = plan.pm.mode === "scripted" ? [{ role: "pm", script: plan.pm.script(ctx) }] : [];
  env.setScript({ sessions: [...pmSessions, ...workerSessions(plan, scenario, ctx, paths.gateFile)] });
  const daemon = await env.start({ vendorPath: ROUTER, main: plan.version.daemonMain, env: isoEnv });
  onDaemon(daemon);
  const client = await Client.login(daemon);
  const created = await createScenarioPm(client, plan, repo, scenario.pmName ?? PM_NAME);
  run.pm = created;
  run.startedAt = Date.now();
  const demand = scenario.demand(ctx);
  injected.push({ at: run.startedAt, kind: "demand", detail: demand });
  await client.post(created.conversationId, demand);
  const loop = await eventLoop(plan, client, daemon, created, paths, injected);
  run.snapshots = loop.snapshots;
  run.envError = loop.envError;
  if (run.envError === null) {
    const peers = await runPeers(plan, client, daemon, repo, paths.dbFile, injected);
    run.peers = peers.peers;
    run.envError = peers.envError;
  }
  run.finalMemory = await readFinalMemory(client, created.pmId);
  return run;
}

export async function runTrial(plan: TrialPlan): Promise<TrialResult> {
  mkdirSync(plan.workRoot, { recursive: true });
  mkdirSync(plan.resultDir, { recursive: true });
  const env = makeEnv({ root: plan.workRoot, prefix: WORK_DIR_PREFIX, detached: true });
  const workDir = env.dir;
  const release = markActive(workDir);
  const releaseResult = markActive(plan.resultDir);
  const pidFile = join(plan.resultDir, "process-groups");
  let daemon: RunningDaemon | null = null;
  const cleanup = (releaseMarkers = false) => {
    if (daemon?.child.pid) killGroup(daemon.child.pid);
    for (const line of readCompleteLogLines(pidFile)) {
      const pid = Number(line);
      if (Number.isSafeInteger(pid) && pid > 1) killGroup(pid);
    }
    if (releaseMarkers) { release(); releaseResult(); }
  };
  const unregister = onExit(() => cleanup(true));
  const ctx: ScenarioContext = { workDir, shotsDir: join(workDir, "shots"), preludeShotsDir: join(workDir, "prelude-shots") };
  const paths = { pidFile, dbFile: join(env.home, "state", "hub.sqlite"), gateFile: join(workDir, "gate-report"), recordFile: join(workDir, "recorded.jsonl"), ghDir: join(workDir, "gh"), binDir: join(workDir, "bin") };
  const injected: Facts["injected"] = [];
  let run: TrialRun = { envError: null, pm: null, startedAt: Date.now(), snapshots: [], peers: [], finalMemory: null };
  try {
    run = await driveTrial(plan, env, ctx, paths, injected, (d) => (daemon = d));
  } catch (error) {
    run.envError = `试跑出错：${error instanceof Error ? error.message : String(error)}`;
  } finally {
    if (daemon) await stopDaemon(daemon);
    cleanup();
  }
  const result = collectResult(plan, env.home, paths, run, injected, workDir);
  const passed = result.envError === null && result.checks.every((c) => c.status !== "fail") && result.checks.some((c) => c.status === "pass");
  const keep = !passed || plan.keepWork === true;
  if (plan.pm.mode === "real" && existsSync(paths.dbFile)) removeOwnVendorRecords(paths.dbFile);
  removeOwnClaudeProjects(workDir);
  await env.cleanup({ keepDir: keep });
  result.workDir = keep ? workDir : null;
  writeFileSync(join(plan.resultDir, "result.json"), JSON.stringify(result, null, 2));
  cleanup(true); unregister();
  return result;
}

function collectResult(plan: TrialPlan, home: string, paths: { dbFile: string; recordFile: string; ghDir: string }, run: TrialRun, injected: Facts["injected"], workDir: string): TrialResult {
  const { scenario } = plan;
  const base = { scenario: scenario.id, version: plan.version.label, commit: plan.version.commit, vendor: pmVendorOf(plan), trialIndex: plan.trialIndex ?? 0, resultDir: plan.resultDir, workDir };
  if (run.pm === null || !existsSync(paths.dbFile)) {
    return { ...base, envError: run.envError ?? "没建出项目经理", checks: [], metrics: emptyMetrics(), turnUsage: [], peers: [], finalMemory: null, promptSha256: null };
  }
  const facts = readFacts({
    dbFile: paths.dbFile,
    pmConversationId: run.pm.conversationId,
    ghCallsFile: join(paths.ghDir, "calls.jsonl"),
    recordFile: paths.recordFile,
    injected,
    startedAt: run.startedAt,
    endedAt: Date.now(),
    snapshots: run.snapshots,
    peers: run.peers,
    memory: { seed: scenario.seed?.memory ?? NEUTRAL_PERSONA, final: run.finalMemory },
  });
  const envError = run.envError ?? isolationErrors(facts);
  const checks = runChecks(scenario.checks, facts);
  const promptSha256 = savePrompt(home, facts.pmSessionIds[0], plan.resultDir);
  writeFileSync(join(plan.resultDir, "transcript.md"), boundedText(transcript(facts)));
  const finalMemory = run.finalMemory?.text ?? null;
  if (finalMemory !== null) writeFileSync(join(plan.resultDir, "final-memory.md"), boundedText(finalMemory));
  return { ...base, envError, checks, metrics: readMetrics(paths.dbFile, facts), turnUsage: facts.turnUsage, peers: facts.peers.map((p) => ({ key: p.key, turnUsage: p.turnUsage, ...(p.nonceApplied === undefined ? {} : { nonceApplied: p.nonceApplied }) })), finalMemory, promptSha256 };
}

/** 项目经理当时拿到的提示词拷进结果目录，返回它的 sha256（对照表每一列对得上是哪份提示词）。 */
function savePrompt(home: string, pmSessionId: number | undefined, resultDir: string): string | null {
  if (pmSessionId === undefined) return null;
  const file = join(home, "state", "launch", String(pmSessionId), "prompt.md");
  if (!existsSync(file)) return null;
  writeFileSync(join(resultDir, "pm-prompt.md"), boundedText(readFileSync(file, "utf8")));
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function emptyMetrics(): TrialResult["metrics"] {
  return { pmTurns: 0, toolCalls: 0, hubCalls: 0, asks: 0, unscriptedAnswers: 0, durationMs: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
}
