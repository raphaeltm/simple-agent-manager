# Inbox item pane is cramped at tablet width

## Problem

At 768px wide the Inbox shows the nav sidebar, the list and the item pane side by side. The item
pane gets about 160 CSS px, so an item's title and body wrap to two or three words per line.

## Context

Seen in the Playwright audit screenshot `inbox-archived-tablet-768x1024.png` while working on
PR #3252 (Library `/pr-evidence/3252/`). It predates that PR: the three-column layout switches on at
the `md` breakpoint.

## Acceptance Criteria

- [ ] At 768px the item opens full width (or the list collapses) so body text has a readable measure
- [ ] Playwright audit asserts the item pane is at least a readable width at 768px and 1024px
- [ ] Desktop (1280px) and phone (375px) layouts are unchanged
