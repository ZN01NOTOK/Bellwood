import type { AgentSessionRow } from "../../shared/domain.ts";
import { feishuDeliveryOriginOf, feishuGuestMay, feishuOriginOf } from "../../shared/feishu.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";

export const SEARCH_OWNER_REQUIRED = "--search 需要主人从可信入口单独确认，请在仅含主人输入的新轮次重新派工。";

export function ownerInput(raw: string | null) {
  if (raw === null) return true;
  let meta;
  try { meta = JSON.parse(raw); } catch { return false; }
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || meta.rewound || meta.event) return false;
  if (!Object.hasOwn(meta, "origin")) return true;
  const legacy = meta.origin?.guestTier === undefined;
  const origin = legacy ? feishuOriginOf({ meta }) : feishuDeliveryOriginOf({ meta });
  // Display parsing drops malformed context lines. A grant needs provenance for every original line.
  if (origin?.role !== "owner" || origin.context.length !== meta.origin.context.length ||
      origin.context.some(line => line.role !== "owner")) return false;
  // Pending files can outlive their context lines and no longer carry individual senders.
  if (meta.attachments?.length) return !legacy && !feishuGuestMay(origin.guestTier, "send_files");
  return true;
}

export function assertOwnerTurn(db: Db, caller: AgentSessionRow, turnId?: number) {
  const inputs = caller.role === "pm" && Number.isSafeInteger(turnId) && turnId && db.all<{ opening: number; valid: number; meta: string | null }>(
    `SELECT i.role='opening' opening, m.meta,
       i.taken_at IS NOT NULL AND i.outcome IS NULL AND m.sender='user' AND m.kind='text'
       AND m.session_id=t.session_id AND m.conversation_id=t.conversation_id AND m.status='processing'
       AND m.worker_id IS NULL AND (m.meta IS NULL OR json_valid(m.meta)) valid
     FROM turns t JOIN turn_inputs i ON i.turn_id=t.id LEFT JOIN messages m ON m.id=i.message_id
     WHERE t.id=? AND t.session_id=? AND t.conversation_id=? AND t.status='running'
       AND t.cause='input' AND t.stop_source IS NULL`, turnId, caller.id, caller.conversationId);
  if (!inputs || !inputs.some(i => i.opening) || !inputs.every(i => i.valid && ownerInput(i.meta))) {
    throw fail("forbidden", SEARCH_OWNER_REQUIRED);
  }
}
