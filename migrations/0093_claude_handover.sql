CREATE TABLE IF NOT EXISTS claude_handover_setting (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tokens INTEGER NOT NULL CHECK (tokens > 0),
  updated_at INTEGER NOT NULL
) STRICT;
