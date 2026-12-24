-- What SAM changed in a run's stored output, reported to the agent as exec_with_secrets does.
ALTER TABLE approved_command_runs ADD COLUMN output_redacted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE approved_command_runs ADD COLUMN output_pattern_redacted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE approved_command_runs ADD COLUMN output_truncated INTEGER NOT NULL DEFAULT 0;
