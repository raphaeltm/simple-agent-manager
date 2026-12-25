# Inbox archive: newest first, every recent item reachable

## Problem

Raphaël (2026-12-24): the Inbox should work like email. Once an item is answered or archived it
leaves the inbox, but it must be easy to look back at the archive, newest at the top. Today
**Archived** lists the oldest items first, and the web client loads at most 500 items
(`INBOX_LIST_MAX_ITEMS`), so recently archived items can be past the cap and effectively
unreachable. Archived also sat behind a ⋯ "More filters" menu.

## Research

- `packages/operations/src/inbox-list-core.ts` (`listInbox`) orders every filter by
  `tier, stack_anchor (MIN(created_at) per stack), stack_key, created_at, sort_ref ASC` with a
  keyset cursor. `archived` inherited that order, so the oldest archived items came first.
- The web client (`useInboxWalk`, `buildRows`/`walkOrder`) keeps server order and never re-sorts,
  so the fix belongs in the server order. One D1 statement per page either way.
- "Most recent" for an archive means the last activity on the item: `updated_at` (written on
  archive/answer/done), the latest reply (`inbox_replies.replied_at`), or the agent acting on it
  (`agent_acted_at`). `created_at` alone would put an old item archived today at the bottom.
- `apps/web/src/components/inbox/InboxFilterBar.tsx` held Archived alone in a ⋯ menu.
- Rows showed the item's age since creation, which is the wrong clock for a closed item.

## Implementation Checklist

- [x] Server: `archived` orders by newest activity (`activity_at`), stacks placed by their newest
      item, DESC keyset cursor; other filters unchanged (`listOrder()`)
- [x] Server tests on a real SQL engine: newest first, reply counts as activity, chat stack
      placement, multi-page paging with no duplicates/gaps, control that reviews stay oldest
      first; proven red with the archived branch disabled
- [x] Web: Archived is a chip in the filter row; ⋯ menu removed
- [x] Web: closed rows say "Archived/Answered/Done X ago" from the last activity (`rowAge`)
- [x] Unit tests for `rowAge`; page tests updated for the chip
- [x] Playwright: Archived newest first at 375px and 1280px, overflow checks, screenshots
- [x] Docs: inbox guide, API reference, recent product changes
- [x] Local reviewers (task-completion-validator, ui-ux-specialist, performance-reviewer)
- [x] Review fixes: activity clock is `asks.resolved_at` (recovery sweeps bump `updated_at` on
      archived rows); `activityAt` on list items; stacks show their newest member's handled time;
      items with the agent read "Replied X ago"; "just now" under a minute; Archived pinned at the
      end of the filter row (icon below lg) so it is on screen at 375/768px; tool description
- [x] Discrimination: with `activity_at` on `updated_at`, "keeps an archived problem in place when
      it recovers later" goes red
- [x] Deferred (MEDIUM): handled kinds missing from Archived →
      `tasks/backlog/2026-12-24-inbox-archived-misses-handled-kinds.md`; cramped 768px item pane
      (pre-existing) → `tasks/backlog/2026-12-24-inbox-item-pane-crushed-at-tablet-width.md`
- [x] Staging: archive an item, confirm it tops Archived; annotated MP4
- [x] PR #3252, CodeRabbit requested (Review skipped: auto reviews disabled), Codex no findings; merge and main CI follow

## Acceptance Criteria

- [x] Archived lists the most recently closed/replied item first (server test + staging)
- [x] With more than one page, paging walks newest to oldest with no duplicates (server test)
- [x] Archived is reachable from the filter row in one tap on mobile and desktop (Playwright)
- [x] Other filters keep their existing order (server control test)

## Notes

- Pinged the UX/UI review agent (task 01MAK2W1EWW4M0856XXE4N0N75) about this change.
