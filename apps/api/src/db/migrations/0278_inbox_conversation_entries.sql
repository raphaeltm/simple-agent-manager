-- Inbox v2 slice 1: what an inbox item's conversation shows beyond chat messages and comment
-- bodies. Two kinds of row, both written only by the agent operations
-- (packages/operations/src/inbox-conversation-entries.ts):
--   update          one row per `inbox_write update`, written in the same batch as the edit,
--                   saying what changed (never the old text) so an update is visible.
--   response_links  the references an agent attached to one response (`inbox_write respond`
--                   links); thread_id is the response's comment thread in the project's
--                   Durable Object.
--
-- Additive: one new table. Existing items have no rows and read as before. Rows belong to a
-- project (ON DELETE CASCADE) and are keyed by item_ref because a response can be on any inbox
-- store (ask, attention, secret, approval), like inbox_replies (0263).
CREATE TABLE inbox_conversation_entries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  item_ref TEXT NOT NULL,
  kind TEXT NOT NULL,
  thread_id TEXT,
  session_id TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- One kind of an item's entries, newest first. Both item reads name the kind, so neither
-- walks the other kind's rows.
CREATE INDEX idx_inbox_conversation_entries_item
  ON inbox_conversation_entries (project_id, item_ref, kind, created_at, id);

-- One links row per response: repeating a respond never adds a second row.
CREATE UNIQUE INDEX idx_inbox_conversation_entries_thread
  ON inbox_conversation_entries (project_id, thread_id) WHERE thread_id IS NOT NULL;
