# Kept chat attachments cannot be removed, do not expire and have no quota

## Problem

A file a person sends in a chat message or an inbox reply is copied to
`chat-attachments/{projectId}/{sessionId}/{uploadId}` (`keepChatAttachments` in
`apps/api/src/services/chat-attachments.ts`) and stays there until the project is deleted
(`deleteProjectChatAttachments`). Three things follow:

- A person cannot remove a file they sent, for example one sent by mistake. Every project member
  who can read the chat can keep opening it.
- There is no expiry and no retention setting. No bucket lifecycle rule covers the prefix.
- The files are not counted in the Library storage limit and have no quota of their own beyond
  the upload limits (by default 50 MB per file, 200 MB and 20 files per message).

A copy whose message was then refused is listed by no message, so nobody can see it, and it also
stays until the project is deleted.

## Context

Decided on 2026-12-25 for inbox v2 slice 4: the owner chose to keep sent files for the life of
the chat for now. This task records the open questions so the choice can be revisited with usage
data. A chat is never deleted alone today, so "the life of the chat" is the life of the project.

## Acceptance criteria

- [ ] Decide whether a person can remove a file they sent, who else may (chat owner, project
      admin), and what the card shows afterwards.
- [ ] Decide whether an installation admin gets a retention setting for kept chat attachments.
      If so, it goes in the typed admin settings registry, and expiry is enforced by the Worker
      or a lifecycle rule, with the card showing **No longer available**.
- [ ] Decide whether kept chat attachments count toward a storage limit, and which one.
- [ ] Decide whether copies that no message lists are cleaned up before project deletion.
- [ ] Record each decision in `apps/www/src/content/docs/docs/architecture/security.md` and
      `apps/www/src/content/docs/docs/reference/configuration.md`.
- [ ] Whatever is built has tests through the real read route: a removed or expired file returns
      `404` for the sender and for a teammate.
