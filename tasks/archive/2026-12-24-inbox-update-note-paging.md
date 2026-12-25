# Inbox: page back through an item's older update notes

## Problem

An inbox item's conversation returns the agent's newest update notes, up to
`inbox.conversationUpdatesMax` (100 by default), on the first read only
(`withConversationEntries`, `packages/operations/src/inbox-conversation-entries.ts`). When an
item has more, `updatesTruncated` is true and the item view says "Only its most recent edits are
shown", but neither the person nor the agent can read the older notes: there is no cursor for
them. The rows stay stored. Rule 65 asks a capped read to say how the rest can be retrieved.

## Context

Raised by CodeRabbit on PR #3256 (Inbox v2 slice 1), which introduced update notes. Deferred
from that PR because it needs a third conversation cursor through the read path, the REST route,
`inbox_read` and the web's paging model, and an item reaches the cap only after more than 100
edits by its agent. Planned with Inbox v2 slice 2, which reworks the conversation's paging
("New since your reply").

## Acceptance Criteria

- [x] A conversation read that leaves update notes out returns a cursor for the older ones
      (for example `nextUpdateCursor`), and a read with that cursor returns the next page,
      newest first within the cap, scoped by `project_id` and `item_ref`.
- [x] A continuation names the streams it advances: a cursor for one stream never restarts
      another (`readsResponseStream`, `readInboxConversation` in
      `apps/api/src/services/inbox/reply-context.ts`).
- [x] "Show more of the conversation" in the item view also loads older update notes, and the
      truncation line goes away once all are read.
- [x] `inbox_read` accepts the cursor and its description names it where it says notes were
      left out.
- [x] Tests: more notes than two pages read through the real entry points (person route and
      `inbox_read`), a malformed row in a later page is skipped, and another project's or item's
      notes are never returned.

## Outcome

Done with Inbox v2 slice 2 (`tasks/archive/2026-12-24-inbox-v2-slice-2-files-in-reach.md`):
`nextUpdateCursor` / `updateCursor` through `withConversationEntries`, the inbox route,
`inbox_read` and the item view. `updatesTruncated` and the "Only its most recent edits are
shown" line are gone; `conversationStreams` replaced `readsResponseStream`. Tests:
`apps/api/tests/unit/operations/inbox-conversation-entries.test.ts` ("older update notes").
