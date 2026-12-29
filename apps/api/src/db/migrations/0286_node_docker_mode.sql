-- Which Docker daemon a rented machine runs workspaces on (apps/api/src/services/node-docker-mode.ts).
--
-- docker_mode is chosen when a machine is created and never changes for that machine: NULL is the
-- root daemon every machine has run until now, 'rootless' is a daemon owned by an ordinary machine
-- user. docker_mode_applied and docker_mode_problem are what the machine's agent last reported.
-- A machine recorded 'rootless' gets new work only while its agent reports 'rootless' with no
-- problem.
--
-- Additive: three nullable columns. Existing rows keep NULL, which means the root daemon and no
-- report, exactly what they run today; nothing about them changes.
ALTER TABLE nodes ADD COLUMN docker_mode TEXT;
ALTER TABLE nodes ADD COLUMN docker_mode_applied TEXT;
ALTER TABLE nodes ADD COLUMN docker_mode_problem TEXT;
