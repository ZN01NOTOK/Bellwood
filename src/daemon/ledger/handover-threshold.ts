import { systemMessageDedupeKey, type AgentSessionRow, type ConversationId } from "../../shared/domain.ts";
import { HANDOVER_SETTING, HANDOVER_TOKEN_THRESHOLD } from "../../shared/limits.ts";
import { HANDOVER_SETTING_VENDOR, handoverTokenThresholdOf } from "../../shared/vendors.ts";
import type { Db } from "../store/index.ts";
import { fail, type LedgerContext } from "./context.ts";
import type { LedgerSessions } from "./sessions.ts";

export const SETTING_CHANGED = "setting_changed";

export function handoverThreshold({ db, schemaVersion }: LedgerContext) {
  if (schemaVersion > 0 && schemaVersion < 93) return HANDOVER_TOKEN_THRESHOLD;
  return db.get<{ tokens: number }>("SELECT tokens FROM claude_handover_setting WHERE id = 1")?.tokens ?? HANDOVER_TOKEN_THRESHOLD;
}

export function handoverPoint(ctx: LedgerContext, vendor: string, eligible?: boolean): number | null {
  if (vendor !== HANDOVER_SETTING_VENDOR.id) return handoverTokenThresholdOf(vendor);
  const tokens = handoverThreshold(ctx);
  if (tokens === HANDOVER_TOKEN_THRESHOLD || eligible === false) return HANDOVER_TOKEN_THRESHOLD;
  return eligible ? tokens : null;
}

function autoCompacted(db: Db, session: AgentSessionRow) {
  const key = systemMessageDedupeKey(session.conversationId!, { event: "context.compacted", sessionId: session.id, uuid: "*", trigger: null });
  return !!db.get("SELECT 1 FROM messages WHERE dedupe_key GLOB ? AND meta->>'$.trigger' = 'auto' LIMIT 1", key);
}

export function handoverEligibility(db: Db, session: AgentSessionRow, startedAt: number, size?: number | null): boolean | undefined {
  if (session.role !== "pm" || session.vendor !== HANDOVER_SETTING_VENDOR.id || size === null || session.conversationId === null) return;
  if (db.get(`SELECT 1 FROM persona_changes WHERE pm_id = ? AND created_at >= ?
              AND (model_before IS NOT model_after OR vendor_before IS NOT vendor_after) LIMIT 1`, session.pmId, startedAt)) return;
  return size !== undefined && size >= HANDOVER_SETTING.requiredWindow && !autoCompacted(db, session);
}

export function createHandoverPolicy(ctx: LedgerContext, sessions: LedgerSessions, dropQueued: (id: ConversationId) => void, override: () => number | undefined) {
  const { db, now, write } = ctx;
  const point = (session: AgentSessionRow) => override() ?? handoverPoint(ctx, session.vendor, sessions.liveOf(session.id).handoverEligible);
  const reached = (session: AgentSessionRow) => session.usage.context >= (point(session) ?? Infinity);

  function setHandoverThreshold(tokens: number) {
    if (!Number.isInteger(tokens) || tokens < HANDOVER_SETTING.min || tokens > HANDOVER_SETTING.max) throw fail("invalid", "Use 256k to 800k");
    if (tokens === handoverThreshold(ctx)) return tokens;
    return write(p => {
      const at = now();
      db.run(`INSERT INTO claude_handover_setting (id, tokens, updated_at) VALUES (1, ?, ?)
              ON CONFLICT (id) DO UPDATE SET tokens = excluded.tokens, updated_at = excluded.updated_at`, tokens, at);
      p.changes.push({ type: "handover.threshold.updated", data: { tokens } });
      for (const { id } of db.all<{ id: number }>(
        "SELECT conversation_id AS id FROM agent_sessions WHERE role='pm' AND vendor=? AND status!='ended' AND conversation_id IS NOT NULL", HANDOVER_SETTING_VENDOR.id,
      )) {
        const session = sessions.currentSession(id);
        if (!session || session.vendor !== HANDOVER_SETTING_VENDOR.id) continue;
        sessions.publishStatus(p, session);
        const threshold = point(session);
        if (threshold === null || session.usage.context >= threshold) continue;
        const cancelled = db.get(`UPDATE handovers SET status='abandoned', failure_reason=?, updated_at=?
          WHERE from_session_id=? AND auto=1 AND status='queued' AND to_vendor IS NULL
            AND (method IS NULL OR method='in_session') RETURNING id`, SETTING_CHANGED, at, session.id);
        if (cancelled) p.after.push(() => dropQueued(id));
      }
      return tokens;
    });
  }

  // Existing jobs are restored separately, even when this run has no window evidence yet.
  const queue = new Set<ConversationId>();
  for (const row of db.all<{ id: number; vendor: string; context: number | null }>(
    `SELECT s.conversation_id AS id, s.vendor,
            CASE WHEN json_valid(s.token_usage) THEN json_extract(s.token_usage, '$.context') END AS context
       FROM agent_sessions s
       LEFT JOIN pm_archives a ON a.pm_id = s.pm_id
       WHERE s.role = 'pm' AND s.conversation_id IS NOT NULL AND s.status NOT IN ('ended', 'broken') AND a.pm_id IS NULL`,
  )) {
    if ((row.context ?? 0) >= (override() ?? handoverPoint(ctx, row.vendor) ?? Infinity)) queue.add(row.id);
  }
  return { point, queue, reached, setHandoverThreshold };
}
