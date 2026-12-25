# staging2 workspace stuck in `stopping` for five weeks

## Problem

On staging2 (`sammy2.party`) the workspace `01M7QDJNRDYD1GVGBJEMT5B1SB` has had status
`stopping` since it was created on 2026-11-18T13:29:42Z. Its `taskId` is null. Nothing moved
it to `stopped` or removed it in about 36 days, so either the stop never completed and nothing
retries it, or the record is orphaned and no sweep notices.

## Context

Seen on 2026-12-24 while cleaning up test resources after the Inbox v2 slice 2 staging check
(PR #3259). The workspace was not created by that work and was left untouched. It shows in the
staging2 test user's workspace list (`GET /api/workspaces`).

`.claude/rules/81-work-bounds-must-state-throughput.md` asks that a stuck lifecycle operation
be detectable from stored data. This one was only found by a person reading a list.

## Acceptance Criteria

- [ ] Query staging2 D1 for the workspace, its node and its deletion queue state, and record
      why the stop did not finish (read the stored state before forming a theory, rule 39).
- [ ] Decide whether this is a one-off left by an old build or a path that can still strand a
      workspace in `stopping`. If it can still happen, fix the path and add a regression test.
- [ ] A workspace in `stopping` beyond a stated limit is surfaced by an existing sweep or
      admin view, or a follow-up is filed with the reason it is not.
- [ ] The stuck workspace on staging2 is cleaned up through the normal lifecycle path.
