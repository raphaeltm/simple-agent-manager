-- A staging test claims a disposable node once. Keep its placement fence until the node is
-- deleted, including after a lost reset response. Never use an expired timer to permit a resend.
CREATE TABLE IF NOT EXISTS disposable_node_reboot_tests (
  node_id TEXT PRIMARY KEY NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  incarnation TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  provider_scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  deadline_at TEXT NOT NULL,
  before_uptime REAL NOT NULL,
  ticket TEXT,
  dispatch_error TEXT,
  dispatch_state TEXT NOT NULL CHECK(dispatch_state IN ('unknown', 'accepted'))
);
