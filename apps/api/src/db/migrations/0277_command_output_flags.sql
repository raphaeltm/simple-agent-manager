-- What SAM changed in a run's stored output, reported to the agent as exec_with_secrets does.
ALTER TABLE approved_command_runs ADD COLUMN output_redacted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE approved_command_runs ADD COLUMN output_pattern_redacted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE approved_command_runs ADD COLUMN output_truncated INTEGER NOT NULL DEFAULT 0;

-- Owners approved these when SAM discarded the output of a command with a key. Its output is
-- now returned and kept, so each needs a new approval before it can run again.
UPDATE approved_command_revisions SET authority_json = NULL
WHERE status = 'approved' AND commands_json LIKE '%"secretName"%';
