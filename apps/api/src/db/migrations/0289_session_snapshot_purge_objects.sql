-- Durable ownership of immutable objects detached by finished-chat expiry.
-- Additive for both upgrades and clean installs. No foreign keys: deleting the
-- chat, workspace, project or user must not cascade away unfinished R2 cleanup.
CREATE TABLE session_snapshot_purge_objects (
  id TEXT PRIMARY KEY NOT NULL,
  chat_session_id TEXT NOT NULL,
  snapshot_generation TEXT,
  home_r2_key TEXT,
  wip_r2_key TEXT,
  manifest_r2_key TEXT,
  created_at TEXT NOT NULL,
  retry_at TEXT NOT NULL
);
CREATE INDEX idx_session_snapshot_purge_objects_due
  ON session_snapshot_purge_objects(retry_at, id);
