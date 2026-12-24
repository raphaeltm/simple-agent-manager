-- A permission declined by an inbox reply has no live request left: its attention marker is
-- resolved, and only the reply ledger's rejection row (permission_rejected = 1) keeps it in the
-- inbox (packages/operations/src/inbox-list-core.ts). archived_at records that the person
-- archived it, so it leaves "needs you" and lists under Archived.
--
-- Additive: one nullable column. Existing rows read as not archived, exactly as before.
ALTER TABLE inbox_replies ADD COLUMN archived_at INTEGER;

-- The inbox list and badge count read MAX(archived_at) beside replied_at for every rejected
-- permission; keep that read on the partial index alone (covering), as it was before.
DROP INDEX IF EXISTS idx_inbox_replies_permissions;
CREATE INDEX idx_inbox_replies_permissions ON inbox_replies(project_id, item_ref, replied_at, archived_at)
  WHERE permission_rejected = 1;
