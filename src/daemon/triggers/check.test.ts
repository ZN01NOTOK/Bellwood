import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { TRIGGER_CHECK_INPUT_BYTES, WORKER_ROLE_NAME_MAX_CHARS } from "../../shared/limits.ts";
import { createCheckRunner } from "./check.ts";
import { checkInput, checkOutput, type CheckFacts, type CheckResult } from "./check-protocol.ts";
import type { CheckLaunch } from "./check-process.ts";

// Let a long URL hit the byte limit before the row cap with valid role names.
vi.mock("../../shared/limits.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/limits.ts")>()),
  TRIGGER_CHECK_INPUT_BYTES: 36 * 1024,
}));

const event = {
  kind: "report", workerId: 101, messageId: 12345, role: "builder", status: "done", groupId: 18,
  prUrl: "https://example.test/pr/841?token=secret#private", reportedCommit: null,
} as const;
const facts: CheckFacts = { event, history: null };
const key = (id: number, pmId = 1) => ({ triggerId: id, kind: "report" as const, pmId, revision: 1, sourceId: "report:12345" });
const rule = { command: "check", cwd: "/project", revision: 1, expiresAt: null };

it.each(["event", "history"])("validates %s roles by normalized Unicode code points", (source) => {
  const input = (role: string | null) => checkInput({
    event: source === "event" ? { ...event, role } : event,
    history: { scope: "group", complete: true, throughEventId: 456, items: [{ ...event, role: source === "history" ? role : null }] },
  });
  for (const role of [null, "𠮷".repeat(21), "𠮷".repeat(WORKER_ROLE_NAME_MAX_CHARS), "e\u0301".repeat(WORKER_ROLE_NAME_MAX_CHARS)]) {
    const parsed = JSON.parse(input(role));
    expect(source === "event" ? parsed.event.role : parsed.history.items[0].role).toBe(role?.normalize("NFC") ?? null);
  }
  expect(() => input("a".repeat(WORKER_ROLE_NAME_MAX_CHARS + 1))).toThrow();
  expect(() => input("bad/role")).toThrow();
});

it("projects a versioned snapshot, strips private fields and keeps the newest bounded history", () => {
  const privateEvent = { ...event, body: "private", toJSON: () => "secret" };
  const items = Array.from({ length: 201 }, (_, i) => ({
    ...privateEvent, workerId: Number.MAX_SAFE_INTEGER - 200 + i, role: "𠮷".repeat(WORKER_ROLE_NAME_MAX_CHARS),
    kind: "review-result" as const, status: "problem" as const,
  }));
  const prUrl = "https://example.test/pr/" + "8".repeat(1900);
  const history = { scope: "group" as const, complete: true, throughEventId: 456, items };
  const input = checkInput({ event: { ...privateEvent, prUrl: prUrl + "?token=secret" }, history });
  expect(JSON.parse(checkInput({ event: privateEvent, history })).history.items.length).toBe(200);
  expect(Buffer.byteLength(input)).toBeLessThanOrEqual(TRIGGER_CHECK_INPUT_BYTES);
  expect(input).not.toMatch(/secret|private|body/);
  const parsed = JSON.parse(input);
  expect(parsed).toMatchObject({ version: 1, event: { ...event, prUrl }, history: { complete: false, throughEventId: 456 } });
  expect(parsed.history.items.length).toBeLessThan(200);
  expect(parsed.history.items.at(-1).workerId).toBe(Number.MAX_SAFE_INTEGER);
  expect(parsed.history.items[0]).not.toHaveProperty("prUrl");
  expect(checkInput({ ...facts, event: { ...event, prUrl: "https://user:secret@example.test/" } })).not.toContain("secret");
});

it.each([
  "", "{}", "null", "1", '{"result":"match"}\nextra', '{"result":"match"}\n{"result":"no_match"}',
  '{"result":"match","command":"do"}', '{"result":"unknown","reason":42}', '{"result":"no_match","evidence":"x"}',
  '{"result":"no_match","result":"match"}', '{"result":"match","evidence":"a\\nb"}',
])("rejects incomplete, ambiguous or extra output %s", (raw) => {
  expect(checkOutput(Buffer.from(raw)).result).toBe("failed");
});

it("validates UTF-8 before accepting evidence", () => {
  const bytes = Buffer.from('{"result":"match","evidence":"a:b"}');
  expect(checkOutput(bytes)).toEqual({ result: "match", evidence: "a:b" });
  bytes[bytes.length - 3] = 0xff;
  expect(checkOutput(bytes)).toEqual({ result: "failed", reason: "invalid" });
});

function fixture() {
  const finish = new Map<number, () => void>();
  const run = vi.fn((job: CheckLaunch) => new Promise<CheckResult>((resolve) => {
    const done = () => resolve({ result: "match" });
    finish.set(job.id, done);
    job.signal.addEventListener("abort", done, { once: true });
  }));
  const current = vi.fn((): typeof rule | null => rule);
  return { run, current, finish, ...createCheckRunner({ run, current }) };
}

it("reserves two slots independently, queues eight per PM and rotates between waiting PMs", async () => {
  const runner = fixture();
  const jobs = Array.from({ length: 30 }, (_, i) => runner.enqueue(key(i + 1), facts));
  const other = runner.enqueue(key(31, 2), facts);
  const third = runner.enqueue(key(32, 3), facts);
  expect(runner.run).not.toHaveBeenCalled();
  await setImmediate();
  expect([...runner.finish.keys()]).toEqual([1, 31]);
  expect((await Promise.all(jobs.slice(9))).every((r) => r.result.result === "overloaded")).toBe(true);
  runner.finish.get(1)!();
  await jobs[0];
  await setImmediate();
  expect([...runner.finish.keys()]).toEqual([1, 31, 32]);
  await runner.cancel((k) => k.pmId === 1);
  await runner.stop();
  expect((await Promise.all([...jobs.slice(1, 9), other, third])).every((r) => r.result.result === "cancelled")).toBe(true);
  expect((await runner.enqueue(key(33), facts)).result.result).toBe("cancelled");
});

it("bounds the global backlog and can stop before launch", async () => {
  const runner = fixture();
  const jobs = Array.from({ length: 34 }, (_, i) => runner.enqueue(key(i + 1, i + 1), facts));
  expect((await runner.enqueue(key(35, 35), facts)).result.result).toBe("overloaded");
  await runner.stop();
  expect((await Promise.all(jobs)).every((r) => r.result.result === "cancelled")).toBe(true);
  expect(runner.run).not.toHaveBeenCalled();
});

it("counts timed-out preparations against the global limit until cleanup settles", async () => {
  let reject!: () => void;
  const cleanup = new Promise<void>((_, fail) => { reject = () => fail(new Error("late failure")); });
  const run = vi.fn(async (job: CheckLaunch): Promise<CheckResult> => {
    if (job.id > 2) return { result: "no_match" };
    job.retainUntil!(cleanup);
    return { result: "failed", reason: "timeout" };
  });
  const runner = createCheckRunner({ current: () => rule, run });
  const first = runner.enqueue(key(1, 1), facts);
  const second = runner.enqueue(key(2, 2), facts);
  await Promise.all([first, second]);
  const waiting = Array.from({ length: 32 }, (_, i) => runner.enqueue(key(i + 3, i + 3), facts));
  expect((await runner.enqueue(key(35, 35), facts)).result.result).toBe("overloaded");
  await setImmediate();
  expect(run).toHaveBeenCalledTimes(2);
  expect(runner.runningIds()).toEqual(new Set([1, 2]));
  reject();
  expect((await Promise.all(waiting)).every(outcome => outcome.result.result === "no_match")).toBe(true);
  expect(runner.runningIds().size).toBe(0);
  await runner.stop();
});

it.each([null, { ...rule, revision: 2 }, { ...rule, cwd: "/moved" }])("discards a late result after a rule or permission change", async (changed) => {
  const runner = fixture();
  const done = runner.enqueue(key(1), facts);
  await setImmediate();
  runner.current.mockReturnValue(changed);
  expect(runner.run.mock.calls[0]![0].current()).toBe(false);
  runner.finish.get(1)!();
  expect((await done).result.result).toBe("stale");
});

it("rechecks expiration and survives a lookup failure without leaking a slot", async () => {
  const run = vi.fn(async () => ({ result: "no_match" as const }));
  const current = vi.fn(() => ({ ...rule, expiresAt: Date.now() })).mockImplementationOnce(() => { throw new Error(); });
  const runner = createCheckRunner({ current, run });
  const jobs = [1, 2].map((id) => runner.enqueue(key(id), facts));
  expect((await Promise.all(jobs)).map((r) => r.result.result)).toEqual(["failed", "stale"]);
  expect(run).not.toHaveBeenCalled();
});

it("rejects mismatched source facts without passing them to a script", async () => {
  const runner = fixture();
  for (const mismatch of [{ sourceMessageId: 42 }, { workerId: 42 }, { groupId: 42 }, { kind: "worker-brief" as const }]) {
    expect((await runner.enqueue({ ...key(1), ...mismatch }, facts)).result).toEqual({ result: "failed", reason: "input" });
  }
  expect(runner.run).not.toHaveBeenCalled();
});

it("accepts exactly 4 KiB and rejects even one more byte", () => {
  const text = '{"result":"unknown"}'.padEnd(4096);
  expect(checkOutput(Buffer.from(text))).toEqual({ result: "unknown" });
  expect(checkOutput(Buffer.from(text + " "))).toEqual({ result: "failed", reason: "overflow" });
});

it("keeps registration order within one PM and isolates reversed completions", async () => {
  const runner = fixture();
  const one = runner.enqueue(key(1), facts);
  const two = runner.enqueue(key(2), facts);
  const three = runner.enqueue(key(3, 2), facts);
  await setImmediate();
  runner.finish.get(3)!();
  expect((await three).result.result).toBe("match");
  expect(runner.finish.has(2)).toBe(false);
  await runner.cancel((k) => k.triggerId === 1);
  expect((await one).result.result).toBe("cancelled");
  await setImmediate();
  runner.finish.get(2)!();
  expect((await two).result.result).toBe("match");
  expect(runner.runningIds().size).toBe(0);
});

it("keeps worker message and group event cutoffs distinct", () => {
  const worker = { scope: "worker" as const, throughMessageId: event.messageId, throughEventId: null, complete: true, items: [] };
  const group = { ...worker, scope: "group" as const, throughEventId: 456 };
  expect(JSON.parse(checkInput({ event, history: { ...worker, throughEventId: undefined } })).history).toEqual(worker);
  for (const history of [worker, group]) {
    expect(JSON.parse(checkInput({ event, history })).history).toEqual(history);
  }
  expect(() => checkInput({ event, history: { ...worker, throughEventId: 456 } })).toThrow();
  expect(() => checkInput({ event, history: { ...worker, throughMessageId: null } })).toThrow();
  expect(() => checkInput({ event, history: { ...group, throughEventId: null } })).toThrow();
});

it("reports only reserved and active IDs through cancellation cleanup, returning independent snapshots", async () => {
  const release = new Map<number, () => void>();
  const runner = createCheckRunner({
    current: () => rule,
    run: (job) => new Promise((resolve) => {
      job.signal.addEventListener("abort", () => release.set(job.id, () => resolve({ result: "cancelled" })));
    }),
  });
  const first = runner.enqueue(key(1), facts);
  const queued = runner.enqueue(key(2), facts);
  const removed = runner.enqueue(key(3), facts);
  expect(runner.runningIds()).toEqual(new Set([1]));
  runner.runningIds().clear();
  await setImmediate();
  const cancel = runner.cancel((k) => k.triggerId !== 2);
  expect((await removed).result.result).toBe("cancelled");
  expect(runner.runningIds()).toEqual(new Set([1]));
  release.get(1)!();
  await cancel;
  expect((await first).result.result).toBe("cancelled");
  expect(runner.runningIds()).toEqual(new Set([2]));
  await setImmediate();
  const stopped = runner.stop();
  expect(runner.runningIds()).toEqual(new Set([2]));
  release.get(2)!();
  await stopped;
  expect((await queued).result.result).toBe("cancelled");
  expect(runner.runningIds().size).toBe(0);
});
