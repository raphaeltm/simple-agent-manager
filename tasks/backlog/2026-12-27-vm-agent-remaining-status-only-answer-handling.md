# VM agent: remaining callbacks that judge the control plane's answer by status alone

## Problem

#3312 made workspace token renewal, the sam-mcp exchange and workspace message
delivery act on a refusal only when `callbackresponse.ReadAnswer` recognises it
as SAM's. Other VM-agent callbacks still decide from the status code alone, so
an answer from something in front of SAM can end them early, or count as
success:

- Task status callback: `internal/server/server_task_callbacks.go`
  (`postTaskCallbackAttempt`) treats any 4xx as not retryable.
- Credential sync: `internal/server/workspace_callbacks.go` (around the 4xx
  handling near line 89) treats any 4xx except 408/429 as permanent.
- Error reporter: `internal/errorreport` `permanentCallbackFailureStatus`
  includes 400 on status alone.
- Message delivery accepts any 2xx other than 204 as delivered, and any 204 as
  "session closed", without checking SAM's response shape (`internal/messagereport/sender.go`
  `handleBatchResponse`, `sessionClosure`).
- A chat session switch quarantines the old session's undelivered rows after one
  attempt whenever SAM gives no verdict, a 5xx included
  (`internal/messagereport/session_switch.go`). The rows are kept for export but
  not resent.

- Since #3312, an answer that is never SAM's for one particular batch (for
  example an edge rule that always blocks that content) is retried with
  back-off indefinitely. The outbox reads the oldest rows first, so later
  messages wait behind it until the outbox is full; after that, new messages
  are refused at enqueue and are in neither the outbox nor the quarantine
  export. Nothing reports that stall the way `OnAuthRenewalWaitExceeded`
  reports a long 401 wait, and nothing isolates the blocked batch so later
  messages can pass it.

## Context

Found while reviewing #3312 (task `01MAVMBPXN0ET6E38K7NKYQ4KY`).

## Acceptance Criteria

- [ ] Each callback above stops or drops only on a SAM answer recognised by
      `callbackresponse`, and retries other answers within a stated bound
- [ ] Success on message delivery is checked against SAM's response shape, or the
      reason it need not be is documented
- [ ] Decide whether a failed session-switch drain should keep rows for resend
      instead of quarantine
- [ ] A batch that stays unanswered by SAM past a configurable time is reported
      once (error report naming the status and that the answer was not SAM's),
      so a stalled outbox is visible without reading logs
- [ ] Decide how a batch that is never answered by SAM is isolated so later
      messages are delivered (head-of-line), without dropping it
- [ ] Paired tests through the real loops (intermediary answer retries, SAM
      refusal stops), each guard proven discriminating
