# Isolate ambient snapshot state roots in sleep-cause tests

During PR #3141 validation, the full `go test ./internal/server` suite failed
`TestHibernateDegradesForLinksToOutsideDataInBothRuntimes`: expected only the
fixture's external `~/.claude` link, but inherited `CODEX_HOME` added the active
agent's large SQLite/WAL/transcript files as degradation entries.

The tests replace HOME with a temporary fixture but do not clear all additional
roots collected by `session_snapshot_archive.go`. Existing archive tests explicitly
isolate `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, and `XDG_DATA_HOME`.

The same full server suite passed in97.977s with these three variables removed
only from the child test process environment. No agent environment or state files
were changed. Targeted deployment tests passed200 repetitions plus100 under-race.

- Isolate these roots in the affected sleep-cause fixtures using existing test patterns.
- Reproduce with harmless external roots configured, then prove they do not contaminate
  the expected fixture output. Do not read or alter an agent's live state.
- Keep intentional external-link and oversize-artifact behavior discriminating.

This is adjacent local environment isolation work, not an observed production
product defect or an additional change needed for the CI fixes in PR #3141.
