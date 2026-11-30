import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WORKTREE_RETENTION_MS } from "../../shared/limits.ts";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import { addWorktree, createMergeVerdictCache, createRepoLock } from "../git/index.ts";
import { createResolveFolder } from "../ledger/files.ts";
import { createLedger, type SqliteLedger } from "../ledger/index.ts";
import { createSessionTmpStore } from "../session-tmp.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createWorktreeCleanup } from "../worktree-cleanup.ts";
import { createBranchCleanup } from "./branch-cleanup.ts";
import { createResourceDecisionsStore } from "./decisions.ts";
import { createResourceInspector } from "./inspector.ts";

let root: string;
let db: Db;
let ledger: SqliteLedger;
let emptyGitConfig: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_SYSTEM: emptyGitConfig },
    },
  ).trim();
}

function resolveRealGit(): string {
  return process.platform === "win32"
    ? execFileSync("where.exe", ["git.exe"], { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/)[0]!.trim()
    : execFileSync("which", ["git"], { encoding: "utf8" }).trim();
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "init\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-q", "-m", "init");
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-coord-")));
  emptyGitConfig = join(root, ".empty-gitconfig");
  writeFileSync(emptyGitConfig, "");
  db = openTestDb();
});

afterEach(() => {
  vi.unstubAllEnvs();
  try {
    ledger?.close();
  } catch {}
  try {
    db.close();
  } catch {}
  rmSync(root, { recursive: true, force: true });
});

describe("same-repository cleanup and scan coordination", () => {
  it("WT5: serializes concurrent worktree cleanup, branch cleanup, and inspector scans on the same repository while allowing distinct repositories to proceed concurrently", async () => {
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    initRepo(repoA);
    initRepo(repoB);

    const dataHome = join(root, ".agent-hub");
    const worktreesDir = join(dataHome, "worktrees");
    const stateDir = join(dataHome, "state");
    mkdirSync(worktreesDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    let nowMs = 1_760_000_000_000;

    ledger = createLedger(db, {
      now: () => nowMs,
      initialSeq: 1,
      pmHomeRoot: join(dataHome, "pm-home"),
      dataHome,
      worktreesDir,
      resolveFolder: createResolveFolder({ dataHome, userHome: root }),
    });
    const pmA = ledger.createPm({ name: "PM-A", mode: "manage_only", persona: "", folder: repoA });
    const pmB = ledger.createPm({ name: "PM-B", mode: "manage_only", persona: "", folder: repoB });

    const startedA = ledger.hubCall(
      pmA.sessionId,
      "worker.start",
      { title: "a1", task: "task a", vendor: "claude" },
      { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
    ).data.worker;
    const wtA = await addWorktree({ repoFolder: repoA, worktreePath: startedA.worktreePath!, branch: startedA.branch! });
    ledger.onWorktreeCreated(startedA.id, wtA.baseCommit);
    ledger.hubCall(pmA.sessionId, "worker.end", { workerId: startedA.id });

    git(repoA, "checkout", "-q", "-b", "hub/99-merged");
    writeFileSync(join(repoA, "m.txt"), "m\n");
    git(repoA, "add", "m.txt");
    git(repoA, "commit", "-q", "-m", "m");
    git(repoA, "checkout", "-q", "main");
    git(repoA, "merge", "--ff-only", "-q", "hub/99-merged");

    nowMs += WORKTREE_RETENTION_MS + 1_000;

    const repoLock = createRepoLock();
    const mergeVerdicts = createMergeVerdictCache();

    const realGit = resolveRealGit();
    const inflightDir = join(root, "inflight-a");
    mkdirSync(inflightDir, { recursive: true });
    const concurrencyLog = join(root, "concurrency-a.log");
    const holdFirstFlag = join(root, "hold-first-a.flag");
    const firstEnteredMarker = join(root, "first-a.entered");
    const releaseFirstFlag = join(root, "release-first-a.flag");
    writeFileSync(holdFirstFlag, "1");

    const normRepoA = realpathSync.native(repoA);
    const normWtA = realpathSync.native(startedA.worktreePath!);
    const binDir = join(root, "coord-spy-bin");
    writeExecutableNodeScript(
      join(binDir, "git"),
      `
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const cIdx = args.indexOf("-C");
const rawDir = cIdx !== -1 ? args[cIdx + 1] : "";
let dir = rawDir;
try { dir = fs.realpathSync.native(rawDir); } catch {}
const isRepoA = dir === ${JSON.stringify(normRepoA)} || dir === ${JSON.stringify(normWtA)};

function runReal() {
  const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit", windowsHide: true });
  return res.status ?? 1;
}

if (!isRepoA) {
  process.exit(runReal());
}

const token = path.join(${JSON.stringify(inflightDir)}, String(process.pid) + "-" + String(Math.random()).slice(2));
fs.writeFileSync(token, args.join(" "));
const active = fs.readdirSync(${JSON.stringify(inflightDir)}).length;
fs.appendFileSync(${JSON.stringify(concurrencyLog)}, String(active) + "\\n");

function finish() {
  try { fs.unlinkSync(token); } catch {}
  process.exit(runReal());
}

let claimed = false;
try {
  fs.unlinkSync(${JSON.stringify(holdFirstFlag)});
  claimed = true;
} catch {}

if (claimed) {
  fs.writeFileSync(${JSON.stringify(firstEnteredMarker)}, String(process.pid));
  const poll = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(releaseFirstFlag)})) {
      clearInterval(poll);
      finish();
    }
  }, 10);
} else {
  finish();
}
`,
    );
    vi.stubEnv("PATH", `${binDir}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`);

    const worktrees = createWorktreeCleanup({
      ledger,
      worktreesDir,
      log: () => {},
      now: () => nowMs,
      repoLock,
      mergeVerdicts,
    });
    const branches = createBranchCleanup({
      ledger: {
        listActiveProjectRepos: () => [
          { projectId: pmA.project!.id, projectName: "A", repoFolder: repoA },
          { projectId: pmB.project!.id, projectName: "B", repoFolder: repoB },
        ],
        listManagedBranchWorkers: () => [],
      },
      log: () => {},
      now: () => nowMs,
      repoLock,
      mergeVerdicts,
    });
    const branchesRepoBOnly = createBranchCleanup({
      ledger: {
        listActiveProjectRepos: () => [{ projectId: pmB.project!.id, projectName: "B", repoFolder: repoB }],
        listManagedBranchWorkers: () => [],
      },
      log: () => {},
      now: () => nowMs,
      repoLock,
      mergeVerdicts,
    });

    const wtRun = worktrees.runOnce();
    const brRun = branches.runOnce();

    await vi.waitFor(() => expect(existsSync(firstEnteredMarker)).toBe(true), { timeout: 5_000 });

    // While Repo A is held by one cleanup task, Repo B must complete immediately without waiting on Repo A.
    const repoBInspect = await branchesRepoBOnly.inspect();
    expect(repoBInspect.complete).toBe(true);

    writeFileSync(releaseFirstFlag, "1");
    await Promise.all([wtRun, brRun]);

    // Inspector Promise.all(inspectHeldWorktrees, branches.inspect) also serializes per repo through repoLock.
    const inspector = createResourceInspector({
      db,
      paths: {
        dbFile: join(stateDir, "hub.sqlite"),
        stateDir,
        worktreesDir,
        sentFilesDir: join(root, "sent"),
        uploadsDir: join(root, "uploads"),
        logsDir: join(stateDir, "logs"),
        setupLogsDir: join(stateDir, "logs", "setup"),
        syncBackupsDir: join(root, "backups"),
        launchDir: join(stateDir, "launch"),
        pmMemoryDir: join(stateDir, "pm-memory"),
        pmHomeDir: join(dataHome, "pm-home"),
      },
      decisions: createResourceDecisionsStore(db, () => nowMs),
      worktrees,
      branches,
      sessionTmp: createSessionTmpStore({ ledgerFile: join(stateDir, "session-tmp.json"), tmpRoot: join(root, "tmp") }),
      processes: { trackedCount: 0, listLeakedTaggedProcesses: async () => [], reapTaggedProcess: async () => false },
      runDbRetention: async () => ({ rows: 0, pages: 0 }),
      runFileCleanup: async () => ({ removedFiles: 0 }),
      activeSessionIds: () => new Set(),
      now: () => nowMs,
    });
    await inspector.inspect({ refresh: true });

    const observed = readFileSync(concurrencyLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((n) => Number(n));
    expect(observed.length).toBeGreaterThan(0);
    expect(Math.max(...observed)).toBe(1);
  }, 15_000);
});
