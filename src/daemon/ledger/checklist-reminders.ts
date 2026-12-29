import { CHECKLIST_REMINDER_EVENT } from "../../shared/domain.ts";

export const CHECKLIST_REMINDER_SQL = `(sender = 'system' AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.event') IS '${CHECKLIST_REMINDER_EVENT}' ELSE 0 END)`;
