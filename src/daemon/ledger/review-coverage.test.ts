import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WORKER_BACKGROUND_WAKE_GRACE_MS } from "../../shared/limits.ts";
import { listActions } from "../actions/index.ts";
import { makeHarness } from "../driver/test-helpers.ts";
import { addWorktree } from "../git/git.ts";
import { createReviewVerifyHandler, createWorktreeCreateHandler } from "../handlers.ts";
import { CHECKLIST_REMINDER_SQL } from "./checklist-reminders.ts";
import { createLedger } from "./ledger.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
let api: ReturnType<typeof f.api>;
let sha: string;

const git = (...args: string[]) => execFileSync("git", args, { cwd: f.folder, encoding: "utf8" }).trim();
const unused = () => { throw new Error("Unexpected setup or graph probe"); };

beforeEach(() => {
  vi.stubEnv("GIT_CONFIG_GLOBAL", devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  f = workerOpsFixture({ readonlyKernelSandboxed: () => true });
  api = f.api();
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=t@example.org", "commit", "--allow-empty", "-qm", "base");
  sha = git("rev-parse", "HEAD");
});
afterEach(async () => { vi.unstubAllEnvs(); await f.close(); });

async function startReview() {
  const response = await api("worker.start", { title: "Inspect", task: "Check", requestId: "inspect", review: { branch: "main", expectedCommit: sha } });
  const id = response.json().data.worker.id as number;
  const action = listActions(f.db).find(a => a.type === "worktree.create");
  if (action?.type !== "worktree.create") throw new Error("Missing checkout action");
  await createWorktreeCreateHandler({
    ledger: f.ledger, resolveTip: unused, probePr: unused, addWorktree, setup: { start: unused }, setupLogPath: unused,
  })(action);
  return id;
}

const reportText = (verdict: string) =>
  `Evidence\n=== 汇报 ===\n状态: 做完了\n摘要: Checked\n结论: ${verdict}\n验证提交: ${sha}\n=== 汇报结束 ===`;

/** Plays one turn: "pm a" or "user a" only sends a follow-up and "read a" takes it in, so the two orders can differ. */
function playTurn(workerId: number, steps: string) {
  const sent: Record<string, number> = {};
  const read = [f.begin(workerId)];
  const at = f.now();
  for (const [n, step] of steps.split(", ").entries()) {
    const [kind, name = ""] = step.split(" ");
    const uuid = `step-${n}`;
    if (kind === "pm") sent[name] = f.hub("worker.send", { workerId, text: "Check " + name }).data.messageId;
    else if (kind === "user") {
      const conversationId = f.hub("worker.show", { workerId }).data.worker.workerConversationId;
      sent[name] = f.ledger.postUserMessage({ conversationId, clientId: uuid, text: "Check " + name }).messageId;
    } else if (kind === "read") {
      const messageIds = [sent[name]!];
      read.push(...messageIds);
      f.emit(workerId, { type: "message.delivered", messageIds, midTurn: true, at });
      f.emit(workerId, { type: "message.processing", messageIds, midTurn: true, at });
    } else if (kind === "remind") {
      for (const call of [uuid, uuid + "b"]) f.emit(workerId, { type: "agent.tool", uuid: call, toolUseId: call, name: "Bash", input: { command: "ls" }, at });
      sent[name] = f.db.get<{ id: number }>(`SELECT id FROM messages WHERE ${CHECKLIST_REMINDER_SQL}`)!.id;
    } else if (kind === "tool") f.emit(workerId, { type: "agent.tool", uuid, toolUseId: uuid, name: "Read", input: {}, at });
    else if (kind === "checklist") {
      f.emit(workerId, { type: "agent.checklist", uuid, update: { kind: "replace", items: [{ id: "1", title: "Check", status: "completed" }] }, at });
    } else f.emit(workerId, { type: "agent.text", uuid, text: kind === "note" ? "Noted" : reportText(kind!), at });
  }
  return { sent, read };
}

const verifications = () => listActions(f.db).filter(a => a.type === "review.verify");
const results = () => f.db.all<{ id: number; verification: string; verdict: string }>(
  `SELECT pm_message_id id,json_extract(evidence_json,'$.verification') verification,json_extract(evidence_json,'$.reportedVerdict') verdict
   FROM worker_review_results ORDER BY pm_message_id`);
const reportLines = (workerId: number) => f.db.all<{ id: number; status: string; text: string }>(
  "SELECT id,json_extract(meta,'$.status') status,text FROM messages WHERE conversation_id=? AND worker_id=? AND json_extract(meta,'$.event')='report'",
  f.pm.conversation.id, workerId);

it.each([
  ["PASS", "PASS"],
  ["PASS, tool, checklist", "PASS"],
  ["remind a, PASS", "PASS"],
  ["remind a, PASS, read a", "PASS"],
  ["pm a, read a, PASS", "PASS"],
  ["pm a, user b, read a, read b, PASS", "PASS"],
  ["PASS, pm a, read a, FAIL", "FAIL"],
  ["PASS, user a, read a, PASS", "PASS"],
  ["PASS, pm a, read a", null],
  ["PASS, user a, read a", null],
  ["pm a, PASS, read a", null],
  ["user a, PASS, read a", null],
  ["PASS, pm a, read a, tool, checklist", null],
  ["PASS, pm a, read a, note", null],
  ["pm a, user b, read a, PASS, read b", null],
  // Simulated extremes: drivers report inputs in the order they were sent, but neither the order nor an id may stand in for a read.
  ["pm a, user b, read b, PASS, read a", null],
  ["pm a, user b, read b, PASS", null],
] as const)("accepts only a verdict written after every input of its turn was read (%s)", async (steps, verdict) => {
  const id = await startReview();
  f.end(id, { messageIds: playTurn(id, steps).read });
  const [action, ...extra] = verifications();
  expect(extra).toEqual([]);
  expect(action !== undefined).toBe(verdict !== null);
  if (action?.type === "review.verify") await createReviewVerifyHandler({ ledger: f.ledger, observeReview: unused })(action);
  const { review } = (await api("worker.show", { workerId: id })).json().data;
  expect(review.currentVerdict).toBe(verdict);
  expect(results()).toEqual([expect.objectContaining({ verification: verdict === null ? "invalid" : "verified" })]);
  const [line, ...repeated] = reportLines(id);
  expect(repeated).toEqual([]);
  expect(line!.text).toContain(steps.endsWith("note") ? "Noted" : reportText(verdict ?? "PASS"));
  expect(listActions(f.db).filter(a => a.type === "session.send" && a.params.messageId === line!.id)).toHaveLength(1);
});

it("still hands over an ordinary Worker's report when a follow-up was read after it", () => {
  const id = f.hub("worker.start", { title: "Inspect", task: "Check", readonly: true, noWorktree: true }).data.worker.id;
  f.end(id, { messageIds: playTurn(id, "pm a, PASS, read a").read });
  expect(reportLines(id)).toEqual([expect.objectContaining({ status: "done", text: expect.stringContaining(reportText("PASS")) })]);
  expect(results()).toEqual([]);
});

it("does not accept a verdict when the ledger cannot tell where an input was read", async () => {
  const id = await startReview();
  const { sent, read } = playTurn(id, "pm a, read a, PASS");
  f.db.run("UPDATE turn_inputs SET after_message_id=NULL WHERE message_id=?", sent.a!);
  f.end(id, { messageIds: read });
  expect(results()).toEqual([expect.objectContaining({ verification: "invalid", verdict: "PASS" })]);
});

const covered = ["pm a, read a, PASS", "pending"] as const;
const uncovered = ["pm a, PASS, read a", "invalid"] as const;

it.each([
  ["drained", ...covered], ["drained", ...uncovered], ["restart", ...covered], ["restart", ...uncovered],
] as const)("judges a report held for background work by what its turn had read (%s: %s)", async (release, steps, verification) => {
  const id = await startReview();
  const { read } = playTurn(id, steps);
  f.emit(id, { type: "background.changed", count: 1, tasks: [], at: f.now() });
  f.end(id, { messageIds: read });
  expect(results()).toEqual([]);
  f.emit(id, { type: "background.changed", count: 0, tasks: [], at: f.now() });
  f.advance(WORKER_BACKGROUND_WAKE_GRACE_MS);
  if (release === "drained") f.ledger.runDueBackgroundWaits();
  else f.ledger.recoverAfterRestart();
  expect(results()).toEqual([expect.objectContaining({ verification, verdict: "PASS" })]);
});

it("does not verify a held verdict once a wake-up turn silently read a follow-up queued before it", async () => {
  const id = await startReview();
  const { sent, read } = playTurn(id, "pm a, PASS");
  const at = f.now();
  f.emit(id, { type: "background.changed", count: 1, tasks: [], at });
  f.end(id, { messageIds: read });
  f.emit(id, { type: "background.changed", count: 0, tasks: [], at });
  f.emit(id, { type: "turn.started", at });
  f.emit(id, { type: "message.delivered", messageIds: [sent.a!], midTurn: true, at });
  f.emit(id, { type: "message.processing", messageIds: [sent.a!], midTurn: true, at });
  f.end(id, { messageIds: [sent.a!] });
  const [action] = verifications();
  if (action?.type === "review.verify") await createReviewVerifyHandler({ ledger: f.ledger, observeReview: unused })(action);
  expect(results()).toEqual([expect.objectContaining({ verification: "superseded", verdict: "PASS" })]);
  expect((await api("worker.show", { workerId: id })).json().data.review.currentVerdict).toBeNull();
  expect(reportLines(id)).toHaveLength(1);
});

it.each([covered, uncovered])("settles a turn that ended just before a restart by the same rule (%s)", async (steps, verification) => {
  const id = await startReview();
  const { read } = playTurn(id, steps);
  f.ledger.close();
  f.db.run("INSERT INTO turn_completions (session_id,event,facts,next_attempt_at) VALUES (?,?,?,0)", f.sessionOf(id),
    JSON.stringify({ type: "turn.ended", ok: true, interrupted: false, messageIds: read, durationMs: 1, at: f.now() }),
    JSON.stringify({ worker: { turnStart: read[0], waitingForBackground: false } }));
  const ledger = createLedger(f.db, { pmHomeRoot: join(f.root, "state", "pm-home"), dataHome: join(f.root, "state"), osSandboxed: () => true, now: f.now });
  try {
    ledger.recoverAfterRestart();
    ledger.recoverAfterRestart();
    expect(results()).toEqual([expect.objectContaining({ verification, verdict: "PASS" })]);
  } finally {
    ledger.close();
  }
});

it.each([
  ["only the first", [0], "invalid"], ["only the last", [1], "invalid"], ["all", [0, 1], "pending"],
] as const)("waits for every input resent after a shutdown before accepting a verdict (%s read)", async (_name, order, verification) => {
  const id = await startReview();
  const { read } = playTurn(id, "PASS, pm a, read a");
  f.end(id, { messageIds: read, ok: false, interrupted: true, shutdown: true });
  expect(f.ledger.recoverAfterRestart().resentMessageIds).toEqual(read);
  expect(results()).toEqual([]);
  const messageIds = order.map(n => read[n]!);
  f.emit(id, { type: "message.processing", messageIds, at: f.now() });
  f.emit(id, { type: "agent.text", uuid: "again", text: reportText("PASS"), at: f.now() });
  f.end(id, { messageIds });
  expect(results()).toEqual([expect.objectContaining({ verification, verdict: "PASS" })]);
});

it.each([[[], "invalid"], [["PASS"], "pending"]] as const)("takes the place of a follow-up from what the CLI reports as read (answers after it: %j)", async (answers, verification) => {
  const id = await startReview();
  const dir = join(f.root, "cli");
  mkdirSync(dir);
  const t = makeHarness({ dir, script: {
    capabilities: ["interrupt_receipt_v1", "interrupt_cancel_queued_v1", "msg_lifecycle_v1"],
    turns: [{ steps: [
      { text: reportText("PASS") }, { waitFile: join(dir, "go") }, { tool: { name: "Read", input: {}, result: "ok" } }, ...answers.map(a => ({ text: reportText(a) })),
    ] }],
  } });
  try {
    t.addSession({ id: f.sessionOf(id) });
    t.driver.onEvent((sessionId, event) => f.ledger.applyDriverEvent(sessionId, event));
    const first = f.messageOf(id);
    await t.driver.send(f.sessionOf(id), { messageIds: [first], source: "user", text: "Check" });
    await t.waitFor("agent.text");
    const next = f.hub("worker.send", { workerId: id, text: "Check errors" }).data.messageId;
    expect(await t.driver.send(f.sessionOf(id), { messageIds: [next], source: "user", text: "Check errors" })).toEqual({ kind: "written", midTurn: true });
    await vi.waitFor(() => expect(t.stdinTexts()).toHaveLength(2));
    writeFileSync(join(dir, "go"), "");
    expect(await t.waitFor("turn.ended")).toMatchObject({ ok: true, messageIds: [first, next] });
    await f.ledger.settleDriverEvents();
    expect(results()).toEqual([expect.objectContaining({ verification, verdict: "PASS" })]);
  } finally {
    await t.cleanup();
  }
});
