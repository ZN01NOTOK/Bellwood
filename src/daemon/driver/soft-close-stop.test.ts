// A soft close (idle, auth_refresh) lets a turn the vendor starts on its own run to the end, but a stop or shutdown always hardens it,
// whatever the instant of the call: before that turn starts, while it runs, or after a handover lease closed stdin.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workerOpsFixture } from "../ledger/test-helpers.ts";
import { wireSessionStopHandler } from "../stop-handler.ts";
import { makeHarness, realSleep, type Harness } from "./test-helpers.ts";

const SELF_TURN_AFTER_MS = 400;
// Longer than SELF_TURN_AFTER_MS so the old close escalation only wakes once the vendor turn already runs.
const INTERRUPT_GRACE_MS = 600;
const SHUTDOWN_GRACE_MS = 3_000;
const HANG_MS = 1_500;
const SELF_TEXT = "self turn finished";

type Trigger = "idle" | "auth_refresh" | "hold_max" | "exclusive";
type Phase = "before_self_turn" | "during_self_turn";
type Stop = "stop" | "shutdown" | "stop_and_end";

let h: Harness | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gate(): { path: string; open: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-soft-close-"));
  dirs.push(dir);
  const path = join(dir, "open");
  return { path, open: () => writeFileSync(path, "") };
}

async function until(pred: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await realSleep(5);
  }
}

function race<T>(p: Promise<T>): Promise<T | "hung"> {
  return Promise.race([p, realSleep(HANG_MS).then(() => "hung" as const)]);
}

/** Turn 1 leaves a background task; stdin is then soft-closed by `trigger`; the vendor starts its own turn SELF_TURN_AFTER_MS after turn 1. */
async function softClosed(trigger: Trigger) {
  const selfGate = gate();
  const t = makeHarness({
    script: {
      ignoreStdinEnd: true,
      turns: [{
        steps: [{ backgroundTasks: ["a"] }, { text: "turn one" }],
        backgroundTasksAfter: [{ afterMs: trigger === "hold_max" ? 250 : 20, tasks: [] }],
        selfTurn: { steps: [{ waitFile: selfGate.path }, { text: SELF_TEXT }], afterMs: SELF_TURN_AFTER_MS },
      }],
    },
    driver: {
      idleCloseMs: trigger === "idle" || trigger === "hold_max" ? 10 : 60_000,
      backgroundHoldMaxMs: trigger === "hold_max" ? 40 : 60_000,
      interruptGraceMs: INTERRUPT_GRACE_MS,
      shutdownGraceMs: SHUTDOWN_GRACE_MS,
    },
  });
  h = t;
  const s = t.addSession();
  await t.driver.send(s.id, { messageIds: [1], source: "user", text: "x" });
  await t.waitFor("turn.ended");
  if (trigger === "auth_refresh" || trigger === "exclusive") await t.waitFor("background.changed", (e) => e.count === 0);
  if (trigger === "auth_refresh") t.driver.invalidateAuth();
  const lease = trigger === "exclusive" ? t.driver.acquireSessionExclusive(s.id) : null;
  await until(() => t.log().some((e) => e.kind === "stdin_closed"));
  return { t, s, selfGate, lease };
}

const signals = (t: Harness) => t.log().filter((e) => e.kind === "signal").map((e) => e.signal);
const texts = (t: Harness) => t.of("agent.text").map((e) => e.text);

const TRIGGERS: Trigger[] = ["idle", "auth_refresh", "hold_max", "exclusive"];
const PHASES: Phase[] = ["before_self_turn", "during_self_turn"];
const STOPS: Stop[] = ["stop", "shutdown", "stop_and_end"];
const CELLS = TRIGGERS.flatMap((trigger) => PHASES.flatMap((phase) => STOPS.map((stop) => [trigger, phase, stop] as const)));

describe("a stop request hardens any soft close", () => {
  it.each(CELLS)("soft close by %s, %s, %s: SIGINT now, nothing hangs, the vendor turn does not finish", async (trigger, phase, stop) => {
    const { t, s, selfGate, lease } = await softClosed(trigger);
    try {
      if (phase === "before_self_turn") expect(t.of("turn.started")).toHaveLength(0);
      else await t.waitFor("turn.started");
      const call: Promise<unknown> = stop === "stop"
        ? t.driver.interrupt(s.id)
        : stop === "shutdown"
          ? t.driver.shutdown()
          : Promise.all([t.driver.interrupt(s.id), t.driver.end(s.id)]);
      expect(await race(call)).not.toBe("hung");
      const exited = await race(t.waitFor("session.exited"));
      expect(exited).not.toBe("hung");
      expect(signals(t)).toEqual(["SIGINT"]);
      // signal null: SIGINT ended it, the shutdown or interrupt grace never ran out into SIGKILL.
      expect(exited).toMatchObject({ reason: stop === "shutdown" ? "shutdown" : "interrupt", signal: null });
      if (lease) expect(await race(lease.then((release) => { release?.(); return "settled"; }))).toBe("settled");
      await realSleep(SELF_TURN_AFTER_MS);
      expect(texts(t)).not.toContain(SELF_TEXT);
    } finally {
      selfGate.open();
    }
  });
});

describe("with no stop request a soft close still lets the vendor turn finish", () => {
  it.each(TRIGGERS)("soft close by %s: no signal through the grace, the turn ends ok, then the process exits idle", async (trigger) => {
    const { t, selfGate, lease } = await softClosed(trigger);
    await t.waitFor("turn.started");
    await realSleep(INTERRUPT_GRACE_MS + 200);
    expect(signals(t)).toEqual([]);
    selfGate.open();
    await t.waitFor("turn.ended", () => true, 2);
    expect(t.of("turn.ended")[1]).toMatchObject({ ok: true, interrupted: false, messageIds: [] });
    expect(texts(t)).toContain(SELF_TEXT);
    // The fake ignores stdin EOF for good, so the close escalation ends it once the turn is over.
    const exited = await t.waitFor("session.exited");
    expect(exited.reason).toBe("idle");
    (await lease)?.();
  });
});

describe("the ledger sees a stop after a soft close as the user's stop", () => {
  it("stop clicked while only background work shows: the held report goes to the PM as stopped, not as a report from the vendor turn", async () => {
    const f = workerOpsFixture();
    const selfGate = gate();
    const t = makeHarness({
      script: {
        ignoreStdinEnd: true,
        turns: [{
          steps: [{ backgroundTasks: ["a"] }, { text: "=== 汇报 ===\n状态: 做完了\n摘要: turn one\n=== 汇报结束 ===" }],
          backgroundTasksAfter: [{ afterMs: 20, tasks: [] }],
          selfTurn: { steps: [{ waitFile: selfGate.path }, { text: SELF_TEXT }], afterMs: SELF_TURN_AFTER_MS },
        }],
      },
      driver: { idleCloseMs: 10, backgroundHoldMaxMs: 60_000, interruptGraceMs: INTERRUPT_GRACE_MS, shutdownGraceMs: SHUTDOWN_GRACE_MS },
    });
    h = t;
    try {
      const { id: workerId, workerConversationId } = f.hub("worker.start", { title: "Worker", task: "x", noWorktree: true, vendor: "claude" }).data.worker;
      const sessionId = f.sessionOf(workerId);
      const brief = f.db.get<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? AND sender = 'pm' ORDER BY id DESC LIMIT 1", workerConversationId)!.id;
      const s = t.addSession();
      t.driver.onEvent((_sid, ev) => f.ledger.applyDriverEvent(sessionId, ev));
      const unwire = wireSessionStopHandler({
        ledger: f.ledger,
        driver: { interrupt: () => t.driver.interrupt(s.id), isBusy: () => t.driver.isBusy(s.id) } as never,
        setup: { cancel: () => {}, isRunning: () => false },
        isClosing: () => false,
        log: () => {},
      });
      try {
        await t.driver.send(s.id, { messageIds: [brief], source: "user", text: "x" });
        await t.waitFor("turn.ended");
        await until(() => t.log().some((e) => e.kind === "stdin_closed"));
        expect(t.of("turn.started")).toHaveLength(0);
        f.ledger.requestStop(workerConversationId);
        expect(await race(t.driver.interrupt(s.id))).not.toBe("hung");
        expect(await t.waitFor("session.exited")).toMatchObject({ reason: "interrupt" });
        await f.ledger.settleDriverEvents();
        const events = f.db.all<{ event: string }>("SELECT json_extract(meta, '$.event') AS event FROM messages WHERE worker_id = ? AND kind = 'worker' ORDER BY id", workerId).map((r) => r.event);
        expect(events).toEqual(["started", "turn_failed"]);
        expect(texts(t)).not.toContain(SELF_TEXT);
      } finally {
        unwire();
      }
    } finally {
      selfGate.open();
      await f.close();
    }
  });
});
