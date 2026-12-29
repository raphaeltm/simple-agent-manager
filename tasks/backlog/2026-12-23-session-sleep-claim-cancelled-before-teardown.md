# Investigate a cancelled sleep claim returning 500 before teardown

On staging on 2026-12-23 at 23:29:39 UTC, an explicit POST to sleep an active
chat with its browser tab open returned HTTP 500 INTERNAL_ERROR. Observability
recorded "Workspace sleep claim was cancelled before teardown". In
session-sleep-execution.ts, beginSessionSnapshotStopping returned false.
The task remained in progress awaiting follow-up and the VM workspace kept
running. After the tab navigated away, the retry at 23:30:33 succeeded by
23:31:12. The timing alone does not establish a cause.

- [ ] Reproduce with a connected chat, then compare with the tab closed.
      Trace claim ownership, user activity and the snapshot transition.
- [ ] Distinguish cancellation from an internal failure. Return an actionable
      outcome and preserve the workspace when the claim is no longer valid.
- [ ] Cover both an interrupted claim and a successful retry in a regression test.

## Update 2026-12-29

One cause is found and fixed: the save after a turn was taken for the final one
(`tasks/archive/2026-12-26-sleep-button-refused-during-checkpoint.md`). A cancelled sleep now
answers 409 with a message. Whether the case above, with the tab open, had that cause is not
shown, so the first point stays open.
