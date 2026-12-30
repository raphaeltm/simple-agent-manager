# A message is accepted, then fails, and nobody is told

## Problem

A follow-up message can be accepted with 202 and never be answered, with nothing on the message
that says so. Two parts:

1. **An ended chat accepts messages.** `sendChat()` (`apps/api/src/services/send-chat.ts`) does not
   check whether the chat can still take one. It stores the message and answers 202. One second
   later `resolveVmPromptDeliveryTarget` (`vm-prompt-delivery-target.ts`) finds a dead target and
   the delivery fails. The app hides the composer of an ended chat, so this reaches API callers and
   a person whose page has not caught up.
2. **A failed queued message carries no mark.** The server broadcasts `deliveryState: "failed"`, but
   `userMessageDelivery()` (`apps/web/src/components/project-message-view/message-attribution.ts`)
   shows a state only for messages sent as a steer. A message that was accepted while the chat was
   being restored, and whose restore then failed, looks like any other sent message.

## Context

Seen on staging2 on 2026-12-29 while measuring the slow-request fault of Instant chats. The restore
had nothing to restore, the chat ended, and both messages sent to it (one during the restore, one
five minutes later) had been answered with 202. Refusing a lost container is not the fault here;
the missing answer to the person is.

## Acceptance criteria

- [ ] A message to a chat that has ended is refused with a readable reason, and is not stored as sent.
- [ ] A message accepted during a restore that then fails is shown as not delivered, live and after
      a reload.
- [ ] A message sent during a restore that succeeds is still delivered once.
- [ ] A sleeping chat still accepts a message and wakes.
- [ ] Tests go through the real prompt route on SQLite, and through the rendered chat.
