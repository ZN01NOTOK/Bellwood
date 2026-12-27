// Worker worktree 自动清理测试（全部使用临时目录和临时 git 仓库，绝不碰真实 ~/.agent-hub/worktrees）：
// 覆盖：已合并删（分支保留） / 收工满 3 天且干净删（分支保留） / 有改动不删（含已跟踪修改、暂存、未跟踪文件；PR 已合并也不删） /
// 在跑不删 / 不用 worktree 跳过 / 不在 worktrees 目录下不删（含符号链接越界） / 手动删过的跳过 /
// git worktree move 失败记日志下轮重试并 prune / 每轮 git status 名额与轮转（长期删不掉的不占名额）/ 没候选时零 git 调用 / 删到一半下一轮接着删完 /
// 孤儿目录（外部解绑残留）/ 审查目录收工即删（走同样的两步删除，挪到一半中断下一轮接着删）/ detached HEAD 与另开的分支 / 0 提交探索目录 / rebase 中途 / status.showUntrackedFiles=no 时未跟踪文件照样拦 / 被忽略的文件随目录删 / 相对路径不删。
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { PmId, SessionId, WorkerId, WorkerRecord } from "../shared/domain.ts";
import { ACTION_RETRY, API_PATHS, ENV_HOME, ENV_PORT, VENDOR_LIST } from "../shared/index.ts";
import { PM_ARCHIVE_RETENTION_MS, RESOURCES_SAMPLE_PATHS_MAX, WORKTREE_CLEANUP_BATCH_LIMIT, WORKTREE_RETENTION_MS } from "../shared/limits.ts";
import { projectWorktreesDir, resolveHubPaths, workerWorktreePath } from "../shared/paths.ts";
import { writeExecutableNodeScript } from "../../test/fake-cli-shim.ts";
import { startDaemon } from "./daemon.ts";
import { createActionExecutor } from "./actions/index.ts";
import { PARENT_SESSION_ENV } from "./driver/protocol.ts";
import { parseWorktreeList } from "./git/git.ts";
import { addWorktree, createRepoLock, realpathLoose } from "./git/index.ts";
import { createReviewVerifyHandler, createSessionEndHandler, createWorktreeCreateHandler } from "./handlers.ts";
import { createResolveFolder } from "./ledger/files.ts";
import { createLedger, type SqliteLedger } from "./ledger/index.ts";
import { ensureProjectWorktreeBridge, loadManagedWorktreeRoots, normalizePathForComparison, registerManagedWorktreeRoot } from "./platform/index.ts";
import { createBranchCleanup } from "./resources/branch-cleanup.ts";
import { createResourceDecisionsStore } from "./resources/decisions.ts";
import { createResourceInspector } from "./resources/inspector.ts";
import { createSessionTmpStore, shortOsTmpRoot } from "./session-tmp.ts";
import { openTestDb } from "./store/test-helpers.ts";
import { openStore, type Db } from "./store/index.ts";
import { createWorktreeCleanup, startWorktreeCleanup } from "./worktree-cleanup.ts";

let emptyGitConfig: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_SYSTEM: emptyGitConfig },
  }).trim();
}

function isWorktreeListed(repoFolder: string, worktreePath: string): boolean {
  const target = normalizePathForComparison(realpathLoose(worktreePath));
  return parseWorktreeList(git(repoFolder, "worktree", "list", "--porcelain")).some(
    (entry) => normalizePathForComparison(realpathLoose(entry.path)) === target,
  );
}

const T0 = 1_700_000_000_000;

let db: Db;
let root: string;
let dataHome: string;
let worktreesDir: string;
let repo: string;
let now: number;
let logs: string[];
let ledger: SqliteLedger;
let pm: { pmId: PmId; sessionId: SessionId };

let templateRoot: string;

function createEmptyGitConfig(dir: string): void {
  emptyGitConfig = join(dir, ".empty-gitconfig");
  writeFileSync(emptyGitConfig, "");
}

beforeAll(() => {
  templateRoot = mkdtempSync(join(shortOsTmpRoot(), "ah-wtc-template-"));
  createEmptyGitConfig(templateRoot);
  const template = join(templateRoot, "repo");
  mkdirSync(template);
  git(template, "init", "-q", "-b", "main");
  git(template, "config", "core.autocrlf", "false");
  writeFileSync(join(template, "README.md"), "init\n");
  git(template, "add", "-A");
  git(template, "commit", "-q", "-m", "init");
});

afterAll(() => {
  if (templateRoot) rmSync(templateRoot, { recursive: true, force: true });
});

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(shortOsTmpRoot(), "ah-wtc-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  createEmptyGitConfig(root);
  dataHome = join(root, ".agent-hub");
  worktreesDir = join(dataHome, "worktrees");
  mkdirSync(worktreesDir, { recursive: true });
  repo = join(root, "work", "repo");
  cpSync(join(templateRoot, "repo"), repo, { recursive: true });

  db = openTestDb();
  onTestFinished(() => db.close());
  now = T0;
  logs = [];
  ledger = createLedger(db, {
    osSandboxed: () => true,
    now: () => now,
    initialSeq: 1_000,
    pmHomeRoot: join(dataHome, "pm-home"),
    dataHome,
    worktreesDir,
    resolveFolder: createResolveFolder({ dataHome, userHome: root }),
  });
  onTestFinished(() => ledger.close());
  const created = ledger.createPm({ name: "小林", persona: "", folder: repo });
  pm = { pmId: created.pm.id, sessionId: created.sessionId };
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function spawnWorktreeWorker(title = "修功能"): Promise<WorkerRecord> {
  const started = ledger.hubCall(
    pm.sessionId,
    "worker.start",
    { title, task: "把功能修好", vendor: "claude" },
    { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
  ).data.worker;
  const wt = await addWorktree({ repoFolder: repo, worktreePath: started.worktreePath!, branch: started.branch! });
  ledger.onWorktreeCreated(started.id, wt.baseCommit);
  return ledger.hubCall(pm.sessionId, "worker.show", { workerId: started.id }).data.worker;
}

/** 审查 Worker：不挂分支、记下被审分支，审查目录 detached 检出被审分支的提交。 */
async function spawnReviewWorker(reviewedBranch: string): Promise<WorkerRecord> {
  const started = ledger.hubCall(
    pm.sessionId,
    "worker.start",
    { title: "审查", task: "审查实现", vendor: "claude" },
    { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
  ).data.worker;
  db.run("UPDATE workers SET branch = NULL, review_json = ? WHERE id = ?", JSON.stringify({ branch: reviewedBranch, snapshot: null }), started.id);
  const wt = await addWorktree({ repoFolder: repo, worktreePath: started.worktreePath!, branch: null, base: `refs/heads/${reviewedBranch}` });
  ledger.onWorktreeCreated(started.id, wt.baseCommit);
  return ledger.hubCall(pm.sessionId, "worker.show", { workerId: started.id }).data.worker;
}

function endWorker(workerId: WorkerId): string {
  return ledger.hubCall(pm.sessionId, "worker.end", { workerId }).text;
}

function showWorker(workerId: WorkerId): string {
  return ledger.hubCall(pm.sessionId, "worker.show", { workerId }).text;
}

function branchExists(branch: string): boolean {
  return git(repo, "branch", "--list", branch) !== "";
}

describe("scheduled worktree cleanup", () => {
  const intervalMs = 100;

  afterEach(() => vi.useRealTimers());

  it("requires a verified repository for empty folders before expiry", async () => {
    const worker = await spawnWorktreeWorker();
    endWorker(worker.id);
    const path = worker.worktreePath!;
    git(repo, "worktree", "remove", path);
    mkdirSync(path);
    renameSync(join(repo, ".git"), join(repo, "saved"));
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, now: () => now, log: line => logs.push(line) });
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(path)).toBe(true);
    now += WORKTREE_RETENTION_MS;
    expect(await cleanup.runOnce()).toEqual([worker.id]);
  });

  it("reports partial completion when a separate checkout protects the branch", async () => {
    const worker = await spawnWorktreeWorker();
    endWorker(worker.id);
    const path = worker.worktreePath!;
    git(repo, "worktree", "remove", path);
    git(repo, "checkout", "-q", worker.branch!);
    mkdirSync(path);
    for (let i = 0; i < 8; i++) writeFileSync(join(path, "item-" + i), "sample");
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, now: () => now, log: line => logs.push(line) });
    const [held] = await cleanup.inspectHeldWorktrees();
    expect(held!.samplePaths).toHaveLength(RESOURCES_SAMPLE_PATHS_MAX);
    await expect(cleanup.discardWorktree(worker.id, { targetKey: held!.targetKey, deleteBranch: true })).rejects.toThrow(/Workspace removed/);
    expect(existsSync(path)).toBe(false);
    expect(branchExists(worker.branch!)).toBe(true);
  });

  it("lets a late write veto removal, then prunes only after successful empty removal", async () => {
    const worker = await spawnWorktreeWorker();
    endWorker(worker.id);
    const path = worker.worktreePath!;
    rmSync(join(path, ".git"));
    rmSync(join(path, "README.md"));
    const draft = join(path, "draft.ts");
    const list = ledger.listEndedWorktreeWorkers.bind(ledger);
    vi.spyOn(ledger, "listEndedWorktreeWorkers").mockImplementationOnce(list).mockImplementationOnce(() => {
      expect(readdirSync(path)).toEqual([]);
      writeFileSync(draft, "unsaved");
      return list();
    });
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line), now: () => now });
    expect(await cleanup.runOnce()).toEqual([]);
    expect(readFileSync(draft, "utf8")).toBe("unsaved");
    expect(existsSync(join(worktreesDir, ".trash"))).toBe(false);
    expect(isWorktreeListed(repo, path)).toBe(true);
    rmSync(draft);
    expect(await cleanup.runOnce()).toEqual([worker.id]);
    expect(isWorktreeListed(repo, path)).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it("rejects stale and unverified targets under the lock, including transitions in both directions", async () => {
    const worker = await spawnWorktreeWorker();
    endWorker(worker.id);
    const path = worker.worktreePath!;
    const pointer = join(path, ".git");
    const saved = readFileSync(pointer);
    const draft = join(path, "draft");
    writeFileSync(draft, "original");
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line), now: () => now });
    const key = async () => (await cleanup.inspectHeldWorktrees())[0]!.targetKey;
    const reject = async (targetKey: string) => {
      await expect(cleanup.discardWorktree(worker.id, { targetKey })).rejects.toMatchObject({ code: "conflict" });
      expect(existsSync(path)).toBe(true);
    };
    const linked = await key();
    rmSync(pointer);
    await reject(linked);
    const orphan = await key();
    writeFileSync(pointer, saved);
    await reject(orphan);
    writeFileSync(pointer, "broken");
    expect(await cleanup.runOnce()).toEqual([]);
    expect(await cleanup.inspectHeldWorktrees()).toMatchObject([{ reason: "probe_failed" }]);
    await reject(await key());
    rmSync(pointer);
    const beforeAddition = await key();
    writeFileSync(join(path, "new"), "extra");
    await reject(beforeAddition);
    const beforeRename = await key();
    renameSync(path, path + "-old");
    mkdirSync(path);
    writeFileSync(draft, "replacement");
    await reject(beforeRename);
    expect(readFileSync(draft, "utf8")).toBe("replacement");
    const fresh = await key();
    await cleanup.discardWorktree(worker.id, { targetKey: fresh });
    expect(branchExists(worker.branch!)).toBe(true);
    expect(readFileSync(path + "-old/draft", "utf8")).toBe("original");
    await expect(cleanup.discardWorktree(worker.id, { targetKey: fresh })).rejects.toThrow();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("holds unreadable and zero byte entries without following links", async () => {
    const worker = await spawnWorktreeWorker();
    endWorker(worker.id);
    const path = worker.worktreePath!;
    git(repo, "worktree", "remove", path);
    mkdirSync(path);
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line), now: () => now });
    for (const name of [".hidden", "notes", "link"]) {
      const entry = join(path, name);
      if (name === "link") symlinkSync(repo, entry);
      else if (name === "notes") mkdirSync(entry);
      else writeFileSync(entry, "");
      expect(await cleanup.runOnce()).toEqual([]);
      expect(await cleanup.inspectHeldWorktrees()).toMatchObject([{ bytes: 0, samplePaths: [name] }]);
      rmSync(entry, { recursive: true });
    }
    writeFileSync(join(path, "draft"), "private");
    const [held] = await cleanup.inspectHeldWorktrees();
    chmodSync(path, 0o000);
    try {
      expect(await cleanup.runOnce()).toEqual([]);
      expect(await cleanup.inspectHeldWorktrees()).toMatchObject([{ reason: "probe_failed" }]);
      await expect(cleanup.discardWorktree(worker.id, { targetKey: held!.targetKey })).rejects.toThrow();
    } finally {
      chmodSync(path, 0o700);
    }
    expect(readFileSync(join(path, "draft"), "utf8")).toBe("private");
  });


  it("preserves a draft recreated after checkout removal at startup and on the interval", async () => {
    const worker = await spawnWorktreeWorker();
    endWorker(worker.id);
    const path = worker.worktreePath!;
    git(repo, "worktree", "remove", path);
    mkdirSync(join(path, "notes"), { recursive: true });
    const draft = join(path, "notes", "draft.md");
    writeFileSync(draft, "unsaved");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const cleanup = startWorktreeCleanup({ ledger, worktreesDir, intervalMs, now: () => now, log: (line) => logs.push(line) });
    try {
      expect(await cleanup.runOnce()).toEqual([]);
      expect(readFileSync(draft, "utf8")).toBe("unsaved");
      now += WORKTREE_RETENTION_MS;
      vi.advanceTimersByTime(intervalMs);
      expect(await cleanup.runOnce()).toEqual([]);
      expect(readFileSync(draft, "utf8")).toBe("unsaved");
      expect(await cleanup.inspectHeldWorktrees()).toMatchObject([{ reason: "orphaned_worktree", samplePaths: ["notes"] }]);
    } finally {
      await cleanup.stop();
    }
  });

  it.each(["startup", "interval"] as const)("reports rejection at %s and cleans on the next tick", async (trigger) => {
    const worker = await spawnWorktreeWorker();
    const failure = new Error("candidate eligibility unavailable");
    const check = vi.spyOn(ledger, "isWorkerCleanable");
    const failNextCheck = () => check.mockImplementationOnce(() => { throw failure; });
    if (trigger === "startup") {
      endWorker(worker.id);
      failNextCheck();
    }
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const cleanup = startWorktreeCleanup({ ledger, worktreesDir, intervalMs, log: (line) => logs.push(line) });
    try {
      if (trigger === "interval") {
        await cleanup.runOnce();
        endWorker(worker.id);
        failNextCheck();
        vi.advanceTimersByTime(2 * intervalMs);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(check).toHaveBeenCalledWith(worker.id);
      expect(existsSync(worker.worktreePath!)).toBe(true);
      expect(logs.filter((line) => line.includes(failure.message))).toEqual([expect.stringMatching(/worktree/i)]);

      check.mockClear();
      vi.advanceTimersByTime(intervalMs);
      expect(check).toHaveBeenCalledWith(worker.id);
      expect(await cleanup.runOnce()).toEqual([worker.id]);
      expect(existsSync(worker.worktreePath!)).toBe(false);
      expect(branchExists(worker.branch!)).toBe(true);
    } finally {
      await cleanup.stop();
    }
  });

  it("propagates the shared rejection to explicit callers and cancels the interval on stop", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const failure = new Error("root lookup failed");
    const roots = vi.fn((): string[] => []);
    const cleanup = startWorktreeCleanup({ ledger, worktreesDir, intervalMs, extraWorktreeRoots: roots, log: (line) => logs.push(line) });
    try {
      await cleanup.runOnce();
      roots.mockImplementationOnce(() => { throw failure; });
      const first = cleanup.runOnce();
      expect(cleanup.runOnce()).toBe(first);
      await expect(first).rejects.toBe(failure);
      expect(logs.some((line) => line.includes(failure.message))).toBe(false);
      roots.mockImplementationOnce(() => { throw failure; });
      vi.advanceTimersByTime(intervalMs);
      await expect(cleanup.runOnce()).rejects.toBe(failure);
    } finally {
      await cleanup.stop();
    }
    expect(vi.getTimerCount()).toBe(0);
    roots.mockClear();
    vi.advanceTimersByTime(intervalMs);
    expect(await cleanup.runOnce()).toEqual([]);
    expect(roots).not.toHaveBeenCalled();
  });
});

describe("worktree 自动清理", () => {
  it("PR 已合并（分支已合入 main 或 origin/main）且干净：未满 3 天也自动删 worktree，保留分支，show 显示（已自动清理）", async () => {
    const w = await spawnWorktreeWorker("合并删");
    writeFileSync(join(w.worktreePath!, "feature.txt"), "done\n");
    git(w.worktreePath!, "add", "-A");
    git(w.worktreePath!, "commit", "-q", "-m", "feat");
    // 合入 main（模拟 PR 合并）
    git(repo, "merge", "--no-ff", "-q", "-m", "Merge PR", w.branch!);

    const endText = endWorker(w.id);
    expect(endText).toContain("PR 合并后或收工满 3 天且没有未提交改动时会自动清理 worktree，已合并的分支会在之后自动清理（");
    expect(endText).toContain("如果 Git 关联已解除，只自动清理空目录");

    // 刚收工 1 分钟（远未满 3 天）
    now += 60_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    const cleaned = await cleanup.runOnce();

    expect(cleaned).toEqual([w.id]);
    expect(existsSync(w.worktreePath!)).toBe(false);
    expect(branchExists(w.branch!)).toBe(true);
    expect(showWorker(w.id)).toContain(`分支 ${w.branch}，worktree ${w.worktreePath}（已自动清理）`);
    expect(ledger.workerPrTarget(pm.sessionId, w.id)).toEqual({ cwd: repo, branch: w.branch });
  });

  it("收工的 0 提交干净目录（HEAD === baseCommit、HEAD 在 main 历史里）：下一轮就删，保留分支；有未提交/未跟踪文件的照旧不删", async () => {
    const w = await spawnWorktreeWorker("零提交");
    const dirty = await spawnWorktreeWorker("零提交但有未跟踪文件");
    writeFileSync(join(dirty.worktreePath!, "half-done.md"), "写了一半\n");
    const dirtyModified = await spawnWorktreeWorker("零提交但改了已跟踪文件");
    writeFileSync(join(dirtyModified.worktreePath!, "README.md"), "改了一半\n");
    const dirtyStaged = await spawnWorktreeWorker("零提交但有暂存文件");
    writeFileSync(join(dirtyStaged.worktreePath!, "staged-zero.txt"), "暂存\n");
    git(dirtyStaged.worktreePath!, "add", "staged-zero.txt");
    endWorker(w.id);
    endWorker(dirty.id);
    endWorker(dirtyModified.id);
    endWorker(dirtyStaged.id);

    now += 60_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([w.id]);
    expect(existsSync(w.worktreePath!)).toBe(false);
    expect(branchExists(w.branch!)).toBe(true);
    expect(existsSync(dirty.worktreePath!)).toBe(true);
    expect(existsSync(dirtyModified.worktreePath!)).toBe(true);
    expect(existsSync(dirtyStaged.worktreePath!)).toBe(true);

    now += WORKTREE_RETENTION_MS;
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(dirty.worktreePath!)).toBe(true);
    expect(existsSync(dirtyModified.worktreePath!)).toBe(true);
    expect(existsSync(dirtyStaged.worktreePath!)).toBe(true);
  });

  it("有未合并提交的分支：3 天内保留，满 3 天后清目录、保留分支", async () => {
    const w = await spawnWorktreeWorker("有未合并提交");
    writeFileSync(join(w.worktreePath!, "c.txt"), "1\n");
    git(w.worktreePath!, "add", "-A");
    git(w.worktreePath!, "commit", "-q", "-m", "c");
    endWorker(w.id);
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    now += 60_000;
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(w.worktreePath!)).toBe(true);
    now = T0 + WORKTREE_RETENTION_MS;
    expect(await cleanup.runOnce()).toEqual([w.id]);
    expect(existsSync(w.worktreePath!)).toBe(false);
    expect(branchExists(w.branch!)).toBe(true);
  });

  it("已收工满 3 天且没有未提交改动：即使分支未合并也自动删 worktree，保留分支；未满 3 天且未合并的不删", async () => {
    const w = await spawnWorktreeWorker("满三天删");
    writeFileSync(join(w.worktreePath!, "unmerged.txt"), "wip\n");
    git(w.worktreePath!, "add", "-A");
    git(w.worktreePath!, "commit", "-q", "-m", "unmerged commit");
    endWorker(w.id);

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });

    // 差 1 毫秒到 3 天：不删
    now = T0 + WORKTREE_RETENTION_MS - 1;
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(w.worktreePath!)).toBe(true);
    expect(showWorker(w.id)).not.toContain("（已自动清理）");

    // 满 3 天：自动删，分支仍在
    now = T0 + WORKTREE_RETENTION_MS;
    expect(await cleanup.runOnce()).toEqual([w.id]);
    expect(existsSync(w.worktreePath!)).toBe(false);
    expect(branchExists(w.branch!)).toBe(true);
    expect(showWorker(w.id)).toContain(`分支 ${w.branch}，worktree ${w.worktreePath}（已自动清理）`);
  });

  it("有未提交改动（修改已跟踪文件、暂存文件、未跟踪文件）：即使满 3 天或 PR 已合并也绝不删", async () => {
    // 1. 已跟踪文件修改 + 满 3 天
    const wModified = await spawnWorktreeWorker("改了已跟踪文件");
    writeFileSync(join(wModified.worktreePath!, "README.md"), "dirty\n");
    endWorker(wModified.id);

    // 2. 未跟踪文件 + PR 已合并 + 满 3 天
    const wUntracked = await spawnWorktreeWorker("有未跟踪文件且已合并");
    writeFileSync(join(wUntracked.worktreePath!, "merged.txt"), "ok\n");
    git(wUntracked.worktreePath!, "add", "-A");
    git(wUntracked.worktreePath!, "commit", "-q", "-m", "merged");
    git(repo, "merge", "--no-ff", "-q", "-m", "Merge", wUntracked.branch!);
    writeFileSync(join(wUntracked.worktreePath!, "leftover-note.txt"), "keep me\n");
    endWorker(wUntracked.id);

    // 3. 已暂存未提交 + 满 3 天
    const wStaged = await spawnWorktreeWorker("有暂存改动");
    writeFileSync(join(wStaged.worktreePath!, "staged.txt"), "staged\n");
    git(wStaged.worktreePath!, "add", "staged.txt");
    endWorker(wStaged.id);

    now += WORKTREE_RETENTION_MS + 10_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([]);

    expect(existsSync(wModified.worktreePath!)).toBe(true);
    expect(existsSync(wUntracked.worktreePath!)).toBe(true);
    expect(existsSync(wStaged.worktreePath!)).toBe(true);
  });

  it("rebase 停在一半、或有脏改动：满 3 天也绝不删（含 detached HEAD 已合并的情况）", async () => {
    const wRebase = await spawnWorktreeWorker("rebase 停在一半");
    for (const name of ["r1", "r2"]) {
      writeFileSync(join(wRebase.worktreePath!, name), `${name}\n`);
      git(wRebase.worktreePath!, "add", "-A");
      git(wRebase.worktreePath!, "commit", "-q", "-m", name);
    }
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "rebase", "-q", "-i", "HEAD~2"], {
      cwd: wRebase.worktreePath!,
      env: { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_SYSTEM: emptyGitConfig, GIT_SEQUENCE_EDITOR: "sed -i.bak s/^pick/edit/" },
    });
    expect(git(wRebase.worktreePath!, "status", "--porcelain")).toBe("");
    // 合入 main，让“已合并”也成立：rebase 中途仍然不删
    git(repo, "merge", "--no-ff", "-q", "-m", "Merge", wRebase.branch!);
    endWorker(wRebase.id);

    const wDirtyDetached = await spawnWorktreeWorker("detached 且有脏改动");
    git(wDirtyDetached.worktreePath!, "checkout", "-q", "--detach");
    writeFileSync(join(wDirtyDetached.worktreePath!, "README.md"), "dirty\n");
    endWorker(wDirtyDetached.id);

    now += WORKTREE_RETENTION_MS + 10_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(wRebase.worktreePath!)).toBe(true);
    expect(existsSync(wDirtyDetached.worktreePath!)).toBe(true);
  });

  it("审查目录（不挂分支，detached 在被审分支上）：收工就删，有未提交改动和本地提交也删，不建保底分支、不动被审分支", async () => {
    const impl = await spawnWorktreeWorker("实现");
    writeFileSync(join(impl.worktreePath!, "fix.txt"), "fix\n");
    git(impl.worktreePath!, "add", "-A");
    git(impl.worktreePath!, "commit", "-q", "-m", "fix");
    const implHead = git(repo, "rev-parse", impl.branch!);
    const started = await spawnReviewWorker(impl.branch!);
    writeFileSync(join(started.worktreePath!, "fix.txt"), "revert to prove the test fails\n");
    git(started.worktreePath!, "commit", "-q", "-am", "local repro");
    writeFileSync(join(started.worktreePath!, "scratch.log"), "notes\n");
    endWorker(started.id);

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([started.id]);
    expect(existsSync(started.worktreePath!)).toBe(false);
    expect(existsSync(impl.worktreePath!)).toBe(true);
    expect(git(repo, "rev-parse", impl.branch!)).toBe(implHead);
    expect(git(repo, "branch", "--list", "hub/detached-*")).toBe("");
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(started.worktreePath!);
    expect(filesUnder(worktreesDir).filter((f) => !f.startsWith(impl.worktreePath!))).toEqual([]);
    expect(logs.some((l) => l.includes("已清理审查目录"))).toBe(true);
  });

  it("HEAD 切到别的提交（detached、另开分支）且已合入 main：未满 3 天立即清理", async () => {
    const w = await spawnWorktreeWorker("被审的 PR");
    writeFileSync(join(w.worktreePath!, "pr.txt"), "pr\n");
    git(w.worktreePath!, "add", "-A");
    git(w.worktreePath!, "commit", "-q", "-m", "pr");
    const prSha = git(w.worktreePath!, "rev-parse", "HEAD");
    // 登记分支回退到起点，模拟“登记的分支没合入，真正合入的是 HEAD 所在提交”（审查 Worker 自己 checkout 了 PR 提交）
    git(w.worktreePath!, "checkout", "-q", "--detach", prSha);
    git(repo, "merge", "--ff-only", "-q", prSha);
    git(repo, "branch", "-f", w.branch!, w.baseCommit!);
    endWorker(w.id);

    const wReview = await spawnWorktreeWorker("review-304");
    git(wReview.worktreePath!, "checkout", "-q", "-b", "review-304", prSha);
    endWorker(wReview.id);

    now += 60_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([w.id, wReview.id]);
    expect(existsSync(w.worktreePath!)).toBe(false);
    expect(existsSync(wReview.worktreePath!)).toBe(false);
    expect(branchExists("review-304")).toBe(true);
    expect(git(repo, "branch", "--list", "hub/detached-*")).toBe("");
  });

  it("detached HEAD 有未合入提交：未满 3 天不删；满 3 天先建保底分支再删目录，提交仍可找回", async () => {
    const w = await spawnWorktreeWorker("detached 有提交");
    git(w.worktreePath!, "checkout", "-q", "--detach");
    writeFileSync(join(w.worktreePath!, "only-on-head.txt"), "1\n");
    git(w.worktreePath!, "add", "-A");
    git(w.worktreePath!, "commit", "-q", "-m", "detached commit");
    const sha = git(w.worktreePath!, "rev-parse", "HEAD");
    endWorker(w.id);

    // 另一个 detached HEAD 已在 main 历史里且满 3 天：直接删目录，不建多余 hub/detached-* 分支垃圾
    const wMergedDetached = await spawnWorktreeWorker("detached 已合入满 3 天");
    git(wMergedDetached.worktreePath!, "checkout", "-q", "--detach");
    endWorker(wMergedDetached.id);

    // 另一个 detached HEAD 有未合入提交，但建保底引用失败（同名命名空间冲突）：绝不继续删目录丢提交
    const wPinFail = await spawnWorktreeWorker("detached 保底引用失败");
    git(wPinFail.worktreePath!, "checkout", "-q", "--detach");
    writeFileSync(join(wPinFail.worktreePath!, "must-not-lose.txt"), "precious\n");
    git(wPinFail.worktreePath!, "add", "-A");
    git(wPinFail.worktreePath!, "commit", "-q", "-m", "precious detached");
    const failSha = git(wPinFail.worktreePath!, "rev-parse", "HEAD");
    git(repo, "branch", `hub/detached-${wPinFail.id}-${failSha.slice(0, 8)}/conflict`, "main");
    endWorker(wPinFail.id);

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    now = T0 + WORKTREE_RETENTION_MS - 1;
    expect(await cleanup.runOnce()).toEqual([wMergedDetached.id]);
    expect(existsSync(w.worktreePath!)).toBe(true);
    expect(existsSync(wPinFail.worktreePath!)).toBe(true);
    expect(git(repo, "branch", "--list", `hub/detached-${wMergedDetached.id}-*`)).toBe("");

    // 再测一个满 3 天才跑首轮且 detached HEAD 已在 main 历史里的：同样不建多余分支
    const wMergedExpired = await spawnWorktreeWorker("detached 已合入满 3 天首轮");
    git(wMergedExpired.worktreePath!, "checkout", "-q", "--detach");
    endWorker(wMergedExpired.id);

    now = T0 + WORKTREE_RETENTION_MS * 2;
    expect(await cleanup.runOnce()).toEqual([w.id, wMergedExpired.id]);
    expect(existsSync(w.worktreePath!)).toBe(false);
    expect(existsSync(wMergedExpired.worktreePath!)).toBe(false);
    expect(git(repo, "branch", "--list", `hub/detached-${wMergedExpired.id}-*`)).toBe("");
    const pin = `hub/detached-${w.id}-${sha.slice(0, 8)}`;
    expect(git(repo, "rev-parse", pin)).toBe(sha);
    expect(git(repo, "show", `${pin}:only-on-head.txt`)).toBe("1");

    // 建保底分支失败的目录与提交文件完好保留，并记失败日志
    expect(existsSync(wPinFail.worktreePath!)).toBe(true);
    expect(readFileSync(join(wPinFail.worktreePath!, "must-not-lose.txt"), "utf8")).toBe("precious\n");
    expect(logs.some((l) => l.includes(`worker #${wPinFail.id}`) && l.includes("保全 detached HEAD 失败"))).toBe(true);
  });

  it("keeps nonempty folders after registration loss, including ignored files", async () => {
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.codegraph/\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "ignore");
    const make = async (title: string) => {
      const w = await spawnWorktreeWorker(title);
      mkdirSync(join(w.worktreePath!, "node_modules", "x"), { recursive: true });
      writeFileSync(join(w.worktreePath!, "node_modules", "x", "i.js"), "1\n");
      mkdirSync(join(w.worktreePath!, ".codegraph"), { recursive: true });
      writeFileSync(join(w.worktreePath!, ".codegraph", "codegraph.db"), "db\n");
      endWorker(w.id);
      return w;
    };
    const wLinkGone = await make("登记目录被删");
    const wNoDotGit = await make(".git 文件没了");
    const wUser = await make("有用户文件");
    for (const w of [wLinkGone, wUser]) {
      const name = readFileSync(join(w.worktreePath!, ".git"), "utf8").trim().split("/").pop()!;
      rmSync(join(repo, ".git", "worktrees", name), { recursive: true, force: true });
    }
    rmSync(join(wNoDotGit.worktreePath!, ".git"));
    git(repo, "worktree", "prune");
    writeFileSync(join(wUser.worktreePath!, "my-notes.md"), "别删\n");

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    now += 60_000;
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(wLinkGone.worktreePath!)).toBe(true);
    expect(existsSync(wNoDotGit.worktreePath!)).toBe(true);
    expect(existsSync(join(wUser.worktreePath!, "my-notes.md"))).toBe(true);
    expect(branchExists(wLinkGone.branch!)).toBe(true);

    now += WORKTREE_RETENTION_MS;
    expect(await cleanup.runOnce()).toEqual([]);
    expect(readFileSync(join(wUser.worktreePath!, "my-notes.md"), "utf8")).toBe("别删\n");
  });

  it("waits for retention before removing an empty folder with an unmerged branch", async () => {
    const w = await spawnWorktreeWorker("孤儿有提交");
    writeFileSync(join(w.worktreePath!, "u.txt"), "1\n");
    git(w.worktreePath!, "add", "-A");
    git(w.worktreePath!, "commit", "-q", "-m", "u");
    endWorker(w.id);
    git(repo, "worktree", "remove", w.worktreePath!);
    mkdirSync(w.worktreePath!);

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    now += 60_000;
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(w.worktreePath!)).toBe(true);
    now = T0 + WORKTREE_RETENTION_MS;
    expect(await cleanup.runOnce()).toEqual([w.id]);
    expect(existsSync(w.worktreePath!)).toBe(false);
    expect(branchExists(w.branch!)).toBe(true);
  });

  it("removes only the empty directory after branch deletion", async () => {
    mkdirSync(join(repo, "apps", "windows"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.codegraph/\n");
    writeFileSync(join(repo, "apps", "windows", ".gitignore"), "/target\n");
    writeFileSync(join(repo, "untouched.txt"), "v0\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "setup");

    // 1. PR 已合入 main（含修改旧文件与新增文件），合并脚本解绑 worktree（留孤儿文件）并 git branch -D 删掉分支，随后 main 继续演进
    const wMerged = await spawnWorktreeWorker("合入后删分支留孤儿");
    writeFileSync(join(wMerged.worktreePath!, "README.md"), "merged-readme\n");
    writeFileSync(join(wMerged.worktreePath!, "feature-merged.ts"), "export const v = 1;\n");
    git(wMerged.worktreePath!, "add", "-A");
    git(wMerged.worktreePath!, "commit", "-q", "-m", "feat");
    mkdirSync(join(wMerged.worktreePath!, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(wMerged.worktreePath!, "node_modules", "pkg", "a.js"), "1\n");
    endWorker(wMerged.id);
    git(repo, "merge", "--no-ff", "-q", "-m", "Merge PR", wMerged.branch!);
    rmSync(join(wMerged.worktreePath!, ".git"));
    git(repo, "worktree", "prune");
    git(repo, "branch", "-D", wMerged.branch!);
    // 主仓继续合入别的提交，使 untouched.txt 与当前 main 不同（仍等于 wMerged.baseCommit）
    writeFileSync(join(repo, "untouched.txt"), "v1-on-main\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "later commit on main");

    // 2. git worktree remove 删了一半中断：源码和 .gitignore 已被删光，只剩忽略产物（含子目录 target）或纯空壳，且分支已删
    const wHalf = await spawnWorktreeWorker("半删只剩忽略目录");
    endWorker(wHalf.id);
    for (const entry of ["README.md", "untouched.txt", ".gitignore", "apps", ".git"]) {
      rmSync(join(wHalf.worktreePath!, entry), { recursive: true, force: true });
    }
    mkdirSync(join(wHalf.worktreePath!, "node_modules", "x"), { recursive: true });
    writeFileSync(join(wHalf.worktreePath!, "node_modules", "x", "i.js"), "1\n");
    mkdirSync(join(wHalf.worktreePath!, ".codegraph"), { recursive: true });
    writeFileSync(join(wHalf.worktreePath!, ".codegraph", "codegraph.db"), "db\n");
    mkdirSync(join(wHalf.worktreePath!, "apps", "windows", "target"), { recursive: true });
    writeFileSync(join(wHalf.worktreePath!, "apps", "windows", "target", "bin"), "bin\n");
    git(repo, "worktree", "prune");
    git(repo, "branch", "-D", wHalf.branch!);

    const wEmpty = await spawnWorktreeWorker("全空壳孤儿");
    endWorker(wEmpty.id);
    rmSync(wEmpty.worktreePath!, { recursive: true, force: true });
    mkdirSync(wEmpty.worktreePath!, { recursive: true });
    git(repo, "worktree", "prune");
    git(repo, "branch", "-D", wEmpty.branch!);

    // 3. 分支与 .git 都被误删、但孤儿目录里还有从未合入主仓的代码：绝不误删
    const wUnmerged = await spawnWorktreeWorker("未合入误删分支");
    writeFileSync(join(wUnmerged.worktreePath!, "unmerged-work.ts"), "precious\n");
    endWorker(wUnmerged.id);
    rmSync(join(wUnmerged.worktreePath!, ".git"));
    git(repo, "worktree", "prune");
    git(repo, "branch", "-D", wUnmerged.branch!);

    now += 60_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([wEmpty.id]);
    expect(existsSync(wMerged.worktreePath!)).toBe(true);
    expect(existsSync(wHalf.worktreePath!)).toBe(true);
    expect(existsSync(wEmpty.worktreePath!)).toBe(false);
    expect(readFileSync(join(wUnmerged.worktreePath!, "unmerged-work.ts"), "utf8")).toBe("precious\n");

    // 满 3 天后，未合入文件依然保留
    now += WORKTREE_RETENTION_MS * 2;
    expect(await cleanup.runOnce()).toEqual([]);
    expect(readFileSync(join(wUnmerged.worktreePath!, "unmerged-work.ts"), "utf8")).toBe("precious\n");
  });

  it("符号链接或 worktreesDir 之外的路径：孤儿流程、兜底 fs.rm 下也严格拒删", async () => {
    const outside = join(root, "outside-orphan");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "important.txt"), "keep\n");

    // 外部目录（没有 .git，看起来像孤儿）
    const wOutside = await spawnWorktreeWorker("外部孤儿");
    endWorker(wOutside.id);
    db.run("UPDATE workers SET worktree_path = ? WHERE id = ?", outside, wOutside.id);

    // worktreesDir 下的符号链接指向外部
    const wLink = await spawnWorktreeWorker("符号链接孤儿");
    endWorker(wLink.id);
    rmSync(wLink.worktreePath!, { recursive: true, force: true });
    symlinkSync(outside, wLink.worktreePath!);

    // worktreesDir 本身（不是严格在其下）
    const wRoot = await spawnWorktreeWorker("目录本身");
    endWorker(wRoot.id);
    db.run("UPDATE workers SET worktree_path = ? WHERE id = ?", worktreesDir, wRoot.id);

    now += WORKTREE_RETENTION_MS + 10_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([]);
    expect(readFileSync(join(outside, "important.txt"), "utf8")).toBe("keep\n");
    expect(existsSync(worktreesDir)).toBe(true);
  });

  it("仓库配了 status.showUntrackedFiles=no：未跟踪文件照样算改动，不删", async () => {
    const w = await spawnWorktreeWorker("隐藏未跟踪");
    git(repo, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(w.worktreePath!, "report.md"), "keep me\n");
    expect(git(w.worktreePath!, "status", "--porcelain")).toBe("");
    endWorker(w.id);

    now += WORKTREE_RETENTION_MS + 10_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([]);
    expect(readFileSync(join(w.worktreePath!, "report.md"), "utf8")).toBe("keep me\n");
  });

  it("被 .gitignore 忽略的文件不算改动：满 3 天连同 worktree 一起删掉", async () => {
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.env\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "ignore");
    const w = await spawnWorktreeWorker("只有忽略文件");
    mkdirSync(join(w.worktreePath!, "node_modules", "x"), { recursive: true });
    writeFileSync(join(w.worktreePath!, "node_modules", "x", "i.js"), "1\n");
    writeFileSync(join(w.worktreePath!, ".env"), "SECRET=1\n");
    endWorker(w.id);

    now += WORKTREE_RETENTION_MS + 10_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([w.id]);
    expect(existsSync(w.worktreePath!)).toBe(false);
  });

  it("worktree_path 是相对路径或空串（解析到后台的当前目录）：绝不删", async () => {
    const w = await spawnWorktreeWorker("相对路径");
    endWorker(w.id);
    const cwd = process.cwd();
    try {
      process.chdir(w.worktreePath!);
      for (const bad of ["", "."]) {
        db.run("UPDATE workers SET worktree_path = ? WHERE id = ?", bad, w.id);
        now += WORKTREE_RETENTION_MS + 10_000;
        const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
        expect(await cleanup.runOnce()).toEqual([]);
        expect(existsSync(w.worktreePath!)).toBe(true);
      }
    } finally {
      process.chdir(cwd);
    }
  });

  it("还在跑（未收工）的 Worker：即使分支已合并且过了 3 天也绝不删；不用 worktree 的跳过", async () => {
    const wRunning = await spawnWorktreeWorker("还在跑");
    writeFileSync(join(wRunning.worktreePath!, "a.txt"), "1\n");
    git(wRunning.worktreePath!, "add", "-A");
    git(wRunning.worktreePath!, "commit", "-q", "-m", "c");
    git(repo, "merge", "--no-ff", "-q", "-m", "Merge", wRunning.branch!);

    const wNoWt = ledger.hubCall(
      pm.sessionId,
      "worker.start",
      { title: "主目录干活", task: "不建 worktree", vendor: "claude", noWorktree: true },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    ).data.worker;
    endWorker(wNoWt.id);

    now += WORKTREE_RETENTION_MS + 10_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(wRunning.worktreePath!)).toBe(true);
    expect(existsSync(repo)).toBe(true);
  });

  it("路径不在 worktreesDir 下（字面越界或符号链接指向外部目录）绝不删", async () => {
    const outsideDir = join(root, "outside-precious");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "important.txt"), "do not delete\n");

    // 1. 数据库里 worktree_path 直接写成外部路径
    const wOutside = await spawnWorktreeWorker("字面外部路径");
    endWorker(wOutside.id);
    db.run("UPDATE workers SET worktree_path = ? WHERE id = ?", outsideDir, wOutside.id);

    // 2. worktree_path 在 worktreesDir 下，但被替换成了指向外部目录的符号链接
    const wSymlink = await spawnWorktreeWorker("符号链接越界");
    endWorker(wSymlink.id);
    rmSync(wSymlink.worktreePath!, { recursive: true, force: true });
    symlinkSync(outsideDir, wSymlink.worktreePath!);

    now += WORKTREE_RETENTION_MS + 10_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(outsideDir)).toBe(true);
    expect(readFileSync(join(outsideDir, "important.txt"), "utf8")).toBe("do not delete\n");
  });

  it("项目经理已手动删掉 worktree 的自动跳过；git worktree move 失败只记日志，下轮重试成功并跑 git worktree prune", async () => {
    const wManual = await spawnWorktreeWorker("已手动删");
    endWorker(wManual.id);
    git(repo, "worktree", "remove", wManual.worktreePath!);

    const wLocked = await spawnWorktreeWorker("先锁后解");
    endWorker(wLocked.id);
    // 用 git worktree lock 让 git worktree move 失败
    git(repo, "worktree", "lock", wLocked.worktreePath!);

    now += WORKTREE_RETENTION_MS + 1_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });

    // 第一轮：已手动删的静默跳过；被锁住的 remove 失败记日志，不抛错
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(wLocked.worktreePath!)).toBe(true);
    expect(logs.some((l) => l.includes(`worker #${wLocked.id}`) && l.includes("清理 worktree 失败"))).toBe(true);

    // 解锁后再跑一轮：成功清理并 prune
    git(repo, "worktree", "unlock", wLocked.worktreePath!);
    expect(await cleanup.runOnce()).toEqual([wLocked.id]);
    expect(existsSync(wLocked.worktreePath!)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain(wLocked.worktreePath!);
  });

  it("每轮上限与轮转：单轮最多处理 batchLimit 个；排在前面的脏 worktree 不会饿死后面的干净候选；无候选时零 git 调用", async () => {
    const binDir = join(root, "spy-bin");
    const countFile = join(root, "git-count.txt");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(countFile, "");
    const realGit = resolveRealGit();
    if (process.platform === "win32") {
      writeExecutableNodeScript(
        join(binDir, "git"),
        `
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(countFile)}, "1\\n");
const res = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: "inherit", windowsHide: true });
process.exit(res.status ?? 1);
`,
      );
    } else {
      writeFileSync(
        join(binDir, "git"),
        `#!/bin/sh\necho 1 >> "${countFile}"\nexec "${realGit}" "$@"\n`,
      );
      chmodSync(join(binDir, "git"), 0o755);
    }
    const countCalls = () => readFileSync(countFile, "utf8").split("\n").filter(Boolean).length;

    const emptyCleanup = createWorktreeCleanup({
      ledger,
      worktreesDir,
      log: (l) => logs.push(l),
      now: () => now,
    });
    const originalPath = process.env.PATH;
    const spyDirs = process.platform === "win32" ? [binDir, dirname(process.execPath)] : [binDir];
    const spyPath = [...spyDirs, originalPath ?? process.env.Path ?? ""].join(delimiter);
    const runWithGitSpy = async () => {
      vi.stubEnv("PATH", spyPath);
      try {
        return await emptyCleanup.runOnce();
      } finally {
        vi.stubEnv("PATH", originalPath);
      }
    };
    expect(await runWithGitSpy()).toEqual([]);
    expect(countCalls()).toBe(0);

    // 刚收工、没合并的：只读引用（for-each-ref + 一次 merge-base --is-ancestor），不跑 git status
    const wFresh = await spawnWorktreeWorker("刚收工");
    writeFileSync(join(wFresh.worktreePath!, "f.txt"), "1\n");
    git(wFresh.worktreePath!, "add", "-A");
    git(wFresh.worktreePath!, "commit", "-q", "-m", "f");
    endWorker(wFresh.id);
    expect(countCalls()).toBe(0);
    expect(await runWithGitSpy()).toEqual([]);
    // for-each-ref + merge-base（祖先与 squash 检查，main 未推进时跳过 patch-id 比对）、rev-parse HEAD + for-each-ref + merge-base：都只读引用，不跑 git status
    expect(countCalls()).toBeLessThanOrEqual(7);
    git(repo, "worktree", "remove", wFresh.worktreePath!);

    // 建 4 个已收工满 3 天的 worktree：前 2 个有未提交改动（删不掉），后 2 个干净（可删），设 batchLimit = 2
    const w1 = await spawnWorktreeWorker("脏1");
    const w2 = await spawnWorktreeWorker("脏2");
    const w3 = await spawnWorktreeWorker("净3");
    const w4 = await spawnWorktreeWorker("净4");
    writeFileSync(join(w1.worktreePath!, "dirty.txt"), "1\n");
    writeFileSync(join(w2.worktreePath!, "dirty.txt"), "2\n");
    endWorker(w1.id);
    endWorker(w2.id);
    endWorker(w3.id);
    endWorker(w4.id);

    now += WORKTREE_RETENTION_MS + 1_000;

    const cleanup = createWorktreeCleanup({
      ledger,
      worktreesDir,
      log: (l) => logs.push(l),
      now: () => now,
      batchLimit: 2,
    });
    expect(WORKTREE_CLEANUP_BATCH_LIMIT).toBeGreaterThanOrEqual(5);

    // 第 1 轮只检查前 2 个（w1, w2），因有未提交改动都不删
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(w3.worktreePath!)).toBe(true);
    expect(existsSync(w4.worktreePath!)).toBe(true);

    // 第 2 轮游标轮转到 w3, w4，把它们删掉
    expect(await cleanup.runOnce()).toEqual([w3.id, w4.id]);
    expect(existsSync(w1.worktreePath!)).toBe(true);
    expect(existsSync(w2.worktreePath!)).toBe(true);
    expect(existsSync(w3.worktreePath!)).toBe(false);
    expect(existsSync(w4.worktreePath!)).toBe(false);
  }, 60_000);

  it("每轮名额只算要跑 git status 的候选：29 个长期删不掉（未合并、没到期）排在前面，刚合并的 1 个下一轮就删", async () => {
    const stuck: WorkerRecord[] = [];
    for (let i = 0; i < 29; i++) stuck.push(await spawnWorktreeWorker(`未合并${i}`));
    const merged = await spawnWorktreeWorker("刚合并");

    writeFileSync(join(stuck[0]!.worktreePath!, "f.txt"), "1\n");
    git(stuck[0]!.worktreePath!, "add", "-A");
    git(stuck[0]!.worktreePath!, "commit", "-q", "-m", "未合并的提交");
    const unmergedTip = git(stuck[0]!.worktreePath!, "rev-parse", "HEAD");
    for (const w of stuck.slice(1)) git(w.worktreePath!, "reset", "-q", "--hard", unmergedTip);
    for (const w of [...stuck, merged]) endWorker(w.id);
    expect(merged.id).toBeGreaterThan(stuck.at(-1)!.id);

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([merged.id]);
    expect(existsSync(merged.worktreePath!)).toBe(false);
    for (const w of stuck) expect(existsSync(w.worktreePath!)).toBe(true);
  }, 60_000);

  it("换人共享同一个 worktree：0 提交已收工的前任（注册 worktree / 孤儿目录）不能靠“0 提交秒清”或“前任满 3 天”删掉后任还在用或未到期的目录", async () => {
    const graph = ledger.hubCall(pm.sessionId, "graph.create", {
      title: "共享目录边界",
      specJson: JSON.stringify({ nodes: [{ key: "s1", title: "实现" }] }),
    }).data.graph;
    const w1 = ledger.hubCall(
      pm.sessionId,
      "worker.start",
      { title: "实现", task: "做功能", vendor: "claude", node: "s1" },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    ).data.worker;
    const wt = await addWorktree({ repoFolder: repo, worktreePath: w1.worktreePath!, branch: w1.branch! });
    ledger.onWorktreeCreated(w1.id, wt.baseCommit);
    // 前任 0 提交、目录干净就收工（HEAD === baseCommit，单独看会被“0 提交秒清”）
    ledger.hubCall(pm.sessionId, "worker.end", { workerId: w1.id });

    // 前任收工满 3 天后，后任接手同一目录，仍开着
    now += WORKTREE_RETENTION_MS + 1_000;
    const w2 = ledger.hubCall(
      pm.sessionId,
      "worker.start",
      { node: "s1", vendor: "codex" },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    ).data.worker;
    expect(w2.worktreePath).toBe(w1.worktreePath);
    const dir = w1.worktreePath!;

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    // 1. 注册 worktree：后任还开着，前任的 0 提交 / 已满 3 天都不能删
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(dir)).toBe(true);

    // 2. 后任提交了未合并的活后，目录被外部解绑成孤儿：后任还开着，同样不能删
    writeFileSync(join(dir, "successor.txt"), "后任的活\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "successor");
    const linkName = readFileSync(join(dir, ".git"), "utf8").trim().split("/").pop()!;
    rmSync(join(repo, ".git", "worktrees", linkName), { recursive: true, force: true });
    git(repo, "worktree", "prune");
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(dir)).toBe(true);

    // 3. 后任收工、取消任务图：分支有未合并提交，且按末任收工时间算还没满 3 天（前任早已满 3 天也不行）
    now += 60_000;
    ledger.hubCall(pm.sessionId, "worker.end", { workerId: w2.id });
    ledger.hubCall(pm.sessionId, "graph.cancel", { graphId: graph.id });
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(dir)).toBe(true);

    now += WORKTREE_RETENTION_MS;
    expect(await cleanup.runOnce()).toEqual([]);
    expect(readFileSync(join(dir, "successor.txt"), "utf8")).toBe("后任的活\n");
  });

  it("换人共享同一个 worktree：前任已满 3 天但后任刚收工且分支未合并时不删，等后任收工也满 3 天才删", async () => {
    const graph = ledger.hubCall(pm.sessionId, "graph.create", {
      title: "接力清理",
      specJson: JSON.stringify({ nodes: [{ key: "s1", title: "实现" }] }),
    }).data.graph;
    const w1 = ledger.hubCall(
      pm.sessionId,
      "worker.start",
      { title: "实现", task: "做功能", vendor: "claude", node: "s1" },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    ).data.worker;
    const wt = await addWorktree({ repoFolder: repo, worktreePath: w1.worktreePath!, branch: w1.branch! });
    ledger.onWorktreeCreated(w1.id, wt.baseCommit);
    writeFileSync(join(w1.worktreePath!, "step1.txt"), "progress\n");
    git(w1.worktreePath!, "add", "-A");
    git(w1.worktreePath!, "commit", "-q", "-m", "wip");
    ledger.hubCall(pm.sessionId, "worker.end", { workerId: w1.id });

    // 4 天后 w2 接手同一个 worktree，随即收工并取消任务图（分支未合并）
    now += WORKTREE_RETENTION_MS + 86_400_000;
    const w2 = ledger.hubCall(
      pm.sessionId,
      "worker.start",
      { node: "s1", vendor: "codex" },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    ).data.worker;
    expect(w2.worktreePath).toBe(w1.worktreePath);
    now += 60_000;
    ledger.hubCall(pm.sessionId, "worker.end", { workerId: w2.id });
    ledger.hubCall(pm.sessionId, "graph.cancel", { graphId: graph.id });

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    // 后任刚收工 0 秒：不能按前任 4 天前的收工时刻提前删掉共享目录
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(w1.worktreePath!)).toBe(true);

    // 等后任收工也满 3 天后，正常清理一次
    now += WORKTREE_RETENTION_MS + 1_000;
    expect(await cleanup.runOnce()).toEqual([w1.id]);
    expect(existsSync(w1.worktreePath!)).toBe(false);
  });

  it("跨盘同卷 .fusa-wt 根目录自动回收闭环：已合并秒清、满 3 天清理、孤儿保留，以及 PM 归档到期连根删净 .fusa-wt/<projectId>", async () => {
    const stateDir = join(dataHome, "state");
    const crossRoot = join(root, "fake-d-drive", ".fusa-wt", "a1b2c3d4");
    mkdirSync(crossRoot, { recursive: true });
    registerManagedWorktreeRoot(stateDir, worktreesDir, crossRoot);

    const crossDb = openTestDb();
    const crossLedger = createLedger(crossDb, {
      osSandboxed: () => true,
      now: () => now,
      initialSeq: 2_000,
      pmHomeRoot: join(dataHome, "pm-home-cross"),
      dataHome,
      worktreesDir,
      extraWorktreeRoots: () => loadManagedWorktreeRoots(stateDir, worktreesDir),
      resolveFolder: createResolveFolder({ dataHome, userHome: root }),
    });
    try {
      const crossCreated = crossLedger.createPm({ name: "跨盘PM", persona: "", folder: repo });
      const crossProjId = crossCreated.project!.id;

      const spawnOnCrossRoot = async (title: string): Promise<WorkerRecord> => {
        const started = crossLedger.hubCall(
          crossCreated.sessionId,
          "worker.start",
          { title, task: "跨盘开发", vendor: "claude" },
          { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
        ).data.worker;
        const actualProjDir = projectWorktreesDir(crossRoot, crossProjId);
        const defaultProjDir = projectWorktreesDir(worktreesDir, crossProjId);
        ensureProjectWorktreeBridge(defaultProjDir, actualProjDir);
        const crossWtPath = workerWorktreePath(crossRoot, crossProjId, started.id);
        crossDb.run("UPDATE workers SET worktree_path = ? WHERE id = ?", crossWtPath, started.id);
        const wt = await addWorktree({ repoFolder: repo, worktreePath: crossWtPath, branch: started.branch! });
        crossLedger.onWorktreeCreated(started.id, wt.baseCommit);
        return crossLedger.hubCall(crossCreated.sessionId, "worker.show", { workerId: started.id }).data.worker;
      };

      // 1) 已合入 main 的跨卷 .fusa-wt worktree 秒清
      const wMerged = await spawnOnCrossRoot("跨盘已合入");
      writeFileSync(join(wMerged.worktreePath!, "merged.txt"), "ok\n");
      git(wMerged.worktreePath!, "add", "-A");
      git(wMerged.worktreePath!, "commit", "-q", "-m", "cross-merged");
      git(repo, "merge", "--no-ff", "-q", "-m", "merge cross", wMerged.branch!);
      crossLedger.hubCall(crossCreated.sessionId, "worker.end", { workerId: wMerged.id });

      // 2) 未合入但满 3 天的跨卷 .fusa-wt worktree 自动清理
      const wExpired = await spawnOnCrossRoot("跨盘满三天");
      writeFileSync(join(wExpired.worktreePath!, "unmerged.txt"), "wip\n");
      git(wExpired.worktreePath!, "add", "-A");
      git(wExpired.worktreePath!, "commit", "-q", "-m", "cross-wip");
      crossLedger.hubCall(crossCreated.sessionId, "worker.end", { workerId: wExpired.id });

      const wOrphan = await spawnOnCrossRoot("跨盘孤儿");
      crossLedger.hubCall(crossCreated.sessionId, "worker.end", { workerId: wOrphan.id });
      const gitPtr = readFileSync(join(wOrphan.worktreePath!, ".git"), "utf8").trim().replace(/\\/g, "/");
      const linkName = gitPtr.split("/").pop()!;
      rmSync(join(repo, ".git", "worktrees", linkName), { recursive: true, force: true });
      git(repo, "worktree", "prune");

      const cleanup = createWorktreeCleanup({
        ledger: crossLedger,
        worktreesDir,
        extraWorktreeRoots: () => loadManagedWorktreeRoots(stateDir, worktreesDir),
        log: (l) => logs.push(l),
        now: () => now,
      });

      const firstCleaned = await cleanup.runOnce();
      expect(firstCleaned).toEqual([wMerged.id]);
      expect(existsSync(wMerged.worktreePath!)).toBe(false);
      expect(existsSync(wOrphan.worktreePath!)).toBe(true);
      expect(existsSync(wExpired.worktreePath!)).toBe(true);

      // 满 3 天后：wExpired 在跨卷 .fusa-wt 下被自动清理
      now += WORKTREE_RETENTION_MS + 1_000;
      expect(await cleanup.runOnce()).toEqual([wExpired.id]);
      expect(existsSync(wExpired.worktreePath!)).toBe(false);

      // 4) PM 归档到期彻底删除时，桥接软链/junction 与跨盘 .fusa-wt/<projectId> 物理目录一并清净，绝不遗留孤儿
      const wArchiveLeft = await spawnOnCrossRoot("归档残留目录");
      expect(existsSync(wArchiveLeft.worktreePath!)).toBe(true);
      crossLedger.archivePm(crossCreated.pm.id);
      now += PM_ARCHIVE_RETENTION_MS + 1_000;
      expect(crossLedger.purgeExpiredArchivedPms(now)).toContain(crossCreated.pm.id);
      expect(existsSync(projectWorktreesDir(worktreesDir, crossProjId))).toBe(false);
      expect(existsSync(projectWorktreesDir(crossRoot, crossProjId))).toBe(false);
    } finally {
      crossLedger.close();
      crossDb.close();
    }
  });
});

/** 目录下所有文件（不含目录本身），用来确认清理之后磁盘上什么都没剩。 */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => join(entry.parentPath, entry.name));
}

describe("删到一半之后下一轮能接着删完", () => {
  async function spawnWithTree(title: string): Promise<WorkerRecord> {
    const w = await spawnWorktreeWorker(title);
    mkdirSync(join(w.worktreePath!, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(w.worktreePath!, "node_modules", "pkg", "index.js"), "1\n");
    return w;
  }

  async function expectCleanupRetry(worker: WorkerRecord): Promise<void> {
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    const original = worker.worktreePath!;
    const trash = join(worktreesDir, ".trash");
    const pkg = join("node_modules", "pkg");
    // Keep the handle across the move because recursive rm can still be deleting siblings after EACCES.
    await using blocked = await open(join(original, pkg), "r");
    const mode = (await blocked.stat()).mode & 0o7777;
    await blocked.chmod(mode & ~0o222);
    let moved: string;
    try {
      expect(await cleanup.runOnce()).toEqual([worker.id]);
      expect(existsSync(original)).toBe(false);
      const stages = readdirSync(trash).filter((name) => name.startsWith(`${worker.id}-`));
      expect(stages).toHaveLength(1);
      const stage = join(trash, stages[0]!);
      moved = join(stage, basename(original));
      expect(readFileSync(join(moved, pkg, "index.js"), "utf8")).toBe("1\n");
      expect(logs.some((line) => line.includes(stage))).toBe(true);
      expect(isWorktreeListed(repo, moved)).toBe(true);
    } finally {
      await blocked.chmod(mode);
    }

    expect(await cleanup.runOnce()).toEqual([]);
    expect(readdirSync(trash)).toEqual([]);
    expect(isWorktreeListed(repo, moved)).toBe(false);
  }

  beforeEach(() => {
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    mkdirSync(join(repo, "src", "lib"), { recursive: true });
    writeFileSync(join(repo, "src", "a.ts"), "a\n");
    writeFileSync(join(repo, "src", "lib", "b.ts"), "b\n");
    writeFileSync(join(repo, "LICENSE"), "MIT\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "tree");
  });

  it("git worktree remove 被超时打断（.git 和登记都还在，只剩部分已跟踪文件）：下一轮删完，分支保留、登记清掉", async () => {
    const w = await spawnWithTree("删到一半");
    endWorker(w.id);
    rmSync(join(w.worktreePath!, "LICENSE"));
    rmSync(join(w.worktreePath!, "src"), { recursive: true });
    expect(git(w.worktreePath!, "status", "--porcelain")).toContain(" D src/a.ts");

    now += WORKTREE_RETENTION_MS + 1_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([w.id]);
    expect(existsSync(w.worktreePath!)).toBe(false);
    expect(filesUnder(worktreesDir)).toEqual([]);
    expect(branchExists(w.branch!)).toBe(true);
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(`hub/${w.id}-`);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "清理自己删到一半失败（目录里有删不掉的子目录）：本轮记日志，下一轮接着删完并清掉登记",
    async () => {
      const w = await spawnWithTree("删除中途失败");
      endWorker(w.id);
      now += WORKTREE_RETENTION_MS + 1_000;

      await expectCleanupRetry(w);
      expect(existsSync(w.worktreePath!)).toBe(false);
      expect(filesUnder(worktreesDir)).toEqual([]);
      expect(branchExists(w.branch!)).toBe(true);
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(`hub/${w.id}-`);
    },
  );

  it("keeps caches written after checkout removal", async () => {
    const w = await spawnWorktreeWorker("删完又被 vite 写回");
    endWorker(w.id);
    git(repo, "worktree", "remove", w.worktreePath!);
    mkdirSync(join(w.worktreePath!, ".vite", "deps"), { recursive: true });
    writeFileSync(join(w.worktreePath!, ".vite", "deps", "_metadata.json"), "{}\n");
    writeFileSync(join(w.worktreePath!, ".vite", "deps", "package.json"), '{"type":"module"}\n');

    now += 60_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([]);
    expect(readFileSync(join(w.worktreePath!, ".vite", "deps", "_metadata.json"), "utf8")).toBe("{}\n");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "审查目录有改动、删到一半失败：本轮已挪进 .trash，下一轮接着删完并清掉登记，被审分支不动",
    async () => {
      const impl = await spawnWithTree("实现");
      const implHead = git(repo, "rev-parse", impl.branch!);
      const review = await spawnReviewWorker(impl.branch!);
      mkdirSync(join(review.worktreePath!, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(review.worktreePath!, "node_modules", "pkg", "index.js"), "1\n");
      writeFileSync(join(review.worktreePath!, "src", "a.ts"), "revert to prove the test fails\n");
      writeFileSync(join(review.worktreePath!, "scratch.log"), "notes\n");
      endWorker(review.id);

      await expectCleanupRetry(review);
      expect(filesUnder(worktreesDir).filter((f) => !f.startsWith(impl.worktreePath! + sep))).toEqual([]);
      expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(review.worktreePath!);
      expect(readFileSync(join(impl.worktreePath!, "node_modules", "pkg", "index.js"), "utf8")).toBe("1\n");
      expect(isWorktreeListed(repo, impl.worktreePath!)).toBe(true);
      expect(git(repo, "rev-parse", impl.branch!)).toBe(implHead);
    },
  );

  it("删到一半但真有改动或未合并提交：照旧保留", async () => {
    const halfDelete = (w: WorkerRecord) => {
      rmSync(join(w.worktreePath!, "LICENSE"));
      rmSync(join(w.worktreePath!, "src", "lib"), { recursive: true });
    };
    const wModified = await spawnWithTree("删一半还改了文件");
    halfDelete(wModified);
    writeFileSync(join(wModified.worktreePath!, "src", "a.ts"), "edited\n");
    const wUntracked = await spawnWithTree("删一半还有新文件");
    halfDelete(wUntracked);
    writeFileSync(join(wUntracked.worktreePath!, "notes.md"), "mine\n");
    const wStagedDelete = await spawnWithTree("删一半还暂存了删除");
    halfDelete(wStagedDelete);
    git(wStagedDelete.worktreePath!, "rm", "-q", "--cached", "LICENSE");
    const wUnmerged = await spawnWithTree("删一半但有未合并提交");
    writeFileSync(join(wUnmerged.worktreePath!, "feature.ts"), "f\n");
    git(wUnmerged.worktreePath!, "add", "-A");
    git(wUnmerged.worktreePath!, "commit", "-q", "-m", "feature");
    halfDelete(wUnmerged);
    for (const w of [wModified, wUntracked, wStagedDelete, wUnmerged]) endWorker(w.id);

    now += 60_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([]);
    now += WORKTREE_RETENTION_MS;
    expect(await cleanup.runOnce()).toEqual([wUnmerged.id]);

    expect(readFileSync(join(wModified.worktreePath!, "src", "a.ts"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(wUntracked.worktreePath!, "notes.md"), "utf8")).toBe("mine\n");
    expect(existsSync(wStagedDelete.worktreePath!)).toBe(true);
    expect(git(repo, "log", "-1", "--format=%s", wUnmerged.branch!)).toBe("feature");
  });

  it("squash-merged worktree cleans up immediately; dirty held worktree surfaces via inspectHeldWorktrees and removes cleanly via discardWorktree", async () => {
    const wSquash = await spawnWorktreeWorker("squash PR");
    writeFileSync(join(wSquash.worktreePath!, "sq.ts"), "export const x = 1;\n");
    git(wSquash.worktreePath!, "add", "-A");
    git(wSquash.worktreePath!, "commit", "-q", "-m", "squash feat");
    endWorker(wSquash.id);
    git(repo, "merge", "--squash", wSquash.branch!);
    git(repo, "commit", "-q", "-m", "squash merge");

    const wDirty = await spawnWorktreeWorker("dirty work");
    writeFileSync(join(wDirty.worktreePath!, "draft.md"), "unsaved draft\n");
    endWorker(wDirty.id);

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([wSquash.id]);
    expect(existsSync(wSquash.worktreePath!)).toBe(false);
    expect(existsSync(wDirty.worktreePath!)).toBe(true);

    const held = await cleanup.inspectHeldWorktrees();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({
      kind: "worktree",
      workerId: wDirty.id,
      reason: "untracked_files",
      branch: wDirty.branch,
      samplePaths: ["draft.md"],
    });
    expect(held[0]!.bytes).toBeGreaterThan(0);

    const discarded = await cleanup.discardWorktree(wDirty.id, { deleteBranch: true });
    expect(discarded.removedBytes).toBeGreaterThan(0);
    expect(existsSync(wDirty.worktreePath!)).toBe(false);
    expect(branchExists(wDirty.branch!)).toBe(false);
    expect(await cleanup.inspectHeldWorktrees()).toEqual([]);
  });
});

function resolveRealGit(): string {
  return process.platform === "win32"
    ? execFileSync("where.exe", ["git.exe"], { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/)[0]!.trim()
    : execFileSync("which", ["git"], { encoding: "utf8" }).trim();
}

describe("worktree cleanup deduplication, timeout containment, and abort acceptance", () => {
  it.each(["deleted", "plain directory"])("empties a staged worktree after its original repo becomes %s", async (state) => {
    const stage = join(worktreesDir, ".trash", "7-stage");
    mkdirSync(stage, { recursive: true });
    writeFileSync(join(stage, ".repo"), repo);
    writeFileSync(join(stage, "payload"), "staged");
    rmSync(repo, { recursive: true });
    if (state === "plain directory") mkdirSync(repo);

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line) });
    await cleanup.runOnce();
    expect(existsSync(stage)).toBe(false);
    expect(logs).toEqual([]);
  });

  it.each(["deleted", "plain directory"])("discards a kept worktree after its original repo becomes %s", async (state) => {
    const worker = await spawnWorktreeWorker();
    writeFileSync(join(worker.worktreePath!, "draft"), "unsaved");
    endWorker(worker.id);
    const decisions = createResourceDecisionsStore(db);
    const log = (line: string) => logs.push(line);
    const inspector = createResourceInspector({
      db,
      paths: resolveHubPaths({ AGENT_HUB_HOME: dataHome }, root),
      decisions,
      worktrees: createWorktreeCleanup({ ledger, worktreesDir, log }),
      branches: createBranchCleanup({ ledger: { listBranchProjects: () => [], listManagedBranchWorkers: () => [] }, log }),
      sessionTmp: createSessionTmpStore({ ledgerFile: join(root, "session-tmp.json"), tmpRoot: join(root, "tmp") }),
      processes: { trackedCount: 0, listLeakedTaggedProcesses: async () => [], reapTaggedProcess: async () => false },
      runDbRetention: async () => ({ rows: 0, pages: 0 }),
      runFileCleanup: async () => ({ removedFiles: 0 }),
      activeSessionIds: () => new Set(),
    });
    const target = { kind: "worktree" as const, targetKey: String(worker.id) };
    try {
      await inspector.decide({ ...target, action: "keep" });
      expect(decisions.list()).toHaveLength(1);
      rmSync(repo, { recursive: true });
      if (state === "plain directory") mkdirSync(repo);
      expect((await inspector.runCleanup()).removedWorktrees).toBe(0);
      expect(readFileSync(join(worker.worktreePath!, "draft"), "utf8")).toBe("unsaved");
      await expect(inspector.decide({ ...target, action: "discard" })).rejects.toMatchObject({ code: "not_found" });
      const [fresh] = (await inspector.inspect({ refresh: true })).held;
      expect(fresh).toMatchObject({ keptAt: null, reason: "orphaned_worktree" });
      const result = await inspector.decide({ ...target, targetKey: fresh!.targetKey, action: "discard", deleteBranch: true });
      expect(result.removedBytes).toBeGreaterThan(0);
      expect(decisions.list()).toEqual([]);
      expect((await inspector.inspect()).held).toEqual([]);
      expect(existsSync(worker.worktreePath!)).toBe(false);
      expect(readdirSync(join(worktreesDir, ".trash"))).toEqual([]);
    } finally {
      inspector.close();
    }
  });

  it("WT1: deduplicates git worktree prune to once per unique repository per batch and preserves .repo stages when prune fails", async () => {
    const w1 = await spawnWorktreeWorker("dedupe-1");
    const w2 = await spawnWorktreeWorker("dedupe-2");
    const w3 = await spawnWorktreeWorker("dedupe-3");
    for (const w of [w1, w2, w3]) endWorker(w.id);

    const realGit = resolveRealGit();
    const pruneLog = join(root, "prune-calls.log");
    const failPruneFlag = join(root, "fail-prune.flag");
    const binDir = join(root, "spy-prune-bin");
    writeExecutableNodeScript(
      join(binDir, "git"),
      `
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const wtIdx = args.indexOf("worktree");
if (wtIdx !== -1 && args[wtIdx + 1] === "prune") {
  fs.appendFileSync(${JSON.stringify(pruneLog)}, "prune\\n");
  if (fs.existsSync(${JSON.stringify(failPruneFlag)})) {
    process.stderr.write("simulated prune failure\\n");
    process.exit(1);
  }
}
const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit", windowsHide: true });
process.exit(res.status ?? 1);
`,
    );
    vi.stubEnv("PATH", `${binDir}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`);

    now += WORKTREE_RETENTION_MS + 1_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });
    expect(await cleanup.runOnce()).toEqual([w1.id, w2.id, w3.id]);
    expect(filesUnder(worktreesDir)).toEqual([]);
    const pruneCalls = readFileSync(pruneLog, "utf8").trim().split("\n").filter(Boolean);
    expect(pruneCalls).toHaveLength(1);

    const w4 = await spawnWorktreeWorker("retry-prune-1");
    const w5 = await spawnWorktreeWorker("retry-prune-2");
    for (const w of [w4, w5]) endWorker(w.id);
    now += WORKTREE_RETENTION_MS + 1_000;
    writeFileSync(pruneLog, "");
    writeFileSync(failPruneFlag, "1");

    expect(await cleanup.runOnce()).toEqual([w4.id, w5.id]);
    expect(readFileSync(pruneLog, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(1);
    const remainingFiles = filesUnder(join(worktreesDir, ".trash"));
    expect(remainingFiles.length).toBe(2);
    expect(remainingFiles.every((f) => f.endsWith(".repo"))).toBe(true);

    rmSync(failPruneFlag);
    writeFileSync(pruneLog, "");
    expect(await cleanup.runOnce()).toEqual([]);
    expect(readFileSync(pruneLog, "utf8").trim().split("\n").filter(Boolean)).toHaveLength(1);
    expect(filesUnder(worktreesDir)).toEqual([]);
  });

  it("WT2: contains per-round timeout to one attempt on busy Repo A while still cleaning sibling Repo B, then recovers Repo A on the next round", async () => {
    const repoB = join(root, "work", "repo-b");
    mkdirSync(repoB, { recursive: true });
    git(repoB, "init", "-q", "-b", "main");
    git(repoB, "config", "core.autocrlf", "false");
    writeFileSync(join(repoB, "README.md"), "b\n");
    git(repoB, "add", "-A");
    git(repoB, "commit", "-q", "-m", "init b");

    const pmB = ledger.createPm({ name: "RepoBPM", persona: "", folder: repoB });

    const wA1 = await spawnWorktreeWorker("busy-a1");
    const wA2 = await spawnWorktreeWorker("busy-a2");
    for (const w of [wA1, wA2]) {
      writeFileSync(join(w.worktreePath!, "a.txt"), `${w.id}\n`);
      git(w.worktreePath!, "add", "-A");
      git(w.worktreePath!, "commit", "-q", "-m", `work ${w.id}`);
      endWorker(w.id);
    }

    const startedB = ledger.hubCall(
      pmB.sessionId,
      "worker.start",
      { title: "clean-b1", task: "task b", vendor: "claude" },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    ).data.worker;
    const wtB = await addWorktree({ repoFolder: repoB, worktreePath: startedB.worktreePath!, branch: startedB.branch! });
    ledger.onWorktreeCreated(startedB.id, wtB.baseCommit);
    const wB1 = ledger.hubCall(pmB.sessionId, "worker.show", { workerId: startedB.id }).data.worker;
    writeFileSync(join(wB1.worktreePath!, "b.txt"), "done\n");
    git(wB1.worktreePath!, "add", "-A");
    git(wB1.worktreePath!, "commit", "-q", "-m", "feat b");
    git(repoB, "merge", "--no-ff", "-q", "-m", "merge b", wB1.branch!);
    ledger.hubCall(pmB.sessionId, "worker.end", { workerId: wB1.id });

    const realGit = resolveRealGit();
    const repoATimeoutLog = join(root, "repo-a-timeouts.log");
    const blockFlag = join(root, "block-repo-a.flag");
    writeFileSync(blockFlag, "1");
    const binDir = join(root, "timeout-contain-bin");
    const normRepoA = realpathSync.native(repo);
    writeExecutableNodeScript(
      join(binDir, "git"),
      `
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const cIdx = args.indexOf("-C");
const targetDir = cIdx !== -1 ? args[cIdx + 1] : "";
let resolvedTarget = targetDir;
try { resolvedTarget = fs.realpathSync.native(targetDir); } catch {}
if (fs.existsSync(${JSON.stringify(blockFlag)}) && resolvedTarget === ${JSON.stringify(normRepoA)}) {
  fs.appendFileSync(${JSON.stringify(repoATimeoutLog)}, args.join(" ") + "\\n");
  setInterval(() => {}, 60000);
} else {
  const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit", windowsHide: true });
  process.exit(res.status ?? 1);
}
`,
    );
    vi.stubEnv("PATH", `${binDir}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`);

    const cleanup = createWorktreeCleanup({
      ledger,
      worktreesDir,
      log: (l) => logs.push(l),
      now: () => now,
      git: { timeoutMs: 1_500 },
    });

    const round1 = await cleanup.runOnce();
    expect(round1).toEqual([wB1.id]);
    expect(existsSync(wB1.worktreePath!)).toBe(false);
    expect(existsSync(wA1.worktreePath!)).toBe(true);
    expect(existsSync(wA2.worktreePath!)).toBe(true);
    const repoACalls = readFileSync(repoATimeoutLog, "utf8").trim().split("\n").filter(Boolean);
    expect(repoACalls).toHaveLength(1);

    rmSync(blockFlag);
    now += WORKTREE_RETENTION_MS + 1_000;
    const round2 = await cleanup.runOnce();
    expect(round2.sort((a, b) => a - b)).toEqual([wA1.id, wA2.id].sort((a, b) => a - b));
    expect(existsSync(wA1.worktreePath!)).toBe(false);
    expect(existsSync(wA2.worktreePath!)).toBe(false);
  }, 15_000);

  it("WT3: stop() aborts an in-flight hanging git command immediately and preserves .trash/<stage>/.repo for recovery on the next run", async () => {
    const w = await spawnWorktreeWorker("abort-prune");
    endWorker(w.id);

    const realGit = resolveRealGit();
    const startedMarker = join(root, "prune-hang.started");
    const allowPruneFlag = join(root, "allow-prune.flag");
    const binDir = join(root, "abort-prune-bin");
    writeExecutableNodeScript(
      join(binDir, "git"),
      `
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const wtIdx = args.indexOf("worktree");
if (wtIdx !== -1 && args[wtIdx + 1] === "prune" && !fs.existsSync(${JSON.stringify(allowPruneFlag)})) {
  fs.writeFileSync(${JSON.stringify(startedMarker)}, String(process.pid));
  setInterval(() => {}, 60000);
} else {
  const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit", windowsHide: true });
  process.exit(res.status ?? 1);
}
`,
    );
    vi.stubEnv("PATH", `${binDir}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`);

    now += WORKTREE_RETENTION_MS + 1_000;
    const cleanup = createWorktreeCleanup({
      ledger,
      worktreesDir,
      log: (l) => logs.push(l),
      now: () => now,
      git: { timeoutMs: 30_000 },
    });

    const runPromise = cleanup.runOnce();
    await vi.waitFor(() => expect(existsSync(startedMarker)).toBe(true), { timeout: 5_000 });
    await cleanup.stop();
    await runPromise;

    const trashFiles = filesUnder(join(worktreesDir, ".trash"));
    expect(trashFiles.length).toBe(1);
    expect(trashFiles[0]!.endsWith(".repo")).toBe(true);

    writeFileSync(allowPruneFlag, "1");
    const restarted = createWorktreeCleanup({
      ledger,
      worktreesDir,
      log: (l) => logs.push(l),
      now: () => now,
      git: { timeoutMs: 30_000 },
    });
    expect(await restarted.runOnce()).toEqual([]);
    expect(filesUnder(worktreesDir)).toEqual([]);
    expect(git(repo, "worktree", "list", "--porcelain")).not.toContain(`hub/${w.id}-`);
  }, 10_000);

  it("WT4: eliminates repeat subprocess storms for unexpired unmerged worktrees via shared merge-verdict caching and invalidates when main advances", async () => {
    const workers: WorkerRecord[] = [];
    for (let i = 1; i <= 4; i++) {
      const w = await spawnWorktreeWorker(`unmerged-${i}`);
      writeFileSync(join(w.worktreePath!, `feat-${i}.txt`), `work-${i}\n`);
      git(w.worktreePath!, "add", "-A");
      git(w.worktreePath!, "commit", "-q", "-m", `feat ${i}`);
      endWorker(w.id);
      workers.push(w);
    }
    // Advance main so squash-merge probes exercise full diff-tree / merge-tree logic on cache miss.
    writeFileSync(join(repo, "main-step.txt"), "main\n");
    git(repo, "add", "main-step.txt");
    git(repo, "commit", "-q", "-m", "advance main");

    const realGit = resolveRealGit();
    const callLog = join(root, "storm-calls.log");
    const binDir = join(root, "storm-spy-bin");
    mkdirSync(binDir, { recursive: true });
    if (process.platform === "win32") {
      writeExecutableNodeScript(
        join(binDir, "git"),
        `
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callLog)}, args.join("\\t") + "\\n");
const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit", windowsHide: true });
process.exit(res.status ?? 1);
`,
      );
      vi.stubEnv("PATH", `${binDir}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`);
    } else {
      writeFileSync(
        join(binDir, "git"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${callLog}"\nexec "${realGit}" "$@"\n`,
      );
      chmodSync(join(binDir, "git"), 0o755);
      vi.stubEnv("PATH", `${binDir}:${process.env.PATH ?? ""}`);
    }

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (l) => logs.push(l), now: () => now });

    // Round 1 warms the commit-keyed merge-verdict cache.
    expect(await cleanup.runOnce()).toEqual([]);

    // Round 2 with unchanged refs must reuse cached verdicts with ZERO merge-base/diff-tree/log/check-attr/merge-tree calls.
    writeFileSync(callLog, "");
    expect(await cleanup.runOnce()).toEqual([]);
    const round2Calls = readFileSync(callLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(round2Calls.filter((line) => /\b(merge-base|diff-tree|log|check-attr|merge-tree)\b/.test(line))).toEqual([]);
    expect(round2Calls.length).toBeLessThanOrEqual(4);

    // Squash-merging worker #1 into main changes targetsKey, invalidating cache on Round 3.
    const mergedWorker = workers[0]!;
    git(repo, "merge", "-q", "--squash", mergedWorker.branch!);
    git(repo, "commit", "-q", "-m", "squash worker 1");
    expect(await cleanup.runOnce()).toEqual([mergedWorker.id]);
    expect(existsSync(mergedWorker.worktreePath!)).toBe(false);
    for (const remaining of workers.slice(1)) {
      expect(existsSync(remaining.worktreePath!)).toBe(true);
    }
  }, 30_000);
});

describe("review detached worktree cleanup regressions", () => {
  it("cleans ended review worktrees even when more than batchLimit expired dirty branch worktrees precede them and across cleaner restarts", async () => {
    const dirtyBranches: WorkerRecord[] = [];
    for (let i = 0; i < 4; i++) {
      const w = await spawnWorktreeWorker(`dirty-branch-${i}`);
      writeFileSync(join(w.worktreePath!, "dirty.txt"), `unsaved-${i}\n`);
      endWorker(w.id);
      dirtyBranches.push(w);
    }

    const impl = await spawnWorktreeWorker("impl-for-review");
    writeFileSync(join(impl.worktreePath!, "feature.txt"), "impl\n");
    git(impl.worktreePath!, "add", "-A");
    git(impl.worktreePath!, "commit", "-q", "-m", "impl commit");
    const implHead = git(repo, "rev-parse", impl.branch!);

    now += WORKTREE_RETENTION_MS + 1_000;

    const r1 = await spawnReviewWorker(impl.branch!);
    const r2 = await spawnReviewWorker(impl.branch!);
    for (const rev of [r1, r2]) {
      mkdirSync(join(rev.worktreePath!, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(rev.worktreePath!, "node_modules", "pkg", "index.js"), "1\n");
      writeFileSync(join(rev.worktreePath!, "scratch.log"), "setup output\n");
      const endText = endWorker(rev.id);
      expect(endText).toContain("会自动删掉");
    }

    const firstCleaner = createWorktreeCleanup({
      ledger,
      worktreesDir,
      log: (line) => logs.push(line),
      now: () => now,
      batchLimit: 2,
    });
    expect(await firstCleaner.runOnce()).toEqual([r1.id, r2.id]);
    for (const rev of [r1, r2]) {
      expect(existsSync(rev.worktreePath!)).toBe(false);
      expect(isWorktreeListed(repo, rev.worktreePath!)).toBe(false);
    }
    for (const w of dirtyBranches) {
      expect(existsSync(w.worktreePath!)).toBe(true);
    }
    expect(existsSync(impl.worktreePath!)).toBe(true);
    expect(git(repo, "rev-parse", impl.branch!)).toBe(implHead);

    // Simulate a daemon restart / self-reload resetting the in-memory cursor back to 0.
    const r3 = await spawnReviewWorker(impl.branch!);
    endWorker(r3.id);
    const restartedCleaner = createWorktreeCleanup({
      ledger,
      worktreesDir,
      log: (line) => logs.push(line),
      now: () => now,
      batchLimit: 2,
    });
    expect(await restartedCleaner.runOnce()).toEqual([r3.id]);
    expect(existsSync(r3.worktreePath!)).toBe(false);
    expect(isWorktreeListed(repo, r3.worktreePath!)).toBe(false);
  });

  it("removes a review detached worktree containing initialized submodules and setup artifacts without modifying the reviewed branch", async () => {
    const subRepo = join(root, "work", "sub-repo");
    mkdirSync(subRepo, { recursive: true });
    git(subRepo, "init", "-q", "-b", "main");
    writeFileSync(join(subRepo, "sub.txt"), "sub\n");
    git(subRepo, "add", "-A");
    git(subRepo, "commit", "-q", "-m", "sub init");

    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", subRepo, "vendor-sub");
    git(repo, "commit", "-q", "-m", "add submodule");

    const impl = await spawnWorktreeWorker("impl-sub");
    writeFileSync(join(impl.worktreePath!, "change.txt"), "ok\n");
    git(impl.worktreePath!, "add", "-A");
    git(impl.worktreePath!, "commit", "-q", "-m", "impl change");
    const implHead = git(repo, "rev-parse", impl.branch!);

    const review = await spawnReviewWorker(impl.branch!);
    git(review.worktreePath!, "-c", "protocol.file.allow=always", "submodule", "update", "--init");
    writeFileSync(join(review.worktreePath!, "untracked-setup.txt"), "artifact\n");
    endWorker(review.id);

    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line), now: () => now });
    expect(await cleanup.runOnce()).toEqual([review.id]);
    expect(existsSync(review.worktreePath!)).toBe(false);
    expect(isWorktreeListed(repo, review.worktreePath!)).toBe(false);
    expect(git(repo, "rev-parse", impl.branch!)).toBe(implHead);
  });

  it("unlocks and removes an initializing-locked review worktree while still refusing manually locked branch worktrees", async () => {
    const impl = await spawnWorktreeWorker("impl-lock");
    const review = await spawnReviewWorker(impl.branch!);
    git(repo, "worktree", "lock", "--reason", "initializing", review.worktreePath!);
    endWorker(review.id);

    const userLocked = await spawnWorktreeWorker("user-locked");
    git(repo, "worktree", "lock", "--reason", "keep this", userLocked.worktreePath!);
    endWorker(userLocked.id);

    now += WORKTREE_RETENTION_MS + 1_000;
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line), now: () => now });
    expect(await cleanup.runOnce()).toEqual([review.id]);
    expect(existsSync(review.worktreePath!)).toBe(false);
    expect(isWorktreeListed(repo, review.worktreePath!)).toBe(false);
    expect(existsSync(userLocked.worktreePath!)).toBe(true);
    expect(isWorktreeListed(repo, userLocked.worktreePath!)).toBe(true);
  });

  it("clears stale delivered messages when an ended review session refreshes so the worktree becomes cleanable", async () => {
    const impl = await spawnWorktreeWorker("impl-stale-msg");
    const review = await spawnReviewWorker(impl.branch!);
    const session = db.get<{ id: SessionId }>("SELECT id FROM agent_sessions WHERE worker_id = ?", review.id)!;
    db.run("UPDATE messages SET status = 'delivered' WHERE conversation_id = ?", review.workerConversationId);
    endWorker(review.id);
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", session.id);

    ledger.refreshSessionState(session.id);

    expect(ledger.isWorkerCleanable(review.id)).toBe(true);
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line), now: () => now });
    expect(await cleanup.runOnce()).toEqual([review.id]);
    expect(existsSync(review.worktreePath!)).toBe(false);
    expect(isWorktreeListed(repo, review.worktreePath!)).toBe(false);
  });

  it("does not clean a review worktree while its worktree.create action is still running", async () => {
    const impl = await spawnWorktreeWorker("impl-creating");
    const review = await spawnReviewWorker(impl.branch!);
    endWorker(review.id);
    db.run(
      "UPDATE actions SET status = 'running' WHERE type = 'worktree.create' AND json_extract(params, '$.workerId') = ?",
      review.id,
    );

    expect(ledger.isWorkerCleanable(review.id)).toBe(false);
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line), now: () => now });
    expect(await cleanup.runOnce()).toEqual([]);
    expect(existsSync(review.worktreePath!)).toBe(true);

    db.run(
      "UPDATE actions SET status = 'done' WHERE type = 'worktree.create' AND json_extract(params, '$.workerId') = ?",
      review.id,
    );
    expect(ledger.isWorkerCleanable(review.id)).toBe(true);
    expect(await cleanup.runOnce()).toEqual([review.id]);
    expect(existsSync(review.worktreePath!)).toBe(false);
    expect(isWorktreeListed(repo, review.worktreePath!)).toBe(false);
  });

  it("removes review detached worktrees immediately on a real daemon after startup, worker end, and graph cancel while keeping branch worktrees protected", async () => {
    const daemonHome = join(root, "daemon-home");
    const userHome = join(root, "daemon-user");
    mkdirSync(userHome, { recursive: true });
    const daemonPaths = resolveHubPaths({ AGENT_HUB_HOME: daemonHome }, userHome);
    mkdirSync(daemonPaths.stateDir, { recursive: true });
    mkdirSync(daemonPaths.worktreesDir, { recursive: true });

    const daemonRepo = join(root, "work", "daemon-repo");
    mkdirSync(daemonRepo, { recursive: true });
    git(daemonRepo, "init", "-q", "-b", "main");
    git(daemonRepo, "config", "core.autocrlf", "false");
    writeFileSync(join(daemonRepo, ".gitignore"), "node_modules/\n");
    writeFileSync(join(daemonRepo, "README.md"), "daemon init\n");
    git(daemonRepo, "add", "-A");
    git(daemonRepo, "commit", "-q", "-m", "init");

    let seedNow = Date.now() - WORKTREE_RETENTION_MS - 60_000;
    const seedDb = openStore(daemonPaths).db;
    const seedLedger = createLedger(seedDb, {
      osSandboxed: () => true,
      now: () => seedNow,
      initialSeq: 1,
      pmHomeRoot: daemonPaths.pmHomeDir,
      dataHome: daemonHome,
      worktreesDir: daemonPaths.worktreesDir,
      resolveFolder: createResolveFolder({ dataHome: daemonHome, userHome }),
    });

    const dirtyPaths: string[] = [];
    let rStartupPath = "";
    let rManualPath = "";
    let rManualConvId = 0;
    let rCancelPath = "";
    let implPath = "";
    let graphId = 0;

    try {
      const created = seedLedger.createPm({ name: "DaemonPM", persona: "", folder: daemonRepo });
      const seedPmSession = created.sessionId;
      const probeOk = { workspace: { kind: "ok" as const, isRepoWithCommit: true, hasUncommittedChanges: false } };

      const dirtyCount = WORKTREE_CLEANUP_BATCH_LIMIT + 2;
      for (let i = 0; i < dirtyCount; i++) {
        const w = seedLedger.hubCall(seedPmSession, "worker.start", { title: `dirty-${i}`, task: "work", vendor: "claude" }, probeOk).data.worker;
        const wt = await addWorktree({ repoFolder: daemonRepo, worktreePath: w.worktreePath!, branch: w.branch! });
        seedLedger.onWorktreeCreated(w.id, wt.baseCommit);
        writeFileSync(join(w.worktreePath!, "unsaved.txt"), `dirty-${i}\n`);
        seedLedger.hubCall(seedPmSession, "worker.end", { workerId: w.id });
        seedDb.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE worker_id = ?", w.id);
        dirtyPaths.push(w.worktreePath!);
      }

      seedNow = Date.now();
      const graph = seedLedger.hubCall(seedPmSession, "graph.create", {
        title: "Review cleanup graph",
        specJson: JSON.stringify({
          nodes: [
            { key: "impl", title: "Implement" },
            { key: "review", title: "Review", deps: ["impl"], review: true },
          ],
        }),
      }).data.graph;
      graphId = graph.id;

      const impl = seedLedger.hubCall(seedPmSession, "worker.start", { title: "impl", task: "build", vendor: "claude", node: "impl", graphId }, probeOk).data.worker;
      const implWt = await addWorktree({ repoFolder: daemonRepo, worktreePath: impl.worktreePath!, branch: impl.branch! });
      seedLedger.onWorktreeCreated(impl.id, implWt.baseCommit);
      writeFileSync(join(impl.worktreePath!, "feature.ts"), "export const ok = true;\n");
      git(impl.worktreePath!, "add", "-A");
      git(impl.worktreePath!, "commit", "-q", "-m", "impl feature");
      seedLedger.hubCall(seedPmSession, "worker.end", { workerId: impl.id });
      seedDb.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE worker_id = ?", impl.id);
      seedLedger.hubCall(seedPmSession, "graph.done", { graphId, nodeKey: "impl", summary: "done" });
      implPath = impl.worktreePath!;

      const spawnDaemonReview = async (opts: { title: string; endNow?: boolean; node?: string }): Promise<WorkerRecord> => {
        const w = seedLedger.hubCall(
          seedPmSession,
          "worker.start",
          opts.node
            ? { title: opts.title, task: "review", vendor: "claude", node: opts.node, graphId }
            : { title: opts.title, task: "review", vendor: "claude" },
          probeOk,
        ).data.worker;
        if (!opts.node) {
          seedDb.run("UPDATE workers SET branch = NULL, review_json = ? WHERE id = ?", JSON.stringify({ branch: impl.branch!, snapshot: null }), w.id);
        }
        const wt = await addWorktree({ repoFolder: daemonRepo, worktreePath: w.worktreePath!, branch: null, base: `refs/heads/${impl.branch!}` });
        seedLedger.onWorktreeCreated(w.id, wt.baseCommit);
        mkdirSync(join(w.worktreePath!, "node_modules", "pkg"), { recursive: true });
        writeFileSync(join(w.worktreePath!, "node_modules", "pkg", "index.js"), "1\n");
        writeFileSync(join(w.worktreePath!, "setup-scratch.txt"), "generated\n");
        if (opts.endNow) {
          seedLedger.hubCall(seedPmSession, "worker.end", { workerId: w.id });
          seedDb.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE worker_id = ?", w.id);
        }
        return seedLedger.hubCall(seedPmSession, "worker.show", { workerId: w.id }).data.worker;
      };

      const rStartup = await spawnDaemonReview({ title: "startup-review", endNow: true });
      rStartupPath = rStartup.worktreePath!;

      const rManual = await spawnDaemonReview({ title: "manual-end-review" });
      rManualPath = rManual.worktreePath!;
      rManualConvId = rManual.workerConversationId;

      const rCancel = await spawnDaemonReview({ title: "graph-cancel-review", node: "review" });
      rCancelPath = rCancel.worktreePath!;

      seedDb.run("UPDATE messages SET status = 'replied' WHERE status IN ('queued', 'delivered', 'processing')");
      seedDb.run("UPDATE actions SET status = 'done' WHERE status IN ('pending', 'running')");
    } finally {
      seedLedger.close();
      seedDb.close();
    }

    const env: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!PARENT_SESSION_ENV.includes(key)) env[key] = value;
    }
    env[ENV_HOME] = daemonHome;
    env[ENV_PORT] = "0";
    for (const { id, cli } of VENDOR_LIST) env[cli.envVar] = join(root, `missing-${id}`);

    const daemon = await startDaemon({ userHome, env, log: (line) => logs.push(line) });
    try {
      await vi.waitFor(
        () => {
          expect(existsSync(rStartupPath)).toBe(false);
          expect(isWorktreeListed(daemonRepo, rStartupPath)).toBe(false);
        },
        { timeout: 5_000, interval: 50 },
      );
      expect(existsSync(rManualPath)).toBe(true);
      expect(existsSync(rCancelPath)).toBe(true);
      for (const dirtyPath of dirtyPaths) expect(existsSync(dirtyPath)).toBe(true);

      const origin = new URL(daemon.url).origin;
      const login = await fetch(daemon.url, { redirect: "manual" });
      const cookie = login.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
      const headers = { "content-type": "application/json", origin, cookie };

      const endRes = await fetch(`${origin}${API_PATHS.endWorker(rManualConvId)}`, { method: "POST", headers: { origin, cookie } });
      expect(endRes.status).toBe(202);
      await vi.waitFor(
        () => {
          expect(existsSync(rManualPath)).toBe(false);
          expect(isWorktreeListed(daemonRepo, rManualPath)).toBe(false);
        },
        { timeout: 5_000, interval: 50 },
      );

      const cancelRes = await fetch(`${origin}${API_PATHS.taskGraphCancel(graphId)}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ reason: "abort graph" }),
      });
      expect(cancelRes.status).toBe(200);
      await vi.waitFor(
        () => {
          expect(existsSync(rCancelPath)).toBe(false);
          expect(isWorktreeListed(daemonRepo, rCancelPath)).toBe(false);
        },
        { timeout: 5_000, interval: 50 },
      );
      expect(existsSync(implPath)).toBe(true);
      expect(isWorktreeListed(daemonRepo, implPath)).toBe(true);
      for (const dirtyPath of dirtyPaths) expect(existsSync(dirtyPath)).toBe(true);
    } finally {
      await daemon.stop();
    }
  }, 30_000);

  it("cleans review worktrees immediately after review PASS auto-finish, review FAIL takeover, and coalesced scheduleReviewCleanup without waiting for the hourly tick", async () => {
    const graph = ledger.hubCall(pm.sessionId, "graph.create", {
      title: "PASS and FAIL takeover cleanup",
      specJson: JSON.stringify({
        nodes: [
          { key: "impl", title: "Implement" },
          { key: "review", title: "Review", deps: ["impl"], review: true },
        ],
      }),
    }).data.graph;

    const probeOk = { workspace: { kind: "ok" as const, isRepoWithCommit: true, hasUncommittedChanges: false } };
    const impl = ledger.hubCall(pm.sessionId, "worker.start", { title: "impl", task: "build", vendor: "claude", node: "impl", graphId: graph.id }, probeOk).data.worker;
    const implWt = await addWorktree({ repoFolder: repo, worktreePath: impl.worktreePath!, branch: impl.branch! });
    ledger.onWorktreeCreated(impl.id, implWt.baseCommit);
    writeFileSync(join(impl.worktreePath!, "feature.ts"), "export const v = 1;\n");
    git(impl.worktreePath!, "add", "-A");
    git(impl.worktreePath!, "commit", "-q", "-m", "impl v1");
    const implSha = git(repo, "rev-parse", impl.branch!);
    ledger.hubCall(pm.sessionId, "worker.end", { workerId: impl.id });
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE worker_id = ?", impl.id);
    ledger.hubCall(pm.sessionId, "graph.done", { graphId: graph.id, nodeKey: "impl", summary: "done" });

    const cleanup = startWorktreeCleanup({
      ledger,
      worktreesDir,
      intervalMs: 60 * 60 * 1000,
      log: (line) => logs.push(line),
      now: () => now,
    });
    const executor = createActionExecutor(db, ledger, { pollIntervalMs: 50 });
    executor.register("worktree.create", async () => ({ kind: "done" }));
    executor.register("session.start", async () => ({ kind: "done" }));
    executor.register("session.send", async () => ({ kind: "done" }));
    executor.register(
      "review.verify",
      createReviewVerifyHandler({
        ledger,
        observeReview: async () => ({ sha: implSha, remote: null, pr: null }),
      }),
    );
    executor.register(
      "session.end",
      createSessionEndHandler({
        driver: {
          start: async () => {},
          send: async () => ({ kind: "written" as const }),
          end: async (sessionId) => {
            db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", sessionId);
          },
        },
        tokens: { revoke: () => {} },
        ledger,
        onSessionEnded: (sessionId) => {
          if (ledger.isReviewWorktreeSession(sessionId)) cleanup.scheduleReviewCleanup();
        },
      }),
    );
    const unsub = ledger.onActionEnqueued(() => executor.wake());
    executor.start();

    const prepareReviewCheckout = async (worker: WorkerRecord): Promise<SessionId> => {
      const wt = await addWorktree({ repoFolder: repo, worktreePath: worker.worktreePath!, branch: null, base: `refs/heads/${impl.branch!}` });
      ledger.recordReviewSnapshot(worker.id, { sha: wt.baseCommit, local: wt.baseCommit, remote: null, pr: null });
      ledger.onWorktreeCreated(worker.id, wt.baseCommit);
      mkdirSync(join(worker.worktreePath!, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(worker.worktreePath!, "node_modules", "pkg", "index.js"), "1\n");
      writeFileSync(join(worker.worktreePath!, "review-scratch.txt"), "notes\n");
      return db.get<{ id: SessionId }>("SELECT id FROM agent_sessions WHERE worker_id = ?", worker.id)!.id;
    };

    const deliverReviewReport = (worker: WorkerRecord, sessionId: SessionId, verdict: "PASS" | "FAIL") => {
      const msg = db.get<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? AND sender = 'pm' ORDER BY id DESC LIMIT 1", worker.workerConversationId)!;
      const statusLine = verdict === "PASS" ? "做完了" : "有问题";
      const reportText = [
        "=== 汇报 ===",
        `状态: ${statusLine}`,
        `摘要: ${verdict}`,
        "PR: 无",
        "提交: 无",
        `结论: ${verdict}`,
        `验证提交: ${implSha}`,
        "测试: ok",
        "偏离: 无",
        "交棒: 无",
        "文件: 无",
        verdict === "PASS" ? "问题: 无" : "问题: [Important] found defect",
        "=== 汇报结束 ===",
      ].join("\n");
      ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [msg.id], at: now });
      ledger.applyDriverEvent(sessionId, { type: "message.processing", messageIds: [msg.id], at: now });
      ledger.applyDriverEvent(sessionId, { type: "agent.text", uuid: `rep-${worker.id}-${verdict}`, text: reportText, at: now });
      ledger.applyDriverEvent(sessionId, { type: "turn.ended", ok: true, interrupted: false, durationMs: 10, messageIds: [msg.id], at: now });
    };

    try {
      const revFail = ledger.hubCall(pm.sessionId, "worker.start", { title: "rev-1", task: "review", vendor: "claude", node: "review", graphId: graph.id }, probeOk).data.worker;
      const revFailSession = await prepareReviewCheckout(revFail);
      deliverReviewReport(revFail, revFailSession, "FAIL");
      expect(existsSync(revFail.worktreePath!)).toBe(true);

      const revPass = ledger.hubCall(pm.sessionId, "worker.start", { title: "rev-2", task: "re-review", vendor: "claude", node: "review", graphId: graph.id }, probeOk).data.worker;
      const revPassSession = await prepareReviewCheckout(revPass);
      await vi.waitFor(
        () => {
          expect(existsSync(revFail.worktreePath!)).toBe(false);
          expect(isWorktreeListed(repo, revFail.worktreePath!)).toBe(false);
        },
        { timeout: 5_000, interval: 50 },
      );
      expect(existsSync(revPass.worktreePath!)).toBe(true);

      deliverReviewReport(revPass, revPassSession, "PASS");
      await vi.waitFor(
        () => {
          expect(existsSync(revPass.worktreePath!)).toBe(false);
          expect(isWorktreeListed(repo, revPass.worktreePath!)).toBe(false);
        },
        { timeout: 5_000, interval: 50 },
      );
      expect(existsSync(impl.worktreePath!)).toBe(true);
      expect(git(repo, "rev-parse", impl.branch!)).toBe(implSha);

      const coal1 = await spawnReviewWorker(impl.branch!);
      const coal2 = await spawnReviewWorker(impl.branch!);
      endWorker(coal1.id);
      cleanup.scheduleReviewCleanup();
      endWorker(coal2.id);
      cleanup.scheduleReviewCleanup();
      await vi.waitFor(
        () => {
          expect(existsSync(coal1.worktreePath!)).toBe(false);
          expect(existsSync(coal2.worktreePath!)).toBe(false);
          expect(isWorktreeListed(repo, coal1.worktreePath!)).toBe(false);
          expect(isWorktreeListed(repo, coal2.worktreePath!)).toBe(false);
        },
        { timeout: 5_000, interval: 50 },
      );
    } finally {
      unsub();
      await executor.stop();
      await cleanup.stop();
    }
  }, 20_000);

  it("cancels a pending scheduleReviewCleanup cleanly on stop without touching the ledger afterward", async () => {
    let callsAfterStop = 0;
    let stopped = false;
    const stubLedger = {
      branchOwners: ledger.branchOwners,
      listEndedWorktreeWorkers: () => {
        if (stopped) callsAfterStop++;
        return [];
      },
      isWorkerCleanable: () => {
        if (stopped) callsAfterStop++;
        return false;
      },
    };
    const cleanup = createWorktreeCleanup({
      ledger: stubLedger,
      worktreesDir,
      log: (line) => logs.push(line),
      now: () => now,
    });
    cleanup.scheduleReviewCleanup();
    stopped = true;
    await cleanup.stop();
    await new Promise<void>((r) => setImmediate(r));
    expect(callsAfterStop).toBe(0);
  });

  it.each(["turn.started", "message.processing", "message.delivered", "background.changed"] as const)(
    "keeps ended review workers cleanable across trailing %s events before and after refreshSessionState without leaking waits or timers",
    async (eventType) => {
      const impl = await spawnWorktreeWorker(`impl-trailing-${eventType}`);
      const review = await spawnReviewWorker(impl.branch!);
      const session = db.get<{ id: SessionId }>("SELECT id FROM agent_sessions WHERE worker_id = ?", review.id)!;
      const msg = db.get<{ id: number }>(
        "SELECT id FROM messages WHERE conversation_id = ? AND sender = 'pm' ORDER BY id DESC LIMIT 1",
        review.workerConversationId,
      )!;
      ledger.applyDriverEvent(session.id, { type: "message.delivered", messageIds: [msg.id], at: now });
      ledger.applyDriverEvent(session.id, { type: "message.processing", messageIds: [msg.id], at: now });

      endWorker(review.id);

      const emitTrailing = () => {
        if (eventType === "turn.started") {
          ledger.applyDriverEvent(session.id, { type: "turn.started", at: now });
        } else if (eventType === "message.processing") {
          ledger.applyDriverEvent(session.id, { type: "message.processing", messageIds: [msg.id], at: now });
        } else if (eventType === "message.delivered") {
          ledger.applyDriverEvent(session.id, { type: "message.delivered", messageIds: [msg.id], at: now });
        } else {
          ledger.applyDriverEvent(session.id, {
            type: "background.changed",
            count: 1,
            tasks: [{ id: "bg-1", label: "tail logs", startedAt: now }],
            at: now,
          });
        }
      };

      if (eventType === "background.changed") {
        const turnId = db.get<{ id: number }>("SELECT id FROM turns WHERE session_id = ? ORDER BY id DESC LIMIT 1", session.id)!.id;
        db.run(
          "INSERT INTO turn_background_waits (turn_id, session_id, active_count, waiting_since, updated_at) VALUES (?, ?, 1, ?, ?)",
          turnId,
          session.id,
          now,
          now,
        );
      }

      emitTrailing();
      db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", session.id);
      ledger.refreshSessionState(session.id);

      const assertSettled = () => {
        expect(ledger.isWorkerCleanable(review.id)).toBe(true);
        expect(db.all("SELECT * FROM turn_background_waits WHERE session_id = ?", session.id)).toEqual([]);
        expect(db.all("SELECT * FROM session_background_tasks WHERE session_id = ?", session.id)).toEqual([]);
        expect(db.all("SELECT * FROM worker_turn_timeouts WHERE worker_id = ?", review.id)).toEqual([]);
        expect(db.all("SELECT * FROM turns WHERE conversation_id = ? AND status = 'running'", review.workerConversationId)).toEqual([]);
        expect(ledger.snapshot().sessions.find((s) => s.sessionId === session.id)?.activity).toBe("idle");
      };
      assertSettled();

      emitTrailing();
      assertSettled();

      const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line), now: () => now });
      expect(await cleanup.runOnce()).toEqual([review.id]);
      expect(existsSync(review.worktreePath!)).toBe(false);
      expect(isWorktreeListed(repo, review.worktreePath!)).toBe(false);
    },
  );

  it("settles stale queued, delivered, and processing messages across matching, NULL, and prior session_ids for ended workers without touching a newer PM session", async () => {
    const impl = await spawnWorktreeWorker("impl-conv-scope");
    const review = await spawnReviewWorker(impl.branch!);
    const currentSession = db.get<{ id: SessionId; vendor_session_id: string }>(
      "SELECT id, vendor_session_id FROM agent_sessions WHERE worker_id = ?",
      review.id,
    )!;
    const priorSessionId = db.run(
      `INSERT INTO agent_sessions (role, conversation_id, pm_id, worker_id, vendor, vendor_session_id, cwd, add_dirs, generation, status, created_at, updated_at)
       VALUES ('worker', ?, ?, ?, 'claude', 'prior-vendor-sess', ?, '[]', 0, 'ended', ?, ?)`,
      review.workerConversationId,
      pm.pmId,
      review.id,
      review.worktreePath!,
      now,
      now,
    ).lastInsertRowid;

    endWorker(review.id);
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", currentSession.id);
    db.run("UPDATE messages SET status = 'delivered' WHERE conversation_id = ?", review.workerConversationId);
    db.run(
      `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
       VALUES (?, NULL, ?, 'pm', 'text', 'null-session-msg', 'test-null-sess', 'processing', ?, ?)`,
      review.workerConversationId,
      review.id,
      now,
      now,
    );
    db.run(
      `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, ?, 'pm', 'text', 'prior-session-msg', 'test-prior-sess', 'queued', ?, ?)`,
      review.workerConversationId,
      priorSessionId,
      review.id,
      now,
      now,
    );

    ledger.refreshSessionState(currentSession.id);

    expect(
      db.all("SELECT id, status FROM messages WHERE conversation_id = ? AND status IN ('queued', 'delivered', 'processing')", review.workerConversationId),
    ).toEqual([]);
    expect(ledger.isWorkerCleanable(review.id)).toBe(true);
    const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line), now: () => now });
    expect(await cleanup.runOnce()).toEqual([review.id]);
    expect(existsSync(review.worktreePath!)).toBe(false);
    expect(isWorktreeListed(repo, review.worktreePath!)).toBe(false);

    const pmConvId = db.get<{ conversation_id: number }>("SELECT conversation_id FROM agent_sessions WHERE id = ?", pm.sessionId)!.conversation_id;
    const nextPmSessionId = db.run(
      `INSERT INTO agent_sessions (role, conversation_id, pm_id, vendor, vendor_session_id, cwd, add_dirs, generation, status, created_at, updated_at)
       VALUES ('pm', ?, ?, 'claude', 'pm-gen2', ?, '[]', 2, 'idle', ?, ?)`,
      pmConvId,
      pm.pmId,
      repo,
      now,
      now,
    ).lastInsertRowid;
    const nextPmMsgId = db.run(
      `INSERT INTO messages (conversation_id, session_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
       VALUES (?, ?, 'user', 'text', 'keep-active', 'pm-gen2-msg', 'queued', ?, ?)`,
      pmConvId,
      nextPmSessionId,
      now,
      now,
    ).lastInsertRowid;
    db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", pm.sessionId);
    ledger.refreshSessionState(pm.sessionId);
    expect(db.get<{ status: string }>("SELECT status FROM messages WHERE id = ?", nextPmMsgId)?.status).toBe("queued");
  });

  it("recovers already-ended review workers with stale messages (matching, NULL, and prior session_id) and running turns on real daemon restart so startup cleanup removes them", async () => {
    const daemonHome = join(root, "restart-stale-home");
    const userHome = join(root, "restart-stale-user");
    mkdirSync(userHome, { recursive: true });
    const daemonPaths = resolveHubPaths({ AGENT_HUB_HOME: daemonHome }, userHome);
    mkdirSync(daemonPaths.stateDir, { recursive: true });
    mkdirSync(daemonPaths.worktreesDir, { recursive: true });

    const daemonRepo = join(root, "work", "restart-stale-repo");
    mkdirSync(daemonRepo, { recursive: true });
    git(daemonRepo, "init", "-q", "-b", "main");
    git(daemonRepo, "config", "core.autocrlf", "false");
    writeFileSync(join(daemonRepo, "README.md"), "restart init\n");
    git(daemonRepo, "add", "-A");
    git(daemonRepo, "commit", "-q", "-m", "init");

    const seedNow = Date.now();
    const seedDb = openStore(daemonPaths).db;
    const seedLedger = createLedger(seedDb, {
      osSandboxed: () => true,
      now: () => seedNow,
      initialSeq: 1,
      pmHomeRoot: daemonPaths.pmHomeDir,
      dataHome: daemonHome,
      worktreesDir: daemonPaths.worktreesDir,
      resolveFolder: createResolveFolder({ dataHome: daemonHome, userHome }),
    });

    let staleMsgsReviewPath = "";
    let staleTurnReviewPath = "";
    let implPath = "";

    try {
      const created = seedLedger.createPm({ name: "RestartPM", persona: "", folder: daemonRepo });
      const probeOk = { workspace: { kind: "ok" as const, isRepoWithCommit: true, hasUncommittedChanges: false } };
      const impl = seedLedger.hubCall(created.sessionId, "worker.start", { title: "impl", task: "build", vendor: "claude" }, probeOk).data.worker;
      const implWt = await addWorktree({ repoFolder: daemonRepo, worktreePath: impl.worktreePath!, branch: impl.branch! });
      seedLedger.onWorktreeCreated(impl.id, implWt.baseCommit);
      writeFileSync(join(impl.worktreePath!, "feat.ts"), "export const v = 1;\n");
      git(impl.worktreePath!, "add", "-A");
      git(impl.worktreePath!, "commit", "-q", "-m", "feat");
      seedLedger.hubCall(created.sessionId, "worker.end", { workerId: impl.id });
      seedDb.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE worker_id = ?", impl.id);
      implPath = impl.worktreePath!;

      const spawnEndedReview = async (title: string): Promise<{ worker: WorkerRecord; sessionId: SessionId }> => {
        const w = seedLedger.hubCall(created.sessionId, "worker.start", { title, task: "review", vendor: "claude" }, probeOk).data.worker;
        seedDb.run("UPDATE workers SET branch = NULL, review_json = ? WHERE id = ?", JSON.stringify({ branch: impl.branch!, snapshot: null }), w.id);
        const wt = await addWorktree({ repoFolder: daemonRepo, worktreePath: w.worktreePath!, branch: null, base: `refs/heads/${impl.branch!}` });
        seedLedger.onWorktreeCreated(w.id, wt.baseCommit);
        seedLedger.hubCall(created.sessionId, "worker.end", { workerId: w.id });
        const sessionId = seedDb.get<{ id: SessionId }>("SELECT id FROM agent_sessions WHERE worker_id = ?", w.id)!.id;
        seedDb.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", sessionId);
        return { worker: seedLedger.hubCall(created.sessionId, "worker.show", { workerId: w.id }).data.worker, sessionId };
      };

      const rMsgs = await spawnEndedReview("stale-messages-review");
      staleMsgsReviewPath = rMsgs.worker.worktreePath!;
      const priorSid = seedDb.run(
        `INSERT INTO agent_sessions (role, conversation_id, pm_id, worker_id, vendor, vendor_session_id, cwd, add_dirs, generation, status, created_at, updated_at)
         VALUES ('worker', ?, ?, ?, 'claude', 'prior-restart-sess', ?, '[]', 0, 'ended', ?, ?)`,
        rMsgs.worker.workerConversationId,
        created.pm.id,
        rMsgs.worker.id,
        staleMsgsReviewPath,
        seedNow,
        seedNow,
      ).lastInsertRowid;
      seedDb.run("UPDATE messages SET status = 'delivered' WHERE conversation_id = ?", rMsgs.worker.workerConversationId);
      seedDb.run(
        `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
         VALUES (?, NULL, ?, 'pm', 'text', 'null-sess-stale', 'restart-null', 'processing', ?, ?)`,
        rMsgs.worker.workerConversationId,
        rMsgs.worker.id,
        seedNow,
        seedNow,
      );
      seedDb.run(
        `INSERT INTO messages (conversation_id, session_id, worker_id, sender, kind, text, dedupe_key, status, created_at, updated_at)
         VALUES (?, ?, ?, 'pm', 'text', 'prior-sess-stale', 'restart-prior', 'queued', ?, ?)`,
        rMsgs.worker.workerConversationId,
        priorSid,
        rMsgs.worker.id,
        seedNow,
        seedNow,
      );

      const rTurn = await spawnEndedReview("stale-turn-review");
      staleTurnReviewPath = rTurn.worker.worktreePath!;
      const rTurnMsg = seedDb.get<{ id: number }>(
        "SELECT id FROM messages WHERE conversation_id = ? AND sender = 'pm' ORDER BY id DESC LIMIT 1",
        rTurn.worker.workerConversationId,
      )!;
      seedDb.run("UPDATE messages SET status = 'processing' WHERE id = ?", rTurnMsg.id);
      const staleTurnId = seedDb.run(
        `INSERT INTO turns (session_id, conversation_id, cause, status, started_at, updated_at)
         VALUES (?, ?, 'input', 'running', ?, ?)`,
        rTurn.sessionId,
        rTurn.worker.workerConversationId,
        seedNow,
        seedNow,
      ).lastInsertRowid;
      seedDb.run(
        "INSERT INTO turn_inputs (turn_id, message_id, role, taken_at) VALUES (?, ?, 'opening', ?)",
        staleTurnId,
        rTurnMsg.id,
        seedNow,
      );

      seedDb.run("UPDATE actions SET status = 'done' WHERE status IN ('pending', 'running')");
    } finally {
      seedLedger.close();
      seedDb.close();
    }

    const env: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!PARENT_SESSION_ENV.includes(key)) env[key] = value;
    }
    env[ENV_HOME] = daemonHome;
    env[ENV_PORT] = "0";
    for (const { id, cli } of VENDOR_LIST) env[cli.envVar] = join(root, `missing-${id}`);

    const daemon = await startDaemon({ userHome, env, log: (line) => logs.push(line) });
    try {
      await vi.waitFor(
        () => {
          expect(existsSync(staleMsgsReviewPath)).toBe(false);
          expect(isWorktreeListed(daemonRepo, staleMsgsReviewPath)).toBe(false);
          expect(existsSync(staleTurnReviewPath)).toBe(false);
          expect(isWorktreeListed(daemonRepo, staleTurnReviewPath)).toBe(false);
        },
        { timeout: 5_000, interval: 50 },
      );
      expect(existsSync(implPath)).toBe(true);
      expect(isWorktreeListed(daemonRepo, implPath)).toBe(true);
    } finally {
      await daemon.stop();
    }
  }, 30_000);

  it.each(["ended_during_reconcile", "placement_throws"] as const)(
    "cleans a review worktree created before retry when attempt 2 exits via %s under a real ActionExecutor",
    async (mode) => {
      const impl = await spawnWorktreeWorker(`impl-retry-${mode}`);
      const implHead = git(repo, "rev-parse", impl.branch!);
      db.run("UPDATE actions SET status = 'done' WHERE status IN ('pending', 'running')");
      const started = ledger.hubCall(
        pm.sessionId,
        "worker.start",
        { title: `review-${mode}`, task: "review", vendor: "claude" },
        { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
      ).data.worker;
      db.run("UPDATE workers SET branch = NULL, review_json = ? WHERE id = ?", JSON.stringify({ branch: impl.branch!, snapshot: null }), started.id);
      const startedSessionId = db.get<{ id: SessionId }>("SELECT id FROM agent_sessions WHERE worker_id = ?", started.id)!.id;

      let attempt = 0;
      let enterAttempt2!: () => void;
      const attempt2Entered = new Promise<void>((resolve) => {
        enterAttempt2 = resolve;
      });
      let releaseAttempt2!: () => void;
      const attempt2Gate = new Promise<void>((resolve) => {
        releaseAttempt2 = resolve;
      });

      const cleanup = createWorktreeCleanup({ ledger, worktreesDir, log: (line) => logs.push(line), now: () => now });
      const executor = createActionExecutor(db, ledger, {
        pollIntervalMs: 25,
        retry: { ...ACTION_RETRY, "worktree.create": { maxAttempts: mode === "placement_throws" ? 2 : 3, baseMs: 10, maxMs: 10 } },
      });
      executor.register("session.start", async () => ({ kind: "done" }));
      executor.register("session.send", async () => ({ kind: "done" }));
      executor.register(
        "session.end",
        createSessionEndHandler({
          driver: {
            start: async () => {},
            send: async () => ({ kind: "written" as const }),
            end: async (sessionId) => {
              db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", sessionId);
            },
          },
          tokens: { revoke: () => {} },
          ledger,
          onSessionEnded: (sessionId) => {
            if (ledger.isReviewWorktreeSession(sessionId)) cleanup.scheduleReviewCleanup();
          },
        }),
      );
      executor.register(
        "worktree.create",
        createWorktreeCreateHandler({
          ledger: {
            getWorktreeTask: ledger.getWorktreeTask,
            onSetupStarted: ledger.onSetupStarted,
            onWorktreeCreated: ledger.onWorktreeCreated,
            recordReviewSnapshot: ledger.recordReviewSnapshot,
            noteWorkspaceCheckout: ledger.noteWorkspaceCheckout,
            reconcileWorkerGraph: async (workerId) => {
              if (workerId !== started.id) return;
              attempt += 1;
              if (mode === "ended_during_reconcile" && attempt === 2) {
                enterAttempt2();
                await attempt2Gate;
              }
            },
          },
          resolveTip: async () => ({ commit: implHead, local: implHead, remote: null, findings: [] }),
          probePr: async () => {
            throw new Error("transient pr probe failure");
          },
          addWorktree,
          setup: { start: () => true },
          setupLogPath: (id) => join(root, `setup-${id}.log`),
          resolveWorktreePlacement: async ({ workerId, worktreePath }) => {
            if (workerId === started.id && mode === "placement_throws" && attempt === 2) {
              enterAttempt2();
              await attempt2Gate;
              throw new Error("placement failed on retry");
            }
            return { worktreePath };
          },
          onReviewWorktreeEnded: () => cleanup.scheduleReviewCleanup(),
        }),
      );
      const unsub = ledger.onActionEnqueued(() => executor.wake());
      executor.start();

      try {
        await attempt2Entered;
        expect(existsSync(started.worktreePath!)).toBe(true);
        expect(isWorktreeListed(repo, started.worktreePath!)).toBe(true);

        endWorker(started.id);
        await vi.waitFor(
          () => {
            const endRow = db.get<{ status: string }>(
              "SELECT status FROM actions WHERE type = 'session.end' AND json_extract(params, '$.sessionId') = ?",
              startedSessionId,
            );
            expect(endRow?.status).toBe("done");
          },
          { timeout: 5_000, interval: 20 },
        );
        expect(existsSync(started.worktreePath!)).toBe(true);

        releaseAttempt2();
        await vi.waitFor(
          () => {
            expect(existsSync(started.worktreePath!)).toBe(false);
            expect(isWorktreeListed(repo, started.worktreePath!)).toBe(false);
          },
          { timeout: 5_000, interval: 25 },
        );
      } finally {
        unsub();
        await executor.stop();
        await cleanup.stop();
      }
    },
    15_000,
  );

  it.each(["review_drain", "full_run"] as const)(
    "yields before re-draining queued review cleanups during %s so ActionExecutor marks worktree.create done first",
    async (drainMode) => {
      const impl = await spawnWorktreeWorker(`impl-concurrent-${drainMode}`);
      const implHead = git(repo, "rev-parse", impl.branch!);
      const r1 = await spawnReviewWorker(impl.branch!);
      endWorker(r1.id);
      db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE worker_id = ?", r1.id);
      db.run("UPDATE actions SET status = 'done' WHERE status IN ('pending', 'running')");

      const r2 = ledger.hubCall(
        pm.sessionId,
        "worker.start",
        { title: `r2-${drainMode}`, task: "review", vendor: "claude" },
        { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
      ).data.worker;
      db.run("UPDATE workers SET branch = NULL, review_json = ? WHERE id = ?", JSON.stringify({ branch: impl.branch!, snapshot: null }), r2.id);

      const innerLock = createRepoLock();
      let r1LockCalls = 0;
      let markR1EmptyTrashStarted!: () => void;
      const r1EmptyTrashStarted = new Promise<void>((resolve) => {
        markR1EmptyTrashStarted = resolve;
      });
      let releaseR1EmptyTrash!: () => void;
      const r1EmptyTrashGate = new Promise<void>((resolve) => {
        releaseR1EmptyTrash = resolve;
      });
      const gatedRepoLock = {
        run: <T>(repoFolder: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> =>
          innerLock.run(
            repoFolder,
            async () => {
              const result = await fn();
              r1LockCalls += 1;
              if (r1LockCalls === 2) {
                markR1EmptyTrashStarted();
                await r1EmptyTrashGate;
              }
              return result;
            },
            signal,
          ),
      };

      const cleanup = createWorktreeCleanup({
        ledger,
        worktreesDir,
        repoLock: gatedRepoLock,
        log: (line) => logs.push(line),
        now: () => now,
      });

      let markR2Running!: () => void;
      const r2Running = new Promise<void>((resolve) => {
        markR2Running = resolve;
      });
      let releaseR2!: () => void;
      const r2Gate = new Promise<void>((resolve) => {
        releaseR2 = resolve;
      });

      const executor = createActionExecutor(db, ledger, { pollIntervalMs: 50 });
      executor.register("session.start", async () => ({ kind: "done" }));
      executor.register("session.send", async () => ({ kind: "done" }));
      executor.register(
        "session.end",
        createSessionEndHandler({
          driver: {
            start: async () => {},
            send: async () => ({ kind: "written" as const }),
            end: async (sessionId) => {
              db.run("UPDATE agent_sessions SET status = 'ended', pid = NULL WHERE id = ?", sessionId);
            },
          },
          tokens: { revoke: () => {} },
          ledger,
        }),
      );
      executor.register(
        "worktree.create",
        createWorktreeCreateHandler({
          ledger: {
            getWorktreeTask: ledger.getWorktreeTask,
            onSetupStarted: ledger.onSetupStarted,
            onWorktreeCreated: ledger.onWorktreeCreated,
            recordReviewSnapshot: ledger.recordReviewSnapshot,
            noteWorkspaceCheckout: ledger.noteWorkspaceCheckout,
          },
          resolveTip: async () => ({ commit: implHead, local: implHead, remote: null, findings: [] }),
          probePr: async () => {
            markR2Running();
            await r2Gate;
            return null;
          },
          addWorktree,
          setup: { start: () => true },
          setupLogPath: (id) => join(root, `setup-${id}.log`),
          onReviewWorktreeEnded: () => cleanup.scheduleReviewCleanup(),
        }),
      );
      const unsub = ledger.onActionEnqueued(() => executor.wake());
      executor.start();

      try {
        await r2Running;
        endWorker(r2.id);
        await vi.waitFor(
          () => {
            const endRow = db.get<{ status: string }>("SELECT status FROM actions WHERE type = 'session.end'");
            expect(endRow?.status).toBe("done");
          },
          { timeout: 5_000, interval: 20 },
        );

        cleanup.scheduleReviewCleanup();
        await r1EmptyTrashStarted;
        const fullPromise = drainMode === "full_run" ? cleanup.runOnce() : null;

        // Release R1's last lock step and R2's handler on consecutive microtasks so reviewDrain / runOnce resumes before ActionExecutor.finish() commits R2's done status.
        releaseR1EmptyTrash();
        if (drainMode === "full_run") {
          let chain = Promise.resolve();
          for (let i = 0; i < 5; i++) chain = chain.then(() => {});
          void chain.then(() => releaseR2());
        } else {
          queueMicrotask(() => releaseR2());
        }

        if (fullPromise !== null) await fullPromise;
        await vi.waitFor(
          () => {
            expect(existsSync(r1.worktreePath!)).toBe(false);
            expect(isWorktreeListed(repo, r1.worktreePath!)).toBe(false);
            expect(existsSync(r2.worktreePath!)).toBe(false);
            expect(isWorktreeListed(repo, r2.worktreePath!)).toBe(false);
          },
          { timeout: 5_000, interval: 25 },
        );
      } finally {
        unsub();
        await executor.stop();
        await cleanup.stop();
      }
    },
    15_000,
  );
});
