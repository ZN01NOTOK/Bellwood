import type { AnyActionRow } from "../../shared/actions.ts";
import { systemMessageDedupeKey, type AgentSessionRow, type MessageId, type SystemMessageMeta } from "../../shared/domain.ts";
import type { DriverEvent } from "../../shared/driver.ts";
import { describeFailure } from "../../shared/errors.ts";
import type { TriggerLastStatus } from "../../shared/trigger.ts";
import { getSessionVendor } from "../store/index.ts";
import type { ActiveTrigger, TriggerChange } from "../triggers/runner.ts";
import { countOutputRows, type LedgerContext, type Pending } from "./context.ts";
import type { LedgerMessages } from "./messages.ts";
import type { LedgerPersona } from "./persona.ts";
import { toMessage, type MessageDbRow } from "./rows.ts";
import type { LedgerSessions } from "./sessions.ts";
import { hasPendingTriggerMessage, toTrigger, triggerRow, type TriggerDbRow } from "./trigger-store.ts";

const NO_REASON = "没跑成";
const NO_SESSION = "项目经理没有可用的会话";

interface Delivery {
  status: TriggerLastStatus;
  error?: string;
  messageId?: MessageId;
}

export function enqueueTriggerFireIn(
  { db, now, enqueue }: Pick<LedgerContext, "db" | "now" | "enqueue">, p: Pending,
  conversationId: number, sessionId: number, meta: Extract<SystemMessageMeta, { event: "trigger.fire" }>, text: string,
): Delivery {
  const t = now();
  const inserted = db.get<MessageDbRow>(
    `INSERT INTO messages (conversation_id, session_id, sender, kind, text, meta, dedupe_key, status, created_at, updated_at)
     VALUES (?, ?, 'system', 'text', ?, ?, ?, 'queued', ?, ?) ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
    conversationId, sessionId, text, JSON.stringify(meta), systemMessageDedupeKey(conversationId, meta), t, t,
  );
  if (inserted === undefined) return { status: "skipped" };
  countOutputRows(p, 1);
  p.changes.push({ type: "message.created", data: { message: toMessage(inserted) } });
  enqueue(p, { type: "session.send", params: { sessionId, messageId: inserted.id, source: "system" } });
  return { status: "sent", messageId: inserted.id };
}

export function createTriggerFire(
  ctx: LedgerContext, sessions: LedgerSessions, messages: LedgerMessages, persona: LedgerPersona,
  onTerminal: (p: Pending, row: TriggerDbRow) => void,
) {
  const { db, now, write } = ctx;

  const pushUpdated = (p: Pending, id: number) => {
    const row = triggerRow(db, id)!;
    p.changes.push({ type: "trigger.updated", data: { trigger: toTrigger(row) } });
    return row;
  };

  const deliverIn = (p: Pending, row: TriggerDbRow, change: TriggerChange, firedAt: number): Delivery => {
    // Only a repeating clock may drop a slot; a one-time rule and a command batch carry something that will not come again.
    if (change.status === undefined && change.scheduledAt !== undefined && hasPendingTriggerMessage(db, row.id)) return { status: "skipped" };
    const conversation = persona.privateConversation(row.pm_id);
    const session = conversation === null ? null : sessions.currentSession(conversation.id);
    if (conversation === null || session === null) return { status: "failed", error: NO_SESSION };
    const meta: SystemMessageMeta = {
      event: "trigger.fire", triggerId: row.id, name: row.name, firedAt, ...(row.once ? { once: true } : {}), ...(change.catchUp === undefined ? {} : { catchUp: change.catchUp }),
    };
    return enqueueTriggerFireIn(ctx, p, conversation.id, session.id, meta, change.message!);
  };

  const commit = (rule: ActiveTrigger, change: TriggerChange): void =>
    write((p) => {
      const row = db.get<TriggerDbRow>("SELECT * FROM triggers WHERE id = ? AND revision = ? AND enabled = 1", rule.id, rule.revision);
      if (row === undefined) return;
      const lastFireAt = change.lastFireAt ?? row.last_fire_at;
      const delivery = change.message === undefined ? null : deliverIn(p, row, change, change.scheduledAt ?? lastFireAt ?? now());
      const result = db.run(
        `UPDATE triggers SET status = ?, enabled = ?, next_fire_at = ?, last_fire_at = ?, last_status = ?, last_error = ?,
           last_message_id = ?, updated_at = ? WHERE id = ?`,
        change.status ?? row.status,
        change.status === undefined ? 1 : 0,
        change.status !== undefined ? null : change.nextFireAt === undefined ? row.next_fire_at : change.nextFireAt,
        lastFireAt,
        delivery === null ? row.last_status : delivery.status,
        delivery === null ? row.last_error : delivery.error ?? null,
        delivery?.messageId ?? row.last_message_id,
        now(),
        row.id,
      );
      countOutputRows(p, result.changes);
      pushUpdated(p, row.id);
      if (change.status !== undefined) onTerminal(p, row);
    });

  const failedRunIn = (p: Pending, messageId: MessageId, sessionId: number) => {
    const row = db.get<MessageDbRow>("SELECT * FROM messages WHERE id = ?", messageId);
    if (row === undefined || row.status !== "failed" || row.meta === null || row.session_id !== sessionId) return;
    const meta = JSON.parse(row.meta) as SystemMessageMeta;
    if (meta.event !== "trigger.fire") return;
    const reason = row.failure_reason ?? NO_REASON;
    const vendor = getSessionVendor(db, row.session_id);
    const failedMeta: SystemMessageMeta = { event: "trigger.failed", triggerId: meta.triggerId, name: meta.name, messageId, ...(vendor ? { vendor } : {}), rawReason: reason };
    if (db.get("SELECT 1 AS x FROM messages WHERE dedupe_key = ?", systemMessageDedupeKey(row.conversation_id, failedMeta)) !== undefined) return;
    const trigger = triggerRow(db, meta.triggerId);
    if (trigger !== null && trigger.last_message_id === messageId) {
      db.run("UPDATE triggers SET last_status = 'failed', last_error = ?, updated_at = ? WHERE id = ?", meta.internal ? null : reason, now(), trigger.id);
      pushUpdated(p, trigger.id);
    }
    messages.insertSystemMessage(p, row.conversation_id, failedMeta, `触发器没跑成：${meta.name}：${describeFailure(reason, { unknown: "raw", vendor }).text}`);
  };

  const afterDriverEvent = (p: Pending, session: AgentSessionRow, event: DriverEvent) => {
    if (event.type !== "turn.ended" && event.type !== "session.exited" && event.type !== "driver.error") return;
    for (const id of event.messageIds ?? []) failedRunIn(p, id, session.id);
  };

  const actionFailedIn = (p: Pending, action: AnyActionRow) => {
    if (action.type === "session.send") failedRunIn(p, action.params.messageId, action.params.sessionId);
  };

  return { commit, afterDriverEvent, actionFailedIn, pushUpdated };
}
