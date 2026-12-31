-- A row lets this one Worker publish designs, across restarts and resumes. No row means it cannot.
CREATE TABLE IF NOT EXISTS worker_design_grants (
  worker_id INTEGER PRIMARY KEY REFERENCES workers (id) ON DELETE CASCADE
) STRICT;
