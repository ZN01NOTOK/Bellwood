import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TRIGGER_CHECK_INPUT_BYTES, TRIGGER_COMMAND_MAX_CHARS, TRIGGER_CRASH_MAX_STREAK } from "../../shared/limits.ts";
import { REPORT_END, REPORT_START } from "../../shared/worker.ts";
import { createCheckLauncher } from "../triggers/check-process.ts";
import * as sandbox from "../triggers/sandbox.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => {
  f = workerOpsFixture({ readonlyKernelSandboxed: () => true });
});
afterEach(async () => {
  await f.ledger.triggerChecks.stop();
  vi.restoreAllMocks();
  await f.close();
});

function launcher() {
  return createCheckLauncher({
    dataDir: f.root, stateDir: join(f.root, "state"), tagNonce: "test", baseEnv: {}, sandboxAvailable: () => true,
  });
}

function report(title: string) {
  const { id } = f.hub("worker.start", { title, task: "Check", noWorktree: true }).data.worker;
  f.begin(id);
  f.emit(id, { type: "agent.text", uuid: title, at: f.now(), text: `${REPORT_START}\n状态: 做完了\n摘要: test\n${REPORT_END}` });
  f.end(id);
}

const max = TRIGGER_COMMAND_MAX_CHARS;
it.each([
  ["ASCII control", "a".repeat(max - 1), 1],
  ["supplementary pair below limit", "a".repeat(max - 3) + "𠮷𠮷", TRIGGER_CRASH_MAX_STREAK],
  ["multibyte at limit", "文𠮷".repeat(max / 2), 1],
] as const)("runs a registered check without a false pause: %s", async (_, check, count) => {
  const wrap = vi.spyOn(sandbox, "triggerSandboxLaunch").mockResolvedValue({
    command: process.execPath, args: ["-e", "process.stdin.resume().on('end', () => console.log(JSON.stringify({result:'no_match'})))"],
  });
  f.ledger.triggerChecks.install(launcher());
  const event = { kind: "report", check: ` ${check} ` } as const;
  const triggerId = f.hub("trigger.add", { name: "check", event, body: "Reminder" }).data.trigger.id;
  const show = () => f.hub("trigger.show", { triggerId }).data;
  expect(show().trigger.event?.check).toBe(check);
  expect(f.hub("trigger.test", { triggerId }).data.matched).toBe(0);
  expect(wrap).not.toHaveBeenCalled();
  for (let i = 0; i < count; i++) {
    report(`report-${i}`);
    await vi.waitFor(() => {
      const runs = show().runs;
      expect(runs).toHaveLength(i + 1);
      expect(runs.every(run => run.eventRun?.status !== "checking")).toBe(true);
    });
  }
  expect(show().trigger.enabled).toBe(true);
  expect(show().runs.map(run => run.eventRun?.status)).toEqual(Array(count).fill("no_match"));
  expect(wrap.mock.calls.map(([, job]) => job.command)).toEqual(Array(count).fill(check));
});

it("rejects invalid commands at registration, trial and launch before sandbox preparation", async () => {
  const wrap = vi.spyOn(sandbox, "triggerSandboxLaunch").mockResolvedValue(null);
  const run = launcher();
  const job = { id: 1, cwd: f.folder, signal: new AbortController().signal, input: "{}", current: () => true };
  for (const check of [" ", "𠮷".repeat(max + 1), "a".repeat(max + 1), "a\0b"]) {
    const event = { kind: "report", check } as const;
    expect(() => f.hub("trigger.add", { name: "check", event, body: "Reminder" })).toThrow(/--check/);
    expect(() => f.hub("trigger.test", { event })).toThrow(/--check/);
    expect(await run({ ...job, command: check })).toEqual({ result: "failed", reason: "launch" });
  }
  const input = "𠮷".repeat(TRIGGER_CHECK_INPUT_BYTES / 4 + 1);
  expect(await run({ ...job, command: "ok", input })).toEqual({ result: "failed", reason: "input" });
  expect(wrap).not.toHaveBeenCalled();
});
