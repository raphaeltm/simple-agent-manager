# The file a person can open again and the file the agent received can differ

## Problem

A sent attachment exists twice. `keepChatAttachments` (`apps/api/src/services/chat-attachments.ts`)
copies the staged upload to `chat-attachments/{projectId}/{sessionId}/{uploadId}` just before the
message is accepted, and that copy is what the chat and the inbox show. The workspace is sent the
staged upload itself (`transferPromptAttachments`, `apps/api/src/services/prompt-attachments.ts`,
and the task runner for a first message).

The uploader's presigned upload link pins only the length and type of the staged object. Until the
link expires they can write different bytes of the same size to it. If they do so between the copy
and the delivery, the agent works on one file and everyone reading the chat sees another. Only the
uploader can do this, and only to their own upload, so it is an integrity gap between collaborators
in a shared project, not a way into anyone else's data. The window is bounded by the upload link's
lifetime (`ATTACHMENT_PRESIGN_EXPIRY_SECONDS`, 900 seconds by default), counted from the upload
request. Inside that lifetime it also opens when a prompt is queued before it is delivered, and
when a send is refused and tried again.

A related, smaller point: the copy is readable (by a project member who knows the upload id) as
soon as it is written, a moment before the message exists. A message that is then refused leaves
that copy until the project is deleted.

## Context

Raised by CodeRabbit on PR #3264 (2026-12-25). Slice 4 made the kept copy create-only, so it can
no longer change after it is written; delivery was deliberately left as it was.

## Acceptance criteria

- [ ] The workspace receives the same bytes the kept copy holds: deliver from the kept copy when it
      exists, falling back to the staged upload when the copy failed.
- [ ] A test replaces the staged upload after the copy and asserts the delivered bytes are the
      kept ones.
- [ ] A copy whose message is refused is removed, or the read route refuses an upload id no
      message of that chat lists, without adding a Durable Object read to every card
      (see `tasks/backlog/2026-12-25-kept-chat-attachment-read-caching.md`).
- [ ] Delivery to a workspace is verified on staging for a first message, a follow-up and an inbox
      reply.
