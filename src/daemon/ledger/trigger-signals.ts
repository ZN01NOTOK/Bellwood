import type { Change } from "../../shared/api.ts";
import { systemEventOf, type PmId, type SessionId } from "../../shared/domain.ts";
import type { LedgerContext } from "./context.ts";
import type { ActiveTrigger } from "../triggers/runner.ts";
import { toTrigger, type TriggerDbRow } from "./trigger-store.ts";

const IN_FLIGHT: ReadonlySet<string | null> = new Set(["queued", "delivered", "processing"]);

type Changed = (ruleOrInactiveId: ActiveTrigger | number) => void;

export interface TriggerSignals {
  /** The rule set changed outside the runner. */
  onChanged(listener: Changed): () => void;
  /** A PM may have become free to read the next event; the runner checks again before it sends. */
  onTargetIdle(listener: (pmId: PmId) => void): () => void;
  changed: Changed;
  sessionIdle(sessionId: SessionId): void;
}

/**
 * Turns committed ledger changes into runner wakes, so nothing polls. Graphs, Workers, and archives close their triggers
 * inside SQLite; this publishes those rows once the write is committed.
 */
export function createTriggerSignals(ctx: LedgerContext): TriggerSignals {
  const { db, emitChange, subscribe } = ctx;
  const changedListeners = new Set<Changed>();
  const idleListeners = new Set<(pmId: PmId) => void>();
  const ended: Array<{ column: "graph_id" | "worker_id" | "pm_id"; id: number }> = [];

  const changed: Changed = (change) => {
    for (const listener of changedListeners) listener(change);
  };
  const idle = (pmId: PmId | null | undefined) => {
    if (pmId === null || pmId === undefined) return;
    for (const listener of idleListeners) listener(pmId);
  };

  subscribe(ctx.changeListeners, (change: Change) => {
    switch (change.type) {
      case "task_graph.updated":
        if (change.data.graph.status !== "active") ended.push({ column: "graph_id", id: change.data.graph.id });
        return;
      case "worker.ended":
        ended.push({ column: "worker_id", id: change.data.workerId });
        return;
      case "pm.updated":
        if (change.data.pm.archivedAt != null) ended.push({ column: "pm_id", id: change.data.pm.id });
        return;
      case "session.status":
        if (change.data.session.activity === "idle") idle(change.data.session.pmId);
        return;
      case "message.updated": {
        const { message } = change.data;
        if (systemEventOf(message)?.event !== "trigger.fire" || IN_FLIGHT.has(message.status)) return;
        idle(db.get<{ pm_id: number | null }>("SELECT pm_id FROM conversations WHERE id = ?", message.conversationId)?.pm_id);
      }
    }
  });

  subscribe(ctx.commitListeners, () => {
    if (ended.length === 0) return;
    for (const { column, id } of ended.splice(0)) {
      for (const row of db.all<TriggerDbRow>(`SELECT * FROM triggers WHERE ${column} = ? AND enabled = 0 ORDER BY id`, id)) {
        changed(row.id);
        emitChange({ type: "trigger.updated", data: { trigger: toTrigger(row) } });
      }
    }
  });

  return {
    onChanged: (listener) => subscribe(changedListeners, listener),
    onTargetIdle: (listener) => subscribe(idleListeners, listener),
    changed,
    sessionIdle: (sessionId) => idle(db.get<{ pm_id: number | null }>("SELECT pm_id FROM agent_sessions WHERE id = ?", sessionId)?.pm_id),
  };
}
