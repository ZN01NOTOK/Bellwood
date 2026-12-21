import { retireActions, retirePreviousInputs } from "./stale-input.ts";
import type { NewAction } from "../../../shared/actions.ts";
import { LedgerRequestError } from "../../../shared/ledger.ts";
import type { Db } from "../../store/index.ts";
import { fail, type Pending } from "../context.ts";
import type { createExitEvidence, Execution } from "./exit-evidence.ts";
import { requiresWorkerResources } from "./resource-schema.ts";
import { assertExecutionIn, claimApprovedIn, reacquireIn } from "./resources.ts";
import { taskDedupeKey } from "./text.ts";

type Evidence = ReturnType<typeof createExitEvidence>;
type Lookup = (sessionId: number) => Execution | undefined | null;
const blocked = () => fail("conflict", "Worker 已停止启动或执行状态无法核实");

export function createExecutionGate(db: Db, evidence: Evidence, lookup: Lookup, available: () => boolean) {
  const enabled = requiresWorkerResources(db);
  const slotOf = (workerId: number) => enabled ? db.get<{ slot: string }>(
    "SELECT slot FROM worker_resource_requests WHERE worker_id=?", workerId)?.slot : undefined;
  const declared = (sessionId: number) => enabled && !!db.get(
    "SELECT 1 FROM agent_sessions s JOIN worker_resource_requests r ON r.worker_id=s.worker_id WHERE s.id=?", sessionId);
  const original = (sessionId: number, expected?: string) => {
    if (!declared(sessionId)) return expected === undefined && lookup(sessionId) !== null;
    const e = lookup(sessionId);
    return !!e && e.sessionId === sessionId && e.executionId === expected && !!db.get(
      "SELECT 1 FROM worker_resource_holds WHERE worker_id=? AND execution_id=?", e.workerId, e.executionId);
  };

  function matches(e: Execution, expected?: string) {
    const slot = slotOf(e.workerId);
    if (!slot) return expected === undefined;
    if (expected !== e.executionId) return false;
    try {
      db.transaction(() => assertExecutionIn(db, evidence, slot, e));
      return true;
    } catch (error) {
      if (error instanceof LedgerRequestError) return false;
      throw error;
    }
  }

  function admit(p: Pending, sessionId: number, approval = false) {
    const e = lookup(sessionId);
    if (e === undefined && !declared(sessionId)) return;
    if (!e || e.sessionId !== sessionId || !available()) throw blocked();
    const slot = slotOf(e.workerId);
    if (!slot) {
      if (!evidence.canLaunch(e)) throw blocked();
      return;
    }
    if (approval) return claimApprovedIn(db, evidence, slot, e).executionId;
    if (evidence.read(e).state === "confirmed") {
      const next = reacquireIn(db, evidence, slot, e);
      retirePreviousInputs(db, p, e);
      return next.executionId;
    }
    assertExecutionIn(db, evidence, slot, e);
    return e.executionId;
  }

  const inputId = (sessionId: number, messageId: number) => db.get<{ id: string | null }>(
    "SELECT CASE WHEN json_valid(meta) THEN json_extract(meta,'$.workerExecution') END AS id FROM messages WHERE session_id=? AND id=?",
    sessionId, messageId)?.id ?? undefined;

  function tagInput(sessionId: number, messageId: number, executionId?: string) {
    if (!executionId) return;
    if (!db.inTransaction || !original(sessionId, executionId) || !db.run(
      "UPDATE messages SET meta=json_set(coalesce(meta,'{}'),'$.workerExecution',?) WHERE session_id=? AND id=? AND status='queued'",
      executionId, sessionId, messageId).changes) throw blocked();
  }

  function briefId(workerId: number) {
    if (!slotOf(workerId)) return;
    const e = evidence.current(workerId);
    const brief = db.get<{ id: number }>("SELECT id FROM messages WHERE dedupe_key=? AND status='queued'", taskDedupeKey(workerId));
    if (!brief || !e) return;
    return inputId(e.sessionId, brief.id);
  }

  function checkAction(action: NewAction) {
    if (action.type === "session.end" || action.type === "review.verify") return true;
    const expected = action.params.executionId;
    if (action.type === "worktree.create" || action.type === "worktree.sync") {
      const { workerId } = action.params;
      if (!slotOf(workerId)) return expected === undefined &&
        !db.get("SELECT 1 FROM worker_launch_guards WHERE worker_id=? AND unavailable=1", workerId);
      const e = evidence.current(workerId);
      return action.type === "worktree.create" && !!e && matches(e, expected) && briefId(workerId) === expected;
    }
    const { sessionId } = action.params;
    if (!declared(sessionId)) return expected === undefined && lookup(sessionId) !== null;
    const e = lookup(sessionId);
    if (!e || e.sessionId !== sessionId || !matches(e, expected)) return false;
    return action.type === "session.send" ? inputId(sessionId, action.params.messageId) === expected
      : action.params.generation === e.generation && briefId(e.workerId) === expected;
  }

  function stamp(action: NewAction) {
    if (action.type === "session.end" && declared(action.params.sessionId)) {
      const e = lookup(action.params.sessionId);
      action.params.executionId ??= e?.executionId;
      if (e && action.params.executionId === e.executionId && action.params.generation === e.generation &&
          db.get("SELECT 1 FROM workers WHERE id=? AND status='ended'", e.workerId)) {
        evidence.beginEnd(e);
        retireActions(db, e);
      }
    }
    if (!checkAction(action)) throw blocked();
  }

  return { available, declared, slotOf, original, matches, admit, inputId, tagInput, briefId, stamp, checkAction };
}
