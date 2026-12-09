/**
 * Regression: a deleted project must stay deleted across cron sweeps.
 *
 * Production incident (2026-11-25 and 2026-12-08): `DELETE /api/projects/:id` detaches the
 * project's workspaces (`workspaces.project_id = NULL`) to keep their history. The 5-minute
 * cron then ran `migrateOrphanedWorkspaces`, a one-time spec-018 migration that adopts every
 * project-less workspace into a project, creating one per (user, repository, installation).
 * So every deleted project came back on the next tick, with a fresh id, holding only the
 * old deleted workspaces. Deleting it again detached them again, and so on.
 *
 * This drives both production entry points: the real worker route with a real session cookie,
 * then the real `scheduled()` handler, against real D1.
 */
import {
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../src/env';
import worker from '../../src/index';
import { scheduled } from '../../src/scheduled/handler';
import {
  seedInstallation,
  seedProject,
  seedSignedInUser,
  seedUser,
  seedWorkspace,
} from './helpers/seed-d1';

const bindings = env as unknown as Env;

let fixture: {
  userId: string;
  installationId: string;
  projectId: string;
  repository: string;
  workspaceIds: string[];
};
let logLines: string[];

beforeEach(async () => {
  const id = crypto.randomUUID().slice(0, 8);
  fixture = {
    userId: `project-delete-owner-${id}`,
    installationId: `project-delete-install-${id}`,
    projectId: `project-delete-project-${id}`,
    repository: `acme/widget-${id}`,
    workspaceIds: [`01KPDSTAYDELETEDA${id}`.toUpperCase(), `01KPDSTAYDELETEDB${id}`.toUpperCase()],
  };
  await seedUser(fixture.userId);
  await seedInstallation(fixture.installationId, fixture.userId);
  await seedProject(fixture.projectId, fixture.userId, fixture.installationId, {
    repository: fixture.repository,
  });
  // The shape the incident's workspaces had: long-finished workspaces that still carry the
  // repository and installation the old migration grouped on.
  for (const workspaceId of fixture.workspaceIds) {
    await seedWorkspace(workspaceId, null, fixture.userId, {
      projectId: fixture.projectId,
      status: 'deleted',
    });
    await env.DATABASE.prepare(
      'UPDATE workspaces SET repository = ?, installation_id = ? WHERE id = ?'
    )
      .bind(fixture.repository, fixture.installationId, workspaceId)
      .run();
  }

  logLines = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    logLines.push(String(line));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function deleteProject(cookie: string): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`https://api.${env.BASE_DOMAIN}/api/projects/${fixture.projectId}`, {
      method: 'DELETE',
      headers: { Cookie: cookie },
    }),
    bindings,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function cronTick(): Promise<void> {
  const ctx = createExecutionContext();
  await scheduled(createScheduledController({ cron: '*/5 * * * *' }), bindings, ctx);
  await waitOnExecutionContext(ctx);
}

async function projectsForRepository(): Promise<string[]> {
  const rows = await env.DATABASE.prepare(
    'SELECT id FROM projects WHERE user_id = ? AND repository = ? ORDER BY id'
  )
    .bind(fixture.userId, fixture.repository)
    .all<{ id: string }>();
  return rows.results.map((row) => row.id);
}

describe('deleted projects stay deleted', () => {
  it('does not recreate a project from its detached workspaces on later cron ticks', async () => {
    const cookie = await seedSignedInUser(fixture.userId);
    expect(await projectsForRepository()).toEqual([fixture.projectId]);

    const deleted = await deleteProject(cookie);
    expect(deleted.status).toBe(200);
    expect(await projectsForRepository()).toEqual([]);

    await cronTick();
    await cronTick();

    // Liveness: the sweep chain really ran to completion both times, so the absence below
    // cannot mean the cron was skipped or threw before reaching its sweeps.
    expect(logLines.filter((line) => line.includes('"cron.completed"'))).toHaveLength(2);

    expect(await projectsForRepository()).toEqual([]);
    const memberships = await env.DATABASE.prepare(
      `SELECT count(*) AS n FROM project_members m JOIN projects p ON p.id = m.project_id
       WHERE m.user_id = ? AND p.repository = ?`
    )
      .bind(fixture.userId, fixture.repository)
      .first<{ n: number }>();
    expect(memberships?.n).toBe(0);

    // The workspace history the delete deliberately keeps is still there, detached.
    const workspaces = await env.DATABASE.prepare(
      `SELECT id, project_id FROM workspaces WHERE id IN (?, ?) ORDER BY id`
    )
      .bind(...fixture.workspaceIds)
      .all<{ id: string; project_id: string | null }>();
    expect(workspaces.results).toHaveLength(2);
    expect(workspaces.results.every((row) => row.project_id === null)).toBe(true);
  });
});
