# `update_idea` appends are silently discarded once an Idea reaches the content cap

> **Reconciliation 2026-10-26:** Criterion 3 is partly met. #2427 (`a3404a848`) added idea notes,
> stored separately in ProjectData; `update_idea` takes `note`, and its description tells agents
> to post progress as notes (`routes/mcp/tool-definitions-session-idea-tools.ts:174`), so outcomes
> no longer need the capped description. Appends are still cut silently
> (`operations/idea-core.ts:398-401`), create and update still slice title and content without
> notice (`:288,294,449`), and the result is still a bare `updated: true` (`:503`). The Connector
> tool is now at `platform-operations.ts:197`; criteria 1, 2, 4 and 5 are open.

> **Reconciliation 2026-10-12:** Not fixed; the code moved and now serves a second surface. #2293
> (`6973ceb77`) moved `create_idea` / `update_idea` into `packages/operations/src/idea-core.ts`:
> the create slice is now `:202`, the replace slice `:323` and the append SQL `:326-328`, with the
> cap from `packages/operations/src/limits.ts:33`. The `idea-tools.ts:247,394,398` lines below no
> longer exist. #2294 (`a95b46191`) exposes the same operation to the SAM Connector as
> `sam_idea_update` (`packages/operations/src/platform-operations.ts:153,228`, served by
> `apps/api/src/routes/connector-mcp.ts`). It still returns `updated: true` with no truncation
> notice (`idea-core.ts:381`). Still open: every acceptance criterion, for both surfaces. Both
> routes call the same operation, but the regression criterion below names only the MCP route.
> A fix should also be exercised through the Connector's `sam_idea_update`, because its
> registration and response translation are separate.
> Titles behave the same way. On 2026-10-12 a 215-character `update_idea` title for idea
> `01M0YZNBKSKQZ47NC0K7M8N5AX` came back `updated: true` but was stored cut at 200 characters
> (`ideaTitleMaxLength`, `limits.ts:38`). It lost its trailing "text FULL at 64 KiB" marker and
> nothing said so.

## Problem

The MCP `update_idea` tool appends in SQL:

```sql
description = CASE WHEN description IS NULL THEN ?
              ELSE substr(description || char(10) || char(10) || ?, 1, ?) END
```

The third bind is `MCP_IDEA_CONTENT_MAX_LENGTH` (default 65,536,
`apps/api/src/routes/mcp/_helpers.ts:107`; the append is at
`apps/api/src/routes/mcp/idea-tools.ts:398`). Once an Idea's description reaches the cap, every
later append is cut off in full, and the tool still reports success. `create_idea` and
replace-mode updates slice their content the same way (`idea-tools.ts:247`, `:394`) without
saying so.

Agents are told to record outcomes and evidence on Ideas (`.claude/rules/38`). On a large Idea
those records vanish, and neither the agent nor the reader can tell.

## Evidence (found during the 2026-09-30 weekly queue reconciliation)

- Idea `01M3P2E0JJNQRXX020P65ZRKEJ` ("Durable ACP interactions") reports `contentLength` exactly
  65,536. Its text ends mid-word: "(part 2 follows: decisions, pinned defaults, wire schema, slices,
  acceptance ma". Part 2 of the Fable design review is missing.
- The dormant-ACP Slice A task (`tasks/archive/2026-09-29-dormant-acp-interactions-foundation.md`)
  required appending its outcome to that Idea after PRs #2182 and #2187 merged. No such note
  exists, and the Idea's `updatedAt` (2026-09-29 13:47Z) shows it was touched after #2182 merged.
- Read-only production D1 on 2026-09-30 found four SAM Ideas at exactly 65,536 characters:
  `01M0YZNBKSKQZ47NC0K7M8N5AX` (ProjectData storage relief, priority 10, the Idea the Monday
  production health review appends to), `01M3P2E0JJNQRXX020P65ZRKEJ` (ACP interactions, priority 8),
  `01KN0340ZP7VVR08QPTDESQ5HY` (event-driven triggers) and `01KRAHJ0R7Y9N0EVS27JKYT8PF`
  (reservation-aware scheduler). `01M2TSPBDV1GDVRN9CS5A89EMH` (Jev research) has 130 characters
  left. The two live Ideas now carry a "FULL at 64 KiB" title marker so writers stop losing
  appends; remove it once this is fixed.

## Acceptance criteria (adapted 2026-12-15)

- [x] Reject an append that exceeds the cap, including separators, with a clear error directing the caller to post a note instead. Save no supplied fields.
- [x] Reject oversized create/replace content and create/update titles explicitly, without partial writes.
- [x] Describe error behavior and the existing note fallback in both MCP and Connector tools and agent-facing documentation; successful response shapes stay compatible.
- [x] Test real MCP and Connector HTTP routes on SQLite for cap overflow, oversize create/title/replace and unchanged under-cap/exact-cap controls; prove every guard discriminating.
- [x] Full ideas remain listable. Unicode boundaries use UTF-16 units consistently across validation and SQL appends.
- [x] Verify the real staging MCP tool near the content cap and the full-plan note fallback (staging2, 2026-12-15; evidence below and in the PR).
- [ ] After merge, monitor the production deploy and check health/version only (post-merge outcome belongs in the PR and SAM completion report).
- [x] Move this record to tasks/archive/ in the PR.

## References

- `.claude/rules/38-agent-feedback-and-memory.md` (agents append evidence to Ideas)
- `.claude/rules/65-capped-selection-must-rank-and-disclose.md` (a capped result must
  disclose what it dropped) applies here by analogy

## Implementation plan (2026-12-15)

The current task supersedes the original truncation-notice option: reject oversized writes
without mutation. The existing note timeline (#2427) is the recovery path; successful response
shapes stay compatible. Both MCP `ideas_write` and Connector `sam_idea_create` / `sam_idea_update`
use the shared `packages/operations/src/idea-core.ts` implementation.

- [x] Reject oversized titles, create content, replace content and combined appends (including separators).
- [x] Preserve existing values and other supplied fields on rejection; fence concurrent appends.
- [x] Update both tool descriptions and agent-facing ideas guide with error and note guidance.
- [x] Real MCP and Connector route tests on SQLite; verify every guard discriminating.
- [x] Local specialist review; lint/typecheck/build pass. Full serial root tests pass: 41 tasks, including 19,249 API tests and 5,656 web tests.
- [x] Real staging MCP near-cap verification and bounded no-VM smoke suite.
- [ ] Merge and production health/version smoke (post-merge outcome recorded in the PR and SAM completion report).
- [x] Move this record to tasks/archive/ in the PR.

## Verification and post-mortem

PR: https://github.com/raphaeltm/simple-agent-manager/pull/3144

Rejecting is the smallest complete fix: no partial saves or new success fields, and #2427's
existing note timeline stores progress without consuming plan capacity. A description snapshot
predicate also rejects stale concurrent appends; conditional status events prevent recording a
transition that lost the write. Known pre-effect conflicts release Connector request keys so the
same request can be retried safely.

The regression suite enters both real HTTP routers, uses real SQLite statements and Connector
receipts, and checks stored rows as well as error responses. The final 28-case suite passed (including full-list and Unicode controls).
Isolated compiled-output mutations proved each guard discriminating: removing length validation
failed 12 overflow cases; removing combined validation failed four append cases; removing the
snapshot predicate or conditional event insert failed both race cases; removing the pre-effect
marker failed the Connector retry case. All respective controls stayed green. Supplementary
full-list and UTF-16 boundary cases are included in the final suite.

Local reviewers: Cloudflare/constitution ADDRESSED (Connector receipt cleanup), test-engineer
PASS, task-completion/docs ADDRESSED (stale append guidance). Actual Miniflare D1 additionally
verified event batches return changes [1,1] for a winner and [0,0] for a stale snapshot, with one
event stored. No schema changes or VMs are needed.

Root cause: lossy slices and SQL substr treated caps as successful writes, preserved through
#2293's shared-operation extraction and exposed to the Connector by #2294. Existing tests did
not send over-cap values through the actual adapters or assert all acknowledged content was
stored. The permanent route tests and independent guard-removal checks implement existing rule
62's process requirement; additional standing instructions would duplicate it.

Release gates above remain explicitly pending until their PR evidence is recorded. Production
verification occurs after merge and cannot be committed as completed in this branch beforehand.

### Staging evidence (2026-12-15)

Staging2 installation job `d280ff750cb1c480fc12072c00e83965` completed successfully for runtime
commit `a7d09ff726a01a9efdab70285559ef4b47c55dbe`. Real Connector MCP create/update calls accepted
65,533 characters plus a one-character append and two separators, reaching 65,536 exactly.
A further append was refused with `invalid_input`, the configured cap and attempted length,
"Nothing was saved", and advice to post a note. Oversized title (201), create and replacement
content (65,537) were also refused. The idea REST API confirmed unchanged stored content and
title. A full plan accepted a note visible in the actual idea page; under-cap writes/read worked.
Dashboard, ideas, projects and settings loaded without page errors. The standard health,
dashboard, navigation and settings smoke suite passed 11/11. Temporary ideas were deleted and
the test PAT revoked (all HTTP 200). No VMs were provisioned.

An existing, separate Connector read-budget refusal for a full-cap plan was recorded as
[follow-up idea](https://app.simple-agent-manager.org/projects/01KHRJGANBBWGDY1NZ0KVF0D4J/ideas/01M9WM667C9V7M272C3SMPRPNX).
The read implementation is unchanged by this PR; stored-field verification used REST while all
write checks used real MCP. This final evidence update changes only the archived task record.
