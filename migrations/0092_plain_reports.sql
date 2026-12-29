CREATE TABLE IF NOT EXISTS report_rule_upgrades (
  trigger_id INTEGER PRIMARY KEY REFERENCES trigger_events(trigger_id) ON DELETE CASCADE,
  pending INTEGER NOT NULL CHECK (pending IN (0, 1))
) STRICT;
