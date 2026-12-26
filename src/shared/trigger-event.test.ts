import { expect, it } from "vitest";
import { TRIGGER_COMMAND_MAX_CHARS, TRIGGER_EVENT_COUNT_MAX, TRIGGER_EVENT_COUNT_MIN } from "./limits.ts";
import { TRIGGER_EVENT_KINDS, validateTriggerEvent } from "./trigger-event.ts";

it("validates bounded event conditions and normalizes role and check command", () => {
  for (const kind of TRIGGER_EVENT_KINDS) expect(validateTriggerEvent({ kind }).ok).toBe(true);
  expect(validateTriggerEvent({ kind: "report", role: "cafe\u0301", nth: TRIGGER_EVENT_COUNT_MIN, check: " test " }))
    .toEqual({ ok: true, value: { kind: "report", role: "café", nth: TRIGGER_EVENT_COUNT_MIN, check: "test" } });
  expect(validateTriggerEvent({ kind: "before-worker-start", serial: TRIGGER_EVENT_COUNT_MAX, status: "done" }).ok).toBe(true);
  for (const args of [
    null, {}, { kind: "unknown" }, { kind: "worker-brief", wake: true }, { kind: "before-worker-start", check: "listen" },
    { kind: "turn-failed", status: "problem" }, { kind: "review-result", serial: 2 }, { kind: "worker-brief", nth: 2 },
    ...[{ roleId: 3 }, { role: " " }, { status: "FAIL" }, { nth: 2, serial: 3 }, { nth: 2.5 }, { serial: 1 }, { nth: TRIGGER_EVENT_COUNT_MAX + 1 },
      { check: "\0" }, { check: " " }, { check: "a".repeat(TRIGGER_COMMAND_MAX_CHARS + 1) }, { groupId: 0 }, { wake: 1 },
    ].map(fields => ({ kind: "report", ...fields })),
  ]) expect(validateTriggerEvent(args).ok).toBe(false);
});
