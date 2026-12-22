import { spawnDetachedChild } from "../driver/child-io.ts";
import type { ActionRow } from "../../shared/actions.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addWorktree } from "../git/git.ts";
import * as reviewTarget from "../git/review-target.ts";
import { createReviewVerifyHandler, createWorktreeCreateHandler } from "../handlers.ts";
import { workerOpsFixture } from "./test-helpers.ts";

vi.mock("../../shared/task-groups.ts", async importOriginal => {
  const shared = await importOriginal<typeof import("../../shared/task-groups.ts")>();
  return { ...shared, WORK_CAPABILITIES: { ...shared.WORK_CAPABILITIES, review: true } };
});

let f: ReturnType<typeof workerOpsFixture>;
let api: ReturnType<typeof f.api>;
let sha: string;

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: f.folder, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function commit() {
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "change");
  return git("rev-parse", "HEAD");
}
beforeEach(() => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
  f = workerOpsFixture({ readonlyKernelSandboxed: () => true });
  api = f.api();
  git("init", "-q", "-b", "main");
  sha = commit();
});
afterEach(async () => { vi.unstubAllEnvs(); await f.close(); });

const job = { title: "Review", task: "Check", requestId: "check-1" };
const target = () => ({ branch: "main", expectedCommit: sha });
async function start(extra: object = {}) {
  const response = (await api("worker.start", { ...job, review: target(), ...extra })).json();
  expect(response).toMatchObject({ ok: true, data: { worker: { readonly: true, branch: null } } });
  return response.data.worker.id as number;
}
function checkout(workerId: number, add = addWorktree, shutdownSignal?: AbortSignal, lastError: string | null = null) {
  const unused = () => { throw new Error("Unexpected setup or graph probe"); };
  const handler = createWorktreeCreateHandler({
    ledger: f.ledger, resolveTip: unused, probePr: unused, addWorktree: add, setup: { start: unused }, setupLogPath: unused, shutdownSignal,
  });
  return handler({ id: 1, type: "worktree.create", dedupeKey: String(workerId), params: { workerId }, status: "running",
    attempts: 1, nextAttemptAt: 1, lastError, createdAt: 1, updatedAt: 1 });
}
const sends = () => f.db.all("SELECT * FROM actions WHERE type='session.send'");

it("opens a local main review without setup or a group, only after recording the exact checkout", async () => {
  f.hub("project.setup", { command: "setup-marker" });
  const id = await start();
  const task = f.ledger.getWorktreeTask(id)!;
  expect(task.setupCommand).toBeNull();
  expect(sends()).toHaveLength(0);
  await checkout(id);
  expect(sends()).toHaveLength(1);
  expect(git("-C", task.worktreePath, "branch", "--show-current")).toBe("");
  expect(git("-C", task.worktreePath, "rev-parse", "HEAD")).toBe(sha);
  expect(git("rev-parse", "main")).toBe(sha);
  expect(f.db.get("SELECT base_commit,json_extract(review_json,'$.snapshot.sha') sha FROM workers WHERE id=?", id))
    .toEqual({ base_commit: sha, sha });
  const brief = f.db.get<{ text: string }>("SELECT text FROM messages WHERE id=?", f.messageOf(id))!.text;
  expect(brief).toContain(sha);
  expect(brief).toContain("验证提交");
  expect(brief).not.toContain("步骤停下");
  expect(await start()).toBe(id);
  await checkout(id);
  expect(sends()).toHaveLength(1);
});

it("does not send the first turn if main moves during checkout", async () => {
  const id = await start();
  await expect(checkout(id, async options => {
    commit();
    return addWorktree(options);
  })).rejects.toThrow(/分支/);
  expect(sends()).toHaveLength(0);
  expect(git("-C", f.ledger.getWorktreeTask(id)!.worktreePath, "rev-parse", "HEAD")).toBe(sha);
});

it("rechecks a selected remote and replays the receipt without probing again", async () => {
  const path = join(f.root, "upstream.git");
  git("init", "--bare", "-b", "main", path);
  git("remote", "add", "upstream", path);
  git("push", "upstream", "main");
  const id = await start();
  const show = () => f.hub("worker.show", { workerId: id }).data.review;
  expect(show()).toMatchObject({ preflight: { sha, remote: { name: "upstream", sha } }, snapshot: null });
  git("remote", "remove", "upstream");
  expect(await start()).toBe(id);
  await expect(checkout(id)).rejects.toThrow(/远端/);
  expect(sends()).toHaveLength(0);
  git("remote", "add", "upstream", path);
  await checkout(id);
  expect(show()).toMatchObject({ snapshot: { sha, remote: { name: "upstream", sha } }, failure: null });
  expect(sends()).toHaveLength(1);
});

it("rejects incompatible, unresolvable and stale requests before creating a group, receipt or Worker", async () => {
  const args = { ...job, review: target(), newGroup: "Check" };
  expect(() => f.hub("worker.start", args)).toThrow(/预检/);
  for (const extra of [
    { noWorktree: true }, { noOuterSandbox: true }, { readonly: false }, { node: "a" }, { graphId: 2 },
    { queue: "q" }, { review: { ...target(), expectedCommit: sha.slice(0, 12) } },
    { review: { ...target(), branch: "HEAD~1" } }, { review: { ...target(), scope: "remote", remote: "unknown" } },
  ]) {
    const reply = (await api("worker.start", { ...args, ...extra })).json();
    expect(reply).toMatchObject({ ok: false, code: "invalid" });
    if ("queue" in extra) expect(reply.message).toContain("--queue");
  }
  commit();
  expect((await api("worker.start", args)).json().ok).toBe(false);
  for (const table of ["workers", "task_groups", "worker_review_requests", "task_group_requests"]) {
    expect(f.db.all("SELECT * FROM " + table)).toEqual([]);
  }
});

it("keeps independent reviewers searchable and groupable without admitting legacy reviews", async () => {
  const id = await start();
  await checkout(id);
  f.hub("worker.end", { workerId: id });
  const group = f.hub("group.set", { add: [id], newGroup: "Audit", requestId: "organize" }).data.group;
  const other = await start({ requestId: "other", groupId: group.id });
  const search = () => f.ledger.taskGroupPage(f.pm.pm.id, { window: "workers", search: "Review" }).items;
  expect(search()).toMatchObject([{ workerId: other }, { workerId: id }]);
  for (const window of ["completed", "recent"] as const) {
    expect(f.ledger.taskGroupPage(f.pm.pm.id, { window }).items).toMatchObject([{ workerId: id }]);
  }
  f.db.run("INSERT INTO graph_worker_evidence(worker_id) VALUES(?)", other);
  expect(search()).toMatchObject([{ workerId: id }]);
  const legacy = f.hub("worker.start", { title: "Review", task: "Legacy", noWorktree: true }).data.worker.id;
  f.db.run("UPDATE workers SET workspace='worktree',worktree_path=?,review_json=? WHERE id=?",
    join(f.root, "legacy"), JSON.stringify({ branch: "legacy", snapshot: null }), legacy);
  expect(() => f.hub("group.set", { add: [legacy], groupId: group.id })).toThrow(/任务图/);
  expect(search()).toMatchObject([{ workerId: id }]);
});

it("rejects unidentified checkouts and prevents cleanup of someone else's directory", async () => {
  const id = await start();
  const worktreePath = f.ledger.getWorktreeTask(id)!.worktreePath;
  await addWorktree({ repoFolder: f.folder, worktreePath, branch: null, base: sha });
  await expect(checkout(id)).rejects.toThrow(/归属/);
  f.ledger.onActionFailed({ id: 1, type: "worktree.create", dedupeKey: String(id), params: { workerId: id },
    status: "running", attempts: 3, nextAttemptAt: 1, lastError: null, createdAt: 1, updatedAt: 1 }, "无法确认归属");
  expect(f.hub("worker.show", { workerId: id }).data).toMatchObject({
    worker: { status: "ended" }, review: { snapshot: null, failure: "无法确认归属" },
  });
  expect(f.ledger.isWorkerCleanable(id)).toBe(false);
  expect(git("-C", worktreePath, "rev-parse", "HEAD")).toBe(sha);
});

it("recovers a recorded checkout, refusing local edits and a replaced directory", async () => {
  const id = await start();
  const path = f.ledger.getWorktreeTask(id)!.worktreePath;
  const done = vi.spyOn(f.ledger, "onWorktreeCreated").mockImplementationOnce(() => { throw new Error("crash"); });
  await expect(checkout(id)).rejects.toThrow("crash");
  done.mockRestore();
  expect(sends()).toHaveLength(0);
  writeFileSync(join(path, "foreign"), "changed");
  await expect(checkout(id)).rejects.toThrow(/审查目录/);
  renameSync(join(path, "foreign"), join(f.root, "foreign"));
  renameSync(path, path + "-original");
  mkdirSync(path);
  await expect(checkout(id)).rejects.toThrow(/替换/);
  renameSync(path, path + "-empty");
  renameSync(path + "-original", path);
  expect(sends()).toHaveLength(0);
  f.ledger.recoverAfterRestart();
  await checkout(id);
  expect(sends()).toHaveLength(1);
  expect(f.hub("worker.show", { workerId: id }).data.review?.snapshot?.sha).toBe(sha);
});

it("refuses Windows fallback isolation for reviews while ordinary read-only work remains available", async () => {
  await f.close();
  f = workerOpsFixture({ workerPlatform: "win32", readonlyKernelSandboxed: () => false });
  api = f.api();
  git("init", "-q", "-b", "main");
  sha = commit();
  expect((await api("worker.start", { ...job, review: target() })).json()).toMatchObject({ ok: false, message: expect.stringContaining("Windows") });
  expect((await api("worker.start", { title: job.title, task: job.task, readonly: true })).json().ok).toBe(true);
});

it("rejects version review outside a repository while allowing ordinary read-only research", async () => {
  renameSync(join(f.folder, ".git"), join(f.root, "metadata"));
  expect((await api("worker.start", { ...job, review: target() })).json()).toMatchObject({ ok: false, message: expect.stringContaining("Git") });
  expect((await api("worker.start", { title: job.title, task: job.task, readonly: true })).json()).toMatchObject({
    ok: true, data: { worker: { workspace: "main", readonly: true } },
  });
});

it("does not promote an ordinary review title or self-reported PASS, even with no Git executable", async () => {
  vi.stubEnv("PATH", f.root);
  expect((await api("worker.start", { ...job, review: target() })).json().ok).toBe(false);
  const id = f.hub("worker.start", { title: job.title, task: job.task, readonly: true, noWorktree: true }).data.worker.id;
  f.begin(id);
  f.emit(id, { type: "agent.text", uuid: "reply", text: `=== 汇报 ===\n状态: 做完了\n摘要: ok\n结论: PASS\n验证提交: ${sha}\n=== 汇报结束 ===`, at: f.now() });
  f.end(id);
  expect(f.hub("worker.show", { workerId: id, report: "latest" }).text).toContain(sha);
  expect(f.hub("worker.show", { workerId: id }).data.review).toBeUndefined();
  expect(f.db.all("SELECT * FROM worker_review_requests")).toEqual([]);
});

it("rejects a stale checkout callback, then rechecks the same directory for the current generation", async () => {
  const id = await start();
  await expect(checkout(id, async options => {
    const added = await addWorktree(options);
    f.db.run("UPDATE agent_sessions SET generation=generation+1 WHERE id=?", f.sessionOf(id));
    return added;
  })).rejects.toThrow(/会话已更换/);
  expect(sends()).toHaveLength(0);
  expect(f.hub("worker.show", { workerId: id }).data.review?.snapshot).toBeNull();
  await checkout(id);
  expect(sends()).toHaveLength(1);
});

it("does not reopen or launch a review ended during checkout", async () => {
  const id = await start();
  await checkout(id, async options => {
    const added = await addWorktree(options);
    f.hub("worker.end", { workerId: id });
    return added;
  });
  expect(f.hub("worker.show", { workerId: id }).data).toMatchObject({ worker: { status: "ended" }, review: { snapshot: null } });
  expect(sends()).toHaveLength(0);
});

it("rejects repository filters before a checkout can execute one", async () => {
  writeFileSync(join(f.folder, ".gitattributes"), "example filter=demo\n");
  writeFileSync(join(f.folder, "example"), "tracked\n");
  git("add", ".");
  sha = commit();
  const marker = join(f.root, "filter-ran");
  vi.stubEnv("FILTER_MARKER", marker.replaceAll("\\", "/"));
  git("config", "filter.demo.smudge", 'echo ran > "$FILTER_MARKER"; cat');
  const id = await start();
  await expect(checkout(id)).rejects.toThrow(/filter/);
  expect(existsSync(marker)).toBe(false);
  expect(sends()).toHaveLength(0);
  await addWorktree({ repoFolder: f.folder, worktreePath: join(f.root, "control"), branch: null, base: sha });
  expect(existsSync(marker)).toBe(true);
});

it("checks checkout ownership, detached HEAD and dirt immediately before starting or resuming the reviewer", async () => {
  writeFileSync(join(f.folder, "tracked"), "one");
  git("add", ".");
  sha = commit();
  const id = await start();
  await checkout(id);
  const session = f.sessionOf(id);
  const reviewWorkspace = f.ledger.getLaunchContext(session).reviewWorkspace!;
  const cwd = reviewWorkspace.path;
  const launch = () => spawnDetachedChild({
    reviewWorkspace, cwd, vendor: "claude", command: process.execPath, binaryPath: process.execPath,
    args: ["-e", "process.exit(0)"], extraEnv: {}, driverEnv: {}, isShuttingDown: () => false, assertRunning() {},
  });
  const child = await launch();
  if ("main" in child) throw new Error("Unexpected protected process");
  await new Promise<void>(resolve => child.once("close", () => resolve()));
  expect(child.exitCode).toBe(0);
  writeFileSync(join(cwd, "tracked"), "changed");
  await expect(launch()).rejects.toThrow(/改动/);
  git("-C", cwd, "restore", "tracked");
  git("-C", cwd, "switch", "-c", "other");
  await expect(launch()).rejects.toThrow(/detached HEAD/);
  git("-C", cwd, "switch", "--detach");
  const h2 = commit();
  git("-C", cwd, "switch", "--detach", h2);
  await expect(launch()).rejects.toThrow(sha);
  renameSync(cwd, cwd + "-saved");
  mkdirSync(cwd);
  await expect(launch()).rejects.toThrow(/替换/);
});

it("does not transfer ownership to a replacement between materialization and the ledger write", async () => {
  const id = await start();
  const path = f.ledger.getWorktreeTask(id)!.worktreePath;
  await expect(checkout(id, async options => {
    const added = await addWorktree(options);
    renameSync(path, path + "-saved");
    mkdirSync(path);
    writeFileSync(join(path, ".git"), "replacement");
    return added;
  })).rejects.toThrow(/归属/);
  expect(f.db.get("SELECT checkout_identity FROM worker_review_requests WHERE worker_id=?", id)).toEqual({ checkout_identity: null });
  await expect(checkout(id, addWorktree, undefined, "original checkout failure")).rejects.toThrow("original checkout failure");
  expect(sends()).toHaveLength(0);
});

it("forwards shutdown to the opening probe and stops before add even when a matched result arrives", async () => {
  const id = await start();
  const controller = new AbortController();
  const add = vi.fn(addWorktree);
  const original = reviewTarget.verifyReviewRefs;
  const spy = vi.spyOn(reviewTarget, "verifyReviewRefs").mockImplementationOnce(async (repo, version, signal) => {
    expect(signal).toBe(controller.signal);
    const matched = await original(repo, version, signal);
    controller.abort();
    return matched;
  });
  try {
    await expect(checkout(id, add, controller.signal)).resolves.toMatchObject({ kind: "later", reason: "shutting_down" });
    expect(add).not.toHaveBeenCalled();
    const retry = new AbortController();
    await checkout(id, add, retry.signal);
    expect(add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ signal: retry.signal }));
  } finally {
    spy.mockRestore();
  }
});

function report(id: number, verdict = "PASS", commit = sha, status = "做完了", extra = "") {
  const turn = f.begin(id);
  const text = `Evidence\n=== 汇报 ===\n状态: ${status}\n摘要: Checked\n结论: ${verdict}\n验证提交: ${commit}\n${extra}=== 汇报结束 ===`;
  f.emit(id, { type: "agent.text", uuid: "reply-" + turn, text, at: f.now() });
  f.end(id);
  return text;
}

function verification() {
  const row = f.db.get<{ id: number; params: string }>("SELECT id,params FROM actions WHERE type='review.verify' ORDER BY id DESC LIMIT 1")!;
  return { id: row.id, params: JSON.parse(row.params), type: "review.verify", dedupeKey: String(row.id),
    status: "running", attempts: 1, nextAttemptAt: 1, lastError: null, createdAt: 1, updatedAt: 1 } as ActionRow<"review.verify">;
}

const verify = (action = verification()) => createReviewVerifyHandler({
  ledger: f.ledger, observeReview: async () => { throw new Error("Unexpected graph probe"); },
})(action);

const result = (workerId: number, n?: number) => f.hub("worker.show", { workerId, report: n }).data.review?.result;

it("R1/R2/R4 opens once, checks a PASS against H1, rejects it for H2 and retains a verified FAIL after close", async () => {
  const id = await start();
  expect(await start()).toBe(id);
  await checkout(id);
  report(id);
  expect(result(id)).toMatchObject({ verification: "pending", reportedVerdict: "PASS" });
  await verify();
  expect(result(id)).toMatchObject({ verification: "verified", reportedVerdict: "PASS", reportedCommit: sha });
  const h2 = commit();
  const shown = (await api("worker.show", { workerId: id })).json();
  expect(shown.data.review.current).toMatchObject({ state: "invalid", observedSha: h2 });
  f.hub("worker.end", { workerId: id });
  const next = await start({ requestId: "new", review: { ...target(), expectedCommit: h2 } });
  await checkout(next);
  report(next, "FAIL", h2);
  f.hub("worker.end", { workerId: next });
  expect(f.ledger.isWorkerCleanable(next)).toBe(false);
  await verify();
  expect(result(next)).toMatchObject({ verification: "verified", reportedVerdict: "FAIL", reportedCommit: h2 });
  expect(f.hub("worker.show", { workerId: next }).data.worker.status).toBe("ended");
  expect(f.db.all("SELECT id FROM workers")).toHaveLength(2);
});

it("R3 preserves the original report but never verifies invalid or incomplete claims", async () => {
  const id = await start();
  await checkout(id);
  let n = 0;
  for (const [verdict, commit, status, extra] of [
    ["", sha], ["PASS", sha.slice(0, 10)], ["PASS", "a".repeat(40)], ["PASS", sha + "^"], ["PASS+NOTES", sha],
    ["PASS", sha, "有问题"], ["PASS", sha, "放弃了"], ["PASS", sha, "做完了", "偏离: skipped work\n"],
  ] as const) {
    if (n++) f.hub("worker.send", { workerId: id, text: "Again" });
    const text = report(id, verdict, commit, status, extra);
    expect(f.hub("worker.show", { workerId: id, report: n }).text).toContain(text);
    expect(result(id, n)).toMatchObject({ verification: "invalid" });
  }
  expect(f.db.all("SELECT id FROM actions WHERE type='review.verify'")).toEqual([]);
});
