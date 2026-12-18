import type { PendingCard, PmId } from "../../shared/index.ts";
import { MAX_PENDING_CARDS_PER_PM, WAITING_ASK_QUESTION_CHARS } from "../../shared/limits.ts";
import { fail, type LedgerContext } from "./context.ts";

type CardRow = Pick<PendingCard, "askMessageId" | "question" | "createdAt"> & {
  sandboxApprovalId: number | null; blockerId: number | null; expiresAt: number | null;
};

const independent = `json_valid(m.meta) AND json_type(m.meta, '$.gateRef') IS NULL
  AND json_type(m.meta, '$.blockerRef') IS NULL AND json_type(m.meta, '$.sandboxApprovalRef') IS NULL
  AND json_type(m.meta, '$.appApprovalRef') IS NULL`;

// Older independent asks predate Router. Restrict that lookup to each PM session's indexed ask keys.
const candidates = `
  SELECT i.ask_message_id AS id, NULL AS sandbox, NULL AS blocker, NULL AS expiry
    FROM router_items i JOIN messages m ON m.id = i.ask_message_id
   WHERE i.pm_id = ? AND i.kind = 'decision' AND i.status = 'pending' AND ${independent}
  UNION ALL
  SELECT m.id, NULL, NULL, NULL
    FROM agent_sessions s CROSS JOIN messages m
   WHERE s.conversation_id = ? AND s.role = 'pm'
     AND m.dedupe_key >= 'ask:' || s.id || ':' AND m.dedupe_key < 'ask:' || s.id || ';'
     AND NOT EXISTS (SELECT 1 FROM router_items i WHERE i.ask_message_id = m.id)
     AND ${independent}
  UNION ALL
  SELECT s.gate_ask_message_id, NULL, NULL, NULL
    FROM task_graphs g JOIN task_graph_steps s ON s.graph_id = g.id
    JOIN messages m ON m.id = s.gate_ask_message_id
   WHERE g.pm_id = ? AND g.status = 'active' AND json_valid(m.meta)
     AND json_extract(m.meta, '$.gateRef.graphId') = g.id AND json_extract(m.meta, '$.gateRef.nodeKey') = s.node_key
  UNION ALL
  SELECT c.message_id, NULL, b.id, NULL
    FROM user_blocker_cards c JOIN user_blockers b ON b.id = c.blocker_id
   WHERE c.conversation_id = ? AND b.status = 'open'
     AND (EXISTS (
       SELECT 1 FROM user_blocker_workers bw JOIN workers w ON w.id = bw.worker_id
        WHERE bw.blocker_id = b.id AND w.pm_id = ? AND w.status = 'open'
     ) OR EXISTS (
       SELECT 1 FROM user_blocker_steps bs JOIN task_graph_steps s ON s.id = bs.step_id
         JOIN task_graphs g ON g.id = s.graph_id
        WHERE bs.blocker_id = b.id AND g.pm_id = ? AND g.status = 'active'
          AND s.status = 'waiting' AND s.waiting_for = 'user' AND s.skipped = 0
          AND (s.active_worker_id IS NULL OR EXISTS (
            SELECT 1 FROM workers w WHERE w.id = s.active_worker_id AND w.pm_id = g.pm_id AND w.status = 'open'
          ))
     ))
  UNION ALL
  SELECT a.message_id, a.id, NULL, NULL
    FROM worker_sandbox_approvals a JOIN workers w ON w.id = a.worker_id
   WHERE a.pm_id = ? AND a.status = 'pending' AND w.status = 'open'
  UNION ALL
  SELECT a.message_id, NULL, NULL, a.expires_at
    FROM worker_app_approvals a JOIN workers w ON w.id = a.worker_id
    JOIN worker_sandbox_approvals s ON s.id = a.sandbox_approval_id AND s.status = 'approved' AND s.decided_by = 'user'
   WHERE a.pm_id = ? AND a.status = 'pending' AND w.status = 'open' AND a.expires_at > ?`;

export function pendingCardsOfPm({ db, now }: LedgerContext, pmId: PmId): PendingCard[] {
  const owner = db.get<{ id: number }>(`SELECT id FROM conversations WHERE kind = 'pm' AND pm_id = ?
    AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id = ?)`, pmId, pmId);
  if (!owner) throw fail("not_found", "Active project manager not found");
  const rows = db.all<CardRow>(`WITH cards AS (${candidates})
    SELECT m.id AS askMessageId, substr(m.text, 1, ?) AS question, m.created_at AS createdAt,
           cards.sandbox AS sandboxApprovalId, cards.blocker AS blockerId, cards.expiry AS expiresAt
      FROM cards CROSS JOIN messages m ON m.id = cards.id
     WHERE m.conversation_id = ? AND m.sender = 'agent' AND json_valid(m.meta)
       AND json_extract(m.meta, '$.blockerRef.blockerId') IS cards.blocker
       AND json_type(m.meta, '$.needsUser') IS 'true' AND json_type(m.meta, '$.answered') IS NOT 'true'
       AND json_type(m.meta, '$.dismissed') IS NOT 'true' AND json_type(m.meta, '$.closed') IS NOT 'true'
     LIMIT ?`, pmId, owner.id, pmId, owner.id, pmId, pmId, pmId, pmId, now(), WAITING_ASK_QUESTION_CHARS + 1, owner.id, MAX_PENDING_CARDS_PER_PM + 1);
  if (rows.length > MAX_PENDING_CARDS_PER_PM) throw fail("conflict", "Too many pending cards");
  const cards = new Map<number, PendingCard>();
  for (const { askMessageId, question, createdAt, sandboxApprovalId, blockerId, expiresAt } of rows) {
    cards.set(askMessageId, { askMessageId, question, createdAt,
      ...(sandboxApprovalId !== null && { sandboxApprovalId }), ...(blockerId !== null && { blockerId }), ...(expiresAt !== null && { expiresAt }) });
  }
  return [...cards.values()];
}
