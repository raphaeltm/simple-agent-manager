# Inbox v2, slice 2: files always in reach

## Problem

Slice 1 (PR #3256) put files into agent responses and made item edits visible. A file is
still only reachable by scrolling to the message that carries it: a long item has no one
place that lists what the agent handed over, the list row does not say an item has files,
and a returning reader cannot see at a glance where the new part starts or that their own
reply is still with the agent.

The design review (Library file `01MAK5JBV8QGGZPADQ4A214RDA`, inbox item
`ask:01MAK5MPP5N7K7N290HKVZR7BA`) proposed five slices. Raphaël approved all recommended
options (D1 to D6) on 2026-12-24: "Go ahead and build it and ship it when green." This task
is slice 2. It also closes the update-note paging gap deferred from slice 1
(`tasks/backlog/2026-12-24-inbox-update-note-paging.md`, a CodeRabbit finding on #3256).

## Scope

In:

1. A paperclip button with a count in the item's top bar (decision D1). It opens "Files in
   this item": a bottom sheet on a phone, a side panel on desktop. Every Library file the
   agent attached to the ask or to a response, newest first, with when it was added. A row
   opens the file's preview; an arrow closes the panel and shows the message it came from.
2. A file count on list rows.
3. A "New since your reply" line above the first thing the agent did since the reader's
   last reply (decision D6).
4. "With the agent. It has not responded yet." at the end of the conversation while the
   reader's reply is with the agent. No new item status (rule 79): the line is derived from
   `withAgent` and the reply's delivery state.
5. Older update notes can be read: a third conversation cursor through the read path, the
   REST route, `inbox_read get` and the item view.

Out (later slices): PDF covers, video posters, markdown embeds, one card for chat and inbox
(slice 3); the person's own attachments, previewable and listed in the files panel
(slice 4); Context with the chat renderer (slice 5).

Must not ship: the prototype route `/prototype/inbox-v2` and
`apps/web/src/pages/inbox-v2-prototype/` (review branch only).

## Research findings

- **Where an item's files are stored.** The ask's links are `asks.links_json`; a response's
  links are one D1 row in `inbox_conversation_entries` with kind `response_links`
  (`storeResponseLinks()`, `packages/operations/src/inbox-conversation-entries.ts`); an
  update note records the links an edit added (`addedLinks`), which are then part of the
  ask's links. A person's reply attachments live in the chat and are not readable after
  sending (slice 4).
- **Responses exist on every store.** `respondToAgentInboxItem()`
  (`inbox-agent-replies.ts`) accepts ask, attention, secret and approval items, and the
  links row is keyed by `item_ref`. A count stored on `asks` would miss three stores.
- **The item read already runs one D1 batch** for conversation entries and reply
  attribution (`getInboxItem()` → `withConversationEntries()`). One more statement in that
  batch adds no round trip (rule 60).
- **The list is one statement** (`listInbox()`, `inbox-list-core.ts`): a UNION of stores,
  ranked, ordered, limited. `replyRefSql()` already builds each row's item ref in SQL. A
  correlated subquery in the select list of an ordered query can be evaluated for every
  ranked row before the sort, so the paged select must be wrapped and the subquery applied
  to the page rows only.
- **Stream continuation rule.** `readsResponseStream()` treats "no reply cursor" as "read
  responses". With a third cursor that restarts the response stream on a notes-only
  continuation. `readInboxConversation()` (`apps/api/src/services/inbox/reply-context.ts`)
  has the mirror rule for replies. Both must come from one rule that knows all three
  cursors.
- **`updatesTruncated`** is read by the web model (`hasOlderUpdateNotes`), the agent tool
  description, the API reference skill and the docs. With a cursor it says the same thing
  as "the cursor is not null": it is removed rather than kept as a second signal.
- **Web.** `InboxItemPane` has the item read (`walk.detail.data`), so the files and the
  count are available where the top bar is. `InboxConversation.tsx` is 449 lines: the turn
  components move to their own file before anything is added (rule 18). Turns carry
  `data-entry-key` (`response:<threadId>`, `update:<noteId>`, `reply:<id>`), which is how
  the panel's arrow finds a message. `InboxBatchSheet` is the existing sheet pattern
  (`useModalInteraction`, portal, SAM Glass live pane). `InboxFileLinkCard` (in
  `InboxLinks.tsx`) is the card to reuse (rules 24, 59).
- **Who can see what.** The conversation is returned only to a reader of the source chat.
  The proposal's "things to watch" says response files are visible to everyone who can see
  the item. A link is a reference the reader resolves with their own Library access, and a
  response is addressed to the item's audience (`signalAskAudience`). The files list is
  therefore part of the item read for everyone who can see the item; response text and
  update notes keep their current rule.

## Design

- **No migration, nothing new stored.** An item's files are the distinct Library file ids
  across the ask's current links and its responses' links, newest occurrence kept. Both
  the list count and the item's list are derived at read time by the same function
  (`inboxItemFiles()`), so they cannot drift. This departs from the proposal's "stored on
  write": the intent there was one list read, which holds.
- **Item read.** `InboxItemResponse.files` and `filesTruncated` (first read only) and
  `InboxItem.fileCount`. One statement reads the item's newest `inbox.itemFilesMax` (+1)
  `response_links` rows; the newest update notes are read for every reader to date ask
  files and name their message, and are returned only with the conversation as before.
  `addedAt` is null when the item has older notes than were read and none of the read
  ones added the file.
- **List read.** The paged select is wrapped; per page row one subquery returns the
  item's newest `inbox.itemFilesMax` (+1) `response_links` rows as JSON strings, parsed
  per row in the Worker (a malformed row costs only its own files, rule 50).
- **Update-note paging.** `updateCursor` in, `nextUpdateCursor` out
  (`<createdAt>:<id>`), newest first within the cap. `conversationStreams()` is the one
  rule for which streams a read advances. `hasMore` includes older notes.
- **Web.** `InboxFilesPanel` in the inbox's existing sheet shell (`InboxBatchSheet`, which
  gains a `side` option: sheet below 768px, right panel from 768px);
  `IconButton` with the count; jump by entry key, loading more pages a bounded number of
  times when the message is not on the page yet. The divider and the status line come from
  the pure model.

### Bounds (rule 81)

| Bound                                                  | Default                                          | Worst case                                                                                                                                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inbox.itemFilesMax`: response-link rows read per item | 100 (range 10 to 500)                            | Item read: 101 rows in the existing batch. List page: `listPageMax` rows x 101, only for items with that many linked responses; a typical page reads a handful. Past the cap the count shows "N+" and the panel says older files are not listed. |
| `inbox.conversationUpdatesMax`: notes per read         | 100                                              | Unchanged per read; older notes are now reachable, one page per "Show more".                                                                                                                                                                     |
| Jump to a message not loaded yet                       | `VITE_INBOX_RESPONSE_AUTO_PAGES` (10) page loads | Then the view stops at "Show more of the conversation" instead of loading without end.                                                                                                                                                           |

## Implementation checklist

### Shared and operations

- [x] `packages/shared`: `InboxItemFile`, `InboxItemResponse.files` / `filesTruncated`,
      `InboxItem.fileCount` / `filesTruncated`, `InboxConversation.nextUpdateCursor`;
      remove `updatesTruncated`
- [x] `inbox.itemFilesMax` setting (definition, limits, docs table)
- [x] `conversationStreams()` replaces `readsResponseStream()`; `reply-context.ts` uses it
- [x] `withConversationEntries()`: `updateCursor` paging, `nextUpdateCursor`, `hasMore`
- [x] Item files: `inboxItemFiles()` and the files statement; `getInboxItem()` returns
      `files`, `filesTruncated`, `item.fileCount` for every reader who can see the item
- [x] `listInbox()`: wrapped page select with the response-links subquery; `fileCount`
- [x] REST route reads `updateCursor`; `inbox_read get` accepts and describes it

### Web

- [x] Split turn components out of `InboxConversation.tsx` (separate commit)
- [x] API client, query key and model: `updateCursor`; "Show more" loads older notes;
      remove the truncation line
- [x] Model: `newSinceReplyKey()`, `threadStatusLine()`; render the divider and the line
- [x] `InboxFilesPanel` and the paperclip button with count in `InboxItemPane`
- [x] Jump from a file to its message, with bounded page loading
- [x] File count on list rows

### Tests

- [x] Real SQL (`inbox-conversation-entries.test.ts`): three pages of notes through the
      person's read and `inbox_read get`; a malformed row on a later page; another
      project's and item's notes never returned; a notes-only continuation restarts no
      other stream; files across ask and responses, de-duplicated, dated, capped with
      disclosure, isolated by project and item, malformed row skipped; reader without chat
      access gets files and no conversation
- [x] Real SQL list: `fileCount` per row for ask and non-ask stores, isolation, malformed
      links row, cap disclosure, order and paging unchanged by the wrapper
- [x] Workers capability: respond with a file, list shows the count, item read lists it
- [x] Web unit: model functions; panel open, open file, jump (loaded and not loaded);
      divider; status line; row count; older notes via "Show more"
- [x] Playwright audit at 375x667 and 1280x800, both themes: panel with many files and
      long names, empty count hidden, divider, status line; no overflow, including inside
      clipped containers (rule 56)
- [x] Mutation checks: delete each new guard once and name the test that goes red

### Docs

- [x] `apps/www/.../guides/inbox.md`, `admin-settings.md`, API reference skill, tool
      description and agent guidance for the cursor
- [x] Move `tasks/backlog/2026-12-24-inbox-update-note-paging.md` to archive with this PR

## Acceptance criteria

- [x] An item with files shows a paperclip and their number in its top bar; an item
      without files shows neither
- [x] The panel lists every Library file attached to the ask or to a response once,
      newest first, with when it was added; a file that is gone shows "No longer in the
      library"
- [x] Opening a row previews the file in place; closing returns to the conversation
- [x] The arrow closes the panel and brings the file's message into view, including when
      that message was not loaded yet
- [x] List rows show the same count the item shows
- [x] After the reader replied and the agent acted, "New since your reply" sits above the
      first thing the agent did; with no reply by the reader there is no line
- [x] While the reader's reply is with the agent the conversation ends with "With the
      agent. It has not responded yet."; a pending or unconfirmed delivery says that instead
- [x] An item with more update notes than one read returns lets the person and the agent
      read all of them; a cursor for one stream never restarts another
- [x] No horizontal overflow at 375px; 44px touch targets; both themes
- [x] The backlog task's acceptance criteria all hold

## References

- Proposal: Library `01MAK5JBV8QGGZPADQ4A214RDA` (pages 16 and 17 for the build plan)
- Slice 1: `tasks/archive/2026-12-24-inbox-v2-slice-1-files-in-responses.md`, PR #3256
- Rules: 11, 18, 24, 48, 50, 56, 59, 60, 62, 64, 65, 79, 80, 81

## Implementation notes

- The files panel reads each listed file's facts with one `GET /library/:id` (the same cached
  query the cards in the conversation use), so opening it on an item at the cap makes up to
  `inbox.itemFilesMax` small reads. Typical items have a handful.
- A stack's head row in the list summarises several items and shows no file count; each
  member row does.
- The turn under the "New since your reply" line opens with room for the line
  (`[[data-new-since]+&]:scroll-mt-12` on the turn), so the line is on screen when the item
  opens there.
- Found while cleaning up staging2 after slice 1: a problem item SAM filed could not be
  archived (403). Filed as `tasks/backlog/2026-12-24-inbox-error-item-archive-refused.md`.
