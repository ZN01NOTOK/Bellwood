import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { TRIGGER_CHECK_TIMEOUT_MS } from "../../shared/limits.ts";
import { osSandboxAvailable, win32MxcReadonlyAvailable } from "../driver/write-scope.ts";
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
      kind: "report", workerId: 1, messageId: 2, role: "$(false)", status: "done", groupId: 3,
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
  await Promise.resolve();
  expect(spawn).not.toHaveBeenCalled();
  expect(existsSync(wrapper.mock.calls[0]![2])).toBe(false);
});

it("pipes JSON without shell interpolation, tracks the child and deletes its private files", async () => {
  const wrapper = fakeScript(`
    const fs = require('node:fs');
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (input.version !== 1 || input.event.role !== '$(false)') process.exit(1);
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

it.runIf(process.platform === "win32" && win32MxcReadonlyAvailable())("pipes UTF-8 JSON through MXC and denies project writes", async () => {
  const baseEnv = {
    ...options.baseEnv, PATH: dirname(process.execPath), SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    USERPROFILE: root, ProgramFiles: root, "ProgramFiles(x86)": root,
  };
  writeFileSync(join(options.stateDir, "token"), "secret");
  writeFileSync(join(cwd, "check.cjs"), `
    const fs = require("node:fs");
    const { version, event } = JSON.parse(fs.readFileSync(0, "utf8"));
    if (version !== 1 || event.role !== "检查员" || event.messageId !== 2) process.exit(1);
    if (process.env.HUB_TOKEN || process.env.OPENAI_API_KEY || process.env.CUSTOM_PASSWORD) process.exit(2);
    try { fs.writeFileSync("forbidden", "write"); process.exit(3); } catch {}
    try { fs.readFileSync("../data/state/token"); process.exit(4); } catch {}
    fs.writeFileSync(require("node:path").join(process.env.TMPDIR, "ok"), "test");
    console.log(JSON.stringify({result: "match", evidence: event.role}));
  `);
  const run = createCheckLauncher({ ...options, baseEnv, sandboxAvailable: undefined });
  const input = job().input.replace("$(false)", "检查员");
  expect(await run({ ...job(), input, command: "node check.cjs" })).toEqual({ result: "match", evidence: "检查员" });
  expect(existsSync(join(cwd, "forbidden"))).toBe(false);
}, TRIGGER_CHECK_TIMEOUT_MS + 5000);
