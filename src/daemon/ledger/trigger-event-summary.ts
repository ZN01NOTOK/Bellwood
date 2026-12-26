import type { Db } from "../store/index.ts";
import type { Pending } from "./context.ts";
import { toTrigger, TRIGGER_SELECT, type TriggerDbRow } from "./trigger-store.ts";

// Late receipts cannot replace a newer decision, even when both facts have the same timestamp.
export function publishTriggerResultsIn(db: Db, p: Pending, ids: readonly number[]) {
  if (!ids.length) return;
  const rows = db.all<{ id: number }>(
    `UPDATE triggers AS t SET
       last_fire_at=r.fired_at, last_message_id=r.detail->>'$.messageId',
       last_status=CASE r.status WHEN 'sent' THEN 'sent' WHEN 'failed' THEN 'failed' ELSE 'skipped' END,
       last_error=CASE WHEN r.status='failed' AND r.detail->>'$.reason' IN
         ('input','launch','exit','empty','invalid','overflow','io','timeout','validation') THEN r.detail->>'$.reason' END,
       updated_at=max(t.updated_at,r.detail->>'$.updatedAt')
     FROM trigger_event_runs r
     WHERE r.id IN (SELECT value FROM json_each(?)) AND t.id=r.trigger_id AND t.revision=r.revision
       AND r.detail IS NOT NULL AND r.status NOT IN ('prepared','checking')
       AND NOT EXISTS (SELECT 1 FROM trigger_event_runs n WHERE n.trigger_id=t.id AND n.id>r.id)
     RETURNING id`, JSON.stringify(ids),
  );
  if (!rows.length) return;
  const updated = db.all<TriggerDbRow>(`${TRIGGER_SELECT} WHERE t.id IN (SELECT value FROM json_each(?))`, JSON.stringify(rows.map(row => row.id)));
  for (const row of updated) p.changes.push({ type: "trigger.updated", data: { trigger: toTrigger(row) } });
}
