CREATE TABLE IF NOT EXISTS worker_roles (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES projects (id),
  name        TEXT    NOT NULL,
  summary     TEXT    NOT NULL,
  memory      TEXT    NOT NULL DEFAULT '',
  revision    INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS worker_roles_active_name
  ON worker_roles (project_id, name) WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS worker_roles_project
  ON worker_roles (project_id);

CREATE TABLE IF NOT EXISTS worker_role_changes (
  id             INTEGER PRIMARY KEY,
  role_id        INTEGER NOT NULL REFERENCES worker_roles (id),
  revision       INTEGER NOT NULL,
  actor          TEXT    NOT NULL CHECK (actor IN ('user', 'pm', 'file')),
  session_id     INTEGER,
  text_before    TEXT    NOT NULL,
  text_after     TEXT    NOT NULL,
  summary_before TEXT    NOT NULL,
  summary_after  TEXT    NOT NULL,
  reason         TEXT,
  created_at     INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS worker_role_changes_role_rev
  ON worker_role_changes (role_id, revision);

CREATE TABLE IF NOT EXISTS worker_role_assignments (
  worker_id     INTEGER PRIMARY KEY REFERENCES workers (id) ON DELETE CASCADE,
  role_id       INTEGER NOT NULL REFERENCES worker_roles (id),
  role_revision INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS worker_role_assignments_role
  ON worker_role_assignments (role_id);

CREATE TABLE IF NOT EXISTS task_graph_step_roles (
  step_id INTEGER PRIMARY KEY REFERENCES task_graph_steps (id) ON DELETE CASCADE,
  role    TEXT    NOT NULL
) STRICT;
