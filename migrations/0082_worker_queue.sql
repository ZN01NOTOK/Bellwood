CREATE TABLE IF NOT EXISTS worker_queue_entries (
  worker_id INTEGER PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL,
  pm_id INTEGER NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 32),
  pending_start TEXT CHECK (pending_start IS NULL OR json_valid(pending_start))
) STRICT;

CREATE INDEX IF NOT EXISTS worker_queue_entries_scope ON worker_queue_entries (project_id, pm_id, name, worker_id);
