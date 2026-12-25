# Inbox v2, slice 5 of 5: an item's Context, drawn as the chat draws it

## Problem

An inbox item has a folded "Context" line: the chat messages before the agent asked, and what
the agent did since. Opened, it shows each message as one plain paragraph prefixed "You:" or
"Agent:" (`InboxContextDisclosure`, `apps/web/src/components/inbox/InboxItemView.tsx`). Markdown
is not rendered, so a reply with a list, a table or code reads as raw text. Every user-role row
is labelled "You", including the ones SAM wrote to the agent (the instruction reminder, a
delivery notice), so the reader sees ID-heavy text they never typed under their own name.

Raphaël asked on 2026-11-17 that the Context "be done with the same renderer we use in the
actual conversation" (idea `01M7N16AF5HDPH1ZND4D4RJ00J`, point 3; points 1 and 2 shipped in
November). He approved the Inbox v2 proposal on 2026-12-24 (Library file
`01MAK5JBV8QGGZPADQ4A214RDA`), where this is slice 5: Context shows the surrounding chat messages
with the real message renderer, tool runs collapsed to a count.

Slices 1 to 4: PRs #3256, #3259, #3261, #3264.

## Research findings

- **Where the data comes from.** `readAskContext` (`apps/api/src/services/inbox/ask-context.ts`)
  makes two `getLogicalTranscriptPage` reads on the ProjectData object and returns
  `InboxItemContext` (`packages/shared/src/types/inbox.ts`): `before[]` and `since.messages[]`
  of `{ id, role, content, createdAt, truncated }`, plus `since.activityCount`. It keeps
  whole messages (stored assistant rows are chunks) inside the admin-set bounds. Called by the
  inbox item read (`services/inbox/port.ts`) and the chat's attention read
  (`routes/chat-attention.ts`).
- **What the chat renders from.** `chatMessagesToConversationItems`
  (`apps/web/src/components/project-message-view/types.ts`) turns stored rows into
  `ConversationItem`s; `AcpConversationItemView` draws them. For a user-role row it needs more
  than the text: `origin === 'system'` collapses a prompt SAM injected, and the row's
  `toolMetadata` carries the SAM notice (`samNoticeForMessage`), the files sent with the message
  (slice 4), the inbox reply it answers (the "Re:" chip), delivery state and shared-access
  attribution. The context read drops all of that: `LogicalMessage` has `origin`
  (`assembleMessage`, `packages/project-data/src/do/logical-transcript-model.ts`) but
  `toMessages` in `ask-context.ts` does not pass it on, and the row's metadata is not returned.
- **Why not page the chat's own messages endpoint from the browser.** `GET .../messages` pages
  stored rows. A long reply is many rows, and tool rows count against the limit, so a page of
  rows before the ask can start mid-reply or hold no message at all. The logical transcript read
  exists to avoid exactly that. Keep it.
- **Who else reads logical transcript pages.** The Connector transcript reads and
  `task-final-assistant-message.ts`. A row's metadata must not start leaving through those, so
  the new field is opt-in per request, like `includeToolTitles`.
- **A user message is one stored row.** Only `assistant` and `thinking` rows merge
  (`MERGED_MESSAGE_ROLES`), so the first row's metadata is the message's metadata.
- **Bundle.** The inbox page does not import the chat renderer today. The open Context body is
  loaded on demand (`React.lazy`), so an item that is never unfolded costs nothing (rule 60).
- **Rules read for this slice.** 04 (UI standards), 17 (visual audit), 24 and 59 (reuse, do not
  fork), 48 (stale-while-revalidate), 50 (one malformed row must not break a list read), 51
  (runtime boundary validation), 56 (clipped overflow), 60 (budgets), 62 (tests reach the feature
  the way production does), 64 (prop identity), 80 (SAM Glass), 82 (typed cards for every
  harness).

## Design

1. **ProjectData.** `LogicalTranscriptRequest` gains `includeUserMetadata` (default false). When
   set, a user-role `LogicalMessage` carries `toolMetadata`: the row's parsed metadata object, or
   null when absent, unparseable or over a size bound. No other role ever carries it.
2. **API.** `readAskContext` asks for it and returns `origin` and `toolMetadata` on each context
   message. Same two reads as today: no new round trip.
3. **Shared.** `InboxContextMessage` gains optional `origin` and `toolMetadata`.
4. **Web.** A pure mapper turns context messages into the row shape the chat converter takes, and
   the open Context draws them with `AcpConversationItemView`: the person's bubble, the agent's
   text as markdown, a SAM notice as a notice row, an injected prompt collapsed, sent files as
   cards, the "Re:" chip. Tool runs stay one count line. A message cut by the server bound says
   so and links to the chat. The folded line keeps its counts.
5. **Agents.** The MCP item read must not start returning row metadata to agents: the
   operations layer strips the two new fields for a non-person caller, or the adapter does.

## Implementation checklist

### ProjectData and API

- [x] `userMetadataMaxChars` on the logical transcript request (absent or 0 = none); `toolMetadata` on user messages only, size-bounded, null on a malformed row
- [x] Every other caller of `getLogicalTranscriptPage` omits it (only `readAskContext` with `rowMetadata` sets it; the chat question route does not, `chat-attention-reader.test.ts`), and a test shows no metadata leaves through the agent and Connector item read
- [x] `readAskContext` returns `origin`, and `toolMetadata` when asked (`rowMetadata`)
- [x] `InboxContextMessage` gains the optional fields; contract documented where the item read is documented
- [x] The agent-facing item read does not return row metadata
- [x] Workers test against a real ProjectData object: a chat with a person's message with files, a SAM notice row, an injected prompt, a chunked agent reply and tool rows; the item read returns each with what the renderer needs

### Web

- [x] Mapper from context messages to the chat converter's input, with unit tests
- [x] Open Context drawn with `AcpConversationItemView`; loaded on demand
- [x] Tool runs as one count line; "Since it asked" kept; a cut message marked, with a link to the chat
- [x] Rendered tests: markdown, a SAM notice is not shown as the person's bubble, an injected prompt is collapsed, sent files are cards, a cut message, nothing since, many messages
- [x] Playwright audit at 375x667 and 1280x800: normal, long text, a wide table and code, many messages, empty, a cut message; no sideways overflow inside the item (rule 56)
- [x] The prototype route `/prototype/inbox-v2` and `apps/web/src/pages/inbox-v2-prototype` are not in the diff

### Docs

- [x] Public docs that describe the inbox item's Context updated in the same commit
- [ ] Idea `01M7N16AF5HDPH1ZND4D4RJ00J` updated once merged (after the merge; nothing to commit)

## Acceptance criteria

- [x] An agent reply with a list, a table and code is rendered in Context as it is in the chat (rendered test and audit screenshot)
- [x] A row SAM wrote to the agent is never drawn as the reader's own message (rendered test, workers test, staging)
- [x] A message the person sent with files shows the files as cards that open (rendered test, staging)
- [x] Tool runs appear as a count, never as tool output (rendered test)
- [x] The item read makes no more ProjectData or D1 round trips than before (stated count, test or trace)
- [x] Row metadata does not reach the Connector transcript read or the agent's item read (tests)
- [x] No sideways overflow at 375 px with a wide table and a long unbroken line in Context (audit)
- [ ] On staging, a real item's Context is opened and matches the chat for the same messages (done after this file was archived, because the staging video is tied to the head commit: evidence in PR #3276)

## Decisions taken in review

- Stored metadata over the size bound is left out and said to be (`toolMetadataOmitted`), and the
  app draws such a message as a line linking to the chat, never a bubble: without the metadata a
  message SAM delivered could not be told from the reader's own (`userMessageMetadata`,
  `contextTurns`).
- Agent and Connector reads do not ask the Durable Object for row metadata (`rowMetadata` on the
  inbox context port), and the flag that asks is a separate argument of `getInboxItem`, never part
  of an operation's input.
- In Context a message carries no actions of its own (`messageActions={false}` on
  `AcpConversationItemView`); copying and read-aloud stay in the chat.
- Open on a phone, the panel takes the width under the agent's avatar; folded, it stays in the
  item's text column.
- A long message cut inside the generated file list shows none of the list. It is not marked as
  cut once a whole path of a file sent with the message can be read: the person's own words are
  all there (`withoutCutOffAttachedFilesList`).
- From CodeRabbit's review of `0c9c7ba6c` (three minor findings, all taken):
  - The cut list is checked against the files sent with the message. A pasted list naming other
    files stays as the person's text; where no path can be read yet, what is left of the list goes
    but the message still says it was cut.
  - A user-role message that arrives with no statement of what was stored beside it (an API older
    than the app, after an API-only rollback) is not drawn, the same line as a left-out record.
  - A picture a message names by address is a link in Context and is never requested
    (`images="link"` on `MessageBubble` and `AcpConversationItemView`), so reading an inbox item
    still contacts no other site. The chat itself is unchanged.
- Not changed: no cap on a page's total metadata (bounded by the message limit times the
  per-message bound); a stored value that is not an object is treated as no metadata, as in the
  chat; file links inside an agent's reply are not clickable in Context, as in a chat whose
  workspace is not open.

## References

- Proposal: Library file `01MAK5JBV8QGGZPADQ4A214RDA`; idea `01M7N16AF5HDPH1ZND4D4RJ00J`
- `apps/api/src/services/inbox/ask-context.ts`, `packages/project-data/src/do/logical-transcript.ts`, `logical-transcript-model.ts`
- `apps/web/src/components/inbox/InboxItemView.tsx`, `apps/web/src/components/project-message-view/AcpConversationItemView.tsx`, `types.ts`
