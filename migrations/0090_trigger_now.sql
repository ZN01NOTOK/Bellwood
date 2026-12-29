CREATE TABLE IF NOT EXISTS trigger_now (
  trigger_id INTEGER PRIMARY KEY REFERENCES triggers(id) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS messages_queued_session ON messages(session_id, id) WHERE status = 'queued';
