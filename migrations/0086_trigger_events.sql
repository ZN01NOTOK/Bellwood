CREATE TABLE IF NOT EXISTS trigger_events (
  trigger_id INTEGER PRIMARY KEY REFERENCES triggers(id) ON DELETE CASCADE,
  version    INTEGER NOT NULL DEFAULT 1 CHECK (version = 1),
  check_failures INTEGER NOT NULL DEFAULT 0 CHECK (check_failures >= 0),
  event_json TEXT NOT NULL CHECK (json_valid(event_json) AND json_type(event_json, '$.kind') IS 'text')
) STRICT;

CREATE TABLE IF NOT EXISTS trigger_event_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_id INTEGER NOT NULL REFERENCES trigger_events(trigger_id) ON DELETE CASCADE,
  revision   INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  source_id  TEXT NOT NULL,
  status     TEXT NOT NULL,
  fired_at   INTEGER NOT NULL,
  purge_at   INTEGER NOT NULL,
  counted_at INTEGER,
  wake       INTEGER NOT NULL CHECK (wake IN (0, 1)),
  detail     TEXT CHECK (detail IS NULL OR json_valid(detail)),
  UNIQUE (trigger_id, revision, kind, source_id)
) STRICT;

CREATE INDEX IF NOT EXISTS trigger_event_runs_recent ON trigger_event_runs(trigger_id, id);
CREATE INDEX IF NOT EXISTS trigger_event_runs_counted ON trigger_event_runs(trigger_id, counted_at) WHERE counted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS trigger_event_runs_age ON trigger_event_runs(trigger_id, purge_at);
CREATE INDEX IF NOT EXISTS trigger_event_runs_due ON trigger_event_runs(purge_at);
CREATE INDEX IF NOT EXISTS trigger_event_runs_checking ON trigger_event_runs(id) WHERE status='checking' AND wake=1;

CREATE TABLE IF NOT EXISTS trigger_event_wakes (
  message_id INTEGER PRIMARY KEY,
  pm_id      INTEGER NOT NULL REFERENCES pms(id) ON DELETE CASCADE,
  counted_at INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS trigger_event_wakes_owner ON trigger_event_wakes(pm_id, counted_at);
CREATE INDEX IF NOT EXISTS trigger_event_wakes_age ON trigger_event_wakes(counted_at);
