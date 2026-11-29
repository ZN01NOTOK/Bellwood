-- Per-vendor driver health tracking: key health rows on (module, vendor)
-- where non-driver modules use '' and driver rows store the failing vendor id.
-- Drop pre-migration unattributed driver rows so upgraded daemons start clean.
CREATE TABLE health_v2 (
  module               TEXT    NOT NULL,
  vendor               TEXT    NOT NULL DEFAULT '',
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (module, vendor)
) STRICT;

INSERT INTO health_v2 (module, vendor, consecutive_failures, last_error, updated_at)
SELECT module, '', consecutive_failures, last_error, updated_at
FROM health
WHERE module != 'driver';

DROP TABLE health;
ALTER TABLE health_v2 RENAME TO health;
