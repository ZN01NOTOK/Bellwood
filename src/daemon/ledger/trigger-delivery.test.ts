import { setImmediate } from "node:timers/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  PM_NOTICE_BATCH_CHARS, PM_NOTICE_BUSY_MS, PM_NOTICE_IDLE_MS, PM_ARCHIVE_RETENTION_MS, PM_DELIVERED_WORKER_REPORT_MAX_CHARS, TRIGGER_EVENT_ATTACH_MAX_CHARS, TRIGGER_EVENT_RUNS_MAX, TRIGGER_EVENT_WAKE_CHAIN_MAX,
  TRIGGER_EVENT_WAKE_PER_PM_HOUR, TRIGGER_RATE_WINDOW_MS,
} from "../../shared/limits.ts";
import type { TriggerEventReminder } from "../../shared/trigger-event.ts";
import { REPORT_END, REPORT_START } from "../../shared/worker.ts";
import { listActions } from "../actions/index.ts";
import { makeHarness } from "../driver/test-helpers.ts";
import { canDeliverSystemMessage, createSessionSendHandler } from "../handlers.ts";
import { PM_RESULT_HINT } from "../prompt.ts";
import { createSessionStore } from "../store/index.ts";
import { openDatabase } from "../store/db.ts";
import { createLedgerContext } from "./context.ts";
import { createLedgerMessages } from "./messages.ts";
import { createLedgerSessions } from "./sessions.ts";
import { workerOpsFixture } from "./test-helpers.ts";
import { bindTriggerRemindersIn, cancelTriggerWakesIn, enqueueFixedWakesIn, enqueueTriggerWakeIn } from "./trigger-delivery.ts";
import { recentTriggerEventRuns, recordTriggerEventRunIn, triggerEventRateLimit } from "./trigger-event-runs.ts";
import { saveTriggerEventIn } from "./trigger-store.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture({ readonlyKernelSandboxed: () => true }); });
afterEach(async () => { await f.close(); });

function context() {
  return createLedgerContext(f.db, { now: f.now });
}

function reminder(sourceMessageId: number, body: string, wake = false, triggerId?: number): TriggerEventReminder {
  const { workerId, sender, meta } = f.ledger.getMessage(sourceMessageId)!;
  const pmId = f.pm.pm.id;
  const kind = sender === "pm" ? "worker-brief" : meta?.event === "turn_failed" ? "turn-failed" : meta?.reviewFact ? "review-result" : "report";
  if (triggerId === undefined) {
    triggerId = f.db.run("INSERT INTO triggers(pm_id,name,command,body,created_at,updated_at) VALUES(?,'Check','',?,?,?)",
      pmId, body, f.now(), f.now()).lastInsertRowid;
    saveTriggerEventIn(f.db, triggerId, { kind, wake });
  }
  const item = { pmId, triggerId, name: "Check", body, revision: 1, sourceId: String(sourceMessageId), sourceMessageId, kind, workerId: workerId! } as const;
  const runId = recordTriggerEventRunIn(f.db, { ...item, status: "checking", delivery: wake ? "wake" : "attached", firedAt: f.now() });
  if (!runId) throw new Error("Missing run");
  return { ...item, runId };
}

function bind(messageId: number, ...items: TriggerEventReminder[]) {
  const ctx = context();
  return ctx.write(p => {
    p.changes.push({ type: "message.created", data: { message: f.ledger.getMessage(messageId)! } });
    return bindTriggerRemindersIn(ctx, p, messageId, items);
  });
}

function wake(item: TriggerEventReminder, options?: Parameters<typeof enqueueTriggerWakeIn>[3]) {
  const ctx = context();
  return ctx.write(p => enqueueTriggerWakeIn(ctx, p, item, options));
}

const run = (item: TriggerEventReminder) => recentTriggerEventRuns(f.db, item.triggerId, f.now()).find(r => r.id === item.runId)!;
const delivered = (id: number) => f.deliveryText(id);
const pause = (item: TriggerEventReminder) => f.db.run("UPDATE triggers SET revision=revision+1,enabled=0 WHERE id=?", item.triggerId);

function start(title: string) {
  return f.hub("worker.start", { title, task: "Investigate", noWorktree: true }).data.worker.id;
}

function report(title: string) {
  const workerId = start(title);
  f.begin(workerId);
  f.emit(workerId, { type: "agent.text", uuid: title, at: f.now(),
    text: `${REPORT_START}\n状态: 做完了\n摘要: ${title}\n${REPORT_END}` });
  f.end(workerId);
  return f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND meta->>'event'='report'", workerId)!.id;
}

function sender(t: ReturnType<typeof makeHarness>) {
  const handle = createSessionSendHandler({
    driver: t.driver, ledger: f.ledger, sessions: createSessionStore(f.db), tokens: { revoke: vi.fn() }, now: f.now,
  });
  return (id: number) => {
    const action = listActions(f.db).findLast(a => a.type === "session.send" && a.params.messageId === id);
    if (action?.type !== "session.send") throw new Error("Missing send action");
    return handle(action);
  };
}

it("keeps a reminder on its first queued report through priority and retries", async () => {
  const waitFile = join(f.root, "release");
  const t = makeHarness({ script: { turns: [{ steps: [{ waitFile }] }] },
    driver: { canDeliverSystemMessage: canDeliverSystemMessage.bind(null, f.ledger), deliverySuffix: f.ledger.deliverySuffix } });
  try {
    const { sessionId } = f.pm;
    t.addSession({ id: sessionId });
    t.driver.onEvent((session, event) => { if (!("messageIds" in event && event.messageIds?.includes(999))) f.ledger.applyDriverEvent(session, event); });
    await t.driver.send(sessionId, { source: "user", messageIds: [999], text: "busy" });
    f.hub("trigger.add", { event: { kind: "report" }, name: "alpha", body: "reminder A", maxPerHour: 1 });
    const a = report("Alpha");
    const post = f.ledger.postUserMessage({ conversationId: f.project.conversationId, clientId: "mid", text: "priority" }).messageId;
    const b = report("Beta");
    expect(delivered(b)).not.toContain("reminder A");
    const cancelled = reminder(a, "obsolete", true);
    const notice = wake(cancelled)!;
    const live = wake(reminder(a, "live wake", true))!;
    const send = sender(t);
    expect(await send(a)).toMatchObject({ kind: "later" });
    expect(await send(notice)).toMatchObject({ kind: "later" });
    pause(cancelled);
    expect(await send(live)).toMatchObject({ kind: "later" });
    const late = reminder(a, "too late");
    const ctx = context();
    expect(ctx.write(p => bindTriggerRemindersIn(ctx, p, a, [late]))).toEqual([]);
    await send(a);
    await send(post);
    await send(b);
    writeFileSync(waitFile, "");
    await t.waitFor("turn.ended", () => true, 2);
    await f.ledger.settleDriverEvents();
    f.advance(PM_NOTICE_IDLE_MS);
    await send(a);
    await t.waitFor("turn.ended", () => true, 3);
    expect(t.of("message.delivered").map(e => e.messageIds)).toEqual([[999], [post], [a, b, live]]);
    expect(run(cancelled).status).toBe("cancelled");
    expect(t.stdinTexts().join("")).not.toContain("too late");
    expect(t.stdinTexts()).toEqual(["busy", expect.stringMatching(/^priority\b/), expect.stringContaining("reminder A")]);
    expect(t.stdinTexts()[2]).toContain("Beta");
    expect(t.stdinTexts()[2]).toContain("live wake");
  } finally {
    writeFileSync(waitFile, "");
    await t.cleanup();
  }
});

function followUp(workerId: number) {
  return f.hub("worker.send", { workerId, text: "Keep compatibility" }).data.messageId;
}

function nextResult(workerId: number, mode: string, early: number | null) {
  if (mode === "direct") {
    const conversationId = f.hub("worker.show", { workerId }).data.worker.workerConversationId;
    f.ledger.postUserMessage({ conversationId, clientId: "direct", text: "Check compatibility" });
    return;
  }
  const messageIds: number[] = [];
  if (mode === "self") f.emit(workerId, { type: "turn.started", at: f.now() });
  else if (early !== null) {
    messageIds.push(early);
    f.emit(workerId, { type: "message.processing", messageIds, at: f.now() });
  } else {
    followUp(workerId);
    messageIds.push(f.begin(workerId));
  }
  const body = "已兼容旧版。" + "y".repeat(PM_DELIVERED_WORKER_REPORT_MAX_CHARS);
  f.emit(workerId, { type: "agent.text", uuid: "next", at: f.now(),
    text: `${body}\n\n${REPORT_START}\n状态: 做完了\n摘要: Compatible\n${REPORT_END}` });
  f.end(workerId, { messageIds });
  return f.db.get<{ id: number }>(
    "SELECT id FROM messages WHERE worker_id=? AND meta->>'event'='report' ORDER BY id DESC LIMIT 1", workerId,
  )!.id;
}

it.each(["follow-up", "mid-turn", "direct", "self"])("checks a held report at write time after %s", async mode => {
  const risk = "空值被写成零，先不要发布。";
  const rule = f.hub("trigger.add", { event: { kind: "report" }, name: "Check", body: "Inspect result" }).data.trigger;
  const receipt = (source: number) => recentTriggerEventRuns(f.db, rule.id, f.now()).find(r => r.sourceMessageId === source);
  const workerId = start("Check");
  const first = f.begin(workerId);
  const early = mode === "mid-turn" ? followUp(workerId) : null;
  if (early) f.emit(workerId, { type: "message.delivered", messageIds: [early], midTurn: true, at: f.now() });
  const body = risk + "x".repeat(PM_DELIVERED_WORKER_REPORT_MAX_CHARS);
  f.emit(workerId, { type: "agent.text", uuid: "risk", at: f.now(),
    text: `${body}\n\n${REPORT_START}\n状态: 做完了\n摘要: Check\n${REPORT_END}` });
  f.end(workerId, { messageIds: [first] });
  const id = f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND meta->>'event'='report'", workerId)!.id;
  const wakeId = wake(reminder(id, "Expired wake", true))!;
  const waitFile = join(f.root, "release");
  const t = makeHarness({ script: { capabilities: [], turns: [{ steps: [{ waitFile }] }] },
    driver: { canDeliverSystemMessage: canDeliverSystemMessage.bind(null, f.ledger), deliverySuffix: f.ledger.deliverySuffix } });
  try {
    t.addSession({ id: f.pm.sessionId });
    t.driver.onEvent((session, event) => f.ledger.applyDriverEvent(session, event));
    const busy = f.ledger.postUserMessage({ conversationId: f.project.conversationId, clientId: "busy", text: "busy" }).messageId;
    const send = sender(t);
    await send(busy);
    expect(delivered(id)).toContain("Inspect result");
    expect(await send(id)).toMatchObject({ kind: "later" });
    const next = nextResult(workerId, mode, early);
    const expected = next === undefined ? [busy, id] : [busy, id, next, f.db.get<{ id: number }>(
      "SELECT id FROM messages WHERE session_id=? AND meta->>'event'='trigger.fire' AND status='queued'", f.pm.sessionId,
    )!.id];
    expect(await send(wakeId)).toMatchObject({ skipped: true });
    for (const pending of expected.slice(1)) await send(pending);
    writeFileSync(waitFile, "");
    await t.waitFor("turn.ended");
    await f.ledger.settleDriverEvents();
    f.advance(PM_NOTICE_IDLE_MS);
    await send(id);
    await t.waitFor("turn.ended", () => true, 2);
    await f.ledger.settleDriverEvents();
    const wire = t.stdinTexts()[1]!;
    expect(t.of("message.delivered").map(e => e.messageIds)).toEqual([[busy], expected.slice(1)]);
    const parts = wire.split(/\n\n(?=【消息 #\d+)/u);
    expect(parts.map(part => part.split("\n", 1)[0])).toEqual([
      PM_RESULT_HINT, `【消息 #${id}，待跟进】`,
      ...(next === undefined ? [] : [
        `【消息 #${next}，待跟进】`, `【消息 #${expected[3]}】`, `【消息 #${id} 的补充】`, `【消息 #${next} 的补充】`,
      ]),
    ]);
    const [, prior, latest, wakeText, priorNote, latestNote] = parts;
    const warning = priorNote ?? prior!;
    expect(prior).toContain(risk);
    expect.soft(warning).toContain("先前");
    expect.soft(warning.includes("这条写在你上次给它发话之前")).toBe(mode === "follow-up");
    expect.soft(prior).toContain(`已截断，需要看全文运行 hub worker show ${workerId} --report 1）`);
    expect.soft(prior?.match(/--report/g)).toHaveLength(1);
    expect(f.hub("worker.show", { workerId, report: 1 }).text).toContain(body);
    expect.soft(prior).not.toContain("Inspect result");
    expect.soft(receipt(id)?.status).toBe("cancelled");
    expect(wire.match(/Inspect result/gu) ?? []).toHaveLength(mode === "direct" ? 0 : 1);
    if (mode !== "direct") {
      expect(latest).toContain("已兼容旧版。");
      expect(latest).toContain(`hub worker show ${workerId} --report 2）`);
      expect(latest?.match(/--report/gu)).toHaveLength(1);
      expect(wakeText).toContain(`来源：Worker #${workerId} 的汇报（消息 #${next}）`);
      expect(latestNote).toContain("Inspect result");
      expect(receipt(next!)?.status).toBe("sent");
    }
  } finally {
    writeFileSync(waitFile, "");
    await t.cleanup();
  }
});

it.each(["before", "after", "resume", "close", "revision"])("settles only the reminders in the actual write (%s)", async change => {
  const id = report("Alpha");
  const a = reminder(id, "First instruction"), b = reminder(id, "Second instruction");
  bind(id, a, b);
  const workerId = a.workerId!;
  const { sessionId } = f.pm;
  const t = makeHarness({ driver: { canDeliverSystemMessage: canDeliverSystemMessage.bind(null, f.ledger), deliverySuffix: f.ledger.deliverySuffix } });
  try {
    t.addSession({ id: sessionId });
    const later = change === "before" ? nextResult(workerId, "self", null) : undefined;
    if (change === "revision") pause(b);
    f.advance(PM_NOTICE_IDLE_MS);
    await sender(t)(id);
    await t.waitFor("turn.ended");
    const [wire] = t.stdinTexts();
    expect(wire).toContain("Alpha");
    const original = later ? wire!.split(`【消息 #${later} 的补充】`)[0]! : wire!;
    expect(original.includes(a.body)).toBe(change !== "before");
    expect(original.includes(b.body)).toBe(change !== "before" && change !== "revision");
    if (change === "after") nextResult(workerId, "self", null);
    if (change === "resume") followUp(workerId);
    if (change === "close") f.hub("worker.end", { workerId });
    if (change === "revision") pause(a);
    const [receipt] = t.of("message.delivered");
    expect(f.ledger.getMessage(id)?.status).toBe("queued");
    f.ledger.applyDriverEvent(sessionId, receipt!);
    f.ledger.applyDriverEvent(sessionId, receipt!);
    expect([a, b].map(item => run(item).status)).toEqual([a, b].map(item => original.includes(item.body) ? "sent" : "cancelled"));
  } finally {
    await t.cleanup();
  }
});

it("uses only the successful attempt when a rejected resume retries with a different payload", async () => {
  const id = report("Retry");
  const a = reminder(id, "Keep"), b = reminder(id, "Drop");
  bind(id, a, b);
  const { sessionId } = f.pm;
  const attempts: string[] = [];
  const t = makeHarness({ driver: { deliverySuffix: (...args) => {
    const suffix = f.ledger.deliverySuffix!(...args);
    attempts.push(suffix.priority!.text);
    if (attempts.length === 1) pause(b);
    return suffix;
  } } });
  try {
    t.addSession({ id: sessionId, hasCompletedTurn: true });
    t.driver.onEvent((sid, event) => f.ledger.applyDriverEvent(sid, event));
    f.advance(PM_NOTICE_IDLE_MS);
    await sender(t)(id);
    await t.waitFor("turn.ended");
    await f.ledger.settleDriverEvents();
    expect(attempts.map(text => text.includes(b.body))).toEqual([true, false]);
    expect(t.stdinTexts()).toEqual([expect.stringContaining(a.body)]);
    expect(t.stdinTexts()[0]).not.toContain(b.body);
    expect([run(a).status, run(b).status]).toEqual(["sent", "cancelled"]);
  } finally {
    await t.cleanup();
  }
});

it("does not count a preview as a write or infer the payload of an unitemized receipt", () => {
  const id = report("Alpha"), other = report("Beta");
  const a = reminder(id, "First"), b = reminder(other, "Other");
  bind(id, a);
  bind(other, b);
  const { sessionId } = f.pm;
  const preview = f.ledger.deliverySuffix!(sessionId, [id]);
  expect(preview.priority?.text).toContain(a.body);
  expect(run(a).status).toBe("prepared");
  const action = listActions(f.db).find(row => row.type === "session.send" && row.params.messageId === id)!;
  f.ledger.onActionFailed(action, "write failed");
  expect(run(a).status).toBe("failed");
  f.ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [other], triggerReminders: preview.triggerReminders, at: f.now() });
  expect([run(a).status, run(b).status]).toEqual(["failed", "unknown"]);
  pause(a);
  const retry = f.ledger.deliverySuffix!(sessionId, [id]);
  expect(retry.triggerReminders?.runIds).toEqual([]);
  f.ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [id], triggerReminders: retry.triggerReminders, at: f.now() });
  expect(run(a).status).toBe("cancelled");
});

it.each(["delivered", "processing"])("merges recovery receipts after replaying a %s report", async status => {
  const id = report("Risk");
  const a = reminder(id, "First instruction"), b = reminder(id, "Second instruction");
  bind(id, a, b);
  const { sessionId } = f.pm;
  f.ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [id], at: f.now() });
  if (status === "processing") f.ledger.applyDriverEvent(sessionId, { type: "message.processing", messageIds: [id], at: f.now() });
  pause(b);
  const recovered = f.ledger.recoverAfterRestart();
  if (status === "delivered") expect(recovered.resentMessageIds).toContain(id);
  else expect(f.ledger.getMessage(id)?.status).toBe("queued");
  const t = makeHarness({ driver: { canDeliverSystemMessage: canDeliverSystemMessage.bind(null, f.ledger), deliverySuffix: f.ledger.deliverySuffix } });
  try {
    t.addSession({ id: sessionId });
    await sender(t)(id);
    await t.waitFor("turn.ended");
    expect(t.stdinTexts()).toEqual([expect.stringContaining(a.body)]);
    expect(t.stdinTexts()[0]).not.toContain(b.body);
    const [receipt] = t.of("message.delivered");
    f.ledger.applyDriverEvent(f.sessionOf(a.workerId!), receipt!);
    expect(run(a).status).toBe("unknown");
    f.ledger.applyDriverEvent(sessionId, receipt!);
    f.ledger.applyDriverEvent(sessionId, receipt!);
    f.ledger.applyDriverEvent(sessionId, { ...receipt!, triggerReminders: { messageId: id, runIds: [] } });
    expect(f.ledger.getMessage(id)?.status).toBe("delivered");
    expect([run(a).status, run(b).status]).toEqual(["sent", "unknown"]);
  } finally {
    await t.cleanup();
  }
});

it.each([true, false])("distinguishes an omitted reminder from an unconfirmed write after supersession (itemized=%s)", itemized => {
  const id = report("Risk"), a = reminder(id, "Check");
  bind(id, a);
  followUp(a.workerId!);
  expect(run(a).status).toBe("cancelled");
  const { sessionId } = f.pm;
  const triggerReminders = itemized ? f.ledger.deliverySuffix!(sessionId, [id]).triggerReminders : undefined;
  f.ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [id], triggerReminders, at: f.now() });
  f.ledger.applyDriverEvent(sessionId, { type: "message.processing", messageIds: [id], at: f.now() });
  expect(run(a)).toMatchObject(itemized ? { status: "cancelled", reason: "写出时提醒已失效" } : { status: "unknown" });
});

it.each(["cancel", "archive", "mismatch"])("rejects late itemized evidence after %s", change => {
  const id = report("Risk"), a = reminder(id, "Check");
  bind(id, a);
  const { sessionId } = f.pm;
  const { triggerReminders } = f.ledger.deliverySuffix!(sessionId, [id]);
  expect(triggerReminders?.runIds).toEqual([a.runId]);
  f.ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [id], at: f.now() });
  if (change === "cancel") f.ledger.applyDriverEvent(sessionId, { type: "message.cancelled", messageIds: [id], reason: "stop", at: f.now() });
  if (change === "archive") f.ledger.archivePm(f.pm.pm.id);
  if (change === "mismatch") f.db.run("UPDATE messages SET meta=json_set(meta,'$.workerId',-1) WHERE id=?", id);
  const before = f.ledger.getMessage(id)?.status;
  f.ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [id], triggerReminders, at: f.now() });
  expect(f.ledger.getMessage(id)?.status).toBe(before);
  expect(run(a).status).toBe("unknown");
});

it.each([true, false])("keeps a current failure reminder when a mid-turn input was taken=%s", taken => {
  const workerId = start("Check");
  const first = f.begin(workerId);
  const second = followUp(workerId);
  f.emit(workerId, { type: "message.delivered", messageIds: [second], midTurn: true, at: f.now() });
  if (taken) f.emit(workerId, { type: "message.processing", messageIds: [second], at: f.now() });
  f.end(workerId, { messageIds: taken ? [first, second] : [first], ok: false, error: { subtype: "failed", message: "Build failed" } });
  const id = f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND meta->>'event'='turn_failed'", workerId)!.id;
  const item = reminder(id, "Inspect failure");
  bind(id, item);
  const text = delivered(id);
  expect(text.includes("先前")).toBe(!taken);
  expect(text).toContain("Inspect failure");
  const { triggerReminders } = f.ledger.deliverySuffix!(f.pm.sessionId, [id]);
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.delivered", messageIds: [id], triggerReminders, at: f.now() });
  expect(run(item).status).toBe("sent");
});

function handover() {
  f.ledger.renewSession(f.pm.pm.id);
  const { handoverId } = f.ledger.claimHandover()!;
  f.ledger.handoverForked(handoverId, { kind: "native", ref: { forker: "codex", handle: { forkId: "fake" } } });
  f.ledger.handoverWritten(handoverId, {
    text: "handover", usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, context: 0 },
  });
}

it("moves the original through handover", () => {
  const id = report("Alpha");
  const fixed = reminder(id, "handover reminder");
  bind(id, fixed);
  const first = wake(reminder(id, "earlier", true))!;
  handover();
  const later = wake(reminder(id, "later", true))!;
  expect(delivered(id)).toContain("handover reminder");
  for (const other of [first, later]) expect(f.ledger.getMessage(other)?.sessionId).toBe(f.ledger.getMessage(id)?.sessionId);
  expect(f.ledger.getMessage(id)?.sessionId).not.toBe(f.pm.sessionId);
});

it("carries only the outgoing session's saved receipts and rejects its late events", () => {
  const { db, ledger, pm: { sessionId } } = f;
  const id = report("Risk"), other = report("Other");
  const a = reminder(id, "Check"), b = reminder(other, "Unrelated");
  for (const [messageId, item, owner] of [[id, a, sessionId], [other, b, f.sessionOf(b.workerId!)]] as const) {
    bind(messageId, item);
    const saved = { sessionId: owner, runs: { [item.runId]: "sent" } };
    db.run("UPDATE messages SET meta=json_set(meta,'$.pendingTriggerReceipts',json(?)) WHERE id=?", JSON.stringify(saved), messageId);
  }
  const { triggerReminders } = ledger.deliverySuffix!(sessionId, [other]);
  expect(triggerReminders?.runIds).toEqual([b.runId]);
  handover();
  const next = ledger.getMessage(id)!.sessionId!;
  expect(next).not.toBe(sessionId);
  expect(ledger.getMessage(other)?.sessionId).toBe(next);
  ledger.applyDriverEvent(sessionId, { type: "message.delivered", messageIds: [other], triggerReminders, at: f.now() });
  ledger.recoverAfterRestart();
  expect([run(a).status, run(b).status]).toEqual(["sent", "prepared"]);
  pause(a);
  ledger.applyDriverEvent(next, { type: "message.delivered", messageIds: [id], triggerReminders: { messageId: id, runIds: [] }, at: f.now() });
  expect(run(a).status).toBe("sent");
});

it("delivers the initial brief through the real handler without altering the stored task or follow-ups", async () => {
  f.hub("trigger.add", { event: { kind: "worker-brief" }, name: "brief", body: "First only" });
  const workerId = start("Start");
  const id = f.messageOf(workerId);
  const original = f.ledger.getMessage(id)!.text;
  const fixed = f.ledger.getMessage(id)!.meta!.triggerReminders as TriggerEventReminder[];
  const t = makeHarness();
  try {
    t.addSession({ id: f.sessionOf(workerId) });
    t.driver.onEvent((session, event) => f.ledger.applyDriverEvent(session, event));
    await sender(t)(id);
    await t.waitFor("turn.ended");
    await f.ledger.settleDriverEvents();
    expect(t.stdinTexts()).toEqual([expect.stringContaining("First only")]);
    expect(f.ledger.getMessage(id)?.text).toBe(original);
    expect(run(fixed[0]!)).toMatchObject({ status: "sent", messageId: id });
    f.hub("worker.send", { workerId, text: "More" });
    const next = f.messageOf(workerId);
    expect(bind(next, reminder(next, "Wrong target"))).toEqual([]);
    expect(delivered(next)).not.toContain("First only");
  } finally {
    await t.cleanup();
  }
});

it("limits and orders distinct reminders after projection and filters obsolete versions independently", () => {
  const id = report("Alpha");
  f.db.run("UPDATE messages SET text=text || ? WHERE id=?", "x".repeat(30000), id);
  const original = f.ledger.getMessage(id)!.text;
  const projected = delivered(id);
  expect(projected.length).toBeLessThan(original.length);
  const tooLarge = reminder(id, "x".repeat(TRIGGER_EVENT_ATTACH_MAX_CHARS));
  const a = reminder(id, "first"), b = reminder(id, "second"), c = reminder(id, "third"), d = reminder(id, "fourth");
  expect(bind(id, d, c, tooLarge, b, a, a)).toEqual([a.runId, b.runId, c.runId]);
  expect(delivered(id).startsWith(projected)).toBe(true);
  expect(delivered(id).slice(projected.length)).toMatch(/first.*second.*third/s);
  expect(run(d).status).toBe("suppressed");
  expect(run(tooLarge).status).toBe("suppressed");
  f.db.run("UPDATE triggers SET revision=revision+1 WHERE id=?", b.triggerId);
  expect(delivered(id)).not.toContain("second");
  expect(delivered(id)).toContain("third");
  expect(f.ledger.getMessage(id)?.text).toBe(original);
  const { triggerReminders } = f.ledger.deliverySuffix!(f.pm.sessionId, [id]);
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.delivered", messageIds: [id], triggerReminders, at: f.now() });
  expect([run(a).status, run(b).status, run(c).status]).toEqual(["sent", "cancelled", "sent"]);
});

it("checks a resumed source at both commit and delivery and never cancels a sibling", () => {
  const id = report("Alpha"), other = report("Beta");
  const attached = reminder(id, "short");
  bind(id, attached);
  const early = reminder(id, "early", true), late = reminder(id, "late", true);
  const notice = wake(early)!;
  const sibling = wake(reminder(other, "sibling", true))!;
  const valid = (messageId: number) => canDeliverSystemMessage(f.ledger, f.pm.sessionId, messageId);
  expect(valid(notice)).toBe(true);
  expect(wake(early)).toBeNull();
  f.hub("worker.send", { workerId: early.workerId!, text: "Continue" });
  expect(wake(late)).toBeNull();
  expect(valid(notice)).toBe(false);
  expect(valid(sibling)).toBe(true);
  expect([attached, early, late].map(item => run(item).status)).toEqual(["cancelled", "cancelled", "cancelled"]);
});

it("keeps independent same-millisecond wakes distinct and labels out-of-order evidence", () => {
  const a = report("Alpha"), b = report("Beta");
  const first = reminder(a, "check", true);
  const second = reminder(b, "check", true, first.triggerId);
  const one = wake(second, { evidence: "data\nonly" })!, two = wake(first)!;
  expect(one).not.toBe(two);
  expect(delivered(one)).toContain(`#${b}`);
  expect(delivered(one)).toContain("data\\nonly");
  expect(delivered(two)).toContain(`#${a}`);
  expect(run(first)).toMatchObject({ status: "prepared", messageId: two });
  f.ledger.applyDriverEvent(f.pm.sessionId, { type: "message.delivered", messageIds: [two], at: f.now() });
  pause(first);
  expect(canDeliverSystemMessage(f.ledger, f.pm.sessionId, two)).toBe(true);
  expect(canDeliverSystemMessage(f.ledger, f.pm.sessionId, one)).toBe(false);
  expect(run(first).status).toBe("sent");
  expect(run(second).status).toBe("cancelled");
});

it("reserves per-rule and PM quota before enqueue and suppresses known repeated wake chains", () => {
  const a = report("Alpha"), b = report("Beta");
  const first = reminder(a, "first", true);
  f.db.run("UPDATE triggers SET max_per_hour=1 WHERE id=?", first.triggerId);
  const pending = wake(first)!;
  expect(pending).toBeTypeOf("number");
  const second = reminder(b, "second", true, first.triggerId);
  expect(wake(second)).toBeNull();
  expect(run(second).status).toBe("suppressed");
  const chain = reminder(a, "chain", true);
  expect(wake(chain, { chainDepth: TRIGGER_EVENT_WAKE_CHAIN_MAX })).toBeNull();
  expect(run(chain).status).toBe("suppressed");
  for (let i = 1; i < TRIGGER_EVENT_WAKE_PER_PM_HOUR; ++i) expect(wake(reminder(a, "ok", true))).toBeTypeOf("number");
  const extra = reminder(a, "limit", true);
  expect(wake(extra)).toBeNull();
  f.advance(TRIGGER_RATE_WINDOW_MS);
  const backlog = reminder(b, "backlog", true);
  expect(wake(backlog)).toBeNull();
  expect(run(backlog).reason).toContain("待处理");
  pause(first);
  expect(canDeliverSystemMessage(f.ledger, f.pm.sessionId, pending)).toBe(false);
  expect(f.ledger.getMessage(pending)?.status).toBe("stopped");
  expect(wake(extra)).toBeNull();
  expect(wake(reminder(b, "new", true))).toBeTypeOf("number");
});

it("keeps PM quota across rule removal, reopen and archive until the first wake ages out", () => {
  const source = report("Quota");
  const pmId = f.pm.pm.id;
  for (let i = 0; i < TRIGGER_EVENT_WAKE_PER_PM_HOUR; i++) {
    const item = reminder(source, "original", true);
    const id = wake(item)!;
    expect(id).toBeTypeOf("number");
    f.hub("trigger.remove", { triggerId: item.triggerId });
    expect(f.ledger.getMessage(id)?.status).toBe("stopped");
    f.advance(1);
  }
  const extra = reminder(source, "replacement", true);
  expect(wake(extra)).toBeNull();
  expect(run(extra).reason).toContain("项目独立提醒");
  const other = f.ledger.createPm({ name: "Other", persona: "", vendor: "claude" });
  const otherRule = f.ledger.hubCall(other.sessionId, "trigger.add", {
    name: "other", event: { kind: "report", wake: true }, body: "other",
  }).data.trigger;
  expect(triggerEventRateLimit(f.db, other.pm.id, otherRule.id, true, f.now())).toBeNull();
  f.ledger.archivePm(pmId);
  f.ledger.unarchivePm(pmId);
  const file = join(f.root, "restart.sqlite");
  f.db.run("VACUUM INTO ?", file);
  const reopened = openDatabase(file);
  try {
    expect(triggerEventRateLimit(reopened, pmId, extra.triggerId, true, f.now())).toBe("pm");
  } finally {
    reopened.close();
  }
  const fresh = report("After archive");
  f.advance(TRIGGER_RATE_WINDOW_MS - TRIGGER_EVENT_WAKE_PER_PM_HOUR - 1);
  expect(wake(reminder(fresh, "early", true))).toBeNull();
  f.advance(1);
  expect(wake(reminder(fresh, "allowed", true))).toBeTypeOf("number");
  expect(wake(reminder(fresh, "full", true))).toBeNull();
  expect(f.db.all("SELECT message_id FROM trigger_event_wakes")).toHaveLength(TRIGGER_EVENT_WAKE_PER_PM_HOUR);
  f.ledger.archivePm(pmId);
  expect(f.ledger.purgeExpiredArchivedPms(f.now() + PM_ARCHIVE_RETENTION_MS)).toContain(pmId);
  expect(f.db.all("SELECT message_id FROM trigger_event_wakes")).toEqual([]);
  expect(triggerEventRateLimit(f.db, pmId, extra.triggerId, true, f.now())).toBeNull();
});

it("charges one fixed bundle even after its details rotate and shares quota with checked wakes", () => {
  const source = report("Bundle");
  const a = reminder(source, "a", true), b = reminder(source, "b", true);
  const ctx = context();
  ctx.write(p => enqueueFixedWakesIn(ctx, p, [a, b]));
  const original = run(a).messageId!;
  expect(original).toBeTypeOf("number");
  expect(run(b).messageId).toBe(original);
  for (let i = 0; i < TRIGGER_EVENT_RUNS_MAX; i++) {
    recordTriggerEventRunIn(f.db, { ...a, sourceId: `skip-${i}`, firedAt: f.now(), status: "suppressed", delivery: "wake" });
  }
  expect(f.db.get("SELECT detail FROM trigger_event_runs WHERE id=?", a.runId)).toEqual({ detail: null });
  for (let i = 1; i < TRIGGER_EVENT_WAKE_PER_PM_HOUR; ++i) expect(wake(reminder(source, "checked", true))).toBeTypeOf("number");
  const extra = reminder(source, "limit", true);
  expect(wake(extra)).toBeNull();
  expect(run(extra).reason).toContain("项目独立提醒");
  f.hub("trigger.remove", { triggerId: a.triggerId });
  expect(f.ledger.getMessage(original)?.status).toBe("stopped");
  expect(run(b).messageId).not.toBe(original);
  expect(f.ledger.getMessage(run(b).messageId!)?.status).toBe("queued");
  expect(f.db.all("SELECT message_id FROM trigger_event_wakes")).toHaveLength(TRIGGER_EVENT_WAKE_PER_PM_HOUR);
  f.ledger.purgeGrowingTables(f.now() + TRIGGER_RATE_WINDOW_MS - 1, 10);
  expect(f.db.all("SELECT message_id FROM trigger_event_wakes")).toHaveLength(TRIGGER_EVENT_WAKE_PER_PM_HOUR);
  f.ledger.purgeGrowingTables(f.now() + TRIGGER_RATE_WINDOW_MS, 1);
  expect(f.db.all("SELECT message_id FROM trigger_event_wakes")).toHaveLength(TRIGGER_EVENT_WAKE_PER_PM_HOUR - 1);
});

it("preserves a silent graph step and allows an explicit wake until delivery of the graph", () => {
  const { id: graphId } = f.hub("graph.create", { specJson: '{"title":"Graph","nodes":[{"key":"a","title":"A"}]}' }).data.graph;
  const { id } = f.hub("worker.start", { graphId, node: "a", task: "Check", noWorktree: true }).data.worker;
  f.begin(id);
  f.emit(id, { type: "agent.text", uuid: "silent", at: f.now(), text: `${REPORT_START}\n状态: 做完了\n摘要: Fine\n${REPORT_END}` });
  f.end(id);
  const source = f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND meta->>'event'='report'", id)!.id;
  expect(f.ledger.getMessage(source)?.status).toBeNull();
  const quiet = reminder(source, "quiet");
  expect(bind(source, quiet)).toEqual([]);
  expect(run(quiet)).toMatchObject({ status: "cancelled", reason: "原流程未通知 PM" });
  const notice = wake(reminder(source, "wake", true))!;
  expect(canDeliverSystemMessage(f.ledger, f.pm.sessionId, notice)).toBe(true);
  f.hub("graph.finish", { graphId, summary: "Finished" });
  expect(canDeliverSystemMessage(f.ledger, f.pm.sessionId, notice)).toBe(false);
});

it("retracts only a selected rule revision while preserving its source and concurrent notifications", () => {
  const workerId = start("Failed");
  f.begin(workerId);
  f.end(workerId, { ok: false, error: { subtype: "failed", message: "failure" } });
  const source = f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND meta->>'event'='turn_failed'", workerId)!.id;
  const item = reminder(source, "retract", true);
  const id = wake(item)!;
  const other = wake(reminder(source, "keep", true))!;
  const ctx = context();
  const sessions = createLedgerSessions(ctx);
  const messages = createLedgerMessages(ctx, sessions, { turns: () => { throw new Error("No turns expected"); } });
  ctx.write(p => cancelTriggerWakesIn(f.db, p, messages, { ...item, revision: 2 }));
  expect(f.ledger.getMessage(id)?.status).toBe("queued");
  pause(item);
  ctx.write(p => cancelTriggerWakesIn(f.db, p, messages, item));
  expect(run(item).status).toBe("cancelled");
  expect([source, id, other].map(key => f.ledger.getMessage(key)?.status)).toEqual(["queued", "stopped", "queued"]);
});

it.each(["first", "resend", "late", "missing", "both blocked"])("settles a failed receipt without retrying its report (%s)", async mode => {
  const id = report("Risk"), a = reminder(id, "First"), b = reminder(id, "Second");
  bind(id, a, b);
  const { ledger, db, pm: { sessionId } } = f;
  const delivery = { type: "message.delivered" as const, messageIds: [id], at: f.now() };
  const { triggerReminders } = ledger.deliverySuffix!(sessionId, [id]);
  expect(triggerReminders?.runIds).toEqual([a.runId, b.runId]);
  if (mode === "resend" || mode === "late") {
    ledger.applyDriverEvent(sessionId, delivery);
    expect(ledger.recoverAfterRestart().resentMessageIds).toContain(id);
  }
  const finish = async () => {
    ledger.applyDriverEvent(sessionId, { type: "message.processing", messageIds: [id], at: f.now() });
    ledger.applyDriverEvent(sessionId, { type: "turn.ended", messageIds: [id], ok: true, interrupted: false, at: f.now(), durationMs: 1 });
    await ledger.settleDriverEvents();
  };
  if (mode === "late") await finish();
  db.exec(`CREATE TEMP TRIGGER reject_receipt BEFORE UPDATE ON trigger_event_runs WHEN NEW.id=${a.runId}
    BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  if (mode === "both blocked") db.exec(`CREATE TEMP TRIGGER reject_backup BEFORE UPDATE OF meta ON messages
    WHEN NEW.meta->'pendingTriggerReceipts' IS NOT NULL BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    ledger.applyDriverEvent(sessionId, mode === "missing" ? delivery : { ...delivery, triggerReminders });
    expect(error).toHaveBeenCalled();
    expect(run(b).status).toBe(mode === "missing" ? "unknown" : "sent");
    if (mode === "both blocked") await finish();
  } finally {
    db.exec("DROP TRIGGER reject_receipt; DROP TRIGGER IF EXISTS reject_backup");
    error.mockRestore();
  }
  const expected = mode === "missing" || mode === "both blocked" ? "unknown" : "sent";
  if (mode !== "late" && mode !== "both blocked") {
    await finish();
    expect(run(a).status).toBe(expected);
  }
  expect(ledger.getMessage(id)?.status).toBe("replied");
  expect(ledger.recoverAfterRestart().resentMessageIds).not.toContain(id);
  expect([run(a).status, run(b).status]).toEqual([expected, mode === "missing" ? "unknown" : "sent"]);
  expect(ledger.getMessage(id)?.meta?.pendingTriggerReceipts).toBeUndefined();
});

it("rolls back a failed attachment without losing the report or its send action", () => {
  const id = report("Original");
  const item = reminder(id, "never bound");
  const original = f.ledger.getMessage(id)!;
  f.db.exec(`CREATE TEMP TRIGGER reject_binding BEFORE UPDATE OF meta ON messages WHEN NEW.meta->'triggerReminders' IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(bind(id, item)).toEqual([]);
    expect(run(item).status).toBe("failed");
    expect(error).toHaveBeenCalled();
    expect(f.ledger.getMessage(id)).toEqual(original);
    expect(listActions(f.db).some(a => a.type === "session.send" && a.params.messageId === id)).toBe(true);
  } finally {
    error.mockRestore();
  }
});

it("rejects late results after revision or expiry, including a queued wake when the rule disappears", () => {
  const source = report("Alpha");
  const expired = reminder(source, "expired", true), edited = reminder(source, "edited", true);
  const removed = reminder(source, "removed", true);
  const id = wake(removed)!;
  f.db.run("UPDATE triggers SET expires_at=? WHERE id=?", f.now(), expired.triggerId);
  f.db.run("UPDATE triggers SET revision=2 WHERE id=?", edited.triggerId);
  f.db.run("DELETE FROM triggers WHERE id=?", removed.triggerId);
  expect([expired, edited].map(item => wake(item))).toEqual([null, null]);
  expect(canDeliverSystemMessage(f.ledger, f.pm.sessionId, id)).toBe(false);
  expect(f.ledger.getMessage(source)?.status).toBe("queued");
});

it("waits for verified review publication and rejects a superseded result", () => {
  const id = report("Review");
  const set = (value: string) => f.db.run("UPDATE messages SET meta=json_set(meta,'$.reviewFact.verification',?) WHERE id=?", value, id);
  set("pending");
  expect(wake(reminder(id, "pending", true))).toBeNull();
  set("verified");
  const item = reminder(id, "verified");
  const ctx = context();
  ctx.write(p => {
    p.changes.push({ type: "message.updated", data: { message: f.ledger.getMessage(id)! } });
    expect(bindTriggerRemindersIn(ctx, p, id, [item])).toEqual([item.runId]);
  });
  const notice = wake(reminder(id, "valid", true))!;
  expect(canDeliverSystemMessage(f.ledger, f.pm.sessionId, notice)).toBe(true);
  set("superseded");
  expect(canDeliverSystemMessage(f.ledger, f.pm.sessionId, notice)).toBe(false);
});

it("rolls back both a wake and its send action if reserving its receipt fails", () => {
  const source = report("Original");
  const item = reminder(source, "independent", true);
  const ctx = context();
  const actions = listActions(f.db);
  const change = vi.fn(), action = vi.fn();
  ctx.changeListeners.add(change);
  ctx.actionListeners.add(action);
  f.db.exec(`CREATE TEMP TRIGGER reject_receipt BEFORE UPDATE OF status ON trigger_event_runs WHEN NEW.status='prepared' AND NEW.id=${item.runId}
    BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(ctx.write(p => enqueueTriggerWakeIn(ctx, p, item))).toBeNull();
    expect(error).toHaveBeenCalled();
    expect(run(item).status).toBe("failed");
    expect(listActions(f.db)).toEqual(actions);
    expect(f.db.get("SELECT 1 FROM messages WHERE meta->>'$.internal.runId'=?", item.runId)).toBeUndefined();
    expect(f.db.all("SELECT message_id FROM trigger_event_wakes")).toEqual([]);
    expect(f.ledger.getMessage(source)?.status).toBe("queued");
    const next = reminder(source, "next", true);
    expect(ctx.write(p => enqueueTriggerWakeIn(ctx, p, next))).toBeTypeOf("number");
    expect(f.db.all("SELECT message_id FROM trigger_event_wakes")).toEqual([{ message_id: run(next).messageId }]);
    expect(change).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledTimes(1);
  } finally {
    error.mockRestore();
  }
});

it("sends the report with its fixed reminder while a check is held and confirms the later wake separately", async () => {
  const t = makeHarness({ driver: { canDeliverSystemMessage: canDeliverSystemMessage.bind(null, f.ledger), deliverySuffix: f.ledger.deliverySuffix } });
  const { sessionId } = f.pm;
  type Result = { result: "match"; evidence: string };
  let resolve!: (result: Result) => void;
  const pending = new Promise<Result>(done => { resolve = done; });
  const check = vi.fn(() => pending);
  f.ledger.triggerChecks.install(check);
  try {
    t.addSession({ id: sessionId });
    t.driver.onEvent((session, event) => f.ledger.applyDriverEvent(session, event));
    const send = sender(t);
    f.hub("trigger.add", { name: "fixed", body: "First reminder", event: { kind: "report" } });
    const rule = f.hub("trigger.add", { name: "check", body: "Follow-up reminder", event: { kind: "report", check: "inspect" } }).data.trigger;
    const latest = () => recentTriggerEventRuns(f.db, rule.id, f.now())[0]!;
    const summary = () => f.hub("trigger.show", { triggerId: rule.id }).data.trigger;
    const id = report("Original");
    expect(check).not.toHaveBeenCalled();
    expect(latest().status).toBe("checking");
    f.advance(PM_NOTICE_IDLE_MS);
    await send(id);
    await t.waitFor("turn.ended");
    await f.ledger.settleDriverEvents();
    expect(check).toHaveBeenCalledOnce();
    expect(t.stdinTexts()).toEqual([expect.stringContaining("First reminder")]);
    expect(t.stdinTexts()[0]).not.toContain("Follow-up reminder");
    resolve({ result: "match", evidence: "later evidence" });
    await setImmediate();
    const wakeId = latest().messageId!;
    expect(latest()).toMatchObject({ sourceMessageId: id, status: "prepared" });
    expect(summary().lastStatus).toBeNull();
    expect(wakeId).not.toBe(id);
    f.advance(PM_NOTICE_IDLE_MS);
    await send(wakeId);
    await t.waitFor("turn.ended", () => true, 2);
    await f.ledger.settleDriverEvents();
    expect(t.stdinTexts()).toHaveLength(2);
    expect(t.stdinTexts()[1]).toContain(`消息 #${id}`);
    expect(t.stdinTexts()[1]).toContain("Follow-up reminder");
    expect(t.stdinTexts()[1]).toContain("later evidence");
    expect(latest().status).toBe("sent");
    expect(summary()).toMatchObject({ lastStatus: "sent", lastMessageId: wakeId, lastError: null });
  } finally {
    resolve({ result: "match", evidence: "cleanup" });
    await f.ledger.triggerChecks.stop();
    await t.cleanup();
  }
});

it("returns a cold batch to the ledger when the user speaks during launch", async () => {
  const { sessionId, conversation } = f.pm;
  const ids = ["One", "Two", "Three"].map(report);
  const promptFile = join(f.root, "prompt");
  writeFileSync(promptFile, "Review results");
  f.advance(PM_NOTICE_IDLE_MS);
  let user = 0;
  const t = makeHarness({ driver: {
    canDeliverSystemMessage: canDeliverSystemMessage.bind(null, f.ledger),
    prepareLaunch: async () => {
      user = f.ledger.postUserMessage({ conversationId: conversation.id, clientId: "cold", text: "Pause" }).messageId;
      return { promptFile, fingerprint: "", env: {} };
    },
  } });
  try {
    t.addSession({ id: sessionId });
    t.driver.onEvent((session, event) => f.ledger.applyDriverEvent(session, event));
    const send = sender(t);
    expect(await send(ids[0]!)).toMatchObject({ kind: "later" });
    expect(ids.map(id => f.ledger.getMessage(id)?.status)).toEqual(["queued", "queued", "queued"]);
    await send(user);
    await t.waitFor("turn.ended");
    await f.ledger.settleDriverEvents();
    await send(ids[0]!);
    await t.waitFor("turn.ended", () => true, 2);
    expect(t.of("message.delivered").map(e => e.messageIds)).toEqual([[user], ids]);
    expect(t.stdinTexts()[0]).toBe("Pause");
  } finally {
    await t.cleanup();
  }
});

it.each([false, true])("applies the event delivery mode to a standalone wake and its edits (immediate=%s)", immediate => {
  const rule = f.hub("trigger.add", { name: "event", body: "check", immediate, event: { kind: "report", wake: true } }).data.trigger;
  report("Event");
  const id = recentTriggerEventRuns(f.db, rule.id, f.now())[0]!.messageId!;
  const delay = () => f.ledger.pmPlan(f.pm.sessionId, id, true)?.delay;
  expect(delay() === 0).toBe(immediate);
  f.hub("trigger.edit", { triggerId: rule.id, immediate: !immediate });
  expect(delay() === 0).toBe(!immediate);
  expect(f.ledger.isSystemMessageCurrent!(id)).toBe(true);
});

it("leaves overdue notices in the ledger when a busy driver cannot steer", async () => {
  const { sessionId, conversation } = f.pm;
  const waitFile = join(f.root, "release");
  const t = makeHarness({ script: { capabilities: [], turns: [{ steps: [{ text: "working" }, { waitFile }] }] } });
  try {
    t.addSession({ id: sessionId });
    t.driver.onEvent((session, event) => f.ledger.applyDriverEvent(session, event));
    const send = sender(t);
    const post = (text: string) => f.ledger.postUserMessage({ conversationId: conversation.id, clientId: text, text }).messageId;
    const start = post("start");
    await send(start);
    await t.waitFor("agent.text");
    const notice = report("Original");
    f.advance(PM_NOTICE_BUSY_MS);
    expect(await send(notice)).toMatchObject({ kind: "later", reason: "session_busy" });
    const user = post("priority");
    await send(user);
    writeFileSync(waitFile, "");
    await t.waitFor("turn.ended", () => true, 2);
    await f.ledger.settleDriverEvents();
    expect(t.of("message.delivered").map(e => e.messageIds)).toEqual([[start], [user]]);
    expect(f.ledger.getMessage(notice)?.status).toBe("queued");
    await send(notice);
    await t.waitFor("turn.ended", () => true, 3);
    expect(t.of("message.delivered").map(e => e.messageIds)).toEqual([[start], [user], [notice]]);
  } finally {
    writeFileSync(waitFile, "");
    await t.cleanup();
  }
});

it("does not rewrite a delivered prefix when a new report arrives before its receipt", async () => {
  const { sessionId } = f.pm;
  const waitFile = join(f.root, "release");
  const t = makeHarness({ script: {
    capabilities: ["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "msg_lifecycle_v1"],
    turns: [{ steps: [{ text: "working" }, { waitFile }] }],
  } });
  try {
    t.addSession({ id: sessionId });
    const send = sender(t);
    const a = report("Alpha"), b = report("Beta");
    f.advance(PM_NOTICE_IDLE_MS);
    expect(await send(a)).toMatchObject({ kind: "later" });
    await t.waitFor("agent.text");
    const c = report("Gamma");
    f.advance(PM_NOTICE_BUSY_MS);
    await send(a);
    expect(t.of("message.delivered").map(e => e.messageIds)).toEqual([[a, b]]);
    f.ledger.applyDriverEvent(sessionId, t.of("message.delivered")[0]!);
    await send(a);
    await send(b);
    await send(c);
    expect(t.of("message.delivered").map(e => e.messageIds)).toEqual([[a, b], [c]]);
  } finally {
    writeFileSync(waitFile, "");
    await t.cleanup();
  }
});

it("counts required multibyte report reminders in the PM batch budget", async () => {
  const { sessionId } = f.pm;
  const body = "🚦".repeat(1400);
  f.hub("trigger.add", { name: "Risk", event: { kind: "report" }, body, maxPerHour: 60 });
  const ids = Array.from({ length: 30 }, (_, n) => report("Report " + n));
  f.advance(PM_NOTICE_IDLE_MS);
  const t = makeHarness({ driver: { deliverySuffix: f.ledger.deliverySuffix } });
  try {
    t.addSession({ id: sessionId });
    t.driver.onEvent((sid, event) => f.ledger.applyDriverEvent(sid, event));
    const send = sender(t);
    let turns = 0;
    for (const id of ids) {
      if (f.ledger.getMessage(id)?.status !== "queued") continue;
      await send(id);
      await t.waitFor("turn.ended", () => true, ++turns);
      await f.ledger.settleDriverEvents();
    }
    const writes = t.stdinTexts();
    expect(writes.map(text => text.split(body).length - 1).reduce((a, b) => a + b)).toBe(30);
    expect(t.of("message.delivered").flatMap(e => e.messageIds)).toEqual(ids);
    expect(Math.max(...writes.map(text => text.length))).toBeLessThanOrEqual(PM_NOTICE_BATCH_CHARS);
    expect(f.db.get("SELECT count(*) n FROM trigger_event_runs WHERE status='sent'")).toEqual({ n: 30 });
  } finally {
    await t.cleanup();
  }
});

it.each(["pause", "expire"])("rebuilds the batch without a stale middle wake during startup (%s)", async change => {
  const { sessionId } = f.pm;
  const first = report("First risk");
  const item = reminder(first, "Obsolete", true);
  const middle = wake(item)!;
  const last = report("Second risk");
  const promptFile = join(f.root, "prompt");
  writeFileSync(promptFile, "Review");
  f.advance(PM_NOTICE_IDLE_MS);
  const t = makeHarness({ driver: {
    canDeliverSystemMessage: canDeliverSystemMessage.bind(null, f.ledger),
    deliverySuffix: f.ledger.deliverySuffix,
    prepareLaunch: async () => {
      if (change === "pause") pause(item);
      else f.db.run("UPDATE triggers SET expires_at=? WHERE id=?", f.now(), item.triggerId);
      return { promptFile, fingerprint: "", env: {} };
    },
  } });
  try {
    t.addSession({ id: sessionId });
    t.driver.onEvent((session, event) => f.ledger.applyDriverEvent(session, event));
    const send = sender(t);
    expect(await send(first)).toMatchObject({ kind: "later" });
    expect(f.ledger.getMessage(middle)?.status).toBe("stopped");
    expect(t.of("message.delivered")).toHaveLength(0);
    await send(first);
    await t.waitFor("turn.ended");
    await f.ledger.settleDriverEvents();
    await send(last);
    expect(t.of("message.delivered").map(e => e.messageIds)).toEqual([[first, last]]);
    expect(t.stdinTexts()[0]).not.toContain("Obsolete");
  } finally {
    await t.cleanup();
  }
});
