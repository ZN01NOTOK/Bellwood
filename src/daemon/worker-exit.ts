import { createResourceRelease, retryRelease, type ReleaseAttempt } from "./ledger/workers/resource-release.ts";
import { requiresWorkerResources } from "./ledger/workers/resource-schema.ts";
import { fail, type Pending } from "./ledger/context.ts";
import { enrollResourceIn } from "./ledger/workers/resources.ts";
import { createExecutionGate } from "./ledger/workers/execution.ts";
import { observesUnsandboxed } from "./ledger/workers/resource-readiness.ts";
import { MAX_PENDING_LAUNCHES, MAX_PENDING_WORKER_EXITS } from "../shared/limits.ts";
import { blocksWorkerCleanup, createExitEvidence, type Execution } from "./ledger/workers/exit-evidence.ts";
import { taskDedupeKey } from "./ledger/workers/text.ts";
import { startedTarget, type Observe, type Observer, type TargetRequest } from "./platform/owned-execution.ts";
import type { Db } from "./store/index.ts";

export type WorkerExit = ReturnType<typeof createWorkerExit>;
export type BoundLaunch = NonNullable<ReturnType<WorkerExit["bind"]>>;

export function openWorkerExit(db: Db, observe: Observe | undefined, canStart: (sessionId: number) => boolean) {
  if (observe && (process.platform !== "linux" || process.arch !== "x64")) throw new Error("Worker observation requires Linux x86_64");
  if (!observe && !db.get("SELECT 1 FROM worker_executions UNION ALL SELECT 1 FROM worker_launch_guards LIMIT 1") &&
      !(requiresWorkerResources(db) && db.get("SELECT 1 FROM worker_resource_requests LIMIT 1"))) return;
  return createWorkerExit(db, observe, canStart);
}

function endedAndIdle(db: Db, e: Execution) {
  return !!db.get(
    `SELECT 1 FROM workers w JOIN agent_sessions s ON s.worker_id=w.id
     WHERE w.id=? AND s.id=? AND w.status='ended' AND s.status='ended' AND s.pid IS NULL
       AND NOT EXISTS (SELECT 1 FROM turns WHERE session_id=s.id AND status='running')
       AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id=w.worker_conversation_id AND status IN ('queued','processing','delivered'))
       AND NOT EXISTS (SELECT 1 FROM turn_completions WHERE session_id=s.id)
       AND NOT EXISTS (SELECT 1 FROM session_background_tasks WHERE session_id=s.id)
       AND NOT EXISTS (SELECT 1 FROM worker_app_approvals WHERE worker_id=w.id AND status IN ('pending','allowed'))
       AND NOT EXISTS (SELECT 1 FROM worker_sandbox_approvals WHERE worker_id=w.id AND status IN ('pending','approved'))`, e.workerId, e.sessionId);
}

export function createWorkerExit(db: Db, observe?: Observe, canStart: (sessionId: number) => boolean = () => true) {
  const evidence = createExitEvidence(db);
  const active = new Set<Observer>();
  const waiting = new Map<number, ReleaseAttempt & { slot: string | undefined; remove: () => Promise<void>; checking?: boolean }>();
  const removing = new Set<Promise<void>>();
  let pendingEvents: ((id: number) => boolean) | undefined;
  let closed = false;
  let stopping = false;

  const gate = createExecutionGate(db, evidence, lookup, () => !closed && !stopping && !!observe);
  const observers = new Map<string, Set<Promise<void>>>();
  const resources = createResourceRelease(db, evidence, { lookup, slotOf: gate.slotOf,
    pending: id => closed || stopping || !canStart(id) || pendingEvents?.(id) !== false, observing: id => observers.has(id) });
  const required = (id: number) => !!db.get("SELECT 1 FROM worker_launch_guards WHERE worker_id=?", id) || !!gate.slotOf(id);
  function lookup(sessionId: number) {
    if (closed) return null;
    const row = db.get<{ worker_id: number | null; mismatch: number }>(
      `SELECT s.worker_id, EXISTS(SELECT 1 FROM worker_executions WHERE session_id=s.id AND worker_id IS NOT s.worker_id)
        OR EXISTS(SELECT 1 FROM workers w JOIN worker_launch_guards g ON g.worker_id=w.id
          WHERE w.worker_conversation_id=s.conversation_id AND w.id IS NOT s.worker_id) AS mismatch
       FROM agent_sessions s WHERE s.id=?`, sessionId);
    if (!row || row.mismatch) return null;
    if (row.worker_id === null) return;
    return evidence.current(row.worker_id) ?? (required(row.worker_id) ? null : undefined);
  }

  function forgetEnd(sessionId: number) {
    clearTimeout(waiting.get(sessionId)?.retry);
    waiting.delete(sessionId);
  }

  function recheck(sessionId: number) {
    const entry = waiting.get(sessionId);
    if (closed || stopping || db.inTransaction) return;
    if (!entry) return resources.recheck(sessionId);
    if (entry.checking) return;
    entry.checking = true;
    const { drain, remove, slot } = entry;
    try {
      if (!evidence.draining(drain)) return forgetEnd(sessionId);
      if (pendingEvents?.(sessionId)) return;
      const ended = () => endedAndIdle(db, drain.execution);
      if (!(slot ? resources.finishEnd(slot, drain, ended) : evidence.seal(drain, ended))) return;
      if (waiting.get(sessionId) !== entry) return;
      forgetEnd(sessionId);
      const cleanup = remove().catch((error: unknown) => console.error("Worker directory cleanup failed", error))
        .finally(() => removing.delete(cleanup));
      removing.add(cleanup);
    } catch (error) {
      if (slot && waiting.get(sessionId) === entry) retryRelease(entry, recheck);
      console.error("Worker seal failed", error);
    } finally {
      entry.checking = false;
    }
  }

  function bindEnd({ sessionId, generation, executionId }: { sessionId: number; generation: number; executionId?: string }) {
    const e = lookup(sessionId);
    if (e === undefined) return;
    const stale = () => closed || !e || e.sessionId !== sessionId || e.generation !== generation ||
      (gate.declared(sessionId) && e.executionId !== executionId) ||
      !db.get("SELECT 1 FROM agent_sessions WHERE id=? AND generation=?", sessionId, generation) ||
      lookup(sessionId)?.executionId !== e?.executionId;
    return {
      stale,
      assertEnded() {
        if (!db.get("SELECT 1 FROM agent_sessions WHERE id=? AND generation=? AND status='ended' AND pid IS NULL", sessionId, generation)) {
          throw new Error(`Worker session ${sessionId} not ended`);
        }
      },
      finish(complete: boolean, remove: () => Promise<void>) {
        if (!e || stale() || stopping || evidence.read(e).state !== "busy") return;
        if (!complete) return evidence.unavailable(e);
        const drain = evidence.drain(e);
        if (!drain) return;
        const slot = gate.slotOf(e.workerId);
        const launches = observers.get(e.executionId) ?? new Set<Promise<void>>();
        void Promise.all(launches).then(() => {
          if (closed || stopping || !evidence.draining(drain)) return;
          forgetEnd(sessionId);
          if (waiting.size + removing.size >= MAX_PENDING_WORKER_EXITS) return evidence.unavailable(e);
          waiting.set(sessionId, { drain, remove, slot });
          recheck(sessionId);
        }).catch((error: unknown) => console.error("Worker seal failed", error));
      },
    };
  }

  const owned = (e: Execution, expected?: string) => !closed && !stopping && !!observe && evidence.canLaunch(e) && gate.matches(e, expected) &&
    (observesUnsandboxed() || !db.get("SELECT 1 FROM worker_sandbox_approvals WHERE worker_id=? AND status IN ('pending','approved')", e.workerId));
  const prepared = (e: Execution) => !!db.get("SELECT 1 FROM workers WHERE id=? AND base_commit IS NOT NULL", e.workerId);
  function allowed(sessionId: number, phase?: "model", expected?: string) {
    const e = lookup(sessionId);
    return e === undefined ? expected === undefined : !!e && e.sessionId === sessionId && owned(e, expected) && canStart(sessionId) && (!phase || prepared(e));
  }

  function admit(p: Pending, sessionId: number, approval = false) {
    if (!canStart(sessionId) && lookup(sessionId) !== undefined) throw fail("conflict", "Worker 正在停止");
    resources.resumeIn(p, sessionId);
    return gate.admit(p, sessionId, approval);
  }

  function bind(sessionId: number, phase?: "checkout" | "model", expected?: string) {
    const e = lookup(sessionId);
    if (e === null || (!e && expected !== undefined)) throw new Error("Missing protected execution");
    if (!e) return;
    const matches = () => e.sessionId === sessionId && owned(e, expected) && (!phase || prepared(e) === (phase === "model"));
    const valid = () => matches() && canStart(sessionId);
    return {
      execution: e, valid, matches,
      async start(request: TargetRequest, check = () => true, verify?: () => Promise<boolean>) {
        if (!observe || !valid() || !check() || active.size >= MAX_PENDING_LAUNCHES) throw new Error("Worker launch blocked");
        const ticket = evidence.prepare(e);
        if (!ticket) throw new Error("Worker execution unavailable");
        let watcher: Observer;
        try {
          watcher = observe({ ...request, launchId: ticket.launchId });
        } catch (error) {
          evidence.unavailable(e);
          throw error;
        }
        let sent = false;
        const settled = watcher.tree.then(({ launchId, kind }) => {
          if (closed) return;
          if (kind === "unknown" && !sent) evidence.unavailable(e);
          ticket.finish(launchId, kind === "empty" ? "verified-empty" : kind === "cancelled" ? "not-started" : "lost");
        }).catch((error: unknown) => {
          console.error("Worker evidence commit failed", error);
          if (!closed) evidence.unavailable(e);
        });
        const launches = observers.get(e.executionId) ?? new Set<Promise<void>>();
        observers.set(e.executionId, launches);
        const finished = Promise.all([settled, watcher.closed]).then(() => {
          active.delete(watcher);
          launches.delete(finished);
          if (!launches.size) observers.delete(e.executionId);
          if (!closed && !stopping) resources.recheck(e.sessionId);
        });
        launches.add(finished);
        active.add(watcher);
        try {
          if (!await watcher.ready || !valid() || !check()) throw new Error("Worker observation cancelled");
          if (verify && !await verify()) throw new Error("Worker credentials changed or unavailable");
          if (!valid() || !check() || !ticket.register()) throw new Error("Worker registration denied");
          if (!check() || !valid() || !ticket.go() || !watcher.go()) throw new Error("Worker launch denied");
          sent = true;
          const target = await startedTarget(watcher);
          if (phase === "model" && (!valid() || !check())) {
            watcher.signal("SIGKILL");
            throw new Error("Worker launch superseded");
          }
          return target;
        } catch (error) {
          if (!sent) watcher.cancel();
          watcher.stdin?.destroy();
          watcher.stdout.destroy();
          watcher.stderr.destroy();
          throw error;
        }
      },
    };
  }

  function stopLaunching() {
    stopping = true;
    resources.close();
    evidence.stopLaunching();
    for (const id of waiting.keys()) forgetEnd(id);
  }

  return {
    gate, admit, current: evidence.current, read: evidence.read,
    enroll: observe && function enroll<T extends { worker: { id: number }; session: { id: number } }>(create: () => T, slot?: string, deferred = false, stepId?: number): T {
      let rows!: T;
      const insert = () => {
        rows = create();
        return { workerId: rows.worker.id, sessionId: rows.session.id, generation: 1, workspaceRevision: null };
      };
      if (slot === undefined) evidence.enroll(insert);
      else enrollResourceIn(db, evidence, slot, insert, deferred, stepId);
      return rows;
    },
    bind, allowed, protectedSession: (id: number) => lookup(id) !== undefined,
    protectedWorker: (id: number) => required(id) || !!evidence.current(id),
    bindEnd,
    canStartBrief({ sessionId, generation, executionId }: { sessionId: number; generation: number; executionId?: string }) {
      const e = lookup(sessionId);
      if (e === undefined) return executionId === undefined;
      if (executionId && e && gate.briefId(e.workerId) !== executionId) return false;
      return e !== null && e.generation === generation && allowed(sessionId, "model", executionId) && !!db.get(
        "SELECT 1 FROM messages WHERE session_id=? AND dedupe_key=? AND status='queued'", sessionId, taskDedupeKey(e.workerId));
    },
    blocksCleanup: (id: number) => blocksWorkerCleanup(db, id),
    recheck, setDriver: resources.setDriver, setLedger: resources.setLedger,
    setPendingEvents(pending: (sessionId: number) => boolean) {
      pendingEvents = pending;
    },
    unavailable(sessionId: number) {
      const e = lookup(sessionId);
      if (e?.sessionId === sessionId) evidence.unavailable(e);
    },
    drain: evidence.drain, seal: evidence.seal, resume: evidence.resume,
    stopLaunching,
    async shutdown() {
      stopLaunching();
      for (const watcher of active) watcher.signal("SIGKILL");
      await Promise.all(Array.from(observers.values(), tasks => Promise.all(tasks)));
    },
    async close() {
      closed = true;
      stopLaunching();
      pendingEvents = undefined;
      await Promise.all(removing);
    },
  };
}
