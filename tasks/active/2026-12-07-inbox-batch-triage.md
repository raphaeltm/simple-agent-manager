# Inbox batch triage: filter, select many, archive together

## Problem

Raphaël: "My inbox is overwhelming. We need batch tools to easily filter stuff by project, by type
of message, etc. and then users should be able to easily archive many at a time." He reviewed the
prototype (`/prototype/inbox-batch`, branch `sam/inbox-overwhelming-batch-tools-ezehyw`) and said
"Build it and ship it to prod. Don't bother with staging." (2026-12-07).

Decisions from his review:

- The bulk button is always labelled **Archive** (not "Got it / Looks good").
- Live requests (permissions, secrets, approvals) are left out of a bulk archive by default; they
  expire on their own (permissions 30 min in a task / 2 h in a conversation, secrets 24 h,
  approvals 1 h). An opt-in includes them.

**Staging waiver:** explicit for this task only (quote above). Condition: strong vertical-slice
tests. The project policy store was full (100 active policies), so the waiver is recorded here and
in the PR body.

## Research findings

- `archiveInboxItem` (`packages/operations/src/inbox-write-core.ts`) already archives every store:
  asks close, secrets close as declined, approvals as denied, a permission leaves the inbox but
  stays answerable in its chat. **Archive tells no agent anything** (Raphaël 2026-11-17). The
  prototype's warning "archiving tells them you won't act" was wrong and must not ship.
- There is no unarchive. Undo exists for single items as a delayed send: `usePendingArchive`
  (`apps/web/src/components/inbox/useInbox.ts`) holds the request for `INBOX_ARCHIVE_UNDO_MS` and
  flushes on unmount / `pagehide` / hidden tab with `keepalive`. Batch archive must reuse this.
- The list is paged (`inbox.listPageSize` 25, `inbox.listPageMax` 100). Filters with counts and
  "select all matching" need every item, so the Inbox page loads pages of 100 up to a client cap
  and must disclose when the cap cuts the list (rule 65).
- `InboxRow` (shared with the quick view and Overview) renders stacks; the batch selection is an
  optional prop so the other surfaces are unchanged.
- `useInboxWalk` owns hidden items, receipts, Undo and the walk order (prev/next). Filters must
  narrow the walk order too, and batch archive must go through the walk's hide/undo path.
- Team tasks another member took are `canAct: false` and must be skipped.
- No server change is needed: every item already has its own archive route with its own
  authorization; the client sends them with bounded concurrency.

## Implementation checklist

- [x] `inbox-batch-model.ts`: filters (project, type group, agent state, age, search), facet counts,
      grouping (none/project/type/chat), bulk plan (archive / live opt-in / skipped), quick cleanups
- [x] `usePendingArchive` holds a batch: schedule(items[]), undo returns all, flush sends with
      configurable concurrency (`VITE_INBOX_ARCHIVE_CONCURRENCY`, default 4), all at once with
      keepalive on pagehide/unmount; per-item failure handling
- [x] `useInboxList` page size option for the Inbox page (100) + auto-load up to
      `VITE_INBOX_LIST_MAX_ITEMS` (default 500), with a disclosed cap
- [x] `useInboxWalk`: accept a filter predicate for the walk order; `archiveMany(items)` with one
      receipt + Undo for the whole batch
- [x] `InboxRow`: optional selection (icon becomes a checkbox; stack selects all members)
- [x] Filter bar: search, Project (cross-project only), Type, Agent, Age, Group; phone sheet;
      active pills on phone; Clear
- [x] Grouped list with group headers (select all in group, Archive all, collapse)
- [x] Selection summary (desktop right pane / phone sheet) + phone bottom bar; corrected copy for
      paused agents; live-request opt-in copy matches real archive semantics
- [x] Quick cleanups strip (thresholds configurable)
- [x] Remove prototype route and files
- [x] Docs: `apps/www/src/content/docs/docs/guides/inbox.md` (filter, group, select, bulk archive)
- [x] Tests: model unit tests; `usePendingArchive` batch (covered through the page: concurrency, settle-once, keepalive cap, unmount, Undo, failures); InboxPage vertical slice through real
      components with fetch mocked at the edge (filter → select → archive → exact archive calls,
      live requests excluded unless opted in, canAct=false skipped, Undo sends nothing, flush on
      unmount); Playwright audit at 375 and 1280

## Acceptance criteria

- [x] Filtering by project / type / agent / age / search narrows the list and the walk
- [x] Select by icon, shift range, group, all matching, quick cleanup
- [x] Archive N sends one archive request per eligible item after the Undo window; Undo sends none
- [x] Live requests excluded by default; included when opted in
- [x] Items the viewer cannot act on are never sent
- [x] Paused-agent note states archive does not tell the agent
- [x] No horizontal overflow at 375 and 1280; both themes
- [x] Prototype route and files gone

## Throughput (rule 81)

Batch size is bounded by the loaded list (cap 500 by default). Sends run 4 at a time; at ~150–300 ms
per archive request that is ~13–27 items/s, so the worst case of 500 items finishes in ~20–40 s,
in the background after the Undo window. On tab close every remaining request is sent at once with
`keepalive` (tiny `{}` bodies, well under the 64 KB keepalive quota).
