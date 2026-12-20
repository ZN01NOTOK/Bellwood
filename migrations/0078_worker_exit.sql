CREATE TABLE IF NOT EXISTS worker_executions (
  worker_id INTEGER PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
  session_id INTEGER NOT NULL REFERENCES agent_sessions(id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  workspace_revision INTEGER CHECK (workspace_revision > 0),
  execution_id TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('open','draining','sealed')),
  fence TEXT NOT NULL,
  registered INTEGER NOT NULL DEFAULT 0 CHECK (registered >= 0),
  settled INTEGER NOT NULL DEFAULT 0 CHECK (settled BETWEEN 0 AND registered),
  CHECK (phase != 'sealed' OR settled = registered)
) STRICT;

CREATE INDEX IF NOT EXISTS worker_executions_by_session ON worker_executions(session_id);

CREATE TABLE IF NOT EXISTS worker_pending_launches (
  launch_id TEXT PRIMARY KEY,
  execution_id TEXT NOT NULL REFERENCES worker_executions(execution_id),
  lost INTEGER NOT NULL DEFAULT 0 CHECK (lost IN (0,1))
) STRICT;

CREATE INDEX IF NOT EXISTS worker_launches_by_execution ON worker_pending_launches(execution_id, lost);

CREATE TABLE IF NOT EXISTS worker_launch_guards (
  worker_id INTEGER PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
  unavailable INTEGER NOT NULL DEFAULT 0 CHECK (unavailable IN (0,1))
) STRICT;
