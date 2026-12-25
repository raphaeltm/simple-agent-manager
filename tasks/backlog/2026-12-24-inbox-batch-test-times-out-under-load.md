# Inbox batch test times out when the whole suite runs at once

## Problem

`apps/web/tests/unit/pages/inbox-batch.test.tsx`, first test ("reads every page in big pages, so
filters and counts cover items past the first page"), fails with `Test timed out in 5000ms` when
`pnpm test` runs every package at the same time on a loaded machine. It renders 105 inbox rows in
jsdom and is the first test in the file, so it also pays for the first render of the page.

## Context

Seen twice on a development workspace during Inbox v2 work, on 2026-12-24:

- slice 1 (`.tmp/s1/full-suite.log`): failed, the file took 25.3 s; the rerun passed at 16.8 s
- slice 2 (`.tmp/s2/full2.log`): failed at 7.1 s, the file took 30.7 s

Alone, the test takes about 1.5 s and the file about 9 s (19 of 19 pass, three runs in a row). It
has not failed in CI. Two other tests in the file take 1.7 s to 2.5 s alone ("stops reading at 150
items exactly", "a closing page sends the first 100 with keepalive"), so they have the same
exposure. The slice 2 changes to the list row are not the cause: the slice 1 failure predates them.

## Acceptance Criteria

- [ ] The three large-list tests in `inbox-batch.test.tsx` pass in a full `pnpm test` on a loaded
      machine, five runs in a row
- [ ] The fix reduces what the test waits on (for example fewer rows where the count is not the
      point, or awaiting the specific request instead of the whole render), and raises a timeout
      only for a test whose size is the point, with the reason in a comment
- [ ] No assertion is weakened: the page-size and 150-item limits are still read from the real
      constants
