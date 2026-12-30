# Close the remaining windows around a chat start's admission

## Problem

Review of PR #3405 (wake double answer and accept window) found three narrow windows that predate
that PR and are not closed by it:

1. **Access revoked while a start is running.** A start that passed its checks keeps running if the
   person's access to the project is removed before the agent takes its first turn. The start does
   not check access again at admission.
2. **A wake refused after its queued message was admitted.** If the control plane refuses or times
   out the wake after the VM agent already took the queued message, the message has run but SAM may
   report the wake as failed.
3. **A cancel during admission is reported as `turn_not_saved`.** A stop or cancel that ends the
   prompt while its turn is being saved wins (correct), but the refusal reason SAM receives says the
   turn could not be saved rather than that it was cancelled.

## Context

Found by the security-auditor (MEDIUM 1, LOW 1) and go-specialist (LOW) reviews of #3405, round 2,
on 2026-12-30. None is a regression from #3405; all three are about which outcome is reported, not
about a message running twice.

## Acceptance Criteria

- [ ] Admission of a queued start re-checks that the chat may still run, or the window is shown to be
      harmless with a test.
- [ ] A wake whose queued message was admitted is not reported as failed, proven through the real
      wake path.
- [ ] A cancel during admission returns a refusal reason that names the cancel, and SAM does not
      resend the cancelled message.
- [ ] Each fix has a test that is red without it.
