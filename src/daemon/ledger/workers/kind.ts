import type { AgentSessionRow, SessionId, WorkerId, WorkerKind } from "../../../shared/domain.ts";
import { CODE_TRIGGER_PREFIX, type Db } from "../../store/index.ts";

/** Refuses attaching side-chat metadata to task Workers and forbids mutating workers.kind after insert. */
export function installWorkerKindGuards(db: Db): void {
  db.exec(`DROP TRIGGER IF EXISTS ${CODE_TRIGGER_PREFIX}worker_side_chats_kind_guard;
CREATE TRIGGER ${CODE_TRIGGER_PREFIX}worker_side_chats_kind_guard
BEFORE INSERT ON worker_side_chats
WHEN (SELECT kind FROM workers WHERE id = NEW.worker_id) IS NOT 'side_chat'
BEGIN
  SELECT RAISE(ABORT, 'worker_side_chats requires workers.kind = side_chat');
END;
DROP TRIGGER IF EXISTS ${CODE_TRIGGER_PREFIX}worker_side_chats_kind_update_guard;
CREATE TRIGGER ${CODE_TRIGGER_PREFIX}worker_side_chats_kind_update_guard
BEFORE UPDATE OF worker_id ON worker_side_chats
WHEN (SELECT kind FROM workers WHERE id = NEW.worker_id) IS NOT 'side_chat'
BEGIN
  SELECT RAISE(ABORT, 'worker_side_chats requires workers.kind = side_chat');
END;
DROP TRIGGER IF EXISTS ${CODE_TRIGGER_PREFIX}workers_kind_immutable;
CREATE TRIGGER ${CODE_TRIGGER_PREFIX}workers_kind_immutable
BEFORE UPDATE OF kind ON workers
WHEN OLD.kind <> NEW.kind
BEGIN
  SELECT RAISE(ABORT, 'workers.kind is immutable');
END;`);
}

export function isSideChatWorkerRow(db: Db, workerId: WorkerId): boolean {
  return !!db.get("SELECT 1 FROM workers WHERE id = ? AND kind = 'side_chat'", workerId);
}

export function sideChatKindOfSession(db: Db, sessionId: SessionId): WorkerKind {
  const row = db.get<{ kind: string }>("SELECT w.kind FROM agent_sessions a JOIN workers w ON w.id = a.worker_id WHERE a.id = ?", sessionId);
  return row?.kind === "side_chat" ? "side_chat" : "task";
}

export function resumesAfterShutdown(db: Db, session: AgentSessionRow, sender: string): boolean {
  return session.role === "worker" && session.workerId !== null ? !isSideChatWorkerRow(db, session.workerId) : sender === "system";
}
