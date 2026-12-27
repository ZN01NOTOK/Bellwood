CREATE TABLE IF NOT EXISTS task_group_status (
  id INTEGER PRIMARY KEY REFERENCES task_groups(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('open','closed')),
  idle_revision INTEGER NOT NULL DEFAULT 0,
  reminder_worker_id INTEGER REFERENCES workers(id) ON DELETE SET NULL
) STRICT;
CREATE INDEX IF NOT EXISTS task_groups_open ON task_group_status(id) WHERE status='open';
CREATE UNIQUE INDEX IF NOT EXISTS task_groups_reminder ON task_group_status(reminder_worker_id) WHERE reminder_worker_id IS NOT NULL;

INSERT OR IGNORE INTO task_group_status(id,status)
SELECT g.id, CASE WHEN EXISTS (
  SELECT 1 FROM task_group_events e JOIN workers w ON w.id=e.worker_id
  WHERE e.group_id=g.id AND e.kind='joined' AND e.left_id IS NULL AND w.status='open'
) THEN 'open' ELSE 'closed' END FROM task_groups g;

CREATE TRIGGER IF NOT EXISTS task_group_initial_status AFTER INSERT ON task_groups BEGIN
  INSERT INTO task_group_status(id,status) VALUES(NEW.id,'open');
END;

CREATE TRIGGER IF NOT EXISTS task_group_idle_revision AFTER INSERT ON task_group_events
WHEN NEW.kind IN ('joined','left','ended','renamed') BEGIN
  UPDATE task_group_status SET idle_revision=idle_revision+1 WHERE id=NEW.group_id;
END;
