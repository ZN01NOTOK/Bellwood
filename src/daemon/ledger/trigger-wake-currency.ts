import type { InternalFire } from "../../shared/trigger-delivery.ts";
import type { LedgerContext, Pending } from "./context.ts";
import type { LedgerMessages } from "./messages.ts";
import { currentTriggerSource, currentTriggerVersion } from "./notice-currency.ts";
import { cancelTriggerWakesIn, writeTriggerWakeIn } from "./trigger-delivery.ts";
import { stageResourceWork } from "./workers/manual-resume.ts";

interface Queued {
  id: number;
  session: number;
  conversation: number;
  internal: string;
}

function affectedConversations(ctx: LedgerContext, p: Pending) {
  const owners = new Set<number>();
  const conversations = new Set<number>();
  for (const change of p.changes) {
    if (change.type === "trigger.updated" && change.data.trigger.event) owners.add(change.data.trigger.pmId);
    if (change.type === "worker.ended") owners.add(change.data.pmId);
    if (change.type === "task_graph.updated") owners.add(change.data.graph.pmId);
    if (change.type === "pm.updated" && change.data.pm.archivedAt != null) owners.add(change.data.pm.id);
    if (change.type !== "message.created" && change.type !== "message.updated") continue;
    const m = change.data.message;
    if (m.meta?.event === "trigger.removed" || m.meta?.event === "report" || m.meta?.event === "turn_failed") {
      conversations.add(m.conversationId);
    } else if (change.type === "message.created" && m.workerId && (m.sender === "user" || m.sender === "pm")) {
      const worker = ctx.db.get<{ pm_id: number }>("SELECT pm_id FROM workers WHERE id=?", m.workerId);
      if (worker) owners.add(worker.pm_id);
    }
  }
  for (const id of owners) {
    const row = ctx.db.get<{ id: number }>("SELECT id FROM conversations WHERE kind='pm' AND pm_id=?", id);
    if (row) conversations.add(row.id);
  }
  return conversations;
}

function reconcile(ctx: LedgerContext, messages: LedgerMessages, p: Pending, row: Queued) {
  const item = JSON.parse(row.internal) as InternalFire;
  const at = ctx.now();
  const current = currentTriggerSource(ctx.db, item, row.conversation);
  if (current && (item.bundle ?? [item]).every(key => currentTriggerVersion(ctx.db, key, at))) return;
  // A driver may already hold the old text. Give surviving rules a new message identity.
  const keep = current && item.bundle?.filter(key => currentTriggerVersion(ctx.db, key, at));
  if (keep && keep.length) {
    const next = writeTriggerWakeIn(ctx, p, row, keep, at);
    if (!next) throw new Error("Cannot replace a queued trigger bundle");
    for (const key of keep) ctx.db.run(
      "UPDATE trigger_event_runs SET detail=json_set(detail,'$.messageId',?) WHERE id=? AND detail IS NOT NULL AND status='prepared'",
      next, key.runId,
    );
  }
  cancelTriggerWakesIn(ctx.db, p, messages, { messageId: row.id });
}

export function reconcileTriggerWakesIn(ctx: LedgerContext, messages: LedgerMessages, p: Pending) {
  try {
    for (const conversation of affectedConversations(ctx, p)) {
      const queued = ctx.db.all<Queued>(
        `SELECT id,session_id session,conversation_id conversation,meta->'$.internal' internal
         FROM messages WHERE conversation_id=? AND status IN ('queued','delivered','processing') AND status='queued'
           AND sender='system' AND meta->>'$.event'='trigger.fire' AND meta->'$.internal' IS NOT NULL`, conversation,
      );
      if (queued.length) stageResourceWork(ctx.db, p, staged => {
        for (const row of queued) reconcile(ctx, messages, staged, row);
      });
    }
  } catch (error) {
    // The delivery check still rejects stale input if eager cancellation failed.
    console.error("Cannot reconcile queued trigger wakes", error);
  }
}
