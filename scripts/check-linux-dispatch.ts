import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { Client, makeEnv, waitForStatus, waitUntil } from "../test/e2e/harness.ts";
import { listActions } from "../src/daemon/actions/index.ts";
import { createSessionTokens } from "../src/daemon/agent-api/tokens.ts";
import { attachChildStdio, spawnDetachedChild } from "../src/daemon/driver/child-io.ts";
import { createMultiVendorDriver } from "../src/daemon/driver/multi-driver.ts";
import { forceKill } from "../src/daemon/driver/process.ts";
import { addWorktree, resolveBranchTip } from "../src/daemon/git/index.ts";
import { runGit } from "../src/daemon/git/git.ts";
import { createSessionEndHandler, createWorktreeCreateHandler } from "../src/daemon/handlers.ts";
import { workerOpsFixture } from "../src/daemon/ledger/test-helpers.ts";
import { observeLinux } from "../src/daemon/platform/linux/observer.ts";
import { createSetupRunner, runSetupCommand } from "../src/daemon/setup/setup.ts";
import { createSessionStore, openStore } from "../src/daemon/store/index.ts";
import { createClaudeDriver } from "../src/vendors/claude/driver.ts";
import { createWorkerExit, type BoundLaunch } from "../src/daemon/worker-exit.ts";
import { createProcessLedger } from "../src/daemon/process-ledger.ts";
import { createDaemonSessionScope } from "../src/daemon/session-tmp.ts";
import { createSessionProcessReaper } from "../src/daemon/resources/session-processes.ts";
import { GIT_MAX_BUFFER_BYTES, WORKTREE_INSPECTION_MAX_BYTES } from "../src/shared/limits.ts";

const [root, build, mode] = process.argv.slice(2);
assert(root && /^\/tmp\/dispatch\.\w+$/.test(root) && build && process.env.HOME === root);
assert(mode === "local" || mode === "host");
const actor = join(root, "actor");
const env = makeEnv({ root, isolateUserHome: true });
const stateDir = join(env.home, "state");
const paths = { stateDir, dbFile: join(stateDir, "hub.sqlite") };
const { db } = openStore(paths, { sharedAccess: true });
const { db: reader } = openStore(paths, { sharedAccess: true });
const log = (data: object) => console.log(JSON.stringify(data));

function writer(name: string, useTmp = false) {
  const path = join(root!, name);
  const file = path + ".lock";
  const server = createServer();
  server.listen(path);
  server.unref();
  const connected = once(server, "connection", { signal: AbortSignal.timeout(20_000) }).then(([socket]) => socket as Socket);
  const lock = () => spawnSync(actor, ["probe", file]).status;
  return {
    command: [actor, "fork", path, file].join(" ") + (useTmp ? ' "$TMPDIR/writes"' : ""),
    async write() {
      const socket = await connected;
      const line = once(socket, "data");
      socket.write("W");
      const [pid, parent, sid, clean] = String((await line)[0]).trim().split(" ").map(Number);
      assert(pid && pid === sid && clean === 1 && lock() === 1);
      assert(readFileSync(file, "utf8").includes(`writer ${pid}`));
      log({ name, pid, parent, lock: "held" });
      return parent;
    },
    async release() {
      const socket = await connected;
      socket.end("X");
      await once(socket, "close");
      server.close();
      assert.equal(lock(), 0);
    },
  };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" }).trim();

function init(folder: string, command: string) {
  git(folder, "init", "-q", "-b", "main");
  git(folder, "commit", "--allow-empty", "-qm", "base");
  writeFileSync(join(folder, "pm.txt"), "uncommitted\n");
  mkdirSync(join(folder, ".git/hooks"), { recursive: true });
  writeFileSync(join(folder, ".git/hooks/post-checkout"), "#!/bin/sh\n" + command + "\n", { mode: 0o700 });
}

const launches: Array<{ pid: number; command: string }> = [];
let lastMonitor: ChildProcess | undefined;
let substituteMain = false;
const capture = ((...args: Parameters<typeof spawn>) => lastMonitor = spawn(...args)) as typeof spawn;
const runtime = createWorkerExit(db, (request) => {
  const monitor = observeLinux(capture, build!, request);
  const tree = substituteMain ? monitor.main.then(() => ({ kind: "empty" as const, launchId: request.launchId })) : monitor.tree;
  return { ...monitor, tree, go() {
    assert(reader.get("SELECT 1 FROM worker_pending_launches WHERE launch_id=?", request.launchId));
    launches.push({ pid: monitor.observerPid!, command: request.command });
    return monitor.go();
  } };
});
const f = workerOpsFixture({ workerExit: runtime }, db);
const scopeOf = (state: string) => createDaemonSessionScope({ ledgerFile: join(state, "session-tmp.json") });
const scope = scopeOf(stateDir);
const sessionFiles = {
  sessionTmp: scope.tmp, sideChatMemory: scope.sideChatMemory,
  reapSessionProcesses: createSessionProcessReaper({ db, sessionTmp: scope.tmp, ownerTag: scope.ownerTag, tagNonce: scope.tagNonce }).reapSession,
};
const api = f.api({ workerExit: runtime });
const setup = createSetupRunner({ shell: "/bin/sh" });
const pending = (id: number) => reader.get<{ n: number }>("SELECT registered-settled n FROM worker_executions WHERE worker_id=?", id)!.n;
const waitPending = (id: number, n: number) => waitUntil(`pending=${n}`, () => pending(id) === n ? true : undefined);

async function work(title: string) {
  const response = await api("worker.start", { title, task: "Run" });
  assert.equal(response.statusCode, 200, response.body);
  assert.match(response.json<{ text: string }>().text, /主文件夹里有没提交的改动/);
  const { id } = response.json<{ data: { worker: { id: number } } }>().data.worker;
  const e = runtime.current(id)!;
  assert(e && e.sessionId === f.sessionOf(id));
  return { id, e, launch: runtime.bind(e.sessionId)! };
}

async function local() {
  const hook = writer("git");
  const prep = writer("setup", true);
  const cli = writer("model");
  init(f.folder, hook.command);
  f.hub("project.setup", { command: prep.command + "; echo SETUP; exit 17" });
  const { id, e, launch } = await work("first");
  const action = listActions(db).find((a) => a.type === "worktree.create" && a.params.workerId === id);
  assert(action?.type === "worktree.create");
  const handler = createWorktreeCreateHandler({
    addWorktree, workerExit: runtime, ledger: f.ledger, setup, setupLogPath: () => join(root!, "setup.log"),
    resolveTip: resolveBranchTip, probePr: async () => null, sessionTmp: scope.tmp, sessionTagEnv: scope.ownerEnv,
  });
  assert.deepEqual(await handler(action), { kind: "done" });
  await waitUntil("first turn", () => db.get("SELECT 1 FROM workers WHERE id=? AND base_commit IS NOT NULL", id));
  assert.match(readFileSync(join(root!, "setup.log"), "utf8"), /SETUP[\s\S]*failed.*17/);
  const cwd = db.get<{ cwd: string }>("SELECT cwd FROM agent_sessions WHERE id=?", e.sessionId)!.cwd;
  assert.equal(git(cwd, "rev-parse", "HEAD"), git(f.folder, "rev-parse", "HEAD"));
  assert.equal(git(f.folder, "branch", "--show-current"), "main");
  assert.equal(git(f.folder, "status", "--porcelain"), "?? pm.txt");
  assert.equal(readFileSync(join(f.folder, "pm.txt"), "utf8"), "uncommitted\n");
  assert(!existsSync(join(cwd, "pm.txt")));
  assert.equal(await hook.write(), launches[4]?.pid);
  assert.equal(await prep.write(), launches[5]?.pid);
  const model = (script: string) => spawnDetachedChild({
    launch, vendor: "claude", binaryPath: "/bin/sh", command: "/bin/sh", args: ["-c", script],
    cwd, driverEnv: {}, extraEnv: {}, assertRunning() {}, isShuttingDown: () => false,
  });
  const child = await model(`read input; echo "$input"; ${cli.command}; exit 37`);
  const lines: string[] = [];
  const drained = new Promise((resolve) => attachChildStdio(child, { stderr: "" }, {
    onLine: (line) => lines.push(line), redactText: (line) => line, onExitDrained: (code, signal) => resolve({ code, signal }),
  }));
  child.stdin.end("request\n");
  assert.deepEqual(await drained, { code: 37, signal: null });
  assert.deepEqual(lines, ["request"]);
  assert.equal(await cli.write(), launches[6]?.pid);
  await waitPending(id, 3);
  log({ id, main: 37, setup: 17, drained: true, launches, pending: pending(id) });
  const peer = spawn(actor, ["hold"], { cwd, detached: true });
  await once(peer.stdout, "data");
  const retry = await model(`exec ${actor} hold`);
  assert("main" in retry);
  await once(retry.stdout, "data");
  await forceKill(retry);
  assert.deepEqual(await retry.main, { code: null, signal: "SIGKILL" });
  retry.stdout.resume();
  retry.stderr.resume();
  await waitPending(id, 3);
  let starts = 0;
  const driverOptions = {
    store: createSessionStore(db), workerExit: runtime, executablePath: actor,
    prepareLaunch: async () => { starts++; throw new Error("fixture boundary"); },
  };
  const driver = createClaudeDriver(driverOptions);
  await assert.rejects(driver.start(e.sessionId), /fixture boundary/);
  assert.equal(starts, 1);
  const release = await driver.acquireSessionExclusive(e.sessionId);
  assert(release);
  const queued = await driver.send(e.sessionId, { source: "user", messageIds: [f.messageOf(id)], text: "during lease" });
  assert.equal(queued.kind, "queued");
  const d = runtime.drain(e)!;
  release();
  await assert.rejects(driver.start(e.sessionId), /Worker launch blocked/);
  assert.equal(starts, 1);
  await assert.rejects(model("touch early"));
  assert(!existsSync(join(cwd, "early")));
  assert(!runtime.seal(d, () => true));
  assert(runtime.resume(d));
  f.hub("worker.end", { workerId: id });
  const end = listActions(db).find((a) => a.type === "session.end" && a.params.sessionId === e.sessionId);
  assert(end?.type === "session.end");
  const tokens = createSessionTokens();
  const token = tokens.issue(e.sessionId);
  const tmp = scope.tmp.get(e.sessionId)!;
  const memory = scope.sideChatMemory.allocate(e.sessionId).path;
  await createSessionEndHandler({ ledger: f.ledger, driver, setup, tokens, workerExit: runtime, ...sessionFiles })(end);
  assert.equal(tokens.resolve(token), null);
  assert.equal(driverOptions.store.get(e.sessionId)?.status, "ended");
  for (const [i, w] of [hook, prep, cli].entries()) {
    assert.deepEqual(runtime.read(e), { state: "busy", reason: "pending" });
    assert(!f.ledger.isWorkerCleanable(id));
    assert(existsSync(tmp) && existsSync(memory) && existsSync(cwd));
    await w.write();
    if (w === prep) assert.equal(readFileSync(join(tmp, "writes"), "utf8").trim().split("\n").length, 2);
    await w.release();
    await waitPending(id, 2 - i);
  }
  await waitUntil("sealed", () => runtime.read(e).state === "confirmed" ? true : undefined);
  await waitUntil("session files removed", () => !existsSync(tmp) && !existsSync(memory) || undefined);
  log({ id, tmp, memory, writableAfterEnd: true, removed: true });
  assert(f.ledger.isWorkerCleanable(id));
  await driver.shutdown();
  assert.equal(peer.exitCode, null);
  peer.stdin.end("x");
  assert.deepEqual(await once(peer, "close"), [0, null]);
  log({ id, state: runtime.read(e), peerExited: true, starts, revoked: true });
}

async function interrupt() {
  const { id, e, launch } = await work("interrupted");
  const marker = join(root!, "cancelled");
  const abort = new AbortController();
  const result = runSetupCommand({ launch, signal: abort.signal, command: `touch ${marker}; exec /bin/sleep 15`,
    cwd: f.folder, rootPath: f.folder, shell: "/bin/sh", logPath: marker + ".log" });
  await waitUntil("setup running", () => existsSync(marker) || undefined);
  abort.abort();
  assert.equal((await result).kind, "stopped");
  await waitPending(id, 0);
  const timed = await runSetupCommand({ launch, command: "exec /bin/sleep 15", timeoutMs: 100,
    cwd: f.folder, rootPath: f.folder, shell: "/bin/sh", logPath: marker + ".log" });
  assert.equal(timed.kind, "timeout");
  await waitPending(id, 0);
  const gate = { command: "/bin/sh", args: ["-c", "touch early"], env: {}, cwd: f.folder, mode: "session" as const };
  const attempt = launch.start(gate);
  const d = runtime.drain(e)!;
  await assert.rejects(attempt);
  assert(runtime.resume(d));
  assert(!existsSync(join(f.folder, "early")));
  const delivered = launches.length;
  let permit = true;
  await assert.rejects(launch.start(gate, () => {
    if (pending(id)) permit = false;
    return permit;
  }));
  await waitPending(id, 0);
  assert(!permit && !existsSync(join(f.folder, "early")));
  assert.equal(launches.length, delivered);
  const survivor = writer("shutdown");
  const target = await launch.start({ ...gate, command: actor, args: ["wrapped", join(root!, "shutdown"), join(root!, "shutdown.lock")] });
  await once(target.stdout, "data");
  assert.equal(pending(id), 1);
  const ledger = createProcessLedger({ file: join(root!, "children.json"), kill: async () => assert.fail("observer signalled") });
  await survivor.write();
  runtime.stopLaunching();
  await ledger.shutdown({ observed: runtime, timeoutMs: 100 });
  assert.deepEqual(await target.main, { code: null, signal: "SIGKILL" });
  assert.equal(pending(id), 1);
  await survivor.write();
  await runtime.close();
  await survivor.release();
  await runtime.shutdown();
  assert.equal(pending(id), 1);
  log({ id, stopped: true, raceBlocked: true, pending: pending(id) });
  db.run("INSERT INTO session_background_tasks VALUES(?, 1)", e.sessionId);
  return e;
}

async function restart() {
  const { peerSession, retained } = await faults();
  const e = await interrupt();
  await setup.shutdown();
  f.ledger.close();
  db.close();
  env.setScript({ defaultTurn: { steps: [{ text: "peer completed" }] } });
  for (let boot = 1; boot <= 2; boot++) {
    const daemon = await env.start({ main: daemonMain(env.dir, boot === 2) });
    try {
      const client = await Client.login(daemon);
      const pm = await client.createPm({ name: "peer" + boot, persona: "" });
      await waitForStatus(client, await client.post(pm.conversationId, "ordinary-" + boot), "replied");
      assert(env.stdinTexts().some((t) => t.includes("ordinary-" + boot)));
      assert.equal(env.procsOf(e.sessionId).length, 0);
      assert.equal(env.procsOf(peerSession).length, 0);
      assert.equal(pending(e.workerId), 1);
      assert(reader.get("SELECT 1 FROM session_background_tasks WHERE session_id=?", e.sessionId));
      assert(!reader.get("SELECT 1 FROM workers WHERE id=? AND base_commit IS NOT NULL", e.workerId));
      assert(!reader.get("SELECT 1 FROM actions WHERE type='worktree.create' AND status IN ('pending','running') AND json_extract(params,'$.workerId')=?", e.workerId));
      assert.deepEqual(createWorkerExit(reader).read(e), { state: "unknown", reason: "interrupted" });
      assert(retained.every(existsSync));
      log({ boot, observerInstalled: boot === 2, peerReplied: pm.pmId, pending: pending(e.workerId), replay: 0, retained });
    } finally {
      assert.equal((await daemon.terminate()).code, 0);
    }
  }
}

async function commandResults() {
  const { launch, id } = await work("commands");
  await lateGitStops(launch);
  for (const args of [["rev-parse", "HEAD"], ["rev-parse", "--verify", "missing"]]) {
    const direct = await runGit(f.folder, args, 5000);
    const observed = await runGit(f.folder, args, 5000, undefined, undefined, undefined, false, launch);
    assert.deepEqual(observed, direct);
    log({ git: args, result: direct.code });
  }
  const marker = join(root!, "git-started");
  const fifo = join(root!, "git-stop");
  execFileSync("mkfifo", [fifo]);
  const args = ["-c", `alias.hold=!exec >/dev/null 2>&1; touch ${marker}; read x <${fifo}`, "hold"];
  const controller = new AbortController();
  const aborted = assert.rejects(runGit(f.folder, args, 5000, undefined, undefined, controller.signal, false, launch), { name: "AbortError" });
  await waitUntil("git alias", () => existsSync(marker) || undefined);
  controller.abort();
  await aborted;
  assert.equal(pending(id), 1);
  writeFileSync(fifo, "release\n");
  await waitPending(id, 0);
  log({ gitAbort: true, helperReleased: true });
}

async function lateGitStops(launch: BoundLaunch) {
  await waitPending(launch.execution.workerId, 0);
  const fifo = join(root!, "git-exit");
  execFileSync("mkfifo", [fifo]);
  const head = git(f.folder, "rev-parse", "HEAD");
  for (const isolated of [true, false]) {
    const limit = isolated ? WORKTREE_INSPECTION_MAX_BYTES : GIT_MAX_BUFFER_BYTES;
    for (const fd of [1, 2]) {
      const args = ["-c", `alias.bound=!head -c ${limit + 1} /dev/zero >&${fd}; read x <${fifo}`, "bound"];
      let closed: Promise<void> | undefined;
      const result = runGit(f.folder, args, 15_000, {}, undefined, undefined, isolated, {
        ...launch,
        async start(...params) {
          const target = await launch.start(...params);
          const observer = lastMonitor!;
          return { ...target, signal(sig) {
            assert.equal(sig, "SIGKILL");
            assert(!closed);
            closed = once(observer, "close").then(([code]) => {
              assert.equal(code, 0);
              assert.equal((observer.stdio[3]!.errored as NodeJS.ErrnoException)?.code, "EPIPE");
            });
            // Let Git finish naturally, then queue the stop before JS can read main.
            writeFileSync(fifo, "release\n");
            execFileSync(actor, ["wait-exit", String(observer.pid)]);
            return target.signal(sig);
          } };
        },
      });
      await assert.rejects(result, { kind: "git_failed", message: "git 输出超过上限" });
      assert(closed);
      await closed;
      const state = runtime.read(launch.execution);
      log({ limit, fd, lateStop: state });
      assert.deepEqual(state, { state: "busy", reason: "open" });
      const next = await runGit(f.folder, ["rev-parse", "HEAD"], 5000, {}, undefined, undefined, isolated, launch);
      assert.equal(next.code, 0);
      assert.equal(next.stdout.trim(), head);
      await waitPending(launch.execution.workerId, 0);
    }
  }
}

async function faults() {
  const { e, launch, id } = await work("lost");
  const args = { command: actor, args: ["hold"], cwd: f.folder, env: {}, mode: "session" as const };
  const target = await launch.start(args);
  await once(target.stdout, "data");
  const control = lastMonitor!.stdio[3]!;
  control.destroy();
  assert.deepEqual(await target.main, { code: null, signal: null });
  target.stdin!.end("x");
  await once(lastMonitor!, "close");
  assert.deepEqual(runtime.read(e), { state: "unknown", reason: "lost" });
  await assert.rejects(launch.start(args));
  assert.equal(pending(id), 1);
  log({ disconnect: runtime.read(e), id });
  const retained = [scope.tmp.allocate(e.sessionId), scope.sideChatMemory.allocate(e.sessionId).path];
  f.hub("worker.end", { workerId: id });
  const end = listActions(db).find((a) => a.type === "session.end" && a.params.sessionId === e.sessionId);
  assert(end?.type === "session.end");
  await createSessionEndHandler({ ledger: f.ledger, driver: createMultiVendorDriver({ store: createSessionStore(db), drivers: {} }),
    tokens: createSessionTokens(), workerExit: runtime, ...sessionFiles })(end);
  assert(retained.every(existsSync) && !f.ledger.isWorkerCleanable(id));
  const peer = f.hub("worker.start", { title: "Independent", task: "Other", noWorktree: true }).data.worker;
  const peerSession = f.sessionOf(peer.id);
  assert(runtime.allowed(peerSession));
  assert.equal(runtime.bind(peerSession), undefined);
  f.hub("worker.end", { workerId: peer.id });
  // This fixture has no executor to finish session.end before restart replays session.start.
  await createMultiVendorDriver({ store: createSessionStore(db), drivers: {} }).end(peerSession);

  const bad = await work("negative");
  const orphan = writer("negative");
  substituteMain = true;
  const wrong = await bad.launch.start({ ...args, command: "/bin/sh", args: ["-c", orphan.command] });
  substituteMain = false;
  assert.equal((await wrong.main).code, 0);
  await waitPending(bad.id, 0);
  const early = runtime.seal(runtime.drain(bad.e)!, () => true);
  await orphan.write();
  assert.throws(() => assert(!early, "released while locked"), /released while locked/);
  log({ negative: "main instead of tree", early, lock: "held" });
  await orphan.release();
  return { peerSession, retained };
}

function daemonMain(dir: string, observed = true) {
  const main = join(dir, "entry.mjs");
  const source = (path: string) => JSON.stringify(new URL("../src/daemon/" + path, import.meta.url).href);
  // Only the synchronous availability probe gets its own subreaper. Restore PATH before any dispatch.
  writeFileSync(join(dir, "bwrap"), `#!/bin/sh
    export PATH="\${PATH#*:}"
    exec python3 -I test/linux/reap.py probe "${dir}/probe-$PPID.json" "$@"
  `, { mode: 0o700 });
  writeFileSync(main, `import { spawn } from "node:child_process";
    import { readFileSync } from "node:fs";
    import { homedir } from "node:os";
    import { runDaemonProcess } from ${source("entry.ts")};
    import { osSandboxAvailable } from ${source("driver/write-scope.ts")};
    import { observeLinux } from ${source("platform/linux/observer.ts")};
    const path = process.env.PATH;
    process.env.PATH = "${dir}:" + path;
    const available = osSandboxAvailable();
    process.env.PATH = path;
    const probe = JSON.parse(readFileSync("${dir}/probe-" + process.pid + ".json", "utf8"));
    if (probe.exit < 0 || probe.children.some(([, status]) => status !== 0) ||
        (probe.exit === 0) !== available || (${mode === "host"} && !available)) {
      throw new Error("Sandbox probe failed: " + JSON.stringify(probe));
    }
    if (${observed}) {
      await runDaemonProcess({ userHome: homedir(), observeWorker: request => observeLinux(spawn, ${JSON.stringify(build)}, request) });
    } else await import(${source("main.ts")});`);
  return main;
}

async function dispatch(withModel: boolean) {
  const hostEnv = makeEnv({ root, isolateUserHome: true });
  const main = daemonMain(hostEnv.dir);
  const folder = join(hostEnv.dir, "repo");
  mkdirSync(folder);
  const hook = writer("host-hook-" + withModel);
  const prep = writer("host-setup-" + withModel, true);
  init(folder, hook.command);
  hostEnv.setScript({ sessions: [
    { role: "pm", script: { defaultTurn: { steps: [{ text: "Ready" }] } } },
    { role: "worker", script: { defaultTurn: { steps: [{ bash: "echo worker > output" }, { text: "Done" }] } } },
  ] });
  const daemon = await hostEnv.start({ main });
  const stateDir = join(hostEnv.home, "state");
  const { db } = openStore({ stateDir, dbFile: join(stateDir, "hub.sqlite") }, { sharedAccess: true });
  try {
    const client = await Client.login(daemon);
    const pm = await client.createPm({ name: "Linux", persona: "", folder });
    await waitForStatus(client, await client.post(pm.conversationId, "Begin"), "replied");
    const session = (await client.state()).sessions.find((s) => s.conversationId === pm.conversationId)!;
    const pmPid = hostEnv.procsOf(session.sessionId).at(-1)!.pid;
    const hub = async (args: string[], stdin?: string) => {
      const result = await hostEnv.runHub(pmPid, args, { stdin });
      assert.equal(result.code, 0, result.stderr + result.stdout);
      return result.stdout;
    };
    await hub(["project", "setup", "--stdin"], prep.command + (withModel ? "; exit 17" : "; exec /bin/sleep 30"));
    const receipt = await hub(["worker", "start", "--title", "Check", "--stdin"], "Write output");
    assert.match(receipt, /主文件夹里有没提交的改动/);
    const row = db.get<{ id: number; path: string; sid: number }>(
      "SELECT w.id,w.worktree_path path,x.session_id sid FROM workers w JOIN worker_executions x ON x.worker_id=w.id")!;
    assert(row);
    const counts = () => db.get<{ phase: string; registered: number; settled: number }>(
      "SELECT phase,registered,settled FROM worker_executions WHERE worker_id=?", row.id)!;
    const output = join(row.path, "output");
    if (withModel) {
      await waitUntil("Worker wrote output", () => existsSync(output) || undefined, 20_000);
      assert.equal(readFileSync(output, "utf8"), "worker\n");
      assert.equal(hostEnv.procsOf(row.sid).length, 1);
      assert(hostEnv.stdinTextsOf(hostEnv.procsOf(row.sid)[0]!.pid)[0]?.includes("17"));
    }
    await hook.write();
    await prep.write();
    const tmp = scopeOf(stateDir).tmp.get(row.sid)!;
    const writes = () => readFileSync(join(tmp, "writes"), "utf8").trim().split("\n").length;
    assert.equal(writes(), 1);
    await hub(["worker", "end", String(row.id)]);
    await waitUntil("draining", () => counts().phase === "draining" && counts().registered - counts().settled === 2 || undefined);
    assert.equal(counts().registered, withModel ? 7 : 6);
    assert.equal(hostEnv.procsOf(row.sid).length, withModel ? 1 : 0);
    assert(existsSync(tmp) && existsSync(row.path));
    log({ dispatch: row, withModel, ...counts(), tmp });
    await hook.write();
    await hook.release();
    await waitUntil("hook exited", () => counts().registered - counts().settled === 1 || undefined);
    await prep.write();
    assert.equal(writes(), 2);
    assert.equal(counts().phase, "draining");
    await prep.release();
    await waitUntil("sealed", () => counts().phase === "sealed" || undefined);
    await waitUntil("temporary directory removed", () => !existsSync(tmp) || undefined);
    assert(existsSync(row.path));
    assert.equal(counts().registered, counts().settled);
    assert.equal(readFileSync(join(folder, "pm.txt"), "utf8"), "uncommitted\n");
    assert(!existsSync(join(row.path, "pm.txt")));
    log({ dispatch: row, withModel, ...counts(), tmp, writableAfterEnd: true, removed: true });
  } finally {
    db.close();
    assert.equal((await daemon.terminate()).code, 0);
  }
}

await local();
await commandResults();
await restart();
reader.close();
if (mode === "host") {
  await dispatch(false);
  await dispatch(true);
}
