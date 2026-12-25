# Inbox v2, slice 1: files in agent responses and visible updates

## Problem

On 2026-12-24 Raphaël asked an agent to "attach the PDF here in the inbox" (item
`ask:01MAJPAJZ0PX671HEAZ9TBSST6`). The agent could not put a file in a response:
`inbox_write respond` takes only a markdown `body` (`AgentRespondInputSchema`,
`packages/operations/src/inbox-agent-replies.ts`). It used `inbox_write update`, which
edits the item's title, text and links (`updateAgentAsk()`,
`packages/operations/src/inbox-agent-core.ts`) and writes nothing into the item's
conversation. The link chip sat under the ask, several screens above the last message,
and the item opened on the person's own reply. It read as "no response, no PDF".

The design review (Library file `01MAK5JBV8QGGZPADQ4A214RDA`, inbox item
`ask:01MAK5MPP5N7K7N290HKVZR7BA`) proposed five slices. Raphaël approved all recommended
options (D1 to D6) on 2026-12-24: "Go ahead and build it and ship it when green." This
task is slice 1, which fixes the reported failure end to end. Slices 2 to 5 are separate
tasks and PRs.

## Scope

In:

1. `respond` accepts `links` (same shape and validation as filing). File links render as
   preview cards under the response; other kinds render as chips.
2. `update` records a visible update note in the same D1 batch as the edit: what changed
   (title, text, added links, removed link count) plus an optional short `note` from the
   agent. Written by SAM from the difference (decision D2: always).
3. The conversation model gains an `update` entry, rendered as a one-line note with the
   added files as cards.
4. File links in the ask render as cards (one presentational card shared with the chat's
   `DocumentCard`; rules 24 and 59).
5. The item opens at the first agent entry since the reader's own last reply (decision D6);
   a reader who has not replied starts from the last reply anyone sent.
6. Tool descriptions, agent instructions and the reply wake text say how to hand a person
   a file: upload it to the Library, then respond with a file link.

Out (later slices): the "Files in this item" sheet and the row file count (slice 2), the
"New since your reply" divider and "With the agent" status (slice 2), PDF covers and
video posters and markdown embeds (slice 3), previews of the person's own attachments
(slice 4), Context with the chat renderer (slice 5).

Must not ship: the prototype route `/prototype/inbox-v2` and
`apps/web/src/pages/inbox-v2-prototype/` (they live only on the review branch).

## Research findings

- **Responses are comment threads** in the ProjectData DO (anchor kind `inbox_item`),
  created through `ctx.ports.inboxTasks.createComment` in `respondToAgentInboxItem()`.
  The thread record has no free metadata field, and the anchored comment tables are
  covered by archive and migration-copy contracts
  (`packages/project-data/src/do/anchored-comments-migration.ts`), so adding a column
  there is the expensive option.
- **The item's conversation is read in one place**: `readInboxConversation()`
  (`apps/api/src/services/inbox/reply-context.ts`), used by the person's item read and by
  the agent's `inbox_read get`. It reads chat messages and comment threads from the DO.
- **`inbox_replies` (D1, migration 0263)** is the existing pattern for inbox ledgers
  keyed by `(project_id, item_ref)` with `ON DELETE CASCADE` from `projects`.
- **`update` already runs one D1 batch** (edit `asks`, acknowledge the observed reply),
  so a note insert guarded by the same predicate joins it atomically. `update` edits asks
  only (`agentAskId`), kinds question, review, result and task.
- **Respond works on every store** (ask, attention, secret, approval), so response links
  are keyed by `item_ref` and the response's thread id, not by ask id.
- **Link validation exists**: `checkedLinks()` (`inbox-agent-links.ts`) checks each link
  as this project's and enforces `inbox.linksMax`.
- **Web**: `conversationEntries()` (`inbox-conversation-model.ts`) merges replies and
  response threads; `InboxConversationThread` puts the answer controls on the newest
  response and scrolls to it on open (`useResponseArrivals`). `InboxLinkChips` renders
  every link as a chip. `libraryFileQueryOptions()` already reads one file's metadata
  with TanStack Query, and `LibraryFileLink` opens the in-place preview.
- **`DocumentCard`** (`project-message-view/tool-cards/DocumentCard.tsx`) mixes tool-call
  parsing with the card face. The face (icon, name, facts, image tier) can be split out
  and used by both surfaces.
- **`ask_activity`** was considered for update notes and rejected: it is the human-task
  lifecycle list, its `detail` is a flat record, and a new kind would widen a shared enum
  that the task view renders (rule 79).
- **Rules that apply**: 11 (bind `project_id` on every read and write), 31 (additive
  migration only), 50 (skip a malformed row, never fail the read), 60 (I/O budget), 62
  (tests enter through the real trigger), 65 (a capped read says so), 73 (an omitted
  optional field must not overwrite), 17, 56 and 80 (UI audit, overflow, SAM Glass), 64
  (no inline component maps), 48 (no refetch that hides content).

## Design

One new D1 table, `inbox_conversation_entries`, holds what the conversation needs beyond
chat messages and comment bodies:

| column        | meaning                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| `id`          | ULID                                                                                                         |
| `project_id`  | owner project, `ON DELETE CASCADE`                                                                           |
| `item_ref`    | the inbox item (`ask:<id>`, `attention:…`, …)                                                                |
| `kind`        | `update` or `response_links`                                                                                 |
| `thread_id`   | for `response_links`: the response's comment thread id (unique per project)                                  |
| `session_id`  | the agent chat that wrote it                                                                                 |
| `detail_json` | `update`: `{ titleChanged, textChanged, addedLinks, removedLinkCount, note }`; `response_links`: `{ links }` |
| `created_at`  | ms                                                                                                           |

- `update`: read the open ask first (same ownership guard), compute the difference, then
  add one guarded `INSERT … SELECT … WHERE EXISTS (<same guard>)` to the existing batch.
  A note is written for every successful update, including one that changes nothing
  visible, because the update still brings the item back.
- `respond`: validate links before any write; create the comment (idempotent by
  `clientMutationId`, whose digest covers the item, the body and, when there are any, the
  links: the same words with other files is a new response); then insert the links row
  keyed by `(project_id, thread_id)` with `ON CONFLICT DO NOTHING`, straight after the
  comment and before the reply re-check, so a retry repairs a failed write and never
  replaces stored links (`storeResponseLinks()`,
  `packages/operations/src/inbox-conversation-entries.ts`).
- Read: `withConversationEntries()` (same file, the table's only reader) is called by
  `getInboxItem()` and `getAgentItem()` after the port returns the page. It adds its
  statements to one D1 batch with the caller's own next query (reply attribution, or the
  agent's reply state), so an item read makes no extra round trip: the links of exactly
  the page's response threads, read only with the response stream; and, on the first read
  only, the item's newest `inbox.conversationUpdatesMax` update notes (default 100) plus
  one row to detect truncation (`updatesTruncated`). Each row is parsed on its own. A
  continuation page returns no update notes, and a reply-only one reads no entries.

As built, the names differ from the first plan: migration `0278` (0277 was taken on
main), `inbox.conversationUpdatesMax` (the cap applies to update notes only, because
response links are read exactly for the page's threads and need no cap), and the code
lives in `packages/operations/src/inbox-conversation-entries.ts` with update and cancel
split into `inbox-agent-edits.ts` (rule 18).

I/O added (rule 60): item reads +0 round trips (the entry statements ride in a batch
that already existed); `update` +1 read and +1 batched statement; `respond` with links
+1 write, +1 query for all its `file` links together and one check per other link that
needs one (bounded by `inbox.linksMax`, 20). Client: one `GET /library/:id` per distinct
file card, deduplicated by TanStack Query and shared with the preview, not retried when
the answer is 403 or 404.

Bound (rule 81): at most `inbox.conversationUpdatesMax` (100) update notes per read. An
item with more keeps its newest notes and the response says `updatesTruncated`; the item
view says the agent edited the item many times. The outer probable limit is an agent
updating one item hundreds of times; the read stays one indexed query of 101 rows, and
nothing is retried or swept. Notes are deleted with the project (cascade).

Known limit: `update` reads the item, then writes. Two updates from the same chat racing
each other could each describe its difference against the same earlier text. Both edits
and both notes are still stored, and only the item's own chat can update it, so this is
accepted.

Web: a presentational `LibraryFileCard` (icon, name on two lines, type and size, image
thumbnail) is split out of `DocumentCard`; the chat card keeps its look and behaviour.
`InboxFileLinkCard` reads the file's metadata with `libraryFileQueryOptions` and opens
the in-place preview through `LibraryFileLink`; a missing file shows "No longer
available". Three variants were weighed for where an ask's files go: (a) keep chips and
add cards only in responses (inconsistent), (b) cards for files and chips for the rest,
in the order given, under the text (chosen: same rule everywhere), (c) a files strip
under the top bar (rejected in the review, decision D1).

## Implementation checklist

### Shared types and storage

- [x] `packages/shared`: `InboxItemUpdateNote`, `InboxConversationResponse` (thread plus
      `links`), `InboxConversation.updates` and `updatesTruncated`
- [x] D1 migration `0278_inbox_conversation_entries.sql` and the drizzle table in
      `packages/worker-core/src/schema.ts`
- [x] `inbox.conversationUpdatesMax` and `inbox.updateNoteMaxChars` in the inbox settings
      registry

### Operations (`packages/operations`)

- [x] `AgentRespondInputSchema.links`; validate with `checkedLinks`; store after the
      comment; idempotent on retry
- [x] `AgentUpdateInputSchema.note`; read the ask, compute the difference, write the note
      in the batch
- [x] Omitted `links` on `respond` stores nothing; omitted fields on `update` are not
      reported as changed (rule 73)

### API (`apps/api`)

- [x] `withConversationEntries()` (operations) reads entries for both item reads, isolates
      bad rows, caps and discloses
- [x] MCP tool definitions: `links` on respond, `note` on update, descriptions
- [x] Agent guidance (`instruction-inbox-guidance.ts`) and the reply wake text
      (`send-chat.ts`) explain how to hand over a file

### Web (`apps/web`)

- [x] `LibraryFileCard` split out of `DocumentCard`; `DocumentCard` uses it
- [x] `InboxFileLinkCard` and a links block (cards for files, chips for the rest)
- [x] Conversation model: `update` entries, response `links`, newest agent entry
- [x] `InboxConversationThread`: update note turn, links under responses, controls on the
      newest agent entry
- [x] Open at the first agent entry since the reader's own last reply (else the last reply
      anyone sent); that reply when nothing is new; unchanged when nobody replied; held in
      place while files above load, until the reader touches the page
- [x] The ask's file links render as cards

### Tests

- [x] Operations on a real SQL engine: respond with links stores them; a foreign-project
      file is refused before any write; a retry does not duplicate; no links, no row
- [x] Operations: update writes one note with the right difference; a closed or foreign
      item writes no note; an update that changes nothing still writes a note; the owner
      control passes
- [x] Item reads: links attach to their response, updates are returned, a
      malformed row is skipped, another project's and another item's rows never appear,
      the cap discloses truncation
- [x] Capability test through the MCP tools (workers): respond with a file link, update,
      then the person's item read shows both
- [x] Web unit: model merge and ordering, newest agent entry, opening target
- [x] Web unit: the update note and response links render; the file card opens the preview
- [x] `DocumentCard` existing tests still pass unchanged
- [x] Playwright audit at 375x667 and 1280x800: normal, long names, many links, missing
      file, the 24 December thread; overflow assertions; both themes checked

### Docs

- [x] `apps/www/src/content/docs/docs/guides/inbox.md` and any guide that describes
      `respond` or `update`
- [x] `.claude/skills/api-reference` if it lists the tool parameters

## Acceptance criteria

- [x] An agent calling `inbox_write respond` with a Library file link produces a response
      whose file shows as a card in the item, on a phone, under the response text
- [x] An agent calling `inbox_write update` produces a visible note in the conversation
      that names what changed and shows added files
- [x] An item the agent acted on after the reader's last reply opens at the first agent
      entry since that reply
- [x] A link to another project's file is refused on `respond`, and nothing is stored
- [x] No tool call, thinking step or other chat message appears in the item
- [x] No horizontal overflow at 375px with long file names and many links
- [x] The chat's document card looks and behaves as before
- [x] The prototype route and directory are not in the diff

## References

- Proposal: Library file `01MAK5JBV8QGGZPADQ4A214RDA`; review item
  `ask:01MAK5MPP5N7K7N290HKVZR7BA`
- Idea `01M7N16AF5HDPH1ZND4D4RJ00J` (Context with the chat renderer, slice 5)
- `.claude/rules/11`, `31`, `50`, `60`, `62`, `65`, `73`, `81`, `17`, `56`, `80`
