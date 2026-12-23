import { startLinuxDaemon } from "./linux-daemon-fixture.ts";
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
import { insertSeedGraph } from "../src/daemon/ledger/task-graph-fixture.ts";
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
const graphMode = mode === "graph" || mode === "graph-host";
assert(mode === "local" || mode === "host" || graphMode);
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
const successor = graphMode ? writer("next") : null;
function init(cwd: string) {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd });
  git("init", "-q", "-b", "main");
  git("commit", "--allow-empty", "-qm", "base");
  const record = successor ? `if test -f ${attempts}; then
    echo attempt >> ${attempts}
    for file in ${root}/*.writes; do ${actor} probe "$file" || echo overlap >> ${attempts}; done
    ${successor.command}
    exit 0
  fi\n` : "";
  writeFileSync(join(cwd, ".git/hooks/post-checkout"), "#!/bin/sh\n" + record + hook.command + "\n", { mode: 0o700 });
}

type Call = (command: "graph.skip" | "worker.start" | "worker.end", args: object) => Promise<number>;

/** A graph an earlier version left behind. Skipping `begin` starts or queues `use`, which needs the lab slot. */
function oldGraph(db: Db, title: string): number {
  const session = db.get<{ id: number }>("SELECT MAX(id) id FROM agent_sessions WHERE role='pm'")!.id;
  return insertSeedGraph(db, session, { title, steps: [
    { key: "begin", title: "Begin" }, { key: "use", title, brief: "Use lab", vendor: "claude", slot: "lab" },
  ] });
}

const begin = (db: Db, call: Call, title: string) => call("graph.skip", { graphId: oldGraph(db, title), nodeKey: "begin" });

/** The title cannot wait in the slot's queue, so a busy slot refuses this start instead of queueing it. */
async function refuseRival(db: Db, call: Call) {
  const graphId = oldGraph(db, "Rival");
  db.run("UPDATE task_graph_steps SET status='done' WHERE graph_id=? AND node_key='begin'", graphId);
  db.run("UPDATE task_graph_steps SET status='waiting',waiting_for='pm' WHERE graph_id=? AND node_key='use'", graphId);
  assert.equal(await call("worker.start", { node: "use", graphId, title: "Rival" }), 409);
}

async function detached(db: Db, call: Call, writers: ReturnType<typeof writer>[]) {
  const { row, wait } = evidence(db);
  const e = await wait("draining", writers.length);
  assert.equal(await call("worker.end", { workerId: e.worker }), 200);
  await waitUntil("end settled", () => db.get("SELECT 1 FROM actions WHERE type='session.end' AND status='done'"));
  assert.equal(db.get("SELECT active_worker_id FROM task_graph_steps WHERE node_key='use'")!.active_worker_id, null);
  assert.equal(await begin(db, call, "Second"), 200);
  const copy = makeEnv({ root, isolateUserHome: true });
  mkdirSync(join(copy.home, "state"), { recursive: true });
  db.run("VACUUM INTO ?", join(copy.home, "state/hub.sqlite"));
  for (const [i, actor] of writers.entries()) {
    await wait("draining", writers.length - i);
    await refuseRival(db, call);
    assert.equal(await call("worker.start", { node: "use", graphId: db.get("SELECT MIN(id) id FROM task_graphs")!.id }), 409);
    await actor.write();
    assert.equal(db.get("SELECT count(*) n FROM workers")!.n, 1);
    assert(!readFileSync(attempts, "utf8").includes("attempt"));
    await actor.release();
  }
  await successor!.write();
  assert(!readFileSync(attempts, "utf8").includes("overlap"));
  assert.equal(row().phase, "sealed");
  assert.equal(row().held, null);
  assert.equal(db.get("SELECT count(*) n FROM workers")!.n, 2);
  await refuseRival(db, call);
  log({ detached: e.exec, attempts: readFileSync(attempts, "utf8"), successor: db.get("SELECT * FROM worker_resource_holds") });
  await successor!.release();
  await restart(copy, e);
}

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
    if (graphMode) {
      const main = join(env.dir, "crash.mjs");
      const daemon = new URL("../src/daemon/daemon.ts", import.meta.url);
      const crash = readFileSync(daemon, "utf8").replace("const processLedger = createProcessLedger",
        'console.error("crash before reap"); process.kill(process.pid,"SIGKILL"); const processLedger = createProcessLedger');
      assert.notEqual(crash, readFileSync(daemon, "utf8"));
      writeFileSync(main, `import { registerHooks } from "node:module";
        registerHooks({load(url, context, next) {
          return url === ${JSON.stringify(daemon.href)} ? { shortCircuit:true, format:"module-typescript", source:${JSON.stringify(crash)} } : next(url,context);
        }});
        await import(${JSON.stringify(new URL("./main.ts", daemon).href)});`);
      await assert.rejects(env.start({ main }), /daemon exited early \(code null\).*crash before reap/s);
      assert.deepEqual(evidence(db).row(), saved);
    }
    for (const boot of [1, 2]) {
      const daemon = await startLinuxDaemon(env, { requireSandbox: false, build: boot === 2 ? build : undefined, resources: boot === 2 });
      try {
        const client = await Client.login(daemon);
        const pm = await client.createPm({ name: "Control " + boot, persona: "" });
        await waitForStatus(client, await client.post(pm.conversationId, "Continue " + boot), "replied");
        assert.deepEqual(evidence(db).row(), saved);
        if (graphMode) {
          assert.equal(db.get("SELECT count(*) n FROM task_graph_step_slots WHERE queued_at IS NOT NULL")!.n, 1);
          assert.equal(db.get("SELECT count(*) n FROM workers")!.n, 1);
        }
        assert.equal(env.procsOf(saved.sid).length, 0);
        const exit = createWorkerExit(db);
        // Recovery blocks a Worker still attached to its step; in graph mode that Worker has already ended.
        assert.deepEqual(exit.read(exit.current(saved.worker)), { state: "unknown", reason: graphMode ? "interrupted" : "lost" });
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
  ledger.recoverAfterRestart();
  const api = f.api({ workerExit: runtime });
  init(folder);
  f.hub("project.setup", { command: prep.command + "; exit 17" });
  const model = writer("model");
  const last = graphMode ? model : writer("last");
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
  const call: Call = async (command, args) => (await api(command, args)).statusCode;
  assert.equal(await begin(db, call, "First"), 200);
  executor.start();
  const challenge = async () => {
    await refuseRival(db, call);
    assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM workers")!.n, 1);
  };
  try {
    await model.write();
    if (graphMode) {
      writeFileSync(ready, "ready");
      await detached(db, call, [hook, prep, model]);
      return;
    }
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

if (mode === "local" || mode === "graph") await local();

async function host() {
  const env = makeEnv({ root, isolateUserHome: true });
  const folder = join(env.dir, "repo");
  mkdirSync(folder);
  init(folder);
  env.setScript({ sessions: [
    { role: "pm", script: { defaultTurn: { steps: [{ text: "Ready" }] } } },
    { role: "worker", script: { defaultTurn: { steps: [{ bash: "echo use >> uses" }, { text: "done" }] } } },
  ] });
  const daemon = await startLinuxDaemon(env, { requireSandbox: true, build, resources: true });
  const stateDir = join(env.home, "state");
  const { db } = openStore({ stateDir, dbFile: join(stateDir, "hub.sqlite") }, { sharedAccess: true });
  try {
    const { wait, row } = evidence(db);
    const client = await Client.login(daemon);
    const pm = await client.createPm({ name: "Lab", folder, persona: "" });
    await waitForStatus(client, await client.post(pm.conversationId, "Begin"), "replied");
    const pid = await firstPidOfConversation(env, client, pm.conversationId);
    const vars = env.envs().find(item => item.pid === pid)!.env;
    const call: Call = async (cmd, args) => {
      const res = await post(parseHubEndpoint(vars[ENV_HUB_SOCK]!)!, hubPath(cmd), vars[ENV_HUB_TOKEN]!, JSON.stringify(args), 15_000);
      assert(res.kind === "response");
      return res.status;
    };
    const setup = await env.runHub(pid, ["project", "setup", "--stdin"], { stdin: prep.command + "; exit 17" });
    assert.equal(setup.code, 0);
    assert.equal(await begin(db, call, "First"), 200);
    if (graphMode) {
      await detached(db, call, [hook, prep]);
      return;
    }
    const e = await wait("draining", 2);
    const cwd = db.get<{ cwd: string }>("SELECT cwd FROM agent_sessions WHERE id=?", e.sid)!.cwd;
    const uses = () => readFileSync(join(cwd, "uses"), "utf8");
    assert.equal(uses(), "use\n");
    await hook.write();
    await prep.write();
    await refuseRival(db, call);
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

if (mode === "host" || mode === "graph-host") await host();
