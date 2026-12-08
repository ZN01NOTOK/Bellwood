-- 0070_turn_tool_target: record normalized workspace-relative file target on read/edit turn_tools rows for handoff navigation.
-- Rebuild turn_tools with NATURAL LEFT JOIN so rerunning after a user_version rollback stays idempotent and preserves existing targets.
CREATE TABLE turn_tools_new (
  turn_id     INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  tool_use_id TEXT    NOT NULL,
  name        TEXT    NOT NULL,
  summary     TEXT,
  target      TEXT,
  status      TEXT    NOT NULL CHECK (status IN ('pending', 'running', 'done', 'unconfirmed')),
  recorded_at INTEGER NOT NULL,
  started_at  INTEGER,
  ended_at    INTEGER,
  PRIMARY KEY (turn_id, tool_use_id)
) STRICT;

INSERT INTO turn_tools_new (
  turn_id, tool_use_id, name, summary, target, status, recorded_at, started_at, ended_at
)
SELECT
  turn_id, tool_use_id, name, summary, target, status, recorded_at, started_at, ended_at
FROM turn_tools NATURAL LEFT JOIN (SELECT NULL AS target)
ORDER BY turn_tools.rowid;

DROP TABLE turn_tools;
ALTER TABLE turn_tools_new RENAME TO turn_tools;

CREATE INDEX IF NOT EXISTS idx_turn_tools_open ON turn_tools(turn_id) WHERE status IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS idx_turn_tools_tool_use ON turn_tools(tool_use_id, turn_id);
