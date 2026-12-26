CREATE TABLE IF NOT EXISTS trigger_create_requests (
  pm_id INTEGER NOT NULL REFERENCES pms(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  trigger_id INTEGER PRIMARY KEY,
  removed_at INTEGER,
  UNIQUE (pm_id, client_id)
) STRICT;

CREATE INDEX IF NOT EXISTS trigger_create_removed ON trigger_create_requests(removed_at) WHERE removed_at IS NOT NULL;
