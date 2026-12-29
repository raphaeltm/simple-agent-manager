-- Publishes the reliability storage activation on every installation that does not have one yet,
-- so SAM tool rate counting uses the McpRateCounter Durable Object and workspace boot logs use the
-- WorkspaceBootLog Durable Object without the manual "Reliability Storage Activation" workflow.
-- Runbook: docs/architecture/reliability-c-storage-rollout.md.
--
-- What it writes is the record the workflow's atomic insert writes
-- (scripts/deploy/reliability-storage-activation.mjs, INSERT_ACTIVATION), with the same properties:
--
-- * Insert-once. NOT EXISTS leaves an existing record untouched, byte for byte (production and
--   staging were activated by hand). Migration 0197's triggers still refuse any later update,
--   delete or replace. Running this again is a no-op.
-- * A future cutover on a window boundary. Every Worker version since migration 0197 reads this
--   record on every call (readStorageActivation, apps/api/src/services/reliability-storage.ts) and
--   pins its rate window before reading, so every window starting before the cutover (the one in
--   progress at publication and the next one) stays with KV and every window from the cutover on
--   belongs to the Durable Object. Old and new versions running side by
--   side during the deploy that applies this migration agree on the owner of each window.
--   The cutover is the second window boundary after now: 61 to 120 seconds ahead.
-- * windowSeconds is 60, the code default (DEFAULT_MCP_RATE_LIMIT_WINDOW_SECONDS in
--   apps/api/src/routes/mcp/_helpers.ts). checkMcpRateLimit fails every call closed if the
--   Worker's MCP_RATE_LIMIT_WINDOW_SECONDS differs, so deploys refuse any other value before they
--   apply migrations (scripts/deploy/mcp-rate-window-guard.ts, pinned to this file by a test).
--
-- strftime('%s', 'now') rather than unixepoch(): the same value, and available in every SQLite
-- the D1 implementations SAM deploys to may run.
INSERT INTO platform_settings (key, value)
SELECT
  'reliability.storage.activation.v1',
  json_object(
    'publishedAt', published_at,
    'rateCutoverAt', (published_at / 60 + 2) * 60,
    'bootLogCutoverAt', (published_at / 60 + 2) * 60,
    'windowSeconds', 60
  )
FROM (SELECT CAST(strftime('%s', 'now') AS INTEGER) AS published_at)
WHERE NOT EXISTS (
  SELECT 1 FROM platform_settings WHERE key = 'reliability.storage.activation.v1'
);
