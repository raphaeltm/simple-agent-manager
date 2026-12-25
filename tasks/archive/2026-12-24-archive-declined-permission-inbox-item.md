# Archive a declined permission inbox item

## Problem

When a person answers an agent's permission request from the inbox by writing a reply, SAM
declines the permission and sends the reply to the agent (`rejectInboxReplyPermission`,
`apps/api/src/services/inbox/reject-reply-permission.ts`). The item then becomes a derived
"done" row built from the reply ledger (`inbox_replies.permission_rejected = 1`,
`inboxItemsSql` in `packages/operations/src/inbox-list-core.ts`).

Once the agent acts on the reply (`agent_acted_at` set by `respond`/`resolve`), the row is no
longer "with the agent", so it returns to "needs you" and stays there for good:

- The web Archive button needs `status === 'open'` (`apps/web/src/pages/inbox/InboxItemPane.tsx`).
- The server's archive (`archiveInboxItem`, `packages/operations/src/inbox-write-core.ts`)
  goes through `requireActable`, which refuses a non-open item, and the ProjectData archive
  (`archiveInteractionFromInbox`, `packages/project-data/src/do/attention.ts`) only archives
  markers with `resolved_at IS NULL`.
- Nothing in the list query ever removes a declined permission from "needs you".

Reported by Raphaël, 2026-12-24 (EffProp project, screenshot in the request chat).

## Research findings

- The declined permission's live attention marker is resolved; only D1 knows about the
  rejection (the history UNION part reads `inbox_replies` + `session_summaries`). So the
  archive must be recorded in D1. Smallest store: a nullable `archived_at` column on the
  rejection row of `inbox_replies` (additive `ALTER TABLE ADD COLUMN`).
- `readAttentionItem` (`packages/operations/src/inbox-item-core.ts`) derives status from the
  DO marker (`resolvedAt` → `done`); it must also read the D1 archive to report `archived`.
- `requireActable(..., allowRepliedPermission)` already lets a declined permission through for
  replies; archive and its Connector preflight (`prepareInboxArchive`) can reuse it.
- An archived item must not take replies (`replyToInboxItem`) and the agent cannot respond on
  it any more (`requireSourceItem` in `inbox-agent-replies.ts`), matching an archived ask.
- Badge count (`countInbox`) uses the same SQL with `forCount`; the history part must exclude
  archived rows there too.
- Web: the Archive button, bulk archive plan (`planBulkArchive`) and cleanup suggestions use
  `canAct`/`isLiveRequest`; a declined permission has `canAct: false` and kind `permission`.
  `canReply` is already true exactly for a declined permission.

## Implementation checklist

- [x] D1 migration: `inbox_replies.archived_at INTEGER` + drizzle schema
- [x] List: history part reports `archived` status, excluded from needs-you/blocking/count, shown under Archived, archive time as activity
- [x] Item read: `readAttentionItem` reports `archived` for an archived declined permission
- [x] Archive: `archiveInboxItem` + `prepareInboxArchive` accept a declined permission and stamp `archived_at` (conflict when already archived)
- [x] Agent: `requireSourceItem` refuses an archived declined permission
- [x] Web: shared `isArchivable` / declined-permission predicate; Archive button, bulk plan and cleanups use it
- [x] MCP/Connector tool description and docs mention the declined-permission archive
- [x] Tests: real-SQL operations test through list → archive → list/count/get; reply refused after archive; web predicate + pane test
- [x] Playwright visual audit of the item pane with a declined permission (mobile + desktop)
- [x] Review fixes: archive during settle sticks, reply race refused at insert, agent source check aligned, covering index, grantee audit deferred (tasks/backlog/2026-12-24-grantee-declined-permission-archive-audit.md)

## Acceptance criteria

- [x] A declined permission the agent has answered shows an Archive button in the inbox item pane
- [x] Archiving it removes it from "needs you" and the badge count, and it appears under Archived as archived
- [x] Archiving it twice is a conflict, and an archived one cannot be replied to
- [x] Open permissions, questions and results archive exactly as before
- [x] Verified end-to-end on staging with a real permission request

## References

- `.claude/rules/31-migration-safety.md`, `.claude/rules/28-credential-resolution-fallback-tests.md` (real SQL for predicates)
- `.claude/rules/17-ui-visual-testing.md`

## Notes

- Staging E2E on `staging`, commit `60e333ed2` (2026-12-25): a Claude Code Instant profile with
  `permissionMode=default` ran Bash and MCP tools without asking (claude-agent-acp 0.119.0), so it
  raised no permission. A `permissionMode=plan` profile did: its ExitPlanMode request reached the
  inbox. Replying declined it, the agent answered "OK, skipped." on the item, which brought it back
  to "needs you" as done, and Archive then moved it to Archived (not in needs you; a further reply
  got 409). Recorded in the PR's Staging video section.
