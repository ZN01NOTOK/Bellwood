CREATE TABLE IF NOT EXISTS worker_review_requests (
  worker_id INTEGER PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
  preflight_json TEXT NOT NULL CHECK (json_valid(preflight_json)),
  checkout_identity TEXT,
  start_snapshot_json TEXT CHECK (start_snapshot_json IS NULL OR (checkout_identity IS NOT NULL AND json_valid(start_snapshot_json))),
  failure_reason TEXT CHECK (failure_reason IS NULL OR start_snapshot_json IS NULL)
) STRICT;
