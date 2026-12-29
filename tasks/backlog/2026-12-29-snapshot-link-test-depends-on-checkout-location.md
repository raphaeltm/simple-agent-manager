# Snapshot link test fails when the repository is checked out under /tmp

## Problem

`TestHibernateDegradesForLinksToOutsideDataInBothRuntimes`
(`packages/vm-agent/internal/server/session_snapshot_sleep_causes_test.go`) fails in both runtimes
when the repository sits under `/tmp`:

```
skipped = [{Path:"~/.claude", Reason:"symbolic link to the agent's state"}], want only ~/.claude
```

The test needs a link target that is "data outside HOME" and not a runtime location. It creates
that target with `os.MkdirTemp(".", "outside-data-")`, which puts it in the package directory, on the
assumption that the package directory is never under `/tmp`. Snapshot capture treats links into
`/tmp` (and `/run`, `/dev`, ...) as runtime entries to omit (`session_snapshot_diagnostics.go`), so
with a checkout under `/tmp` the link is classified differently and the assertion fails. The test
passes with the same code in a checkout under `/workspaces`.

## Context

Found 2026-12-29 while timing `go test -race ./internal/server/` on main (db02fd7fa) in a git
worktree at `/tmp/main-race`, for PR #3351. CI checks out outside `/tmp`, so CI is not affected
today. Anyone running the suite from a worktree in `/tmp` sees a false failure.

## Acceptance Criteria

- [ ] The test's "outside data" target is under a directory the test controls and that capture never
      treats as a runtime location, whatever the checkout path. One option: a fresh directory under
      a parent that is checked, or made, to lie outside the runtime prefixes.
- [ ] Alternatively, the test fails with a clear message if it cannot make such a directory, instead
      of asserting on a misclassified link.
- [ ] The test passes from a checkout under `/tmp` and from one under `/workspaces`.
