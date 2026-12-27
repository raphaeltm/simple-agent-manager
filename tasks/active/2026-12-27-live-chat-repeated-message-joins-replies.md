# Live chat joins two agent replies when a person repeats a message

Idea: `01MASP7EE5D3502FYRGRN0EXK6`. SAM task `01MATSEXPER5E68524N6BDK4KS`.

## Problem

In a live chat, two separate agent replies sometimes showed as one bubble. A reload showed
them apart.

## Root cause

`mergeAppend` (`apps/web/src/lib/merge-messages.ts`) dropped any incoming user row, optimistic
or confirmed, whose text matched a user message already on screen (`duplicatesConfirmed`).
When a person sent the same text twice in one chat, the second message never reached the live
transcript on any open page. On the sending page, its optimistic row was dropped too.
`chatMessagesToConversationItems` joins adjacent assistant rows into one bubble, so the reply
before and the reply after the missing message rendered as one.

Storage was correct. A reload uses `mergeReplace`, which has no content dedup. The dedup was
written for a VM echo of the prompt, but the server already drops that echo
(`persistMessageBatch`, `packages/project-data/src/do/message-batch.ts`; covered by
`apps/api/tests/workers/project-data-do.test.ts`), so the echo never reaches the browser.

PR #3278 did not cause it. Its staging run reused prompts in one chat, which made it visible.

## Checklist

- [x] Reproduce through the real socket and `ProjectMessageView`, failing on main
      (`tests/unit/components/project-message-view-repeated-message.test.tsx`)
- [x] Fix: only an optimistic row is replaced by a confirmed row with the same text, one for
      one; confirmed rows are never dropped by content
- [x] Update the old unit tests that asserted the dedup
- [x] Fix the stale `mergeReplace` comment
- [x] Web tests, typecheck, lint
- [ ] Staging: a repeated prompt with two quick replies shows two bubbles live and after reload

## Acceptance criteria

- A watching page and the sending page both show a repeated message and keep the replies
  around it apart, whatever order `message.new` and `messages.batch` arrive in.
- A batch with no message in between still joins the previous bubble (control).
- A reload shows the same transcript.

## Found, not fixed

- `mergeReplace` drops an optimistic row when any incoming row has the same role and text, so a
  repeated message's optimistic row can briefly vanish on a catch-up before its confirmed row
  arrives.
- `broadcastToBrowserSockets` skips sockets whose access check is still pending, so a frame sent
  in that window is not delivered to that socket. Not checked whether catch-up recovers it.
