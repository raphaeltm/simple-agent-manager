# Close the remaining windows around a chat start's admission

## Problem

Review of PR #3405 (wake double answer and accept window) noted nine narrow cases around a chat
start. Cases 3, 6, 7 and 9, and the second sentence of case 1, came from the steps it adds; the
others behave as before that PR. Cases 7 and 9 were
fixed in #3405 itself; the rest remain:

1. Access changes while a start is running. A queued start on a VM wake is also sent before SAM
   claims its delivery (an Instant wake already runs inside a claimed delivery).
2. A wake's reported outcome after its queued message was admitted.
3. The refusal reason given for a cancel during admission.
4. A start that waited for someone else's agent selection reports that selection's failure as its own.
5. A start that arrives during the agent's own crash restart is reported failed.
6. When a plain start of a chat arrives before its queued start, the queued start's recovery note is
   not sent with the message. The message is answered once, without that note.
7. Fixed in #3405: while a selection of one agent type was running, a retry of a failed selection of
   another type could be skipped as a duplicate. Selections are now counted per agent type
   (`TestARetryOfAFailedSelectionRunsWhileAnotherAgentTypeIsStillSelecting`).
8. Two orderings of a plain start and a queued start can still answer a message twice: a plain start
   that arrives (or comes back from waiting) after the queued turn has ended, and one that passes its
   check just before the queued start registers.
9. Fixed in #3405: a queued reply to a permission request could be sent as a fresh start's first
   message without the check against its request. A fresh start no longer carries such a reply; the
   runner sends it after that check (`answersPermissionRequest`, shared by both paths).

Cases 1 to 6 never run a message twice. The follow-up for case 1: claim the delivery and re-check
the sender before a queued start is sent. Details are in project idea 01MB2E3M1DW7FP8DZ67S1YY27V.

## Context

Found by the security-auditor and go-specialist reviews of #3405, rounds 2, 4 and 5, and by CodeRabbit's
review of the PR, on 2026-12-30.

## Acceptance Criteria

- [ ] Case 1 is closed, or shown to be harmless, with a test.
- [ ] Case 2 reports the wake's real outcome, proven through the real wake path.
- [ ] Case 3 returns a refusal reason that names the cancel, and SAM does not send the message again.
- [ ] Case 4: the start tries the selection itself once before reporting a failure.
- [ ] Case 5: the start waits for the crash restart and goes on from its result.
- [ ] Case 6: a queued start's recovery note replaces a pending startup note.
- [x] Case 7: selections are tracked per agent type, so another type's retry runs (fixed in #3405).
- [ ] Case 8: both orderings answer the message once, proven with controlled ordering.
- [x] Case 9: a queued reply to a permission request is never sent to a fresh start (fixed in #3405).
- [ ] Each fix has a test that is red without it.
