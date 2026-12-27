import { drizzle } from 'drizzle-orm/d1';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';
import { projectsRoutes } from '../../../src/routes/projects';
import { registerArtifactsBackendFallback } from '../../../src/services/artifacts/backend';

const mocks = vi.hoisted(() => ({
  requireProjectCapability: vi.fn(),
}));

vi.mock('drizzle-orm/d1');
vi.mock('../../../src/middleware/auth', () => ({
  // Agent sign-in session guards: inert for these ordinary-session route tests.
  rejectAgentSignInSession: () => async (_c: unknown, next: () => Promise<void>) => next(),
  assertNotAgentSignInSession: () => undefined,

  requireAuth: () => vi.fn((c: any, next: any) => next()),
  requireApproved: () => vi.fn((c: any, next: any) => next()),
  getUserId: () => 'user-1',
}));
vi.mock('../../../src/middleware/project-auth', () => ({
  requireProjectCapability: mocks.requireProjectCapability,
}));
vi.mock('../../../src/services/encryption', () => ({
  encrypt: vi.fn().mockResolvedValue({ ciphertext: 'enc', iv: 'iv' }),
}));

describe('DELETE /api/projects/:id', () => {
  let app: Hono<{ Bindings: Env }>;
  /** Track every top-level db operation */
  let operations: string[];
  let selectResults: any[][];
  /** Statements collected by db.batch() */
  let batchedStatements: any[];
  let reservedDuringDelete: string | undefined;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  function buildMockDB() {
    operations = [];
    batchedStatements = [];
    reservedDuringDelete = undefined;

    // Each select().from().where() chain resolves to the next selectResults entry.
    // delete/update chains return query builder objects (collected by batch()).
    const mockDB: any = {
      select: vi.fn(() => {
        operations.push('select');
        const selectChain: any = {};
        let reservationQuery = false;
        selectChain.from = vi.fn((table: any) => {
          // Reservation and GCP-credential pre-checks answer "none" and do not consume the
          // queued results the task queries expect.
          reservationQuery = ['deployment_publish_jobs', 'credentials'].includes(
            table?.[Symbol.for('drizzle:Name')]
          );
          return selectChain;
        });
        selectChain.where = vi.fn(() => selectChain);
        selectChain.orderBy = vi.fn(() => selectChain);
        selectChain.groupBy = vi.fn(() => selectChain);
        selectChain.limit = vi.fn(() => {
          return Promise.resolve(reservationQuery ? [] : (selectResults.shift() ?? []));
        });
        // When awaited directly (without .limit()), resolve to data
        selectChain.then = (resolve: any, reject: any) => {
          return Promise.resolve(reservationQuery ? [] : (selectResults.shift() ?? [])).then(
            resolve,
            reject
          );
        };
        return selectChain;
      }),
      delete: vi.fn((...args: any[]) => {
        const tableName = args[0]?.[Symbol.for('drizzle:Name')] ?? 'unknown';
        operations.push(`delete:${tableName}`);
        const deleteChain: any = { _op: `delete:${tableName}` };
        deleteChain.returning = vi.fn(() => deleteChain);
        deleteChain.where = vi.fn(() => deleteChain);
        // Support both batch and direct await
        deleteChain.then = (resolve: any) => Promise.resolve().then(resolve);
        return deleteChain;
      }),
      update: vi.fn((...args: any[]) => {
        const tableName = args[0]?.[Symbol.for('drizzle:Name')] ?? 'unknown';
        operations.push(`update:${tableName}`);
        const updateChain: any = { _op: `update:${tableName}` };
        updateChain.set = vi.fn(() => {
          const setChain: any = { _op: `update:${tableName}` };
          setChain.where = vi.fn(() => setChain);
          setChain.then = (resolve: any) => Promise.resolve().then(resolve);
          return setChain;
        });
        return updateChain;
      }),
      insert: vi.fn(() => {
        operations.push('insert');
        const insertChain: any = {};
        insertChain.values = vi.fn(() => Promise.resolve());
        return insertChain;
      }),
      batch: vi.fn((stmts: any[]) => {
        batchedStatements = stmts;
        return Promise.resolve(mocks.requireProjectCapability.mock.results.at(-1)?.value).then(
          (project) =>
            stmts.map((stmt) =>
              stmt._op === 'delete:projects'
                ? [{ ...project, artifactsRepoId: reservedDuringDelete ?? project.artifactsRepoId }]
                : undefined
            )
        );
      }),
    };

    return mockDB;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    selectResults = [];
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const mockDB = buildMockDB();
    (drizzle as any).mockReturnValue(mockDB);

    mocks.requireProjectCapability.mockResolvedValue({
      id: 'proj-1',
      userId: 'user-1',
      name: 'Test Project',
      installationId: 'inst-1',
      repository: 'acme/repo',
      defaultBranch: 'main',
      repoProvider: 'github',
      artifactsRepoId: null,
    });

    app = new Hono<{ Bindings: Env }>();
    app.onError((err, c) => {
      const appError = err as { statusCode?: number; error?: string; message?: string };
      if (typeof appError.statusCode === 'number' && typeof appError.error === 'string') {
        return c.json({ error: appError.error, message: appError.message }, appError.statusCode);
      }
      return c.json({ error: 'INTERNAL_ERROR', message: err.message }, 500);
    });
    app.route('/api/projects', projectsRoutes);
  });

  afterEach(() => {
    consoleWarnSpy.mockRestore();
  });

  const env = {
    DATABASE: {} as any,
    R2: {
      list: vi.fn().mockResolvedValue({ objects: [], truncated: false }),
      delete: vi.fn().mockResolvedValue(undefined),
    } as any,
    PROJECT_DATA_ARCHIVE_R2: {
      list: vi.fn().mockResolvedValue({ objects: [], truncated: false }),
      delete: vi.fn().mockResolvedValue(undefined),
    } as any,
  } as Env;

  it('returns 200 and success when project is deleted', async () => {
    // select: tasks for project → no tasks
    selectResults.push([]);

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      env
    );

    expect(response.status).toBe(200);
    const body = await response.json<{ success: boolean }>();
    expect(body.success).toBe(true);

    // All mutations should go through batch
    expect(batchedStatements.length).toBeGreaterThan(0);
  });

  it('deletes child records before the project when tasks exist', async () => {
    // select: tasks for project → 2 task IDs
    selectResults.push([{ id: 'task-1' }, { id: 'task-2' }]);

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      env
    );

    expect(response.status).toBe(200);

    // With tasks: taskStatusEvents(1) + taskDependencies(2) + tasks(1) +
    // runtimeEnvVars(1) + runtimeFiles(1) + agentProfiles(1) + agentRunUsage(1) +
    // projectGithubRepositories(1) + projectGitlabRepositories(1) +
    // projectFileTags(1) + projectFiles(1) + projects(1) = 13
    const deleteOps = operations.filter((o) => o.startsWith('delete:'));
    expect(deleteOps.length).toBe(13);
  });

  it('skips task grandchild cleanup when no tasks exist', async () => {
    // select: tasks for project → empty
    selectResults.push([]);

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      env
    );

    expect(response.status).toBe(200);

    // Without tasks: tasks(1) + runtimeEnvVars(1) + runtimeFiles(1) + agentProfiles(1) +
    // agentRunUsage(1) + projectGithubRepositories(1) + projectGitlabRepositories(1) +
    // projectFileTags(1) + projectFiles(1) + projects(1) = 10
    const deleteOps = operations.filter((o) => o.startsWith('delete:'));
    expect(deleteOps.length).toBe(10);
  });

  it('nullifies workspace project_id in the batch', async () => {
    selectResults.push([]);

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      env
    );

    expect(response.status).toBe(200);

    // Verify update operation exists (workspace nullification)
    const updateOps = operations.filter((o) => o.startsWith('update:'));
    expect(updateOps.length).toBeGreaterThanOrEqual(1);

    // Update should come before the last delete (project delete) — use index-based tracking
    const deleteIndices = operations
      .map((op, i) => (op.startsWith('delete:') ? i : -1))
      .filter((i) => i >= 0);
    const lastDeleteIndex = deleteIndices[deleteIndices.length - 1];
    const updateIndices = operations
      .map((op, i) => (op.startsWith('update:') ? i : -1))
      .filter((i) => i >= 0);
    expect(updateIndices[0]).toBeLessThan(lastDeleteIndex);
  });

  it('executes all mutations via db.batch()', async () => {
    selectResults.push([{ id: 'task-1' }]);

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      env
    );

    expect(response.status).toBe(200);

    // All mutations should be collected and passed to batch
    // With 1 task: 3 grandchild + 7 child (tasks, env, files, profiles, run usage, githubRepos,
    // gitlabRepos) + 2 library deletes + 1 workspace update + 1 kept-saves update + 1 project = 15
    expect(batchedStatements.length).toBe(15);
  });

  it('calls requireProjectCapability for authorization', async () => {
    selectResults.push([]);

    await app.request('/api/projects/proj-1', { method: 'DELETE' }, env);

    expect(mocks.requireProjectCapability).toHaveBeenCalledTimes(1);
  });

  it('returns error when requireProjectCapability rejects (not owner)', async () => {
    mocks.requireProjectCapability.mockRejectedValueOnce(
      Object.assign(new Error('Project not found'), {
        statusCode: 404,
        error: 'NOT_FOUND',
        message: 'Project not found',
      })
    );

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      env
    );

    expect(response.status).toBe(404);
    const body = await response.json<{ error: string }>();
    expect(body.error).toBe('NOT_FOUND');

    // No delete operations should have been attempted
    const deleteOps = operations.filter((o) => o.startsWith('delete:'));
    expect(deleteOps.length).toBe(0);
  });

  it('performs 3 task_dependencies deletes with tasks (including cross-project)', async () => {
    // Tasks exist → should trigger 3 dependency-related deletes:
    // 1. taskStatusEvents for taskIds
    // 2. taskDependencies where taskId IN taskIds
    // 3. taskDependencies where dependsOnTaskId IN taskIds (cross-project)
    selectResults.push([{ id: 'task-1' }]);

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      env
    );

    expect(response.status).toBe(200);

    // With 1 task: taskStatusEvents(1) + taskDependencies(2) + tasks(1) +
    // runtimeEnvVars(1) + runtimeFiles(1) + agentProfiles(1) + agentRunUsage(1) +
    // projectGithubRepositories(1) + projectGitlabRepositories(1) +
    // projectFileTags(1) + projectFiles(1) + projects(1) = 13
    const deleteOps = operations.filter((o) => o.startsWith('delete:'));
    expect(deleteOps.length).toBe(13);
  });

  it('cleans up a GitHub project reservation made between authorization and deletion', async () => {
    reservedDuringDelete = 'sam-late';
    const remove = vi.fn().mockResolvedValue(true);
    selectResults.push([]);
    const res = await app.request('/api/projects/proj-1', { method: 'DELETE' }, {
      ...env,
      ARTIFACTS: { delete: remove },
    } as unknown as Env);
    expect(res.status).toBe(200);
    expect(remove).toHaveBeenCalledWith('sam-late');
  });

  it('deletes the Artifacts repo after project rows are deleted', async () => {
    const artifactsDelete = vi.fn().mockResolvedValue(true);
    mocks.requireProjectCapability.mockResolvedValueOnce({
      id: 'proj-1',
      userId: 'user-1',
      name: 'Artifacts Project',
      installationId: 'system_anonymous_trials_installation',
      repository: 'https://acct123.artifacts.cloudflare.net/git/default/artifacts-repo-1.git',
      defaultBranch: 'main',
      repoProvider: 'artifacts',
      artifactsRepoId: 'artifacts-repo-1',
    });
    selectResults.push([]);

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      {
        ...env,
        ARTIFACTS: {
          delete: artifactsDelete,
        } as any,
      }
    );

    expect(response.status).toBe(200);
    expect(artifactsDelete).toHaveBeenCalledWith('artifacts-repo-1');
    expect(artifactsDelete).toHaveBeenCalledTimes(1);
    expect(consoleWarnSpy).not.toHaveBeenCalled();
  });

  it.each(['true', 'false', undefined])(
    'deletes through the fallback with ARTIFACTS_ENABLED=%s',
    async (enabled) => {
      const hostedDelete = vi.fn().mockResolvedValue(true);
      registerArtifactsBackendFallback(
        () => ({ delete: hostedDelete, create: vi.fn(), get: vi.fn() }) as never
      );
      try {
        mocks.requireProjectCapability.mockResolvedValueOnce({
          id: 'proj-1',
          userId: 'user-1',
          name: 'Hosted Project',
          installationId: 'system_anonymous_trials_installation',
          repository: 'https://api.sam.example/git/artifacts-repo-1.git',
          defaultBranch: 'main',
          repoProvider: 'artifacts',
          artifactsRepoId: 'artifacts-repo-1',
        });
        selectResults.push([]);

        const response = await app.request(
          '/api/projects/proj-1',
          { method: 'DELETE' },
          { ...env, ARTIFACTS_ENABLED: enabled }
        );

        expect(response.status).toBe(200);
        expect(hostedDelete).toHaveBeenCalledWith('artifacts-repo-1');
        expect(consoleWarnSpy).not.toHaveBeenCalled();
      } finally {
        registerArtifactsBackendFallback(null);
      }
    }
  );

  it('logs an orphan and still deletes the project when the Artifacts binding is unavailable', async () => {
    mocks.requireProjectCapability.mockResolvedValueOnce({
      id: 'proj-1',
      userId: 'user-1',
      name: 'Artifacts Project',
      installationId: 'system_anonymous_trials_installation',
      repository: 'https://acct123.artifacts.cloudflare.net/git/default/artifacts-repo-1.git',
      defaultBranch: 'main',
      repoProvider: 'artifacts',
      artifactsRepoId: 'artifacts-repo-1',
    });
    selectResults.push([]);

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      env
    );

    expect(response.status).toBe(200);
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"event":"project_delete.artifacts_delete_unavailable"')
    );
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"action":"orphaned_artifacts_repo_on_delete"')
    );
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"repoName":"artifacts-repo-1"')
    );
  });

  it('logs an orphan and still returns success when Artifacts repo deletion fails', async () => {
    const artifactsDelete = vi
      .fn()
      .mockRejectedValue(new Error('Cloudflare Artifacts unavailable'));
    mocks.requireProjectCapability.mockResolvedValueOnce({
      id: 'proj-1',
      userId: 'user-1',
      name: 'Artifacts Project',
      installationId: 'system_anonymous_trials_installation',
      repository: 'https://acct123.artifacts.cloudflare.net/git/default/artifacts-repo-1.git',
      defaultBranch: 'main',
      repoProvider: 'artifacts',
      artifactsRepoId: 'artifacts-repo-1',
    });
    selectResults.push([]);

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      {
        ...env,
        ARTIFACTS: {
          delete: artifactsDelete,
        } as any,
      }
    );

    expect(response.status).toBe(200);
    expect(artifactsDelete).toHaveBeenCalledWith('artifacts-repo-1');
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"event":"project_delete.artifacts_delete_failed"')
    );
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"action":"orphaned_artifacts_repo_on_delete"')
    );
    expect(consoleWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"error":"Cloudflare Artifacts unavailable"')
    );
  });

  it('does not call Artifacts for GitHub-backed project deletes', async () => {
    const artifactsDelete = vi.fn().mockResolvedValue(true);
    selectResults.push([]);

    const response = await app.request(
      '/api/projects/proj-1',
      {
        method: 'DELETE',
      },
      {
        ...env,
        ARTIFACTS: {
          delete: artifactsDelete,
        } as any,
      }
    );

    expect(response.status).toBe(200);
    expect(artifactsDelete).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
  });
});
