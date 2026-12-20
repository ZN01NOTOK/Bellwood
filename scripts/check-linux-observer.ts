import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { basename, join } from "node:path";
import { buffer } from "node:stream/consumers";
import { signalTarget, streamClosed } from "../src/daemon/driver/process.ts";
import { observeLinux } from "../src/daemon/platform/linux/observer.ts";
import { buildSetupEnv } from "../src/daemon/setup/setup.ts";

const [build, broken, where] = process.argv.slice(2);
const cwd = process.cwd();
const actor = join(cwd, "actor");
assert(build && broken && /^\/tmp\/observe\.\w+$/.test(cwd) && existsSync(actor));
assert(where === "local" || where === "host");
const env = { PATH: "/usr/bin:/bin", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const request = { command: actor, args: ["hold"], cwd, env, mode: "session" as const };
type Options = Partial<Omit<Parameters<typeof observeLinux>[2], "launchId">>;
type Run = ReturnType<typeof observeLinux>;
const log = (data: object) => console.log(JSON.stringify(data));
let next = 0;

function prepare(options: Options = {}, identity = build!, start = spawn) {
  return observeLinux(start, identity, { ...request, ...options, launchId: `launch ${++next}\n` });
}

async function go(o: Run) {
  assert(await o.ready);
  assert(o.go());
  assert(!o.go() && !o.cancel());
}

async function empty(o: Run) {
  assert.deepEqual(await o.tree, { kind: "empty", launchId: o.launchId });
  await o.closed;
  assert(!o.signal("SIGKILL"));
}

async function gate() {
  const opts = { command: "/bin/sh", args: ["-c", "echo ok > marker"] };
  const builds = join(import.meta.dirname, "../apps/linux/build");
  const other = mkdtempSync(join(builds, "id"));
  const alternate = basename(other) + build!.slice(8);
  assert.throws(() => prepare(opts, alternate), { code: "ENOENT" });
  symlinkSync(join(builds, build!.slice(0, 8), "observe"), join(other, "observe"));
  assert.throws(() => prepare(opts, alternate), /Unexpected observer path/);
  assert.throws(() => prepare(opts, build!.replace(/.$/, (x) => x === "0" ? "1" : "0")), /Untrusted/);
  assert.throws(() => prepare(opts, "../actor"), /build identity/);
  assert.throws(() => prepare({ env: { KEY: "a\0b" } }), /environment/);
  assert.throws(() => prepare({ env: { KEY: "a".repeat(3_000_000) } }), /too large/);
  assert.throws(() => prepare({ mode: "inherit", cleanupGroup: true }), /Invalid target/);
  const o = prepare(opts);
  assert(!o.go());
  assert(await o.ready);
  assert(o.cancel() && !o.go());
  assert.equal((await o.tree).kind, "cancelled");
  await o.closed;
  assert(!existsSync("marker"));
  const allowed = prepare(opts);
  await go(allowed);
  await empty(allowed);
  assert.equal(readFileSync("marker", "utf8"), "ok\n");
  const missing = prepare({ command: "./no-such-executable" });
  await go(missing);
  assert.equal(await missing.started, null);
  assert.deepEqual(await missing.main, { kind: "failed", errno: 2 });
  await empty(missing);
  const real = prepare({ command: "/bin/sh", args: ["-c", "exit 127"] });
  await go(real);
  assert.deepEqual(await real.main, { kind: "exit", code: 127, signal: null, status: 127 << 8 });
  await empty(real);
  log({ gate: "cancelled then allowed", missing: await missing.main, real: await real.main });
}

async function stdio() {
  const payload = Buffer.from(Array.from({ length: 131072 }, (_, i) => i % 256));
  const o = prepare({ args: ["stdio"] });
  const out = buffer(o.stdout);
  const err = buffer(o.stderr);
  await go(o);
  o.stdin!.end(payload);
  assert.deepEqual(await out, payload);
  assert.deepEqual(await err, payload);
  assert.deepEqual(await o.main, { kind: "exit", code: 37, status: 37 << 8, signal: null });
  await empty(o);
  const fake = "1 fake empty\n";
  const x = prepare({
    command: "/bin/sh", args: ["-c", 'printf "%s|%s" "$PWD" "$TEXT"'],
    env: { PATH: cwd, TEXT: fake, LD_PRELOAD: join(cwd, "absent.so") },
  });
  const stdout = buffer(x.stdout);
  const stderr = buffer(x.stderr);
  await go(x);
  assert.equal((await stdout).toString(), cwd + "|" + fake);
  assert.equal((await stderr).toString().match(/absent\.so/g)?.length, 1);
  await empty(x);
  log({ bytes: payload.length, controlFd: "closed in target", preloadWarnings: 1 });
}

async function held(options: Options = {}) {
  const o = prepare(options);
  const ready = once(o.stdout, "data");
  await go(o);
  const pid = await o.started;
  assert(pid && pid !== o.observerPid);
  assert.equal(String((await ready)[0]), "ready\n");
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(" ");
  assert.equal(Number(stat[3]), o.observerPid);
  assert.equal(Number(stat[5]) === pid, options.mode !== "inherit");
  return o;
}

async function stops() {
  const a = await held();
  const b = await held();
  const terminal = spawn(actor, ["hold"], { env, detached: true });
  const closed = once(terminal, "close");
  await once(terminal.stdout, "data");
  a.stdin!.end("x");
  await empty(a);
  for (const mode of ["inherit", "session"] as const) {
    for (const [sig, number, caught] of [["SIGINT", 2, 42], ["SIGTERM", 15, 43], ["SIGKILL", 9, null]] as const) {
      for (const arg of ["hold", "trap"]) {
        const o = await held({ args: [arg], mode });
        assert(o.signal(sig));
        const code = arg === "trap" ? caught : null;
        assert.deepEqual(await o.main, { kind: "exit", code, signal: code ? null : number, status: code ? code << 8 : number });
        await empty(o);
        log({ mode, sig, arg, main: await o.main });
      }
    }
  }
  for (const sig of ["SIGKILL", "SIGTERM"] as const) {
    const group = await held({ args: ["group"], cleanupGroup: sig === "SIGTERM" });
    const number = sig === "SIGTERM" ? 15 : 9;
    assert(group.signal(sig));
    const deadline = AbortSignal.timeout(10_000);
    await empty(group);
    deadline.throwIfAborted();
    assert.deepEqual(await group.main, { kind: "exit", code: null, signal: number, status: number });
  }
  const startup = prepare();
  await go(startup);
  assert(startup.signal("SIGKILL"));
  await empty(startup);
  assert.deepEqual(await startup.main, { kind: "exit", code: null, signal: 9, status: 9 });
  assert.equal(terminal.exitCode, null);
  terminal.stdin.end("x");
  b.stdin!.end("x");
  assert.deepEqual(await closed, [0, null]);
  await empty(b);
  assert.deepEqual(await b.main, { kind: "exit", code: 0, signal: null, status: 0 });
  log({ group: "killed", parallel: [await a.started, await b.started, terminal.pid], unrelated: "completed normally" });
}

async function concurrent() {
  const runs = await Promise.all(Array.from({ length: 20 }, () => held()));
  for (const o of runs) o.stdin!.end("x");
  await Promise.all(runs.map(empty));
  for (const o of runs) assert.deepEqual(await o.main, { kind: "exit", code: 0, signal: null, status: 0 });
  log({ concurrent: runs.length });
}

async function lateStops() {
  for (const sig of ["SIGINT", "SIGTERM", "SIGKILL"] as const) {
    const monitor = capture();
    const o = prepare({ command: "/bin/true", args: [] }, build, monitor.start);
    await go(o);
    // Block JS receipt delivery until the kernel has closed the observer's sockets.
    execFileSync(actor, ["wait-exit", String(o.observerPid)]);
    assert(o.signal(sig));
    await o.closed;
    const error = monitor.child.stdio[3]!.errored as NodeJS.ErrnoException;
    log({ late: sig, error: error?.code, result: await o.tree });
    assert.equal(error?.code, "EPIPE");
    await empty(o);
    assert.deepEqual(await o.main, { kind: "exit", code: 0, signal: null, status: 0 });
  }
}

async function unreadStop() {
  const gate = join(cwd, "exit");
  execFileSync("mkfifo", [gate]);
  for (const fault of ["none", "disconnect", "trailing", "abnormal"]) {
    const monitor = capture();
    // Keep both sockets open past ECHILD, then exit with an unread stop packet.
    const tail = fault === "abnormal" ? "exit 99" : fault === "trailing" ? "echo bad >&4" : "exit 0";
    const start = ((...[file, args, options]: Parameters<typeof spawn>) =>
      monitor.start("/bin/sh", ["-c", '"$@" || exit 1; echo done >"$0"; read x; ' + tail, gate, file, ...args], options)) as typeof spawn;
    const o = prepare({ command: "/bin/true", args: [] }, build, start);
    await go(o);
    assert.equal(readFileSync(gate, "utf8"), "done\n");
    assert(o.signal("SIGKILL"));
    if (fault === "disconnect") monitor.child.stdio[4]!.destroy();
    o.stdin!.end("release\n");
    await o.closed;
    const error = monitor.child.stdio[3]!.errored as NodeJS.ErrnoException;
    log({ unread: fault, error: error?.code, result: await o.tree });
    if (fault === "none") {
      assert.equal(error?.code, "ECONNRESET");
      await empty(o);
    } else assert.equal((await o.tree).kind, "unknown");
  }
}

function capture() {
  let child!: ChildProcess;
  const start = ((...args: Parameters<typeof spawn>) => {
    child = spawn(...args);
    return child;
  }) as typeof spawn;
  return { start, get child() { return child; } };
}

async function rejectForeignSignal(target: Run, mode: "session" | "bwrap") {
  const pid = await target.started;
  assert(pid);
  const foreign = signalTarget(pid);
  assert(foreign && (mode === "session" ? foreign === pid : foreign !== pid));
  const monitor = capture();
  const o = prepare({ mode }, build, monitor.start);
  const ready = once(o.stdout, "data");
  await go(o);
  await ready;
  assert(await o.started);
  const packet = Buffer.alloc(5);
  packet.write("t");
  packet.writeUInt32BE(foreign, 1);
  (monitor.child.stdio[3] as Socket).write(packet);
  assert.equal((await Promise.race([o.tree, target.main])).kind, "unknown");
  o.stdin!.end("x");
  await o.closed;
  log({ rejectedForeignPid: foreign, mode, result: await o.tree });
}

async function interruptions() {
  const missing = prepare({}, build, ((...args: Parameters<typeof spawn>) =>
    spawn(join(cwd, "missing-observer"), args[1], args[2])) as typeof spawn);
  assert(!await missing.ready && !missing.go());
  assert.equal((await missing.tree).kind, "unknown");
  await missing.closed;
  log({ unavailable: await missing.tree });
  for (const fault of ["kill", "disconnect", "wrong-id"]) {
    const monitor = capture();
    const o = prepare({ command: "/bin/sh", args: ["-c", "touch early"] }, build, monitor.start);
    assert(await o.ready);
    const channel = monitor.child.stdio[3] as Socket;
    if (fault === "kill") assert(monitor.child.kill("SIGKILL"));
    else if (fault === "disconnect") channel.destroy();
    else channel.write("1 wrong go 0\n");
    assert.equal((await o.tree).kind, "unknown");
    await o.closed;
    assert(!o.go() && !existsSync("early"));
    log({ beforeGo: fault, result: await o.tree });
  }
  const monitor = capture();
  const o = prepare({}, build, monitor.start);
  const ready = once(o.stdout, "data");
  await go(o);
  await ready;
  assert(await o.started);
  monitor.child.stdio[3]!.destroy();
  assert.equal((await o.main).kind, "unknown");
  assert.equal((await o.tree).kind, "unknown");
  o.stdin!.end("x");
  await o.closed;
  log({ liveDisconnect: await o.tree });
}

function command(kind: string, sock: string, file: string): Options {
  const args = ["fork", sock, file];
  if (kind === "force") return { args: ["wrapped", sock, file] };
  if (kind === "clone") return { args: ["clone", sock, file] };
  if (kind === "hook") {
    const checkout = join(cwd, "checkout");
    return {
      command: "git", mode: "inherit", args: ["worktree", "add", "-q", "--detach", checkout, "HEAD"],
      env: { ...env, HOOK_ACTOR: actor, CHECKOUT: checkout, SOCK: sock, FILE: file },
    };
  }
  if (kind === "setup") {
    const checkout = join(cwd, "checkout");
    return {
      command: "/bin/sh", cwd: checkout, args: ["-c", '"$@" && exit 17', "prepare", actor, ...args], ignoreStdin: true,
      env: buildSetupEnv(env, { rootPath: cwd, worktreePath: checkout, tmpDir: cwd }),
    };
  }
  if (kind === "bwrap") return {
    mode: "bwrap", command: "/usr/bin/bwrap",
    args: ["--unshare-user", "--disable-userns", "--unshare-pid", "--ro-bind", "/usr", "/usr",
      "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
      "--proc", "/proc", "--dev", "/dev", "--bind", cwd, "/lab", "--chdir", "/lab",
      "--", "/lab/actor", "wrapped", "/lab/bwrap.sock", "/lab/bwrap.file"],
  };
  return { args, cwd: kind === "driver" ? join(cwd, "checkout") : cwd };
}

async function writer(kind: string) {
  const sock = join(cwd, kind + ".sock");
  const file = join(cwd, kind + ".file");
  const server = createServer();
  server.listen(sock);
  await once(server, "listening");
  const connection = once(server, "connection", { signal: AbortSignal.timeout(10_000) });
  const monitor = capture();
  const o = prepare(command(kind, sock, file), kind === "negative" ? broken : build, monitor.start);
  const interrupt = kind === "bwrap" || kind === "force";
  const ready = interrupt ? once(o.stdout, "data") : null;
  const stdout = buffer(o.stdout);
  const stderr = buffer(o.stderr);
  let released = false;
  if (kind === "main-only") void o.main.then((r) => { released = r.kind === "exit"; });
  else void o.tree.then((r) => { released = r.kind === "empty"; });
  await go(o);
  const [socket] = await connection.catch(async (error: unknown) => {
    server.close();
    if (o.stderr.readableEnded) log({ kind, stderr: (await stderr).toString() });
    throw error;
  }) as [Socket];
  server.close();
  const peer = spawn(actor, ["peer"], { stdio: ["ignore", "pipe", "inherit", socket], env });
  const exited = once(peer, "close");
  const hostPid = Number((await once(peer.stdout!, "data"))[0]);
  assert(hostPid > 1);
  socket.resume();
  const write = async () => {
    const before = readFileSync(file, "utf8");
    socket.write("W");
    const [pid, parent, session, cleared] = String((await once(socket, "data"))[0]).trim().split(" ").map(Number);
    assert(pid && session === pid && cleared);
    assert.equal(readFileSync(file, "utf8"), before + "writer " + pid + "\n");
    assert.equal(spawnSync(actor, ["probe", file], { env }).status, 1);
    assert.equal(peer.exitCode, null);
    return { pid, parent };
  };
  if (ready) {
    assert.equal(String((await ready)[0]), "ready\n");
    assert(await o.started);
    await write();
    await rejectForeignSignal(o, kind === "bwrap" ? "bwrap" : "session");
    assert(o.signal(kind === "bwrap" ? "SIGINT" : "SIGKILL"));
  }
  const result = await o.main;
  assert(!o.signal("SIGKILL"));
  if (kind === "force") assert.deepEqual(result, { kind: "exit", code: null, signal: 9, status: 9 });
  else assert.equal(result.kind === "exit" && result.code, kind === "setup" ? 17 : kind === "bwrap" ? 42 : 0);
  const drained = Promise.all([stdout, stderr, streamClosed(o.stdout), streamClosed(o.stderr)]);
  if (kind !== "bwrap") await drained;
  if (kind === "kill") assert(monitor.child.kill("SIGKILL"));
  if (kind === "disconnect") monitor.child.stdio[3]!.destroy();
  if (kind === "malformed") (monitor.child.stdio[3] as Socket).write(Buffer.alloc(5));
  const fault = ["kill", "disconnect", "malformed"].includes(kind);
  if (kind === "negative" || fault) assert.equal((await o.tree).kind, fault ? "unknown" : "empty");
  if (kind === "kill") await o.closed;
  const info = await write();
  if (kind !== "bwrap") {
    assert.equal(info.pid, hostPid);
    assert.equal(info.parent, kind === "negative" || kind === "kill" ? process.ppid : o.observerPid);
  }
  const early = released;
  log({ kind, main: result, observer: o.observerPid, hostPid, info, early, lock: "held", writes: readFileSync(file, "utf8") });
  socket.end("X");
  assert.deepEqual(await exited, [0, null]);
  await drained;
  await o.closed;
  if (!fault) await empty(o);
  else assert.equal((await o.tree).kind, "unknown");
  assert.equal(spawnSync(actor, ["probe", file], { env }).status, 0);
  log({ kind, peerExited: true, lock: "free", result: await o.tree });
  assert(!early, "release while writer owns lock");
}

symlinkSync(actor, ".git/hooks/post-checkout");
await gate();
await interruptions();
await stdio();
await stops();
await lateStops();
await unreadStop();
await concurrent();
await assert.rejects(writer("negative"), /release while writer owns lock/);
await assert.rejects(writer("main-only"), /release while writer owns lock/);
for (const kind of ["hook", "setup", "driver", "clone", "force", "kill", "disconnect", "malformed"]) await writer(kind);
if (where === "host") await writer("bwrap");
else log({ bwrap: "skipped in worker" });
assert.equal(readFileSync("/proc/thread-self/children", "utf8").trim(), "");
log({ launches: next, children: [] });
