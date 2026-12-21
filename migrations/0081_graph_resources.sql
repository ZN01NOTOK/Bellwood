-- The originating step can disappear before the execution ends.
CREATE TABLE IF NOT EXISTS worker_resource_steps (
  worker_id INTEGER PRIMARY KEY REFERENCES worker_resource_requests(worker_id) ON DELETE CASCADE,
  step_id INTEGER NOT NULL CHECK(step_id > 0)
) STRICT;

CREATE TRIGGER IF NOT EXISTS worker_resource_step_fixed BEFORE UPDATE ON worker_resource_steps
BEGIN SELECT RAISE(ABORT, 'fixed_resource'); END;

CREATE TRIGGER IF NOT EXISTS worker_resource_step_no_replace BEFORE INSERT ON worker_resource_steps
WHEN EXISTS (SELECT 1 FROM worker_resource_steps WHERE worker_id=NEW.worker_id)
  OR EXISTS (SELECT 1 FROM worker_resource_holds WHERE worker_id=NEW.worker_id)
  OR NOT EXISTS (SELECT 1 FROM worker_executions WHERE worker_id=NEW.worker_id AND phase='open' AND registered=0)
BEGIN SELECT RAISE(ABORT, 'fixed_resource'); END;

CREATE TRIGGER IF NOT EXISTS worker_resource_step_lifetime BEFORE DELETE ON worker_resource_steps
WHEN EXISTS (SELECT 1 FROM worker_resource_requests WHERE worker_id=OLD.worker_id)
BEGIN SELECT RAISE(ABORT, 'fixed_resource'); END;

CREATE TABLE IF NOT EXISTS worker_resource_coverage (
  id INTEGER PRIMARY KEY CHECK(id=1),
  unscoped INTEGER NOT NULL CHECK(unscoped IN (0,1))
) STRICT;
