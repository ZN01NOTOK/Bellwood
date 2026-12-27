import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewCheckoutIdentity } from "../../git/review-checkout.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COMPUTER_USE, COMPUTER_USE_INVENTORY, COMPUTER_USE_PLUGIN_KEY } from "../../../../test/sandbox-approval-fixture.ts";
import { listActions } from "../../actions/index.ts";
import { workerOpsFixture } from "../test-helpers.ts";
import { checkInput } from "../../triggers/check-protocol.ts";
import { matchTriggerEventIn } from "../trigger-event-match.ts";
import { recentTriggerEventRuns } from "../trigger-event-runs.ts";
import { testTriggerHistory } from "../trigger-history-test.ts";
import { triggerHistory } from "../trigger-history.ts";
import * as context from "./ctx.ts";
import { insertReport, reportMessageOf } from "./reports.ts";
import type { WorkerTriggerFact, WorkersCtx } from "./types.ts";

let f: ReturnType<typeof workerOpsFixture>;
let facts: WorkerTriggerFact[];
let w: WorkersCtx;
const job = { title: "Check", task: "Inspect", noWorktree: true };
const sha = "a".repeat(40);
const done = (extra = "") => `=== 汇报 ===\n状态: 做完了\n摘要: Checked\n${extra}\n=== 汇报结束 ===`;
const sends = (id: number) => listActions(f.db).filter(a => a.type === "session.send" && a.params.messageId === id);
const replay = (kind: WorkerTriggerFact["kind"], groupId?: number) => testTriggerHistory(f.db, f.pm.pm.id, { kind }, groupId);

beforeEach(() => {
  const factory = vi.spyOn(context, "createWorkersCtx");
  f = workerOpsFixture({ workerPlatform: "darwin", readonlyKernelSandboxed: () => true });
  w = factory.mock.results[0]!.value;
  factory.mockRestore();
  facts = [];
  w.options.log = vi.fn();
  const match = w.options.onTriggerEventIn!;
  w.options.onTriggerEventIn = (p, fact) => {
    const id = fact.messageId;
    expect(fact.sourceId).toBe(String(id));
    expect(w.ctx.activePending()).not.toBeNull();
    expect(f.db.get("SELECT worker_id FROM messages WHERE id=?", id)).toEqual({ worker_id: fact.workerId });
    expect(p.actions.some(a => a.type === "session.send" && a.params.messageId === id)).toBe(false);
    expect(sends(id)).toEqual([]);
    if (fact.groupId && (fact.kind === "report" || fact.kind === "review-result")) {
      expect(f.db.get("SELECT id FROM task_group_events WHERE group_id=? AND kind='report' AND message_id=?", fact.groupId, id))
        .toEqual({ id: fact.throughEventId });
    }
    facts.push(fact);
    match(p, fact);
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
  expect(w.options.log).not.toHaveBeenCalledWith(expect.stringContaining("Worker trigger failed"));
});

function reply(workerId: number, text: string, id = f.begin(workerId)) {
  f.emit(workerId, { type: "agent.text", uuid: "reply-" + id, text, at: f.now() });
  f.emit(workerId, { type: "turn.ended", messageIds: [id], ok: true, interrupted: false, at: f.now(), durationMs: 1 });
}

it("binds the first brief and each valid report once, after the group entry and before the send", () => {
  const { role } = f.ledger.setWorkerRole({ kind: "user" }, f.project.id, "builder", { text: "- [rule] Check", summary: "Build", reason: "Test" });
  const args = { ...job, role: role.name, newGroup: "Export", requestId: "dispatch" };
  const worker = f.hub("worker.start", args).data.worker;
  const workerId = worker.id;
  const brief = f.messageOf(workerId);
  f.hub("worker.start", args);
  const common = { workerId, pmId: f.pm.pm.id, roleId: role.id, role: role.name, groupId: worker.taskGroup!.id };
  expect(facts).toMatchObject([{ ...common, kind: "worker-brief", sourceId: String(brief), sourceMessageId: brief }]);
  const prUrl = "https://github.com/example/test/pull/1";
  reply(workerId, done(`PR: ${prUrl}\n验证提交: ${sha}`));
  f.end(workerId);
  const id = f.db.get<{ id: number }>("SELECT message_id id FROM task_group_events WHERE kind='report'")!.id;
  const source = f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND sender='agent'", workerId)!;
  w.write(p => insertReport(w, p, context.workerRow(w, workerId)!, brief, reportMessageOf(w, source.id)));
  expect(facts.slice(1)).toMatchObject([{ ...common, kind: "report", sourceId: String(id), sourceMessageId: id, status: "done", reportedCommit: sha, prUrl }]);
  expect(sends(id)).toMatchObject([{ params: { sessionId: f.pm.sessionId } }]);
  f.hub("worker.send", { workerId, text: "more" });
  reply(workerId, "unformatted");
  f.hub("worker.send", { workerId, text: "retry" });
  reply(workerId, done().replace("做完了", "有问题"));
  expect(facts.slice(2)).toMatchObject([{ kind: "report", status: "problem" }]);
  expect(facts[2]!.sourceId).not.toBe(String(id));
});

it("creates the next brief only on queue admission", () => {
  f.hub("trigger.add", { event: { kind: "worker-brief" }, name: "start", body: "Queue reminder" });
  const start = (requestId: string) => f.hub("worker.start", { ...job, requestId, queue: "single" }).data.worker.id;
  const a = start("first");
  const b = start("second");
  expect(facts).toMatchObject([{ kind: "worker-brief", workerId: a }]);
  f.hub("worker.end", { workerId: a });
  start("second");
  f.ledger.recoverAfterRestart();
  expect(facts.slice(1)).toMatchObject([{ kind: "worker-brief", workerId: b, sourceMessageId: f.messageOf(b) }]);
  expect(f.ledger.deliveryOf(f.ledger.getMessage(f.messageOf(b))!).text.match(/Queue reminder/g)).toHaveLength(1);
});

it("records the admission group separately from the manual dispatch and preserves input status", () => {
  const first = f.hub("worker.start", { ...job, newGroup: "First", requestId: "a", queue: "one" }).data.worker;
  const groupId = first.taskGroup!.id;
  const waiting = f.hub("worker.start", { ...job, groupId, requestId: "b", queue: "one" }).data.worker;
  const other = f.hub("worker.start", { ...job, newGroup: "Other", requestId: "c" }).data.worker.taskGroup!.id;
  const before = () => testTriggerHistory(f.db, f.pm.pm.id, { kind: "before-worker-start" }, groupId);
  expect(before()).toMatchObject({ matched: 1, unknown: 0, examples: [{ workerId: waiting.id }] });
  expect(replay("worker-brief", groupId)).toMatchObject({ matched: 1, unknown: 0 });
  f.hub("group.set", { fromGroupId: groupId, groupId: other, add: [waiting.id] });
  f.hub("worker.end", { workerId: first.id });
  const id = f.messageOf(waiting.id);
  expect(facts.at(-1)).toMatchObject({ kind: "worker-brief", groupId: other, messageId: id });
  const brief = f.ledger.getMessage(id)!;
  const activity = () => f.ledger.snapshot().sessions.find(s => s.sessionId === f.sessionOf(waiting.id))?.activity;
  expect(brief.status).toBe("queued");
  expect(brief.meta?.deliveryConfirmed).toBeUndefined();
  expect(sends(id)).toHaveLength(1);
  f.begin(waiting.id);
  expect(activity()).toBe("working");
  expect(f.ledger.getMessage(id)).toMatchObject({ text: brief.text, status: "processing", meta: { deliveryConfirmed: true } });
  f.hub("group.set", { fromGroupId: other, groupId, add: [waiting.id] });
  expect(replay("worker-brief", other)).toMatchObject({ matched: 2, unknown: 0 });
  expect(replay("worker-brief", groupId)).toMatchObject({ matched: 1, unknown: 0 });
  expect(before()).toMatchObject({ matched: 1, unknown: 0, examples: [{ workerId: waiting.id }] });
  expect(activity()).toBe("working");
  reply(waiting.id, done(), id);
  expect(activity()).toBe("idle");
  expect(f.ledger.getMessage(id)).toMatchObject({ text: brief.text, status: "replied" });
  expect(replay("report", groupId).matched).toBe(1);
});

it("keeps a single brief across sandbox approval", () => {
  f.ledger.patchCapabilities({ kind: "pm", pmId: f.pm.pm.id }, { set: { [COMPUTER_USE_PLUGIN_KEY]: true } });
  const workerId = f.ledger.hubCall(f.pm.sessionId, "worker.start", {
    ...job, vendor: "codex", noOuterSandbox: true, caps: "custom", allow: [COMPUTER_USE],
  }, { capabilityInventory: COMPUTER_USE_INVENTORY }).data.worker.id;
  const id = f.messageOf(workerId);
  expect(facts).toMatchObject([{ kind: "worker-brief", sourceMessageId: id }]);
  expect(sends(id)).toEqual([]);
  const approval = f.ledger.getLaunchContext(f.sessionOf(workerId))!.outerSandboxApproval!;
  f.ledger.decideSandboxApproval!(approval.id, { decision: "approve", clientId: "approve" });
  expect(facts).toHaveLength(1);
  expect(sends(id)).toHaveLength(1);
});

it("distinguishes failures from a user stop even if a vendor sends the same wording", () => {
  const rule = f.hub("trigger.add", { event: { kind: "turn-failed" }, name: "fail", body: "Investigate failure" }).data.trigger;
  const worker = f.hub("worker.start", { ...job, newGroup: "Lab", requestId: "fail" }).data.worker;
  const workerId = worker.id;
  f.begin(workerId);
  f.end(workerId, { ok: false, error: { subtype: "success", message: "被停止了" } });
  expect(facts.slice(1)).toMatchObject([{ kind: "turn-failed", workerId, groupId: worker.taskGroup!.id }]);
  const failure = facts[1]!;
  expect(failure.sourceMessageId).toBe(Number(failure.sourceId));
  expect(f.ledger.deliveryOf(f.ledger.getMessage(failure.messageId)!).text).toContain("Investigate failure");
  expect(sends(failure.sourceMessageId!)).toMatchObject([{ params: { sessionId: f.pm.sessionId } }]);
  f.hub("worker.send", { workerId, text: "retry" });
  f.begin(workerId);
  f.ledger.requestStop(worker.workerConversationId);
  f.end(workerId, { ok: false, interrupted: true });
  expect(f.db.all("SELECT id FROM messages WHERE json_extract(meta,'$.event')='turn_failed'")).toHaveLength(2);
  expect(f.hub("trigger.show", { triggerId: rule.id }).data.runs).toHaveLength(1);
  expect(facts).toHaveLength(2);
  f.hub("group.set", { groupId: worker.taskGroup!.id, remove: [workerId] });
  f.db.run("DELETE FROM turn_inputs");
  expect(replay("turn-failed", worker.taskGroup!.id)).toMatchObject({ matched: 1, unknown: 0, examples: [{ sourceId: failure.sourceId }] });
});

function userTurn(conversationId: number, workerId: number, text: string) {
  const { messageId } = f.ledger.postUserMessage({ conversationId, clientId: "ask-" + text, text: "Check" });
  const messageIds = [messageId];
  f.emit(workerId, { type: "message.delivered", messageIds, at: f.now() });
  f.emit(workerId, { type: "message.processing", messageIds, at: f.now() });
  if (text) reply(workerId, text, messageId);
  else f.emit(workerId, { type: "turn.ended", messageIds, ok: false, interrupted: false, at: f.now(), durationMs: 1 });
}

it("only observes direct replies forwarded as reports and ignores side chats", () => {
  const worker = f.hub("worker.start", job).data.worker;
  reply(worker.id, done());
  userTurn(worker.workerConversationId, worker.id, "chat");
  userTurn(worker.workerConversationId, worker.id, "");
  userTurn(worker.workerConversationId, worker.id, done());
  expect(facts.map(x => x.kind)).toEqual(["worker-brief", "report", "report"]);
  const side = f.ledger.startSideChat({ pmId: f.pm.pm.id, clientId: "side" });
  userTurn(side.conversationId, side.workerId, done());
  userTurn(side.conversationId, side.workerId, "");
  expect(facts).toHaveLength(3);
});

function expectUngroupedGraphReport(fact: WorkerTriggerFact) {
  const meta = f.ledger.getMessage(fact.messageId)!.meta;
  expect(meta).toMatchObject({ taskGroupAtReport: null, triggerKind: fact.kind });
  const source = f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND sender='agent' AND kind='text' ORDER BY id DESC LIMIT 1", fact.workerId);
  expect(meta).toMatchObject({ turnMessageId: f.messageOf(fact.workerId), sourceMessageId: source!.id });
  expect(meta?.reportedVerdict).toBe(fact.reportedVerdict);
  for (const key of ["reportedCommit", "reviewFact"]) {
    expect(meta).not.toHaveProperty(key);
  }
  expect(f.db.all("SELECT id FROM task_group_events WHERE worker_id=?", fact.workerId)).toEqual([]);
}

it.each(["silent", "question", "waiting for user", "checkpoint"])("preserves graph report delivery and membership for %s", mode => {
  const graph = f.ledger.hubCall(f.pm.sessionId, "graph.create", {
    specJson: JSON.stringify({ title: "Plan", goal: "Check", steps: [{ key: "one", title: "One", brief: "Check", confirm: mode === "checkpoint" }] }),
  }, { workspace: { kind: "ok", isRepoWithCommit: false, hasUncommittedChanges: false } }).data.graph;
  const workerId = graph.nodes[0]!.activeWorkerId!;
  if (mode === "waiting for user") f.hub("ask", { graphId: graph.id, node: "one", text: "Format?", options: ["CSV", "JSON"] });
  reply(workerId, done(mode === "question" ? "问题: Format?" : `结论: PASS\n验证提交: ${sha}`));
  if (mode === "waiting for user") expect(f.hub("graph.show", { graphId: graph.id }).data.graph.nodes[0]?.waitingFor).toBe("user");
  expect(facts).toMatchObject([{ kind: "worker-brief" }, { kind: "report", workerId, status: "done" }]);
  const report = facts[1]!;
  const notify = mode === "question" || mode === "checkpoint";
  const sourceMessageId = notify ? report.messageId : undefined;
  expect(report.messageId).toBe(Number(report.sourceId));
  expect(report.sourceMessageId).toBe(sourceMessageId);
  expect(f.ledger.getMessage(report.messageId)).toMatchObject(notify ? { sessionId: f.pm.sessionId } : { status: null, sessionId: null });
  expect(sends(report.messageId)).toHaveLength(Number(notify));
  expect(replay("report")).toMatchObject({ matched: 1, examples: [{ sourceId: report.sourceId, sourceMessageId }] });
  expect(replay("review-result")).toMatchObject({ matched: 0, unknown: 0 });
  expectUngroupedGraphReport(report);
  if (mode === "checkpoint" || mode === "waiting for user") f.hub("graph.cancel", { graphId: graph.id });
  expect(f.ledger.lookupConversations({ ids: [], workerIds: [workerId] }).conversations[0]?.completion)
    .toMatchObject({ owner: "graph", outcome: mode === "checkpoint" || mode === "waiting for user" ? "ended" : "done" });
  expect(testTriggerHistory(f.db, f.pm.pm.id, { kind: "report", serial: 2 })).toMatchObject({ matched: 0, unknown: 0, complete: true });
});

const snapshot = { branch: "main", sha, local: sha, remote: null, pr: null, observedAt: 1 };

function startIndependentReview() {
  const args = { title: "Review", task: "Check", requestId: "inspect", newGroup: "Inspect", review: { branch: "main", expectedCommit: sha } };
  const worker = f.ledger.hubCall(f.pm.sessionId, "worker.start", args, {
    dispatchScope: f.ledger.inspectDispatch!(f.pm.sessionId, args), reviewPreflight: snapshot,
  }).data.worker;
  const path = worker.worktreePath!;
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, ".git"), "fixture");
  f.ledger.recordReviewCheckout(worker.id, path, reviewCheckoutIdentity(path)!);
  f.ledger.onWorktreeCreated(worker.id, sha, undefined, undefined, { sessionId: f.sessionOf(worker.id), generation: 1, snapshot });
  return worker;
}

const failReport = (commit: string) => done("结论: FAIL" + (commit ? "\n验证提交: " + commit : ""));

it.each(["", "b".repeat(40), sha.slice(0, 7)])("rejects independent FAIL without the exact checkout (%s)", commit => {
  const worker = startIndependentReview();
  reply(worker.id, failReport(commit));
  expect(f.db.get("SELECT json_extract(evidence_json,'$.verification') v FROM worker_review_results")).toEqual({ v: "invalid" });
  expect(listActions(f.db).some(a => a.type === "review.verify")).toBe(false);
  expect(facts).toMatchObject([{ kind: "worker-brief" }]);
  expect(replay("review-result")).toMatchObject({ matched: 0, unknown: 0 });
  expect(replay("report").matched).toBe(0);
});

function pendingReview() {
  const worker = startIndependentReview();
  reply(worker.id, failReport(sha));
  const action = listActions(f.db).find(a => a.type === "review.verify");
  if (action?.type !== "review.verify") throw new Error("Missing verification");
  expect(facts).toMatchObject([{ kind: "worker-brief" }]);
  const id = f.db.get<{ id: number }>("SELECT pm_message_id id FROM worker_review_results")!.id;
  expect(sends(id)).toEqual([]);
  return { workerId: worker.id, groupId: worker.taskGroup!.id, params: action.params, id };
}

it("publishes one verified verdict with the original report group and cutoff after a move", () => {
  const rule = f.hub("trigger.add", { event: { kind: "review-result" }, name: "review", body: "Check verdict" }).data.trigger;
  const { workerId, groupId, params, id } = pendingReview();
  expect(f.hub("trigger.show", { triggerId: rule.id }).data.runs).toHaveLength(0);
  f.hub("group.set", { groupId, remove: [workerId] });
  const result = { problems: [], check: { state: "matched" as const, snapshot } };
  f.ledger.onReviewVerified(params, result);
  f.ledger.onReviewVerified(params, result);
  expect(f.hub("trigger.show", { triggerId: rule.id }).data.runs).toHaveLength(1);
  expect(f.ledger.deliveryOf(f.ledger.getMessage(id)!).text).toContain("依据：任务组 #" + groupId + "，FAIL\nCheck verdict");
  expect(facts.slice(1)).toMatchObject([{
    kind: "review-result", workerId, groupId, sourceId: String(id), sourceMessageId: id, reportedVerdict: "FAIL", reportedCommit: sha,
  }]);
  expect(sends(id)).toHaveLength(1);
  expect(replay("review-result", groupId)).toMatchObject({ matched: 1, unknown: 0 });
  expect(replay("report", groupId).matched).toBe(0);
});

it.each(["invalid", "unavailable", "superseded"] as const)("does not publish a verdict for %s verification", state => {
  const { workerId, params, id } = pendingReview();
  if (state === "superseded") f.hub("worker.send", { workerId, text: "review again" });
  f.hub("worker.end", { workerId });
  const seq = f.ledger.currentChangeSeq();
  f.ledger.onReviewVerified(params, {
    problems: [], check: state === "superseded" ? { state: "matched", snapshot } : { state, reason: "checkout" },
  });
  expect(f.db.get("SELECT json_extract(evidence_json,'$.verification') v FROM worker_review_results WHERE pm_message_id=?", id)).toEqual({ v: state });
  const completion = f.ledger.lookupConversations({ ids: [], workerIds: [workerId] }).conversations[0]!.completion;
  expect(completion?.outcome).toBe("ended");
  expect(f.ledger.changesSince(seq)).toMatchObject({ changes: [{ type: "message.updated", data: { completion } }] });
  expect(facts).toHaveLength(1);
  expect(replay("review-result")).toMatchObject({ matched: 0, unknown: 0 });
  expect(replay("report").matched).toBe(0);
});

it("bounds failure history to the worker's own group", () => {
  const first = f.hub("worker.start", { ...job, newGroup: "First", requestId: "first" }).data.worker;
  const groupId = first.taskGroup!.id;
  f.hub("worker.start", { ...job, groupId, requestId: "same" });
  f.hub("worker.start", { ...job, newGroup: "Second", requestId: "other" });
  f.begin(first.id);
  f.end(first.id, { ok: false, interrupted: true });
  expect(facts[1]!.throughEventId).toBeGreaterThan(facts[0]!.throughEventId!);
  expect(facts[2]!.throughEventId).toBeGreaterThan(facts[1]!.throughEventId!);
  expect(facts[3]).toMatchObject({ kind: "turn-failed", groupId, throughEventId: facts[1]!.throughEventId });
});

it.each(["lookup", "callback"] as const)("isolates %s failures from the report and all pending side effects", failure => {
  const worker = f.hub("worker.start", { ...job, newGroup: "Lab", requestId: "isolated" }).data.worker;
  const after = vi.fn();
  const published: number[] = [];
  const changed: number[] = [];
  f.ledger.onActionEnqueued(a => { if (a.type === "session.send") published.push(a.params.messageId); });
  f.ledger.onChange(c => { if (c.type === "message.created") changed.push(c.data.message.id); });
  const get = f.db.get;
  let failed = false;
  if (failure === "lookup") {
    vi.spyOn(f.db, "get").mockImplementation((sql, ...args) => {
      if (sql.includes("SELECT id FROM task_group_events WHERE kind='report'")) {
        failed = true;
        throw new Error("lookup");
      }
      return get(sql, ...args);
    });
  } else {
    w.options.onTriggerEventIn = p => {
      const message = w.messages.insertSystemMessage(p, worker.pmConversationId,
        { event: "driver.warning", sessionId: f.pm.sessionId, uuid: "test" }, "discard");
      w.enqueue(p, { type: "session.send", params: { sessionId: f.pm.sessionId, messageId: message.id, source: "system" } });
      p.after.push(after);
      failed = true;
      throw new Error("rollback");
    };
  }
  reply(worker.id, done());
  expect(failed).toBe(true);
  const row = f.db.get<{ id: number }>("SELECT message_id id FROM task_group_events WHERE kind='report'")!;
  expect(f.ledger.getMessage(row.id)).toMatchObject({ status: "queued", meta: { event: "report" } });
  expect(published).toEqual([row.id]);
  expect(changed).toContain(row.id);
  expect(changed.every(id => id <= row.id)).toBe(true);
  expect(f.db.get("SELECT 1 FROM messages WHERE text='discard'")).toBeUndefined();
  expect(after).not.toHaveBeenCalled();
  expect(replay("report").matched).toBe(1);
  expect(w.options.log).toHaveBeenCalledWith(expect.stringContaining("Worker trigger failed: report"));
  vi.mocked(w.options.log!).mockClear();
});

it.each([
  ["crash", false], ["crash", true], ["interrupt", false], ["interrupt", true], ["settle", true],
] as const)("classifies a background %s with user stop=%s while a report is held", (reason, stopped) => {
  const rule = f.hub("trigger.add", { event: { kind: "turn-failed" }, name: "fail", body: "Investigate failure" }).data.trigger;
  const { id, workerConversationId } = f.hub("worker.start", { ...job, vendor: "claude" }).data.worker;
  const brief = f.begin(id);
  f.emit(id, { type: "background.changed", count: 1, at: f.now() });
  reply(id, done(), brief);
  expect(facts).toHaveLength(1);
  const stopId = stopped ? f.ledger.requestStop(workerConversationId) : null;
  if (stopped) expect(stopId).not.toBeNull();
  if (reason === "settle") f.ledger.settleStop!(f.sessionOf(id), stopId!, { driverBusy: false, setupActive: false });
  else f.emit(id, { type: "session.exited", reason, exitCode: 1, signal: null, hadResult: false, messageIds: [], at: f.now() });
  const rows = f.db.all<{ id: number }>("SELECT id FROM messages WHERE json_extract(meta,'$.event')='turn_failed'");
  expect(rows).toHaveLength(1);
  const notice = f.ledger.deliveryOf(f.ledger.getMessage(rows[0]!.id)!).text;
  expect(notice).toContain("Checked");
  expect.soft(notice.includes("用户亲手停了这一轮")).toBe(stopped);
  expect.soft(notice.includes("要它接着做")).toBe(!stopped);
  expect.soft(notice.includes("Investigate failure")).toBe(!stopped);
  expect.soft(facts.slice(1).map(x => x.kind)).toEqual(stopped ? [] : ["turn-failed"]);
  expect.soft(f.hub("trigger.show", { triggerId: rule.id }).data.runs).toHaveLength(stopped ? 0 : 1);
  expect(replay("turn-failed")).toMatchObject({ matched: stopped ? 0 : 1, unknown: 0 });
});

function captureChecks() {
  const schedule = vi.fn();
  w.options.onTriggerEventIn = (p, fact) => {
    facts.push(fact);
    matchTriggerEventIn(w.ctx, p, fact, schedule);
  };
  return schedule;
}

it.each(["report", "review-result"] as const)("uses the trusted %s status for checks and reminders", kind => {
  const event = { kind, status: "done" } as const;
  const add = (name: string, options: { check?: string; status?: "problem" } = {}) =>
    f.hub("trigger.add", { name, body: name, event: { ...event, ...options } }).data.trigger.id;
  const rule = add("Inspect");
  add("Check", { check: "inspect" });
  const other = add("Problem", { status: "problem" });
  const schedule = captureChecks();
  if (kind === "report") {
    reply(f.hub("worker.start", job).data.worker.id, done("结论: FAIL"));
  } else {
    const { params } = pendingReview();
    f.ledger.onReviewVerified(params, { problems: [], check: { state: "matched", snapshot } });
  }
  expect(schedule).toHaveBeenCalledOnce();
  const input = JSON.parse(checkInput(schedule.mock.calls[0]![2]));
  const expected = kind === "report" ? "done" : "FAIL";
  expect.soft(input.event).toMatchObject({ kind, status: expected });
  expect(input.history.items).toMatchObject(kind === "report" ? [{ kind, status: "done" }] : []);
  expect(facts.at(-1)?.reportedVerdict).toBe(kind === "report" ? undefined : "FAIL");
  const message = f.ledger.getMessage(input.event.messageId)!;
  expect.soft(f.ledger.deliveryOf(message).text).toContain(expected + "\nInspect");
  expect.soft(recentTriggerEventRuns(f.db, rule, f.now())[0]?.reason).toContain(expected);
  expect(f.hub("trigger.show", { triggerId: other }).data.runs).toHaveLength(0);
  expect(testTriggerHistory(f.db, f.pm.pm.id, event)).toMatchObject({ matched: 1, unknown: 0 });
  expect(testTriggerHistory(f.db, f.pm.pm.id, { ...event, status: "problem" }).matched).toBe(0);
});

function startGraphReview() {
  const graph = f.ledger.hubCall(f.pm.sessionId, "graph.create", {
    specJson: JSON.stringify({ title: "Review", steps: [{ key: "check", title: "Check", brief: "Review", review: true, base: "topic" }] }),
  }, { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } }).data.graph;
  const id = graph.nodes[0]!.activeWorkerId!;
  f.ledger.recordReviewSnapshot(id, snapshot);
  f.ledger.onWorktreeCreated(id, sha);
  return { id, graphId: graph.id };
}

it.each([
  ["matching", sha, 1],
  ["abbreviated", sha.slice(0, 7), 1],
  ["missing", "", 0],
  ["different", "b".repeat(40), 0],
  ["too short", sha.slice(0, 6), 0],
] as const)("brakes on graph FAIL with a %s commit and publishes only a bound verdict", (_, commit, count) => {
  const event = { kind: "review-result" } as const;
  const rule = f.hub("trigger.add", { name: "Notify", body: "Inspect", event }).data.trigger;
  f.hub("trigger.add", { name: "Check", body: "Inspect", event: { ...event, check: "inspect" } });
  const schedule = captureChecks();
  const { id, graphId } = startGraphReview();
  reply(id, failReport(commit));
  expect(f.hub("graph.show", { graphId }).data.graph.nodes[0]).toMatchObject({
    status: "waiting", waitingFor: "pm", waitReason: "review_failed",
  });
  expect(listActions(f.db).some(a => a.type === "review.verify")).toBe(false);
  expect.soft(facts.slice(1)).toHaveLength(count);
  expect.soft(schedule).toHaveBeenCalledTimes(count);
  if (count) expect(JSON.parse(checkInput(schedule.mock.calls[0]![2])).event).toMatchObject({ status: "FAIL", reportedCommit: commit });
  expect.soft(f.hub("trigger.show", { triggerId: rule.id }).data.runs).toHaveLength(count);
  expect.soft(replay("review-result")).toMatchObject({ matched: count, unknown: 0 });
  expect(replay("report").matched).toBe(0);
});

it.each(["PASS", "FAIL"] as const)("observes graph review %s at the graph's decision point", verdict => {
  const { id, graphId } = startGraphReview();
  reply(id, done(`结论: ${verdict}\n验证提交: ${sha}`));
  if (verdict === "PASS") {
    expect(facts).toHaveLength(1);
    const action = listActions(f.db).find(a => a.type === "review.verify");
    if (action?.type !== "review.verify") throw new Error("Missing graph verification");
    f.ledger.onReviewVerified(action.params, { problems: [] });
    f.ledger.onReviewVerified(action.params, { problems: [] });
  }
  expect(facts.slice(1)).toMatchObject([{ kind: "review-result", reportedVerdict: verdict, reportedCommit: sha }]);
  const result = facts[1]!;
  expect(result.sourceMessageId).toBe(verdict === "PASS" ? undefined : result.messageId);
  expect(sends(result.messageId)).toHaveLength(verdict === "PASS" ? 0 : 1);
  expectUngroupedGraphReport(result);
  if (verdict === "FAIL") f.hub("graph.cancel", { graphId });
  expect(f.ledger.lookupConversations({ ids: [], workerIds: [id] }).conversations[0]?.completion)
    .toMatchObject({ owner: "graph", outcome: verdict === "FAIL" ? "review_failed" : "done", reportMessageId: result.messageId });
  expect(replay("review-result")).toMatchObject({ matched: 1, unknown: 0, examples: [{ sourceId: result.sourceId }] });
  expect(replay("report").matched).toBe(0);
});

it("keeps incomplete reports out of both counts and script input even without an observer", () => {
  const worker = f.hub("worker.start", { ...job, newGroup: "Trial", requestId: "check" }).data.worker;
  const brief = f.begin(worker.id);
  const live = w.options.onTriggerEventIn;
  w.options.onTriggerEventIn = undefined;
  w.write(p => insertReport(w, p, context.workerRow(w, worker.id)!, brief, { id: brief, text: done(), meta: null }, "Interrupted"));
  expect(replay("report")).toMatchObject({ matched: 0, unknown: 0 });
  w.options.onTriggerEventIn = live;
  f.hub("worker.send", { workerId: worker.id, text: "again" });
  reply(worker.id, done());
  const h = triggerHistory(f.db, f.pm.pm.id, facts.at(-1)!);
  expect(h.match({ kind: "report", nth: 2 }).result).toBe("no_match");
  expect(h.scriptHistory().items).toHaveLength(1);
  expect(replay("report", worker.taskGroup!.id)).toMatchObject({ matched: 1, unknown: 0 });
});

it("propagates a lost business transaction instead of inserting a send after rollback", () => {
  const { id } = f.hub("worker.start", job).data.worker;
  const brief = f.messageOf(id);
  const original = listActions(f.db);
  w.options.onTriggerEventIn = () => {
    f.db.exec("ROLLBACK");
    throw new Error("transaction lost");
  };
  expect(() => w.write(p => insertReport(w, p, context.workerRow(w, id)!, brief, { id: brief, text: done(), meta: null }))).toThrow();
  expect(listActions(f.db)).toEqual(original);
  expect(f.db.get("SELECT 1 FROM messages WHERE json_extract(meta,'$.event')='report'")).toBeUndefined();
  expect(replay("report").matched).toBe(0);
});

it("rolls back a late verification with its evidence, then publishes it exactly once on retry", () => {
  const { workerId, params } = pendingReview();
  f.hub("worker.end", { workerId });
  const seq = f.ledger.currentChangeSeq();
  const verify = () => f.ledger.onReviewVerified(params, { problems: [], check: { state: "matched", snapshot } });
  const read = () => f.ledger.lookupConversations({ ids: [], workerIds: [workerId] }).conversations[0]!.completion;
  f.db.exec("CREATE TEMP TRIGGER reject_update BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT,'reject update'); END");
  expect(verify).toThrow(/reject update/);
  expect(read()?.outcome).toBe("ended");
  expect(f.ledger.currentChangeSeq()).toBe(seq);
  f.db.exec("DROP TRIGGER reject_update");
  verify();
  verify();
  expect(read()?.outcome).toBe("review_failed");
  expect(f.ledger.changesSince(seq)).toMatchObject({ changes: [{ type: "message.updated", data: { completion: read() } }] });
});

it("ignores a graph PASS when another assignment supersedes verification", () => {
  const { id, graphId } = startGraphReview();
  reply(id, done(`结论: PASS\n验证提交: ${sha}`));
  const action = listActions(f.db).find(a => a.type === "review.verify");
  if (action?.type !== "review.verify") throw new Error("Missing graph verification");
  f.hub("worker.send", { workerId: id, text: "Review again" });
  f.ledger.onReviewVerified(action.params, { problems: [] });
  f.hub("graph.cancel", { graphId });
  expect(f.ledger.lookupConversations({ ids: [], workerIds: [id] }).conversations[0]?.completion)
    .toMatchObject({ owner: "graph", outcome: "ended" });
  expect(replay("review-result").matched).toBe(0);
});
