import type { AgentSessionRow } from "../../shared/domain.ts";
import { feishuOriginOf } from "../../shared/feishu.ts";
import type { Db } from "../store/index.ts";
import { fail } from "./context.ts";

function ownerInput(raw: string | null) {
  if (raw === null) return true;
  const meta = JSON.parse(raw);
  return meta && typeof meta === "object" && !Array.isArray(meta) && !meta.rewound &&
    !meta.event && (!Object.hasOwn(meta, "origin") || feishuOriginOf({ meta })?.role === "owner");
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
    throw fail("forbidden", "--search 仅限主人发起且所有输入均来自主人的当前项目经理轮次");
  }
}
