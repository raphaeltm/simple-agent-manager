-- Immutable owner-reviewed revisions and command-only keys. No generic runtime asset reader
-- reads these tables. A revision id is also its key version. Completed evidence survives wake.
CREATE TABLE approved_command_chains (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  active_revision_id TEXT,
  pending_revision_id TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, session_id)
);
CREATE TABLE approved_command_revisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  identity TEXT NOT NULL,
  proposer_user_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  commands_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','declined','revoked','superseded')),
  reviewer_user_id TEXT,
  approved_by_user_id TEXT,
  approved_at TEXT,
  authority_json TEXT,
  created_at TEXT NOT NULL,
  notified_at INTEGER,
  decision_id TEXT,
  decided_at TEXT
);
CREATE INDEX approved_command_revisions_chat ON approved_command_revisions(project_id, session_id, created_at DESC);
CREATE TABLE approved_command_secrets (
  revision_id TEXT NOT NULL REFERENCES approved_command_revisions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  PRIMARY KEY (revision_id, name)
);
CREATE TABLE approved_command_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  revision_id TEXT NOT NULL REFERENCES approved_command_revisions(id),
  name TEXT NOT NULL,
  request_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  identity TEXT NOT NULL,
  agent_session_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  generation TEXT,
  task_id TEXT NOT NULL,
  prerequisite_ids TEXT NOT NULL,
  expected_sha TEXT,
  commit_sha TEXT,
  status TEXT NOT NULL CHECK(status IN ('running','passed','failed','cancelled','timed_out','interrupted')),
  message TEXT NOT NULL,
  output TEXT,
  is_latest INTEGER NOT NULL DEFAULT 0,
  released INTEGER NOT NULL DEFAULT 0,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  cancel_status TEXT NOT NULL DEFAULT 'cancelled' CHECK(cancel_status IN ('cancelled','timed_out')),
  notified_at INTEGER,
  -- NULL quarantines inconclusive work after the probe budget; manual status can recover.
  next_check_at INTEGER DEFAULT 0,
  reconcile_attempts INTEGER NOT NULL DEFAULT 0,
  result_id TEXT,
  authorized_at TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE(project_id, session_id, request_id)
);
-- An unresolved cancellation still owns the slot. Neither a lost dispatch reply nor a
-- revoked grant permits overlapping commands. VM-confirmed termination releases it.
CREATE UNIQUE INDEX approved_command_one_active ON approved_command_runs(project_id, session_id) WHERE released = 0;
CREATE UNIQUE INDEX approved_command_one_latest ON approved_command_runs(project_id, session_id, name) WHERE is_latest = 1;
CREATE INDEX approved_command_runs_history ON approved_command_runs(project_id, session_id, started_at DESC, id DESC);
-- Project deletion checks dependent runs for each revision.
CREATE INDEX approved_command_runs_revision ON approved_command_runs(revision_id);

CREATE INDEX approved_command_runs_reconcile ON approved_command_runs(next_check_at, id) WHERE released = 0;
CREATE INDEX approved_command_runs_notices ON approved_command_runs(finished_at, id) WHERE released = 1 AND notified_at IS NULL;
CREATE INDEX approved_command_revision_notices ON approved_command_revisions(decided_at, id) WHERE notified_at IS NULL AND status IN ('approved','declined','revoked');

-- Authority epochs use the existing transfer ledger instead of a second ownership clock.
CREATE INDEX approved_command_ownership_epoch ON project_ownership_transfers(project_id, completed_at DESC, id DESC);
