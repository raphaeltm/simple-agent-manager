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
- [ ] Staging: delete a project with workspaces, wait for cron ticks, confirm it stays deleted.

## Follow-up for the user

The 21 projects already recreated stay in the list until deleted again. Once this fix is deployed,
deleting them is permanent. Deleting before deploy just re-triggers the loop.

## Acceptance criteria

- [x] A deleted project is not recreated by any cron tick (worker test, verified discriminating)
- [x] Deleted project's workspace history is still kept (detached), not destroyed
- [ ] Staging verification of the same flow
