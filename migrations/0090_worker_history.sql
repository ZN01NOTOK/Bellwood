CREATE TABLE IF NOT EXISTS worker_history (
  worker_id INTEGER PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
  policy TEXT NOT NULL CHECK (policy = 'blind' OR json_valid(policy)),
  granted_by INTEGER NOT NULL,
  granted_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS messages_history_cards ON messages(conversation_id, id)
  WHERE sender='agent' AND kind='text' AND json_valid(meta) AND json_extract(meta,'$.needsUser')=1;

CREATE INDEX IF NOT EXISTS workers_history_tasks ON workers(pm_id, project_id, pm_conversation_id, id)
  WHERE kind='task';

CREATE INDEX IF NOT EXISTS messages_history_reports ON messages(conversation_id, id)
  WHERE kind='worker' AND json_valid(meta) AND json_extract(meta,'$.event')='report';
