import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { TRIGGER_CHECK_TIMEOUT_MS } from "../../shared/limits.ts";
import { osSandboxAvailable } from "../driver/write-scope.ts";
import * as platform from "../platform/index.ts";
import * as ledger from "../process-ledger.ts";
import { createCheckRunner } from "./check.ts";
import { createCheckLauncher, type CheckLaunch } from "./check-process.ts";
import { checkInput } from "./check-protocol.ts";
import * as sandbox from "./sandbox.ts";

let root: string;
let cwd: string;
let options: sandbox.TriggerLaunchOptions;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "check-test-")));
  cwd = join(root, "project");
  mkdirSync(cwd);
  const dataDir = join(root, "data");
  const stateDir = join(dataDir, "state");
  mkdirSync(stateDir, { recursive: true });
  options = {
    dataDir, stateDir, tagNonce: "test", sandboxAvailable: () => true, homeDir: root,
    baseEnv: { SHELL: "/bin/sh", HOME: root, PATH: "/usr/bin:/bin", HUB_TOKEN: "secret", OPENAI_API_KEY: "secret", CUSTOM_PASSWORD: "secret" },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function job(): CheckLaunch {
  const input = checkInput({
    event: {
      kind: "report", workerId: 1, messageId: 2, role: "`false`", status: "done", groupId: 3,
      prUrl: "https://example.test/841", reportedCommit: null,
    },
    history: null,
  });
  return { id: 7, cwd, signal: new AbortController().signal, command: "check", input, current: () => true };
}

function fakeScript(script: string) {
  return vi.spyOn(sandbox, "triggerSandboxLaunch").mockResolvedValue({ command: process.execPath, args: ["-e", script] });
}

it("refuses an unavailable sandbox, missing MXC and a stale permission after preparation", async () => {
  const spawn = vi.spyOn(platform, "spawnOwnedProcess");
  const run = createCheckLauncher({ ...options, sandboxAvailable: () => false });
  expect(await run(job())).toEqual({ result: "failed", reason: "launch" });
  const windows = createCheckLauncher({ ...options, platform: "win32", wrap: { disableWin32Mxc: true } });
  expect(await windows(job())).toEqual({ result: "failed", reason: "launch" });
  const wrapper = fakeScript("process.exit(0)");
  expect(await createCheckLauncher(options)({ ...job(), current: () => false })).toEqual({ result: "stale" });
  expect(spawn).not.toHaveBeenCalled();
  expect(existsSync(wrapper.mock.calls[0]![2])).toBe(false);
});

it("includes sandbox preparation in the deadline and cannot launch late", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let ready!: (launch: { command: string; args: string[] }) => void;
  const wrapper = vi.spyOn(sandbox, "triggerSandboxLaunch").mockImplementation(() => new Promise((resolve) => { ready = resolve; }));
  const spawn = vi.spyOn(platform, "spawnOwnedProcess");
  const pending = createCheckLauncher(options)(job());
  await vi.advanceTimersByTimeAsync(TRIGGER_CHECK_TIMEOUT_MS);
  expect(await pending).toEqual({ result: "failed", reason: "timeout" });
  ready({ command: process.execPath, args: ["--version"] });
  await vi.waitFor(() => expect(existsSync(wrapper.mock.calls[0]![2])).toBe(false));
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["cancel", "timeout", "stop"])("owns late sandbox writes and capacity through %s", async (action) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const spawn = vi.spyOn(platform, "spawnOwnedProcess");
  const prepare = vi.spyOn(sandbox, "triggerSandboxLaunch").mockResolvedValue(null).mockImplementationOnce(async (_, job, dir) => {
    await gate;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "request.json"), JSON.stringify(job));
    if (action === "timeout") throw new Error("late preparation failure");
    return { command: process.execPath, args: ["--version"] };
  });
  const runner = createCheckRunner({
    current: () => ({ revision: 1, command: "check", cwd, expiresAt: null }),
    run: createCheckLauncher(options),
  });
  const enqueue = (triggerId: number) => runner.enqueue({ triggerId, pmId: 1, kind: "report", sourceId: "2", revision: 1 }, JSON.parse(job().input));
  const first = enqueue(1);
  const next = enqueue(2);
  await setImmediate();
  const dir = prepare.mock.calls[0]![2];
  try {
    const drained = vi.fn();
    const drain = action === "stop" ? runner.stop() : action === "cancel" ? runner.cancel(k => k.triggerId === 1) : undefined;
    void drain?.then(drained);
    if (action === "timeout") await vi.advanceTimersByTimeAsync(TRIGGER_CHECK_TIMEOUT_MS);
    expect((await first).result).toEqual(action === "timeout" ? { result: "failed", reason: "timeout" } : { result: "cancelled" });
    await setImmediate();
    expect.soft(drained).not.toHaveBeenCalled();
    expect.soft(runner.runningIds()).toEqual(new Set([1]));
    expect.soft(prepare).toHaveBeenCalledTimes(1);
    expect.soft(existsSync(dir)).toBe(true);
    release();
    await drain;
    expect((await next).result).toEqual(action === "stop" ? { result: "cancelled" } : { result: "failed", reason: "launch" });
    expect(runner.runningIds().size).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(dir)).toBe(false);
  } finally {
    release();
    await runner.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("pipes JSON without shell interpolation, tracks the child and deletes its private files", async () => {
  const wrapper = fakeScript(`
    const fs = require('node:fs');
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (input.version !== 1 || input.event.role !== '\`false\`') process.exit(1);
    if (process.env.HUB_TOKEN || process.env.OPENAI_API_KEY || process.env.CUSTOM_PASSWORD) process.exit(2);
    fs.writeFileSync(require('node:path').join(process.env.TMPDIR, 'file'), 'test');
    console.log(JSON.stringify({result:'match', evidence:'ok'}));
  `);
  const track = vi.spyOn(ledger, "trackChild");
  expect(await createCheckLauncher(options)(job())).toEqual({ result: "match", evidence: "ok" });
  expect(wrapper.mock.calls[0]![1]).toEqual({ command: "check", cwd });
  expect(track).toHaveBeenCalledWith(expect.anything(), "trigger:7", { detached: process.platform !== "win32" });
  expect(existsSync(wrapper.mock.calls[0]![2])).toBe(false);
});

it.each([
  ["process.exitCode = 1", "exit"],
  ["console.log('x')", "invalid"],
  ["console.log(' '.repeat(4096))", "overflow"],
])("discards an early match followed by %s", async (tail, reason) => {
  fakeScript(`require('fs').readFileSync(0);console.log('{"result":"match"}');setImmediate(() => { ${tail} });`);
  expect(await createCheckLauncher(options)(job())).toEqual({ result: "failed", reason });
});

it("checks an isolated review feed at each invocation, with no built-in platform interpretation", async () => {
  fakeScript(`
    const fs = require('fs');
    const { event } = JSON.parse(fs.readFileSync(0));
    const feed = JSON.parse(fs.readFileSync('feed'));
    const rows = new Map(feed.filter(r => r.pr === event.prUrl).map(r => [r.id,r.body]));
    const last = [...rows.values()].slice(-3);
    console.log(JSON.stringify(!event.prUrl || !last.length || last.includes(null)
      ? {result:'unknown',reason:'missing'} : {result:last.length === 3 && last.every(v => v === 'FAIL') ? 'match':'no_match'}));
  `);
  const run = createCheckLauncher(options);
  const feed: object[] = [];
  const check = async (expected: string) => {
    writeFileSync(join(cwd, "feed"), JSON.stringify(feed));
    expect((await run(job())).result).toBe(expected);
  };
  const row = { status: "COMMENTED", pr: "https://example.test/841", body: "FAIL" };
  await check("unknown");
  feed.push({ ...row, id: 1 });
  await check("no_match");
  feed.push({ ...row, id: 2 }, { ...row, id: 3, pr: "https://example.test/842" });
  await check("no_match");
  feed.push({ ...row, id: 3 }, { ...row, id: 3 });
  await check("match");
  feed.push({ ...row, id: 4, body: "PASS" });
  await check("no_match");
  feed.push({ ...row, id: 5, body: null });
  await check("unknown");
});

it.runIf(process.platform === "linux")("kills a non-reading shell and its child at timeout", async () => {
  const wrapper = vi.spyOn(sandbox, "triggerSandboxLaunch").mockResolvedValue({
    command: "/bin/sh", args: ["-c", "trap '' TERM; sleep 30 & echo $! > pid; wait"],
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = createCheckLauncher(options)(job());
  const file = join(cwd, "pid");
  await vi.waitFor(() => expect(existsSync(file)).toBe(true));
  const pid = Number(readFileSync(file, "utf8"));
  const stat = () => {
    try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2]; } catch { return "gone"; }
  };
  expect(["gone", "Z"]).not.toContain(stat());
  await vi.advanceTimersByTimeAsync(TRIGGER_CHECK_TIMEOUT_MS);
  vi.useRealTimers();
  expect(await pending).toEqual({ result: "failed", reason: "timeout" });
  await vi.waitFor(() => expect(["gone", "Z"]).toContain(stat()));
  expect(existsSync(wrapper.mock.calls[0]![2])).toBe(false);
});

const posix = (process.platform === "darwin" && sandboxAllowsNestedSandbox()) || (process.platform === "linux" && osSandboxAvailable("linux"));
it.runIf(posix)("enforces kernel read-only boundaries with JSON stdin", async () => {
  writeFileSync(join(options.stateDir, "token"), "secret");
  writeFileSync(join(cwd, ".env"), "secret");
  const command = `
    read -r input || exit 1
    test -n "$input" || exit 2
    test -z "$HUB_TOKEN$OPENAI_API_KEY$CUSTOM_PASSWORD" || exit 3
    echo write > forbidden && exit 4
    test -z "$(cat .env ../data/state/token)" || exit 5
    echo ok > "$TMPDIR/file" || exit 6
    echo '{"result":"match"}'
  `;
  expect(await createCheckLauncher({ ...options, sandboxAvailable: undefined })({ ...job(), command })).toEqual({ result: "match" });
  expect(existsSync(join(cwd, "forbidden"))).toBe(false);
});

it("awaits real child cleanup on shutdown and never returns a late match", async () => {
  const wrapper = fakeScript(`
    const fs = require('fs');
    fs.readFileSync(0);
    console.log('{"result":"match"}');
    fs.writeFileSync("running", String(process.pid));
    setTimeout(() => process.exit(1), 30000);
  `);
  const runner = createCheckRunner({
    current: () => ({ revision: 1, command: "check", cwd, expiresAt: null }),
    run: createCheckLauncher(options),
  });
  const result = runner.enqueue({ triggerId: 7, pmId: 1, kind: "report", sourceId: "2", revision: 1 }, JSON.parse(job().input));
  const file = join(cwd, "running");
  try {
    await vi.waitFor(() => expect(existsSync(file)).toBe(true));
  } finally {
    await runner.stop();
  }
  expect((await result).result).toEqual({ result: "cancelled" });
  expect(existsSync(wrapper.mock.calls[0]![2])).toBe(false);
  const pid = Number(readFileSync(file, "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
});

it("treats an unavailable service or expired login as failure and keeps stderr private", async () => {
  fakeScript("require('fs').readFileSync(0);console.error('login expired: private');process.exitCode = 1");
  expect(await createCheckLauncher(options)(job())).toEqual({ result: "failed", reason: "exit" });
});
