import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SessionId, WorkerId } from "../../shared/domain.ts";
import { BRANCH_MERGED_RETENTION_MS, PM_ARCHIVE_RETENTION_MS, WORKTREE_RETENTION_MS } from "../../shared/limits.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import { addWorktree } from "../git/index.ts";
import { createResolveFolder } from "../ledger/files.ts";
import { createLedger, type SqliteLedger } from "../ledger/index.ts";
import { insertSeedGraph } from "../ledger/task-graph-fixture.ts";
import { createSessionTmpStore, shortOsTmpRoot } from "../session-tmp.ts";
import { openTestDb } from "../store/test-helpers.ts";
import type { Db } from "../store/index.ts";
import { createWorktreeCleanup } from "../worktree-cleanup.ts";
import { createBranchCleanup } from "./branch-cleanup.ts";
import { createResourceDecisionsStore } from "./decisions.ts";
import { createResourceInspector } from "./inspector.ts";

let db: Db;
let root: string;
let repo: string;
let worktreesDir: string;
let extraRoot: string;
let now: number;
let ledger: SqliteLedger;
let pm: { id: number; sessionId: SessionId };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: join(root, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function createProject(name: string, folder = repo) {
  const created = ledger.createPm({ name, persona: "", folder });
  insertSeedGraph(db, created.sessionId, { title: "Old", steps: [{ key: "a", title: "A" }] });
  db.run("UPDATE task_graph_steps SET status = 'done'");
  db.run("UPDATE task_graphs SET status = 'completed', completed_at = ?", now);
  return { id: created.pm.id, sessionId: created.sessionId };
}

beforeEach(() => {
  db = openTestDb();
  root = realpathSync.native(mkdtempSync(join(shortOsTmpRoot(), "ah-gwt-")));
  writeFileSync(join(root, ".gitconfig"), "");
  const dataHome = join(root, ".agent-hub");
  worktreesDir = join(dataHome, "worktrees");
  extraRoot = join(root, "disk", "wt");
  repo = join(root, "repo");
  for (const dir of [worktreesDir, extraRoot, repo]) mkdirSync(dir, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "ignored/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  now = Date.parse("2026-12-23T00:00:00Z");
  ledger = createLedger(db, {
    now: () => now, pmHomeRoot: join(dataHome, "pm-home"), dataHome, worktreesDir,
    extraWorktreeRoots: () => [extraRoot], osSandboxed: () => true,
    resolveFolder: createResolveFolder({ dataHome, userHome: root, worktreeRoots: () => [extraRoot] }),
  });
  pm = createProject("One");
});

afterEach(() => {
  ledger.close();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

interface Kind {
  graph?: boolean;
  detached?: boolean;
  review?: boolean;
  at?: string;
  owner?: typeof pm;
}

/** An ended Worker with a clean checkout that holds only one ignored file. */
async function ended({ graph = false, review = false, detached = review, at, owner = pm }: Kind = {}) {
  const started = ledger.hubCall(owner.sessionId, "worker.start", { title: "Job", task: "Run" }, {
    workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false },
  }).data.worker;
  const id = started.id;
  const path = at ?? started.worktreePath!;
  const branch = detached ? null : started.branch!;
  db.run("UPDATE workers SET worktree_path = ?, branch = ?, readonly = ?, review_json = ? WHERE id = ?", path, branch, Number(detached), review ? JSON.stringify({ branch: "main", snapshot: null }) : null, id);
  if (review && !graph) db.run("INSERT INTO worker_review_requests(worker_id, preflight_json) VALUES(?, '{}')", id);
  if (!existsSync(path)) {
    const { baseCommit } = await addWorktree({ repoFolder: repo, worktreePath: path, branch });
    ledger.onWorktreeCreated(id, baseCommit);
    mkdirSync(join(path, "ignored"));
    writeFileSync(join(path, "ignored", "notes.txt"), `only copy ${id}`);
  }
  if (graph) {
    db.run(`UPDATE task_graph_steps SET worker_ids_json = json_insert(worker_ids_json, '$[#]', ?)
      WHERE graph_id IN (SELECT id FROM task_graphs WHERE pm_id = ?)`, id, owner.id);
  }
  ledger.hubCall(owner.sessionId, "worker.end", { workerId: id });
  return { id, path, branch, projectId: started.projectId };
}

const notes = (path: string) => readFileSync(join(path, "ignored", "notes.txt"), "utf8");
const cleaner = () => createWorktreeCleanup({ ledger, worktreesDir, extraWorktreeRoots: () => [extraRoot], log: () => {}, now: () => now });
const branches = () => createBranchCleanup({ ledger: ledger.branchOwners, log: () => {}, now: () => now });
const reasons = async () => new Map((await cleaner().inspectHeldWorktrees()).map((item) => [item.workerId as WorkerId, item.reason]));

it("never removes a directory a graph used, while the same kinds from independent Workers go in the same round", async () => {
  const kinds: Kind[] = [{}, { detached: true }, { review: true }];
  const kept = [];
  const removed = [];
  for (const kind of kinds) {
    kept.push(await ended({ ...kind, graph: true }));
    removed.push(await ended(kind));
  }
  const orphan = await ended({ graph: true });
  rmSync(join(orphan.path, ".git"));
  // The earliest Worker of a shared directory is not in the graph; the later one is.
  const first = await ended();
  await ended({ graph: true, at: first.path });
  git(repo, "worktree", "prune");
  now += WORKTREE_RETENTION_MS * 30;

  const heads = kept.map(({ path }) => git(path, "rev-parse", "HEAD"));
  const cleanup = cleaner();
  expect(new Set(await cleanup.runOnce())).toEqual(new Set(removed.map(({ id }) => id)));
  for (const { path } of removed) expect(existsSync(path)).toBe(false);
  for (const { id, path } of [...kept, orphan, first]) expect(notes(path)).toBe(`only copy ${id}`);
  expect(kept.map(({ path }) => git(path, "rev-parse", "HEAD"))).toEqual(heads);
  const held = await reasons();
  for (const { id } of [...kept, orphan, first]) expect(held.get(id), `Worker ${id}`).toBe("graph_history");

  const [chosen, other] = kept;
  await cleanup.discardWorktree(chosen!.id, { deleteBranch: true });
  expect(existsSync(chosen!.path)).toBe(false);
  expect(git(repo, "branch", "--list", chosen!.branch!)).toBe("");
  expect(notes(other!.path)).toBe(`only copy ${other!.id}`);
});

it("protects the same directory under another spelling and refuses to delete something that replaced it", async () => {
  const owned = await ended({ graph: true });
  // The extra root now reaches the managed one through a link, so an independent Worker records another spelling.
  rmSync(extraRoot, { recursive: true });
  symlinkSync(worktreesDir, extraRoot, "junction");
  const alias = await ended({ at: join(extraRoot, owned.path.slice(worktreesDir.length + 1)) });
  now += WORKTREE_RETENTION_MS * 2;
  expect(await cleaner().runOnce()).toEqual([]);
  expect(notes(alias.path)).toBe(`only copy ${owned.id}`);

  const replaced = await ended({ graph: true });
  git(repo, "worktree", "remove", "--force", replaced.path);
  git(root, "clone", "-q", repo, replaced.path);
  const linked = await ended({ graph: true });
  const elsewhere = join(root, "elsewhere");
  cpSync(linked.path, elsewhere, { recursive: true });
  git(repo, "worktree", "remove", "--force", linked.path);
  symlinkSync(elsewhere, linked.path, "junction");

  const held = await reasons();
  expect([held.get(replaced.id), held.get(linked.id)]).toEqual(["unverified_path", "unverified_path"]);
  for (const { id } of [replaced, linked]) await expect(cleaner().discardWorktree(id)).rejects.toThrow(/Check it yourself|outside managed roots/);
  expect(existsSync(join(replaced.path, ".git", "HEAD"))).toBe(true);
  expect(notes(elsewhere)).toBe(`only copy ${linked.id}`);
});

it("does not open a kept directory as a project folder, wherever its root is", async () => {
  const inside = await ended({ graph: true });
  const outside = await ended({ graph: true, at: join(extraRoot, "1", "77") });
  const link = join(root, "alias");
  symlinkSync(outside.path, link, "junction");
  for (const folder of [inside.path, outside.path, join(outside.path, "ignored"), link]) {
    expect(() => ledger.createPm({ name: "Two", persona: "", folder }), folder).toThrow(/不能用/);
    expect(() => ledger.hubCall(pm.sessionId, "project.attach", { folder }), folder).toThrow(/不能用/);
  }
  const sibling = join(root, "disk", "wt-project");
  mkdirSync(sibling);
  expect(ledger.createPm({ name: "Three", persona: "", folder: sibling }).project).not.toBeNull();
});

it("keeps the Git records of a graph worktree whose disk is offline", async () => {
  const away = await ended({ graph: true, detached: true, at: join(extraRoot, "job") });
  writeFileSync(join(away.path, "staged.txt"), "staged");
  git(away.path, "add", "staged.txt");
  const plain = await ended();
  const disk = join(root, "disk");
  renameSync(disk, join(root, "unplugged"));
  expect(await cleaner().runOnce()).toEqual([plain.id]);
  renameSync(join(root, "unplugged"), disk);
  expect(git(away.path, "status", "--porcelain")).toBe("A  staged.txt");
  // With the disk back, the postponed prune runs and drops only the removed worktree.
  await cleaner().runOnce();
  expect(git(repo, "worktree", "list")).not.toContain(".trash");
  expect(notes(away.path)).toBe(`only copy ${away.id}`);
});

it("keeps merged graph branches, including an archived project's, until the user deletes them", async () => {
  const archived = createProject("Two");
  const mine = await ended({ graph: true });
  const theirs = await ended({ graph: true, owner: archived });
  const plain = await ended();
  for (const { path } of [mine, theirs, plain]) git(repo, "worktree", "remove", "--force", path);
  ledger.archivePm(archived.id);
  now += BRANCH_MERGED_RETENTION_MS + 1_000;

  const exists = ({ branch }: { branch: string | null }) => git(repo, "branch", "--list", branch!) !== "";
  const { deleted, held, repos } = await branches().runOnce();
  expect(deleted.map((item) => item.branch)).toEqual([plain.branch]);
  expect([mine, theirs].map(exists)).toEqual([true, true]);
  expect(new Map(held.map((item) => [item.branch, item.reason]))).toEqual(new Map([mine, theirs].map(({ branch }) => [branch, "graph_history"])));
  expect(repos).toMatchObject([{ mergedCleanableCount: 0, unmergedHeldCount: 0 }]);
  await branches().discardBranch(repo, mine.branch!);
  expect([mine, theirs].map(exists)).toEqual([false, true]);
});

it("purges an archived project manager only after its graph directories are gone, and never while their disk is offline", async () => {
  const plain = createProject("Plain");
  const independent = await ended({ owner: plain });
  const owned = await ended({ graph: true });
  const away = await ended({ graph: true, at: join(extraRoot, "job") });
  for (const { id } of [plain, pm]) ledger.archivePm(id);
  now += PM_ARCHIVE_RETENTION_MS + 1_000;

  expect(ledger.purgeExpiredArchivedPms(now)).toEqual([plain.id]);
  expect(existsSync(independent.path)).toBe(false);
  await cleaner().discardWorktree(owned.id);
  const disk = join(root, "disk");
  renameSync(disk, join(root, "unplugged"));
  expect(ledger.purgeExpiredArchivedPms(now)).toEqual([]);
  renameSync(join(root, "unplugged"), disk);
  expect(ledger.purgeExpiredArchivedPms(now)).toEqual([]);
  expect(notes(away.path)).toBe(`only copy ${away.id}`);
  await cleaner().discardWorktree(away.id);
  expect(ledger.purgeExpiredArchivedPms(now)).toEqual([pm.id]);
});

it("lists kept graph directories as kept, without asking for a decision, and only the chosen one is deleted", async () => {
  const [chosen, other] = [await ended({ graph: true }), await ended({ graph: true })];
  const inspector = createResourceInspector({
    db, decisions: createResourceDecisionsStore(db), worktrees: cleaner(), branches: branches(),
    paths: resolveHubPaths({ AGENT_HUB_HOME: join(root, ".agent-hub") }, root),
    sessionTmp: createSessionTmpStore({ ledgerFile: join(root, "session-tmp.json"), tmpRoot: join(root, "tmp") }),
    processes: { trackedCount: 0, listLeakedTaggedProcesses: async () => [], reapTaggedProcess: async () => false },
    runDbRetention: async () => ({ rows: 0, pages: 0 }), runFileCleanup: async () => ({ removedFiles: 0 }), activeSessionIds: () => new Set(),
  });
  try {
    const { snapshot, removedWorktrees } = await inspector.runCleanup();
    expect(removedWorktrees).toBe(0);
    expect(snapshot.attentionCount).toBe(0);
    expect(snapshot.held).toHaveLength(2);
    for (const item of snapshot.held) expect(item).toMatchObject({ reason: "graph_history", keptAt: expect.any(Number), bytes: expect.any(Number) });
    const after = await inspector.decide({ kind: "worktree", targetKey: String(chosen.id), action: "discard" });
    expect(after.snapshot.held.map((item) => item.targetKey)).toEqual([String(other.id), `${other.projectId}:${chosen.branch}`]);
    expect(notes(other.path)).toBe(`only copy ${other.id}`);
  } finally {
    inspector.close();
  }
});
