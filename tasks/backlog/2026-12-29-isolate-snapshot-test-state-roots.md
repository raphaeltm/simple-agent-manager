# Isolate snapshot fixture state roots from the invoking agent environment

Snapshot home-capture tests set HOME to a temporary fixture but some inherit CODEX_HOME
from the invoking coding agent. They then scan that external live state rather than only
the test fixture, producing false skipped-entry and archive assertions.

Observed during PR #3392 local validation: six existing server tests failed this way;
the same six pass with `env -u CODEX_HOME go test ./internal/server -run <same cases>`.
No snapshot implementation changed in that PR. The full isolated suite is being checked.
Do not publish captured live-state listings as test evidence.

Acceptance:

- Every fixture that expects to capture only its fake home controls the relevant harness
  state roots, independently of inherited CODEX_HOME, CLAUDE_CONFIG_DIR and XDG_DATA_HOME.
- Running the six home/archive controls both with an external synthetic Codex state root
  and with no override gives the same expected archive/omission assertions.
- The synthetic external root is never included in the fixture archive.

Affected examples: TestSnapshotClaudeInstallDoesNotConsumeStateBudget,
TestHibernateOmitsHomeLinksSocketsAndFIFOsWithoutDegrading,
TestHibernateStillDegradesForOversizedHarnessFilesNextToOmittedEntries,
TestHibernateUploadTimeoutIsTracedDegradedWithoutTheSignedURL,
TestHibernateDegradesForLinksToOutsideDataInBothRuntimes,
TestSnapshotCaptureSkipsRegenerableHomeCaches.
