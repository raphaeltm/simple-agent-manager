-- The Docker server version a machine's agent reports running (apps/api/src/services/node-docker-mode.ts).
--
-- docker_version records what the machine's agent last reported for its Docker daemon, e.g. the
-- pinned rootless version (migration 0286 added docker_mode / docker_mode_applied /
-- docker_mode_problem). It is written only when an agent sends a non-empty version and is never
-- cleared on absence: the installed version is fixed for a machine's lifetime, so a report that
-- omits it (an older agent, or a daemon momentarily unreadable) leaves the stored value alone.
--
-- Additive: one nullable column. Existing rows keep NULL, meaning no version has been reported.
ALTER TABLE nodes ADD COLUMN docker_version TEXT;
