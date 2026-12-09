// A vendor turn that starts after a soft close (idle, auth_refresh) may finish, but only up to softCloseTurnMaxMs: a stuck one must not
// hold end, new messages, or a stop forever. A background-only stop signals at once, so shutdown and a quick vendor turn cannot outrun it.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workerOpsFixture } from "../ledger/test-helpers.ts";
import { TURN_INTERRUPTED, TURN_STOPPED } from "../ledger/workers/text.ts";
import { makeHarness, realSleep, type Harness } from "./test-helpers.ts";

const SELF_TURN_AFTER_MS = 80;
// Longer than SELF_TURN_AFTER_MS so the first close escalation already finds the vendor turn running.
const INTERRUPT_GRACE_MS = 300;
const SHUTDOWN_GRACE_MS = 3_000;
const TURN_CAP_MS = 1_200;
const HANG_MS = 2_500;
const SELF_TEXT = "self turn finished";

let h: Harness | undefined;
const dirs: string[] = [];
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gate(): { path: string; open: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "agent-hub-soft-close-cap-"));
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

function race<T>(p: Promise<T>, ms = HANG_MS): Promise<T | "hung"> {
  return Promise.race([p, realSleep(ms).then(() => "hung" as const)]);
}

const signals = (t: Harness) => t.log().filter((e) => e.kind === "signal").map((e) => e.signal);
const texts = (t: Harness) => t.of("agent.text").map((e) => e.text);

/** Turn 1 leaves a background task that drains; stdin is soft-closed for idleness; the vendor then starts its own turn and sticks on a gate. */
function stuckSelfTurnScript(selfGatePath: string, firstText = "turn one") {
  return {
    ignoreStdinEnd: true,
    turns: [{
      steps: [{ backgroundTasks: ["a"] }, { text: firstText }],
      backgroundTasksAfter: [{ afterMs: 20, tasks: [] }],
      selfTurn: { steps: [{ waitFile: selfGatePath }, { text: SELF_TEXT }], afterMs: SELF_TURN_AFTER_MS },
    }],
    defaultTurn: { steps: [{ text: "second reply" }] },
  };
}

type Trigger = "idle" | "auth_refresh";

/** Soft-closes stdin by `trigger` once the background task drained; with `waitSelfTurn` false it returns before the vendor turn starts. */
async function stuckAfterSoftClose(turnCapMs: number, trigger: Trigger = "idle", waitSelfTurn = true) {
  const selfGate = gate();
  const t = makeHarness({
    script: stuckSelfTurnScript(selfGate.path),
    driver: {
      idleCloseMs: trigger === "idle" ? 10 : 60_000,
      backgroundHoldMaxMs: 60_000,
      interruptGraceMs: INTERRUPT_GRACE_MS,
      shutdownGraceMs: SHUTDOWN_GRACE_MS,
      softCloseTurnMaxMs: turnCapMs,
    },
  });
  h = t;
  const s = t.addSession();
  await t.driver.send(s.id, { messageIds: [1], source: "user", text: "x" });
  await t.waitFor("turn.ended");
  if (trigger === "auth_refresh") {
    await t.waitFor("background.changed", (e) => e.count === 0);
    t.driver.invalidateAuth();
  }
  await until(() => t.log().some((e) => e.kind === "stdin_closed"));
  if (waitSelfTurn) await t.waitFor("turn.started");
  return { t, s, selfGate };
}

describe("a stuck vendor turn after a soft close", () => {
  it.each<Trigger>(["idle", "auth_refresh"])("soft close by %s: interrupted once the turn cap runs out, SIGINT, exit as interrupt, no SIGKILL", async (trigger) => {
    const { t, selfGate } = await stuckAfterSoftClose(TURN_CAP_MS, trigger);
    try {
      await realSleep(TURN_CAP_MS / 2);
      expect(signals(t)).toEqual([]);
      const exited = await race(t.waitFor("session.exited"), TURN_CAP_MS + 4 * INTERRUPT_GRACE_MS + 1_000);
      expect(exited).not.toBe("hung");
      expect(signals(t)).toEqual(["SIGINT"]);
      expect(exited).toMatchObject({ reason: "interrupt", signal: null });
      expect(t.of("turn.ended")[1]).toMatchObject({ interrupted: true, messageIds: [] });
      expect(texts(t)).not.toContain(SELF_TEXT);
    } finally {
      selfGate.open();
    }
  });

  it("is not interrupted before the cap: the turn still finishes on its own", async () => {
    const { t, selfGate } = await stuckAfterSoftClose(60_000);
    await realSleep(TURN_CAP_MS + 2 * INTERRUPT_GRACE_MS);
    expect(signals(t)).toEqual([]);
    selfGate.open();
    await t.waitFor("turn.ended", () => true, 2);
    expect(t.of("turn.ended")[1]).toMatchObject({ ok: true, interrupted: false });
    expect(texts(t)).toContain(SELF_TEXT);
  });

  it("does not hold end: ending the session hardens the close at once", async () => {
    const { t, s, selfGate } = await stuckAfterSoftClose(60_000);
    try {
      expect(await race(t.driver.end(s.id))).not.toBe("hung");
      expect(signals(t)).toEqual(["SIGINT"]);
      expect(t.of("session.exited")[0]).toMatchObject({ reason: "interrupt", signal: null });
      expect(texts(t)).not.toContain(SELF_TEXT);
    } finally {
      selfGate.open();
    }
  });

  it("does not hold end called before the vendor turn starts: the close escalation no longer defers for an ended session", async () => {
    const { t, s, selfGate } = await stuckAfterSoftClose(60_000, "idle", false);
    try {
      expect(t.of("turn.started")).toHaveLength(0);
      expect(await race(t.driver.end(s.id))).not.toBe("hung");
      expect(t.of("turn.started")).toHaveLength(1);
      expect(signals(t)).toEqual(["SIGINT"]);
      expect(t.of("session.exited")[0]).toMatchObject({ signal: null });
      expect(texts(t)).not.toContain(SELF_TEXT);
    } finally {
      selfGate.open();
    }
  });

  it("holds a new message only until the cap, then delivers it to a fresh process", async () => {
    const { t, s, selfGate } = await stuckAfterSoftClose(TURN_CAP_MS);
    try {
      const sent = t.driver.send(s.id, { messageIds: [2], source: "user", text: "next" });
      expect(await race(sent)).not.toBe("hung");
      const ended = await race(t.waitFor("turn.ended", (e) => e.messageIds.includes(2)));
      expect(ended).toMatchObject({ ok: true });
      expect(t.of("session.exited")[0]).toMatchObject({ reason: "interrupt", signal: null });
      expect(texts(t)).toContain("second reply");
      expect(texts(t)).not.toContain(SELF_TEXT);
    } finally {
      selfGate.open();
    }
  });
});

describe("the ledger sees the cap interrupt as the system's, not the user's", () => {
  it("a Worker whose vendor turn hit the cap is told it was interrupted by the system", async () => {
    const f = workerOpsFixture();
    const selfGate = gate();
    const t = makeHarness({
      script: stuckSelfTurnScript(selfGate.path, "=== 汇报 ===\n状态: 做完了\n摘要: turn one\n=== 汇报结束 ==="),
      driver: { idleCloseMs: 10, backgroundHoldMaxMs: 60_000, interruptGraceMs: INTERRUPT_GRACE_MS, shutdownGraceMs: SHUTDOWN_GRACE_MS, softCloseTurnMaxMs: TURN_CAP_MS },
    });
    h = t;
    try {
      const { id: workerId, workerConversationId } = f.hub("worker.start", { title: "Worker", task: "x", noWorktree: true, vendor: "claude" }).data.worker;
      const sessionId = f.sessionOf(workerId);
      const brief = f.db.get<{ id: number }>("SELECT id FROM messages WHERE conversation_id = ? AND sender = 'pm' ORDER BY id DESC LIMIT 1", workerConversationId)!.id;
      const s = t.addSession();
      t.driver.onEvent((_sid, ev) => f.ledger.applyDriverEvent(sessionId, ev));
      await t.driver.send(s.id, { messageIds: [brief], source: "user", text: "x" });
      await t.waitFor("turn.ended");
      await t.waitFor("turn.started");
      expect(await race(t.waitFor("session.exited"), TURN_CAP_MS + 4 * INTERRUPT_GRACE_MS + 1_000)).toMatchObject({ reason: "interrupt" });
      await f.ledger.settleDriverEvents();
      const turns = f.db.all<{ outcome: string; stop_source: string | null }>(
        "SELECT outcome, stop_source FROM turns WHERE session_id = ? ORDER BY id", sessionId,
      );
      expect(turns.at(-1)).toMatchObject({ outcome: "interrupted" });
      expect(turns.at(-1)?.stop_source).not.toBe("user");
      const bodies = f.db.all<{ text: string; meta: string | null }>("SELECT text, meta FROM messages WHERE worker_id = ? AND kind = 'worker' ORDER BY id", workerId).map((r) => `${r.text} ${r.meta ?? ""}`);
      expect(bodies.some((b) => b.includes(TURN_INTERRUPTED))).toBe(true);
      expect(bodies.some((b) => b.includes(TURN_STOPPED))).toBe(false);
    } finally {
      selfGate.open();
      await f.close();
    }
  });
});

describe("a stop that only finds background work signals at once", () => {
  async function idleWithBackground(script: object) {
    const t = makeHarness({
      script,
      driver: { idleCloseMs: 60_000, backgroundHoldMaxMs: 60_000, interruptGraceMs: 2_000, shutdownGraceMs: SHUTDOWN_GRACE_MS },
    });
    h = t;
    const s = t.addSession();
    await t.driver.send(s.id, { messageIds: [1], source: "user", text: "x" });
    await t.waitFor("turn.ended");
    await t.waitFor("background.changed", (e) => e.count === 1);
    return { t, s };
  }

  it("shutdown right after the stop does not wipe the escalation and run into SIGKILL", async () => {
    const { t, s } = await idleWithBackground({ ignoreStdinEnd: true, turns: [{ steps: [{ backgroundTasks: ["a"] }, { text: "turn one" }] }] });
    const stopped = t.driver.interrupt(s.id);
    await t.driver.shutdown();
    await stopped;
    expect(signals(t)).toEqual(["SIGINT"]);
    expect(t.of("session.exited")[0]).toMatchObject({ reason: "interrupt", signal: null });
  });

  it("a vendor turn started by the drain right after the stop does not finish and deliver", async () => {
    const { t, s } = await idleWithBackground({
      ignoreStdinEnd: true,
      turns: [{
        steps: [{ backgroundTasks: ["a"] }, { text: "turn one" }],
        backgroundTasksAfter: [{ afterMs: 400, tasks: [] }],
        selfTurn: { steps: [{ text: SELF_TEXT }], afterMs: 420 },
      }],
    });
    expect(await race(t.driver.interrupt(s.id))).not.toBe("hung");
    expect(signals(t)).toEqual(["SIGINT"]);
    expect(t.of("session.exited")[0]).toMatchObject({ reason: "interrupt", signal: null });
    await realSleep(600);
    expect(texts(t)).not.toContain(SELF_TEXT);
  });
});
