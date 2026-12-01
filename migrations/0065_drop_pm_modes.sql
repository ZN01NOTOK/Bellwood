-- PM modes are gone: rebuild pms and persona_changes without mode, mode_before, and mode_after.
-- Every row and id is kept; column order otherwise matches the previous tables.
CREATE TABLE pms_v2 (
  id                INTEGER PRIMARY KEY,
  name              TEXT    NOT NULL UNIQUE,
  avatar_file       TEXT,
  default_model     TEXT,
  persona_file      TEXT,
  persona           TEXT,
  persona_file_hash TEXT,
  created_at        INTEGER NOT NULL,
  vendor            TEXT    NOT NULL DEFAULT 'claude',
  effort            TEXT
) STRICT;

INSERT INTO pms_v2 (id, name, avatar_file, default_model, persona_file, persona, persona_file_hash, created_at, vendor, effort)
SELECT id, name, avatar_file, default_model, persona_file, persona, persona_file_hash, created_at, vendor, effort
FROM pms;

DROP TABLE pms;
ALTER TABLE pms_v2 RENAME TO pms;

CREATE TABLE persona_changes_v2 (
  id            INTEGER PRIMARY KEY,
  pm_id         INTEGER NOT NULL REFERENCES pms (id),
  actor         TEXT    NOT NULL,
  session_id    INTEGER REFERENCES agent_sessions (id),
  text_before   TEXT    NOT NULL,
  text_after    TEXT    NOT NULL,
  reason        TEXT,
  revert_of     INTEGER REFERENCES persona_changes (id),
  created_at    INTEGER NOT NULL,
  vendor_before TEXT    NOT NULL DEFAULT 'claude',
  vendor_after  TEXT    NOT NULL DEFAULT 'claude',
  model_before  TEXT,
  model_after   TEXT,
  effort_before TEXT,
  effort_after  TEXT
) STRICT;

INSERT INTO persona_changes_v2 (id, pm_id, actor, session_id, text_before, text_after, reason, revert_of, created_at,
                                vendor_before, vendor_after, model_before, model_after, effort_before, effort_after)
SELECT id, pm_id, actor, session_id, text_before, text_after, reason, revert_of, created_at,
       vendor_before, vendor_after, model_before, model_after, effort_before, effort_after
FROM persona_changes;

DROP TABLE persona_changes;
ALTER TABLE persona_changes_v2 RENAME TO persona_changes;
CREATE INDEX persona_changes_pm ON persona_changes (pm_id, id);
