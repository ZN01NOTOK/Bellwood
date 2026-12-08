import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkerHandoffNavSourceTarget } from "../../shared/ledger.ts";
import { isAncestorCommit, probeDiffNumstat, probeHandoffGitNav, probeUncommittedCount } from "./index.ts";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).trim();

function source(overrides: Partial<WorkerHandoffNavSourceTarget> = {}): WorkerHandoffNavSourceTarget {
  return {
    key: "impl",
    title: "实现",
    workerId: 1,
    branch: "hub/1-impl",
    worktreePath: null,
    baseCommit: null,
    recordedHead: null,
    prevVerifiedSha: null,
    isReviewStep: false,
    ...overrides,
  };
}

describe("probeHandoffGitNav and git range helpers", () => {
  let root: string;
  let repo: string;
  let baseSha: string;
  let c1Sha: string;
  let c2Sha: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-nav-git-")));
    repo = join(root, "repo");
    git(root, "init", "-b", "main", repo);
    writeFileSync(join(repo, "base.txt"), "hello\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
    baseSha = git(repo, "rev-parse", "HEAD");

    git(repo, "checkout", "-b", "hub/1-impl");
    writeFileSync(join(repo, "a.ts"), "1\n2\n3\n4\n");
    writeFileSync(join(repo, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    git(repo, "add", ".");
    git(repo, "commit", "-m", "commit 1");
    c1Sha = git(repo, "rev-parse", "HEAD");

    writeFileSync(join(repo, "b.ts"), "x\ny\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "commit 2");
    c2Sha = git(repo, "rev-parse", "HEAD");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("probeDiffNumstat supports explicit two-dot baseSha..headSha ranges and rejects unsafe refs", async () => {
    const stats = await probeDiffNumstat(repo, "", { range: { from: c1Sha, to: c2Sha } });
    expect(stats).toEqual([{ file: "b.ts", added: 2, deleted: 0 }]);
    expect(await probeDiffNumstat(repo, "", { range: { from: "--bad", to: c2Sha } })).toBeNull();
  });

  it("isAncestorCommit and probeUncommittedCount handle valid, diverged, and missing paths", async () => {
    expect(await isAncestorCommit(repo, baseSha, c2Sha)).toBe(true);
    expect(await isAncestorCommit(repo, c2Sha, baseSha)).toBe(false);
    expect(await isAncestorCommit(repo, "not-a-sha", c2Sha)).toBe(false);

    expect(await probeUncommittedCount(repo)).toBe(0);
    writeFileSync(join(repo, "dirty.txt"), "wip\n");
    expect(await probeUncommittedCount(repo)).toBe(1);
    expect(await probeUncommittedCount(join(root, "missing-wt"))).toBe(0);
  });

  it("computes branch scope for regular steps and initial reviews, including uncommitted count", async () => {
    writeFileSync(join(repo, "untracked.txt"), "draft\n");
    const nav = await probeHandoffGitNav(
      repo,
      source({
        branch: "hub/1-impl",
        worktreePath: repo,
        baseCommit: baseSha,
        isReviewStep: true,
        prevVerifiedSha: null,
      }),
    );
    expect(nav).toEqual({
      range: `${baseSha.slice(0, 8)}..${c2Sha.slice(0, 8)}`,
      scope: "branch",
      baseSha,
      headSha: c2Sha,
      files: [
        { file: "a.ts", added: 4, deleted: 0 },
        { file: "b.ts", added: 2, deleted: 0 },
        { file: "bin.dat", added: null, deleted: null },
      ],
      totalFiles: 3,
      totalAdded: 6,
      totalDeleted: 0,
      uncommittedCount: 1,
    });
  });

  it("uses since_last_review when prevVerifiedSha is a strict ancestor of headSha on a review step", async () => {
    const nav = await probeHandoffGitNav(
      repo,
      source({
        branch: "hub/1-impl",
        baseCommit: baseSha,
        isReviewStep: true,
        prevVerifiedSha: c1Sha.slice(0, 8),
      }),
    );
    expect(nav).toEqual({
      range: `${c1Sha.slice(0, 8)}..${c2Sha.slice(0, 8)}`,
      scope: "since_last_review",
      baseSha: c1Sha,
      headSha: c2Sha,
      branchBaseSha: baseSha,
      files: [{ file: "b.ts", added: 2, deleted: 0 }],
      totalFiles: 1,
      totalAdded: 2,
      totalDeleted: 0,
      uncommittedCount: 0,
    });
  });

  it("falls back to branch scope when prevVerifiedSha equals headSha or is no longer an ancestor after force-push", async () => {
    const sameCommit = await probeHandoffGitNav(
      repo,
      source({
        branch: "hub/1-impl",
        baseCommit: baseSha,
        isReviewStep: true,
        prevVerifiedSha: c2Sha.slice(0, 8),
      }),
    );
    expect(sameCommit?.scope).toBe("branch");
    expect(sameCommit?.baseSha).toBe(baseSha);

    git(repo, "checkout", "-B", "hub/1-impl", baseSha);
    writeFileSync(join(repo, "rewritten.ts"), "fresh\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "force pushed rewrite");
    const rewrittenSha = git(repo, "rev-parse", "HEAD");

    const afterForcePush = await probeHandoffGitNav(
      repo,
      source({
        branch: "hub/1-impl",
        baseCommit: baseSha,
        isReviewStep: true,
        prevVerifiedSha: c1Sha,
      }),
    );
    expect(afterForcePush?.scope).toBe("branch");
    expect(afterForcePush?.baseSha).toBe(baseSha);
    expect(afterForcePush?.headSha).toBe(rewrittenSha);
    expect(afterForcePush?.branchBaseSha).toBeUndefined();
    expect(afterForcePush?.files).toEqual([{ file: "rewritten.ts", added: 1, deleted: 0 }]);
  });

  it("returns null quietly for non-git dirs, missing branches, and aborted signals", async () => {
    expect(await probeHandoffGitNav(join(root, "missing"), source())).toBeNull();

    const nonGit = mkdtempSync(join(root, "nongit-"));
    expect(await probeHandoffGitNav(nonGit, source({ worktreePath: nonGit }))).toBeNull();

    const controller = new AbortController();
    controller.abort();
    expect(await probeHandoffGitNav(repo, source({ baseCommit: baseSha }), { signal: controller.signal })).toBeNull();
  });
});
