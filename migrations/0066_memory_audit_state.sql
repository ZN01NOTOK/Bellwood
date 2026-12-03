CREATE TABLE IF NOT EXISTS memory_audit_state (
  owner_key           TEXT    PRIMARY KEY CHECK (owner_key GLOB 'pm:[0-9]*' OR owner_key GLOB 'role:[0-9]*'),
  pm_id               INTEGER NOT NULL REFERENCES pms (id),
  digest              TEXT    NOT NULL,
  finding_count       INTEGER NOT NULL CHECK (finding_count > 0),
  first_seen_at       INTEGER NOT NULL,
  notified_at         INTEGER,
  notified_message_id INTEGER,
  updated_at          INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS memory_audit_state_pm ON memory_audit_state (pm_id);
