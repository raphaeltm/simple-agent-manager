# A project's first chat drops back to the start screen

## Problem

After someone sends the first message in a new project, the page opens the chat and then falls
back to "What do you want to build?" with "No chats yet", although the chat is running. In a
project that already has chats, the new one is missing from the chat list for a minute or more.
A reload shows everything correctly.

## Context

Seen on staging on 2026-12-26 while testing registered machines (PR #3290). That PR does not
change the chat page or the task routes, so `main` has the same behaviour.

- `apps/web/src/pages/project-chat/useProjectChatState.ts`: `showNewChatInput` is true when the
  list has loaded and is empty, even while a chat is open (`sessionId` is set).
- The list request `GET /api/projects/:id/sessions?limit=100&scope=all&include=live` that follows
  the submit does not contain the chat that was just created.

PR #3293 made the page ask for a fresh list after sending, after a failed start and when a chat sleeps
at once. The list then has the new chat, and the symptom is gone. The first point below is still open:
the page itself would still fall back if the list lacked an open chat for another reason.

## Acceptance Criteria

- [ ] An open chat stays open when the chat list is empty or does not contain it yet
- [x] A new chat appears in the list within a few seconds, without a reload
- [ ] A test submits the first chat of a project with a list answer that lacks it, and checks that
      the conversation stays on screen
