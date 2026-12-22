import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { AppApprovalRecord } from "../../shared/app-approval.ts";
import { formatAppApprovalCardText } from "../../shared/app-approval.ts";
import type { MessageId, PmId, TaskGraphId, TaskNodeKey } from "../../shared/domain.ts";
import {
  MAX_PENDING_CARDS_PER_PM, WAITING_ASK_QUESTION_CHARS, WAITING_CARDS_CURSOR_MAX, WAITING_CARDS_PAGE_BYTES, WAITING_CARDS_PAGE_SIZE,
} from "../../shared/limits.ts";
import type { RouterDecisionItem } from "../../shared/router.ts";
import { formatSandboxApprovalCardText, type SandboxApprovalRecord } from "../../shared/sandbox-approval.ts";
import { WAITING_CARD_ORIGINS, type PendingCard, type WaitingCardRow, type WaitingCardsPage } from "../../shared/waiting-cards.ts";
import { appApprovalSummary } from "./app-approvals.ts";
import { fail, type LedgerContext } from "./context.ts";
import { readRouterItem, takeWithinBytes } from "./router.ts";
import { sandboxApprovalSummary } from "./sandbox-approvals.ts";

interface CardRow {
  /** Index into WAITING_CARD_ORIGINS; (rank, id) is unique per PM and orders the pages. */
  rank: number;
  id: number;
  askMessageId: MessageId | null;
  question: string | null;
  createdAt: number | null;
  graphId: TaskGraphId | null;
  nodeKey: TaskNodeKey | null;
  expiresAt: number | null;
}

type MessageCardRow = CardRow & { askMessageId: MessageId; question: string; createdAt: number };

const independent = `json_valid(m.meta) AND json_type(m.meta, '$.gateRef') IS NULL
  AND json_type(m.meta, '$.blockerRef') IS NULL AND json_type(m.meta, '$.sandboxApprovalRef') IS NULL
  AND json_type(m.meta, '$.appApprovalRef') IS NULL`;

// ?1 PM, ?2 the PM's conversation, ?3 current time. Each branch keeps its rank in WAITING_CARD_ORIGINS.
// Older independent asks predate Router. Restrict that lookup to each PM session's indexed ask keys.
const candidates = `
  SELECT 0 AS rank, i.id AS id, i.ask_message_id AS message, NULL AS graph, NULL AS node, NULL AS expiry
    FROM router_items i LEFT JOIN messages m ON m.id = i.ask_message_id
   WHERE i.pm_id = ?1 AND i.kind = 'decision' AND i.status = 'pending' AND (i.ask_message_id IS NULL OR ${independent})
  UNION ALL
  SELECT 1, m.id, m.id, NULL, NULL, NULL
    FROM agent_sessions s CROSS JOIN messages m
   WHERE s.conversation_id = ?2 AND s.role = 'pm'
     AND m.dedupe_key >= 'ask:' || s.id || ':' AND m.dedupe_key < 'ask:' || s.id || ';'
     AND NOT EXISTS (SELECT 1 FROM router_items i WHERE i.ask_message_id = m.id)
     AND ${independent}
  UNION ALL
  SELECT 2, s.gate_ask_message_id, s.gate_ask_message_id, g.id, s.node_key, NULL
    FROM task_graphs g JOIN task_graph_steps s ON s.graph_id = g.id
    JOIN messages m ON m.id = s.gate_ask_message_id
   WHERE g.pm_id = ?1 AND g.status = 'active' AND json_valid(m.meta)
     AND json_extract(m.meta, '$.gateRef.graphId') = g.id AND json_extract(m.meta, '$.gateRef.nodeKey') = s.node_key
  UNION ALL
  SELECT 3, b.id, c.message_id, NULL, NULL, NULL
    FROM user_blocker_cards c JOIN user_blockers b ON b.id = c.blocker_id
   WHERE c.conversation_id = ?2 AND b.status = 'open'
     AND (EXISTS (
       SELECT 1 FROM user_blocker_workers bw JOIN workers w ON w.id = bw.worker_id
        WHERE bw.blocker_id = b.id AND w.pm_id = ?1 AND w.status = 'open'
     ) OR EXISTS (
       SELECT 1 FROM user_blocker_steps bs JOIN task_graph_steps s ON s.id = bs.step_id
         JOIN task_graphs g ON g.id = s.graph_id
        WHERE bs.blocker_id = b.id AND g.pm_id = ?1 AND g.status = 'active'
          AND s.status = 'waiting' AND s.waiting_for = 'user' AND s.skipped = 0
          AND (s.active_worker_id IS NULL OR EXISTS (
            SELECT 1 FROM workers w WHERE w.id = s.active_worker_id AND w.pm_id = g.pm_id AND w.status = 'open'
          ))
     ))
  UNION ALL
  SELECT 4, a.id, a.message_id, NULL, NULL, NULL
    FROM worker_sandbox_approvals a JOIN workers w ON w.id = a.worker_id
   WHERE a.pm_id = ?1 AND a.status = 'pending' AND w.status = 'open'
  UNION ALL
  SELECT 5, a.id, a.message_id, NULL, NULL, a.expires_at
    FROM worker_app_approvals a JOIN workers w ON w.id = a.worker_id
    JOIN worker_sandbox_approvals s ON s.id = a.sandbox_approval_id AND s.status = 'approved' AND s.decided_by = 'user'
   WHERE a.pm_id = ?1 AND a.status = 'pending' AND w.status = 'open' AND a.expires_at > ?3`;

const cardColumns = `cards.rank, cards.id, m.id AS askMessageId, substr(m.text, 1, ?4) AS question, m.created_at AS createdAt,
  cards.graph AS graphId, cards.node AS nodeKey, cards.expiry AS expiresAt`;

const stillAsking = `m.conversation_id = ?2 AND m.sender = 'agent' AND json_valid(m.meta)
  AND json_extract(m.meta, '$.blockerRef.blockerId') IS CASE cards.rank WHEN 3 THEN cards.id END
  AND json_type(m.meta, '$.needsUser') IS 'true' AND json_type(m.meta, '$.answered') IS NOT 'true'
  AND json_type(m.meta, '$.dismissed') IS NOT 'true' AND json_type(m.meta, '$.closed') IS NOT 'true'`;

const PENDING_SQL = `WITH cards AS (${candidates})
  SELECT ${cardColumns} FROM cards CROSS JOIN messages m ON m.id = cards.message WHERE ${stillAsking} LIMIT ?5`;

const WAITING_SQL = `WITH cards AS (${candidates})
  SELECT ${cardColumns} FROM cards LEFT JOIN messages m ON m.id = cards.message
   WHERE (cards.rank, cards.id) > (?5, ?6) AND (cards.message IS NULL OR (${stillAsking}))
   ORDER BY cards.rank, cards.id LIMIT ?7`;

function activeConversation({ db }: LedgerContext, pmId: PmId): number {
  const owner = db.get<{ id: number }>(`SELECT id FROM conversations WHERE kind = 'pm' AND pm_id = ?
    AND NOT EXISTS (SELECT 1 FROM pm_archives WHERE pm_id = ?)`, pmId, pmId);
  if (!owner) throw fail("not_found", "Active project manager not found");
  return owner.id;
}

function sourceOf(row: CardRow): Pick<PendingCard, "itemId" | "approvalId" | "gate" | "sandboxApprovalId" | "blockerId" | "expiresAt"> {
  switch (WAITING_CARD_ORIGINS[row.rank]!) {
    case "decision": return { itemId: row.id };
    case "legacy": return {};
    case "gate": return { gate: { graphId: row.graphId!, nodeKey: row.nodeKey! } };
    case "blocker": return { blockerId: row.id };
    case "sandbox": return { sandboxApprovalId: row.id, approvalId: row.id };
    case "app": return { approvalId: row.id, expiresAt: row.expiresAt! };
  }
}

export function pendingCardsOfPm(ctx: LedgerContext, pmId: PmId): PendingCard[] {
  const conversationId = activeConversation(ctx, pmId);
  const rows = ctx.db.all<MessageCardRow>(PENDING_SQL, pmId, conversationId, ctx.now(), WAITING_ASK_QUESTION_CHARS + 1, MAX_PENDING_CARDS_PER_PM + 1);
  if (rows.length > MAX_PENDING_CARDS_PER_PM) throw fail("conflict", "Too many pending cards");
  const cards = new Map<number, PendingCard>();
  for (const row of rows) {
    const { askMessageId, question, createdAt } = row;
    cards.set(askMessageId, { askMessageId, question, createdAt, origin: WAITING_CARD_ORIGINS[row.rank]!, ...sourceOf(row) });
  }
  return [...cards.values()];
}

interface ApprovalReaders {
  sandbox: { getById(id: number): SandboxApprovalRecord | null };
  app: { getById(id: number): AppApprovalRecord | null };
}

interface Position {
  seq: number;
  rank: number;
  id: number;
  /** Cards on earlier pages, so a runaway list stops at the same cap as the plain request. */
  sent: number;
}

const POSITION_RE = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/;
const clip = (text: string) => [...text].slice(0, WAITING_ASK_QUESTION_CHARS + 1).join("");

function waitingRow(ctx: LedgerContext, approvals: ApprovalReaders, row: CardRow): WaitingCardRow {
  const { id, askMessageId } = row;
  // Only decisions and approvals can outlive their message.
  const { askMessageId: messageId, question, createdAt } = row as MessageCardRow;
  const message = { askMessageId: messageId, question, createdAt };
  switch (WAITING_CARD_ORIGINS[row.rank]!) {
    case "decision": {
      if (askMessageId !== null) return { origin: "decision", itemId: id, ...message };
      const item = readRouterItem(ctx.db, id) as RouterDecisionItem;
      return { origin: "decision", itemId: id, askMessageId, question: clip(item.question), createdAt: item.createdAt, item };
    }
    case "legacy": return { origin: "legacy", ...message };
    case "gate": return { origin: "gate", ...message, gate: { graphId: row.graphId!, nodeKey: row.nodeKey! } };
    case "blocker": return { origin: "blocker", ...message, blockerId: id };
    case "sandbox": {
      const record = approvals.sandbox.getById(id)!;
      return {
        origin: "sandbox", approvalId: id, askMessageId, approval: sandboxApprovalSummary(record),
        question: row.question ?? clip(formatSandboxApprovalCardText(record)), createdAt: row.createdAt ?? record.createdAt,
      };
    }
    case "app": {
      const record = approvals.app.getById(id)!;
      return {
        origin: "app", approvalId: id, askMessageId, expiresAt: record.expiresAt, approval: appApprovalSummary(record),
        question: row.question ?? clip(formatAppApprovalCardText(record)), createdAt: row.createdAt ?? record.createdAt,
      };
    }
  }
}

/** The signing key lives as long as this ledger, so a restarted daemon rejects cursors from the previous one. */
export function createWaitingCards(ctx: LedgerContext, approvals: ApprovalReaders) {
  const secret = randomBytes(32);
  const sign = (pmId: PmId, body: string) => createHmac("sha256", secret).update(`${pmId}:${body}`).digest("base64url");

  function encode(pmId: PmId, at: Position): string {
    const body = `${at.seq}.${at.rank}.${at.id}.${at.sent}`;
    return `${body}.${sign(pmId, body)}`;
  }

  function decode(pmId: PmId, cursor: string): Position {
    const cut = cursor.lastIndexOf(".");
    const body = cursor.slice(0, Math.max(cut, 0));
    const actual = Buffer.from(cursor.slice(cut + 1));
    const expected = Buffer.from(sign(pmId, body));
    const match = POSITION_RE.exec(body);
    if (cursor.length > WAITING_CARDS_CURSOR_MAX || match === null || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw fail("invalid", "Invalid waiting-cards cursor. Start again from the first page");
    }
    const [seq, rank, id, sent] = match.slice(1).map(Number) as [number, number, number, number];
    return { seq, rank, id, sent };
  }

  return (pmId: PmId, cursor: string | null): WaitingCardsPage => {
    const conversationId = activeConversation(ctx, pmId);
    const from = cursor === null ? { seq: ctx.log.seq, rank: 0, id: 0, sent: 0 } : decode(pmId, cursor);
    if (from.sent >= MAX_PENDING_CARDS_PER_PM) throw fail("conflict", "Too many pending cards");
    const serverNow = ctx.now();
    const take = Math.min(WAITING_CARDS_PAGE_SIZE, MAX_PENDING_CARDS_PER_PM - from.sent);
    const rows = ctx.db.all<CardRow>(WAITING_SQL, pmId, conversationId, serverNow, WAITING_ASK_QUESTION_CHARS + 1, from.rank, from.id, take + 1);
    const cards = takeWithinBytes(rows.slice(0, take).map(row => waitingRow(ctx, approvals, row)), WAITING_CARDS_PAGE_BYTES - WAITING_CARDS_CURSOR_MAX * 2);
    const last = cards.length < rows.length ? rows[cards.length - 1]! : null;
    return {
      cards, seq: from.seq, serverNow,
      next: last && encode(pmId, { seq: from.seq, rank: last.rank, id: last.id, sent: from.sent + cards.length }),
    };
  };
}
