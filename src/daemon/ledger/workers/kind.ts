import type { AgentSessionRow, SessionId, WorkerId, WorkerKind } from "../../../shared/domain.ts";
import type { Db } from "../../store/index.ts";

export function isSideChatWorkerRow(db: Db, workerId: WorkerId): boolean {
  return !!db.get("SELECT 1 FROM worker_side_chats WHERE worker_id = ?", workerId);
}

export function sideChatKindOfSession(db: Db, sessionId: SessionId): WorkerKind {
  return db.get("SELECT 1 FROM agent_sessions a JOIN worker_side_chats s ON s.worker_id = a.worker_id WHERE a.id = ?", sessionId) ? "side_chat" : "task";
}

export function resumesAfterShutdown(db: Db, session: AgentSessionRow, sender: string): boolean {
  return session.role === "worker" && session.workerId !== null ? !isSideChatWorkerRow(db, session.workerId) : sender === "system";
}
