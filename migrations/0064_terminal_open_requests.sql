CREATE TABLE IF NOT EXISTS terminal_open_requests (
  pm_id       INTEGER NOT NULL REFERENCES pms (id) ON DELETE CASCADE,
  client_id   TEXT NOT NULL,
  terminal_id TEXT NOT NULL,
  expires_at  INTEGER,
  PRIMARY KEY (pm_id, client_id)
) STRICT;

CREATE INDEX IF NOT EXISTS terminal_open_requests_by_terminal ON terminal_open_requests (terminal_id);
CREATE INDEX IF NOT EXISTS terminal_open_requests_by_expiry ON terminal_open_requests (expires_at);
