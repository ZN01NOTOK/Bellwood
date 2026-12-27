import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MAX_WORKSPACE_FILES, WORKTREE_INSPECTION_MAX_BYTES } from "../../shared/limits.ts";
import { workerOpsFixture } from "../ledger/test-helpers.ts";
import * as gitModule from "./git.ts";
import { createRepoLock } from "./repo-lock.ts";
import { inspectManagedWorktree, type WorktreeSnapshot } from "./worktree-identity.ts";
import { parseWorktreeStatus } from "./worktree-status.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["--no-optional-locks", "-c", "user.name=test", "-c", "user.email=test@example.org",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trimEnd();
}

async function create() {
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  const f = workerOpsFixture();
  onTestFinished(f.close);
  const main = f.folder;
  git(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, ".gitignore"), "ignored\n");
  writeFileSync(join(main, "tracked"), "base\n");
  writeFileSync(join(main, "deleted"), "deleted\n");
  writeFileSync(join(main, "original"), "renamed\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "initial");
  const w = f.ledger.hubCall(f.pm.sessionId, "worker.start", { title: "Task", task: "Work" }, {
    workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false },
  }).data.worker;
  const owner = { workerId: w.id, pmId: f.pm.pm.id, projectId: f.project.id };
  const path = w.worktreePath!, branch = w.branch!;
  const deps = { db: f.db, worktreesDir: join(f.root, "state", "worktrees"), repoLock: createRepoLock() };
  const added = await gitModule.addWorktree({ repoFolder: main, worktreePath: path, branch });
  const capture = (result = added) => inspectManagedWorktree(deps, owner, { kind: "create", added: result });
  return { ...f, main, path, branch, owner, deps, added, capture };
}

async function repository() {
  const f = await create();
  const captured = await f.capture();
  expect(captured.state).toBe("captured");
  if (captured.state !== "captured") throw new Error(JSON.stringify(captured));
  const base = f.added.baseCommit;
  f.ledger.onWorktreeCreated(f.owner.workerId, base);
  const identity = JSON.parse(JSON.stringify(captured.identity)) as typeof captured.identity;
  const registration = { workerId: f.owner.workerId, revision: 4, identity };
  const request = { revision: registration.revision, readRegistration: () => registration };
  const check = () => inspectManagedWorktree(f.deps, f.owner, { kind: "freeze", ...request });
  const freeze = async () => {
    const result = await check();
    expect(result.state).toBe("verified");
    if (result.state !== "verified") throw new Error(JSON.stringify(result));
    return result.snapshot;
  };
  const recheck = (snapshot: WorktreeSnapshot) => inspectManagedWorktree(f.deps, f.owner, { kind: "recheck", ...request, snapshot });
  return { ...f, registration, request, check, freeze, recheck, base, identity, admin: identity.admin };
}

it.each(["darwin", "win32"])("rejects unverified platform %s before probing", async platform => {
  const f = await create();
  const original = process.platform;
  try {
    Object.defineProperty(process, "platform", { value: platform });
    expect(await f.capture()).toEqual({ state: "unknown", reason: "platform" });
  } finally {
    Object.defineProperty(process, "platform", { value: original });
  }
});

it("requires unique matching branch headers and keeps header-like rename sources in the records", () => {
  const oid = "# branch.oid a\0", branch = "# branch.head b\0";
  const rename = "2 R. N... 100644 100644 100644 a a R100 new\0";
  const parse = (raw: string) => parseWorktreeStatus(raw, "b", "a");
  const records = rename + "# branch.head other\0? # stash 1\0";
  expect(parse(branch + "# stash 1\0" + oid + records)).toMatchObject({ records, staged: 1, untracked: 1 });
  for (const headers of [oid, branch, oid + oid + branch, oid + branch + branch, oid + "# branch.head c\0", "# branch.oid d\0" + branch]) {
    expect(() => parse(headers + records)).toThrow();
  }
  for (const tail of [rename, rename + "dir/\0", "? dir/\0", "? file\0# branch.head b\0"]) {
    expect(() => parse(oid + branch + tail)).toThrow();
  }
});

describe.runIf(process.platform === "linux")("managed status", () => {
  it("keeps a saved stash out of the snapshot when stash display is enabled", async () => {
    const f = await repository();
    writeFileSync(join(f.path, "tracked"), "saved");
    git(f.path, "stash", "push", "-q");
    const snapshot = await f.freeze();
    git(f.path, "config", "status.showStash", "true");
    const scene = () => ({
      status: git(f.path, "status", "--porcelain=v2", "-z", "--branch"),
      stash: git(f.path, "rev-parse", "refs/stash"), index: readFileSync(join(f.admin, "index")),
      file: readFileSync(join(f.path, "tracked")),
    });
    const before = scene();
    expect(before.status).toContain("# stash 1\0");
    expect(await f.recheck(snapshot)).toEqual({ state: "verified", snapshot });
    expect(scene()).toEqual(before);
  });

  it("refuses an aggregate untracked checkout without changing either index", async () => {
    const f = await repository();
    const dir = join(f.path, "nested");
    git(f.path, "init", "-q", dir);
    writeFileSync(join(dir, "file"), "staged");
    git(dir, "add", "file");
    writeFileSync(join(dir, "file"), "dirty");
    const scene = () => ({
      status: git(f.path, "status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored=matching"),
      index: readFileSync(join(f.admin, "index")), nested: readFileSync(join(dir, ".git", "index")),
      file: readFileSync(join(dir, "file")),
    });
    const before = scene();
    expect(before.status).toBe("? nested/\0");
    expect(await f.check()).toEqual({ state: "unknown", reason: "status" });
    expect(scene()).toEqual(before);
  });

  it.each(["untracked", "ignored"])("rejects a directory replacing an %s file before the next probe", async name => {
    const f = await repository();
    const file = join(f.path, name);
    writeFileSync(file, "original");
    const run = gitModule.runGitBackground;
    let statuses = 0;
    vi.spyOn(gitModule, "runGitBackground").mockImplementation(async (folder, args, options) => {
      const result = await run(folder, args, options);
      if (args.includes("status") && ++statuses === 1) {
        renameSync(file, join(f.root, "saved"));
        mkdirSync(file);
      }
      return result;
    });
    expect(await f.check()).toEqual({ state: "unknown", reason: "status" });
    expect(statuses).toBe(1);
  });

  it.each([
    ["branch", "--set-upstream-to=main"],
    ["config", "status.renames", "false"],
    ["config", "status.renameLimit", "1"],
    ["config", "diff.orderFile", "missing"],
  ])("preserves the snapshot across git %s %s", async (...args) => {
    const f = await repository();
    const sources = ["# stash 1", "# branch.head other"];
    for (const name of sources) writeFileSync(join(f.path, name), (name + "\n").repeat(5));
    git(f.path, "add", ".");
    git(f.path, "commit", "-qm", "header-like paths");
    for (const name of sources) {
      git(f.path, "mv", name, name + " new");
      writeFileSync(join(f.path, name + " new"), (name + "\n").repeat(4));
    }
    git(f.path, "add", ".");
    const snapshot = await f.freeze();
    expect(snapshot.status.staged).toBe(2);
    git(f.path, ...args);
    expect(await f.recheck(snapshot)).toEqual({ state: "verified", snapshot });
  });
});

describe.runIf(process.platform === "linux")("managed worktree", () => {
  it("counts an ignored dependency directory once and still checks individual ignored and untracked files", async () => {
    const f = await repository();
    const modules = join(f.path, "node_modules");
    const deep = join(f.path, "mixed", "src", "deep");
    mkdirSync(join(modules, "pkg"), { recursive: true });
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(f.path, ".gitignore"), "ignored\nnode_modules/\nmixed/*\n!mixed/src/\n");
    git(f.path, "commit", "-qam", "ignore dependencies");
    const files = ["node_modules/pkg/a", "node_modules/pkg/b", "ignored", "mixed/cache", "mixed/src/deep/code"];
    for (const file of files) writeFileSync(join(f.path, file), "one");
    const original = await f.freeze();
    expect(original.status).toMatchObject({ ignored: 3, untracked: 1, staged: 0, unstaged: 0 });
    expect((await f.recheck(original)).state).toBe("verified");
    expect(files.map(file => readFileSync(join(f.path, file), "utf8"))).toEqual(files.map(() => "one"));
    for (const file of files.slice(2)) {
      const before = await f.freeze();
      writeFileSync(join(f.path, file), "two");
      expect((await f.recheck(before)).state).toBe("unknown");
    }
    const before = await f.freeze();
    renameSync(modules, join(f.root, "saved"));
    cpSync(join(f.root, "saved"), modules, { recursive: true });
    expect((await f.recheck(before)).state).toBe("unknown");
  });

  it.each(["link", "parent", "replaced"])("refuses a concurrent change to an ignored directory: %s", async change => {
    const f = await repository();
    const parent = join(f.path, "nested");
    const dir = join(parent, "ignored");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "file"), "dependency");
    const run = gitModule.runGitBackground;
    let statuses = 0;
    vi.spyOn(gitModule, "runGitBackground").mockImplementation(async (folder, args, options) => {
      const result = await run(folder, args, options);
      if (args.includes("status") && ++statuses === (change === "replaced" ? 2 : 1)) {
        const target = change === "parent" ? parent : dir;
        const saved = join(f.root, "saved");
        renameSync(target, saved);
        if (change === "replaced") cpSync(saved, target, { recursive: true });
        else symlinkSync(saved, target);
      }
      return result;
    });
    expect((await f.check()).state).toBe("unknown");
    expect(statuses).toBe(change === "replaced" ? 2 : 1);
  });

  it("rejects excess status records even when the final entry is complete", () => {
    const raw = "# branch.oid a\0# branch.head b\0" + "? untracked\0".repeat(MAX_WORKSPACE_FILES);
    expect(() => parseWorktreeStatus(raw, "b", "a")).toThrow("Too many status records");
  });

  it("recognizes normal commits and subsequent edits after worker end and preserves the entire scene", async () => {
    const f = await repository();
    const { path, admin, branch, base } = f;
    const index = join(admin, "index");
    const initial = readFileSync(index);
    const tracked = join(path, "tracked");
    writeFileSync(tracked, "commit\n");
    git(path, "add", "tracked");
    git(path, "commit", "-qm", "next");
    const head = git(path, "rev-parse", "HEAD");
    expect(head).not.toBe(base);
    writeFileSync(tracked, "staged\n");
    git(path, "add", "tracked");
    git(path, "mv", "original", "renamed name");
    unlinkSync(join(path, "deleted"));
    writeFileSync(tracked, "unstaged\n");
    symlinkSync("tracked", join(path, "link"));
    const binary = Buffer.from([0, 255, 1, 2]);
    for (const name of ["新增 文档", "ignored", "case", "Case"]) writeFileSync(join(path, name), binary);
    f.hub("worker.end", { workerId: f.owner.workerId });
    const scene = () => ({
      branch: git(path, "symbolic-ref", "HEAD"), head: git(path, "rev-parse", "HEAD"), index: readFileSync(index),
      entries: git(path, "ls-files", "--stage", "-z"), diff: git(path, "diff", "--binary"),
      staged: git(path, "diff", "--cached", "--binary"),
      status: git(path, "status", "--porcelain=v2", "-z", "--untracked-files=all"),
      files: ["tracked", "新增 文档", "ignored", "renamed name", "case", "Case"].map(name => readFileSync(join(path, name))),
    });
    const before = scene();
    expect(before.index).not.toEqual(initial);
    vi.stubEnv("GIT_DIR", join(f.main, ".git"));
    vi.stubEnv("GIT_INDEX_FILE", join(f.main, ".git", "index"));
    const snapshot = await f.freeze();
    expect(snapshot).toMatchObject({
      identity: { base, path }, branch, head,
      status: { staged: 2, unstaged: 2, untracked: 4, ignored: 1, inProgress: false },
    });
    expect(await f.recheck(JSON.parse(JSON.stringify(snapshot)))).toEqual({ state: "verified", snapshot });
    vi.unstubAllEnvs();
    expect(scene()).toEqual(before);
  });

  it("cannot bootstrap an existing tree, a stale base or a missing creation record", async () => {
    const f = await create();
    const existing = await gitModule.addWorktree({ repoFolder: f.main, worktreePath: f.path, branch: f.branch });
    expect(existing.created).toBe(false);
    expect((await f.capture(existing)).state).toBe("unknown");
    git(f.path, "commit", "--allow-empty", "-qm", "unexpected");
    expect((await f.capture()).state).toBe("unknown");
    f.ledger.onWorktreeCreated(f.owner.workerId, f.added.baseCommit);
    expect((await f.capture({ created: true, baseCommit: git(f.path, "rev-parse", "HEAD") })).state).toBe("unknown");
    expect(await inspectManagedWorktree(f.deps, f.owner, {
      kind: "freeze", revision: 1, readRegistration: () => null,
    })).toEqual({ state: "unknown", reason: "registration" });
  });

  it("rejects a copied tree even with the original gitfile and Git registration", async () => {
    const f = await repository();
    const snapshot = await f.freeze();
    renameSync(f.path, f.path + "-saved");
    cpSync(f.path + "-saved", f.path, { recursive: true });
    renameSync(join(f.path + "-saved", ".git"), join(f.path, ".git"));
    expect(git(f.path, "rev-parse", "HEAD")).toBe(f.base);
    expect(await gitModule.inspectWorktreeLink(f.path)).toBe("linked");
    expect((await f.check()).state).toBe("unknown");
    expect((await f.recheck(snapshot)).state).toBe("unknown");
  });

  it("isolates a sibling worktree and rejects redirection to its Git directory", async () => {
    const f = await repository();
    const before = await f.freeze();
    const sibling = join(f.root, "sibling");
    git(f.main, "worktree", "add", "-qb", "sibling", sibling);
    git(sibling, "commit", "--allow-empty", "-qm", "unrelated");
    const tip = git(sibling, "rev-parse", "HEAD");
    expect((await f.recheck(before)).state).toBe("verified");
    copyFileSync(join(sibling, ".git"), join(f.path, ".git"));
    expect(git(f.path, "rev-parse", "HEAD")).toBe(tip);
    expect((await f.check()).state).toBe("unknown");
    expect(git(sibling, "rev-parse", "HEAD")).toBe(tip);
  });

  it("bounds isolated Git output without changing ordinary probes", async () => {
    const f = await repository();
    const file = join(f.root, "large");
    const args = ["config", "--file", file, "--get", "test.value"];
    writeFileSync(file, "[test]\nvalue=" + "x".repeat(WORKTREE_INSPECTION_MAX_BYTES));
    await expect(gitModule.runGitBackground(f.path, args, { isolated: true })).rejects.toThrow();
    expect((await gitModule.runGitBackground(f.path, args)).stdout.length).toBe(WORKTREE_INSPECTION_MAX_BYTES + 1);
  });

  it("follows only reconciled branch renames and freezes the branch at handoff", async () => {
    const f = await repository();
    const before = await f.freeze();
    git(f.path, "branch", "-m", "renamed");
    expect((await f.check()).state).toBe("unknown");
    await f.ledger.reconcileWorkerGraph?.(f.owner.workerId);
    expect((await f.freeze()).branch).toBe("renamed");
    expect((await f.recheck(before)).state).toBe("unknown");
    git(f.path, "switch", "--detach", "-q");
    expect((await f.check()).state).toBe("unknown");
  });

  it("rejects stale owners, revisions, evidence versions and readonly workers", async () => {
    const f = await repository();
    for (const key of ["workerId", "pmId", "projectId"] as const) {
      const owner = { ...f.owner, [key]: f.owner[key] + 1 };
      expect((await inspectManagedWorktree(f.deps, owner, { kind: "freeze", ...f.request })).state).toBe("unknown");
    }
    f.registration.workerId++;
    expect((await f.check()).state).toBe("unknown");
    f.registration.workerId--;
    f.identity.version--;
    expect((await f.check()).state).toBe("unknown");
    f.identity.version++;
    const snapshot = await f.freeze();
    f.registration.revision++;
    expect((await f.recheck(snapshot)).state).toBe("unknown");
    f.request.revision++;
    expect((await f.recheck(snapshot)).state).toBe("unknown");
    expect((await f.freeze()).revision).toBe(f.request.revision);
    f.db.exec("UPDATE workers SET readonly=1");
    expect((await f.check()).state).toBe("unknown");
  });

  it("pins HEAD, index, file state and operation markers even when counts do not change", async () => {
    const f = await repository();
    const dirty = join(f.path, "tracked");
    writeFileSync(dirty, "edited\n");
    const original = await f.freeze();
    writeFileSync(dirty, "second\n");
    expect((await f.recheck(original)).state).toBe("unknown");
    const edited = await f.freeze();
    const index = join(f.admin, "index");
    copyFileSync(index, index + ".copy");
    renameSync(index + ".copy", index);
    expect((await f.recheck(edited)).state).toBe("unknown");
    const next = await f.freeze();
    git(f.path, "update-ref", "HEAD", git(f.path, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "advance"));
    expect((await f.recheck(next)).state).toBe("unknown");
    const advanced = await f.freeze();
    writeFileSync(join(f.admin, "MERGE_HEAD"), f.base + "\n");
    expect((await f.recheck(advanced)).state).toBe("unknown");
    expect((await f.freeze()).status.inProgress).toBe(true);
  });

  it("rejects another repository, a locked registration and invalid reverse pointers", async () => {
    const f = await repository();
    git(f.main, "worktree", "lock", f.path);
    expect((await f.check()).state).toBe("unknown");
    git(f.main, "worktree", "unlock", f.path);
    const lock = join(f.admin, "index.lock");
    writeFileSync(lock, "");
    expect((await f.check()).state).toBe("unknown");
    unlinkSync(lock);
    const other = join(f.root, "second");
    git(f.main, "init", "-q", other);
    f.db.run("UPDATE project_folders SET path=? WHERE project_id=? AND is_main=1", other, f.owner.projectId);
    expect((await f.check()).state).toBe("unknown");
    f.db.run("UPDATE project_folders SET path=? WHERE project_id=? AND is_main=1", f.main, f.owner.projectId);
    await f.freeze();
    writeFileSync(join(f.admin, "gitdir"), join(f.main, ".git"));
    expect((await f.check()).state).toBe("unknown");
  });

  it("rejects unregistered roots, linked gitfiles and links to the main tree", async () => {
    const f = await repository();
    const other = { ...f.deps, worktreesDir: join(f.root, "other") };
    expect((await inspectManagedWorktree(other, f.owner, { kind: "freeze", ...f.request })).state).toBe("unknown");
    const extra = { ...other, extraWorktreeRoots: () => [f.deps.worktreesDir] };
    expect((await inspectManagedWorktree(extra, f.owner, { kind: "freeze", ...f.request })).state).toBe("verified");
    const file = join(f.path, ".git");
    renameSync(file, file + "-saved");
    symlinkSync(file + "-saved", file);
    expect((await f.check()).state).toBe("unknown");
    renameSync(f.path, f.path + "-saved");
    symlinkSync(f.main, f.path);
    expect((await f.check()).state).toBe("unknown");
  });

  it("refuses a split index before Git freshens the shared index", async () => {
    const f = await repository();
    git(f.path, "update-index", "--split-index");
    const file = join(f.admin, readdirSync(f.admin).find(name => name.startsWith("sharedindex."))!);
    const stamp = () => statSync(file, { bigint: true }).mtimeNs;
    const before = stamp();
    expect((await f.check()).state).toBe("unknown");
    expect(stamp()).toBe(before);
  });

  it("refuses gitlinks and indirect configuration before running status", async () => {
    const f = await repository();
    const probe = vi.spyOn(gitModule, "runGitBackground");
    const statusCalls = () => probe.mock.calls.filter(([, args]) => args.includes("status")).length;
    await f.freeze();
    expect(statusCalls()).toBeGreaterThan(0);
    probe.mockClear();
    git(f.path, "config", "include.path", join(f.root, "other-config"));
    expect(await f.check()).toEqual({ state: "unknown", reason: "status" });
    git(f.path, "config", "--unset", "include.path");
    git(f.path, "update-index", "--add", "--cacheinfo", "160000," + f.base + ",sub");
    expect(await f.check()).toEqual({ state: "unknown", reason: "status" });
    expect(statusCalls()).toBe(0);
  });

  it("does not execute fsmonitor or clean filters", async () => {
    const f = await repository();
    const monitor = join(f.path, "monitor");
    const filter = join(f.path, "filter");
    git(f.path, "config", "core.fsmonitor", "echo monitor > monitor; echo token");
    writeFileSync(join(f.path, ".gitattributes"), "tracked filter=probe\n");
    writeFileSync(join(f.path, "tracked"), "dirty\n");
    await f.freeze();
    git(f.path, "config", "filter.probe.clean", "echo filter > filter");
    expect(await f.check()).toEqual({ state: "unknown", reason: "status" });
    expect(existsSync(monitor)).toBe(false);
    expect(existsSync(filter)).toBe(false);
    git(f.path, "status", "--porcelain=v2");
    git(f.path, "hash-object", "--path=tracked", "tracked");
    expect(existsSync(monitor)).toBe(true);
    expect(existsSync(filter)).toBe(true);
  });

  it("rejects aborted checks, partial output and revision changes while waiting for the repository lock", async () => {
    const f = await repository();
    const stopped = { ...f.deps, signal: AbortSignal.abort() };
    expect((await inspectManagedWorktree(stopped, f.owner, { kind: "freeze", ...f.request })).state).toBe("unknown");
    expect(() => parseWorktreeStatus("# branch.oid a\0# branch.head b\0? partial", "b", "a")).toThrow();
    let release!: () => void;
    const holding = f.deps.repoLock.run(f.main, () => new Promise<void>(resolve => { release = resolve; }));
    const pending = f.check();
    f.registration.revision++;
    release();
    await holding;
    expect(await pending).toEqual({ state: "unknown", reason: "changed" });
  });

  it.each(["revision", "branch", "head", "index", "status", "lock", "tree"])("detects a concurrent change to %s", async change => {
    const f = await repository();
    const run = gitModule.runGitBackground;
    let injected = false;
    vi.spyOn(gitModule, "runGitBackground").mockImplementation(async (folder, args, options) => {
      const result = await run(folder, args, options);
      if (!injected && args.includes("status")) {
        injected = true;
        if (change === "revision") f.registration.revision++;
        if (change === "branch") f.db.exec("UPDATE workers SET branch='other'");
        if (change === "head") git(f.path, "commit", "--allow-empty", "-qm", "race");
        if (change === "index") git(f.path, "update-index", "--assume-unchanged", "tracked");
        if (change === "status") writeFileSync(join(f.path, "late"), "race");
        if (change === "lock") writeFileSync(join(f.admin, "index.lock"), "");
        if (change === "tree") {
          renameSync(f.path, f.path + "-saved");
          cpSync(f.path + "-saved", f.path, { recursive: true });
        }
      }
      return result;
    });
    expect((await f.check()).state).toBe("unknown");
    expect(injected).toBe(true);
  });
});
