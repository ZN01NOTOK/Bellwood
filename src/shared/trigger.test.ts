import { describe, expect, it } from "vitest";
import { MAX_TASK_BYTES, TRIGGER_COMMAND_MAX_CHARS, TRIGGERS_PER_PM_MAX } from "./limits.ts";
import {
  nextTriggerTime, parseTriggerClock, triggerClockCommand, triggerClockOf, triggerSourceLabel, validateTriggerBody,
  validateTriggerCommand, validateTriggerName,
} from "./trigger.ts";

describe("trigger clocks", () => {
  it("reserves only hub clock, validating the command and duration bounds", () => {
    expect(TRIGGERS_PER_PM_MAX).toBe(30);
    expect(parseTriggerClock("hub clocks")).toBeNull();
    for (const args of ["", "--daily 24:00", "--every 14m59s", "--every 168h1s", "--after 0s", "--after 24h1s", "--after 1s more"]) {
      expect(() => parseTriggerClock(`hub clock ${args}`)).toThrow(/hub clock/);
    }
    for (const [arg, ms] of [["--every 15m", 900000], ["--every 168h", 604800000], ["--after 1s", 1000], ["--after 24h", 86400000]] as const) {
      const clock = parseTriggerClock(`hub clock ${arg}`)!;
      expect(nextTriggerTime(clock, 10)).toBe(ms + 10);
      expect(nextTriggerTime(clock, 10, { nextFireAt: 5, lastFireAt: null })).toBe(5);
    }
  });

  it("reanchors a daily slot in local time and advances strictly past now", () => {
    const clock = parseTriggerClock("  hub clock  --daily 09:30 ")!;
    const at = (day: number, h: number) => new Date(2026, 0, day, h, 30).getTime();
    expect(nextTriggerTime(clock, at(1, 9))).toBe(at(2, 9));
    expect(nextTriggerTime(clock, at(1, 8), { nextFireAt: at(1, 10), lastFireAt: null })).toBe(at(1, 9));
  });
});

it("labels a source and builds the clock command the parser accepts", () => {
  expect(triggerSourceLabel(triggerClockCommand({ daily: "09:00" }))).toBe("每天 09:00");
  expect(triggerSourceLabel(triggerClockCommand({ everyMinutes: 90 }))).toBe("每隔 1h30m");
  expect(triggerSourceLabel("hub clock --after 30m")).toBe("30m 后一次");
  expect(triggerSourceLabel("tail -f log")).toBe("命令 `tail -f log`");
  expect(triggerClockOf("hub clock --every 1m")).toBeNull();
});

it("validates names, bodies and commands with Chinese errors", () => {
  expect(validateTriggerName("  日报 ")).toEqual({ ok: true, value: "日报" });
  for (const bad of ["", "a\nb", "【系统】", 3]) expect(validateTriggerName(bad).ok).toBe(false);
  expect(validateTriggerName("长".repeat(41))).toMatchObject({ ok: false, error: expect.stringMatching(/上限 40 字/) });
  expect(validateTriggerBody(" \n")).toMatchObject({ ok: false });
  expect(validateTriggerBody("x".repeat(MAX_TASK_BYTES + 1))).toMatchObject({ ok: false });
  expect(validateTriggerCommand(" listen ")).toEqual({ ok: true, value: { command: "listen", clock: null } });
  expect(validateTriggerCommand("hub clock --daily 9:00")).toMatchObject({ ok: false, error: expect.stringMatching(/--daily HH:MM/) });
  expect(validateTriggerCommand("x".repeat(TRIGGER_COMMAND_MAX_CHARS + 1))).toMatchObject({ ok: false });
});
