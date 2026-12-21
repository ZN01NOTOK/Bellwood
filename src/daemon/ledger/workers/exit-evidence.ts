import { randomUUID } from "node:crypto";
import type { SessionId, WorkerId } from "../../../shared/domain.ts";
import { MAX_PENDING_LAUNCHES, MAX_PENDING_WORKER_LAUNCHES } from "../../../shared/limits.ts";
import type { Db } from "../../store/index.ts";
import { requiresWorkerResources } from "./resource-schema.ts";

type Target = {
  workerId: WorkerId;
  sessionId: SessionId;
  generation: number;
  workspaceRevision: number | null;
};

export type Execution = Readonly<Target & { executionId: string }>;
type Drain = { execution: Execution; fence: string };
type Observation = {
  owner: string;
  phase: "open" | "draining" | "sealed";
  fence: string;
  pending: number;
  outstanding: number;
  lost: number;
  latest: number;
  runnable: number;
};

export type ExitEvidence =
  | { state: "unknown"; reason: "identity" | "incomplete" | "lost" | "interrupted" }
  | { state: "busy"; reason: "pending" | "open" | "draining" }
  | { state: "confirmed" };

export const HAS_WORKER_EXIT_EVIDENCE = `EXISTS (SELECT 1 FROM worker_launch_guards WHERE worker_id=w.id)
  OR EXISTS (SELECT 1 FROM worker_executions WHERE worker_id=w.id)`;
const LATEST = "s.generation=(SELECT MAX(generation) FROM agent_sessions WHERE conversation_id=w.worker_conversation_id)";
const RUNNABLE = "w.status='open' AND s.status IN ('idle','running')";
const SESSION = `FROM workers w JOIN agent_sessions s ON s.worker_id=w.id AND s.conversation_id=w.worker_conversation_id
  WHERE w.id=? AND s.id=? AND s.generation=? AND s.role='worker'`;

// SQLite binds NaN as NULL, which would match an execution without a revision.
const validRevision = ({ workspaceRevision }: Target) =>
  workspaceRevision === null || (Number.isSafeInteger(workspaceRevision) && workspaceRevision > 0);

function observe(db: Db, e: Execution) {
  if (!validRevision(e)) return;
  return db.get<Observation>(`SELECT owner,phase,fence,
      (SELECT COUNT(*) FROM worker_pending_launches l WHERE l.execution_id=x.execution_id) AS pending,
      registered-settled AS outstanding,
      g.unavailable OR EXISTS(SELECT 1 FROM worker_pending_launches l WHERE l.execution_id=x.execution_id AND lost=1) AS lost,
      ${LATEST} AS latest, ${RUNNABLE} AS runnable
    FROM worker_executions x JOIN workers w ON w.id=x.worker_id
    JOIN worker_launch_guards g ON g.worker_id=x.worker_id
    JOIN agent_sessions s ON s.id=x.session_id AND s.worker_id=w.id AND s.role='worker'
      AND s.conversation_id=w.worker_conversation_id AND s.generation=x.generation
    WHERE x.worker_id=? AND x.session_id=? AND x.generation=? AND x.workspace_revision IS ? AND x.execution_id=?`,
    e.workerId, e.sessionId, e.generation, e.workspaceRevision, e.executionId);
}

function verdict(row: Observation | undefined, owner?: string): ExitEvidence {
  if (!row?.latest) return { state: "unknown", reason: "identity" };
  if (row.pending !== row.outstanding) return { state: "unknown", reason: "incomplete" };
  if (row.lost) return { state: "unknown", reason: "lost" };
  if (row.phase === "sealed") return row.pending === 0 ? { state: "confirmed" } : { state: "unknown", reason: "incomplete" };
  if (row.owner !== owner) return { state: "unknown", reason: "interrupted" };
  return { state: "busy", reason: row.pending ? "pending" : row.phase };
}

function currentExecution(db: Db, workerId: WorkerId) {
  return db.get<Execution>(
    `SELECT worker_id AS workerId,session_id AS sessionId,generation,workspace_revision AS workspaceRevision,
       execution_id AS executionId FROM worker_executions WHERE worker_id=?`, workerId);
}

export function blocksWorkerCleanup(db: Db, workerId: WorkerId, sessionId?: SessionId): boolean {
  const e = currentExecution(db, workerId);
  if (!e) return !!db.get("SELECT 1 FROM worker_launch_guards WHERE worker_id=?", workerId) ||
    (requiresWorkerResources(db) && !!db.get("SELECT 1 FROM worker_resource_requests WHERE worker_id=?", workerId));
  if (sessionId !== undefined && sessionId !== e.sessionId) return true;
  if (verdict(observe(db, e)).state !== "confirmed") return true;
  return requiresWorkerResources(db) && !!db.get("SELECT 1 FROM worker_resource_holds WHERE worker_id=?", workerId);
}

// One instance per open ledger. A restart has no live monitors for the previous owner's pending rows.
export function createExitEvidence(db: Db) {
  const owner = randomUUID();
  let stopping = false;

  const current = (workerId: WorkerId) => currentExecution(db, workerId);

  const read = (e: Execution | undefined) => verdict(e && observe(db, e), owner);

  const valid = (t: Target) => validRevision(t) && db.get(`SELECT 1 ${SESSION} AND ${LATEST} AND ${RUNNABLE}`, t.workerId, t.sessionId, t.generation);

  const enroll = (create: () => Target): Execution => db.transaction(() => {
    if (stopping) throw new Error("Worker launches stopped");
    // The first zero-launch proof must be born in the insertion transaction, never reconstructed from empty history.
    const before = db.get<{ id: number }>("SELECT COALESCE(MAX(id),0) AS id FROM workers")!.id;
    const t = create();
    if (stopping || t.workerId <= before || t.generation !== 1 || !valid(t)) throw new Error("Expected a new Worker session");
    db.run("INSERT INTO worker_launch_guards(worker_id) VALUES(?)", t.workerId);
    db.run(`INSERT INTO worker_executions(worker_id,session_id,generation,workspace_revision,execution_id,owner,phase,fence)
      VALUES(?,?,?,?,?,?,'open',?)`, t.workerId, t.sessionId, t.generation, t.workspaceRevision, randomUUID(), owner, randomUUID());
    return current(t.workerId)!;
  });

  const renew = (previous: Execution, next: Target) => db.transaction(() => {
    const row = observe(db, previous);
    if (stopping || row?.phase !== "sealed" || row.lost || row.pending !== 0 || previous.workerId !== next.workerId ||
        previous.workspaceRevision !== next.workspaceRevision || !valid(next) ||
        (previous.sessionId !== next.sessionId && next.generation !== previous.generation + 1)) return;
    db.run(`UPDATE worker_executions SET session_id=?,generation=?,execution_id=?,owner=?,phase='open',fence=?,registered=0,settled=0
      WHERE execution_id=?`, next.sessionId, next.generation, randomUUID(), owner, randomUUID(), previous.executionId);
    return current(next.workerId);
  });

  const open = (e: Execution) => {
    const row = observe(db, e);
    if (!stopping && row?.runnable && row.phase === "open" && verdict(row, owner).state === "busy") return row;
    return undefined;
  };

  const prepare = (execution: Execution) => {
    const e = { ...execution };
    const before = open(e);
    if (!before) return;
    const launchId = randomUUID();
    let stage: "prepared" | "registered" | "sent" | "closed" = "prepared";

    const register = () => {
      if (stage !== "prepared") return false;
      stage = "closed";
      const registered = db.transaction(() => {
        const row = open(e);
        if (row?.fence !== before.fence || row.pending >= MAX_PENDING_WORKER_LAUNCHES ||
            db.get<{ n: number }>("SELECT COUNT(*) AS n FROM worker_pending_launches")!.n >= MAX_PENDING_LAUNCHES) return false;
        db.run("INSERT INTO worker_pending_launches(launch_id,execution_id) VALUES(?,?)", launchId, e.executionId);
        db.run("UPDATE worker_executions SET registered=registered+1 WHERE execution_id=?", e.executionId);
        return true;
      });
      if (registered) stage = "registered";
      return registered;
    };

    // Only the committed registration may cross the irreversible go boundary.
    const go = () => {
      if (stage !== "registered" || db.inTransaction || open(e)?.fence !== before.fence ||
          !db.get("SELECT 1 FROM worker_pending_launches WHERE execution_id=? AND launch_id=?", e.executionId, launchId)) return false;
      stage = "sent";
      return true;
    };

    const finish = (receiptId: string, proof: "verified-empty" | "not-started" | "lost") => {
      const previous = stage;
      stage = "closed";
      if (previous === "closed" || previous === "prepared") return false;
      return db.transaction(() => {
        const row = observe(db, e);
        if (row?.owner !== owner || row.pending !== row.outstanding || row.phase === "sealed") return false;
        if (receiptId !== launchId || proof !== (previous === "sent" ? "verified-empty" : "not-started")) {
          db.run("UPDATE worker_pending_launches SET lost=1 WHERE execution_id=? AND launch_id=?", e.executionId, launchId);
          return false;
        }
        if (!db.run("DELETE FROM worker_pending_launches WHERE execution_id=? AND launch_id=? AND lost=0", e.executionId, launchId).changes) return false;
        db.run("UPDATE worker_executions SET settled=settled+1 WHERE execution_id=?", e.executionId);
        return true;
      });
    };
    return { launchId, register, go, finish };
  };

  const unavailable = (e: Execution) => db.transaction(() => {
    // Recovery can fail before drain takes ownership from the previous daemon.
    const row = observe(db, e);
    if (row && row.phase !== "sealed") db.run("UPDATE worker_launch_guards SET unavailable=1 WHERE worker_id=?", e.workerId);
  });

  const drain = (execution: Execution): Drain | undefined => db.transaction(() => {
    const row = observe(db, execution);
    if (!row?.latest || row.phase === "sealed" || row.pending !== row.outstanding || row.lost) return;
    if (row.owner === owner ? row.phase !== "open" : row.pending !== 0) return;
    if (row.owner !== owner && requiresWorkerResources(db) &&
        db.get("SELECT 1 FROM worker_resource_requests WHERE worker_id=?", execution.workerId)) return;
    const fence = randomUUID();
    db.run("UPDATE worker_executions SET phase='draining',fence=?,owner=? WHERE execution_id=?", fence, owner, execution.executionId);
    return { execution, fence };
  });

  // A device seal does not certify token revocation or directory cleanup at a later end.
  const beginEnd = (e: Execution) => {
    const row = observe(db, e);
    if (!row || row.phase === "open" || verdict(row, owner).state === "unknown") return;
    db.run(`UPDATE worker_executions SET phase='open',owner=?,fence=? WHERE execution_id=?
      AND EXISTS (SELECT 1 FROM workers WHERE id=? AND status='ended')
      AND (phase='draining' OR NOT EXISTS (SELECT 1 FROM worker_resource_holds WHERE worker_id=?))`,
      owner, randomUUID(), e.executionId, e.workerId, e.workerId);
  };

  const draining = ({ execution, fence }: Drain) => {
    const row = observe(db, execution);
    if (row?.phase === "draining" && row.fence === fence && verdict(row, owner).state === "busy") return row;
    return undefined;
  };

  const resume = (d: Drain) => db.transaction(() => {
    if (stopping || !draining(d)?.runnable) return false;
    db.run("UPDATE worker_executions SET phase='open',fence=? WHERE execution_id=?", randomUUID(), d.execution.executionId);
    return true;
  });

  const seal = (d: Drain, recheck: () => boolean) => db.transaction(() => {
    if (draining(d)?.pending !== 0 || recheck() !== true || draining(d)?.pending !== 0) return false;
    db.run("UPDATE worker_executions SET phase='sealed' WHERE execution_id=?", d.execution.executionId);
    return true;
  });

  return { beginEnd, canLaunch: (e: Execution) => !!open(e), unavailable, current, read, enroll, renew, prepare, drain, draining, resume, seal, stopLaunching() { stopping = true; } };
}
