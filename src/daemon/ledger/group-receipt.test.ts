import { afterEach, beforeEach, expect, it } from "vitest";
import { COMPUTER_USE, COMPUTER_USE_INVENTORY, COMPUTER_USE_PLUGIN_KEY } from "../../../test/sandbox-approval-fixture.ts";
import { canDeliverSystemMessage } from "../handlers.ts";
import { groupHint as hint, groupReceiptFixture } from "./group-receipt-fixture.ts";
import { pruneSandboxApprovalsIn } from "./sandbox-approvals.ts";

let f: ReturnType<typeof groupReceiptFixture>;
beforeEach(() => { f = groupReceiptFixture(); });
afterEach(() => f.close());

function emit(id: number, type: "message.delivered" | "message.requeued" | "message.processing") {
  f.ledger.applyDriverEvent(f.pm.sessionId, { type, messageIds: [id], at: f.now() });
}

const priority = (...ids: number[]) => f.ledger.deliverySuffix!(f.pm.sessionId, ids).priority;

it("allows only the authentic current group notice and the frozen pre-upgrade end", () => {
  const id = f.finish();
  const { db, ledger, pm } = f;
  expect(priority(id)?.required).toBe(true);
  const report = db.get<{ id: number }>("SELECT id FROM messages WHERE worker_id=1 AND meta->>'event'='report'")!;
  expect(priority(report.id)?.text).toContain("先前");
  expect(priority(report.id)?.text).not.toContain(hint);
  const batch = priority(report.id, id)?.text;
  expect(batch).toContain(`【消息 #${report.id} 的补充】`);
  expect(batch?.split(`【消息 #${id} 的补充】`)[1]).toContain(hint);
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
  const id = f.finish();
  emit(id, "message.delivered");
  expect(priority(id)).toBeDefined();
  emit(id, "message.requeued");
  expect(priority(id)).toBeDefined();
  emit(id, "message.delivered");
  const w = f.hub("worker.start", { title: "Again", task: "Check", groupId: 1, requestId: "two", noWorktree: true }).data.worker;
  f.ledger.endWorkerConversation(w.workerConversationId);
  emit(id, "message.processing");
  expect(priority(id)).toBeUndefined();
  const next = f.db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key='worker:2:ended'")!;
  expect(priority(next.id)?.text).toContain(hint);
});

it.each(["queued", "written", "reclaimed", "taken", "failure taken", "stopped"])("recovers %s according to take evidence", stage => {
  const failure = stage === "failure taken";
  const id = f.finish(failure);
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
  const next = f.restart();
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
  const id = f.finish();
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
  const id = f.finish();
  const { db } = f;
  const { turn_id } = db.get<{ turn_id: number }>("SELECT turn_id FROM turn_inputs LIMIT 1")!;
  db.run("INSERT INTO turn_inputs(turn_id,message_id,role,taken_at) VALUES(?,?,'opening',NULL)", turn_id, id);
  expect(priority(id)).toBeDefined();
  db.run("UPDATE turn_inputs SET taken_at=1 WHERE message_id=?", id);
  expect(priority(id)).toBeUndefined();
});
