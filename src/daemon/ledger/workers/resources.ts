import { slotName } from "../../../shared/worker-protection.ts";
import type { Db } from "../../store/index.ts";
import { CODE_TRIGGER_PREFIX } from "../../store/migrate.ts";
import { fail } from "../context.ts";
import { slotHolderOf, slotWaitersOf } from "../task-graphs/slots.ts";
import type { createExitEvidence, Execution } from "./exit-evidence.ts";
import { historyCovered, idleAndExclusive, observesUnsandboxed } from "./resource-readiness.ts";
import { requiresWorkerResources } from "./resource-schema.ts";

type Evidence = ReturnType<typeof createExitEvidence>;
type Drain = NonNullable<ReturnType<Evidence["drain"]>>;

export function installResourceGuard(db: Db) {
  if (!requiresWorkerResources(db)) return;
  const name = CODE_TRIGGER_PREFIX + "worker_resource_lifetime";
  db.exec(`SELECT 1 FROM worker_resource_holds LIMIT 0;
    DROP TRIGGER IF EXISTS ${name};
    CREATE TRIGGER ${name} BEFORE DELETE ON worker_resource_requests
    WHEN EXISTS (SELECT 1 FROM workers WHERE id=OLD.worker_id)
    BEGIN SELECT RAISE(ABORT, 'fixed_resource'); END;`);
}

function requireTransaction(db: Db) {
  if (!db.inTransaction) throw new Error("Resource change outside a ledger transaction");
}

function owns(db: Db, slot: string, e: Execution) {
  return !!db.get(`SELECT 1 FROM worker_resource_holds h JOIN worker_resource_requests r USING(worker_id,slot)
    WHERE h.slot=? AND h.worker_id=? AND h.execution_id=?`, slot, e.workerId, e.executionId);
}

function checkAccess(db: Db, slot: string, e: Execution) {
  if (!slotName.safeParse(slot).success) throw fail("invalid", "资源名称无效");
  if (!historyCovered(db, slot) || !db.get(`SELECT 1 FROM workers w JOIN projects p ON p.id=w.project_id AND p.pm_id=w.pm_id
    WHERE w.id=? AND w.kind='task' AND p.status='active'
      AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id=w.pm_id)
      AND NOT EXISTS (SELECT 1 FROM worker_sandbox_approvals WHERE worker_id=w.id AND (status='pending' OR (status='approved' AND ?=0)))`, e.workerId, Number(observesUnsandboxed()))) {
    throw fail("conflict", "无法核实资源使用条件");
  }
  if (slotHolderOf(db, slot)) throw busy();
}

const busy = () => fail("conflict", "本机资源正忙，请稍后手动重试");

function checkFree(db: Db, slot: string, e: Execution) {
  checkAccess(db, slot, e);
  if (db.get("SELECT 1 FROM worker_resource_holds WHERE slot=?", slot) || slotWaitersOf(db, slot).length) throw busy();
}

function hold(db: Db, evidence: Evidence, slot: string, e: Execution) {
  if (!evidence.canLaunch(e)) throw fail("conflict", "无法核实当前执行");
  const result = db.run("INSERT INTO worker_resource_holds(slot,worker_id,execution_id) VALUES(?,?,?)", slot, e.workerId, e.executionId);
  if (result.changes !== 1) throw busy();
  return e;
}

export function enrollResourceIn(db: Db, evidence: Evidence, slot: string, create: Parameters<Evidence["enroll"]>[0], deferred = false) {
  requireTransaction(db);
  return db.transaction(() => {
    const e = evidence.enroll(create);
    if (!deferred) checkFree(db, slot, e);
    db.run("INSERT INTO worker_resource_requests(worker_id,slot) VALUES(?,?)", e.workerId, slot);
    return deferred ? e : hold(db, evidence, slot, e);
  });
}

export function assertExecutionIn(db: Db, evidence: Evidence, slot: string, e: Execution) {
  requireTransaction(db);
  checkAccess(db, slot, e);
  if (!owns(db, slot, e) || !evidence.canLaunch(e)) throw fail("conflict", "无法核实原执行");
}

export function tryReleaseIn(db: Db, evidence: Evidence, slot: string, drain: Drain) {
  requireTransaction(db);
  const { execution: e, fence } = drain;
  return db.transaction(() => {
    if (!owns(db, slot, e) || !evidence.seal(drain, () => idleAndExclusive(db, slot, e, fence))) return false;
    if (evidence.read(e).state !== "confirmed" || db.run(
      "DELETE FROM worker_resource_holds WHERE slot=? AND worker_id=? AND execution_id=?", slot, e.workerId, e.executionId,
    ).changes !== 1) throw fail("conflict", "无法核实资源释放");
    return true;
  });
}

export function reacquireIn(db: Db, evidence: Evidence, slot: string, previous: Execution) {
  requireTransaction(db);
  checkFree(db, slot, previous);
  if (!db.get("SELECT 1 FROM worker_resource_requests WHERE worker_id=? AND slot=?", previous.workerId, slot)
      || evidence.read(previous).state !== "confirmed") throw fail("conflict", "无法核实上次执行");
  return db.transaction(() => {
    const next = evidence.renew(previous, previous);
    if (!next) throw fail("conflict", "无法重新取得资源");
    return hold(db, evidence, slot, next);
  });
}

export function claimApprovedIn(db: Db, evidence: Evidence, slot: string, e: Execution) {
  requireTransaction(db);
  checkFree(db, slot, e);
  if (!db.get("SELECT 1 FROM worker_sandbox_approvals WHERE worker_id=? AND status='approved' AND decided_by='user'", e.workerId)) {
    throw fail("conflict", "未批准取消外层沙箱");
  }
  return hold(db, evidence, slot, e);
}
