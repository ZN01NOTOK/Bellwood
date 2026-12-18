CREATE TABLE IF NOT EXISTS worker_group_labels (
  worker_id INTEGER PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
  worker_group TEXT NOT NULL
) STRICT;
