# Project deletion can leave R2 objects behind

## Problem

Deleting a project removes its R2 objects in the background of the delete request. The route in
`apps/api/src/routes/projects/crud.ts` starts three cleanups (Library files, workspace resource
history, and files people sent in chats) and hands them to `waitUntil`. The Library and chat
attachment cleanups list and delete a page at a time (`deleteR2ObjectsUnderPrefix` in
`apps/api/src/services/r2-prefix-cleanup.ts`, page size from
`LIBRARY_PROJECT_DELETE_CLEANUP_BATCH_SIZE`).

Nothing records that the cleanup is pending. If the invocation ends before the last page (the
`waitUntil` allowance runs out, the Worker is evicted, or R2 returns an error), the remaining
objects stay in the bucket. The failure is logged (`project_delete.library_cleanup_failed`,
`project_delete.chat_attachment_cleanup_failed`) and never retried. The project row is gone, so
nothing points at the leftover objects and nothing will delete them later.

## Context

Found on 2026-12-25 while reviewing inbox v2 slice 4, which added the `chat-attachments/` prefix
to project deletion (`deleteProjectChatAttachments` in
`apps/api/src/services/chat-attachments.ts`). The same weakness already applied to the Library
prefix. Kept chat attachments have no lifecycle rule and no other cleanup, so project deletion is
the only thing that removes them.

Rule 81 applies: the page size is a batch size, not a bound on the work, and the work must finish.
State the worst case in the fix (for example a project with 100,000 objects at 1,000 per page).

## Acceptance criteria

- [ ] A project deletion records the prefixes still to be cleaned in durable storage before the
      project row is removed.
- [ ] Cleanup resumes after an interrupted or failed pass until every prefix is empty, bounded by
      time per pass, not by object count.
- [ ] A cleanup that is stuck or slow can be found from stored data, not only from logs.
- [ ] Covers Library files, kept chat attachments and workspace resource history.
- [ ] A test drives the real deletion entry point with more objects than one pass handles and
      asserts the prefix ends empty.
- [ ] The PR states throughput and worst-case completion time at the outer limit (rule 81).
