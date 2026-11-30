-- 0063_worker_side_chats: 1:1 side-chat metadata and idempotent return receipts extending workers.

CREATE TABLE IF NOT EXISTS worker_side_chats (
  worker_id           INTEGER PRIMARY KEY REFERENCES workers (id) ON DELETE CASCADE,
  pm_id               INTEGER NOT NULL REFERENCES pms (id) ON DELETE CASCADE,
  client_id           TEXT    NOT NULL,
  source_session_id   INTEGER REFERENCES agent_sessions (id),
  fork_cut_message_id INTEGER NOT NULL DEFAULT 0,
  returned_at         INTEGER,
  return_message_id   INTEGER REFERENCES messages (id),
  created_at          INTEGER NOT NULL,
  UNIQUE (pm_id, client_id)
) STRICT;

CREATE TABLE IF NOT EXISTS worker_side_chat_returns (
  id                 INTEGER PRIMARY KEY,
  worker_id          INTEGER NOT NULL REFERENCES worker_side_chats (worker_id) ON DELETE CASCADE,
  client_id          TEXT    NOT NULL,
  through_message_id INTEGER NOT NULL DEFAULT 0,
  summary            TEXT    NOT NULL,
  pm_message_id      INTEGER NOT NULL REFERENCES messages (id),
  created_at         INTEGER NOT NULL,
  UNIQUE (worker_id, client_id)
) STRICT;

CREATE INDEX IF NOT EXISTS worker_side_chats_returned ON worker_side_chats (returned_at);
CREATE INDEX IF NOT EXISTS worker_side_chat_returns_worker ON worker_side_chat_returns (worker_id, id DESC);
