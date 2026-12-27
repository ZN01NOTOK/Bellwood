import { Readable } from "node:stream";
import { runHub } from "../../hub/cli.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, HUB_EXIT } from "../../shared/hub.ts";
import { WORKER_RETENTION_MS } from "../../shared/limits.ts";
import { resolveHubPaths } from "../../shared/paths.ts";
import { createSessionTokens } from "../agent-api/tokens.ts";
import { startAgentApi } from "../agent-api/server.ts";
import { createLedger } from "./ledger.ts";
import { createActionExecutor } from "../actions/executor.ts";
import { writeExecutableNodeScript } from "../../../test/fake-cli-shim.ts";
import { spawnDetachedChild } from "../driver/child-io.ts";
import type { ActionRow } from "../../shared/actions.ts";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addWorktree } from "../git/git.ts";
import * as reviewTarget from "../git/review-target.ts";
import { createReviewVerifyHandler, createSessionSendHandler, createWorktreeCreateHandler } from "../handlers.ts";
import { listActions } from "../actions/index.ts";
import { createSessionStore } from "../store/index.ts";
import { workerOpsFixture } from "./test-helpers.ts";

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
  const seq = f.ledger.currentChangeSeq();
  f.ledger.onActionFailed({ id: 1, type: "worktree.create", dedupeKey: String(id), params: { workerId: id },
    status: "running", attempts: 3, nextAttemptAt: 1, lastError: null, createdAt: 1, updatedAt: 1 }, "无法确认归属");
  const completion = f.ledger.lookupConversations({ ids: [], workerIds: [id] }).conversations[0]!.completion;
  expect(completion).toMatchObject({ outcome: "failed", reason: "无法确认归属", failedAt: f.now(), failureMessageId: expect.any(Number) });
  expect(f.ledger.changesSince(seq)).toMatchObject({ changes: expect.arrayContaining([
    expect.objectContaining({ type: "worker.ended", data: expect.objectContaining({ completion }) }),
  ]) });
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
  expect((await api("worker.show", { workerId: id })).json().data.review.currentVerdict).toBe("PASS");
  const h2 = commit();
  const shown = (await api("worker.show", { workerId: id })).json();
  expect(shown.data.review.current).toMatchObject({ state: "invalid", observedSha: h2 });
  expect(shown.data.review.currentVerdict).toBeNull();
  f.hub("worker.end", { workerId: id });
  const next = await start({ requestId: "new", review: { ...target(), expectedCommit: h2 } });
  await checkout(next);
  report(next, "FAIL", h2);
  f.hub("worker.end", { workerId: next });
  expect(f.ledger.isWorkerCleanable(next)).toBe(false);
  const completion = () => f.ledger.lookupConversations({ ids: [], workerIds: [next] }).conversations[0]!.completion;
  expect(completion()?.outcome).toBe("ended");
  const seq = f.ledger.currentChangeSeq();
  await verify();
  expect(completion()?.outcome).toBe("review_failed");
  expect(f.ledger.changesSince(seq)).toMatchObject({ changes: [{ type: "message.updated", data: { completion: completion() } }] });
  expect(result(next)).toMatchObject({ verification: "verified", reportedVerdict: "FAIL", reportedCommit: h2 });
  expect(f.ledger.isSystemMessageCurrent?.(result(next)!.pmMessageId)).toBe(true);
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

it.each(["branch", "remote", "checkout"] as const)("R4 invalidates the report when %s changes before verification", async kind => {
  if (kind === "remote") {
    const path = join(f.root, "up.git");
    git("init", "--bare", "-b", "main", path);
    git("remote", "add", "up", path);
    git("push", "up", "main");
  }
  const id = await start();
  await checkout(id);
  const h2 = commit();
  if (kind === "remote") git("push", "up", "main");
  if (kind === "checkout") {
    git("update-ref", "refs/heads/main", sha);
    writeFileSync(join(f.ledger.getLaunchContext(f.sessionOf(id)).reviewWorkspace!.path, "extra"), "changed");
  }
  report(id);
  await verify();
  expect(result(id)).toMatchObject({
    reportedCommit: sha, verification: "invalid", check: { reason: kind, ...(kind === "checkout" ? {} : { observedSha: h2 }) },
  });
  expect(f.hub("worker.show", { workerId: id, report: 1 }).text).toContain("核验无效");
});

it.each(["head", "identity", "unavailable", "denied"] as const)("R6/R7 requires the original open PR at report time (%s)", async kind => {
  const bare = join(f.root, "pr.git");
  git("init", "--bare", "-b", "main", bare);
  git("remote", "add", "up", bare);
  git("push", "up", "main");
  git("remote", "set-url", "up", "git@forge.invalid:org/repo.git");
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:ssh");
  vi.stubEnv("GIT_SSH_VARIANT", "ssh");
  vi.stubEnv("FAKE_REMOTE", bare.replaceAll("\\", "/"));
  vi.stubEnv("GIT_SSH_COMMAND", 'git upload-pack "$FAKE_REMOTE" #');
  writeExecutableNodeScript(join(f.root, "gh"), 'if (process.env.FAKE_PR === "denied") process.exit(1); console.log(process.env.FAKE_PR)');
  vi.stubEnv("PATH", f.root + delimiter + process.env.PATH);
  const prUrl = "https://forge.invalid/org/repo/pull/1";
  const pr = {
    url: prUrl, id: "PR1", number: 1, state: "OPEN", headRefName: "main", headRefOid: sha, baseRefName: "release",
    headRepository: { id: "repo1", name: "repo" }, headRepositoryOwner: { login: "org" },
  };
  vi.stubEnv("FAKE_PR", JSON.stringify(pr));
  const id = await start({ review: { ...target(), scope: "remote", remote: "up", prUrl } });
  await checkout(id);
  report(id);
  if (kind === "head") pr.headRefOid = "1".repeat(40);
  if (kind === "identity") pr.id = "PR2";
  vi.stubEnv("FAKE_PR", kind === "unavailable" || kind === "denied" ? kind : JSON.stringify(pr));
  await verify();
  expect(result(id)).toMatchObject({ reportedVerdict: "PASS", verification: kind === "head" || kind === "identity" ? "invalid" : "unavailable", reason: "pr" });
});

it.each(["user", "pm", "session"] as const)("R9 supersedes a held verification after %s changes", async kind => {
  const id = await start();
  await checkout(id);
  report(id);
  let release!: () => void;
  const original = f.ledger.onReviewVerified;
  const spy = vi.spyOn(f.ledger, "onReviewVerified").mockImplementationOnce((params, check) => {
    release = () => original(params, check);
  });
  await verify();
  spy.mockRestore();
  if (kind === "user") {
    const conversationId = f.hub("worker.show", { workerId: id }).data.worker.workerConversationId;
    f.ledger.postUserMessage({ conversationId, clientId: "user-1", text: "more checks" });
  } else if (kind === "pm") {
    f.hub("worker.send", { workerId: id, text: "Review again" });
    report(id, "FAIL");
    await verify();
  } else f.db.run("UPDATE agent_sessions SET generation=generation+1 WHERE id=?", f.sessionOf(id));
  release();
  const first = result(id, 1)!;
  expect(first.verification).toBe("superseded");
  if (kind === "pm") expect(result(id)).toMatchObject({ verification: "verified", reportedVerdict: "FAIL" });
  expect(f.db.all("SELECT id FROM actions WHERE type='session.send' AND json_extract(params,'$.messageId')=?", first.pmMessageId))
    .toHaveLength(kind === "pm" ? 0 : 1);
  if (kind === "pm") return;
  expect(f.ledger.getMessage(first.pmMessageId)?.text).toContain("已被后续输入或会话替代");
  expect(f.ledger.isSystemMessageCurrent?.(first.pmMessageId)).toBe(true);
});

async function verifiedReview(requestId = "check-1", verdict = "PASS") {
  const id = await start({ requestId });
  await checkout(id);
  report(id, verdict);
  await verify();
  return { id, notice: result(id)!.pmMessageId };
}
const reviewOf = async (workerId: number) => (await api("worker.show", { workerId })).json().data.review;
const isCurrent = (notice: number) => f.ledger.isSystemMessageCurrent?.(notice);
const conversationOf = (workerId: number) => f.hub("worker.show", { workerId }).data.worker.workerConversationId;
const chat = (workerId: number) =>
  f.ledger.postUserMessage({ conversationId: conversationOf(workerId), clientId: "chat-" + workerId, text: "more checks" }).messageId;
const wakeups = () => f.db.all<{ id: number; ref: string; text: string; status: string }>(
  "SELECT id,json_extract(meta,'$.ref') ref,text,status FROM messages WHERE json_extract(meta,'$.source')='worker_review' ORDER BY id");

function deliver(messageId: number) {
  const send = vi.fn(async () => ({ kind: "written" as const }));
  const handler = createSessionSendHandler({
    ledger: f.ledger, driver: { send, start: vi.fn(), end: vi.fn() }, sessions: createSessionStore(f.db), tokens: { revoke: vi.fn() }, now: f.now,
  });
  const action = listActions(f.db).find(a => a.type === "session.send" && a.params.messageId === messageId);
  if (action?.type !== "session.send") throw new Error("Missing send action");
  return Promise.resolve(handler(action)).then(() => send.mock.calls.length);
}

function answerChat(id: number, input: number, text: string) {
  const at = f.now();
  f.emit(id, { type: "message.delivered", messageIds: [input], at });
  f.emit(id, { type: "message.processing", messageIds: [input], at });
  f.emit(id, { type: "agent.text", uuid: "chat-" + input, text, at });
  f.end(id, { messageIds: [input] });
}

it.each(["none", "user", "pm", "session", "end"] as const)("stops calling a verified PASS current once %s follows it", async kind => {
  const other = await verifiedReview("other");
  const { id, notice } = await verifiedReview();
  if (kind === "user") chat(id);
  if (kind === "pm") f.hub("worker.send", { workerId: id, text: "more checks" });
  if (kind === "session") f.db.run("UPDATE agent_sessions SET generation=generation+1 WHERE id=?", f.sessionOf(id));
  if (kind === "end") f.hub("worker.end", { workerId: id });
  const applies = kind === "none" || kind === "end";
  expect(isCurrent(notice)).toBe(applies);
  const review = await reviewOf(id);
  expect(review.current).toMatchObject({ state: "matched" });
  expect(review.currentVerdict).toBe(applies ? "PASS" : null);
  expect(review.result).toMatchObject({ verification: "verified", reportedVerdict: "PASS" });
  expect(review.result.replaced).toBe(applies ? undefined : true);
  const shown = (await api("worker.show", { workerId: id })).json().text;
  expect(shown).toContain("核验成功");
  expect(shown.includes("不再是当前结论")).toBe(!applies);
  expect(shown.includes("当前目标仍匹配")).toBe(applies);
  expect(f.ledger.getMessage(notice)?.text).toContain("核验成功");
  expect(f.db.get("SELECT json_extract(evidence_json,'$.verification') state FROM worker_review_results WHERE pm_message_id=?", notice)).toEqual({ state: "verified" });
  expect(isCurrent(other.notice)).toBe(true);
  expect((await reviewOf(other.id)).currentVerdict).toBe("PASS");
});

it("tells the PM once that a direct chat overtook a verified result it had not received", async () => {
  const { id, notice } = await verifiedReview();
  const input = chat(id);
  expect(await deliver(notice)).toBe(0);
  expect(await deliver(notice)).toBe(0);
  expect(f.ledger.getMessage(notice)).toMatchObject({ status: "stopped", text: expect.stringContaining("核验成功") });
  const [wakeup, ...rest] = wakeups();
  expect(rest).toEqual([]);
  expect(wakeup).toMatchObject({ ref: String(notice), status: "queued", text: expect.stringContaining(`#${id}`) });
  expect(wakeup!.text).toContain(sha);
  expect(isCurrent(wakeup!.id)).toBe(true);
  answerChat(id, input, "Nothing new");
  expect(isCurrent(wakeup!.id)).toBe(true);
  f.hub("worker.send", { workerId: id, text: "Report again" });
  expect(isCurrent(wakeup!.id)).toBe(false);
  expect(await deliver(wakeup!.id)).toBe(0);
  expect(wakeups()).toHaveLength(1);
});

it("lets a later report replace both the verified result and its wake-up", async () => {
  const { id, notice } = await verifiedReview();
  const input = chat(id);
  await deliver(notice);
  answerChat(id, input, `Found one\n=== 汇报 ===\n状态: 做完了\n摘要: Rechecked\n结论: FAIL\n验证提交: ${sha}\n=== 汇报结束 ===`);
  await verify();
  const next = result(id)!;
  expect(next).toMatchObject({ verification: "verified", reportedVerdict: "FAIL" });
  expect(isCurrent(wakeups()[0]!.id)).toBe(false);
  expect(isCurrent(notice)).toBe(false);
  expect(isCurrent(next.pmMessageId)).toBe(true);
  expect(await deliver(next.pmMessageId)).toBe(1);
  expect((await reviewOf(id)).currentVerdict).toBe("FAIL");
  expect((await api("worker.show", { workerId: id, report: 1 })).json().data.review)
    .toMatchObject({ currentVerdict: null, result: { verification: "verified", reportedVerdict: "PASS", replaced: true } });
});

it("does not wake a PM whose own message replaced the result, unless that cut short a turn already handling it", async () => {
  const quiet = await verifiedReview();
  f.hub("worker.send", { workerId: quiet.id, text: "Check again" });
  expect(f.ledger.getMessage(quiet.notice)?.status).toBe("stopped");
  expect(wakeups()).toEqual([]);
  const taken = await verifiedReview("taken");
  const at = f.now();
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.delivered", messageIds: [taken.notice], at });
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.processing", messageIds: [taken.notice], at });
  f.hub("worker.send", { workerId: taken.id, text: "Check again" });
  f.ledger.recoverAfterRestart();
  expect(await deliver(taken.notice)).toBe(0);
  expect(wakeups()).toMatchObject([{ ref: String(taken.notice) }]);
  expect(await deliver(wakeups()[0]!.id)).toBe(1);
});

it.each([true, false])("keeps the same answer after a restart and after the conversation is purged (chatted: %s)", async chatted => {
  const { id, notice } = await verifiedReview();
  if (chatted) chat(id);
  f.hub("worker.end", { workerId: id });
  f.db.run("UPDATE agent_sessions SET status='ended',pid=NULL WHERE worker_id=?", id);
  f.db.run("UPDATE actions SET status='done'");
  f.ledger.close();
  const ledger = createLedger(f.db, { pmHomeRoot: join(f.root, "state", "pm-home"), dataHome: join(f.root, "state"), osSandboxed: () => true, now: f.now });
  try {
    ledger.recoverAfterRestart();
    const review = () => ledger.hubCall(f.pm.sessionId, "worker.show", { workerId: id }).data.review!.result;
    const check = () => {
      expect(ledger.isSystemMessageCurrent?.(notice)).toBe(!chatted);
      expect(review()).toMatchObject({ verification: "verified", reportedVerdict: "PASS" });
      expect(review()!.replaced).toBe(chatted ? true : undefined);
    };
    check();
    f.db.run("UPDATE actions SET status='done'");
    while (ledger.purgeExpiredWorkerConversations(f.now() + WORKER_RETENTION_MS, 1).more);
    expect(f.db.get("SELECT count(*) n FROM messages WHERE conversation_id=(SELECT worker_conversation_id FROM workers WHERE id=?)", id)).toEqual({ n: 0 });
    check();
  } finally {
    ledger.close();
  }
});

it("settles the evidence without waking a PM archived during verification", async () => {
  const id = await start();
  await checkout(id);
  report(id);
  const { pmMessageId } = result(id)!;
  f.ledger.archivePm(f.pm.pm.id);
  await verify();
  expect(f.db.get("SELECT json_extract(evidence_json,'$.verification') state FROM worker_review_results")).toEqual({ state: "verified" });
  expect(f.ledger.getMessage(pmMessageId)?.status).toBeNull();
  expect(f.db.all("SELECT id FROM actions WHERE type='session.send' AND json_extract(params,'$.messageId')=?", pmMessageId)).toEqual([]);
});

it("accepts one report for a turn that merged several inputs and keeps the transcript in worker show", async () => {
  const id = await start();
  await checkout(id);
  const first = f.begin(id);
  const next = f.hub("worker.send", { workerId: id, text: "Also check errors" }).data.messageId;
  const at = f.now();
  f.emit(id, { type: "message.delivered", messageIds: [next], at });
  f.emit(id, { type: "message.processing", messageIds: [next], at });
  f.emit(id, { type: "agent.text", uuid: "merged", text: `=== 汇报 ===\n状态: 做完了\n摘要: Both\n结论: PASS\n验证提交: ${sha}\n=== 汇报结束 ===`, at });
  f.end(id, { messageIds: [first, next] });
  await verify();
  expect(result(id)).toMatchObject({ verification: "verified", reportedVerdict: "PASS" });
  await f.api({ findTranscript: () => "/logs/review.jsonl" })("worker.show", { workerId: id }).then(response => {
    expect(response.json().data.review.currentVerdict).toBe("PASS");
    expect(response.json().text).toContain("原始记录：/logs/review.jsonl");
  });
});

it("counts only verified conclusions in the reviewer's record", async () => {
  f.hub("role.set", { name: "auditor", summary: "Audits", text: "- [rule] Audit", reason: "Test" });
  const rate = () => f.ledger.getWorkerRole(f.project.id, "auditor").bareBaseline.asReviewerFail;
  const id = await start();
  await checkout(id);
  report(id, "FAIL");
  expect(rate()).toEqual({ count: 0, total: 0 });
  await verify();
  expect(rate()).toEqual({ count: 1, total: 1 });
  const next = await start({ requestId: "next" });
  await checkout(next);
  report(next);
  commit();
  await verify();
  expect(result(next)?.verification).toBe("invalid");
  expect(rate()).toEqual({ count: 1, total: 1 });
});

const locks = process.platform !== "win32" && process.getuid?.() !== 0;
it.each([
  ["nothing", "verified"], ["extra file", "invalid"], ["other commit", "invalid"], ["attached branch", "invalid"], ["replaced directory", "invalid"], ["missing directory", "invalid"],
  ["filter", "unavailable"], ["damaged index", "unavailable"], ["damaged HEAD", "unavailable"], ["missing commit", "unavailable"], ["missing registration", "unavailable"],
  ...(locks ? [["unreadable folder", "unavailable"], ["unreadable directory", "unavailable"]] as const : []),
] as const)("tells a changed checkout from one it cannot inspect (%s is %s)", async (kind, verification) => {
  const id = await start();
  await checkout(id);
  report(id);
  const path = f.hub("worker.show", { workerId: id }).data.worker.worktreePath!;
  const admin = git("-C", path, "rev-parse", "--absolute-git-dir");
  const locked = kind === "unreadable folder" ? join(path, "private") : path;
  if (kind === "extra file") writeFileSync(join(path, "extra.txt"), "dirty");
  if (kind === "other commit") writeFileSync(join(admin, "HEAD"), git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit-tree", sha + "^{tree}", "-m", "other", "-p", sha) + "\n");
  if (kind === "attached branch") writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n");
  if (kind === "replaced directory") {
    renameSync(path, path + "-old");
    cpSync(path + "-old", path, { recursive: true });
  }
  if (kind === "missing directory") renameSync(path, path + "-old");
  if (kind === "filter") git("config", "filter.demo.clean", "cat");
  if (kind === "damaged index") writeFileSync(join(admin, "index"), "damaged");
  if (kind === "damaged HEAD") writeFileSync(join(admin, "HEAD"), "damaged\n");
  if (kind === "missing commit") writeFileSync(join(admin, "HEAD"), "1".repeat(40) + "\n");
  if (kind === "missing registration") renameSync(admin, admin + "-old");
  if (kind === "unreadable folder") mkdirSync(locked);
  if (kind.startsWith("unreadable")) chmodSync(locked, 0);
  try {
    await verify();
  } finally {
    if (kind.startsWith("unreadable")) chmodSync(locked, 0o755);
  }
  expect(result(id)).toMatchObject({ verification, reason: verification === "verified" ? null : "checkout", reportedVerdict: "PASS" });
  expect((await reviewOf(id)).currentVerdict).toBe(verification === "verified" ? "PASS" : null);
});

it.each(["before", "probed", "written"] as const)("R10 recovers one report and one notification after restart (%s)", async phase => {
  const id = await start();
  await checkout(id);
  report(id);
  const action = verification();
  const pmMessageId = result(id)!.pmMessageId;
  const notices = () => f.db.all("SELECT id FROM actions WHERE type='session.send' AND json_extract(params,'$.messageId')=?", pmMessageId);
  expect(notices()).toHaveLength(0);
  if (phase === "probed") {
    const spy = vi.spyOn(f.ledger, "onReviewVerified").mockImplementationOnce(() => { throw new Error("crash"); });
    await expect(verify(action)).rejects.toThrow("crash");
    spy.mockRestore();
    commit();
  }
  if (phase === "written") await verify(action);
  f.db.run("UPDATE actions SET status='running' WHERE id=?", action.id);
  f.ledger.close();
  const ledger = createLedger(f.db, { pmHomeRoot: join(f.root, "state", "pm-home"), dataHome: join(f.root, "state"), osSandboxed: () => true, now: f.now });
  try {
    ledger.recoverAfterRestart();
    const handler = createReviewVerifyHandler({ ledger, observeReview: vi.fn() });
    f.db.run("UPDATE actions SET status='done' WHERE type!='review.verify' AND status='pending' AND json_extract(params,'$.messageId') IS NOT ?", pmMessageId);
    const executor = createActionExecutor(f.db, ledger, { now: f.now });
    executor.register("review.verify", handler);
    executor.register("session.send", () => ({ kind: "done" }));
    executor.start();
    try {
      await vi.waitFor(() => expect(f.db.get("SELECT status FROM actions WHERE id=?", action.id)).toEqual({ status: "done" }), { timeout: 10000 });
    } finally {
      await executor.stop();
    }
    await handler(action);
    expect(ledger.hubCall(f.pm.sessionId, "worker.show", { workerId: id }).data.review?.result)
      .toMatchObject({ verification: phase === "probed" ? "invalid" : "verified", pmMessageId });
    expect(f.db.all("SELECT pm_message_id FROM worker_review_results")).toHaveLength(1);
    expect(notices()).toHaveLength(1);
    expect(ledger.isSystemMessageCurrent?.(pmMessageId)).toBe(true);
  } finally {
    ledger.close();
  }
});

it("keeps report and verification groups separate across a move, even after normal close", async () => {
  const id = await start({ newGroup: "First" });
  await checkout(id);
  const first = f.hub("worker.show", { workerId: id }).data.worker.taskGroup!.id;
  report(id);
  const second = f.hub("worker.start", { title: "Other", task: "Other", noWorktree: true, newGroup: "Second", requestId: "other" }).data.worker.taskGroup!.id;
  f.hub("group.set", { groupId: second, add: [id], fromGroupId: first });
  await verify();
  f.hub("worker.end", { workerId: id });
  expect(f.ledger.lookupConversations({ ids: [], workerIds: [id] }).conversations[0]!.completion?.taskGroup?.id).toBe(second);
  const evidence = result(id)!;
  expect(evidence).toMatchObject({ groupAtReport: first, groupAtVerification: second, verification: "verified" });
  expect(f.ledger.getMessage(evidence.pmMessageId)?.status).toBe("queued");
  expect(f.hub("group.show", { groupId: second, workerId: id }).data.items).toMatchObject([{
    source: { group: { id: first } }, reviewFact: { sha, verification: "verified" }, reportedVerdict: "PASS",
  }]);
});

it("marks a replaced verified result as history in every group view", async () => {
  const id = await start({ newGroup: "Audit" });
  await checkout(id);
  report(id);
  await verify();
  const groupId = f.hub("worker.show", { workerId: id }).data.worker.taskGroup!.id;
  const views = () => [{ workerId: id }, { section: "active" as const }, { history: true }]
    .map(view => f.hub("group.show", { groupId, ...view }));
  const flagged = () => views().map(({ text, data }) => [text.includes("不再是当前结论"), JSON.stringify(data).includes('"replaced":true')]);
  expect(flagged()).toEqual([[false, false], [false, false], [false, false]]);
  chat(id);
  expect(flagged()).toEqual([[true, true], [true, true], [true, true]]);
  for (const { text } of views()) expect(text).toContain("核验成功");
});

it("runs dispatch, idempotent retry, stale PASS and normal FAIL close through the local CLI", async () => {
  const tokens = createSessionTokens();
  const server = await startAgentApi({ ledger: f.ledger, tokens, runDir: join(f.root, "run"),
    hubSock: process.platform === "win32" ? resolveHubPaths({}, f.root).hubSock : join(f.root, "run", "r.sock") });
  const env = { [ENV_HUB_TOKEN]: tokens.issue(f.pm.sessionId), [ENV_HUB_SOCK]: server.socketPath };
  const cli = async (...args: string[]) => {
    let text = "";
    const stream = { write: (s: string) => { text += s; } };
    const code = await runHub({ argv: ["worker", ...args], env, cwd: f.folder, stdin: () => Readable.from(["Inspect"]),
      stdout: stream, stderr: stream });
    expect(code, text).toBe(HUB_EXIT.ok);
    return text;
  };
  const dispatch = (commit: string) => cli("start", "--title", "Audit", "--review-branch", "main",
    "--expect-commit", commit, "--request-id", commit, "--stdin");
  try {
    await dispatch(sha);
    await dispatch(sha);
    const ids = () => f.db.all<{ id: number }>("SELECT id FROM workers ORDER BY id");
    expect(ids()).toHaveLength(1);
    const id = ids()[0]!.id;
    await checkout(id);
    report(id);
    await verify();
    expect(await cli("show", String(id))).toContain("核验成功");
    const h2 = commit();
    expect(await cli("show", String(id))).toContain("旧结论不适用");
    await cli("end", String(id));
    await dispatch(h2);
    const next = ids()[1]!.id;
    await checkout(next);
    report(next, "FAIL", h2);
    await verify();
    await cli("end", String(next));
    expect(await cli("show", String(next), "--report")).toContain("原报告结论 FAIL");
    expect(ids()).toHaveLength(2);
    expect(f.hub("worker.show", { workerId: next }).data.worker.status).toBe("ended");
  } finally {
    await server.close();
  }
});

it("R5/R9 never accepts review evidence after failed registration or cancellation before a report", async () => {
  const config = join(f.root, "linked");
  git("config", "--file", config, "filter.demo.smudge", "cat");
  const key = "includeIf.gitdir:" + join(f.folder, ".git", "worktrees").replaceAll("\\", "/") + "/**.path";
  git("config", key, config.replaceAll("\\", "/"));
  const id = await start();
  const path = f.ledger.getWorktreeTask(id)!.worktreePath;
  let failure = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    failure = await Promise.resolve(checkout(id, addWorktree, undefined, failure || null)).then(() => "", error => (error as Error).message);
    expect(failure).toContain("filter");
    expect(existsSync(path)).toBe(false);
  }
  f.ledger.onActionFailed({ id: 1, type: "worktree.create", dedupeKey: String(id), params: { workerId: id },
    status: "failed", attempts: 3, nextAttemptAt: 1, lastError: failure, createdAt: 1, updatedAt: 1 }, failure);
  expect(await start()).toBe(id);
  expect(f.hub("worker.show", { workerId: id }).data).toMatchObject({
    worker: { status: "ended" }, review: { snapshot: null, failure, currentVerdict: null },
  });
  git("config", "--unset", key);
  const next = await start({ requestId: "reopen" });
  await checkout(next);
  const turn = f.begin(next);
  f.hub("worker.end", { workerId: next });
  f.emit(next, { type: "agent.text", uuid: "late-" + turn, text: `=== 汇报 ===\n状态: 做完了\n摘要: Late\n结论: PASS\n验证提交: ${sha}\n=== 汇报结束 ===`, at: f.now() });
  f.end(next);
  expect(result(id)).toBeUndefined();
  expect(result(next)).toBeUndefined();
  expect(f.db.all("SELECT id FROM actions WHERE type='review.verify'")).toEqual([]);
});

it("R10 leaves an aborted verification pending and checks the latest target on retry", async () => {
  const id = await start();
  await checkout(id);
  report(id);
  const action = verification();
  const controller = new AbortController();
  const original = reviewTarget.verifyReviewTarget;
  const probe = vi.spyOn(reviewTarget, "verifyReviewTarget").mockImplementationOnce(async (...args) => {
    const check = await original(...args);
    controller.abort();
    return check;
  });
  const handler = createReviewVerifyHandler({ ledger: f.ledger, observeReview: vi.fn(), shutdownSignal: controller.signal });
  try {
    expect(await handler(action)).toMatchObject({ kind: "later", reason: "shutting_down" });
    expect(probe.mock.calls[0]?.[3]).toBe(controller.signal);
    expect(result(id)?.verification).toBe("pending");
    expect(f.ledger.getMessage(result(id)!.pmMessageId)?.status).toBeNull();
  } finally {
    probe.mockRestore();
  }
  const h2 = commit();
  await verify(action);
  expect(result(id)).toMatchObject({ verification: "invalid", check: { observedSha: h2 } });
});

it("R11 checks the live checkout before delivering a queued follow-up to the same process", async () => {
  const id = await start();
  await checkout(id);
  const sessionId = f.sessionOf(id);
  const send = vi.fn(async () => ({ kind: "written" as const }));
  const handler = createSessionSendHandler({
    ledger: f.ledger, driver: { send, start: vi.fn(), end: vi.fn() }, sessions: createSessionStore(f.db),
    tokens: { revoke: vi.fn() }, now: f.now,
  });
  const deliver = async (messageId: number) => {
    const action = listActions(f.db).find(a => a.type === "session.send" && a.params.messageId === messageId);
    if (action?.type !== "session.send") throw new Error("Missing send action");
    await handler(action);
  };
  await deliver(f.messageOf(id));
  expect(send).toHaveBeenCalledOnce();
  report(id);
  const next = f.hub("worker.send", { workerId: id, text: "Recheck" }).data.messageId;
  const path = f.ledger.getLaunchContext(sessionId).reviewWorkspace!.path;
  writeFileSync(join(path, "foreign"), "changed");
  await expect(deliver(next)).rejects.toThrow(/改动/);
  expect(send).toHaveBeenCalledOnce();
  await verify();
  expect(result(id)?.verification).toBe("superseded");
});

it.each(["PASS", "FAIL", "replaced"])("checks review currency at worker completion for %s", async kind => {
  const { id, notice } = await verifiedReview("review", kind === "FAIL" ? "FAIL" : "PASS");
  if (kind === "replaced") chat(id);
  f.hub("worker.end", { workerId: id });
  const view = f.ledger.lookupConversations({ ids: [], workerIds: [id] }).conversations[0]!;
  expect(view.completion).toMatchObject({
    owner: "worker", reportMessageId: notice,
    outcome: kind === "replaced" ? "ended" : kind === "FAIL" ? "review_failed" : "done",
  });
});
