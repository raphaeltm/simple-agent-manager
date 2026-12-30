# A wake whose resume fails shows a raw "Agent startup failed" line before SAM recovers

## Problem

When a chat wakes from a snapshot and the agent's own saved session cannot be loaded, the chat shows
a system line before SAM's "starting fresh" notice:

> Agent startup failed: ACP LoadSession failed: {...}

The line contains the agent's raw error JSON, including its session id. SAM then starts the agent
fresh and answers the waiting message as intended, so for the person the line reports an error
that was in fact recovered from. The detail belongs in the log, not the chat.

Path on `main` (traced in the code, not seen on a `main` build):

1. `restoreSessionSnapshot` in `packages/vm-agent/internal/server/session_snapshot_restore.go`
   calls `host.RestoreAgent(ctx, savedAgentType)`.
2. `RestoreAgent` runs `selectAgent` with `requireLoadSession` set
   (`packages/vm-agent/internal/acp/session_host_selection.go`). `startSelectedAgent` starts the
   agent for crash recovery, and the start fails with `ACP LoadSession failed`
   (`session_host_handshake.go`).
3. The start-failure branch of `startSelectedAgent` calls `publishSelectionFailure`. A restore host
   never sets `RetryFailedStart`, so `persistAgentSelectionFailure`
   (`session_host_selection_persistence.go`) marks the session as errored and posts
   "Agent startup failed: " plus the message as a system chat message.
4. The control plane then recovers with a fresh start and posts the `failedRestoreNotice` text
   (`apps/api/src/services/session-kept-save-messages.ts`).

## Context

Seen in both staging runs of PR #3405 (case B: the agent's session files are deleted, the chat
sleeps, and a message is sent while it is asleep), 2026-12-30. #3405 does not change any step above.

## Proposed fix

A failed resume that SAM recovers from with a fresh start is not an error for the person. On the
restore path, report the failure to the control plane and to the log (with the raw detail) but do
not post the system chat line or mark the session errored. Keep the line for a start that SAM does
not recover from. One way: mark the restore host the way `RetryFailedStart(true)` marks a retried
start, so `publishSelectionFailure` reports "recovering" instead, and check that the control plane
still sees the failure it needs in order to start fresh.

## Acceptance Criteria

- [ ] Case B (session files gone, sleep, message while asleep) shows the "starting fresh" notice and
      no "Agent startup failed" line, and the message is answered once.
- [ ] The raw LoadSession error and session id reach the VM agent log and no chat message.
- [ ] A start that is not recovered still shows its error in the chat.
- [ ] Tests drive the real restore entry point (`restoreSessionSnapshot`) with a LoadSession failure.
