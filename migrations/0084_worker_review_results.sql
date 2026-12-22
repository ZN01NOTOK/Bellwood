CREATE TABLE IF NOT EXISTS worker_review_results (
  pm_message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  worker_id INTEGER NOT NULL REFERENCES worker_review_requests(worker_id) ON DELETE CASCADE,
  report_message_id INTEGER,
  turn_message_id INTEGER NOT NULL,
  turn_id INTEGER,
  session_id INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  input_revision INTEGER NOT NULL,
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  UNIQUE(worker_id, report_message_id),
  UNIQUE(worker_id, turn_message_id)
) STRICT;

CREATE INDEX IF NOT EXISTS worker_review_results_history ON worker_review_results(worker_id, pm_message_id);
