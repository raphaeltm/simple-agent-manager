-- Atomic per-workspace counters for SAM MCP token renewal
-- (POST /api/workspaces/:id/mcp-token/renew).
--
-- A credential renewal endpoint needs a per-principal limit whose state cannot
-- lose increments under concurrent requests, which KV read-modify-write cannot
-- guarantee (.claude/rules/28). One row per workspace; a new window replaces the
-- counter in place, and deleting the workspace deletes its row.
--
-- Additive only: a new table. No DROP, no table rebuild. Existing workspaces
-- need no row: the first renewal attempt inserts it.

CREATE TABLE workspace_mcp_token_renewal_rate_limits (
  workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  window_start INTEGER NOT NULL CHECK (window_start >= 0),
  count INTEGER NOT NULL CHECK (count >= 0)
);
