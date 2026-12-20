import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeTreeWithRetry } from "../../src/daemon/platform/index.ts";
import * as helpers from "../../src/daemon/platform/win32/helper-bins.ts";
import { observeWindowsJob } from "../../src/daemon/platform/win32/process-tree.ts";
import { watchWindowsJob } from "../../src/daemon/platform/win32/protected-job.ts";
import { writeDiagLog } from "./diag-helper.ts";
import { bounded, cleanupHolder, holder, startLocked, traced, waitLocked, writer, type Session } from "./job-lock.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  const errors = [];
  while (cleanup.length) {
    try { await cleanup.pop()!(); } catch (err) { errors.push(err); }
  }
  if (errors.length) throw new AggregateError(errors, "Job cleanup failed");
});

function directory() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "job 证据 ")));
  cleanup.push(() => removeTreeWithRetry(root));
  return root;
}

function request(cwd: string, code: string) {
  return {
    mode: "direct" as const,
    command: process.execPath,
    args: ["-e", code],
    cwd,
    env: { ...process.env, AGENT_HUB_HOME: cwd, AGENT_HUB_WIN_HELPERS: cwd },
  };
}

function ticket() {
  return { launchId: randomUUID(), register: vi.fn(() => true), go: vi.fn(() => true) };
}

function track(s: Session) {
  cleanup.push(async () => {
    if (!s.cancel()) s.signal("SIGKILL");
    await bounded("cleanup close", s.closed);
  });
  s.stderr.on("data", (data) => writeDiagLog("protected-job", data.toString()));
  return s;
}

const marker = 'require("node:fs").writeFileSync("ran", String(process.pid));';

function lockDirectory() {
  const cwd = directory();
  const file = join(cwd, "held.dll");
  writeFileSync(file, "locked-bytes");
  expect(readFileSync(file, "utf8")).toBe("locked-bytes");
  return cwd;
}

function lockRequest(mode: "hold" | "exit-7" = "hold") {
  const cwd = lockDirectory();
  cleanup.push(() => cleanupHolder(cwd));
  const input = request(cwd, writer);
  input.args.push(holder(), mode);
  return input;
}

function standalone(mode: "hold" | "exit-7", note: (event: string) => void) {
  const cwd = lockDirectory();
  const child = spawn(holder(), [mode], {
    cwd, detached: true, stdio: ["ignore", "ignore", "pipe"], windowsHide: true,
  });
  note(`standalone ${mode} pid=${child.pid}`);
  let failure: string | undefined;
  child.once("error", err => { failure = String(err); });
  child.stderr.on("data", chunk => note(String(chunk).slice(0, 512)));
  const closed = new Promise<number | null>(resolve => child.once("close", (code, signal) => {
    failure ??= `exit ${code} signal ${signal}`;
    note(failure);
    resolve(code);
  }));
  cleanup.push(async () => {
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill();
    await bounded("standalone close", closed);
  });
  return { cwd, closed, locked: waitLocked(cwd, note, () => failure, child.pid) };
}

async function finish(job: Awaited<ReturnType<typeof startLocked>>, action: string, note: (event: string) => void) {
  const { s } = job;
  job.busy();
  note(`${action} ${s.launchId}`);
  if (action === "main") s.stdin.end("exit");
  else expect(s.signal("SIGKILL")).toBe(true);
  const empty = s.tree.then(proof => {
    expect(proof).toEqual({ launchId: s.launchId, kind: "empty" });
    job.released();
  });
  const [main] = await bounded("main and empty", Promise.all([s.main, empty]));
  expect(main).toEqual({ kind: "exit", code: action === "main" ? 23 : 1 });
}

describe.runIf(process.platform === "win32")("protected fusa-run on Windows", () => {
  it("does not run the target after a cross-launch GO", async () => {
    const cwd = directory();
    const t = ticket();
    const input = request(cwd, marker);
    const runner = spawn(helpers.requireWinHelperBinary("fusa-run.exe"),
      ["--exit-ticket", "YWJj", "--cwd", cwd, "--", input.command, ...input.args],
      { cwd, env: input.env, stdio: ["ignore", "ignore", "ignore", "pipe"], windowsHide: true, timeout: 10_000 });
    const closed = once(runner, "close");
    const pipe = runner.stdio[3] as Duplex;
    pipe.on("error", () => {});
    expect((await once(createInterface({ input: pipe }), "line"))[0]).toBe("1 YWJj ready");
    pipe.write("1 " + Buffer.from(t.launchId).toString("base64url") + " go 0\n");
    expect((await closed)[0]).toBe(127);
    expect(existsSync(join(cwd, "ran"))).toBe(false);
  }, 20_000);

  it("reports a bad executable after GO and leaves its evidence unresolved", async () => {
    const cwd = directory();
    const file = join(cwd, "invalid.exe");
    writeFileSync(file, "invalid");
    const s = track(observeWindowsJob(ticket(), { ...request(cwd, marker), command: file }));
    expect(await s.ready).toBe(true);
    expect(s.go(() => true)).toBe(true);
    expect(await s.main).toMatchObject({ kind: "failed" });
    expect((await s.tree).kind).toBe("unknown");
  }, 20_000);

  it("preserves the legacy exit code, arguments and stdin and ignores receipts on stdout", async () => {
    const cwd = directory();
    const t = ticket();
    const fake = "1 " + Buffer.from(t.launchId).toString("base64url") + " empty";
    const input = request(cwd, marker + 'console.log(process.argv[1] + require("fs").readFileSync(0, "utf8")); process.exitCode=17');
    input.args.push('a "quoted" 目录\\');
    const legacy = spawnSync(helpers.requireWinHelperBinary("fusa-run.exe"), ["--", input.command, ...input.args], {
      cwd, env: input.env, input: fake, encoding: "utf8", timeout: 10_000, windowsHide: true,
    });
    expect(legacy.status).toBe(17);
    expect(legacy.stdout.trim()).toBe(input.args[2]! + fake);
    const s = track(observeWindowsJob(t, input));
    let output = "";
    s.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    expect(await s.ready).toBe(true);
    expect(s.go(() => true)).toBe(true);
    s.stdin.end(fake);
    expect(await s.main).toEqual({ kind: "exit", code: 17 });
    expect(await s.tree).toEqual({ launchId: t.launchId, kind: "empty" });
    await s.closed;
    expect(output).toBe(legacy.stdout);
  }, 30_000);

  it("verifies the detached lock holder independently of the runner", () => traced(async note => {
    const { cwd, closed, locked } = standalone("hold", note);
    const lock = await locked;
    note("release");
    writeFileSync(join(cwd, "release"), "1");
    expect(await bounded("standalone exit", closed)).toBe(0);
    lock.released();
  }), 20_000);

  it("observes detached exit 7 without a lock or runner", () => traced(async note => {
    const { cwd, closed, locked } = standalone("exit-7", note);
    await expect(locked).rejects.toThrow("before lock readiness exit 7 ");
    expect(await bounded("standalone early exit", closed)).toBe(7);
    expect(existsSync(join(cwd, "ready"))).toBe(false);
    expect(readFileSync(join(cwd, "held.dll"), "utf8")).toBe("locked-bytes");
  }), 20_000);

  it("reports a silent holder exit 7 before readiness", () => traced(async note => {
    const input = lockRequest("exit-7");
    const s = track(observeWindowsJob(ticket(), input));
    await expect(startLocked(s, input.cwd, note)).rejects.toThrow("holder exit 7 ");
    expect(await bounded("early main", s.main)).toEqual({ kind: "exit", code: 7 });
    expect(existsSync(join(input.cwd, "ready"))).toBe(false);
  }), 20_000);

  it.each(["main", "kill"])("releases the background lock on %s and leaves another Job running", action => traced(async note => {
    const launch = (name: string) => {
      const input = lockRequest();
      return startLocked(track(observeWindowsJob(ticket(), input)), input.cwd, event => note(name + " " + event));
    };
    const a = await launch("A");
    const b = await launch("B");
    expect(b.s.launchId).not.toBe(a.s.launchId);
    expect(b.s.observerPid).not.toBe(a.s.observerPid);
    expect(b.target).not.toBe(a.target);
    expect(b.leaf).not.toBe(a.leaf);
    await finish(a, action, note);
    expect(process.kill(b.target, 0)).toBe(true);
    note("verify B after A empty");
    await finish(b, "main", note);
    await bounded("both closed", Promise.all([a.s.closed, b.s.closed]));
  }), 45_000);

  it.each(["runner", "pipe"])("keeps the launch unknown after loss of the %s", loss => traced(async note => {
    const input = lockRequest();
    const { cwd } = input;
    let runner!: ChildProcess;
    const s = track(watchWindowsJob(ticket(), (id) => {
      runner = spawn(helpers.requireWinHelperBinary("fusa-run.exe"), ["--exit-ticket", id, "--cwd", cwd, "--", input.command, ...input.args], {
        cwd, env: input.env, stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true,
      });
      return runner;
    }));
    const job = await startLocked(s, cwd, note);
    job.busy();
    expect(runner.stdio[3]!.destroyed).toBe(false);
    note("lose " + loss);
    if (loss === "runner") expect(runner.kill("SIGKILL")).toBe(true);
    else runner.stdio[3]!.destroy();
    expect((await bounded("lost tree", s.tree)).kind).toBe("unknown");
    await bounded("lost close", s.closed);
    await vi.waitFor(job.released, { timeout: 8_000 });
    expect((await s.tree).kind).toBe("unknown");
  }), 30_000);

  it("refuses missing helpers, missing targets, nested runners, MXC and cancelled registration", async () => {
    const cwd = directory();
    const input = request(cwd, marker);
    const missing = join(cwd, "absent.exe");
    const runner = helpers.requireWinHelperBinary("fusa-run.exe");
    vi.spyOn(helpers, "requireWinHelperBinary").mockReturnValueOnce(missing);
    expect(() => observeWindowsJob(ticket(), input)).toThrow(/ENOENT/);
    for (const change of [{ command: missing }, { command: runner }, { args: ["mxc-runner.ts", "--config-file", "x"] }]) {
      expect(() => observeWindowsJob(ticket(), { ...input, ...change })).toThrow();
    }
    const t = ticket();
    t.register.mockReturnValue(false);
    const s = track(observeWindowsJob(t, input));
    expect(await s.ready).toBe(true);
    expect(s.go(() => true)).toBe(false);
    expect(t.go).not.toHaveBeenCalled();
    expect((await s.tree).kind).toBe("cancelled");
    await s.closed;
    expect(existsSync(join(cwd, "ran"))).toBe(false);
  }, 20_000);
});
