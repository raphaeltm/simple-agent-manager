# Record a grantee's archive of a declined permission

## Problem

When a grantee of a shared chat archives a permission they declined by replying from the inbox
(`archiveDeclinedPermission`, `packages/operations/src/inbox-declined-permission.ts`), no
`session.shared_answer` activity event is written. The pending-permission archive
(`archiveInteractionAttention`, `apps/api/src/routes/chat-attention.ts`) and question archive do
write one through `recordSharedSessionAnswer` (`apps/api/src/services/session-access.ts`), so the
session owner sees who archived. The declined-permission path stamps
`inbox_replies.archived_at` directly in the operations layer, which has no port for that audit
write.

Authorization is not affected: attention items resolve only for session writers
(`resolveInboxItem`, `packages/operations/src/inbox-item-core.ts`), so a reader or non-member gets
404 (covered by `apps/api/tests/workers/inbox-declined-permission-archive.test.ts`).

## Context

Found by the security reviewer on the PR that made declined permissions archivable (LOW). Deferred
because adding the port method grows `packages/operations/src/ports.ts` (641 lines), which the
file-size rule requires splitting first.

## Acceptance Criteria

- [ ] Split `packages/operations/src/ports.ts` below 500 lines (barrel kept for imports)
- [ ] Archiving a declined permission as a grantee records `session.shared_answer` with
      `{ markerId, archived: true, ownerUserId, grantId }`; the owner's archive records nothing
- [ ] A Workers test drives a grantee archive through the real route and reads the activity event
