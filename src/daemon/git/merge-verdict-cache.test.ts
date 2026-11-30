import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import { createMergeVerdictCache, GitError } from "./index.ts";

let root: string;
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

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-hub-merge-cache-")));
  emptyGitConfig = join(root, ".empty-gitconfig");
  writeFileSync(emptyGitConfig, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("createMergeVerdictCache", () => {
  it("MV1: snapshots a repo in minimal git calls, caches commit-keyed verdicts across rounds, invalidates when main moves, never caches errors, and bounds size", async () => {
    const repo = join(root, "repo");
    git(root, "init", "-q", "-b", "main", repo);
    writeFileSync(join(repo, "README.md"), "init\n");
    git(repo, "add", "README.md");
    git(repo, "commit", "-q", "-m", "init");
    const base = git(repo, "rev-parse", "HEAD");

    for (let i = 1; i <= 4; i++) {
      git(repo, "checkout", "-q", "-b", `hub/${i}-feat`);
      writeFileSync(join(repo, `f${i}.txt`), `content-${i}\n`);
      git(repo, "add", `f${i}.txt`);
      git(repo, "commit", "-q", "-m", `feat ${i}`);
      git(repo, "checkout", "-q", "main");
    }
    // Advance main so squash-merge detection runs full diff-tree / merge-tree checks on cache miss.
    writeFileSync(join(repo, "main-only.txt"), "main\n");
    git(repo, "add", "main-only.txt");
    git(repo, "commit", "-q", "-m", "main move");

    const plainDir = join(root, "plain");
    mkdirSync(plainDir, { recursive: true });

    const realGit = resolveRealGit();
    const callLog = join(root, "calls.log");
    const failDiffTreeFlag = join(root, "fail-diff-tree.flag");
    const binDir = join(root, "spy-bin");
    if (process.platform === "win32") {
      writeExecutableNodeScript(
        join(binDir, "git"),
        `
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callLog)}, args.join("\\0") + "\\0\\0");
if (fs.existsSync(${JSON.stringify(failDiffTreeFlag)}) && args.includes("diff-tree")) {
  process.stderr.write("transient failure\\n");
  process.exit(2);
}
const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit", windowsHide: true });
process.exit(res.status ?? 1);
`,
      );
    } else {
      mkdirSync(binDir);
      vi.stubEnv("MV1_CALL_LOG", callLog);
      vi.stubEnv("MV1_FAIL_DIFF_TREE", failDiffTreeFlag);
      vi.stubEnv("MV1_REAL_GIT", realGit);
      writeFileSync(join(binDir, "git"), `#!/bin/sh
printf '%s\\0' "$@" '' >> "$MV1_CALL_LOG"
if [ -f "$MV1_FAIL_DIFF_TREE" ]; then
  for arg do
    if [ "$arg" = diff-tree ]; then
      echo 'transient failure' >&2
      exit 2
    fi
  done
fi
exec "$MV1_REAL_GIT" "$@"
`, { mode: 0o755 });
    }
    vi.stubEnv("PATH", `${binDir}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? process.env.Path ?? ""}`);

    const cache = createMergeVerdictCache({ max: 2 });

    // Plain non-git folder throws GitError("not_a_repo").
    const nonGitErr = await cache.snapshotRepo(plainDir).catch((e) => e);
    expect(nonGitErr).toBeInstanceOf(GitError);
    expect(nonGitErr.kind).toBe("not_a_repo");

    // Failed verdict must never be cached.
    writeFileSync(failDiffTreeFlag, "1");
    const snapFail = await cache.snapshotRepo(repo);
    await expect(cache.resolveBranchVerdict(snapFail, "hub/1-feat", base)).rejects.toThrow(GitError);
    rmSync(failDiffTreeFlag);

    // Round 1 populates cache for hub/1-feat and hub/2-feat.
    const snap1 = await cache.snapshotRepo(repo);
    expect(await cache.resolveBranchVerdict(snap1, "hub/1-feat", base)).toEqual({ merged: false, squashMerged: false });
    expect(await cache.resolveBranchVerdict(snap1, "hub/2-feat", base)).toEqual({ merged: false, squashMerged: false });
    const tip1 = snap1.branchCommits.get("hub/1-feat")!;
    expect(await cache.isCommitMerged(snap1, tip1)).toBe(false);

    // Round 2 with unchanged refs hits cache with ZERO merge-base/diff-tree/log/check-attr/merge-tree calls.
    writeFileSync(callLog, "");
    const snap2 = await cache.snapshotRepo(repo);
    expect(await cache.resolveBranchVerdict(snap2, "hub/1-feat", base)).toEqual({ merged: false, squashMerged: false });
    expect(await cache.resolveBranchVerdict(snap2, "hub/2-feat", base)).toEqual({ merged: false, squashMerged: false });
    expect(await cache.isCommitMerged(snap2, snap2.targetCommits[0]!)).toBe(true);
    const round2Calls = readFileSync(callLog, "utf8")
      .split("\0\0")
      .filter(Boolean)
      .map((call) => call.split("\0"));
    const heavySubcommands = new Set(["merge-base", "diff-tree", "log", "check-attr", "merge-tree"]);
    expect(round2Calls.filter((argv) => argv.some((arg) => heavySubcommands.has(arg)))).toEqual([]);
    expect(round2Calls.length).toBeLessThanOrEqual(2);

    // Advancing main via squash merge changes targetsKey and immediately invalidates cache.
    git(repo, "merge", "-q", "--squash", "hub/1-feat");
    git(repo, "commit", "-q", "-m", "squash hub/1-feat");
    const snap3 = await cache.snapshotRepo(repo);
    expect(snap3.targetsKey).not.toBe(snap2.targetsKey);
    expect(await cache.resolveBranchVerdict(snap3, "hub/1-feat", base)).toEqual({ merged: true, squashMerged: true });

    // Bounded LRU respects max = 2.
    await cache.resolveBranchVerdict(snap3, "hub/2-feat", base);
    await cache.resolveBranchVerdict(snap3, "hub/3-feat", base);
    await cache.resolveBranchVerdict(snap3, "hub/4-feat", base);
    expect(cache.size).toBeLessThanOrEqual(2);
  });
});
