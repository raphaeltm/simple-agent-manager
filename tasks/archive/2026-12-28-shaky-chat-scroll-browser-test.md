# The browser test "the list stops following the end of a chat" is shaky on CI

## Problem

`apps/web/tests/playwright/sam-notice-rows-audit.spec.ts:516`, desktop, after `wheel` and after `keydown`,
failed in one CI run of PR #3324 (run 52210226440, second attempt): the list had moved by 332 and 320 pixels
where at most 60 are allowed. The first attempt of the same commit passed, and so did 24 runs on a faster
machine. That PR does not touch chats.

It may be more than timing: if the list can still jump to the end after the person scrolled up, people see
that too. Check that before changing the test.

## Cause

The list component (react-virtuoso) plans a smooth scroll to the end when a new row arrives, and runs it at
its next refresh, even if the reader has scrolled up in between. On a CPU slowed down four times that is up
to about half a second later. The test scrolled up inside that moment. Logging every `scrollTo` call showed
the late call. A person can meet it only by scrolling within that half second of a new row.

The test now waits until the list has arrived at the end and that movement is over, and scrolls then. It
still fails in all six variants when `useStayAtEndWhenChatEnds` keeps watching after the reader took over.

## Acceptance criteria

- [x] The cause is known: the test's timing, or the list following the end although the person scrolled
- [x] The test passes 20 times in a row with the CPU slowed down four times (40 of 40)
