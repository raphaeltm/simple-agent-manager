-- A failed delivery gets its own retry time without changing the outcome or its expiry.
ALTER TABLE approved_command_revisions ADD COLUMN notice_after TEXT;
ALTER TABLE approved_command_runs ADD COLUMN notice_after TEXT;
DROP INDEX approved_command_revision_notices;
DROP INDEX approved_command_runs_notices;
CREATE INDEX approved_command_revision_notices ON approved_command_revisions(COALESCE(notice_after, decided_at), id)
  WHERE notified_at IS NULL AND status IN ('approved','declined','revoked');
CREATE INDEX approved_command_runs_notices ON approved_command_runs(COALESCE(notice_after, finished_at), id)
  WHERE notified_at IS NULL AND released = 1;
