CREATE TABLE IF NOT EXISTS triggers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  pm_id           INTEGER NOT NULL REFERENCES pms(id) ON DELETE CASCADE,
  revision        INTEGER NOT NULL DEFAULT 1,
  name            TEXT    NOT NULL,
  command         TEXT    NOT NULL,
  body            TEXT    NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  status          TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'expired', 'failed', 'closed')),
  once            INTEGER NOT NULL DEFAULT 0 CHECK (once IN (0, 1)),
  max_per_hour    INTEGER NOT NULL DEFAULT 12 CHECK (max_per_hour BETWEEN 1 AND 60),
  expires_at      INTEGER,
  next_fire_at    INTEGER,
  last_fire_at    INTEGER,
  last_status     TEXT    CHECK (last_status IN ('sent', 'skipped', 'failed')),
  last_error      TEXT,
  last_message_id INTEGER,
  graph_id        INTEGER REFERENCES task_graphs(id) ON DELETE SET NULL,
  worker_id       INTEGER REFERENCES workers(id) ON DELETE SET NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  CHECK (enabled = 0 OR status = 'active'),
  CHECK (graph_id IS NULL OR worker_id IS NULL)
) STRICT;

CREATE INDEX IF NOT EXISTS triggers_pm ON triggers(pm_id, id);

-- On a rerun the two old tables are already gone; empty stand-ins let every statement below run and change nothing.
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY, pm_id INTEGER, name TEXT, kind TEXT, at_time TEXT, every_minutes INTEGER, prompt TEXT, enabled INTEGER,
  next_run_at INTEGER, last_run_at INTEGER, last_status TEXT, last_error TEXT, last_message_id INTEGER, created_at INTEGER, updated_at INTEGER
) STRICT;
CREATE TABLE IF NOT EXISTS pm_watches (
  id INTEGER PRIMARY KEY, pm_id INTEGER, kind TEXT, command TEXT, every_ms INTEGER, body TEXT, graph_id INTEGER, worker_id INTEGER,
  status TEXT, deadline_at INTEGER, closed_at INTEGER, created_at INTEGER
) STRICT;

-- Carry the id counter over, so a new trigger never takes the number, and with it the run history, of a deleted schedule.
INSERT INTO sqlite_sequence (name, seq)
SELECT 'triggers', seq FROM sqlite_sequence WHERE name = 'schedules' AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'triggers');

INSERT INTO triggers (
  id, pm_id, name, command, body, enabled, next_fire_at, last_fire_at, last_status, last_error, last_message_id, created_at, updated_at
)
SELECT id, pm_id, name,
       CASE kind WHEN 'daily' THEN 'hub clock --daily ' || at_time ELSE 'hub clock --every ' || every_minutes || 'm' END,
       prompt, enabled, next_run_at, last_run_at, last_status, last_error, last_message_id, created_at, updated_at
  FROM schedules ORDER BY id;

-- A watch judged the exit code and a one-time trigger ends on the first stdout line, so the old command writes to stderr.
INSERT INTO triggers (
  pm_id, name, command, body, enabled, once, expires_at, next_fire_at, graph_id, worker_id, created_at, updated_at
)
SELECT w.pm_id, '原 watch #' || w.id,
       CASE w.kind
         WHEN 'timer' THEN 'hub clock --after ' || min(86400, max(1, (w.deadline_at - w.created_at) / 1000)) || 's'
         WHEN 'once' THEN '(' || char(10) || w.command || char(10) || ') 1>&2'
         ELSE 'until (' || char(10) || w.command || char(10) || ') 1>&2; do sleep ' || max(1, (coalesce(w.every_ms, 60000) + 999) / 1000) || '; done'
       END,
       w.body,
       NOT EXISTS (SELECT 1 FROM pm_archives a WHERE a.pm_id = w.pm_id),
       1,
       CASE WHEN w.kind <> 'timer' THEN w.deadline_at END,
       CASE WHEN w.kind = 'timer' THEN w.deadline_at END,
       w.graph_id, CASE WHEN w.graph_id IS NULL THEN w.worker_id END, w.created_at, w.created_at
  FROM pm_watches w WHERE w.status = 'watching' ORDER BY w.id;

-- dedupe_key keeps its old schedule.run prefix; run history looks up both spellings.
UPDATE messages
   SET meta = CASE json_extract(meta, '$.event')
         WHEN 'schedule.run' THEN json_set(
           json_remove(meta, '$.scheduleId', '$.scheduledAt'), '$.event', 'trigger.fire',
           '$.triggerId', json_extract(meta, '$.scheduleId'), '$.firedAt', json_extract(meta, '$.scheduledAt'))
         ELSE json_set(
           json_remove(meta, '$.scheduleId'), '$.event', replace(json_extract(meta, '$.event'), 'schedule.', 'trigger.'),
           '$.triggerId', json_extract(meta, '$.scheduleId'))
       END
 WHERE sender = 'system'
   AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.event') IN ('schedule.created', 'schedule.removed', 'schedule.run', 'schedule.failed') END;

-- A settled watch notice still waiting in the queue keeps its turn; without the subject it no longer depends on the dropped table.
UPDATE messages
   SET meta = json_remove(meta, '$.subject')
 WHERE sender = 'system' AND status = 'queued'
   AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.subject.kind') = 'watch.settled' END
   AND EXISTS (
     SELECT 1 FROM pm_watches w
       LEFT JOIN task_graphs g ON g.id = w.graph_id
       LEFT JOIN workers k ON k.id = w.worker_id
      WHERE w.id = json_extract(messages.meta, '$.subject.watchId') AND w.closed_at IS NULL
        AND (w.graph_id IS NULL OR g.status = 'active') AND (w.worker_id IS NULL OR k.status = 'open')
   );

DROP TABLE pm_watches;
DROP TABLE schedules;
