# Inbox v2, slice 4: your attachments, previewable after sending

## Problem

A file a person attaches to a chat message or an inbox reply cannot be looked at again once it
is sent. The inbox shows a name and a size that do nothing when tapped; the chat shows a list of
workspace paths. The reply's text is shown as plain text, so markdown and links are not
rendered. Audio is not played anywhere: the Library preview refuses it.

Approved by Raphaël on 2026-12-24 (proposal: Library file `01MAK5JBV8QGGZPADQ4A214RDA`, decision
D3): "Keep them for the life of the chat and let you open them again, in inbox and chat."
Slices 1 to 3 are PRs #3256, #3259 and #3261.

## Research findings

1. Upload: `useAttachments` (`apps/web/src/pages/project-chat/useAttachments.ts`) asks
   `POST /api/projects/:id/tasks/request-upload` for a presigned URL and PUTs the file to R2 at
   `temp-uploads/{userId}/{uploadId}/{filename}` (`buildAttachmentR2Key`,
   `apps/api/src/services/attachment-upload.ts`). The bucket rule `expire-temp-uploads`
   (`infra/resources/storage.ts`) deletes that prefix after `tempUploadTtlDays` (default 1).
2. No route returns those bytes to a browser. `getAttachmentFromR2` is used only by the
   transfer to the workspace (`apps/api/src/services/workspace-attachments.ts`).
3. Deleted at once only for the first message of a VM task (`handleAttachmentTransfer` does not
   set `retainStaged`). Follow-ups, inbox replies and Instant first messages stay until the
   bucket rule removes them.
4. Metadata (`TaskAttachment`: uploadId, filename, size, contentType) is on the message row
   (`chat_messages.tool_metadata.attachments`) for follow-ups and inbox replies
   (`sendChat`, `apps/api/src/services/send-chat.ts`). The first message of a task is saved
   with `null` metadata (`submit-vm-task-effects.ts`, `instant-session.ts`).
5. Reading a chat: a project member with `task:read` reads any chat of the project
   (`loadSessionReadAccess`, `apps/api/src/services/inbox/port.ts`; the messages route uses
   `requireProjectAccess` plus `getSession`).
6. Chat sessions are never deleted by a person. They go with the project
   (`apps/api/src/routes/projects/crud.ts` clears `library/{projectId}/` only).
7. Inbox: `ReplyAttachments` and `ReplyTurn` (`InboxConversationTurns.tsx`) show a chip and
   plain text. `replyDisplayText` strips the generated `## Attached Files` section.
8. Chat: `chatMessagesToConversationItems` (`project-message-view/types.ts`) ignores
   `toolMetadata.attachments`; the bubble shows the path list as markdown.
9. Files in this item (`packages/operations/src/inbox-item-files.ts`) derives from D1 rows
   (`asks.links_json`, `inbox_conversation_entries` kind `response_links`) and leaves replies
   out "because they are not readable after sending". `kind` has no CHECK constraint.
10. Serving policy for user-written bytes exists (`apps/api/src/services/file-serving-policy.ts`):
    allow-list, `nosniff`, CSP, PDF signature, byte ranges. Audio is not on the list.
11. Web: `previewKindOf` (`FilePreviewContent.tsx`) has no audio; `packages/shared/src/mime.ts`
    has no audio extensions; `file-still.ts` reads audio length only for local files.
12. Slice 3's card parts (`apps/web/src/components/file-card/`) read a stored file through a
    preview URL that takes `maxBytes`. An attachment can use the same parts if its route takes
    the same parameter.

## Design

- **Keep a copy at send.** Just before a message with attachments is accepted, the API copies
  each staged object to `chat-attachments/{projectId}/{sessionId}/{uploadId}` (content type, filename
  and uploader in the object's metadata). The bucket rule does not cover that prefix. Delivery to
  the workspace is unchanged and still reads the staged copy. The copy checks for an existing
  object (`head`) and then writes (`put`), in two steps (`copyOnce`), so a retried send finds its
  copy and leaves it. Two sends racing can both write; they write the same bytes, because an
  upload id is minted by the server and staged under its uploader. A failed copy is logged and
  does not fail the send: the card then says the file is no longer available. A copy whose
  message is then refused is listed by no message and is deleted with the project.
- **One read route**: `GET /api/projects/:projectId/sessions/:sessionId/attachments/:uploadId`
  (`?maxBytes`, `?download=1`). Auth: `task:read` on the project and the session exists in it.
  The object key is built from the route's project and session, so a caller can only reach what
  was sent in a chat they may read. Served under the existing policy; anything not previewable
  is a download.
- **First messages** carry `attachments` on their row, and get the same copy.
- **Project deletion** removes `chat-attachments/{projectId}/`.
- **Audio**: audio types join the preview allow-list (API and web), the Library preview gets a
  player, and `mime.ts` learns the extensions.
- **Web**: one `SentAttachments` block (tiles for pictures and video, cards for the rest, from
  slice 3's parts) used by the inbox reply and the chat's user message; a viewer for a sent
  attachment; replies rendered as markdown.
- **Files in this item stays the agent's files.** Decided during implementation: the panel and
  the list row's count are "what the agent handed you", derived from one place under one cap.
  A person's own files show on the reply that sent them, which is where they look for them.
  Adding them to the panel would need a second writer in the reply ledger for no new ability.

Condition and signal (rule 74): the read is allowed when the file was sent in a chat the caller
may read. The signal is the object key, which the server wrote from the accepted message's own
project and session. They cannot diverge unless the server writes a wrong key; a test reads
another project's and another session's upload id and gets 404.

Bounds (rule 81): one message carries at most 20 files and 200 MB (`ATTACHMENT_*`). The copy
streams R2 to R2, three at a time (a Worker invocation may have six connections waiting on a
response), and every file is copied before the send returns; an HTTP-triggered Worker has no
wall-time limit. State the measured time for a large message in the PR.

Storage: kept attachments have no quota and live as long as the project. State this in the PR
and the result item, with the follow-up options (a retention rule on the prefix).

## Implementation checklist

### API and packages

- [x] `packages/shared/src/mime.ts`: audio extensions; audio helpers in web `file-utils`
- [x] `apps/api/src/services/chat-attachments.ts`: key builder, `keepChatAttachments`,
      `readChatAttachment`, prefix cleanup (shared with the Library's prefix cleanup)
- [x] `sendChat`: keep just before acceptance (follow-ups and inbox replies)
- [x] First message: `attachments` on the row and keep (VM submit, Instant)
- [x] Route `GET .../sessions/:sessionId/attachments/:uploadId` with range, `maxBytes`,
      `download`, HEAD
- [x] `file-serving-policy.ts`: audio types
- [x] Project deletion clears `chat-attachments/{projectId}/`
- [x] Files in this item: no change (see Design); its comment no longer says replies are
      unreadable
- [x] Tests: copy (idempotent, never overwrites, failure is logged not thrown), route
      (owner control, other project, other session, missing, range, ceiling, PDF signature,
      non-previewable is a download, active content never inline), first-message metadata,
      project deletion (`tests/workers/chat-attachments.test.ts`,
      `tests/unit/services/chat-attachments.test.ts`). The item file list has no code change,
      so it keeps its existing tests (`tests/unit/operations/inbox-list-file-count.test.ts`)

### Web

- [x] `lib/api/chat-attachments.ts`: attachment URL builders (ids are URL-encoded; the API refuses unsafe ones)
- [x] `file-card`: a stored source that is not a Library file. A stored recording's length is
      not read for a card (a Library read costs the API the whole file); it plays in the viewer
- [x] `SentAttachments` and its viewer (image, video, audio, PDF, download)
- [x] Inbox reply: markdown text, attachments as cards
- [x] Chat user message: attachments as cards, generated path list hidden
- [x] Library preview: audio player
- [x] Unit tests and Playwright audits at 375x667 and 1280x800
      (`tests/unit/components/sent-attachments.test.tsx`,
      `tests/playwright/sent-attachments-audit.spec.ts`)
- [x] Found in the audit and fixed: pictures come first so thumbnails form one row; a file that
      is gone offers no download; the reply bubble had a trailing gap under its last paragraph

### Review fixes (local reviewers, 25 Dec)

- [x] The copy is made before the message exists in every path (follow-up, inbox reply, task
      first message, Instant), and before the effect checks in `sendChat`: a card reads the
      copy as soon as the message is shown. Order proven by tests on each path
      (`send-chat-attachments.test.ts`, `instant-session.test.ts`, and
      `tests/workers/chat-attachments.test.ts` with a real Durable Object; the task test
      fails with the copy moved after the message)
- [x] A send that waits on copies is not cancelled when the client goes away: the routes
      that take files hand the send to `waitUntil` (`finishIfClientLeaves`,
      `apps/api/src/lib/wait-until.ts`; prompt, inbox reply, task submit), which gives it up
      to 30 more seconds. Chat start takes no files and is left alone
      (`chat-prompt-route-disconnect.test.ts`)
- [x] Copy: one retry from a fresh read, the staged stream is let go on failure, bytes and
      duration logged (`chat_attachments.kept`)
- [x] No copy deadline. The bound is the message's own limits (20 files, 200 MB by default),
      checked before the copy; the send already waits on R2 and Durable Object calls with no
      deadline of their own. The copy time is logged and measured on staging (see the PR)
- [x] `HEAD` ignores `Range`; the PDF signature length has one definition; a malformed
      `FILE_PREVIEW_MAX_BYTES` falls back to the default instead of switching the ceiling off
- [x] `chat-attachments` is a reserved R2 prefix (infra, API, test), so a diagnostic lifecycle
      rule can never be pointed at it
- [x] The generated "Attached Files" list has one definition in `packages/shared`
      (`ATTACHED_FILES_SECTION_START`); the app cuts only that list, so a heading the person
      typed stays
- [x] The chat hosts the sent-file viewer above its list (`SentAttachmentViewerHost`), so it
      stays open when the message's row is no longer drawn
- [x] Viewer: one download per screen, 44px download target, "Try again" when the check
      fails, the file name announced on paging, the gone text makes no claim about the agent
- [x] Reuse: `TaskAttachment`, `previewKindOf`, `FILE_CARD_BOX`, the stale time in
      `query-stale-times.ts`
- [x] More tests: HEAD answers, anonymous 401, SVG is a download, a follow-up's row lists its
      files and each opens, 20 files in one message, paged prefix cleanup, a teammate's file
      in a shared chat, an inbox reply through the real reply route
      (`tests/workers/inbox-reply-attachments.test.ts`)
- [x] Docs corrected (who can read sent files, copy timing, route reference, retention row,
      audio list) and follow-ups filed: `tasks/backlog/2026-12-25-kept-chat-attachment-read-caching.md`,
      `2026-12-25-durable-r2-prefix-cleanup-on-project-delete.md`,
      `2026-12-25-kept-chat-attachment-removal-and-expiry.md`,
      `2026-12-25-pdf-viewer-on-phones.md`
- [x] Validator follow-ups: tests for the copy's retry and the read it lets go
      (`tests/unit/services/chat-attachments.test.ts`), the ceiling's fallback
      (`file-serving-policy-ceiling.test.ts`), the reserved prefix in the API's list
      (`diagnostic-incidents.test.ts`) and the kept-alive send
      (`chat-prompt-route-disconnect.test.ts`); `chat-attachments` added to the reserved
      namespaces named in `reference/configuration.md` and `guides/self-hosting.mdx`

- [x] CodeRabbit review of `3f4ac94da` (10 findings, 3 design notes): the 416 answer is a JSON
      error; the kept copy is written create-only and a copy written for a project deleted
      meanwhile is removed (`dropCopiesOfDeletedProject`, one primary D1 read per message with
      files); typed line breaks in a reply are kept in list items and beside embeds
      (`remark-soft-breaks.ts`); the "Attached Files" cut needs the generated path of one of the
      message's files; a player or PDF sent alone is reachable by keyboard
      (`useModalInteraction`); docs say the copy and the project cleanup are best effort and
      that retention and delivery are separate. Not done here, with a reason on each thread:
      durable project cleanup (`2026-12-25-durable-r2-prefix-cleanup-on-project-delete.md`) and
      pinning delivery to the kept copy
      (`2026-12-25-deliver-chat-attachments-from-the-kept-copy.md`)
- [x] Review of those fixes (cloudflare-specialist, security-auditor, ui-ux-specialist), no
      CRITICAL or HIGH: a write that failed after landing is also removed for a deleted project;
      the "Attached Files" cut needs the exact generated section to its last character
      (`ATTACHED_FILES_SECTION_END`), so a person's own words after a look-alike list are never
      hidden; Tab is left to the browser inside a player, so its own controls are reachable; two
      files written on two lines still sit side by side
- [x] Found on staging2 with a real agent (`73587f95c`): a task's first message sent with a file
      was stored and shown twice, the second time as the agent's copy ending with the workspace
      path list. The duplicate is older than this slice (the row at submit holds the message
      alone, the agent is sent the message plus the list), but the slice promises the list is not
      shown. Fixed in `persistMessageBatch`: the agent's copy is the same message when the text
      before the generated list is a stored message that has files. Test with three copies and
      two controls in `project-data-do.test.ts`; both parts of the guard removed once. Related
      cases not reproduced: `2026-12-25-first-message-shown-twice-with-profile-instructions.md`

### Docs

- [x] `guides/chat-features.md`, `guides/inbox.md`, `guides/library.md`,
      `guides/instant-sessions.md`, `guides/collaboration.md`, `reference/configuration.md`,
      `reference/api.md`, `architecture/security.md`

## Acceptance criteria

- [ ] After sending a chat message with a picture, a PDF, a video and an audio file, each shows
      as a card under the message and opens again after a reload (staging, real upload).
- [ ] The same for an inbox reply, in the inbox item and in the chat it was sent to.
- [x] A reply's markdown renders (bold, list, link); a picture from another site stays a link.
- [x] A member of another project, and a request for another session's upload id, get 404.
- [x] An attachment whose bytes are gone shows "No longer available" and nothing breaks.
- [x] Files in this item and the list row's count are unchanged (agent files only).
- [x] A Library audio file plays in the preview.
- [ ] Delivery of attachments to the agent's workspace is unchanged.
