# Inbox Archived misses some handled items

> **Reconciliation 2026-12-28:** #3263 lists permissions you declined and then archived
> (`packages/operations/src/inbox-list-core.ts`, about lines 167-200). Still open: done tasks,
> closed problems, pending permissions you archived, decided secrets and approvals, the handled-time
> label, tests per kind, and the guide note (`inbox.md`, about lines 59-61).

## Problem

The Inbox **Archived** view lists questions, reviews, results and tasks you archived or answered,
plus items still with the agent after your reply. It does not list:

- tasks marked done (`asks.status = 'done'`), including tasks you answered,
- problems closed by Retry or Resume, or that recovered while open (also `done`),
- permission requests you archived (the permission history part of `inboxItemsSql`),
- secret requests and approval requests you decided.

People treating the Inbox like email expect to find everything they handled under Archived.

## Context

Found by the task-completion validator and the performance reviewer on PR #3252 (archive newest
first). The archived filter in `packages/operations/src/inbox-list-core.ts` (`inboxItemsSql`)
selects only `archived`/`answered` asks plus with-agent items. The guide
(`apps/www/src/content/docs/docs/guides/inbox.md`, "The list") states the gap explicitly.

## Acceptance Criteria

- [ ] Decide per kind whether it belongs under Archived (done tasks, archived permissions, decided
      secrets and approvals), and record the decision
- [ ] Included kinds appear newest first by when they were handled, with a handled-time label
- [ ] Real-SQL tests in `apps/api/tests/unit/operations/inbox-operations.test.ts` cover each kind
- [ ] Guide updated to remove the "not listed yet" note
