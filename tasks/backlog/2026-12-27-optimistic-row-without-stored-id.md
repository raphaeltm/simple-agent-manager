# An optimistic chat row can stay beside its stored row when the send names no stored id

## Problem

PR #3299 ties the sending page's optimistic row to its stored row by the id the prompt route
returns (`messageId` from durable delivery, `send-chat.ts`), on the project chat's direct send
and resume path (`resumeAndSend` in `useConnectionRecovery.ts` hands the reply to
`onDelivered`) and on the workspace page's chat (`WorkspaceChatView.tsx`).
It also retires an optimistic row when a confirmed row it has not seen before arrives with
the same text.

One send path gets no id: the direct forward to a live agent (`forwardPromptToLiveAgent`, used
when durable delivery is off). On that path, if the stored row is already in the cache when
the optimistic row is merged in (a read that resets the window, `resetRequired` in
`useSessionTranscript.ts` and `useWorkspaceChatSocket.ts`, or the gap drain in
`mergeRecentWindow`, finishing while the send was in flight), neither link applies. The message
then shows twice. The duplicate is in the persisted cache, so a reload does not clear it; only a
fresh read of the page (or cache eviction) does.

The project chat drops a failed send's optimistic row (the composer keeps the text). The
workspace page's chat keeps it, because that composer clears on failure; a retry of the same
text there can leave the failed row beside the retry's stored row.

## Context

Found in review of PR #3299 (task `tasks/archive/2026-12-27-live-chat-repeated-message-joins-replies.md`).
Narrow: it needs durable delivery off and a resetting read racing a send.

## Acceptance Criteria

- [ ] The non-durable send path returns the stored row's id, or the merge claims the optimistic
      row with a confirmed row already in the cache when nothing else could confirm it
- [ ] The workspace page's chat keeps a failed send's text for a retry and drops its row
- [ ] A test drives a resetting read racing a send on that path and asserts one bubble, live
      and after a reload
