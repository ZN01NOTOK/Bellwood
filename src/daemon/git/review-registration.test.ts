import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addWorktree } from "./git.ts";

const hooks = vi.hoisted(() => ({ writing: undefined as (() => void) | undefined }));
vi.mock("node:child_process", async original => {
  const cp = await original<typeof import("node:child_process")>();
  return { ...cp, execFile: (file: string, args: string[], ...rest: unknown[]) => {
    if (args.includes("read-tree") && hooks.writing) {
      hooks.writing();
      args = [...args.slice(0, -1), "missing-review-object"];
    }
    return Reflect.apply(cp.execFile, cp, [file, args, ...rest]);
  } };
});

let root: string;
let repo: string;
let path: string;
let sha: string;
function git(...args: string[]) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
const registered = () => git("worktree", "list", "--porcelain").split("\n").filter(line => line.startsWith("worktree "));
const create = (signal?: AbortSignal) => addWorktree({ repoFolder: repo, worktreePath: path, base: sha, branch: null, freshReview: true, signal });

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "review-registration-")));
  repo = join(root, "repo");
  path = join(root, "review");
  mkdirSync(repo);
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "source"), "tracked");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "first");
  sha = git("rev-parse", "HEAD");
});
afterEach(() => {
  hooks.writing = undefined;
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("rolls back linked-only filter refusal twice without touching a regular Worker", async () => {
  const other = join(root, "other");
  await addWorktree({ repoFolder: repo, worktreePath: other, branch: "regular" });
  const before = registered();
  const config = join(root, "linked");
  git("config", "--file", config, "filter.demo.smudge", "cat");
  const key = "includeIf.gitdir:" + join(repo, ".git", "worktrees").replaceAll("\\", "/") + "/**.path";
  git("config", key, config.replaceAll("\\", "/"));
  for (const _ of [1, 2]) {
    await expect(create()).rejects.toThrow(/filter/);
    expect(registered()).toEqual(before);
    expect(existsSync(path)).toBe(false);
  }
  git("config", "--unset", key);
  await create();
  expect(readFileSync(join(path, "source"), "utf8")).toBe("tracked");
  expect(git("-C", other, "branch", "--show-current")).toBe("regular");
});

it("rolls back registration after a materialization error and permits a retry", async () => {
  hooks.writing = () => expect(registered()).toHaveLength(2);
  await expect(create()).rejects.toThrow(/read-tree/);
  expect(registered()).toHaveLength(1);
  expect(existsSync(path)).toBe(false);
  hooks.writing = undefined;
  await create();
  expect(registered()).toHaveLength(2);
});

it("unwinds cancellation after registration even with an aborted signal", async () => {
  const controller = new AbortController();
  hooks.writing = () => controller.abort();
  await expect(create(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(registered()).toHaveLength(1);
  expect(existsSync(path)).toBe(false);
});

it.each(["replaced", "extra"] as const)("preserves %s user content and fails closed on retry", async kind => {
  hooks.writing = () => {
    if (kind === "replaced") {
      renameSync(path, path + "-old");
      mkdirSync(path);
    }
    writeFileSync(join(path, "mine"), "keep");
  };
  await expect(create()).rejects.toThrow(/read-tree/);
  await expect(create()).rejects.toThrow(/归属/);
  expect(readFileSync(join(path, "mine"), "utf8")).toBe("keep");
  expect(existsSync(join(kind === "replaced" ? path + "-old" : path, ".git"))).toBe(true);
});
