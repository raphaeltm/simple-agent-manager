-- A person's own machine joining a compute pool (apps/api/src/services/machine-enrollment.ts).
-- One row per join code; once the code is used the row is that machine's credential record. The
-- machine itself is a nodes row (node_class 'user-owned'), and its pool columns are its only pool
-- membership.
--
-- Additive: one new table. Deleting the machine's node deletes the row, which ends the join code
-- and the machine key with it.
CREATE TABLE machine_enrollments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  -- Whose pool the code is for. The pool itself is created when the machine joins, because an
  -- existing pool outranks lower ones even while it is empty. After that the node's columns count.
  pool_scope TEXT NOT NULL CHECK (pool_scope IN ('user', 'project')),
  -- Cleared with its project: an unused code then joins nothing, while a machine that already
  -- joined keeps its key and is simply in no pool.
  pool_project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  -- SHA-256 of the single-use join code. The code is shown once and never stored.
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  -- The install that used the code. Only it may retry with the same code.
  install_id TEXT,
  node_id TEXT UNIQUE REFERENCES nodes(id) ON DELETE CASCADE,
  -- SHA-256 of the machine's lasting key, which only buys fresh node callback tokens.
  machine_key_hash TEXT,
  facts_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (pool_scope = 'project' OR pool_project_id IS NULL)
);

CREATE INDEX idx_machine_enrollments_user ON machine_enrollments(user_id, created_at);
CREATE INDEX idx_machine_enrollments_pool_project ON machine_enrollments(pool_project_id);
