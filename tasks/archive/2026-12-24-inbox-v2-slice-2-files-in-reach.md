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
- **Item read.** `InboxItemResponse.files` (first read only), with `fileCount` and
  `filesTruncated` on the item beside it, as on a list row. One statement reads the item's newest `inbox.itemFilesMax` (+1)
  `response_links` rows; the newest update notes are read for every reader to date ask
  files and name their message, and are returned only with the conversation as before.
  `addedAt` is null when the item has older notes than were read and none of the read
  ones added the file.
- **List read.** The paged select is wrapped; per page row one subquery
  (`listRowResponseLinks`) returns a small JSON object: how many linked responses the item
  has (counted to the cap plus one), how many of them hold unreadable JSON, and the distinct
  file ids on the newest `inbox.itemFilesMax` of them. Only ids leave SQLite, so one heavily
  linked item cannot push a list statement past D1's 2 MB value limit (review finding: the
  first version selected whole link documents). A malformed row costs only its own files and
  is logged once per item (rule 50).
- **File cap.** Both reads list and count at most `inbox.itemFilesMax` files
  (`listedItemFiles`, `listRowFileCount`); past the file cap or the response cap the count
  is a minimum (`filesTruncated`), shown as "N+" on the row, the paperclip and the panel.
- **Update-note paging.** `updateCursor` in, `nextUpdateCursor` out
  (`<createdAt>:<id>`), newest first within the cap. `conversationStreams()` is the one
  rule for which streams a read advances. `hasMore` includes older notes.
- **Web.** `InboxFilesPanel` in the inbox's existing sheet shell (`InboxBatchSheet`, renamed
  `InboxSheet` now that it has two users; it gains a `side` option: sheet below 768px, right
  panel from 768px), listing 30 files at a time (`VITE_INBOX_FILES_PAGE`);
  `IconButton` with the count; jump by entry key, loading more pages a bounded number of
  times when the message is not on the page yet. The divider and the status line come from
  the pure model.

### Bounds (rule 81)

| Bound                                                                                           | Default                                                      | Worst case                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inbox.itemFilesMax`: files listed and counted per item, and linked responses read to find them | 100 (range 10 to 500)                                        | Item read: at most 501 rows in the existing batch and at most 500 files returned. List page: one bounded subquery per row; the value it returns holds at most 501 ids of at most 500 characters, about 250 KB at the ceiling and a few KB at the default (measured in `inbox-list-file-count.test.ts` with 101 responses of 100 maximum-size links: under 10 KB). Past either cap the count shows "N+" and the panel says older files are not listed. |
| Files panel rows rendered                                                                       | 30 per step (`VITE_INBOX_FILES_PAGE`)                        | Each rendered row makes one cached `GET /library/:id`, so opening the panel makes at most 30 reads, and 30 more per "Show more files"; an item at the 500-file ceiling takes 17 steps, each started by the reader.                                                                                                                                                                                                                                    |
| `inbox.conversationUpdatesMax`: notes per read                                                  | 100                                                          | Unchanged per read; older notes are now reachable, one page per "Show more".                                                                                                                                                                                                                                                                                                                                                                          |
| Jump to a message not loaded yet                                                                | `VITE_INBOX_RESPONSE_AUTO_PAGES` (10) page loads per request | Then the view stops at "Show more of the conversation" and says the message is further back. A page that fails to load ends the jump at once with a message (one attempt, no retry loop). Asking again reads ten more pages; a message 35 pages back is reached on the third request (tested).                                                                                                                                                        |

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
  query the cards in the conversation use). It renders 30 rows at a time, so opening it makes at
  most 30 small reads however many files the item has. Typical items have a handful.
- Someone who can see an item but cannot read its chat gets `conversation: null` with the
  files. For them a response's file has no arrow, and an update's file points at the request
  (`fileEntryKey`).
- Below 360px the item's place in the walk ("13/20") is kept for screen readers only: six
  44px controls and a two-digit place do not fit across a 320px phone (measured in the
  Playwright audit: 2px over).
- SonarCloud's automatic analysis reads `.sonarcloud.properties`, not
  `sonar-project.properties`, so test files count toward duplication on new code unless
  listed there by exact path. The two inbox file test files share one harness
  (`apps/web/tests/unit/pages/inbox-files-harness.tsx`) instead of being listed.
- A stack's head row in the list summarises several items and shows no file count; each
  member row does.
- The turn under the "New since your reply" line opens with room for the line
  (`[[data-new-since]+&]:scroll-mt-12` on the turn), so the line is on screen when the item
  opens there.
- Found while cleaning up staging2 after slice 1: a problem item SAM filed could not be
  archived (403). Filed as `tasks/backlog/2026-12-24-inbox-error-item-archive-refused.md`.

## Review fixes and mutation checks

All nine local reviewers returned on head `c9a668e16`; none raised a CRITICAL finding. Every
HIGH and MEDIUM finding is fixed in the branch:

- List file counts select only ids, bounded (was: whole link documents, which could pass D1's
  2 MB value limit on one heavily linked item).
- Files are capped at `inbox.itemFilesMax` on both reads; the panel renders 30 at a time.
- The jump arrow: hidden where the reader has no message to go to; ends with a message when a
  page fails; moves focus to the message; forgotten when the reader leaves the item; its page
  bound is per request.
- One update-note statement with a row-value keyset; files assembly lives in
  `inbox-item-files.ts`; one `replyDeliveryPhase` for the row hint and the closing line.
- Status line tone: neutral for work in progress, warning for a reply that may not have been
  delivered; "to the latest reply" when the agent responded before it.
- Docs: `guides/agents.md`, `guides/inbox.md`, `guides/admin-settings.md`, `reference/api.md`,
  the api-reference skill and the route header comment.

Mutation checks (each guard deleted once; the named kind of test went red; scripts were
scratch files, not committed):

- First pass, before review: 16 web guards and 25 server guards, all caught.
- Second pass, after the review fixes: 38 guards. 34 were caught at once. Of the other four,
  one was dead code and was removed (a `settled` override in `InboxConversation` that no path
  could reach), and three got a test: a link id stored as an object or a list
  (`counts only an id that is text`), a file linked many times crowding another out of the
  bounded id list (`a file linked many times does not crowd another file out of the count`),
  and the jump's page counter not resetting between requests
  (`reads as far again each time it is asked`). Re-run: all caught.
- `asks for the same message twice` asserted an empty status line at a moment a 0 ms timer
  could beat; it now observes the status line's changes in order (rule 62, controlled
  ordering).

## CodeRabbit review (head `7172e11cb`)

Seven findings, all minor. Five fixed, two answered:

- **Focus after the last "Show more files"** (`InboxFilesPanel.tsx`): the button is removed by its
  last press, and focus left on a removed element restarts at Close. Focus now moves to the
  first file the press revealed. Test: "lists a long item a page at a time".
- **Loaded older pages when a new edit arrives** (`useInboxConversation.ts`): a new reply or edit
  moves the first page and so the cursor the later pages start from; they are a new query, and
  the pages already on screen disappeared until read again. They are now carried while the new
  ones are read again as far as it takes to cover them (one read per page the person had
  loaded, plus at most one, since the page boundaries move by one entry). This was already so
  for replies and responses on `main`; the fix covers all three streams. Test: "keeps the older
  edits on screen when a new edit arrives".
- **Connector paging** (`sam_inbox_item_get`): the operation returned cursors it did not accept
  (also on `main`, for replies and responses). It now takes `replyCursor`, `responseCursor` and
  `updateCursor`. Test: the paging test runs through the Connector's input schema as well.
- **Connector response size** (`fitItemFiles()`): the Connector rejects a whole response over
  its byte cap, and the list of files is new weight in the item read. The newest files that fit
  are kept and `item.filesTruncated` says so; the item itself is never what gives way. Tests:
  "the item read through the Connector".
- **Setting description**: `inbox.conversationUpdatesMax` said "newest first"; a page holds the
  newest notes, oldest first.
- **Old browser tab against the new API** (not changed): a tab loaded before the deploy does not
  know `nextUpdateCursor`, so it shows the newest notes without the old "older edits not shown"
  line until it reloads. Keeping `updatesTruncated` only for such tabs would be a legacy field
  (rule 01); the API and the web app ship in one deploy.
- **Size of the response-link read** (not changed, bound stated): the item read selects at most
  `inbox.itemFilesMax + 1` rows of kind `response_links`, each holding one response's links
  (`inbox.linksMax` of them; an id of at most 200 characters and a label of at most 200). At the
  defaults (100 rows, 20 links) that is at most about 2 MB if every link is at its limits, and
  about 0.2 MB for ordinary labels. At both ceilings (500 rows, 100 links, every label 200
  three-byte characters) it reaches about 55 MB, which needs an administrator to raise both
  settings and an agent to write 500 responses of 100 maximal links each.

Guards removed once each, with the test that went red (`.tmp/s2/mutate3.py`, 9 of 9 caught):
nothing carried; the old first page not carried; no reading again; a carried copy winning over
a fresh one; no focus move; no size fit in the Connector; the fit keeping one file too few; the
fit not marking the item; the Connector not declaring `updateCursor`. Removing `pages` from the
read-next effect's dependencies turns four "showing the message a file came from" tests red.

Follow-up on the Connector cursors (`12818992a` → next commit): the full local API run on
`12818992a` failed 23 tests in `tests/unit/connector/protocol.test.ts` and
`tests/unit/routes/idea-write-limits.test.ts`. `responseCursor` was declared as
`number, integer, minValue(0)`, and the Connector's JSON Schema conversion refuses `minValue`
after `integer`, so building the tool catalog threw and every Connector call answered 500. The
order is now `number, minValue(0), integer`, as the other operations write it. The narrower run
made before pushing `12818992a` covered `tests/unit/operations` and `tests/unit/routes/connector`
but not `tests/unit/connector`; "constructs every operation schema" is the test that goes red.
