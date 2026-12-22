import { makeHarness } from "../driver/test-helpers.ts";
import { DriverError } from "../../shared/driver.ts";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { devNull } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ActionHandler, AnyActionRow } from "../../shared/actions.ts";
import { createActionExecutor, listActions } from "../actions/index.ts";
import { createSessionStore } from "../store/index.ts";
import { addWorktree } from "../git/git.ts";
import * as targets from "../git/review-target.ts";
import * as checkoutGuard from "../git/review-checkout.ts";
import { createReviewVerifyHandler, createSessionSendHandler, createSessionStartHandler, createWorktreeCreateHandler } from "../handlers.ts";
import { workerOpsFixture } from "./test-helpers.ts";

vi.mock("../../shared/task-groups.ts", async original => {
  const shared = await original<typeof import("../../shared/task-groups.ts")>();
  return { ...shared, WORK_CAPABILITIES: { ...shared.WORK_CAPABILITIES, review: true } };
});

const block = vi.hoisted(() => ({ command: "", ready: () => {} }));
vi.mock("node:child_process", async original => {
  const cp = await original<typeof import("node:child_process")>();
  return { ...cp, execFile: (file: string, args: string[], ...rest: unknown[]) => {
    if (!block.command || !args.includes(block.command)) return Reflect.apply(cp.execFile, cp, [file, args, ...rest]);
    block.command = "";
    const child = Reflect.apply(cp.execFile, cp, [process.execPath, ["-e", "process.stdin.resume(); process.stdout.write('ready')"], ...rest]);
    child.stdout!.once("data", () => { block.ready(); child.stdin!.end(); });
    return child;
  } };
});

let f: ReturnType<typeof workerOpsFixture>;
let controller: AbortController;
let sha: string;
const fail = () => { throw new Error("unexpected graph or setup"); };
const git = (...args: string[]) => execFileSync("git", args, { cwd: f.folder, encoding: "utf8" }).trim();
const jobs = () => listActions(f.db);
const status = (id: number) => f.hub("worker.show", { workerId: id }).data.worker.status;
const pending = { status: "pending", attempts: 2, lastError: "prior" };
const done = { status: "done", attempts: 2, lastError: null };

beforeEach(() => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  f = workerOpsFixture({ readonlyKernelSandboxed: () => true });
  controller = new AbortController();
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=t@example.org", "commit", "--allow-empty", "-qm", "base");
  sha = git("rev-parse", "HEAD");
});

afterEach(async () => {
  block.command = "";
  block.ready = () => {};
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await f.close();
});

async function start(review = true) {
  const response = await f.api()("worker.start", { title: "Inspect", task: "Check",
    ...(review ? { requestId: "inspect", review: { branch: "main", expectedCommit: sha } } : {}) });
  expect(response.json()).toMatchObject({ ok: true });
  return response.json().data.worker.id as number;
}

type Job = "worktree.create" | "session.start" | "session.send" | "review.verify";
function seed(type: Job) {
  const row = jobs().find(a => a.type === type)!;
  f.db.run("UPDATE actions SET attempts=2,last_error='prior',next_attempt_at=0 WHERE id=?", row.id);
}

async function run<T extends Job>(type: T, handler: ActionHandler<T>, checkAction?: (action: AnyActionRow) => boolean) {
  const executor = createActionExecutor(f.db, f.ledger, { now: f.now, concurrency: 1, checkAction });
  let stop!: (value: Promise<void>) => void;
  const stopped = new Promise<void>(resolve => { stop = resolve; });
  executor.register(type, async action => {
    try { return await handler(action); }
    finally { stop(executor.stop()); }
  });
  executor.start();
  await stopped;
  return jobs().find(a => a.type === type)!;
}

function checkout(add = addWorktree) {
  return createWorktreeCreateHandler({
    ledger: f.ledger, resolveTip: fail, probePr: fail, addWorktree: add,
    setup: { start: fail }, setupLogPath: fail, shutdownSignal: controller.signal,
  });
}

function restart() {
  controller = new AbortController();
  f.ledger.recoverAfterRestart();
  f.advance(60_000);
}

it.each(["probe", "read-tree", "after add", "symbolic-ref"] as const)("preserves the third attempt across shutdown during %s and starts exactly once", async stage => {
  const id = await start();
  const path = f.ledger.getWorktreeTask(id)!.worktreePath;
  seed("worktree.create");
  const original = targets.verifyReviewRefs;
  if (stage === "probe") vi.spyOn(targets, "verifyReviewRefs").mockImplementationOnce(async (...args) => {
    const check = await original(...args);
    controller.abort();
    return check;
  });
  if (stage === "read-tree" || stage === "symbolic-ref") {
    block.command = stage;
    block.ready = () => controller.abort();
  }
  const first = await run("worktree.create", checkout(async options => {
    const added = await addWorktree(options);
    if (stage === "after add") controller.abort();
    return added;
  }));
  expect(first).toMatchObject(pending);
  expect(status(id)).toBe("open");
  expect(existsSync(path)).toBe(stage === "after add" || stage === "symbolic-ref");
  expect(jobs().some(a => a.type === "session.send")).toBe(false);
  restart();
  expect(await run("worktree.create", checkout())).toMatchObject({ ...done, id: first.id });
  expect(git("-C", path, "rev-parse", "HEAD")).toBe(sha);
  expect(jobs().filter(a => a.type === "session.send")).toMatchObject([{ params: { messageId: f.messageOf(id) } }]);
  expect(jobs().filter(a => a.type === "session.start")).toHaveLength(1);
});

it.each(["success", "failure", "different signal", "ordinary"] as const)("keeps the normal third attempt outcome for %s", async mode => {
  const id = await start(mode !== "ordinary");
  seed("worktree.create");
  const row = await run("worktree.create", checkout(async options => {
    if (mode === "success") return addWorktree(options);
    controller.abort();
    if (mode === "different signal") throw new DOMException("real failure", "AbortError");
    throw new Error("real failure");
  }));
  expect(row).toMatchObject(mode === "success" ? done : { status: "failed", attempts: 3, lastError: "real failure" });
  expect(status(id)).toBe(mode === "success" ? "open" : "ended");
});

it.each(["stale", "closed"] as const)("does not resurrect a %s review when shutdown overlaps cancellation", async mode => {
  const id = await start();
  seed("worktree.create");
  let current = true;
  const original = targets.verifyReviewRefs;
  vi.spyOn(targets, "verifyReviewRefs").mockImplementationOnce(async (...args) => {
    const check = await original(...args);
    if (mode === "closed") f.hub("worker.end", { workerId: id });
    else current = false;
    controller.abort();
    return check;
  });
  const row = await run("worktree.create", checkout(), () => current);
  expect(row.status).toBe("done");
  expect(status(id)).toBe("ended");
  restart();
  expect(jobs().some(a => a.type === "session.send" && a.params.sessionId === f.sessionOf(id))).toBe(false);
});

it("keeps the queued brief on shutdown during its live directory check, then sends it once", async () => {
  const id = await start();
  await run("worktree.create", checkout());
  const send = vi.fn(async () => {
    f.emit(id, { type: "message.delivered", messageIds: [f.messageOf(id)], at: f.now() });
    return { kind: "written" as const };
  });
  const driver = { send, start: vi.fn(), end: vi.fn() };
  const sendHandler = () => createSessionSendHandler({ driver, ledger: f.ledger, sessions: createSessionStore(f.db),
    tokens: { revoke: vi.fn() }, now: f.now, shutdownSignal: controller.signal });
  await run("session.start", createSessionStartHandler({ driver, ledger: f.ledger }));
  seed("session.send");
  block.command = "--ignored";
  block.ready = () => controller.abort();
  const first = await run("session.send", sendHandler());
  expect(first).toMatchObject(pending);
  expect(f.ledger.getMessage(f.messageOf(id))?.status).toBe("queued");
  restart();
  expect(await run("session.send", sendHandler())).toMatchObject({ ...done, id: first.id });
  expect(send).toHaveBeenCalledOnce();
});

it("defers when the real driver closes during the pre-spawn checkout guard and starts the replacement once", async () => {
  const id = await start();
  await run("worktree.create", checkout());
  seed("session.start");
  const reviewWorkspace = f.ledger.getLaunchContext(f.sessionOf(id)).reviewWorkspace!;
  const harness = () => makeHarness({ driver: {
    store: createSessionStore(f.db),
    prepareLaunch: async () => ({ env: {}, fingerprint: "review", promptFile: "unused", reviewWorkspace }),
  } });
  const first = harness();
  try {
    const guard = checkoutGuard.assertReviewWorkspace;
    vi.spyOn(checkoutGuard, "assertReviewWorkspace").mockImplementationOnce(async (...args) => {
      await guard(...args);
      controller.abort();
      await first.driver.shutdown();
    });
    const handler = createSessionStartHandler({ driver: first.driver, ledger: f.ledger, shutdownSignal: controller.signal });
    expect(await run("session.start", handler)).toMatchObject(pending);
    expect(first.argvs()).toHaveLength(0);
  } finally {
    await first.cleanup();
  }
  restart();
  const next = harness();
  try {
    next.driver.onEvent((sessionId, event) => f.ledger.applyDriverEvent(sessionId, event));
    const handler = createSessionStartHandler({ driver: next.driver, ledger: f.ledger, shutdownSignal: controller.signal });
    expect(await run("session.start", handler)).toMatchObject(done);
    const sendHandler = createSessionSendHandler({ driver: next.driver, ledger: f.ledger, sessions: createSessionStore(f.db),
      tokens: { revoke: vi.fn() }, now: f.now, shutdownSignal: controller.signal });
    await run("session.send", sendHandler);
    await next.waitFor("session.started");
    expect(next.of("session.started")).toHaveLength(1);
    expect(next.stdinTexts()).toHaveLength(1);
  } finally {
    await next.cleanup();
  }
});

it.each(["shutdown", "interrupt", "failure"] as const)("uses the actual startup outcome when closing concurrently (%s)", async reason => {
  await start();
  await run("worktree.create", checkout());
  seed("session.start");
  const driver = { send: vi.fn(), end: vi.fn(), start: async () => {
    controller.abort();
    if (reason !== "failure") throw DriverError.closedBefore("init", reason);
    throw new DriverError("spawn_failed", "real startup failure");
  } };
  const row = await run("session.start", createSessionStartHandler({ driver, ledger: f.ledger, shutdownSignal: controller.signal }));
  expect(row).toMatchObject(reason === "shutdown" ? pending : {
    status: "failed", attempts: 3, lastError: expect.stringContaining(reason === "failure" ? "real startup failure" : "interrupt"),
  });
});

async function reported() {
  const id = await start();
  await run("worktree.create", checkout());
  const turn = f.begin(id);
  const text = `=== 汇报 ===\n状态: 做完了\n摘要: Checked\n结论: PASS\n验证提交: ${sha}\n=== 汇报结束 ===`;
  f.emit(id, { type: "agent.text", uuid: "reply-" + turn, text, at: f.now() });
  f.end(id);
  seed("review.verify");
  return id;
}
const verifier = () => createReviewVerifyHandler({ ledger: f.ledger, observeReview: fail, shutdownSignal: controller.signal });
const evidence = (id: number) => f.hub("worker.show", { workerId: id }).data.review!.result!;
const notices = (id: number) => jobs().filter(a => a.type === "session.send" && a.params.messageId === evidence(id).pmMessageId);

it.each(["for-each-ref", "symbolic-ref", "--ignored"])("keeps the last verification attempt when shutdown interrupts %s, then settles the report once", async stage => {
  const id = await reported();
  block.command = stage;
  block.ready = () => controller.abort();
  const first = await run("review.verify", verifier());
  expect(first).toMatchObject(pending);
  expect(evidence(id).verification).toBe("pending");
  expect(notices(id)).toEqual([]);
  restart();
  expect(await run("review.verify", verifier())).toMatchObject({ ...done, id: first.id });
  expect(evidence(id)).toMatchObject({ verification: "verified", reportedVerdict: "PASS", sha });
  expect(notices(id)).toHaveLength(1);
});

it("still records a real third verification failure during shutdown instead of deferring it", async () => {
  const id = await reported();
  vi.spyOn(targets, "verifyReviewTarget").mockImplementationOnce(async () => {
    controller.abort();
    throw new DOMException("real failure", "AbortError");
  });
  expect(await run("review.verify", verifier())).toMatchObject({ status: "failed", attempts: 3, lastError: "real failure" });
  expect(evidence(id)).toMatchObject({ verification: "unavailable", reportedVerdict: "PASS" });
  expect(notices(id)).toHaveLength(1);
});
