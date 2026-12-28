# The browser test "the list stops following the end of a chat" is shaky on CI

## Problem

`apps/web/tests/playwright/sam-notice-rows-audit.spec.ts:516`, desktop, after `wheel` and after `keydown`,
failed in one CI run of PR #3324 (run 52210226440, second attempt): the list had moved by 332 and 320 pixels
where at most 60 are allowed. The first attempt of the same commit passed, and so did 24 runs on a faster
machine. That PR does not touch chats.

It may be more than timing: if the list can still jump to the end after the person scrolled up, people see
that too. Check that before changing the test.

## Acceptance criteria

- [ ] The cause is known: the test's timing, or the list following the end although the person scrolled
- [ ] The test passes 20 times in a row with the CPU slowed down four times
