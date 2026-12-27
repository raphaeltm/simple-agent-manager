# Inbox gallery: after a reload, closing a file sometimes leaves the focus nowhere

## Problem

`apps/web/tests/playwright/inbox-attachment-gallery-audit.spec.ts` › desktop › "a reload keeps the
place of a file from an older page" failed once in CI: after Escape the card of `my-sketch.png` was
on the page but not focused for 5 seconds.

## Context

- Seen 2026-12-26 in CI run 52001017108 (attempt 2) on a pull request that does not touch the inbox
  or the gallery. The same commit passed this test in attempt 1.
- 20 of 20 local repeats passed, so it depends on timing.
- The focus is returned by the `isOpen` effect in
  `apps/web/src/components/library/LibraryPreviewProvider.tsx`. It returns early when the opener is
  not connected at that moment. Not verified: a late answer to the item (the test delays it by
  700 ms) may replace the card between paging and closing, or take the focus afterwards. If so,
  a keyboard user can lose their place too, and it is not only a test problem.

## Acceptance Criteria

- [x] The order of events that loses the focus is reproduced with controlled timing (rule 62)
- [x] The focus returns to the file's card in that order, or the test is corrected if the app is right
- [x] 50 repeats of the test pass

## Outcome (2026-12-27)

The test pressed Escape as soon as the new viewer was drawn. The viewer attaches its key listener in
an effect right after it takes the focus (`useDialogFocusTrap()`), which on a busy machine was about
40 ms later in a recorded trace, so the key was lost and the viewer stayed open. The late item answer
was not involved. No person presses a key that soon after the file changes, so the test was
corrected: it waits until the viewer has the focus before the next key.

Measured with the CPU kept busy: 5 of 32 runs failed before and 0 of 60 after.
