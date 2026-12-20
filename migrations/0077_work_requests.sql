CREATE TABLE work_requests_new (
  pm_id INTEGER NOT NULL REFERENCES pms(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  group_id INTEGER REFERENCES task_groups(id) ON DELETE CASCADE,
  worker_id INTEGER REFERENCES workers(id) ON DELETE CASCADE,
  PRIMARY KEY (pm_id, request_id),
  CHECK (group_id IS NOT NULL OR worker_id IS NOT NULL)
) STRICT;

INSERT INTO work_requests_new(pm_id, request_id, digest, group_id, worker_id)
SELECT pm_id, request_id, digest, group_id, worker_id FROM task_group_requests;

DROP TABLE task_group_requests;
ALTER TABLE work_requests_new RENAME TO task_group_requests;
CREATE INDEX task_group_requests_group ON task_group_requests(group_id);
CREATE INDEX task_group_requests_worker ON task_group_requests(worker_id);
