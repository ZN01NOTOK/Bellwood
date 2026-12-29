import { CHECKLIST_REMINDER_EVENT } from "../../shared/domain.ts";
import type { Db } from "../store/index.ts";

export const CHECKLIST_REMINDER_SQL = `(sender = 'system' AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.event') IS '${CHECKLIST_REMINDER_EVENT}' ELSE 0 END)`;

// A rolled-back daemon can enqueue reminders after the last migration.
export function retireChecklistReminders(db: Db): void {
  db.run(`UPDATE messages SET status = 'stopped'
          WHERE status IN ('queued', 'delivered', 'processing') AND ${CHECKLIST_REMINDER_SQL}`);
  db.run(`UPDATE actions SET status = 'done'
          WHERE type = 'session.send' AND status IN ('pending', 'running')
            AND EXISTS (
              SELECT 1 FROM messages WHERE id = CASE WHEN json_valid(actions.params) THEN json_extract(actions.params, '$.messageId') END
                AND ${CHECKLIST_REMINDER_SQL}
            )`);
}
