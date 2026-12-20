import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { Client, firstPidOfConversation, makeEnv, waitForStatus, waitUntil } from "../test/e2e/harness.ts";
import { createActionExecutor } from "../src/daemon/actions/executor.ts";
import { createSessionTokens } from "../src/daemon/agent-api/tokens.ts";
import { spawnDetachedChild } from "../src/daemon/driver/child-io.ts";
import { forceKill } from "../src/daemon/driver/process.ts";
import { createDaemonSessionScope } from "../src/daemon/session-tmp.ts";
import { createSessionProcessReaper } from "../src/daemon/resources/session-processes.ts";
import { createMultiVendorDriver } from "../src/daemon/driver/multi-driver.ts";
import { FAKE_CLAUDE } from "../src/daemon/driver/test-helpers.ts";
import { addWorktree, resolveBranchTip } from "../src/daemon/git/index.ts";
import { createSessionEndHandler, createSessionSendHandler, createSessionStartHandler, createWorktreeCreateHandler } from "../src/daemon/handlers.ts";
import { workerOpsFixture } from "../src/daemon/ledger/test-helpers.ts";
import { observeLinux } from "../src/daemon/platform/linux/observer.ts";
import { createSetupRunner } from "../src/daemon/setup/setup.ts";
import { createSessionStore, openStore, type Db } from "../src/daemon/store/index.ts";
import { createWorkerExit } from "../src/daemon/worker-exit.ts";
import { parseHubEndpoint, post } from "../src/hub/transport.ts";
import type { AgentSessionRow } from "../src/shared/domain.ts";
import { ENV_HUB_SOCK, ENV_HUB_TOKEN, hubPath } from "../src/shared/hub.ts";
import { ClaudeDriver } from "../src/vendors/claude/driver.ts";

const [root, build, mode] = process.argv.slice(2);
assert(root && /^\/tmp\/release\.\w+$/.test(root) && build && process.env.HOME === root);
assert(mode === "local" || mode === "host");
const actor = join(root, "actor");
const attempts = join(root, "attempts");
const log = (data: object) => console.log(JSON.stringify({ at: Date.now(), ...data }));

function writer(name: string) {
  const path = join(root!, name);
  const file = path + ".writes";
  const server = createServer().listen(path);
  server.unref();
  const connected = once(server, "connection", { signal: AbortSignal.timeout(20_000) }).then(([socket]) => socket as Socket);
  return {
    command: `echo ${name} >> ${attempts}; ${actor} fork ${path} ${file}`,
    async write() {
      const socket = await connected;
      const line = once(socket, "data");
      socket.write("W");
      const [pid, parent, sid, clean] = String((await line)[0]).trim().split(" ").map(Number);
      assert(pid && pid === sid && clean === 1 && readFileSync(file, "utf8").includes(`writer ${pid}`));
      log({ name, pid, parent, wrote: true });
    },
    async release() {
      const socket = await connected;
      socket.end("X");
      await once(socket, "close");
      server.close();
    },
  };
}

const hook = writer("hook");
const prep = writer("setup");
function init(cwd: string) {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd });
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  writeFileSync(join(cwd, ".git/hooks/post-checkout"), "#!/bin/sh\n" + hook.command + "\n", { mode: 0o700 });
}

const request = (title: string) => ({ title, task: "Use lab", vendor: "claude", slot: "lab", requestId: title });
function evidence(db: Db) {
  const row = () => db.get<{ worker: number; sid: number; exec: string; phase: string; pending: number; held: string | null }>(
    `SELECT x.worker_id worker,x.session_id sid,x.execution_id exec,x.phase,registered-settled pending,h.execution_id held
     FROM worker_executions x LEFT JOIN worker_resource_holds h ON x.worker_id=h.worker_id ORDER BY x.worker_id LIMIT 1`)!;
  const wait = async (phase: string, pending: number) => {
    await waitUntil(phase, () => row()?.phase === phase && row().pending === pending || undefined, 20_000);
    const r = row();
    assert.equal(r.held, phase === "sealed" ? null : r.exec);
    log({ ...r, attempts: readFileSync(attempts, "utf8").trim().split("\n") });
    return r;
  };
  return { row, wait };
}

async function restart(env: ReturnType<typeof makeEnv>, saved: ReturnType<ReturnType<typeof evidence>["row"]>) {
  const stateDir = join(env.home, "state");
  const { db } = openStore({ stateDir, dbFile: join(stateDir, "hub.sqlite") }, { sharedAccess: true });
  env.setScript({ defaultTurn: { steps: [{ text: "Ordinary PM reply" }] } });
  try {
    for (const boot of [1, 2]) {
      const daemon = await env.start(boot === 1 ? {} : { main: daemonMain(env.dir) });
      try {
        const client = await Client.login(daemon);
        const pm = await client.createPm({ name: "Control " + boot, persona: "" });
        await waitForStatus(client, await client.post(pm.conversationId, "Continue " + boot), "replied");
        assert.deepEqual(evidence(db).row(), saved);
        assert.equal(env.procsOf(saved.sid).length, 0);
        const exit = createWorkerExit(db);
        assert.deepEqual(exit.read(exit.current(saved.worker)), { state: "unknown", reason: "interrupted" });
        await exit.close();
        log({ boot, replay: 0, pm: pm.pmId, ...saved });
      } finally {
        assert.equal((await daemon.terminate()).code, 0);
      }
    }
  } finally {
    db.close();
  }
}

async function local() {
  const stateDir = join(root!, "state");
  const { db } = openStore({ stateDir, dbFile: join(stateDir, "hub.sqlite") });
  const runtime = createWorkerExit(db, request => {
    const observer = observeLinux(spawn, build!, request);
    void observer.tree.then(result => log(result));
    return observer;
  });
  const f = workerOpsFixture({ workerExit: runtime }, db);
  const { ledger, folder } = f;
  const api = f.api({ workerExit: runtime });
  init(folder);
  f.hub("project.setup", { command: prep.command + "; exit 17" });
  const model = writer("model");
  const last = writer("last");
  const ready = join(root!, "ready");
  const script = join(root!, "script.json");
  const promptFile = join(root!, "prompt.md");
  writeFileSync(promptFile, "Test");
  writeFileSync(script, JSON.stringify({ turns: [
    { steps: [{ bash: model.command }, { waitFile: ready }, { text: "done" }] },
    { steps: [{ bash: "echo second >> " + attempts }, { text: "done" }] },
    { steps: [{ bash: last.command }, { text: "done" }] },
  ] }));
  // Exercise the native observer directly around the fixture binary. The real PID sandbox runs in host mode.
  class FixtureDriver extends ClaudeDriver {
    protected override spawnDetachedChild(row: AgentSessionRow, binaryPath: string, command: string, args: string[], cwd: string, extraEnv: Record<string, string>) {
      assert.equal(command, FAKE_CLAUDE);
      const launch = runtime.bind(row.id, "model", this.state(row.id).executionId);
      assert(launch?.valid());
      return spawnDetachedChild({ launch, vendor: "claude", binaryPath, command: process.execPath, args: [FAKE_CLAUDE, ...args],
        cwd, driverEnv: {}, extraEnv, assertRunning: () => this.assertRunning(), isShuttingDown: () => this.shuttingDown });
    }
  }
  const sessions = createSessionStore(db);
  const options = { store: sessions, workerExit: runtime, executablePath: FAKE_CLAUDE,
    prepareLaunch: async () => ({ promptFile, fingerprint: "fixture", env: {
      FAKE_CLAUDE_SCRIPT: script, FAKE_CLAUDE_LOG: join(root!, "fake.log"), FAKE_CLAUDE_STATE: root!,
    } }), onSessionQuiescent: (id: number) => ledger.onSessionQuiescent!(id) };
  const vendor = new FixtureDriver(options);
  const driver = createMultiVendorDriver({ store: sessions, drivers: { claude: vendor } });
  runtime.setDriver(driver);
  driver.onEvent((id, event) => { log({ id, type: event.type, executionId: event.executionId }); ledger.applyDriverEvent(id, event); });
  const executor = createActionExecutor(db, ledger, { checkAction: runtime.gate.checkAction, concurrency: 1 });
  const scope = createDaemonSessionScope({ ledgerFile: join(stateDir, "tmp.json") });
  const deps = { driver, ledger, sessions, workerExit: runtime, tokens: createSessionTokens() };
  executor.register("worktree.create", createWorktreeCreateHandler({ ...deps, addWorktree, resolveTip: resolveBranchTip, probePr: async () => null,
    setup: createSetupRunner({ shell: "/bin/sh" }), setupLogPath: () => join(root!, "setup.log") }));
  executor.register("session.end", createSessionEndHandler({ ...deps, sessionTmp: scope.tmp,
    reapSessionProcesses: createSessionProcessReaper({ db, sessionTmp: scope.tmp, ownerTag: scope.ownerTag, tagNonce: scope.tagNonce }).reapSession }));
  executor.register("session.start", createSessionStartHandler(deps));
  executor.register("session.send", action => action.params.executionId ? createSessionSendHandler(deps)(action) : { kind: "done" });
  ledger.onActionEnqueued(() => executor.wake());
  const { wait, row } = evidence(db);
  const first = await api("worker.start", request("first"));
  assert.equal(first.statusCode, 200, first.body);
  executor.start();
  const challenge = async () => {
    assert.equal((await api("worker.start", request("rival"))).statusCode, 409);
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM workers")!.n, 1);
  };
  try {
    await model.write();
    const current = row();
    const launch = runtime.bind(current.sid, "model", current.exec)!;
    const target = await spawnDetachedChild({ launch, vendor: "claude", binaryPath: actor, command: actor, args: ["hold"],
      cwd: folder, driverEnv: {}, extraEnv: {}, assertRunning() {}, isShuttingDown: () => false });
    assert("main" in target);
    await once(target.stdout, "data");
    writeFileSync(ready, "ready");
    await wait("draining", 4);
    await challenge();
    await forceKill(target);
    assert.deepEqual(await target.main, { code: null, signal: "SIGKILL" });
    log({ forced: await target.main });
    const e = await wait("draining", 3);
    const copy = makeEnv({ root, isolateUserHome: true });
    mkdirSync(join(copy.home, "state"), { recursive: true });
    db.run("VACUUM INTO ?", join(copy.home, "state/hub.sqlite"));
    assert(driver.isSessionExclusiveHeld!(e.sid));
    assert.equal(db.inTransaction, false);
    await hook.write();
    await prep.write();
    await model.write();
    await challenge();
    await hook.release();
    await wait("draining", 2);
    await prep.write();
    await prep.release();
    await wait("draining", 1);
    await model.write();
    await challenge();
    const send = () => ledger.hubCall(f.pm.sessionId, "worker.send", { workerId: e.worker, text: "Continue" }).data.messageId;
    const second = send();
    assert.equal(row().exec, e.exec);
    assert.equal(row().phase, "open");
    await wait("draining", 1);
    assert.equal(ledger.getMessage(second)?.status, "replied");
    await model.write();
    await model.release();
    await wait("sealed", 0);
    const third = send();
    const next = row();
    assert.notEqual(next.exec, e.exec);
    assert.equal(next.held, next.exec);
    await assert.rejects(driver.start(e.sid, e.exec));
    await assert.rejects(driver.send(e.sid, { source: "user", text: "old", executionId: e.exec, messageIds: [second] }));
    f.end(e.worker, { executionId: e.exec, messageIds: [third] });
    assert.equal(ledger.getMessage(third)?.status, "queued");
    await wait("draining", 1);
    await last.write();
    f.hub("worker.end", { workerId: e.worker });
    await waitUntil("end settled", () => db.get("SELECT 1 FROM actions WHERE type='session.end' AND status='done'"));
    await wait("draining", 1);
    await challenge();
    await last.write();
    await last.release();
    await wait("sealed", 0);
    assert.equal(ledger.getMessage(third)?.status, "replied");
    assert.equal(readFileSync(attempts, "utf8"), "hook\nsetup\nmodel\nsecond\nlast\n");
    log({ second, third, next: next.exec, lateRejected: true });
    await restart(copy, e);
  } finally {
    runtime.stopLaunching();
    await executor.stop();
    await driver.shutdown();
    await runtime.shutdown();
    await runtime.close();
    await f.close();
  }
}

if (mode === "local") await local();

async function host() {
  const env = makeEnv({ root, isolateUserHome: true });
  const folder = join(env.dir, "repo");
  mkdirSync(folder);
  init(folder);
  env.setScript({ sessions: [
    { role: "pm", script: { defaultTurn: { steps: [{ text: "Ready" }] } } },
    { role: "worker", script: { defaultTurn: { steps: [{ bash: "echo use >> uses" }, { text: "done" }] } } },
  ] });
  const main = daemonMain(env.dir);
  const daemon = await env.start({ main });
  const stateDir = join(env.home, "state");
  const { db } = openStore({ stateDir, dbFile: join(stateDir, "hub.sqlite") }, { sharedAccess: true });
  try {
    const { wait, row } = evidence(db);
    const client = await Client.login(daemon);
    const pm = await client.createPm({ name: "Lab", folder, persona: "" });
    await waitForStatus(client, await client.post(pm.conversationId, "Begin"), "replied");
    const pid = await firstPidOfConversation(env, client, pm.conversationId);
    const vars = env.envs().find(item => item.pid === pid)!.env;
    const start = async (title: string) => {
      const res = await post(parseHubEndpoint(vars[ENV_HUB_SOCK]!)!, hubPath("worker.start"), vars[ENV_HUB_TOKEN]!, JSON.stringify(request(title)), 15_000);
      assert(res.kind === "response");
      return res.status;
    };
    const setup = await env.runHub(pid, ["project", "setup", "--stdin"], { stdin: prep.command + "; exit 17" });
    assert.equal(setup.code, 0);
    assert.equal(await start("first"), 200);
    const e = await wait("draining", 2);
    const cwd = db.get<{ cwd: string }>("SELECT cwd FROM agent_sessions WHERE id=?", e.sid)!.cwd;
    const uses = () => readFileSync(join(cwd, "uses"), "utf8");
    assert.equal(uses(), "use\n");
    await hook.write();
    await prep.write();
    assert.equal(await start("second"), 409);
    await hook.release();
    await wait("draining", 1);
    await prep.write();
    await prep.release();
    await wait("sealed", 0);
    const sent = await env.runHub(pid, ["worker", "send", String(e.worker), "--stdin"], { stdin: "Again" });
    assert.equal(sent.code, 0, sent.stderr);
    assert.notEqual(row().exec, e.exec);
    await wait("sealed", 0);
    assert.equal(uses(), "use\nuse\n");
    assert.equal(env.procsOf(e.sid).length, 2);
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM workers")!.n, 1);
    log({ daemon: "host", uses: uses(), attempts: readFileSync(attempts, "utf8") });
  } finally {
    db.close();
    assert.equal((await daemon.terminate()).code, 0);
  }
}

if (mode === "host") await host();

function daemonMain(dir: string) {
  const main = join(dir, "entry.mjs");
  const path = (name: string) => JSON.stringify(new URL("../" + name, import.meta.url).href);
  writeFileSync(main, `import ${path("scripts/linux-resource-fixture.ts")};
    import { spawn } from "node:child_process";
    import { homedir } from "node:os";
    const { runDaemonProcess } = await import(${path("src/daemon/entry.ts")});
    const { observeLinux } = await import(${path("src/daemon/platform/linux/observer.ts")});
    await runDaemonProcess({ userHome: homedir(), observeWorker: request => observeLinux(spawn, ${JSON.stringify(build)}, request) });`);
  return main;
}
