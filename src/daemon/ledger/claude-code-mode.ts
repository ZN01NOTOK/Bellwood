import { systemMessageDedupeKey, type AgentSessionRow } from "../../shared/domain.ts";
import { canRequestClaudeCodeMode } from "../../vendors/registry.ts";
import type { Db } from "../store/index.ts";

export function requestedCodeMode(db: Db, session: AgentSessionRow): boolean {
  if (session.role !== "pm" || session.conversationId === null || !canRequestClaudeCodeMode(session.vendor)) return false;
  const key = systemMessageDedupeKey(session.conversationId, { event: "claude.code_mode_requested", sessionId: session.id });
  return db.get("SELECT 1 FROM messages WHERE dedupe_key = ? AND sender = 'system' AND conversation_id = ?", key, session.conversationId) !== undefined;
}
