import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TASK_GROUP_SCAN_ROWS, TRIGGER_RATE_WINDOW_MS, WORKER_RETENTION_MS } from "../../shared/limits.ts";
import type { TriggerEvent } from "../../shared/trigger-event.ts";
import { createSessionStore } from "../store/index.ts";
import { workerOpsFixture } from "./test-helpers.ts";
import { activeTriggerEvents, saveTriggerEventIn } from "./trigger-store.ts";
import { triggerHistory, type HistoryFact } from "./trigger-history.ts";
import { testTriggerHistory } from "./trigger-history-test.ts";

let f: ReturnType<typeof workerOpsFixture>;
let pm: number;
let next = 0;
beforeEach(() => {
  f = workerOpsFixture();
  pm = f.pm.pm.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const serial = { kind: "report", status: "done", serial: 3 } as const;
const nth = { kind: "report", status: "done", nth: 2 } as const;
const done = "=== 汇报 ===\n状态: 做完了\n摘要: ok\n=== 汇报结束 ===";

function start(group?: number, role?: string) {
  const w = f.hub("worker.start", {
    title: "Probe", task: "Investigate", noWorktree: true, requestId: "probe-" + ++next, role,
    ...(group ? { groupId: group } : { newGroup: "Analysis" }),
  }).data.worker;
  return { id: w.id, group: w.taskGroup!.id };
}

function report(worker: ReturnType<typeof start>, again = false, problem = false) {
  const { id } = worker;
  if (again) f.hub("worker.send", { workerId: id, text: "Revise" });
  const input = f.begin(id);
  f.emit(id, { type: "agent.text", uuid: "t" + input, text: problem ? done.replace("做完了", "有问题") : done, at: f.now() });
  f.end(id);
  const row = f.db.get<{ messageId: number; throughEventId: number; groupId: number; roleId: number | null }>(
    `SELECT message_id messageId,id throughEventId,group_id groupId,role_id roleId FROM task_group_events
     LEFT JOIN worker_role_assignments USING(worker_id) WHERE worker_id=? AND kind='report' ORDER BY id DESC LIMIT 1`, id)!;
  return { kind: "report", workerId: id, ...row, status: problem ? "problem" : "done" } as const;
}

function match(fact: HistoryFact, rule: TriggerEvent = serial) {
  return triggerHistory(f.db, pm, fact).match(rule);
}

it("orders same-tick receipts, keeps the first compatible return and never counts a revision as a new person", () => {
  const a = start();
  const b = start(a.group);
  const c = start(a.group);
  const first = report(a);
  report(b);
  expect(match(report(c))).toEqual({ result: "no_match" });
  expect(match(report(a, true))).toEqual({ result: "no_match" });
  const d = report(start(a.group));
  const e = report(start(a.group));
  expect(match(e)).toEqual({
    result: "match", workerIds: [a.id, d.workerId, e.workerId], messageIds: [first.messageId, d.messageId, e.messageId],
  });
  expect(match(report(a, true))).toEqual({ result: "no_match" });
  const later = report(start(a.group));
  expect(match(later)).toMatchObject({ result: "match", workerIds: [d.workerId, e.workerId, later.workerId] });
  expect(match(d)).toEqual({ result: "no_match" });
  const before = { kind: "before-worker-start", roleId: null, groupId: a.group } as const;
  const rule = { ...serial, kind: before.kind };
  expect(match({ ...before, throughEventId: d.throughEventId }, rule).result).toBe("no_match");
  expect(match({ ...before, throughEventId: e.throughEventId }, rule).result).toBe("match");
  expect(testTriggerHistory(f.db, pm, rule, a.group)).toMatchObject({ matched: 1, unknown: 0 });
  expect(testTriggerHistory(f.db, pm, rule)).toMatchObject({ matched: 1, unknown: 0 });
  expect(testTriggerHistory(f.db, pm, serial)).toMatchObject({ matched: 2, unknown: 0 });
});

it("requires original receipts, not membership after a move, and retains the original group at report time", () => {
  const a = start();
  const other = start();
  const first = report(a);
  report(other);
  f.hub("group.set", { fromGroupId: a.group, groupId: other.group, add: [a.id] });
  const moved = report(a, true);
  const two = { ...serial, serial: 2 };
  expect(match(moved, two)).toEqual({ result: "unknown", reason: "dispatch_unverified" });
  expect(match(moved, nth).result).toBe("match");
  expect(match(moved, { ...nth, groupId: other.group }).result).toBe("no_match");
  expect(testTriggerHistory(f.db, pm, nth, other.group).matched).toBe(1);
  expect(testTriggerHistory(f.db, pm, { kind: "report" }, a.group).examples[0]?.sourceMessageId).toBe(first.messageId);
  const b = report(start(a.group));
  expect(match(b, two).result).toBe("match");
  f.db.run("DELETE FROM task_group_requests WHERE worker_id=?", b.workerId);
  expect(match(b, two).result).toBe("unknown");
  expect(match({ ...first, groupId: undefined }, two)).toEqual({ result: "unknown", reason: "group_missing" });
});

it("matches stable roles and the first qualifying status, skipping unrelated work", () => {
  const roleId = f.ledger.setWorkerRole({ kind: "user" }, f.project.id, "analyst", { text: "Check", summary: "Analysis", reason: "Test" }).role.id;
  const rule = { ...serial, roleId, role: "previous-name", serial: 2 };
  const a = start(undefined, "analyst");
  report(a, false, true);
  report(a, true);
  const unassigned = report(start(a.group));
  expect(match(unassigned, rule).result).toBe("no_match");
  const b = start(a.group, "analyst");
  const second = report(b);
  expect(match(second, rule)).toMatchObject({ result: "match", workerIds: [a.id, b.id] });
  expect(match(report(b, true), rule).result).toBe("no_match");
  expect(testTriggerHistory(f.db, pm, rule).matched).toBe(1);
  expect(testTriggerHistory(f.db, pm, { ...rule, roleId: roleId + 1 }).matched).toBe(0);
});

it("counts nth once, cutoff by cutoff, and keeps script input small and scoped to its PM", () => {
  const a = start();
  const first = report(a);
  report(a, true, true);
  const second = report(a, true);
  const third = report(a, true);
  expect([first, second, second, third].map(fact => match(fact, nth).result)).toEqual(["no_match", "match", "match", "no_match"]);
  const history = triggerHistory(f.db, pm, first).scriptHistory();
  expect(history).toEqual({
    scope: "group", complete: true, throughEventId: first.throughEventId, throughMessageId: first.messageId,
    items: [{ kind: "report", workerId: a.id, role: null, status: "done" }],
  });
  const other = f.ledger.createPm({ name: "Other", vendor: "claude", persona: "" }).pm.id;
  const foreign = triggerHistory(f.db, other, second);
  expect(foreign.match(nth).result).toBe("unknown");
  expect(foreign.scriptHistory().items).toEqual([]);
  expect(testTriggerHistory(f.db, other, nth, a.group)).toMatchObject({ scanned: 0, matched: 0, examples: [] });
  expect(testTriggerHistory(f.db, other, nth)).toMatchObject({ matched: 0, examples: [] });
});

it("shares each scan across 30 rules and scripts and avoids all reads for simple and rejected rules", () => {
  const a = start();
  const fact = report(a);
  const spy = vi.spyOn(f.db, "all");
  const batch = triggerHistory(f.db, pm, fact);
  for (let i = 0; i < 30; i++) batch.match(serial);
  expect(spy).toHaveBeenCalledTimes(1);
  batch.scriptHistory();
  for (let i = 0; i < 30; i++) batch.match(nth);
  expect(spy).toHaveBeenCalledTimes(2);
  spy.mockClear();
  const fresh = triggerHistory(f.db, pm, fact);
  for (let i = 0; i < 30; i++) {
    expect(fresh.match({ ...serial, roleId: 19 }).result).toBe("no_match");
    expect(fresh.match({ kind: "report" }).result).toBe("match");
  }
  expect(spy).not.toHaveBeenCalled();
});

it("replays stored and unsaved conditions in read-only mode with a sliding hour and millisecond times", () => {
  const a = start();
  const startTime = f.now();
  report(a);
  f.advance(TRIGGER_RATE_WINDOW_MS - 1);
  report(a, true);
  f.advance(1);
  const last = report(a, true);
  f.db.run("INSERT INTO triggers(id,pm_id,name,command,body,created_at,updated_at) VALUES(1,?,'test','','hello',1,1)", pm);
  saveTriggerEventIn(f.db, 1, { kind: "report", check: "unavailable-command" });
  const stored = activeTriggerEvents(f.db, pm, "report", f.now())[0]!;
  f.db.exec("PRAGMA query_only=ON");
  try {
    expect(testTriggerHistory(f.db, pm, stored.event, a.group)).toMatchObject({
      scanned: 4, matched: 3, unknown: 0, complete: true, from: startTime, through: f.now(), peakPerHour: 2,
    });
    expect(testTriggerHistory(f.db, pm, stored.event).examples[0]).toMatchObject({ sourceMessageId: last.messageId, reason: "check_not_run" });
    expect(testTriggerHistory(f.db, pm, nth)).toMatchObject({ matched: 1, unknown: 0 });
    expect(testTriggerHistory(f.db, pm, { kind: "worker-brief" })).toMatchObject({ matched: 1 });
  } finally {
    f.db.exec("PRAGMA query_only=OFF");
  }
});

it("cannot prove nth or the first qualifying return after losing a grouped message", () => {
  const a = start();
  report(a);
  const b = start(a.group);
  const missing = report(b);
  report(b, true);
  const third = report(b, true);
  f.db.run("DELETE FROM messages WHERE id=?", missing.messageId);
  expect(match(third, nth).result).toBe("unknown");
  expect(testTriggerHistory(f.db, pm, { ...serial, serial: 2 }, a.group)).toMatchObject({ matched: 0, complete: false });
});

it("does not treat a legacy completion with unknown eligibility as an accepted report", () => {
  const a = start();
  report(a);
  const b = start(a.group);
  const first = report(b);
  const revision = report(b, true);
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.triggerKind') WHERE id=?", first.messageId);
  const h = triggerHistory(f.db, pm, revision);
  expect(h.match(nth).result).toBe("unknown");
  expect(h.match({ ...serial, serial: 2 }).result).toBe("unknown");
  expect(h.scriptHistory()).toMatchObject({ complete: false });
  expect(testTriggerHistory(f.db, pm, { kind: "report" }, a.group)).toMatchObject({ matched: 2, unknown: 1 });
});

it("caps raw reads before filtering, reports incomplete windows and never mistakes the remaining nth for the actual nth", () => {
  const a = start();
  const first = report(a);
  f.db.transaction(() => {
    for (let i = 0; i < TASK_GROUP_SCAN_ROWS; i++) {
      const message = f.db.run(`INSERT INTO messages(dedupe_key,conversation_id,worker_id,sender,kind,text,meta,created_at,updated_at)
        SELECT ?,conversation_id,worker_id,sender,kind,text,json_set(meta,'$.status',?),created_at,updated_at FROM messages WHERE id=?`,
      "fill-" + i, i === 1 ? "done" : "problem", first.messageId);
      f.db.run("INSERT INTO task_group_events(group_id,kind,worker_id,message_id,at) VALUES(?,'report',?,?,?)",
        a.group, a.id, message.lastInsertRowid, f.now());
    }
  });
  const last = report(a, true);
  expect(match(last, nth)).toEqual({ result: "unknown", reason: "history_truncated" });
  const history = triggerHistory(f.db, pm, last).scriptHistory();
  expect(history.complete).toBe(false);
  expect(history.items).toHaveLength(TASK_GROUP_SCAN_ROWS);
  expect(testTriggerHistory(f.db, pm, { ...serial, roleId: 77 }, a.group)).toMatchObject({
    scanned: TASK_GROUP_SCAN_ROWS, matched: 0, unknown: 0, complete: false,
  });
  expect(testTriggerHistory(f.db, pm, nth, a.group)).toMatchObject({ matched: 0, unknown: 2, complete: false });
});

it("keeps verified reviews separate from silent ordinary reports and turn failures in the same group", () => {
  const a = start();
  const fact = report(a);
  const review = { kind: "review-result" } as const;
  const setReview = (verification: string) => {
    f.db.run("UPDATE messages SET meta=json_set(meta,'$.reviewFact',json_object('verification',?,'checkedAt',?)) WHERE id=?",
      verification, f.now(), fact.messageId);
  };
  setReview("pending");
  expect(testTriggerHistory(f.db, pm, review).matched).toBe(0);
  f.advance(300);
  setReview("verified");
  expect(testTriggerHistory(f.db, pm, review, a.group)).toMatchObject({ matched: 1, through: f.now() });
  expect(testTriggerHistory(f.db, pm, { kind: "report" }).matched).toBe(0);
  const b = start(a.group);
  const silent = report(b);
  f.db.run("UPDATE messages SET session_id=NULL,status=NULL WHERE id=?", silent.messageId);
  f.hub("worker.send", { workerId: b.id, text: "retry" });
  f.begin(b.id);
  f.end(b.id, { ok: false });
  const failure = { kind: "turn-failed" } as const;
  expect(testTriggerHistory(f.db, pm, failure, a.group).matched).toBe(1);
  const other = start();
  expect(testTriggerHistory(f.db, pm, failure, other.group).matched).toBe(0);
  const last = report(b, true);
  expect(match(last, nth).result).toBe("match");
  expect(match(silent, { ...serial, serial: 2 }).result).toBe("no_match");
  const replay = testTriggerHistory(f.db, pm, { kind: "report" }, a.group);
  expect(replay.matched).toBe(2);
  expect(replay.examples[1]?.sourceId).toBe(String(silent.messageId));
  expect(replay.examples[1]?.sourceMessageId).toBeUndefined();
  expect(testTriggerHistory(f.db, pm, review, a.group).matched).toBe(1);
  setReview("superseded");
  expect(testTriggerHistory(f.db, pm, review).matched).toBe(0);
  f.hub("group.set", { fromGroupId: a.group, groupId: other.group, add: [b.id] });
  expect(testTriggerHistory(f.db, pm, failure, a.group)).toMatchObject({ matched: 1, unknown: 0 });
  expect(testTriggerHistory(f.db, pm, failure, other.group)).toMatchObject({ matched: 0, unknown: 0 });
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.triggerKind','$.triggerGroupId') WHERE kind='worker' AND json_extract(meta,'$.event')='turn_failed'");
  expect(testTriggerHistory(f.db, pm, failure, other.group)).toMatchObject({ matched: 0, unknown: 1 });
});

it("excludes known ungrouped facts from group rules but keeps missing evidence unknown", () => {
  const { group } = start();
  const scoped = { kind: "report", groupId: group } as const;
  const fact = { kind: "report", roleId: null, status: "done" } as const;
  for (const rule of [scoped, serial, { ...serial, groupId: group }]) {
    expect(match(fact, rule)).toEqual({ result: "unknown", reason: "group_missing" });
    expect(match(fact, { ...rule, status: "problem" })).toEqual({ result: "no_match" });
    expect(match({ ...fact, groupId: null }, rule)).toEqual({ result: "no_match" });
  }
  const rules = (["worker-brief", "turn-failed"] as const).map(kind =>
    f.hub("trigger.add", { event: { kind, groupId: group }, name: kind, body: "Check" }).data.trigger.id);
  const w = f.hub("worker.start", { title: "Probe", task: "Check", noWorktree: true }).data.worker;
  f.begin(w.id);
  f.end(w.id, { ok: false });
  const trial = (kind: "worker-brief" | "turn-failed") => testTriggerHistory(f.db, pm, { kind, groupId: group });
  for (const triggerId of rules) expect(f.hub("trigger.show", { triggerId }).data.runs).toEqual([]);
  expect(trial("worker-brief")).toMatchObject({ matched: 1, unknown: 0 });
  expect(trial("turn-failed")).toMatchObject({ matched: 0, unknown: 0 });
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.triggerGroupId') WHERE worker_id=?", w.id);
  expect(trial("worker-brief")).toMatchObject({ matched: 1, unknown: 1 });
  expect(trial("turn-failed")).toMatchObject({ matched: 0, unknown: 1 });
});

it("separates vendor text from actual stops, including after loss of the original turn", () => {
  const w = f.hub("worker.start", { title: "Probe", task: "Check", noWorktree: true }).data.worker;
  const event = { kind: "turn-failed" } as const;
  f.begin(w.id);
  f.end(w.id, { ok: false, error: { subtype: "success", message: "被停止了" } });
  expect(testTriggerHistory(f.db, pm, event).matched).toBe(1);
  f.hub("worker.send", { workerId: w.id, text: "retry" });
  f.begin(w.id);
  f.ledger.requestStop(w.workerConversationId);
  f.end(w.id, { ok: false, interrupted: true });
  expect(testTriggerHistory(f.db, pm, event)).toMatchObject({ matched: 1, unknown: 0 });
  f.db.run("DELETE FROM turn_inputs");
  expect(testTriggerHistory(f.db, pm, event)).toMatchObject({ matched: 1, unknown: 0 });
  f.db.run("UPDATE messages SET meta=json_remove(meta,'$.triggerKind','$.triggerGroupId') WHERE kind='worker' AND json_extract(meta,'$.event')='turn_failed'");
  expect(testTriggerHistory(f.db, pm, event)).toMatchObject({ matched: 0, unknown: 2 });
});

it("distinguishes manual existing-group dispatches from new groups without configured rules", () => {
  const a = start();
  const b = start(a.group);
  const other = start();
  const before = { kind: "before-worker-start" } as const;
  expect(testTriggerHistory(f.db, pm, before)).toMatchObject({ matched: 1, unknown: 0, examples: [{ workerId: b.id }] });
  expect(testTriggerHistory(f.db, pm, before, other.group)).toMatchObject({ matched: 0, unknown: 0 });
  f.hub("group.set", { fromGroupId: a.group, groupId: other.group, add: [b.id] });
  const brief = { kind: "worker-brief" } as const;
  expect(testTriggerHistory(f.db, pm, brief, a.group)).toMatchObject({ matched: 2, unknown: 0 });
  f.db.run("UPDATE messages SET meta=NULL WHERE id=?", f.messageOf(b.id));
  expect(testTriggerHistory(f.db, pm, brief, a.group)).toMatchObject({ matched: 1, unknown: 1 });
  expect(testTriggerHistory(f.db, pm, before, a.group)).toMatchObject({ matched: 0, unknown: 1 });
});

it("keeps ungrouped PM reports through actual Worker conversation retention", () => {
  const w = f.hub("worker.start", { title: "Probe", task: "Check", noWorktree: true }).data.worker;
  for (let i = 0; i < 3; i++) {
    if (i) f.hub("worker.send", { workerId: w.id, text: "retry" });
    const input = f.begin(w.id);
    f.emit(w.id, { type: "agent.text", uuid: "t" + input, text: done, at: f.now() });
    f.end(w.id);
  }
  const original = testTriggerHistory(f.db, pm, nth);
  expect(original).toMatchObject({ matched: 1, unknown: 0 });
  f.hub("worker.end", { workerId: w.id });
  createSessionStore(f.db).update(f.sessionOf(w.id), { status: "ended", pid: null });
  f.db.run("UPDATE actions SET status='done' WHERE status IN ('pending','running')");
  expect(f.ledger.purgeExpiredWorkerConversations(f.now() + WORKER_RETENTION_MS).purged).toContain(w.id);
  expect(f.db.all("SELECT id FROM messages WHERE conversation_id=?", w.workerConversationId)).toEqual([]);
  expect(testTriggerHistory(f.db, pm, nth)).toMatchObject({ matched: 1, unknown: 0, examples: original.examples });
});

it("applies each threshold separately while sharing the evidence for a fact", () => {
  const a = start();
  report(a);
  const b = report(start(a.group));
  const c = start(a.group);
  const fact = report(c);
  const h = triggerHistory(f.db, pm, fact);
  expect(h.match({ ...serial, serial: 4 }).result).toBe("no_match");
  expect(h.match({ ...serial, serial: 2 })).toMatchObject({ workerIds: [b.workerId, c.id] });
  expect(h.match(serial)).toMatchObject({ workerIds: [a.id, b.workerId, c.id] });
  const revised = triggerHistory(f.db, pm, report(c, true));
  const spy = vi.spyOn(f.db, "all");
  expect(revised.match({ ...nth, nth: 3 }).result).toBe("no_match");
  expect(revised.match(nth).result).toBe("match");
  expect(revised.match(serial)).toEqual({ result: "no_match" });
  expect(spy).toHaveBeenCalledTimes(1);
  expect(revised.scriptHistory().scope).toBe("group");
  expect(spy).toHaveBeenCalledTimes(2);
});

it("keeps 30 delayed decisions separate and uses indexed range searches", () => {
  const a = start();
  const facts = Array.from({ length: 30 }, (_, i) => report(a, i > 0));
  const spy = vi.spyOn(f.db, "all");
  for (const [i, fact] of facts.entries()) {
    const batch = triggerHistory(f.db, pm, fact);
    expect(batch.scriptHistory().items).toHaveLength(i + 1);
    expect(batch.match(nth).result).toBe(i === 1 ? "match" : "no_match");
  }
  expect(spy).toHaveBeenCalledTimes(60);
  const queries = spy.mock.calls.slice(0, 2);
  spy.mockRestore();
  const plans = queries.map(([sql, ...args]) => f.db.all<{ detail: string }>("EXPLAIN QUERY PLAN " + sql, ...args).map(p => p.detail).join("\n"));
  expect(plans[0]).toContain("task_group_history");
  expect(plans[1]).toContain("task_group_reports");
});

it("counts ordinary reports separately from structured problem reports", () => {
  const a = start();
  const parallel = start(a.group);
  const plain = (id: number) => {
    const input = f.begin(id);
    f.emit(id, { type: "agent.text", uuid: "plain" + input, text: "I found a problem.", at: f.now() });
    f.end(id);
  };
  const count = (filters: Partial<TriggerEvent>) => testTriggerHistory(f.db, pm, { kind: "report", ...filters }, a.group).matched;
  plain(a.id);
  plain(parallel.id);
  f.hub("worker.send", { workerId: a.id, text: "Revise" });
  plain(a.id);
  expect(count({ nth: 2 })).toBe(1);
  expect(count({ serial: 2 })).toBe(0);
  expect(count({ status: "problem" })).toBe(0);
  report(start(a.group), false, true);
  expect(count({ serial: 2 })).toBe(1);
  expect(count({ status: "problem" })).toBe(1);
});

it("warns only on setting a status filter", () => {
  const event = { kind: "report", status: "problem" } as const;
  const added = f.hub("trigger.add", { name: "Check", body: "Read", event });
  expect(added.text).toContain("omit --status");
  const triggerId = added.data.trigger.id;
  expect(f.hub("trigger.edit", { triggerId, body: "Check" }).text).not.toContain("omit --status");
  expect(f.hub("trigger.edit", { triggerId, event: { ...event, nth: 2 } }).text).toContain("omit --status");
  expect(f.hub("trigger.edit", { triggerId, event: { kind: "report", nth: 2 } }).text).not.toContain("omit --status");
});

it("warns on serial pre-start status filters and leaves verified reviews alone", () => {
  const event = { kind: "before-worker-start", serial: 2 } as const;
  const added = f.hub("trigger.add", { name: "Compare", body: "Read", event: { ...event, status: "problem" } });
  expect(added.text).toContain("omit --status");
  const triggerId = added.data.trigger.id;
  expect(f.hub("trigger.edit", { triggerId, event }).text).not.toContain("omit --status");
  expect(f.hub("trigger.edit", { triggerId, event: { ...event, status: "done" } }).text).toContain("omit --status");
  const review = { kind: "review-result", status: "problem" } as const;
  expect(f.hub("trigger.add", { name: "Review", body: "Check", event: review }).text).not.toContain("omit --status");
});
