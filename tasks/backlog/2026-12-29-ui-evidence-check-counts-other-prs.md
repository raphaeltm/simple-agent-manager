# The UI evidence check counts other pull requests' files

## Problem

The step "Validate UI checklist evidence" (CI job PR Evidence, `scripts/ci/check-ui-compliance.mjs`)
can fail on a pull request that changes no UI file. It failed on #3364 on 2026-12-29: 125 files
inspected, 12 of them in `apps/web/`, none of them from that pull request.

## Cause

CI checks out the merge of the branch with today's `main` and compares it with
`github.event.pull_request.base.sha`. GitHub refreshes that value only when the branch is pushed.
Everything merged to `main` since then counts as a change of this pull request.

## A second weakness

The check only looks for the three checklist lines anywhere in the body. "N/A: no UI changes" next
to them passes, also when the pull request does change UI files.

## Acceptance Criteria

- [ ] The comparison uses the first parent of the merge commit that was checked out (fetch depth 2,
      `HEAD^1`), so it holds exactly this pull request's changes
- [ ] A test advances `main` with a UI file after the stored base and expects no UI change. The
      existing case in `scripts/quality/ci-pr-guards.test.ts` passes the advanced base itself, so
      it cannot see this fault
- [ ] A pull request that changes UI files cannot pass with "N/A"
