import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GIT_TIMEOUT_MS, WORKTREE_RETENTION_MS } from "../shared/limits.ts";
import { createResolveFolder } from "./ledger/files.ts";
import { createLedger, type SqliteLedger } from "./ledger/index.ts";
import type { Db } from "./store/index.ts";
import { openTestDb } from "./store/test-helpers.ts";

const recordedTimeouts: {
  probeWorktreeForRemoval: Array<number | undefined>;
  resolveCommit: Array<number | undefined>;
  probeOrphanContent: Array<number | undefined>;
  countCommitsAheadOfMain: Array<number | undefined>;
} = {
  probeWorktreeForRemoval: [],
  resolveCommit: [],
  probeOrphanContent: [],
  countCommitsAheadOfMain: [],
};

vi.mock("./git/git.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./git/git.ts")>();
  return {
    ...actual,
    probeWorktreeForRemoval: (...args: Parameters<typeof actual.probeWorktreeForRemoval>) => {
      recordedTimeouts.probeWorktreeForRemoval.push(args[1]?.timeoutMs);
      return actual.probeWorktreeForRemoval(...args);
    },
    resolveCommit: (...args: Parameters<typeof actual.resolveCommit>) => {
      recordedTimeouts.resolveCommit.push(args[2]?.timeoutMs);
      return actual.resolveCommit(...args);
    },
    probeOrphanContent: (...args: Parameters<typeof actual.probeOrphanContent>) => {
      recordedTimeouts.probeOrphanContent.push(args[3]?.timeoutMs);
      return actual.probeOrphanContent(...args);
    },
  };
});

vi.mock("./git/branches.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./git/branches.ts")>();
  return {
    ...actual,
    countCommitsAheadOfMain: (...args: Parameters<typeof actual.countCommitsAheadOfMain>) => {
      recordedTimeouts.countCommitsAheadOfMain.push(args[2]?.timeoutMs);
      return actual.countCommitsAheadOfMain(...args);
    },
  };
});

import { addWorktree } from "./git/index.ts";
import { createBranchCleanup } from "./resources/branch-cleanup.ts";
import { createWorktreeCleanup } from "./worktree-cleanup.ts";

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

function resetRecorded(): void {
  recordedTimeouts.probeWorktreeForRemoval.length = 0;
  recordedTimeouts.resolveCommit.length = 0;
  recordedTimeouts.probeOrphanContent.length = 0;
  recordedTimeouts.countCommitsAheadOfMain.length = 0;
}

beforeEach(() => {
  resetRecorded();
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-bg-timeout-")));
  emptyGitConfig = join(root, ".empty-gitconfig");
  writeFileSync(emptyGitConfig, "");
  db = openTestDb();
});

afterEach(() => {
  try {
    ledger?.close();
  } catch {}
  try {
    db.close();
  } catch {}
  rmSync(root, { recursive: true, force: true });
});

describe("background cleanup timeout defaults", () => {
  it("WT6: defaults background probe timeouts to GIT_TIMEOUT_MS (30s) instead of interactive 5s while preserving explicit caller timeoutMs overrides", async () => {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "init\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-q", "-m", "init");

    const dataHome = join(root, ".agent-hub");
    const worktreesDir = join(dataHome, "worktrees");
    mkdirSync(worktreesDir, { recursive: true });
    let nowMs = 1_760_000_000_000;

    ledger = createLedger(db, {
      now: () => nowMs,
      initialSeq: 1,
      pmHomeRoot: join(dataHome, "pm-home"),
      dataHome,
      worktreesDir,
      resolveFolder: createResolveFolder({ dataHome, userHome: root }),
    });
    const pm = ledger.createPm({ name: "PM", mode: "manage_only", persona: "", folder: repo });

    const spawn = async (title: string) => {
      const started = ledger.hubCall(
        pm.sessionId,
        "worker.start",
        { title, task: "task", vendor: "claude" },
        { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } },
      ).data.worker;
      const wt = await addWorktree({ repoFolder: repo, worktreePath: started.worktreePath!, branch: started.branch! });
      ledger.onWorktreeCreated(started.id, wt.baseCommit);
      return ledger.hubCall(pm.sessionId, "worker.show", { workerId: started.id }).data.worker;
    };

    // Linked dirty worktree exercises probeWorktreeForRemoval; orphan dirty worktree exercises probeOrphanContent + resolveCommit.
    const wLinked = await spawn("linked-dirty");
    writeFileSync(join(wLinked.worktreePath!, "dirty.txt"), "dirty\n");
    ledger.hubCall(pm.sessionId, "worker.end", { workerId: wLinked.id });

    const wOrphan = await spawn("orphan-dirty");
    writeFileSync(join(wOrphan.worktreePath!, "orphan-dirty.txt"), "dirty\n");
    ledger.hubCall(pm.sessionId, "worker.end", { workerId: wOrphan.id });
    const gitPtr = readFileSync(join(wOrphan.worktreePath!, ".git"), "utf8").trim().replace(/\\/g, "/");
    const linkName = gitPtr.split("/").pop()!;
    rmSync(join(repo, ".git", "worktrees", linkName), { recursive: true, force: true });
    git(repo, "worktree", "prune");

    // Unmerged managed branch exercises countCommitsAheadOfMain in BranchCleanup.
    git(repo, "checkout", "-q", "-b", "hub/90-unmerged");
    writeFileSync(join(repo, "unmerged.txt"), "u\n");
    git(repo, "add", "unmerged.txt");
    git(repo, "commit", "-q", "-m", "u");
    git(repo, "checkout", "-q", "main");

    nowMs += WORKTREE_RETENTION_MS + 1_000;
    resetRecorded();

    const defaultWt = createWorktreeCleanup({ ledger, worktreesDir, log: () => {}, now: () => nowMs });
    await defaultWt.runOnce();
    await defaultWt.inspectHeldWorktrees();

    const defaultBr = createBranchCleanup({
      ledger: {
        listActiveProjectRepos: () => [{ projectId: pm.project!.id, projectName: "demo", repoFolder: repo }],
        listManagedBranchWorkers: () => [],
      },
      log: () => {},
      now: () => nowMs,
    });
    await defaultBr.inspect();

    expect(recordedTimeouts.probeWorktreeForRemoval.length).toBeGreaterThan(0);
    expect(recordedTimeouts.probeWorktreeForRemoval.every((ms) => ms === GIT_TIMEOUT_MS)).toBe(true);
    expect(recordedTimeouts.probeOrphanContent.length).toBeGreaterThan(0);
    expect(recordedTimeouts.probeOrphanContent.every((ms) => ms === GIT_TIMEOUT_MS)).toBe(true);
    expect(recordedTimeouts.resolveCommit.every((ms) => ms === GIT_TIMEOUT_MS)).toBe(true);
    expect(recordedTimeouts.countCommitsAheadOfMain.length).toBeGreaterThan(0);
    expect(recordedTimeouts.countCommitsAheadOfMain.every((ms) => ms === GIT_TIMEOUT_MS)).toBe(true);

    // Explicit caller timeoutMs must still be honored for tests and custom overrides.
    resetRecorded();
    const customWt = createWorktreeCleanup({
      ledger,
      worktreesDir,
      log: () => {},
      now: () => nowMs,
      git: { timeoutMs: 1_234 },
    });
    await customWt.runOnce();
    const customBr = createBranchCleanup({
      ledger: {
        listActiveProjectRepos: () => [{ projectId: pm.project!.id, projectName: "demo", repoFolder: repo }],
        listManagedBranchWorkers: () => [],
      },
      log: () => {},
      now: () => nowMs,
      git: { timeoutMs: 1_234 },
    });
    await customBr.inspect();

    expect(recordedTimeouts.probeWorktreeForRemoval.length).toBeGreaterThan(0);
    expect(recordedTimeouts.probeWorktreeForRemoval.every((ms) => ms === 1_234)).toBe(true);
    expect(recordedTimeouts.countCommitsAheadOfMain.length).toBeGreaterThan(0);
    expect(recordedTimeouts.countCommitsAheadOfMain.every((ms) => ms === 1_234)).toBe(true);
  });
});
