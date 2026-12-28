-- The lock of a person's own machine: a passkey that the machine checks itself before it updates a
-- tool (apps/api/src/services/machine-lock.ts).
--
-- lock_json is what the machine last said about its lock. SAM only shows it: the machine has the
-- keys and decides. lock_setup_json is a passkey on its way from the browser to the machine.
-- signature_json is what the passkey signed for one update.
--
-- Additive: three nullable columns.
ALTER TABLE machine_enrollments ADD COLUMN lock_json TEXT;
ALTER TABLE machine_enrollments ADD COLUMN lock_setup_json TEXT;
ALTER TABLE machine_tool_updates ADD COLUMN signature_json TEXT;
