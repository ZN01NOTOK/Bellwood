import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createSessionStore } from "../store/index.ts";
import { openTestDb } from "../store/test-helpers.ts";
import { createLedger } from "./index.ts";

const big = 1_000_000;

function setup() {
  const db = openTestDb();
  const home = mkdtempSync(join(tmpdir(), "threshold-"));
  onTestFinished(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  let now = 1000;
  const open = () => createLedger(db, { pmHomeRoot: home, now: () => now, log: () => {} });
  let ledger = open();
  function project(name: string, vendor: "codex" | "claude" = "claude") {
    const { sessionId, pm, conversation } = ledger.createPm({ name, persona: "", vendor, defaultModel: vendor === "claude" ? "opus" : null });
    const context = (context: number) => createSessionStore(db).update(sessionId, {
      lastEventAt: now, usage: { context, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const begin = () => {
      now += 60_000;
      const { messageId } = ledger.postUserMessage({ conversationId: conversation.id, clientId: String(now), text: "hi" });
      const messageIds = [messageId];
      for (const type of ["message.delivered", "message.processing"] as const) ledger.applyDriverEvent(sessionId, { type, at: now, messageIds });
      return messageIds;
    };
    const end = (messageIds: number[], tokens: number, mainWindow?: number | null) => {
      context(tokens);
      ledger.applyDriverEvent(sessionId, { type: "agent.text", at: now, uuid: String(now), text: "ok" });
      ledger.applyDriverEvent(sessionId, { type: "turn.ended", at: now, ok: true, durationMs: 1, interrupted: false, messageIds, mainWindow });
    };
    return {
      sessionId, pm, begin, end, context,
      turn: (tokens: number, size?: number | null) => end(begin(), tokens, size),
      change: (model: string) => ledger.editPersona(pm.id, { model }, { kind: "user" }),
      compact: (trigger: string) => ledger.applyDriverEvent(sessionId, { type: "context.compacted", at: now, trigger, uuid: trigger, preTokens: 123, postTokens: null }),
      point: () => ledger.snapshot().sessions.find(s => s.sessionId === sessionId)?.handoverAt,
      queued: () => !!db.get("SELECT 1 FROM handovers WHERE from_session_id=? AND status='queued'", sessionId),
    };
  }
  return {
    db, project, get ledger() { return ledger; },
    save: (tokens: number) => ledger.setHandoverThreshold(tokens),
    restart() { ledger = open(); ledger.recoverAfterRestart(); ledger.runAutoRenew(); },
    wait() { now += 3_600_000; },
  };
}

it.each([256000, 456789, 800000])("uses %i only for a proven current main model", tokens => {
  const w = setup();
  const a = w.project("a");
  w.save(tokens);
  expect(a.point()).toBeNull();
  expect(w.ledger.getLaunchContext(a.sessionId).handoverAt).toBeNull();
  a.turn(tokens - 1, big);
  expect(a.point()).toBe(tokens);
  expect(w.ledger.getLaunchContext(a.sessionId).handoverAt).toBe(tokens);
  expect(a.queued()).toBe(false);
  a.turn(tokens, big);
  expect(a.queued()).toBe(true);
});

it.each([999999, undefined])("drops a prior 1M window on a smaller or unverified reply (%s)", size => {
  const w = setup();
  w.save(750000);
  const a = w.project("a");
  a.turn(450000, big);
  a.turn(450000, null);
  expect(a.point()).toBe(750000);
  expect(a.queued()).toBe(false);
  a.turn(450000, size);
  expect(a.point()).toBe(400000);
  expect(a.queued()).toBe(true);
});

it("rejects late reports even when a model returns to its old name at the turn timestamp", () => {
  const w = setup();
  w.save(750000);
  const a = w.project("a");
  a.turn(450000, big);
  expect(a.point()).toBe(750000);
  const input = a.begin();
  a.change("sonnet");
  a.change("opus");
  expect(a.point()).toBeNull();
  a.end(input, 500000, big);
  expect(a.point()).toBeNull();
  expect(a.queued()).toBe(false);
  a.turn(500000, 200000);
  expect(a.queued()).toBe(true);
});

it("settles an earlier run without proving its window or starting an idle project", () => {
  const w = setup();
  w.save(750000);
  const a = w.project("a");
  const messageIds = a.begin();
  a.context(800000);
  w.db.run("INSERT INTO turn_completions (session_id,event,facts,next_attempt_at) VALUES (?,?,NULL,0)", a.sessionId,
    JSON.stringify({ type: "turn.ended", at: 62000, messageIds, ok: true, interrupted: false, durationMs: 1, mainWindow: big }));
  w.restart();
  expect(w.db.get("SELECT status FROM turns ORDER BY id DESC LIMIT 1")).toMatchObject({ status: "ended" });
  expect(w.ledger.snapshot().handoverThreshold).toBe(750000);
  expect(a.point()).toBeNull();
  a.turn(800000, null);
  expect(a.queued()).toBe(false);
  a.turn(800000, big);
  expect(a.queued()).toBe(true);
});

it("keeps automatic compaction across restarts, excluding manual compaction", () => {
  const w = setup();
  w.save(750000);
  const a = w.project("a");
  a.turn(300000, big);
  a.compact("manual");
  expect(a.point()).toBe(750000);
  a.compact("auto");
  expect(a.point()).toBe(400000);
  w.restart();
  a.turn(400000, big);
  expect(a.point()).toBe(400000);
  expect(a.queued()).toBe(true);
});

it("cancels only pending automatic work without spending retries or reviving it after restart", () => {
  const w = setup();
  const a = w.project("a");
  for (let i = 0; i < 3; i++) {
    w.save(400000);
    a.turn(500000, big);
    expect(a.queued()).toBe(true);
    w.save(800000);
    expect(a.queued()).toBe(false);
  }
  w.restart();
  expect(w.ledger.claimHandover()).toBeNull();
  a.turn(799999, big);
  expect(a.queued()).toBe(false);
  a.turn(800000, big);
  expect(w.ledger.claimHandover()).not.toBeNull();
});

it("keeps queued jobs with unknown proof and unrelated retries", () => {
  const w = setup();
  const c = w.project("c", "codex");
  c.turn(399999, big);
  expect(c.queued()).toBe(false);
  c.turn(400000, big);
  const job = w.ledger.claimHandover()!;
  w.ledger.handoverFailed(job.handoverId, { kind: "error", detail: "synthetic" });
  const a = w.project("a");
  a.turn(450000, big);
  w.restart();
  w.save(800000);
  expect(a.point()).toBeNull();
  expect(c.point()).toBeUndefined();
  expect(a.queued() && c.queued()).toBe(true);
  w.wait();
  expect(w.ledger.claimHandover()).not.toBeNull();
  expect(w.ledger.claimHandover()).not.toBeNull();
});

it("leaves manual and started work alone and retries a failed draft", () => {
  const w = setup();
  const a = w.project("a");
  a.turn(450000, big);
  const job = w.ledger.claimHandover()!;
  const b = w.project("b");
  b.turn(300000, big);
  w.ledger.renewSession(b.pm.id);
  w.save(800000);
  expect(b.queued()).toBe(true);
  w.ledger.handoverFailed(job.handoverId, { kind: "error", detail: "synthetic" });
  expect(a.queued()).toBe(true);
});

it("defers idle Claude projects on restart while still scanning Codex", () => {
  const w = setup();
  w.save(800000);
  const projects = ["a", "b", "c"].map(name => w.project(name));
  for (const a of projects) a.turn(450000, big);
  const c = w.project("other", "codex");
  c.context(450000);
  w.save(256000);
  w.ledger.runAutoRenew();
  expect(projects.some(p => p.queued())).toBe(false);
  w.restart();
  expect(c.queued()).toBe(true);
  expect(projects.some(p => p.queued())).toBe(false);
  projects[1]!.turn(450000, big);
  expect(projects.map(p => p.queued())).toEqual([false, true, false]);
});

it("rolls back the setting and queue together without publishing partial state", () => {
  const w = setup();
  const a = w.project("a");
  a.turn(400000, big);
  expect(a.queued()).toBe(true);
  const events: string[] = [];
  w.ledger.onChange(change => events.push(change.type));
  w.db.run(`CREATE TEMP TRIGGER reject_cancel BEFORE UPDATE ON handovers
    WHEN NEW.status = 'abandoned' BEGIN SELECT RAISE(ABORT, 'cancel failed'); END`);
  expect(() => w.save(750000)).toThrow("cancel failed");
  expect(events).toEqual([]);
  expect(a.point()).toBe(400000);
  expect(w.ledger.claimHandover()).not.toBeNull();
  w.save(750000);
  expect(events).toContain("handover.threshold.updated");
  expect(events).toContain("session.status");
});

it("keeps the default boundary after explicitly restoring it and restarting", () => {
  const w = setup();
  const a = w.project("a");
  a.turn(399999, null);
  expect(a.point()).toBe(400000);
  expect(a.queued()).toBe(false);
  w.save(800000);
  a.turn(400000, big);
  w.save(400000);
  expect(a.queued()).toBe(false);
  w.restart();
  expect(a.point()).toBe(400000);
  expect(a.queued()).toBe(true);
});

it("surfaces a missing settings table on an upgraded ledger", () => {
  const w = setup();
  w.project("current");
  w.db.exec("DROP TABLE claude_handover_setting");
  expect(() => w.ledger.snapshot()).toThrow(/no such table: claude_handover_setting/);
  expect(() => w.restart()).toThrow(/no such table: claude_handover_setting/);
});

it("reports failed settings writes and preserves the last saved threshold", () => {
  const w = setup();
  w.save(750001);
  w.db.exec(`CREATE TEMP TRIGGER reject_setting BEFORE UPDATE ON claude_handover_setting
    BEGIN SELECT RAISE(ABORT, 'setting write failed'); END`);
  expect(() => w.save(800000)).toThrow("setting write failed");
  expect(w.ledger.snapshot().handoverThreshold).toBe(750001);
});
