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

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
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

type Session = ReturnType<typeof observeWindowsJob>;

function track(s: Session) {
  cleanup.push(async () => {
    if (!s.cancel()) s.signal("SIGKILL");
    await s.closed;
  });
  s.stderr.on("data", (data) => writeDiagLog("protected-job", data.toString()));
  return s;
}

const marker = 'require("node:fs").writeFileSync("ran", String(process.pid));';
const writer = marker + `
  const { spawn } = require("node:child_process");
  const ps = require("node:path").join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const leaf = spawn(ps, ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $f=[IO.File]::Open('held', 'Create', 'Write', 'None'); [Console]::WriteLine($PID); [void][Threading.ManualResetEvent]::new($false).WaitOne(60000); $f.Dispose()"
  ], { detached: true, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  require("node:readline").createInterface({ input: leaf.stdout }).once("line", line => {
    if (Number(line) !== leaf.pid) process.exit(99);
    require("node:fs").writeFileSync("leaf", line);
    console.log("locked");
  });
  process.stdin.once("data", () => process.exit(23));
`;

async function startLocked(s: Session, cwd: string) {
  const locked = once(createInterface({ input: s.stdout }), "line");
  expect(await s.ready).toBe(true);
  expect(existsSync(join(cwd, "ran"))).toBe(false);
  expect(s.go(() => true)).toBe(true);
  expect(String((await locked)[0])).toBe("locked");
  const target = Number(readFileSync(join(cwd, "ran"), "utf8"));
  const leaf = Number(readFileSync(join(cwd, "leaf"), "utf8"));
  expect(await s.started).toBe(target);
  expect(leaf).toBeGreaterThan(1);
  const file = join(cwd, "held");
  expect(() => readFileSync(file)).toThrow(expect.objectContaining({ code: "EBUSY" }));
  writeDiagLog("protected-job", JSON.stringify({ launchId: s.launchId, target, leaf, locked: true }));
  return file;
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

  it.each(["main", "kill"])("releases the background lock on %s and leaves another Job running", async (action) => {
    const cwd = directory();
    const a = track(observeWindowsJob(ticket(), request(cwd, writer)));
    const file = await startLocked(a, cwd);
    const other = directory();
    const b = track(observeWindowsJob(ticket(), request(other, writer)));
    const otherFile = await startLocked(b, other);
    if (action === "main") a.stdin.end("exit");
    else expect(a.signal("SIGKILL")).toBe(true);
    expect(await a.main).toEqual({ kind: "exit", code: action === "main" ? 23 : 1 });
    const proof = await a.tree;
    expect(proof.kind).toBe("empty");
    expect(readFileSync(file)).toHaveLength(0);
    expect(() => readFileSync(otherFile)).toThrow(expect.objectContaining({ code: "EBUSY" }));
    writeDiagLog("protected-job", JSON.stringify({ action, proof, unlocked: true, otherLocked: true }));
    b.stdin.end("exit");
    expect(await b.main).toEqual({ kind: "exit", code: 23 });
    expect((await b.tree).kind).toBe("empty");
    expect(readFileSync(otherFile)).toHaveLength(0);
  }, 45_000);

  it.each(["runner", "pipe"])("keeps the launch unknown after loss of the %s", async (loss) => {
    const cwd = directory();
    const input = request(cwd, writer);
    let runner!: ChildProcess;
    const s = track(watchWindowsJob(ticket(), (id) => {
      runner = spawn(helpers.requireWinHelperBinary("fusa-run.exe"), ["--exit-ticket", id, "--cwd", cwd, "--", input.command, ...input.args], {
        cwd, env: input.env, stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true,
      });
      return runner;
    }));
    const file = await startLocked(s, cwd);
    if (loss === "runner") expect(runner.kill("SIGKILL")).toBe(true);
    else runner.stdio[3]!.destroy();
    expect((await s.tree).kind).toBe("unknown");
    await s.closed;
    await vi.waitFor(() => expect(readFileSync(file)).toHaveLength(0), { timeout: 8_000 });
  }, 30_000);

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
