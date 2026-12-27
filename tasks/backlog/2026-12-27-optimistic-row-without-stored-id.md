# An optimistic chat row can stay beside its stored row when the send names no stored id

## Problem

PR #3299 ties the sending page's optimistic row to its stored row by the id the prompt route
returns (`messageId` from durable delivery, `send-chat.ts`), and retires it on the first
confirmation by text. Two send paths get no id: the direct forward to a live agent
(`forwardPromptToLiveAgent`, used when durable delivery is off) and `resumeAndSend`
(`useConnectionRecovery.ts`). If a read that resets the window (`resetRequired`, in
`useSessionTranscript.ts` and `useWorkspaceChatSocket.ts`) brings the stored row while the
optimistic row was added during that read, neither link applies, and the message shows twice
until reload.

## Context

Found in review of PR #3299 (task `tasks/archive/2026-12-27-live-chat-repeated-message-joins-replies.md`).
Narrow: it needs a reset-required read racing a send on a path without a stored id.

## Acceptance Criteria

- [ ] Every send path that adds an optimistic row learns the stored row's id, or the reset
      merge claims the optimistic row with a confirmed row that the read newly brought
- [ ] A test drives a reset-required read racing a send and asserts one bubble
