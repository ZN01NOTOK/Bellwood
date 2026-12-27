import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { COMPUTER_USE, COMPUTER_USE_INVENTORY, COMPUTER_USE_PLUGIN_KEY } from "../../../test/sandbox-approval-fixture.ts";
import { listActions } from "../actions/index.ts";
import { makeHarness } from "../driver/test-helpers.ts";
import { canDeliverSystemMessage, createSessionSendHandler } from "../handlers.ts";
import { createSessionStore } from "../store/index.ts";
import { createLedger } from "./index.ts";
import { pruneSandboxApprovalsIn } from "./sandbox-approvals.ts";
import { workerOpsFixture } from "./test-helpers.ts";

let f: ReturnType<typeof workerOpsFixture>;
beforeEach(() => { f = workerOpsFixture({ workerPlatform: "darwin" }); });
afterEach(() => f.close());

const hint = "group set 1 --status closed";
function finish(failure = false) {
  const w = f.ledger.hubCall(f.pm.sessionId, "worker.start", {
    title: "Export", task: "Check", newGroup: "A", requestId: "one", noWorktree: !failure,
  }, { workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } }).data.worker;
  if (failure) f.ledger.onActionFailed(listActions(f.db).find(a => a.type === "worktree.create")!, "TEST_CAUSE");
  else {
    f.begin(w.id);
    f.emit(w.id, { type: "agent.text", uuid: "reply", text: "=== 汇报 ===\n状态: 做完了\n摘要: Done\n=== 汇报结束 ===", at: f.now() });
    f.end(w.id);
    f.ledger.endWorkerConversation(w.workerConversationId);
  }
  return f.db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=? AND sender='system' AND status='queued'", w.id)!.id;
}

function restart() {
  const dataHome = join(f.root, "state");
  return createLedger(f.db, { dataHome, now: f.now, pmHomeRoot: join(dataHome, "pm-home"), worktreesDir: join(dataHome, "worktrees"), userHome: f.root });
}

it.each([
  { failure: false, close: false }, { failure: false, close: true },
  { failure: true, close: false }, { failure: true, close: true },
])("checks the PM's actual input after launch (failure=$failure close=$close)", async ({ failure, close }) => {
  const { ledger, db, pm } = f;
  const id = finish(failure);
  const action = listActions(db).find(a => a.type === "session.send" && a.params.messageId === id);
  if (action?.type !== "session.send") throw new Error("Missing send action");
  const promptFile = join(f.root, "prompt");
  writeFileSync(promptFile, "Check");
  const t = makeHarness({ driver: {
    canDeliverSystemMessage: canDeliverSystemMessage.bind(null, ledger), deliverySuffix: ledger.deliverySuffix,
    prepareLaunch: async () => {
      if (close) f.hub("group.set", { groupId: 1, status: "closed", requestId: "close" });
      return { promptFile, fingerprint: "", env: {} };
    },
  } });
  t.addSession({ id: pm.sessionId });
  const unsubscribe = t.driver.onEvent((sid, event) => ledger.applyDriverEvent(sid, event));
  try {
    const send = createSessionSendHandler({ driver: t.driver, ledger, sessions: createSessionStore(db), tokens: { revoke: vi.fn() }, now: f.now });
    await send(action);
    const expected = !close || failure;
    if (t.stdinTexts().length === 0) await t.driver.send(pm.sessionId, { source: "user", messageIds: [999], text: "CONTROL" });
    await t.waitFor("turn.ended");
    await ledger.settleDriverEvents();
    const received = t.stdinTexts();
    expect(received).toHaveLength(1);
    if (!expected) expect(received).toEqual(["CONTROL"]);
    expect(received.join("").split(hint)).toHaveLength(close ? 1 : 2);
    expect(received.join("").includes("TEST_CAUSE")).toBe(failure);
    expect(db.all("SELECT taken_at FROM turn_inputs WHERE message_id=? AND taken_at IS NOT NULL", id)).toHaveLength(Number(expected));
    expect(db.all("SELECT id FROM messages WHERE instr(text,?)", hint)).toEqual([]);
    expect(ledger.pendingCards(pm.pm.id)).toEqual([]);
    expect(ledger.getMessage(id)?.status).toBe(expected ? "replied" : "stopped");
    const next = restart();
    try { expect(next.recoverAfterRestart().resentMessageIds).not.toContain(id); } finally { next.close(); }
  } finally {
    unsubscribe();
    await t.cleanup();
  }
});

function emit(id: number, type: "message.delivered" | "message.requeued" | "message.processing") {
  f.ledger.applyDriverEvent(f.pm.sessionId, { type, messageIds: [id], at: f.now() });
}

const priority = (...ids: number[]) => f.ledger.deliverySuffix!(f.pm.sessionId, ids).priority;

it("allows only the authentic current primary and the frozen pre-upgrade end", () => {
  const id = finish();
  const { db, ledger, pm } = f;
  expect(priority(id)?.required).toBe(true);
  expect(priority(id, id - 1)).toBeUndefined();
  expect(ledger.deliverySuffix!(pm.sessionId + 1, [id]).priority).toBeUndefined();
  expect(ledger.deliveryOf(ledger.getMessage(id)!).text).not.toContain(hint);
  f.hub("group.set", { groupId: 1, name: "Renamed" });
  f.hub("group.set", { groupId: 1, remove: [1] });
  db.run("UPDATE messages SET meta=json_remove(meta,'$.endPurpose'),text='Worker「Export」已收工' WHERE id=?", id);
  expect(priority(id)?.text).toContain(hint);
  expect(ledger.isSystemMessageCurrent!(id)).toBe(true);
  db.run("UPDATE messages SET meta=json_set(meta,'$.endPurpose','unknown') WHERE id=?", id);
  expect(ledger.isSystemMessageCurrent!(id)).toBe(false);
  db.run("UPDATE messages SET meta=json_set(meta,'$.endPurpose','empty_group','$.workerId',2) WHERE id=?", id);
  expect(ledger.isSystemMessageCurrent!(id)).toBe(false);
  db.run("UPDATE messages SET meta=json_set(meta,'$.workerId',1),dedupe_key='fake' WHERE id=?", id);
  expect(priority(id)).toBeUndefined();
  db.run("UPDATE messages SET dedupe_key='worker:1:ended' WHERE id=?", id);
  expect(priority(id)).toBeDefined();
  db.run("INSERT INTO graph_worker_evidence(worker_id) VALUES(1)");
  expect(ledger.isSystemMessageCurrent!(id)).toBe(false);
});

it.each([true, false])("does not revive a pruned sandbox rejection (legacy=%s)", legacy => {
  const { ledger, db, pm } = f;
  ledger.patchCapabilities({ kind: "pm", pmId: pm.pm.id }, { set: { [COMPUTER_USE_PLUGIN_KEY]: true } });
  ledger.hubCall(pm.sessionId, "worker.start", {
    title: "Export", task: "Check", newGroup: "A", requestId: "one", noWorktree: true,
    vendor: "codex", noOuterSandbox: true, caps: "custom", allow: [COMPUTER_USE],
  }, { capabilityInventory: COMPUTER_USE_INVENTORY, workspace: { kind: "ok", isRepoWithCommit: true, hasUncommittedChanges: false } });
  ledger.decideSandboxApproval!(ledger.snapshot().pendingSandboxApprovals![0]!.id, { decision: "reject", clientId: "r" });
  const { id } = db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key='worker:1:ended'")!;
  if (legacy) db.run("UPDATE messages SET meta=json_remove(meta,'$.endPurpose') WHERE id=?", id);
  expect(ledger.isSystemMessageCurrent!(id)).toBe(true);
  expect(priority(id)?.required).toBe(false);
  expect(pruneSandboxApprovalsIn(db, f.now() + 31 * 86400000, 10)).toBe(1);
  expect(ledger.isSystemMessageCurrent!(id)).toBe(false);
  expect(priority(id)).toBeUndefined();
});

it("does not consume on write or let a late take clear a newer end", () => {
  const id = finish();
  emit(id, "message.delivered");
  expect(priority(id)).toBeDefined();
  emit(id, "message.requeued");
  expect(priority(id)).toBeDefined();
  emit(id, "message.delivered");
  const w = f.hub("worker.start", { title: "Again", task: "Check", groupId: 1, requestId: "two", noWorktree: true }).data.worker;
  f.hub("worker.end", { workerId: w.id });
  emit(id, "message.processing");
  expect(priority(id)).toBeUndefined();
  const next = f.db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key='worker:2:ended'")!;
  expect(priority(next.id)?.text).toContain(hint);
});

it.each(["queued", "written", "reclaimed", "taken", "failure taken", "stopped"])("recovers %s according to take evidence", stage => {
  const failure = stage === "failure taken";
  const id = finish(failure);
  if (stage !== "queued") emit(id, "message.delivered");
  if (stage === "reclaimed") emit(id, "message.requeued");
  if (stage === "stopped") f.ledger.stopMessage(id, f.pm.sessionId);
  if (stage.endsWith("taken")) {
    emit(id, "message.processing");
    expect(f.db.get("SELECT reminder_worker_id FROM task_group_status WHERE id=1")).toMatchObject({ reminder_worker_id: null });
    if (!failure) {
      expect(canDeliverSystemMessage(f.ledger, f.pm.sessionId, id)).toBe(false);
      expect(f.ledger.getMessage(id)?.status).toBe("processing");
    }
  }
  const next = restart();
  try {
    const recovered = next.recoverAfterRestart();
    if (stage === "stopped") expect(recovered.resentMessageIds).not.toContain(id);
    if (stage === "written") expect(recovered.resentMessageIds).toContain(id);
    const pending = ["queued", "written", "reclaimed"].includes(stage);
    expect(canDeliverSystemMessage(next, f.pm.sessionId, id)).toBe(pending || failure);
    expect(!!next.deliverySuffix!(f.pm.sessionId, [id]).priority).toBe(pending);
    if (!pending && !failure) expect(next.getMessage(id)?.status).toBe("stopped");
  } finally { next.close(); }
});

it("rolls back a failed take and remembers consumption even after the input history expires", () => {
  const id = finish();
  emit(id, "message.delivered");
  f.db.exec(`CREATE TEMP TRIGGER fail_clear BEFORE UPDATE OF reminder_worker_id ON task_group_status
    BEGIN SELECT raise(ABORT,'clear failed'); END;`);
  expect(() => emit(id, "message.processing")).toThrow(/clear failed/);
  expect(f.ledger.getMessage(id)?.status).toBe("delivered");
  expect(priority(id)).toBeDefined();
  f.db.exec("DROP TRIGGER fail_clear");
  emit(id, "message.processing");
  f.db.run("DELETE FROM turn_inputs WHERE message_id=?", id);
  expect(priority(id)).toBeUndefined();
});

it("distinguishes a legacy take in another session from an attempt that never started", () => {
  const id = finish();
  const { db } = f;
  const { turn_id } = db.get<{ turn_id: number }>("SELECT turn_id FROM turn_inputs LIMIT 1")!;
  db.run("INSERT INTO turn_inputs(turn_id,message_id,role,taken_at) VALUES(?,?,'opening',NULL)", turn_id, id);
  expect(priority(id)).toBeDefined();
  db.run("UPDATE turn_inputs SET taken_at=1 WHERE message_id=?", id);
  expect(priority(id)).toBeUndefined();
});

it.each(["read error", "stale end"])("restores the opening brief and rider after a %s", async mode => {
  const id = finish();
  const { ledger, pm } = f;
  let fail = mode === "read error";
  const promptFile = join(f.root, "prompt");
  writeFileSync(promptFile, "Check");
  const t = makeHarness({ driver: {
    canDeliverSystemMessage: (sid, mid) => mid === 999 || canDeliverSystemMessage(ledger, sid, mid),
    prepareLaunch: async () => {
      if (mode === "stale end") f.hub("group.set", { groupId: 1, status: "closed", requestId: "close" });
      return { promptFile, fingerprint: "", env: {} };
    },
    deliverySuffix: (...args) => {
      if (fail) throw new Error("read failed");
      return ledger.deliverySuffix!(...args);
    },
    sessionPreamble: () => "BRIEF",
  } });
  t.addSession({ id: pm.sessionId });
  try {
    await t.driver.send(pm.sessionId, { source: "system", messageIds: [999], rider: true, text: "RIDER" });
    const input = { source: "system" as const, messageIds: [id], text: ledger.getMessage(id)!.text };
    if (fail) await expect(t.driver.send(pm.sessionId, input)).rejects.toThrow("read failed");
    else await t.driver.send(pm.sessionId, input);
    expect(t.of("message.delivered")).toEqual([]);
    expect(ledger.getMessage(id)?.status).toBe(fail ? "queued" : "stopped");
    fail = false;
    await t.driver.send(pm.sessionId, mode === "read error" ? input : { source: "user", messageIds: [998], text: "CONTROL" });
    await t.waitFor("turn.ended");
    expect(t.stdinTexts()).toHaveLength(1);
    const wire = t.stdinBlocks().flat().join("\n");
    for (const part of ["RIDER", "BRIEF"]) expect(wire.split(part)).toHaveLength(2);
    expect(wire.includes(hint)).toBe(mode === "read error");
    expect(wire.includes("CONTROL")).toBe(mode === "stale end");
  } finally { await t.cleanup(); }
});

it.each([false, true])("rechecks a busy PM's queue after reassignment (failure=%s)", async failure => {
  const id = finish(failure);
  const { ledger, pm } = f;
  const gate = join(f.root, "go");
  const t = makeHarness({
    script: { capabilities: [], turns: [{ steps: [{ text: "Running" }, { waitFile: gate }] }] },
    driver: { canDeliverSystemMessage: canDeliverSystemMessage.bind(null, ledger), deliverySuffix: ledger.deliverySuffix },
  });
  t.addSession({ id: pm.sessionId });
  try {
    await t.driver.send(pm.sessionId, { source: "user", messageIds: [998], text: "CONTROL" });
    await t.waitFor("agent.text");
    const send = (messageId: number) => t.driver.send(pm.sessionId, {
      source: "system", messageIds: [messageId], text: ledger.deliveryOf(ledger.getMessage(messageId)!).text,
    });
    expect((await send(id)).kind).toBe("queued");
    const next = f.hub("worker.start", { title: "Again", task: "Check", groupId: 1, requestId: "two", noWorktree: true }).data.worker;
    f.hub("worker.end", { workerId: next.id });
    const fresh = f.db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key='worker:2:ended'")!;
    await send(fresh.id);
    writeFileSync(gate, "");
    await t.waitFor("turn.ended", e => e.messageIds.includes(fresh.id));
    const wire = t.stdinTexts();
    expect(wire).toHaveLength(failure ? 3 : 2);
    expect(wire[0]).toContain("CONTROL");
    if (failure) expect(wire[1]).toContain("TEST_CAUSE");
    expect(wire.at(-1)).toContain(hint);
    expect(wire.join("").split(hint)).toHaveLength(2);
  } finally { await t.cleanup(); }
});
