CREATE TABLE IF NOT EXISTS vendor_sync_choices (
  kind       TEXT NOT NULL CHECK (kind IN ('mcp', 'skill')),
  key        TEXT NOT NULL,
  choice     TEXT NOT NULL CHECK (choice IN ('sync', 'skip')),
  bound_to   TEXT CHECK (bound_to IS NULL OR json_valid(bound_to)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, key)
) STRICT;
