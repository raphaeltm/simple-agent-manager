# Deleted projects reappear after deletion

## Problem

Raphaël deleted a batch of projects and they kept showing up again in the project list.

## Root cause (production evidence, 2026-12-09)

- `DELETE /api/projects/:id` (`apps/api/src/routes/projects/crud.ts`) deletes the project and
  **detaches** its workspaces (`UPDATE workspaces SET project_id = NULL`) to keep workspace history.
- The 5-minute cron (`apps/api/src/scheduled/handler.ts`) still ran `migrateOrphanedWorkspaces`
  (`apps/api/src/services/workspace-migration.ts`), a one-time spec-018 (Feb 2026) migration that
  adopts every workspace with a NULL `project_id` into a project, **creating a new project** per
  (user, repository, installation) when none matches, named after the last path segment of the
  repository.
- So each deleted project was recreated on the next tick with a fresh id, holding only the old
  deleted workspaces. Deleting the copy detached them again: an endless loop.
- Production D1 (`sam-prod`): bursts of new zero-task projects for the owner at
  2026-11-25 13:46 (3) and 2026-12-08 23:50–23:52 (18), one per second. Each holds only `deleted`
  workspaces created months earlier (e.g. `voyajapp` created 2026-12-08 holds a 2026-03-18
  workspace; `defang-global` holds 254). Artifacts projects came back named after the repo URL,
  e.g. `raphops-01kx96zpgcx0z0ek8jqwf89sv2.git`. No workspace currently has a NULL project_id:
  the sweep had already re-adopted them all.
- Both workspace creators (`routes/workspaces/workspace-create.ts`, `services/instant-session.ts`)
  require a project, and no other code path nulls `workspaces.project_id`. The sweep's only input
  today is a deleted project's workspaces, so it can only ever undo a deletion.

## Fix

- [x] Remove the `orphaned_workspace_migration` sweep from the cron handler and the
      `workspacesMigrated` field from `cron.completed`.
- [x] Delete `apps/api/src/services/workspace-migration.ts` (no remaining callers).
- [x] Regression test `apps/api/tests/workers/project-delete-stays-deleted.test.ts`: real
      session-cookie `DELETE /api/projects/:id` through the worker, then two real `scheduled()`
      ticks on real D1. Asserts no project/membership for the repo is recreated, workspace history
      stays detached, and (liveness) `cron.completed` logged twice. Verified red on the pre-fix
      code (project `01M9C2QB…` recreated) and green after.
- [x] Docs: no public doc describes the sweep. `specs/018-project-first-architecture/tasks.md`
      is a historical spec record and is left untouched (rule 01 spec scope).
- [x] Staging (`sammy.party`, deploy run 48196059037 of `afd809b5`): deleted two recreated test
      projects that held workspaces with an installation id (one through the Settings UI with
      Playwright, one more through the same UI) at 00:56Z and 01:01Z. At 01:06Z both were still gone,
      their workspaces still project-less (count 0 → 2), and the cron chain had run at 01:05:44Z
      (`project_data_archive_global_sweep_cadence.last_started_at`, run 7,660, succeeded).

## Second cause found during staging: stale client cache

Right after a delete, `GET /api/projects` already omitted the project, but after a full reload the
sidebar "Recent Projects" and the dashboard cards still listed it. The shared project-list query
(`projectQueryKeys.list`) polls every 30–60 s and is persisted to IndexedDB (`projects/list` is on
the persistence allowlist), and the Settings delete flow never updated it.

- [x] `useDeleteProject` (`apps/web/src/hooks/useProjectData.ts`): filters the project out of every
      cached list on success and starts a non-blocking refetch. Used by Settings and the Projects page.
- [x] Test `apps/web/tests/unit/pages/project.test.tsx` ("removes a project deleted from settings
      from the cached sidebar list at once"): real Settings delete UI, a sidebar on the same hook and
      key, the refetch held pending. Red with the cache update disabled, green with it. It also caught
      that awaiting the invalidate blocked navigation on the list refetch; fixed.
- [x] Staging (`2de59da9`, run 48207695855): deleted from Settings at 1280×800 and 375×667; the name went from 3 and 2 mentions to 0 right after the delete and 0 after full reloads. No 5xx, console errors or overflow. Screenshots on PR #3093.

## Follow-up for the user

The 21 projects already recreated stay in the list until deleted again. Once this fix is deployed,
deleting them is permanent. Deleting before deploy just re-triggers the loop.

## Acceptance criteria

- [x] A deleted project is not recreated by any cron tick (worker test, verified discriminating)
- [x] Deleted project's workspace history is still kept (detached), not destroyed
- [x] Staging verification of the cron flow
- [x] Staging verification of the sidebar/dashboard after delete

## Reconciliation (2026-12-14)

Archived by the weekly queue reconciliation. #3093 merged on 2026-12-09 through the required merge gate, and production deploys followed. One Deploy Production run in the window failed: 48294751516 (2026-12-09 11:46Z, step "Resolve container images", on #3078's merge `d4ce01d55`). Run 48306218406 on `3819ed53b` succeeded about an hour later and superseded it. Every other non-skipped run through 49214332731 on `dcfc956cf` succeeded. 0 stale unchecked item(s) were ticked on that basis; their staging, review and release evidence is in #3093's description and comments, not re-run here.
