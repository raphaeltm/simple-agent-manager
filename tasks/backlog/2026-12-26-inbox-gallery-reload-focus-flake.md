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

- [ ] The order of events that loses the focus is reproduced with controlled timing (rule 62)
- [ ] The focus returns to the file's card in that order, or the test is corrected if the app is right
- [ ] 50 repeats of the test pass
