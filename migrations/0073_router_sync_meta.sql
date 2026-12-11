CREATE TABLE IF NOT EXISTS router_sync_meta (
  domain TEXT PRIMARY KEY CHECK (domain IN ('settings', 'capabilities')),
  rev INTEGER NOT NULL DEFAULT 0,
  writer TEXT NOT NULL DEFAULT ''
) STRICT;
