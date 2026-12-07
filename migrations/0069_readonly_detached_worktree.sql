-- 0069_readonly_detached_worktree: allow read-only task Workers to use disposable detached git worktrees with branch = NULL.
CREATE TABLE workers_new (
  id                     INTEGER PRIMARY KEY,
  project_id             INTEGER REFERENCES projects (id),
  pm_id                  INTEGER NOT NULL REFERENCES pms (id),
  pm_conversation_id     INTEGER NOT NULL REFERENCES conversations (id),
  worker_conversation_id INTEGER NOT NULL UNIQUE REFERENCES conversations (id),
  title                  TEXT    NOT NULL,
  task                   TEXT    NOT NULL,
  model                  TEXT,
  readonly               INTEGER NOT NULL DEFAULT 0 CHECK (readonly IN (0, 1)),
  workspace              TEXT    NOT NULL CHECK (workspace IN ('worktree', 'main')),
  branch                 TEXT,
  worktree_path          TEXT,
  base_commit            TEXT,
  status                 TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'ended')),
  created_at             INTEGER NOT NULL,
  updated_at             INTEGER NOT NULL,
  effort                 TEXT,
  review_json            TEXT,
  kind                   TEXT    NOT NULL DEFAULT 'task' CHECK (kind IN ('task', 'side_chat')),
  CHECK (workspace = 'main' OR worktree_path IS NOT NULL),
  CHECK (workspace = 'main' OR branch IS NOT NULL OR review_json IS NOT NULL OR readonly = 1),
  CHECK (workspace = 'worktree' OR (branch IS NULL AND worktree_path IS NULL AND base_commit IS NULL AND review_json IS NULL)),
  CHECK (kind = 'side_chat' OR project_id IS NOT NULL),
  CHECK (kind = 'task' OR (readonly = 1 AND workspace = 'main'))
) STRICT;

INSERT INTO workers_new (
  id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, model, readonly, workspace,
  branch, worktree_path, base_commit, status, created_at, updated_at, effort, review_json, kind
)
SELECT
  id, project_id, pm_id, pm_conversation_id, worker_conversation_id, title, task, model, readonly, workspace,
  branch, worktree_path, base_commit, status, created_at, updated_at, effort, review_json, kind
FROM workers
ORDER BY id;

DROP TABLE workers;
ALTER TABLE workers_new RENAME TO workers;

CREATE INDEX IF NOT EXISTS workers_pm ON workers (pm_id, id);
CREATE INDEX IF NOT EXISTS workers_project ON workers (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS workers_worktree_path ON workers (worktree_path) WHERE worktree_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS workers_pm_open ON workers (pm_id, id) WHERE status = 'open';
