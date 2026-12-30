# Wake double answer and the prompt accept window

Owner: SAM task 01MAYWK1EYQJP8WCD5FYT4TP5R. Coordinator: task 01MAT689Y04HJPDHQ1PPS3RB9H. Idea 01MB1T41694KACJRHEJ6ZA4E5B.
Follow-up to #3391 (merged as 0a52527e8), which keeps chats on rented VMs going when the VM agent restarts.

## Problem

1. **Double answer on a wake that starts a fresh agent.** When a sleeping chat wakes with a queued human
   message and the agent cannot be restored (VM degraded restore, transcript-only fallback, Instant fresh
   start), the start prompt tells the agent to "answer the latest queued follow-up" while the queued message
   itself stays in the inbox and is delivered right after. The agent answers the same message twice.
2. **Accept window.** After #3391 the VM agent remembers that a turn was running so a restart can resume it,
   but it answered SAM (202 accepted, 200 duplicate, start accepted) before that marker was on disk. A VM
   agent crash in that window lost the turn: SAM believed it was delivered, the restarted agent did not know
   a turn had started.

## Research findings

- Fresh start: `agent-session-bootstrap.ts` (restore outcome not `restored`) and the Instant path
  (`instant-transcript-fallback.ts` via `vm-agent-container.ts`) send `initialPrompt` = the recovery prompt.
  The VM agent requires a non-empty `initialPrompt` (`agent_session_start_helpers.go`).
- ProjectData's submit sends `content`, `messageId = promptMessageId`, `deliveryId = inbox row id`
  (`vm-prompt-delivery-adapter.ts`). A VM receipt with the same fingerprint answers a later submit with
  `200 duplicate`, which the DO maps to accepted.
- `handleVersionedPromptDelivery` answers `200 duplicate` for any stored receipt state other than Accepted;
  `CompletePromptDelivery` updates only in-flight receipts.
- `Abort()` publishes an `error` completion that reaches the task error callback, so an admission that is
  refused before it starts needs a quiet release.

## Design

- Part 1: the fresh start carries the head queued human message (read only, ProjectData
  `getFreshStartQueuedPrompt`) as `initialPrompt` with its `deliveryId` and `messageId` and the flag
  `queuedPrompt`. The VM start receipt then uses `promptDeliveryFingerprint`, so the DO's later submit of the
  same row gets `200 duplicate`. The recovery text moves to `injectedInstructions`. Gated on the VM capability
  `queuedPromptStart`; older agents keep today's behaviour.
- Part 2: `acp.AcceptPromptRecorded` writes and reads back the turn marker after the host is reserved and
  before any side effect of admission and before the receipt is claimed, so a claimed receipt (and so any
  `200 duplicate`) implies the marker is saved. A failed write releases the host quietly, leaves the receipt
  unclaimed, and answers `409 not_ready` (versioned start: `409 not_ready`; legacy start: `503`), so SAM's
  retry is taken later. Housekeeping prompts, own machines and Instant skip the marker; a chat with no record
  is not kept and skips it.

## Implementation checklist

- [x] VM: `QueuedPrompt` start field, `agentStartReceiptFingerprint`, capability `queuedPromptStart`
- [x] ProjectData: read-only queue-lane head (`fresh-start-queued-prompt.ts`), DO method, client
- [x] API: VM fresh start and Instant fresh start carry the queued message; recovery text to injected instructions
- [x] VM: `AcceptPromptRecorded`, `releaseUnadmitted`, `recordAcceptedTurn`; prompt delivery and both start paths
- [x] Docs: `session-troubleshooting.md`
- [x] Tests (below), discrimination checked against pre-fix code
- [ ] Verify #3378's v3 handoff assertions GREEN (review input only)
- [ ] Specialist review
- [ ] Staging verification with video
- [ ] CodeRabbit request

## Acceptance criteria and tests

- [x] A wake with a queued message that starts a fresh agent answers it once: worker test
      `eviction-restored-session-prompt.test.ts` (degraded restore, transcript-only), red on main (2 turns).
- [x] Instant fresh start carries the queued message: container recovery test and unit tests.
- [x] A later submit of the same row gets `200 duplicate`, no second model turn: `queued_prompt_start_test.go`.
- [x] SAM never hears "accepted" before the turn is on disk (disk copied at the positive reply, then a restart
      from that copy resumes the turn): `accepted_turn_on_record_test.go` for follow-up prompts and starts.
- [x] A failed save refuses the prompt, leaves the receipt Accepted and the host ready; the retry is taken.
- [x] A repeated delivery is not answered positively before its turn is saved.
- [x] Housekeeping prompts and own machines accept without a marker.

## Notes

- Merged main (with #3391) into the branch with a merge commit; the merged tree differs from main only by this
  branch's two commits.
