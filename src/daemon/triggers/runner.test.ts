import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TASK_BYTES, TRIGGER_CRASH_STABLE_MS, TRIGGERS_RUNNING_PROCS_MAX } from "../../shared/limits.ts";
import type { TriggerExit, TriggerJob } from "./launch.ts";
import { createTriggerRunner, type ActiveTrigger } from "./runner.ts";

const start = new Date(2026, 0, 2, 12).getTime();
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});
afterEach(() => vi.useRealTimers());

function rule(id: number, overrides: Partial<ActiveTrigger> = {}): ActiveTrigger {
  return {
    id, revision: 1, pmId: 42, command: "listen", body: "检查", cwd: "/project", once: false,
    expiresAt: null, nextFireAt: null, lastFireAt: null, ...overrides,
  };
}

type Options = Parameters<typeof createTriggerRunner>[0];
type Change = Parameters<Options["commit"]>[1];

function fixture(...rules: ActiveTrigger[]) {
  const active = new Map(rules.map((item) => [item.id, item]));
  const commits: Change[] = [];
  const jobs: TriggerJob[] = [];
  const exits: Array<(result: TriggerExit) => void> = [];
  const log = vi.fn();
  const options: Options = {
    active: vi.fn(() => [...active.values()]),
    log,
    isTargetBusy: vi.fn(() => false),
    hasPendingMessage: vi.fn(() => false),
    commit: vi.fn((item: ActiveTrigger, change: Change) => {
      if (active.get(item.id)?.revision !== item.revision) return;
      commits.push(change);
      if (change.status) active.delete(item.id);
      else active.set(item.id, { ...item, ...change });
    }),
    run: (job) => new Promise((resolve) => {
      jobs.push(job);
      exits.push(resolve);
    }),
  };
  const runner = createTriggerRunner(options);
  const tick = (ms = 0) => {
    vi.setSystemTime(Date.now() + ms);
    runner.tick();
  };
  const exit = async (result: Partial<TriggerExit> = {}, index = exits.length - 1) => {
    exits[index]!({ code: 1, stderr: "error", runtimeMs: 0, ...result });
    await vi.advanceTimersByTimeAsync(0);
  };
  return { runner, active, commits, jobs, log, options, tick, exit };
}

describe("internal clock", () => {
  it("coalesces a missed interval, preserves the next slot across restart and accepts full-size prompts", async () => {
    const body = "x".repeat(MAX_TASK_BYTES);
    const f = fixture(rule(1, { command: "hub clock --every 15m", nextFireAt: start - 3600000, cwd: null, body }));
    f.tick();
    f.tick();
    expect(f.jobs).toHaveLength(0);
    expect(f.commits).toEqual([{ lastFireAt: start, nextFireAt: start + 900000, message: expect.stringContaining("补跑") }]);
    expect(f.commits[0]!.message).toContain(body);
    await f.runner.close();
    const restarted = createTriggerRunner(f.options);
    restarted.tick();
    expect(f.commits).toHaveLength(1);
    vi.setSystemTime(start + 900000);
    restarted.tick();
    expect(f.commits[1]!.message).not.toContain("补跑");
    await restarted.close();
  });

  it("schedules once, starts only one timer and stops it permanently on close", async () => {
    const f = fixture(rule(1, { command: "hub clock --after 1s" }));
    f.runner.start();
    f.runner.start();
    expect(f.commits).toEqual([{ nextFireAt: start + 1000 }]);
    vi.advanceTimersByTime(2000);
    expect(f.commits[1]).toMatchObject({ status: "completed", nextFireAt: null });
    expect(f.options.active).toHaveBeenCalledTimes(3);
    await f.runner.close();
    f.runner.start();
    vi.advanceTimersByTime(2000);
    expect(f.options.active).toHaveBeenCalledTimes(3);
  });

  it("reanchors daily before firing and skips expired clocks", () => {
    const f = fixture(
      rule(1, { command: "hub clock --daily 13:00", nextFireAt: start }),
      rule(2, { command: "hub clock --after 1s", nextFireAt: start - 1, expiresAt: start }),
    );
    f.tick();
    expect(f.commits).toEqual([{ nextFireAt: start + 3600000 }, { status: "expired" }]);
    f.tick(3600000);
    expect(f.commits[2]!.nextFireAt).toBe(new Date(2026, 0, 3, 13).getTime());
  });
});

describe("once", () => {
  it("commits the first line immediately and ignores later output and exit", async () => {
    const f = fixture(rule(1, { once: true }));
    f.tick();
    const job = f.jobs[0]!;
    job.onLine("first");
    expect(job.signal.aborted).toBe(true);
    job.onLine("later");
    await f.exit();
    f.tick();
    expect(f.commits).toEqual([expect.objectContaining({ status: "completed", message: expect.stringContaining("first") })]);
    expect(f.commits[0]!.message).not.toContain("later");
    expect(f.jobs).toHaveLength(1);
  });

  it.each([0, 7, null])("reports empty stdout exit %s with stderr only for failure", async (code) => {
    const f = fixture(rule(1, { once: true }));
    f.tick();
    await f.exit({ code });
    expect(f.commits[0]).toMatchObject({ status: "completed", message: expect.stringContaining(`退出码：${code ?? "未知"}`) });
    expect(f.commits[0]!.message!.includes("error")).toBe(code !== 0);
  });

  it("retries a failed commit without executing the command twice", async () => {
    const f = fixture(rule(1, { once: true }));
    vi.mocked(f.options.commit).mockImplementationOnce(() => { throw Error("storage"); });
    f.tick();
    f.jobs[0]!.onLine("event");
    await f.exit();
    expect(f.log).toHaveBeenCalledOnce();
    f.tick();
    expect(f.commits[0]!.message).toContain("event");
    expect(f.jobs).toHaveLength(1);
  });

  it("encloses launch errors and never claims a successful exit", async () => {
    const f = fixture(rule(1, { once: true }));
    f.options.run = async () => { throw Error("sandbox unavailable"); };
    f.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.commits[0]).toMatchObject({ status: "failed", message: expect.stringMatching(/<<<EXTERNAL_EVENT_.*\n.*\n.*sandbox unavailable\nEXTERNAL_EVENT_/) });
  });
});

describe("resident commands", () => {
  it("batches across a restart, waits for idle and consumption, then silently throttles", async () => {
    const f = fixture(rule(1, { maxPerHour: 1 }));
    f.tick();
    f.jobs[0]!.onLine("one");
    await f.exit();
    vi.mocked(f.options.isTargetBusy).mockReturnValueOnce(true);
    f.tick(5000);
    f.jobs[1]!.onLine("two");
    vi.mocked(f.options.hasPendingMessage).mockReturnValueOnce(true);
    f.tick();
    expect(f.commits).toHaveLength(0);
    f.tick();
    expect(f.commits[0]!.message).toContain("one\ntwo");
    f.jobs[1]!.onLine("limited");
    f.tick(3600000);
    expect(f.commits).toHaveLength(1);
    f.jobs[1]!.onLine("new");
    f.tick(3000);
    expect(f.commits[1]!.message).toContain("此前因限流略过 1 行");
    await f.exit();
  });

  it("backs off silently until the fifth consecutive rapid exit, resetting after stable runtime", async () => {
    const f = fixture(rule(1));
    f.tick();
    await f.exit();
    f.tick(5000);
    await f.exit({ runtimeMs: TRIGGER_CRASH_STABLE_MS });
    f.tick(5000);
    for (const delay of [5000, 10000, 20000, 40000]) {
      const count = f.jobs.length;
      await f.exit({ code: 0, runtimeMs: TRIGGER_CRASH_STABLE_MS - 1 });
      f.tick(delay - 1);
      expect(f.jobs).toHaveLength(count);
      expect(f.commits).toHaveLength(0);
      f.tick(1);
      expect(f.jobs).toHaveLength(count + 1);
    }
    await f.exit({ code: 9, stderr: "boom" });
    f.tick(600000);
    expect(f.commits).toEqual([expect.objectContaining({ status: "failed", message: expect.stringContaining("退出码：9\n错误输出：boom") })]);
    expect(f.jobs).toHaveLength(7);
  });

  it("holds slots through expiry cleanup while clocks remain independent", async () => {
    const rules = Array.from({ length: TRIGGERS_RUNNING_PROCS_MAX + 1 }, (_, i) => rule(i + 1, { expiresAt: i ? null : start + 100 }));
    const f = fixture(...rules, rule(100, { command: "hub clock --after 1s", nextFireAt: start }));
    f.tick();
    expect(f.jobs).toHaveLength(8);
    expect(f.commits[0]!.status).toBe("completed");
    f.tick(100);
    expect(f.jobs[0]!.signal.aborted).toBe(true);
    expect(f.commits[1]).toEqual({ status: "expired" });
    expect(f.runner.runningIds().size).toBe(8);
    await f.exit({}, 0);
    f.tick();
    expect(f.jobs[8]!.id).toBe(9);
    const closed = f.runner.close();
    for (let i = 1; i < 9; i++) await f.exit({}, i);
    await closed;
    expect(f.runner.runningIds().size).toBe(0);
  });

  it("does not accept a late first line or late exit at the deadline", async () => {
    const f = fixture(rule(1, { once: true, expiresAt: start + 1 }), rule(2, { expiresAt: start + 1 }));
    f.tick();
    vi.setSystemTime(start + 1);
    f.jobs[0]!.onLine("late");
    await f.exit({}, 0);
    await f.exit({}, 1);
    f.tick();
    expect(f.commits).toEqual([{ status: "expired" }, { status: "expired" }]);
  });

  it("survives read failure, discards replaced jobs and awaits cleanup without touching storage after close", async () => {
    const f = fixture(rule(1));
    f.tick();
    vi.mocked(f.options.active).mockImplementationOnce(() => { throw Error("read"); });
    f.tick();
    expect(f.jobs[0]!.signal.aborted).toBe(false);
    f.active.set(1, rule(1, { revision: 2, once: true }));
    f.tick();
    expect(f.jobs[0]!.signal.aborted).toBe(true);
    await f.exit();
    f.tick();
    let settled = false;
    const closed = f.runner.close().then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    expect(f.jobs[1]!.signal.aborted).toBe(true);
    f.jobs[1]!.onLine("stale");
    await f.exit();
    await closed;
    expect(f.commits).toEqual([]);
  });
});
