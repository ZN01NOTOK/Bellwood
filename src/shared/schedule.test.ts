// 时间与时长的解析、每天的下一次（src/shared/schedule.ts）。时间都按本机本地时间，用 new Date(年, 月, 日, 时, 分) 造，和时区无关。
import { describe, expect, it } from "vitest";
import { DEFAULT_WORKER_MAX_TIME_MS, MAX_WORKER_MAX_TIME_MS, MIN_WORKER_MAX_TIME_MS } from "./limits.ts";
import {
  checkWorkerMaxTimeMs,
  formatDurationShort,
  nextDailyRun,
  parseDailyTime,
  parseDurationMs,
  parseWorkerMaxTime,
  reanchorDailyRun,
  scheduledTimeText,
} from "./schedule.ts";

const local = (day: number, h: number, m = 0, month = 10) => new Date(2026, month, day, h, m).getTime();

describe("parseDailyTime", () => {
  it.each(["00:00", "09:00", "23:59"])("%s 合法", (raw) => expect(parseDailyTime(raw)).toBe(raw));
  it.each(["9:00", "24:00", "09:60", "09:0", "0900", "09:00:00", " 09:00", "", "ab:cd"])("%j 不合法", (raw) => expect(parseDailyTime(raw)).toBeNull());
});

describe("parseDurationMs / parseWorkerMaxTime / formatDurationShort", () => {
  it("支持 30s、15m、2h、1h30m 等人类可读时长，默认兜底 30m", () => {
    expect(DEFAULT_WORKER_MAX_TIME_MS).toBe(30 * 60 * 1000);
    expect(parseDurationMs("30s")).toBe(30_000);
    expect(parseDurationMs("15m")).toBe(15 * 60_000);
    expect(parseDurationMs("2h")).toBe(2 * 3_600_000);
    expect(parseDurationMs("1h30m")).toBe(90 * 60_000);
    expect(parseDurationMs("1h15m30s")).toBe(3_600_000 + 15 * 60_000 + 30_000);
    expect(parseWorkerMaxTime("30s")).toEqual({ ok: true, maxTimeMs: 30_000 });
    expect(parseWorkerMaxTime("15m")).toEqual({ ok: true, maxTimeMs: 15 * 60_000 });
    expect(parseWorkerMaxTime("2h")).toEqual({ ok: true, maxTimeMs: 2 * 3_600_000 });
    expect(parseWorkerMaxTime("1h30m")).toEqual({ ok: true, maxTimeMs: 90 * 60_000 });
  });

  it("非法格式、小于 10 秒、超过 24 小时报中文错误", () => {
    for (const bad of ["", "0s", "30", "1.5m", "-5m", "05m", "30m1h", "2d", "abc", "15m "]) {
      expect(parseDurationMs(bad)).toBeNull();
      const parsed = parseWorkerMaxTime(bad);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toMatch(/格式不对/);
    }
    expect(parseWorkerMaxTime("9s")).toEqual({ ok: false, error: expect.stringMatching(/最短 10 秒/) });
    expect(parseWorkerMaxTime("25h")).toEqual({ ok: false, error: expect.stringMatching(/最长 24 小时/) });
    expect(checkWorkerMaxTimeMs(MIN_WORKER_MAX_TIME_MS)).toBeNull();
    expect(checkWorkerMaxTimeMs(MAX_WORKER_MAX_TIME_MS)).toBeNull();
    expect(checkWorkerMaxTimeMs(MIN_WORKER_MAX_TIME_MS - 1)).toMatch(/最短 10 秒/);
    expect(checkWorkerMaxTimeMs(MAX_WORKER_MAX_TIME_MS + 1)).toMatch(/最长 24 小时/);
    expect(checkWorkerMaxTimeMs(10_000.5)).toMatch(/整数/);
  });

  it("formatDurationShort 格式化成简短人类可读时长", () => {
    expect(formatDurationShort(30_000)).toBe("30s");
    expect(formatDurationShort(30 * 60_000)).toBe("30m");
    expect(formatDurationShort(2 * 3_600_000)).toBe("2h");
    expect(formatDurationShort(90 * 60_000)).toBe("1h30m");
  });
});

describe("下一次", () => {
  it("每天：今天还没到就是今天，到了或过了就是明天（严格晚于现在）", () => {
    expect(nextDailyRun(local(4, 8), "09:00")).toBe(local(4, 9));
    expect(nextDailyRun(local(4, 9), "09:00")).toBe(local(5, 9));
    expect(nextDailyRun(local(4, 9, 1), "09:00")).toBe(local(5, 9));
  });

  it("每天：跨月", () => {
    expect(nextDailyRun(local(30, 10), "09:00")).toBe(local(1, 9, 0, 11));
  });

  it("春季跳时（America/Los_Angeles，2026-03-08 02:00 跳到 03:00）：02:30 那天落在 03:30，之后一天回到 02:30，不会一直停在 03:30", () => {
    const oldTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      const at = (month: number, day: number, h: number, m = 0) => new Date(2026, month, day, h, m).getTime();
      expect(new Date(at(2, 8, 2, 30)).getHours()).toBe(3);
      expect(nextDailyRun(at(2, 7, 12), "02:30")).toBe(at(2, 8, 3, 30));
      expect(nextDailyRun(at(2, 8, 3, 30), "02:30")).toBe(at(2, 9, 2, 30));
      expect(new Date(nextDailyRun(at(2, 8, 3, 30), "02:30")).getHours()).toBe(2);
      // 秋季多出一小时那天：每天 09:00 不受影响
      expect(nextDailyRun(at(10, 1, 9), "09:00")).toBe(at(10, 2, 9));
    } finally {
      if (oldTz === undefined) delete process.env.TZ;
      else process.env.TZ = oldTz;
    }
  });

  it("换时区重锚：时区不变时一年里每天算好的下次原样不动（含夏令时跳时、重复的那一小时、午夜前后跳时）；换了时区落到新时区同一天的 HH:MM、且晚于上次", () => {
    const oldTz = process.env.TZ;
    const day = 24 * 60 * 60_000;
    try {
      const moved: string[] = [];
      const zones = ["America/Los_Angeles", "Europe/London", "Australia/Sydney", "Asia/Shanghai", "America/Nuuk", "America/Scoresbysund", "Australia/Lord_Howe", "America/Havana", "America/Santiago"];
      for (const tz of zones) {
        process.env.TZ = tz;
        for (const atTime of ["00:00", "00:30", "01:30", "02:30", "09:00", "23:00", "23:30", "23:59"]) {
          let last = new Date(2026, 0, 1, 12).getTime();
          for (let i = 0; i < 366; i++) {
            const next = nextDailyRun(last, atTime);
            for (const now of [last, next - 1, next, next + day]) {
              for (const lastRunAt of [last, null]) {
                const got = reanchorDailyRun(next, atTime, lastRunAt, now);
                if (got !== next) moved.push(`${tz} ${atTime} ${new Date(next).toString()} -> ${new Date(got).toString()}`);
              }
            }
            last = next;
          }
        }
      }
      expect(moved).toEqual([]);

      process.env.TZ = "America/Los_Angeles";
      const lastRun = new Date(2026, 10, 4, 9).getTime();
      const staleNext = nextDailyRun(lastRun, "09:00");
      process.env.TZ = "Asia/Shanghai";
      expect(new Date(staleNext).getHours()).toBe(1);
      expect(reanchorDailyRun(staleNext, "09:00", lastRun, lastRun + 30 * 60_000)).toBe(new Date(2026, 10, 6, 9).getTime());
    } finally {
      if (oldTz === undefined) delete process.env.TZ;
      else process.env.TZ = oldTz;
    }
  });

  it("往西换时区跨过午夜：还没到点的下次不会被拨到现在之前；换时区前就已过点的仍然当场补跑", () => {
    const oldTz = process.env.TZ;
    try {
      for (const { from, created, atTime, expected } of [
        { from: "Asia/Shanghai", created: [4, 8], atTime: "09:00", expected: [4, 9] },
        { from: "America/New_York", created: [3, 23], atTime: "01:00", expected: [4, 1] },
      ] as const) {
        process.env.TZ = from;
        const createdAt = new Date(2026, 10, created[0], created[1]).getTime();
        const pending = nextDailyRun(createdAt, atTime);
        process.env.TZ = "America/Los_Angeles";
        expect(new Date(pending).getDate()).toBe(3);
        expect(reanchorDailyRun(pending, atTime, null, createdAt + 60_000)).toBe(new Date(2026, 10, expected[0], expected[1]).getTime());
        const overdueAt = pending + 60 * 60_000;
        expect(reanchorDailyRun(pending, atTime, null, overdueAt)).toBeLessThanOrEqual(overdueAt);
      }
    } finally {
      if (oldTz === undefined) delete process.env.TZ;
      else process.env.TZ = oldTz;
    }
  });
});

describe("给人看的文字", () => {
  it("原定时间：当天只写时间，不是当天带日期", () => {
    expect(scheduledTimeText(local(4, 9), local(4, 9, 0))).toBe("09:00");
    expect(scheduledTimeText(local(3, 9, 5), local(4, 9))).toBe("11-03 09:05");
  });
});
