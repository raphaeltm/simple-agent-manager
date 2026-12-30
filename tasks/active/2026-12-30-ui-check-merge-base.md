# UI compliance check: diff against the base the merge was built on

## Problem

The PR Evidence job's UI compliance check reported "Missing required UI compliance
checklist items" on a pull request that changes no UI file. The job checks out GitHub's
synthetic merge commit at depth 1, then fetches `github.event.pull_request.base.sha` as the
diff base. That SHA can be older than the base branch tip GitHub actually merged (the
event payload is not refreshed when the base moves), so UI files that only landed on
`main` were counted as changes of the pull request.

Evidence: the failed run's log listed six UI files; all six are exactly the UI files that
changed on `main` between the event base and the merge's first parent, from two other
merged pull requests.

## Condition and signal

- Condition: "which files does this pull request change relative to the base it is merged into".
- Old signal: the event's base SHA. It diverges from the condition whenever `main` moves
  after the event payload was created.
- New signal: the checked-out merge commit's first parent, which is by construction the base
  the merge was built on. It is read from the depth-1 checkout (`git cat-file -p HEAD`), so no
  extra history is needed. The step fails closed unless HEAD has exactly two parents.

## Implementation Checklist

- [x] `.github/workflows/ci.yml`, step "Fetch PR base for UI diff": fetch HEAD's first parent at
      depth 1 into `refs/remotes/origin/$BASE_REF`; fail closed unless HEAD has two parents; drop
      the unused event base env.
- [x] `scripts/quality/ci-pr-guards.test.ts`: build the synthetic merge GitHub-style (first parent =
      base tip, second = PR head) in a depth-1 clone, run the real workflow step from `ci.yml`, then
      the real checker.
- [x] Test "base behind the merge": `main` gains a UI file after the PR forks, the PR changes only a
      non-UI file, and the body has no checklist. Fails on the old step (2 files inspected, UI file
      counted), passes on the new one.
- [x] Fail-closed test: a non-merge HEAD makes the step exit non-zero. Proven by deleting the guard
      once: only this test went red.
- [x] The existing shallow-merge test now offers the stale event base, which it previously
      replaced with the advanced base and so could not see the bug.

## Acceptance Criteria

- [x] The stale-base test fails against the old step and passes against the new one.
- [x] Related workflow tests pass locally (one shard test file could not start locally because the
      shared dependency install lacks a newer package; CI runs it).
- [x] `quality:no-secret-readback`, Prettier and ESLint pass.
