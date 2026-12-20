CREATE TABLE IF NOT EXISTS task_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pm_id INTEGER NOT NULL REFERENCES pms(id) ON DELETE CASCADE,
  name TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS task_groups_pm ON task_groups(pm_id, id);

CREATE TABLE IF NOT EXISTS task_group_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL REFERENCES task_groups(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('joined','left','renamed','report','ended')),
  at INTEGER NOT NULL,
  worker_id INTEGER REFERENCES workers(id) ON DELETE CASCADE,
  left_id INTEGER,
  other_group_id INTEGER,
  previous_name TEXT,
  name TEXT,
  legacy_label TEXT,
  message_id INTEGER,
  CHECK ((worker_id IS NULL) = (kind = 'renamed')),
  CHECK (kind != 'renamed' OR (previous_name IS NOT NULL AND name IS NOT NULL AND name != previous_name)),
  CHECK (kind != 'report' OR message_id IS NOT NULL),
  CHECK (left_id IS NULL OR (kind = 'joined' AND left_id > id))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS task_group_current ON task_group_events(worker_id)
  WHERE kind = 'joined' AND left_id IS NULL;
CREATE INDEX IF NOT EXISTS task_group_members ON task_group_events(group_id, worker_id, id)
  WHERE kind = 'joined';
CREATE INDEX IF NOT EXISTS task_group_history ON task_group_events(group_id, id);
CREATE INDEX IF NOT EXISTS task_group_recent_join ON task_group_events(group_id, id) WHERE kind = 'joined';
CREATE INDEX IF NOT EXISTS task_group_names ON task_group_events(group_id, id)
  WHERE kind = 'renamed';
CREATE INDEX IF NOT EXISTS task_group_worker ON task_group_events(worker_id);
CREATE INDEX IF NOT EXISTS task_group_reports ON messages(worker_id, id)
  WHERE kind = 'worker' AND json_valid(meta) AND json_extract(meta, '$.event') = 'report';

CREATE TABLE IF NOT EXISTS task_group_requests (
  pm_id INTEGER NOT NULL REFERENCES pms(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  group_id INTEGER NOT NULL REFERENCES task_groups(id) ON DELETE CASCADE,
  worker_id INTEGER REFERENCES workers(id) ON DELETE CASCADE,
  PRIMARY KEY (pm_id, request_id)
) STRICT;
CREATE INDEX IF NOT EXISTS task_group_requests_group ON task_group_requests(group_id);
CREATE INDEX IF NOT EXISTS task_group_requests_worker ON task_group_requests(worker_id);

CREATE UNIQUE INDEX IF NOT EXISTS task_group_report_once ON task_group_events(message_id) WHERE kind = 'report';
CREATE INDEX IF NOT EXISTS task_group_report_by_member ON task_group_events(group_id, worker_id, id) WHERE kind = 'report';
CREATE UNIQUE INDEX IF NOT EXISTS task_group_end_once ON task_group_events(worker_id) WHERE kind = 'ended';
CREATE INDEX IF NOT EXISTS task_group_section ON task_group_events(group_id,id) WHERE kind IN ('joined','left','ended');
CREATE INDEX IF NOT EXISTS task_group_open ON task_group_events(group_id,worker_id) WHERE kind='joined' AND left_id IS NULL;

CREATE TABLE IF NOT EXISTS graph_worker_evidence (
  worker_id INTEGER PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE
) STRICT;
INSERT OR IGNORE INTO graph_worker_evidence(worker_id)
SELECT w.id FROM task_graph_steps s JOIN workers w ON w.id=s.active_worker_id
UNION ALL
SELECT w.id FROM task_graph_steps s, json_each(CASE WHEN json_valid(s.worker_ids_json) THEN s.worker_ids_json ELSE '[]' END) j
JOIN workers w ON w.id=j.value
UNION ALL
SELECT worker_id FROM worker_sandbox_approvals WHERE step_id IS NOT NULL
UNION ALL
SELECT w.id FROM actions a JOIN workers w ON w.id=json_extract(CASE WHEN json_valid(a.params) THEN a.params END,'$.workerId')
WHERE a.type IN ('review.verify','worktree.sync')
UNION ALL
SELECT w.id FROM messages m JOIN workers w ON w.id=m.worker_id
WHERE m.sender='system' AND m.kind='worker' AND m.conversation_id=w.pm_conversation_id
  AND json_valid(m.meta) AND json_extract(m.meta,'$.event')='report' AND json_type(m.meta,'$.completedStep')='true'
UNION ALL
SELECT w.id FROM messages m JOIN workers w ON w.id=m.worker_id
WHERE m.sender='pm' AND m.kind='text' AND m.conversation_id=w.worker_conversation_id AND (
  m.dedupe_key GLOB 'pm:worker:' || w.id || ':gate-decide:[1-9]*:*:*'
  OR (m.dedupe_key='pm:worker:' || w.id || ':task' AND json_valid(m.meta) AND json_type(m.meta,'$.navEnriched')='true')
);
