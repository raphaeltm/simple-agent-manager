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

## The check did a second job

Review found that the removed check also dropped an incoming *optimistic* row whose confirmed
row was already on screen. Callers hand cached rows back to a merge: `mergeRecentWindow`
(`useSessionTranscript.ts`) appends the live rows after replacing with the newest window,
`loadTranscript` (`query-options/chats.ts`) merges a refresh that started from an older
snapshot, and the reset branches merge rows added during a read. Without that check a sent
message showed twice after a reconnect catch-up, for any message, and stayed that way.

The fix keys on the message, not its text:

- An optimistic row that a confirmed row replaced is retired and never re-enters a merge
  (`retiredOptimisticIds`, `dropReplacedOptimistic` in `merge-messages.ts`).
- The durable prompt route already answers with the stored row's id (`messageId`,
  `send-chat.ts`). The sending page records it (`confirmOptimisticSend`), and any merge
  holding both rows drops the optimistic one.
- `mergeReplace` claims an optimistic row only with a confirmed row of the same text that was
  not loaded before, one for one. Its old rule (any row with the same text) hid a repeated
  message until its own row arrived.
- Once the server has named an optimistic row's stored row, only that row confirms it, and
  that row confirms nothing else. A confirmed row that already replaced one optimistic row
  never replaces a second (`claimableOptimistic`, `claimingConfirmed`, `spentConfirmedIds`).
- The resume path (`resumeAndSend`) hands the server's reply to `onDelivered`, so a message
  sent to an idle chat records its stored id too, and so does the workspace page's chat.
- A failed send's optimistic row is dropped (`discardOptimisticSend`), in the project chat and
  the workspace page's chat; the composer keeps the text. Otherwise a retry's stored row, linked to the retry, left the failed row on screen.

## Checklist

- [x] Reproduce through the real socket and `ProjectMessageView`, failing on main
      (`tests/unit/components/project-message-view-repeated-message.test.tsx`)
- [x] Fix: only an optimistic row is replaced by a confirmed row with the same text, one for
      one; confirmed rows are never dropped by content
- [x] Update the old unit tests that asserted the dedup
- [x] Fix the stale `mergeReplace` comment
- [x] Review regression: a replaced optimistic row returns as a duplicate. Retire replaced rows,
      record the stored id from the send response, claim one for one in `mergeReplace`
- [x] Component tests: a reconnect reads the stored row before the socket frame, for a new and
      a repeated message (red on the first fix commit)
- [x] Merge tests for each caller shape, one-for-one claiming, two sends with the same text,
      and each guard proven discriminating by mutation
- [x] UI review: the resume path records the stored id; a named send is not claimed by text;
      a replaced row cannot use up a newer send's claim; the component test waits up to 5 s
      for typed replies (`use-connection-recovery-delivered.test.ts`, merge tests, mutations)
- [x] Validator round 2: a gap read bringing the stored row during the send, a failed send
      then a retry, and the workspace page's chat, each red without its fix
      (`project-message-view-repeated-message.test.tsx`, `workspace-chat-view-stored-id.test.tsx`)
- [x] Playwright audit at 375x667 and 1280x800: repeated message between two socket replies,
      live and after reload, red on main's merge
      (`tests/playwright/project-chat-repeated-message-audit.spec.ts`)
- [x] Split `useSessionLifecycle.ts` under 500 lines (`useSessionWorkspacePorts.ts`)
- [x] Web tests, typecheck, lint
- [ ] Staging: a repeated prompt with two quick replies shows two bubbles live and after reload

## Acceptance criteria

- A watching page and the sending page both show a repeated message and keep the replies
  around it apart, whatever order `message.new` and `messages.batch` arrive in.
- A sent message shows once when a reconnect reads its stored row before the socket frame.
- A batch with no message in between still joins the previous bubble (control).
- A reload shows the same transcript.

## Found, not fixed

- A send answered without a stored id (the direct path to a live agent, when durable delivery
  is off), racing a read that resets the window, can leave the optimistic row beside its
  stored row. The duplicate is in the persisted cache, so it lasts until a fresh read rather
  than until a reload. Tracked in
  `tasks/backlog/2026-12-27-optimistic-row-without-stored-id.md`.
