# Close the remaining windows around a chat start's admission

## Problem

Review of PR #3405 (wake double answer and accept window) noted three narrow cases around a chat
start's admission that it does not close. Cases 1 and 2 predate that PR; case 3 comes from the
admission step it adds:

1. Access changes while a start is running.
2. A wake's reported outcome after its queued message was admitted.
3. The refusal reason given for a cancel during admission.

None of them runs a message twice. Details are in project idea 01MB2E3M1DW7FP8DZ67S1YY27V.

## Context

Found by the security-auditor and go-specialist reviews of #3405, round 2, on 2026-12-30.

## Acceptance Criteria

- [ ] Case 1 is closed, or shown to be harmless, with a test.
- [ ] Case 2 reports the wake's real outcome, proven through the real wake path.
- [ ] Case 3 returns a refusal reason that names the cancel, and SAM does not send the message again.
- [ ] Each fix has a test that is red without it.
