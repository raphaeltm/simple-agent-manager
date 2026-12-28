-- Updating a tool, such as Docker, on a person's own machine
-- (apps/api/src/services/machine-tool-updates.ts).
--
-- tools_json is what the machine last said about its owner's tools. One row in machine_tool_updates
-- is one update that the owner confirmed with a second factor, and its result.
--
-- users.two_factor_changed_at (epoch ms) is when a second factor or the recovery codes last changed:
-- a factor that was added just now confirms no update.
--
-- Additive: two nullable columns and one new table. Removing a machine keeps its rows, as a record
-- of what was asked of it; removing the person deletes them.
ALTER TABLE machine_enrollments ADD COLUMN tools_json TEXT;

ALTER TABLE users ADD COLUMN two_factor_changed_at INTEGER;
UPDATE users SET two_factor_changed_at = MAX(
    COALESCE((SELECT MAX(confirmed_at) FROM user_totp_factors WHERE user_id = users.id), 0),
    COALESCE((SELECT MAX(created_at) FROM user_passkeys WHERE user_id = users.id), 0),
    COALESCE((SELECT MAX(created_at) FROM user_recovery_codes WHERE user_id = users.id), 0))
  WHERE two_factor_enabled = 1;

CREATE TABLE machine_tool_updates (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
  machine_name TEXT NOT NULL,
  -- A name from the list that is built into the program on the machine. Never a command.
  tool TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('requested', 'running', 'succeeded', 'current', 'failed', 'expired', 'lost')),
  -- The session and the moment of the second factor that confirmed it. Unique: one confirmation
  -- starts one update.
  confirmation TEXT NOT NULL UNIQUE,
  from_version TEXT,
  to_version TEXT,
  problem TEXT,
  -- Names of the packages the problem is about, as a JSON array.
  packages_json TEXT,
  requested_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE INDEX idx_machine_tool_updates_node ON machine_tool_updates(node_id, requested_at);
CREATE INDEX idx_machine_tool_updates_user ON machine_tool_updates(user_id, requested_at);
-- One update at a time on a machine.
CREATE UNIQUE INDEX idx_machine_tool_updates_open
  ON machine_tool_updates(node_id) WHERE status IN ('requested', 'running');
