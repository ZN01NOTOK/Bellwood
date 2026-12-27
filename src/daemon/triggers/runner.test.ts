import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_TASK_BYTES, TRIGGER_CRASH_STABLE_MS, TRIGGER_RETRY_MS, TRIGGER_WAKE_MAX_MS, TRIGGERS_RUNNING_PROCS_MAX,
} from "../../shared/limits.ts";
import type { TriggerExit, TriggerJob } from "./launch.ts";
import { createTriggerRunner, type ActiveTrigger, type TriggerChange } from "./runner.ts";

const start = new Date(2026, 0, 2, 12).getTime();
const HOUR = 3_600_000;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});
afterEach(() => vi.useRealTimers());

function rule(id: number, overrides: Partial<ActiveTrigger> = {}): ActiveTrigger {
  return {
    id, revision: 1, pmId: 42, graphId: null, workerId: null, name: `规则${id}`, command: "listen", body: "检查", once: false,
    expiresAt: null, nextFireAt: null, lastFireAt: null, maxPerHour: 12, ...overrides,
  };
}

type Options = Parameters<typeof createTriggerRunner>[0];

function fixture(...rules: ActiveTrigger[]) {
  const active = new Map(rules.map((item) => [item.id, item]));
  const commits: TriggerChange[] = [];
  const jobs: TriggerJob[] = [];
  const exits: Array<(result: TriggerExit) => void> = [];
  const log = vi.fn();
  const options = {
    load: vi.fn<Options["load"]>(() => [...active.values()]),
    log,
    hasPendingMessage: vi.fn<Options["hasPendingMessage"]>(() => false),
    cwdOf: vi.fn<Options["cwdOf"]>(() => "/project"),
    commit: vi.fn<Options["commit"]>((item, change) => {
      if (active.get(item.id)?.revision !== item.revision) return;
      commits.push(change);
      if (change.status) active.delete(item.id);
      else {
        active.set(item.id, {
          ...item,
          ...(change.nextFireAt === undefined ? {} : { nextFireAt: change.nextFireAt }),
          ...(change.lastFireAt === undefined ? {} : { lastFireAt: change.lastFireAt }),
        });
      }
    }),
    run: vi.fn<Options["run"]>((job) => new Promise((resolve) => {
      jobs.push(job);
      exits.push(resolve);
    })),
  };
  const runner = createTriggerRunner(options);
  const exit = async (result: Partial<TriggerExit> = {}, index = exits.length - 1) => {
    exits[index]!({ code: 1, stderr: "error", runtimeMs: 0, ...result });
    await vi.advanceTimersByTimeAsync(0);
  };
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  return { runner, active, commits, jobs, log, options, exit, wait };
}

describe("wakes", () => {
  it("holds no timer without rules or with only a quiet resident command, and reads the rules once", async () => {
    const empty = fixture();
    empty.runner.start();
    expect(vi.getTimerCount()).toBe(0);
    const f = fixture(rule(1));
    f.runner.start();
    expect(f.jobs).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    await f.wait(24 * HOUR);
    expect(f.options.load).toHaveBeenCalledOnce();
    expect(f.options.commit).not.toHaveBeenCalled();
    expect(f.options.hasPendingMessage).not.toHaveBeenCalled();
  });

  it("recalibrates a far wake in memory only, then fires exactly on time", async () => {
    const f = fixture(rule(1, { command: "hub clock --every 2h", nextFireAt: start + 2 * HOUR }));
    f.runner.start();
    expect(vi.getTimerCount()).toBe(1);
    await f.wait(2 * HOUR - 1);
    expect(f.options.load).toHaveBeenCalledOnce();
    expect(f.options.commit).not.toHaveBeenCalled();
    await f.wait(1);
    expect(f.commits).toEqual([expect.objectContaining({ lastFireAt: start + 2 * HOUR, scheduledAt: start + 2 * HOUR, catchUp: false })]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it("catches up within one recalibration after the computer slept past the slot", async () => {
    const f = fixture(rule(1, { command: "hub clock --every 2h", nextFireAt: start + 2 * HOUR }));
    f.runner.start();
    vi.setSystemTime(start + 5 * HOUR);
    await f.wait(TRIGGER_WAKE_MAX_MS);
    expect(f.commits).toHaveLength(1);
    expect(f.commits[0]).toMatchObject({ scheduledAt: start + 2 * HOUR, catchUp: true });
  });

  it("applies bursts of changes without reading the rules again", async () => {
    const f = fixture();
    f.runner.start();
    f.active.set(1, rule(1, { command: "hub clock --after 1s", nextFireAt: start + 1000 }));
    f.runner.notifyChanged(f.active.get(1)!);
    f.runner.notifyChanged(f.active.get(1)!);
    f.runner.notifyChanged(f.active.get(1)!);
    expect(f.options.load).toHaveBeenCalledTimes(1);
    await f.wait(0);
    expect(f.options.load).toHaveBeenCalledOnce();
    await f.wait(1000);
    expect(f.commits[0]).toMatchObject({ status: "completed", nextFireAt: null });
    expect(vi.getTimerCount()).toBe(0);
    f.runner.notifyChanged(1);
    await f.runner.close();
    f.runner.start();
    f.runner.notifyChanged(rule(1));
    await f.wait(HOUR);
    expect(f.options.load).toHaveBeenCalledOnce();
  });
});

describe("internal clock", () => {
  it("merges missed slots into one catch-up, keeps the next slot across restart and accepts full-size bodies", async () => {
    const body = "x".repeat(MAX_TASK_BYTES);
    const f = fixture(rule(1, { command: "hub clock --every 15m", nextFireAt: start - HOUR, body }));
    f.runner.start();
    expect(f.jobs).toHaveLength(0);
    expect(f.commits).toEqual([{
      lastFireAt: start, nextFireAt: start + 900000, scheduledAt: start - HOUR, catchUp: true, message: expect.stringContaining("补跑"),
    }]);
    expect(f.commits[0]!.message).toContain(body);
    await f.runner.close();
    const restarted = createTriggerRunner(f.options);
    restarted.start();
    expect(f.commits).toHaveLength(1);
    await f.wait(900000);
    expect(f.commits[1]!.message).not.toContain("补跑");
    await restarted.close();
  });

  it("reanchors daily before firing and skips expired clocks without a message", async () => {
    const f = fixture(
      rule(1, { command: "hub clock --daily 13:00", nextFireAt: start }),
      rule(2, { command: "hub clock --after 1s", nextFireAt: start - 1, expiresAt: start }),
    );
    f.runner.start();
    expect(f.commits).toEqual([{ nextFireAt: start + HOUR }, { status: "expired" }]);
    await f.wait(HOUR);
    expect(f.commits[2]!.nextFireAt).toBe(new Date(2026, 0, 3, 13).getTime());
  });

  it("stops a rule whose stored clock is malformed and says so", () => {
    const f = fixture(rule(1, { command: "hub clock --every 1m" }), rule(2, { command: "hub clock --after 1s", nextFireAt: start }));
    f.runner.start();
    expect(f.commits[0]).toMatchObject({ status: "failed", message: expect.stringContaining("hub clock 需要") });
    expect(f.commits[1]).toMatchObject({ status: "completed" });
  });
});

describe("once", () => {
  it("commits the first line immediately and ignores later output and exit", async () => {
    const f = fixture(rule(1, { once: true }));
    f.runner.start();
    const job = f.jobs[0]!;
    job.onLine("first");
    expect(job.signal.aborted).toBe(true);
    job.onLine("later");
    await f.exit();
    expect(f.commits).toEqual([expect.objectContaining({ status: "completed", message: expect.stringContaining("first") })]);
    expect(f.commits[0]!.message).not.toContain("later");
    expect(f.jobs).toHaveLength(1);
  });

  it.each([0, 7, null])("reports empty stdout exit %s with stderr only for failure", async (code) => {
    const f = fixture(rule(1, { once: true }));
    f.runner.start();
    await f.exit({ code });
    expect(f.commits[0]).toMatchObject({ status: "completed", message: expect.stringContaining(`退出码：${code ?? "未知"}`) });
    expect(f.commits[0]!.message!.includes("error")).toBe(code !== 0);
  });

  it("retries a failed commit later without executing the command twice", async () => {
    const f = fixture(rule(1, { once: true }));
    f.options.commit.mockImplementationOnce(() => { throw Error("storage"); });
    f.runner.start();
    f.jobs[0]!.onLine("event");
    await f.exit();
    expect(f.log).toHaveBeenCalledOnce();
    expect(f.commits).toHaveLength(0);
    await f.wait(TRIGGER_RETRY_MS);
    expect(f.commits[0]!.message).toContain("event");
    expect(f.jobs).toHaveLength(1);
  });

  it("encloses launch errors and never claims a successful exit", async () => {
    const f = fixture(rule(1, { once: true }));
    f.options.run.mockRejectedValue(Error("sandbox unavailable"));
    f.runner.start();
    await f.wait(0);
    expect(f.commits[0]).toMatchObject({ status: "failed", message: expect.stringMatching(/<<<EXTERNAL_EVENT_.*\n.*\n.*sandbox unavailable\nEXTERNAL_EVENT_/) });
  });

  it("retries a transient launch failure with backoff before giving up", async () => {
    const f = fixture(rule(1, { once: true }));
    f.options.run.mockRejectedValue(Object.assign(Error("spawn EAGAIN"), { code: "EAGAIN" }));
    f.runner.start();
    await f.wait(4999);
    expect(f.options.run).toHaveBeenCalledTimes(1);
    await f.wait(1);
    expect(f.options.run).toHaveBeenCalledTimes(2);
    await f.wait(70_000);
    expect(f.options.run).toHaveBeenCalledTimes(5);
    expect(f.commits).toEqual([expect.objectContaining({ status: "failed" })]);
  });

  it("tells the PM when the deadline passes without a result", async () => {
    const f = fixture(rule(1, { once: true, expiresAt: start + 1 }), rule(2, { expiresAt: start + 1 }));
    f.runner.start();
    vi.setSystemTime(start + 1);
    f.jobs[0]!.onLine("late");
    await f.exit({}, 0);
    await f.exit({}, 1);
    expect(f.commits).toEqual([
      { status: "expired", lastFireAt: start + 1, message: expect.stringContaining("没等到结果") }, { status: "expired" },
    ]);
    expect(f.commits[0]!.message).not.toContain("late");
    expect(f.jobs[0]!.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("resident commands", () => {
  it("includes buffered output exactly once in a retried breaker notice", async () => {
    const f = fixture(rule(1));
    f.runner.start();
    f.options.hasPendingMessage.mockReturnValue(true);
    f.jobs[0]!.onLine("first held line");
    for (const delay of [5000, 10000, 20000, 40000]) {
      await f.exit();
      await f.wait(delay);
    }
    f.jobs[4]!.onLine("last held line");
    f.options.commit.mockImplementationOnce(() => { throw Error("busy"); });
    await f.exit();
    await f.wait(TRIGGER_RETRY_MS);
    expect(f.commits).toEqual([expect.objectContaining({ status: "failed" })]);
    expect(f.commits[0]!.message?.match(/first held line\nlast held line/g)).toHaveLength(1);
  });

  it("reports rate-limited lines on fatal relaunch without replaying the delivered batch", async () => {
    const f = fixture(rule(1, { maxPerHour: 1 }));
    f.runner.start();
    f.jobs[0]!.onLine("delivered");
    await f.wait(3000);
    f.jobs[0]!.onLine("limited");
    await f.exit();
    f.options.run.mockRejectedValueOnce(Error("sandbox unavailable"));
    await f.wait(5000);
    expect(f.commits).toHaveLength(2);
    expect(f.commits[1]).toMatchObject({ status: "failed", message: expect.stringContaining("此前因限流略过 1 行") });
    expect(f.commits[1]!.message).not.toContain("delivered");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts at expiry during storage backoff and defers the terminal write", async () => {
    const f = fixture(rule(1, { expiresAt: start + 3500 }));
    f.options.commit.mockImplementationOnce(() => { throw Error("busy"); });
    f.runner.start();
    f.jobs[0]!.onLine("event");
    await f.wait(3500);
    expect(f.jobs[0]!.signal.aborted).toBe(true);
    await f.wait(TRIGGER_RETRY_MS - 501);
    expect(f.options.commit).toHaveBeenCalledTimes(1);
    await f.wait(1);
    expect(f.commits).toEqual([expect.objectContaining({ status: "expired", message: expect.stringContaining("event") })]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("delivers accepted lines once when expiry cuts the batch window short", async () => {
    const f = fixture(rule(1, { expiresAt: start + 1000 }));
    f.runner.start();
    f.jobs[0]!.onLine("accepted");
    await f.wait(1000);
    f.jobs[0]!.onLine("late");
    await f.exit();
    expect(f.commits).toEqual([expect.objectContaining({ status: "expired", message: expect.stringContaining("accepted") })]);
    expect(f.commits[0]!.message).not.toContain("late");
  });

  it("keeps the batch and resumes collection after expiry is extended during storage backoff", async () => {
    const f = fixture(rule(1, { expiresAt: start + 3500 }));
    f.options.commit.mockImplementationOnce(() => { throw Error("busy"); });
    f.runner.start();
    f.jobs[0]!.onLine("accepted");
    await f.wait(3500);
    expect(f.jobs[0]!.signal.aborted).toBe(true);
    await f.exit();
    f.active.set(1, rule(1, { expiresAt: start + 4500 }));
    f.runner.notifyChanged(f.active.get(1)!);
    await f.wait(500);
    expect(f.commits).toEqual([expect.objectContaining({ message: expect.stringContaining("accepted") })]);
    expect(f.active.has(1)).toBe(true);
    expect(f.jobs).toHaveLength(2);
    f.jobs[1]!.onLine("extended");
    await f.wait(500);
    expect(f.commits[1]).toMatchObject({ status: "expired", message: expect.stringContaining("extended") });
  });

  it("collects through an extended deadline on the same process", async () => {
    const f = fixture(rule(1, { expiresAt: start + 1000 }));
    f.runner.start();
    f.runner.notifyChanged(rule(1, { expiresAt: start + 5000 }));
    vi.setSystemTime(start + 1200);
    f.jobs[0]!.onLine("extended");
    await f.wait(3000);
    expect(f.jobs).toHaveLength(1);
    expect(f.jobs[0]!.signal.aborted).toBe(false);
    expect(f.commits).toEqual([expect.objectContaining({ message: expect.stringContaining("extended") })]);
  });

  it("bounds shutdown even when the launcher never settles", async () => {
    const f = fixture(rule(1));
    f.runner.start();
    const closed = f.runner.close();
    await vi.runAllTimersAsync();
    expect(f.runner.runningIds().size).toBe(0);
    await closed;
    f.jobs[0]!.onLine("late");
    await f.exit();
    expect(f.commits).toEqual([]);
  });

  it("keeps a batch across command restarts and rechecks only its own pending message without polling", async () => {
    const f = fixture(rule(1));
    f.runner.start();
    f.options.hasPendingMessage.mockReturnValue(true);
    f.jobs[0]!.onLine("one");
    await f.exit();
    await f.wait(5000);
    expect(f.options.hasPendingMessage).toHaveBeenCalledTimes(1);
    f.jobs[1]!.onLine("two");
    await f.wait(HOUR);
    expect(f.options.hasPendingMessage).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    f.runner.notifyChanged({ settledTriggerId: 7 });
    await f.wait(0);
    expect(f.options.hasPendingMessage).toHaveBeenCalledTimes(1);
    f.runner.notifyChanged({ settledTriggerId: 1 });
    await f.wait(0);
    expect(f.options.hasPendingMessage).toHaveBeenCalledTimes(2);
    expect(f.commits).toHaveLength(0);
    f.options.hasPendingMessage.mockReturnValue(false);
    f.runner.notifyChanged({ settledTriggerId: 1 });
    f.runner.notifyChanged({ settledTriggerId: 1 });
    await f.wait(0);
    expect(f.commits).toHaveLength(1);
    expect(f.commits[0]!.message).toContain("one\ntwo");
  });

  it("throttles silently and reports the skipped lines with the next event", async () => {
    const f = fixture(rule(1, { maxPerHour: 1 }));
    f.runner.start();
    f.jobs[0]!.onLine("one");
    await f.wait(3000);
    f.jobs[0]!.onLine("limited");
    await f.wait(HOUR);
    expect(f.commits).toHaveLength(1);
    f.jobs[0]!.onLine("new");
    await f.wait(3000);
    expect(f.commits[1]!.message).toContain("此前因限流略过 1 行");
    expect(f.options.load).toHaveBeenCalledOnce();
  });

  it("backs off silently until the fifth consecutive rapid exit, resetting after stable runtime", async () => {
    const f = fixture(rule(1));
    f.runner.start();
    await f.exit();
    await f.wait(5000);
    await f.exit({ runtimeMs: TRIGGER_CRASH_STABLE_MS });
    await f.wait(5000);
    for (const delay of [5000, 10000, 20000, 40000]) {
      const count = f.jobs.length;
      await f.exit({ code: 0, runtimeMs: TRIGGER_CRASH_STABLE_MS - 1 });
      await f.wait(delay - 1);
      expect(f.jobs).toHaveLength(count);
      expect(f.commits).toHaveLength(0);
      await f.wait(1);
      expect(f.jobs).toHaveLength(count + 1);
    }
    await f.exit({ code: 9, stderr: "boom" });
    await f.wait(600000);
    expect(f.commits).toEqual([expect.objectContaining({ status: "failed", message: expect.stringContaining("退出码：9\n错误输出：boom") })]);
    expect(f.jobs).toHaveLength(7);
  });

  it("holds slots through expiry cleanup, starts the next command on exit and keeps clocks independent", async () => {
    const rules = Array.from({ length: TRIGGERS_RUNNING_PROCS_MAX + 1 }, (_, i) => rule(i + 1, { expiresAt: i ? null : start + 100 }));
    const f = fixture(...rules, rule(100, { command: "hub clock --after 1s", nextFireAt: start }));
    f.runner.start();
    expect(f.jobs).toHaveLength(8);
    expect(f.commits[0]!.status).toBe("completed");
    await f.wait(100);
    expect(f.jobs[0]!.signal.aborted).toBe(true);
    expect(f.commits[1]).toEqual({ status: "expired" });
    expect(f.runner.runningIds().size).toBe(8);
    expect(vi.getTimerCount()).toBe(0);
    await f.exit({}, 0);
    expect(f.jobs[8]!.id).toBe(9);
    const closed = f.runner.close();
    for (let i = 1; i < 9; i++) await f.exit({}, i);
    await closed;
    expect(f.runner.runningIds().size).toBe(0);
  });

  it("gives two fires in one millisecond different times", async () => {
    const f = fixture(rule(1, { lastFireAt: start + 3000 }));
    f.runner.start();
    f.jobs[0]!.onLine("x");
    await f.wait(3000);
    expect(f.commits[0]!.lastFireAt).toBe(start + 3001);
  });

  it("survives read failure, discards replaced jobs and awaits cleanup without touching storage after close", async () => {
    const f = fixture(rule(1));
    f.options.load.mockImplementationOnce(() => { throw Error("read"); });
    f.runner.start();
    await f.wait(TRIGGER_RETRY_MS);
    f.active.set(1, rule(1, { revision: 2, once: true }));
    f.runner.notifyChanged(f.active.get(1)!);
    f.jobs[0]!.onLine("replaced");
    expect(f.jobs[0]!.signal.aborted).toBe(true);
    expect(f.jobs).toHaveLength(1);
    await f.exit();
    expect(f.jobs).toHaveLength(2);
    let settled = false;
    const closed = f.runner.close().then(() => { settled = true; });
    await f.wait(0);
    expect(settled).toBe(false);
    expect(f.jobs[1]!.signal.aborted).toBe(true);
    f.jobs[1]!.onLine("stale");
    await f.exit();
    await closed;
    expect(f.commits).toEqual([]);
    expect(f.options.load).toHaveBeenCalledTimes(2);
  });
});
