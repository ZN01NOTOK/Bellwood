import type { Driver } from "../../../shared/driver.ts";
import { MAX_PENDING_WORKER_EXITS, WORKER_RELEASE_RETRY_MS } from "../../../shared/limits.ts";
import type { Db } from "../../store/index.ts";
import { CHECKLIST_REMINDER_SQL } from "../checklist-reminders.ts";
import type { LedgerContext, Pending } from "../context.ts";
import type { createExitEvidence, Execution } from "./exit-evidence.ts";
import { tryReleaseIn } from "./resources.ts";

type Evidence = ReturnType<typeof createExitEvidence>;
type Drain = NonNullable<ReturnType<Evidence["drain"]>>;
export type ReleaseAttempt = { drain: Drain; retry?: NodeJS.Timeout };
type Lease = ReleaseAttempt & { release: () => void; slot: string };
type Ledger = { write: LedgerContext["write"]; busy: (e: Execution, ended: boolean) => boolean };

export function retryRelease(attempt: ReleaseAttempt, recheck: (id: number) => void) {
  // One wake per fence. Further attempts require a session event.
  attempt.retry ??= setTimeout(recheck, WORKER_RELEASE_RETRY_MS, attempt.drain.execution.sessionId).unref();
}

function hasWork(db: Db, e: Execution) {
  return !!db.get(`SELECT 1 FROM actions WHERE status IN ('pending','running') AND json_valid(params) AND (
      (type IN ('worktree.create','worktree.sync') AND json_extract(params,'$.workerId')=?)
      OR (type IN ('session.start','session.send') AND json_extract(params,'$.sessionId')=?
        AND NOT (type='session.send' AND json_extract(params,'$.rider') IS 1 AND EXISTS (
          SELECT 1 FROM messages WHERE id=json_extract(actions.params,'$.messageId') AND session_id=? AND ${CHECKLIST_REMINDER_SQL}
        )))) LIMIT 1`, e.workerId, e.sessionId, e.sessionId);
}

export function createResourceRelease(db: Db, evidence: Evidence, deps: {
  lookup: (id: number) => Execution | null | undefined;
  slotOf: (id: number) => string | undefined;
  pending: (id: number) => boolean;
  observing: (executionId: string) => boolean;
}) {
  let driver: Driver | undefined;
  let ledger: Ledger | undefined;
  const leases = new Map<number, Lease>();
  // A competing lease can be released between its synchronous busy check and the await returning.
  const checking = new Map<number, "queued" | "acquiring" | "changed">();

  function idle(e: Execution, ended: boolean) {
    return !!ledger && !deps.pending(e.sessionId) && !ledger.busy(e, ended) && !hasWork(db, e) &&
      !!db.get(`SELECT 1 FROM workers w JOIN agent_sessions s ON s.worker_id=w.id
        WHERE w.id=? AND s.id=? AND w.status=? AND (w.status='ended' OR w.base_commit IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM turns WHERE session_id=s.id AND status='running')
          AND NOT EXISTS (SELECT 1 FROM session_background_tasks WHERE session_id=s.id)
          AND NOT EXISTS (SELECT 1 FROM turn_completions WHERE session_id=s.id)
          AND NOT EXISTS (SELECT 1 FROM worker_app_approvals a JOIN messages m ON m.id=a.message_id
            WHERE a.worker_id=w.id AND a.status='allowed' AND json_extract(m.meta,'$.unconfirmedAppGrant')=a.id)`,
        e.workerId, e.sessionId, ended ? "ended" : "open");
  }

  function closed(e: Execution, ended: boolean) {
    return driver?.workerSessionClosed?.(e.sessionId, ended) === true && idle(e, ended);
  }

  function finishEnd(slot: string, drain: Drain, ended: () => boolean) {
    const e = drain.execution;
    const check = () => ended() && closed(e, true);
    if (!ledger || !check()) return false;
    return ledger.write(() => db.get("SELECT 1 FROM worker_resource_holds WHERE worker_id=?", e.workerId)
      ? tryReleaseIn(db, evidence, slot, drain, check) : evidence.seal(drain, check));
  }

  function unlock(id: number) {
    const lease = leases.get(id);
    clearTimeout(lease?.retry);
    leases.delete(id);
    lease?.release();
  }

  function settle({ slot, drain }: Lease) {
    const e = drain.execution;
    const check = () => closed(e, false) && !deps.observing(e.executionId);
    if (ledger && evidence.draining(drain) && closed(e, false)) {
      if (deps.observing(e.executionId)) return;
      if (ledger.write(() => tryReleaseIn(db, evidence, slot, drain, check))) return unlock(e.sessionId);
    }
    evidence.resume(drain);
    unlock(e.sessionId);
  }

  async function inspect(id: number) {
    let release: (() => void) | null | undefined;
    let changed = false;
    try {
      if (!ledger || !driver) return;
      const held = leases.get(id);
      if (held) return settle(held);
      const e = deps.lookup(id);
      if (!e || e.sessionId !== id) return;
      const slot = deps.slotOf(e.workerId);
      if (!slot || !evidence.canLaunch(e) || !db.get(
        "SELECT 1 FROM worker_resource_holds WHERE worker_id=? AND execution_id=?", e.workerId, e.executionId,
      ) || !idle(e, false)) return;
      checking.set(id, "acquiring");
      release = await driver.acquireSessionExclusive?.(id);
      if (!release) {
        changed = checking.get(id) === "changed";
        return;
      }
      if (!driver || !ledger || !evidence.canLaunch(e) || !closed(e, false)) return;
      const drain = evidence.drain(e);
      if (!drain) return;
      const lease = { slot, release, drain };
      leases.set(id, lease);
      release = null;
      settle(lease);
    } catch (error) {
      const lease = leases.get(id);
      if (lease) retryRelease(lease, recheck);
      console.error("Worker release failed", error);
    } finally {
      release?.();
      checking.delete(id);
      if (changed) recheck(id);
    }
  }

  function recheck(id: number) {
    if (!driver || !ledger) return;
    if (checking.has(id)) {
      if (checking.get(id) === "acquiring") checking.set(id, "changed");
      return;
    }
    if (!leases.has(id) && checking.size + leases.size >= MAX_PENDING_WORKER_EXITS) return;
    checking.set(id, "queued");
    queueMicrotask(() => { void inspect(id); });
  }

  return {
    recheck, finishEnd,
    resumeIn(p: Pending, id: number) {
      // Rollback must leave the old fence and its exclusive lease intact.
      const lease = leases.get(id);
      if (lease && evidence.resume(lease.drain)) p.after.push(() => unlock(id));
    },
    setDriver(value: Driver) { driver = value; },
    setLedger(value: Ledger) { ledger = value; },
    close() {
      driver = undefined;
      ledger = undefined;
      for (const id of leases.keys()) unlock(id);
    },
  };
}
