import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveHubPaths } from "../../shared/paths.ts";
import { createResolveFolder } from "../ledger/files.ts";
import { createLedger, type SqliteLedger } from "../ledger/index.ts";
import type { ProcessLedger } from "../process-ledger.ts";
import { createDaemonSessionScope } from "../session-tmp.ts";
import type { Db } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import type { WorktreeCleanup } from "../worktree-cleanup.ts";
import { createResourceDecisionsStore } from "./decisions.ts";
import { startDaemonResources } from "./daemon-wiring.ts";
import type { SessionProcess, SessionProcessReaper } from "./session-processes.ts";

let root: string;
let db: Db;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "daemon-resources-")));
  mkdirSync(join(root, "state"), { recursive: true });
  db = openTestDb();
});

afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("startDaemonResources", () => {
  it("stop() waits for the startup process sweep and the sweep stops before reaping anything once stop begins", async () => {
    let finishScan!: (procs: SessionProcess[]) => void;
    const reapOne = vi.fn(async () => true);
    const sessionProcesses: SessionProcessReaper = {
      reapSession: async () => [],
      listEnded: () => new Promise((resolve) => (finishScan = resolve)),
      reapOne,
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", onUnhandled);
    try {
      const resources = startDaemonResources({
        db,
        paths: resolveHubPaths({ AGENT_HUB_HOME: root }, root),
        ledger: {} as SqliteLedger,
        worktrees: {} as WorktreeCleanup,
        sessionScope: createDaemonSessionScope({ ledgerFile: join(root, "state", "session-tmp.json"), env: {} }),
        sessionProcesses,
        runningTriggerIds: () => new Set(),
        processLedger: { size: 0 } as ProcessLedger,
        feishuPosts: { prunePosts: () => 0 },
        feishuOfflineInbox: { expire: () => [] },
        uploadsDir: join(root, "uploads"),
        sentFilesDir: join(root, "sent-files"),
        extraWorktreeRoots: () => [],
        log: () => {},
      });
      let stopped = false;
      const stopping = resources.stop().then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);

      finishScan([{ pid: 4321, sessionId: 9, tag: "s9:x", command: "node dev.js", cwd: "/work/wt", sessionPrivate: true }]);
      await stopping;
      expect(reapOne).not.toHaveBeenCalled();
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("W1: end-to-end startDaemonResources prunes stale git_branch decisions with zero scan errors when a non-git project coexists with a git repo", async () => {
    const emptyGitConfig = join(root, ".empty-gitconfig");
    writeFileSync(emptyGitConfig, "");
    const runGitCmd = (cwd: string, ...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
        { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: emptyGitConfig, GIT_CONFIG_SYSTEM: emptyGitConfig } },
      ).trim();

    const gitRepo = join(root, "project-git");
    const nonGitDir = join(root, "project-notes");
    mkdirSync(nonGitDir, { recursive: true });
    runGitCmd(root, "init", "-q", "-b", "main", gitRepo);
    writeFileSync(join(gitRepo, "README.md"), "init\n");
    runGitCmd(gitRepo, "add", "README.md");
    runGitCmd(gitRepo, "commit", "-q", "-m", "init");

    runGitCmd(gitRepo, "checkout", "-q", "-b", "hub/80-live");
    writeFileSync(join(gitRepo, "wip.txt"), "wip\n");
    runGitCmd(gitRepo, "add", "wip.txt");
    runGitCmd(gitRepo, "commit", "-q", "-m", "wip");
    runGitCmd(gitRepo, "checkout", "-q", "main");

    const dataHome = join(root, "hub-home");
    const paths = resolveHubPaths({ AGENT_HUB_HOME: dataHome }, dataHome);
    mkdirSync(paths.stateDir, { recursive: true });
    const nowMs = 1_760_000_000_000;
    const ledger = createLedger(db, {
      now: () => nowMs,
      initialSeq: 1,
      pmHomeRoot: paths.pmHomeDir,
      dataHome,
      worktreesDir: paths.worktreesDir,
      resolveFolder: createResolveFolder({ dataHome, userHome: root }),
    });
    const gitPm = ledger.createPm({ name: "GitPM", persona: "", folder: gitRepo });
    const nonGitPm = ledger.createPm({ name: "NotesPM", persona: "", folder: nonGitDir });
    const gitProjectId = gitPm.project!.id;
    const nonGitProjectId = nonGitPm.project!.id;

    const decisions = createResourceDecisionsStore(db, () => nowMs);
    decisions.keep("git_branch", `${gitProjectId}:hub/80-live`, "unmerged_ended_branch", nowMs - 1_000);
    decisions.keep("git_branch", `${gitProjectId}:hub/80-gone`, "unmerged_ended_branch", nowMs - 2_000);
    decisions.keep("git_branch", `${nonGitProjectId}:hub/legacy`, "unmerged_ended_branch", nowMs - 3_000);

    const logs: string[] = [];
    const resources = startDaemonResources({
      db,
      paths,
      ledger,
      worktrees: {
        runOnce: async () => [],
        scheduleReviewCleanup: () => {},
        inspectHeldWorktrees: async () => [],
        discardWorktree: async () => ({ removedBytes: 0 }),
        stop: async () => {},
      },
      sessionScope: createDaemonSessionScope({ ledgerFile: join(paths.stateDir, "session-tmp.json"), env: {} }),
      sessionProcesses: { reapSession: async () => [], listEnded: async () => [], reapOne: async () => false },
      runningTriggerIds: () => new Set(),
      processLedger: { size: 0 } as ProcessLedger,
      feishuPosts: { prunePosts: () => 0 },
      feishuOfflineInbox: { expire: () => [] },
      uploadsDir: paths.uploadsDir,
      sentFilesDir: paths.sentFilesDir,
      extraWorktreeRoots: () => [],
      log: (line) => logs.push(line),
    });
    try {
      const first = await resources.inspector.inspect({ refresh: true });
      const second = await resources.inspector.inspect({ refresh: true });

      expect(logs.filter((line) => line.includes("扫描受管分支失败") || line.includes("not a git repository"))).toEqual([]);
      expect(decisions.list().map((row) => `${row.kind}:${row.targetKey}`)).toEqual([`git_branch:${gitProjectId}:hub/80-live`]);
      expect(first.branches.map((b) => b.projectId)).toEqual([gitProjectId]);
      expect(second.held.map((h) => `${h.kind}:${h.targetKey}`)).toEqual([`git_branch:${gitProjectId}:hub/80-live`]);
    } finally {
      await resources.stop();
      ledger.close();
    }
  });
});
