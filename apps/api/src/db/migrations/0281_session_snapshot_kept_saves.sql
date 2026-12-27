-- Saves kept after a wake could not restore their files
-- (apps/api/src/services/session-kept-saves.ts). session_snapshots holds only a chat's current
-- save, and the next completed sleep deletes the one it replaces. A row here keeps the replaced
-- save's R2 objects until expires_at, so the work can still be recovered. Nothing is copied: the
-- keys are the ones the snapshot already used.
--
-- Additive: one new table. project_id and user_id become NULL when their owner is deleted, so the
-- row survives long enough for the purge to delete its R2 objects; a cascade would orphan them.
CREATE TABLE session_snapshot_kept_saves (
  id TEXT PRIMARY KEY,
  chat_session_id TEXT NOT NULL,
  snapshot_generation TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  home_r2_key TEXT,
  wip_r2_key TEXT,
  manifest_r2_key TEXT NOT NULL,
  home_sha256 TEXT,
  wip_sha256 TEXT,
  total_bytes INTEGER,
  base_commit TEXT,
  git_branch TEXT,
  -- What the failed wake reported as restored: 1, 0, or NULL when the VM agent did not say.
  home_restored INTEGER,
  repository_restored INTEGER,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_session_snapshot_kept_saves_generation
  ON session_snapshot_kept_saves(chat_session_id, snapshot_generation);
CREATE INDEX idx_session_snapshot_kept_saves_expires_at
  ON session_snapshot_kept_saves(expires_at);
CREATE INDEX idx_session_snapshot_kept_saves_project_id
  ON session_snapshot_kept_saves(project_id);
CREATE INDEX idx_session_snapshot_kept_saves_user_id
  ON session_snapshot_kept_saves(user_id);
