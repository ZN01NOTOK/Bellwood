import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { sandboxAllowsNestedSandbox } from "../../../test/sandbox-probes.ts";
import { ENV_SESSION_OWNER_TAG, PROBE_EXIT_GRACE_MS, TRIGGER_STDERR_TAIL_BYTES } from "../../shared/limits.ts";
import * as processOps from "../driver/process.ts";
import { osSandboxAvailable } from "../driver/write-scope.ts";
import * as platform from "../platform/index.ts";
import * as ledger from "../process-ledger.ts";
import * as sandbox from "./sandbox.ts";
import { createTriggerLauncher, type TriggerExit, type TriggerJob } from "./launch.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const options = {
  dataDir: tmpdir(), stateDir: tmpdir(), tagNonce: "abc", sandboxAvailable: () => true,
  baseEnv: { HUB_TOKEN: "private", OPENAI_API_KEY: "key", Temp: "other", [ENV_SESSION_OWNER_TAG]: "s1:parent" },
};

function job(signal: AbortSignal): TriggerJob {
  return { id: 3, command: "echo test", cwd: tmpdir(), signal, onLine: vi.fn() };
}

async function fixture(os: NodeJS.Platform) {
  const controller = new AbortController();
  const input = job(controller.signal);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new ChildProcess(), { pid: 7777, stdout, stderr });
  const wrap = vi.spyOn(sandbox, "triggerSandboxLaunch").mockResolvedValue({ command: "wrapped", args: ["sandbox"] });
  const spawn = vi.spyOn(platform, "spawnOwnedProcess").mockReturnValue({ child, detached: os !== "win32" });
  const track = vi.spyOn(ledger, "trackChild").mockImplementation(() => {});
  const interrupt = vi.spyOn(platform, "sendWin32Interrupt").mockReturnValue(true);
  const term = vi.spyOn(processOps, "signalChild").mockImplementation(() => {});
  const kill = vi.spyOn(processOps, "forceKillTree").mockResolvedValue();
  vi.spyOn(processOps, "termGroupAfterExit").mockImplementation(() => {});
  const done: Promise<TriggerExit> = createTriggerLauncher({ ...options, platform: os })(input);
  await Promise.resolve();
  expect(track).toHaveBeenCalledWith(child, "trigger:3", { detached: os !== "win32" });
  const dir = wrap.mock.calls[0]![2];
  const exit = () => {
    child.emit("exit", 7, null);
    child.emit("close", 7, null);
  };
  return { child, input, spawn, done, dir, controller, interrupt, term, kill, exit };
}

it("tracks the wrapped command, streams stdout, bounds stderr and removes private temp after close", async () => {
  const { child, input, spawn, done, dir } = await fixture("linux");
  expect(existsSync(dir)).toBe(true);
  const env = spawn.mock.calls[0]![2]!.env!;
  expect(spawn).toHaveBeenCalledWith("wrapped", ["sandbox"], expect.objectContaining({ cwd: input.cwd }));
  expect(env).toMatchObject({ TEMP: dir, TMPDIR: dir, TMP: dir, [ENV_SESSION_OWNER_TAG]: "s1:parent,trigger3:abc" });
  for (const key of ["HUB_TOKEN", "OPENAI_API_KEY", "Temp"]) expect(env[key]).toBeUndefined();
  child.stdout.write("first\nlast");
  expect(input.onLine).toHaveBeenCalledWith("first");
  child.stderr.write("x".repeat(10000));
  child.stderr.write("尾");
  child.emit("exit", 7, null);
  expect(existsSync(dir)).toBe(true);
  child.emit("close", 7, null);
  expect(await done).toMatchObject({ code: 7, stderr: "x".repeat(TRIGGER_STDERR_TAIL_BYTES - 3) + "尾" });
  expect(input.onLine).toHaveBeenLastCalledWith("last");
  expect(existsSync(dir)).toBe(false);
});

it.each(["win32", "linux"] as const)("interrupts on %s and escalates only after the full grace period", async (os) => {
  vi.useFakeTimers();
  const { child, input, done, controller, interrupt, term, kill, exit } = await fixture(os);
  controller.abort();
  if (os === "win32") expect(interrupt).toHaveBeenCalledWith(child);
  else expect(term).toHaveBeenCalledWith(child, "SIGTERM", os);
  child.stdout.write("late\n");
  expect(input.onLine).not.toHaveBeenCalled();
  vi.advanceTimersByTime(PROBE_EXIT_GRACE_MS - 1);
  expect(kill).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(kill).toHaveBeenCalledWith(child.pid, os !== "win32");
  exit();
  await done;
});

it("cancels escalation on graceful exit", async () => {
  vi.useFakeTimers();
  const { child, controller, done, kill, dir, exit } = await fixture("win32");
  controller.abort();
  exit();
  vi.advanceTimersByTime(PROBE_EXIT_GRACE_MS);
  expect(kill).not.toHaveBeenCalled();
  await done;
  expect(existsSync(dir)).toBe(false);
  expect(child.listenerCount("exit")).toBe(0);
});

it("releases the temp directory and ignores a late exit when close never arrives", async () => {
  vi.useFakeTimers();
  const { child, controller, input, done, kill, dir } = await fixture("linux");
  controller.abort();
  await vi.runAllTimersAsync();
  expect(kill).toHaveBeenCalledOnce();
  expect(child.listenerCount("close")).toBe(0);
  await done;
  expect(existsSync(dir)).toBe(false);
  child.emit("exit", 1, null);
  expect(processOps.termGroupAfterExit).not.toHaveBeenCalled();
  expect(input.onLine).not.toHaveBeenCalled();
});

it("cleans up after async spawn failure", async () => {
  const { child, done, dir } = await fixture("linux");
  Object.assign(child, { pid: undefined });
  child.emit("error", new Error("ENOENT"));
  child.emit("close", -1, null);
  await expect(done).rejects.toThrow("ENOENT");
  expect(existsSync(dir)).toBe(false);
});

it("does not spawn after cancellation during sandbox preparation", async () => {
  const controller = new AbortController();
  const wrap = vi.spyOn(sandbox, "triggerSandboxLaunch").mockResolvedValue({ command: "wrapped", args: [] });
  const spawn = vi.spyOn(platform, "spawnOwnedProcess");
  const done = createTriggerLauncher(options)(job(controller.signal));
  controller.abort();
  await expect(done).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
  expect(existsSync(wrap.mock.calls[0]![2])).toBe(false);
});

it("rejects Windows without MXC even with the availability override", async () => {
  const spawn = vi.spyOn(platform, "spawnOwnedProcess");
  const onWin32MxcRejected = vi.fn();
  const launch = createTriggerLauncher({ ...options, platform: "win32", wrap: { disableWin32Mxc: true }, onWin32MxcRejected });
  await expect(launch(job(new AbortController().signal))).rejects.toThrow(/内核只读沙箱/);
  expect(onWin32MxcRejected).toHaveBeenCalledOnce();
  expect(spawn).not.toHaveBeenCalled();
});

it("rejects invalid tag components and preserves inherited tags", () => {
  expect(platform.makeTriggerOwnerTag(1, "abc", "s1:a")).toBe("s1:a,trigger1:abc");
  expect(() => platform.makeTriggerOwnerTag(0, "abc")).toThrow();
  expect(() => platform.makeTriggerOwnerTag(1, "a,b")).toThrow();
});

const posixSandbox = (process.platform === "darwin" && sandboxAllowsNestedSandbox())
  || (process.platform === "linux" && osSandboxAvailable("linux"));

it.runIf(posixSandbox)("streams in the kernel sandbox without project writes or secret reads", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "trigger-test-")));
  const cwd = join(root, "project");
  const dataDir = join(root, "data");
  const stateDir = join(dataDir, "state");
  try {
    mkdirSync(cwd);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(cwd, ".env"), "secret\n");
    const lines: string[] = [];
    const run = createTriggerLauncher({ dataDir, stateDir, tagNonce: "test" });
    const result = await run({
      ...job(new AbortController().signal), cwd, onLine: (line) => lines.push(line),
      command: 'echo "$TMPDIR"; cat .env; echo test > written; echo done',
    });
    expect(result.code).toBe(0);
    expect(lines).toEqual([expect.stringContaining("bellwood-trigger-3-"), "done"]);
    expect(existsSync(lines[0]!)).toBe(false);
    expect(existsSync(join(cwd, "written"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
