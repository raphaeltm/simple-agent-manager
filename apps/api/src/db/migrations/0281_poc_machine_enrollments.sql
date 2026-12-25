-- Prototype: registered machines ("bring your own machine"). One row per join code; it becomes the
-- machine's own credential record once the code is used. The machine itself is a `nodes` row.
CREATE TABLE poc_machine_enrollments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  pool_scope TEXT NOT NULL CHECK (pool_scope IN ('user', 'project', 'installation')),
  pool_project_id TEXT,
  -- SHA-256 of the single-use join code. The code itself is shown once and never stored.
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  -- Set by the first machine that uses the code; only that same install may retry with it.
  install_id TEXT,
  used_at TEXT,
  node_id TEXT UNIQUE,
  -- SHA-256 of the machine's long-lived key, used only to fetch a fresh callback token.
  machine_key_hash TEXT,
  facts_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_poc_machine_enrollments_user ON poc_machine_enrollments(user_id, created_at);
