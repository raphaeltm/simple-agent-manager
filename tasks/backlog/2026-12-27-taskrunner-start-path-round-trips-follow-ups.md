# TaskRunner warm start: remaining serial round trips

Follow-up to `tasks/archive/2026-12-27-taskrunner-start-path-round-trips.md` (SAM task
`01MAV2MJCBVPD85JV5N4A44JZ5`, idea `01MANWR095B9N30AHTHCMB40RW`).

## Problem

That change cut the warm fresh start from 93 to 68 serial round trips (budget test
`apps/api/tests/workers/task-runner-start-round-trips.test.ts`), about 3.75 s at production D1
latency, half of what the ~5 s goal needs. These remaining costs were found while measuring and
were left out to keep that PR to safe reorders.

## Context

The budget test prints every trip per phase (`describeTrips`). Each item below names the trips
it would remove.

## Acceptance Criteria

- [ ] node_selection issues the reusable-node candidate SELECT once, not twice (1 trip).
- [ ] GitHub App credential resolution for the branch ensure (`platform_settings` by key and
      `platform_credentials`, ~6 reads in 2 waves) is cached per isolate (rule 60) or batched.
- [ ] The installation token mint and branch lookup in `ensureWorkspaceBranchOnRemote` run
      before the session-link write gate, so only the ref create waits for the link (~4 trips
      in workspace_creation). Needs `beforeRemoteWrite` to move from before `ensureBranchExists`
      to before its create call (`packages/repo-hosting/src/github-app-branches.ts`).
- [ ] The recovery-authority SELECT before each `updateD1ExecutionStep` folds into that UPDATE's
      predicate where no other mutation sits between them (one trip per step).
- [ ] `fetchNodeAgent` routing read overlaps `beforeExternalMutation` only after the
      prompt-delivery hook (`vm-prompt-delivery-adapter.ts` `beforeSubmit`, which marks
      `session_inbox` submitting) is split into a pure check and a claim made after routing.
      This was tried and reverted in the parent PR for that reason.
- [ ] Every change lowers `SERIAL_BUDGET` in the budget test and keeps the ordering tests in
      `tests/workers/task-runner-start-path-ordering.test.ts` green.
