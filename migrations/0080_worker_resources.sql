CREATE UNIQUE INDEX IF NOT EXISTS worker_execution_identity ON worker_executions(worker_id, execution_id);

CREATE TABLE IF NOT EXISTS worker_resource_requests (
  worker_id INTEGER PRIMARY KEY REFERENCES workers(id) ON DELETE CASCADE,
  slot TEXT NOT NULL CHECK (length(slot) BETWEEN 1 AND 32 AND instr(slot,char(0))=0 AND slot NOT GLOB '*[^a-z0-9-]*'),
  UNIQUE (worker_id, slot)
) STRICT;

CREATE TRIGGER IF NOT EXISTS worker_resource_fixed BEFORE UPDATE ON worker_resource_requests
BEGIN
  SELECT RAISE(ABORT, 'fixed_resource');
END;

CREATE TRIGGER IF NOT EXISTS worker_resource_no_replace BEFORE INSERT ON worker_resource_requests
WHEN EXISTS (SELECT 1 FROM worker_resource_requests WHERE worker_id=NEW.worker_id)
BEGIN
  SELECT RAISE(ABORT, 'fixed_resource');
END;

CREATE TABLE IF NOT EXISTS worker_resource_holds (
  slot TEXT NOT NULL CHECK (length(slot) BETWEEN 1 AND 32 AND instr(slot,char(0))=0 AND slot NOT GLOB '*[^a-z0-9-]*'),
  worker_id INTEGER UNIQUE,
  execution_id TEXT,
  legacy_source TEXT,
  UNIQUE (slot, legacy_source),
  FOREIGN KEY (worker_id, slot) REFERENCES worker_resource_requests(worker_id, slot),
  FOREIGN KEY (worker_id, execution_id) REFERENCES worker_executions(worker_id, execution_id),
  CHECK ((worker_id IS NOT NULL AND execution_id IS NOT NULL AND legacy_source IS NULL)
      OR (worker_id IS NULL AND execution_id IS NULL AND legacy_source IS NOT NULL AND length(trim(legacy_source)) > 0))
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS worker_resource_owner ON worker_resource_holds(slot) WHERE worker_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS worker_resource_exclusive BEFORE INSERT ON worker_resource_holds
WHEN EXISTS (SELECT 1 FROM worker_resource_holds WHERE slot=NEW.slot AND (NEW.worker_id IS NOT NULL OR worker_id IS NOT NULL))
BEGIN
  SELECT RAISE(ABORT, 'slot_held');
END;

CREATE TRIGGER IF NOT EXISTS worker_resource_no_transfer BEFORE UPDATE ON worker_resource_holds
BEGIN
  SELECT RAISE(ABORT, 'fixed_hold');
END;

CREATE TRIGGER IF NOT EXISTS worker_resource_no_early_release BEFORE DELETE ON worker_resource_holds
WHEN OLD.worker_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM worker_executions WHERE worker_id=OLD.worker_id AND execution_id=OLD.execution_id AND phase='sealed')
BEGIN
  SELECT RAISE(ABORT, 'execution_not_sealed');
END;
