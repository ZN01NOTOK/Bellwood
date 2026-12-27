import type { Change } from "../../shared/api.ts";
import { systemEventOf } from "../../shared/domain.ts";
import { isInFlight } from "../../shared/reminders.ts";
import type { LedgerContext } from "./context.ts";
import type { EndedTriggerOwner, TriggerNotification } from "../triggers/runner.ts";
import { TRIGGER_SELECT, toTrigger, type TriggerDbRow } from "./trigger-store.ts";

type Changed = (change: TriggerNotification) => void;
const OWNER_COLUMNS = { pmId: "pm_id", graphId: "graph_id", workerId: "worker_id" } as const;

export interface TriggerSignals {
  onChanged(listener: Changed): () => void;
  changed: Changed;
}

/**
 * Turns committed ledger changes into runner wakes, so nothing polls. Graphs, Workers, and archives close their triggers
 * inside SQLite; this publishes those rows once the write is committed.
 */
export function createTriggerSignals(ctx: LedgerContext): TriggerSignals {
  const { db, emitChange, subscribe } = ctx;
  const changedListeners = new Set<Changed>();
  const ended: EndedTriggerOwner[] = [];

  const changed: Changed = (change) => {
    for (const listener of changedListeners) listener(change);
  };

  function ownerEnded(owner: EndedTriggerOwner["owner"], id: number) {
    const event = { owner, id };
    ended.push(event);
    changed(event);
  }

  subscribe(ctx.changeListeners, (change: Change) => {
    switch (change.type) {
      case "task_graph.updated":
        if (change.data.graph.status !== "active") ownerEnded("graphId", change.data.graph.id);
        return;
      case "worker.ended":
        ownerEnded("workerId", change.data.workerId);
        return;
      case "pm.updated":
        if (change.data.pm.archivedAt != null) ownerEnded("pmId", change.data.pm.id);
        return;
      case "message.updated": {
        const { message } = change.data;
        const meta = systemEventOf(message);
        if (meta?.event === "trigger.fire" && !isInFlight(message)) changed({ settledTriggerId: meta.triggerId });
      }
    }
  });

  subscribe(ctx.commitListeners, () => {
    if (ended.length === 0) return;
    for (const { owner, id } of ended.splice(0)) {
      try {
        for (const row of db.all<TriggerDbRow>(`${TRIGGER_SELECT} WHERE ${OWNER_COLUMNS[owner]} = ? AND enabled = 0 ORDER BY id`, id)) {
          emitChange({ type: "trigger.updated", data: { trigger: toTrigger(row) } });
        }
      } catch (error) {
        console.error("Failed to publish disabled triggers", owner, id, error);
      }
    }
  });

  return {
    onChanged: (listener) => subscribe(changedListeners, listener),
    changed,
  };
}
