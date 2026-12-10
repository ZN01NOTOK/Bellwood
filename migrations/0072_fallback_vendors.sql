-- 0072_fallback_vendors: global default and per-PM automatic fallback vendor overrides.
-- Side tables like 0049 pm_pins so CREATE TABLE IF NOT EXISTS reruns safely and pms is never rebuilt.
CREATE TABLE IF NOT EXISTS fallback_default (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  vendor     TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS pm_fallbacks (
  pm_id      INTEGER PRIMARY KEY REFERENCES pms (id) ON DELETE CASCADE,
  vendor     TEXT,
  updated_at INTEGER NOT NULL
) STRICT;
