import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AppError } from '../../../src/middleware/error';
import * as projectDataService from '../../../src/services/project-data';

const mocks = vi.hoisted(() => {
  const task = {
    id: 'task-recoverable',
    projectId: 'proj-recoverable',
    userId: 'user-1',
    workspaceId: 'ws-recoverable',
    status: 'running',
    title: 'Recoverable prompt error',
    taskMode: 'conversation',
    executionStep: 'running',
    errorMessage: null as string | null,
    outputBranch: null as string | null,
    outputPrUrl: null as string | null,
    finalizedAt: null as string | null,
  };
  return {
    task,
    updateSets: [] as Array<Record<string, unknown>>,
    waitUntilPromises: [] as Promise<unknown>[],
  };
});

const MOCK_DATABASE_BINDING = {
  prepare: vi.fn(),
  batch: vi.fn(),
};

const MOCK_PROJECT_DATA_BINDING = {
  idFromName: vi.fn((projectId: string) => projectId),
  get: vi.fn(),
};

vi.mock('drizzle-orm/d1', () => ({
  drizzle: () => ({
    select: (selection?: Record<string, unknown>) => {
      const rows = () => {
        // S2 staleness-guard read (agent_sessions⋈nodes) — non-Instant runtime so
        // the existing `failed` callback keeps processing (guard does not engage).
        if (selection && 'updatedAt' in selection) {
          return [{ updatedAt: null, runtime: 'vm' }];
        }
        if (selection && 'nodeStatus' in selection) {
          return [{ status: 'running', nodeId: 'node-1', nodeStatus: 'running' }];
        }
        if (selection && 'chatSessionId' in selection) {
          return [{ chatSessionId: 'chat-recoverable' }];
        }
        return [{ ...mocks.task }];
      };
      const afterOrderBy = { limit: () => Promise.resolve(rows()) };
      const terminal = {
        limit: () => Promise.resolve(rows()),
        orderBy: () => afterOrderBy,
        get: () => Promise.resolve(rows()[0] ?? null),
      };
      const joinable: { leftJoin: () => typeof joinable; where: () => typeof terminal } = {
        leftJoin: () => joinable,
        where: () => terminal,
      };
      return { from: () => joinable };
    },
    update: () => ({
      set: (values: Record<string, unknown>) => {
        mocks.updateSets.push(values);
        Object.assign(mocks.task, values);
        return {
          where: () => Promise.resolve(),
        };
      },
    }),
  }),
}));

vi.mock('../../../src/services/jwt', () => ({
  verifyCallbackToken: vi
    .fn()
    .mockResolvedValue({ workspace: 'ws-recoverable', type: 'callback', scope: 'workspace' }),
}));

vi.mock('../../../src/services/project-data', () => ({
  recordActivityEvent: vi.fn().mockResolvedValue(undefined),
  stopSession: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/services/task-terminal-cleanup', () => ({
  cleanupTerminalTaskResourcesOrThrow: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/services/notification', () => ({
  getProjectName: vi.fn().mockResolvedValue('Recoverable Project'),
  notifyTaskComplete: vi.fn().mockResolvedValue(undefined),
  notifyTaskFailed: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/services/task-runner', () => ({
  cleanupTaskRun: vi.fn().mockResolvedValue(undefined),
}));

// Partial: `task-status` also exports the status SETS that other modules read at
// import time, and a wholesale mock silently drops them.
vi.mock('../../../src/services/task-status', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/task-status')>()),
  canTransitionTaskStatus: vi.fn().mockReturnValue(true),
  getAllowedTaskTransitions: vi.fn().mockReturnValue(['completed', 'failed', 'cancelled']),
  isTaskStatus: vi.fn().mockReturnValue(true),
}));

vi.mock('../../../src/routes/tasks/_helpers', () => ({
  computeBlockedForTask: vi.fn().mockResolvedValue(false),
  updateTaskExecutionStepFromCallback: vi.fn(async (_db, task, values) => {
    mocks.updateSets.push(values);
    Object.assign(mocks.task, values);
    return { ...task, ...values };
  }),
  setTaskStatus: vi.fn(async (_db, task, toStatus, _source, _workspace, options) => ({
    ...task,
    status: toStatus,
    errorMessage: options?.errorMessage ?? null,
  })),
}));

async function createTestApp(): Promise<Hono> {
  const { taskCallbackRoute } = await import('../../../src/routes/tasks/callback');
  const app = new Hono();
  app.route('/api/projects', taskCallbackRoute);
  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json(err.toJSON(), err.statusCode as 400 | 401 | 403 | 404 | 409 | 410 | 500);
    }
    return c.json(
      { error: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) },
      500
    );
  });
  return app;
}

async function postCallback(app: Hono, body: Record<string, unknown>): Promise<Response> {
  return app.request(
    '/api/projects/proj-recoverable/tasks/task-recoverable/status/callback',
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer callback-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    {
      DATABASE: MOCK_DATABASE_BINDING,
      PROJECT_DATA: MOCK_PROJECT_DATA_BINDING,
    },
    {
      waitUntil: (promise: Promise<unknown>) => {
        mocks.waitUntilPromises.push(promise);
      },
    }
  );
}

async function flushWaitUntil(): Promise<void> {
  await Promise.all(mocks.waitUntilPromises);
}

async function expectOk(res: Response): Promise<void> {
  if (res.status !== 200) {
    const body = await res.text();
    throw new Error(`expected 200, got ${res.status}: ${body}`);
  }
}

describe('task callback recoverable errors', () => {
  let app: Hono;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.task.status = 'running';
    mocks.task.taskMode = 'conversation';
    mocks.task.executionStep = 'running';
    mocks.task.errorMessage = null;
    mocks.updateSets.length = 0;
    mocks.waitUntilPromises.length = 0;
    app = await createTestApp();
  });

  it('persists recoverable execution-step errors without stopping the chat session', async () => {
    const res = await postCallback(app, {
      executionStep: 'awaiting_followup',
      errorMessage: 'Provider credits exhausted. Add credits and retry.',
    });

    await expectOk(res);
    expect(mocks.updateSets.at(-1)).toMatchObject({
      executionStep: 'awaiting_followup',
      errorMessage: 'Provider credits exhausted. Add credits and retry.',
    });
    expect(mocks.updateSets.at(-1)).not.toHaveProperty('status');
    expect(mocks.task.status).toBe('running');

    await flushWaitUntil();

    expect(projectDataService.stopSession).not.toHaveBeenCalled();
    expect(projectDataService.recordActivityEvent).toHaveBeenCalledWith(
      expect.anything(),
      'proj-recoverable',
      'task.agent_error_recoverable',
      'workspace_callback',
      'ws-recoverable',
      'ws-recoverable',
      'chat-recoverable',
      'task-recoverable',
      expect.objectContaining({
        executionStep: 'awaiting_followup',
        errorMessage: 'Provider credits exhausted. Add credits and retry.',
      })
    );
  });

  it('clears stale recoverable error messages on later execution-step callbacks', async () => {
    mocks.task.errorMessage = 'previous recoverable error';

    const res = await postCallback(app, {
      executionStep: 'awaiting_followup',
    });

    await expectOk(res);
    expect(mocks.updateSets.at(-1)).toMatchObject({
      executionStep: 'awaiting_followup',
      errorMessage: null,
    });

    await flushWaitUntil();

    expect(projectDataService.stopSession).not.toHaveBeenCalled();
    expect(projectDataService.recordActivityEvent).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'task.agent_error_recoverable',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  it('schedules terminal cleanup for failed callbacks', async () => {
    const { cleanupTerminalTaskResourcesOrThrow } =
      await import('../../../src/services/task-terminal-cleanup');

    const res = await postCallback(app, {
      toStatus: 'failed',
      reason: 'Agent prompt failed',
      errorMessage: 'fatal error',
    });

    await expectOk(res);

    await flushWaitUntil();

    expect(cleanupTerminalTaskResourcesOrThrow).toHaveBeenCalledWith(
      expect.anything(),
      'task-recoverable',
      {
        status: 'failed',
        errorMessage: 'fatal error',
        projectId: 'proj-recoverable',
        failureLogEvent: 'task.callback_terminal_cleanup_failed',
        logContext: { projectId: 'proj-recoverable', source: 'task.callback' },
        beforeSideEffect: expect.any(Function),
      }
    );
    expect(projectDataService.stopSession).not.toHaveBeenCalled();
  });

  it('accepts a repeated same-terminal callback and reruns idempotent cleanup', async () => {
    const { cleanupTerminalTaskResourcesOrThrow } =
      await import('../../../src/services/task-terminal-cleanup');
    const { setTaskStatus } = await import('../../../src/routes/tasks/_helpers');
    mocks.task.status = 'failed';
    mocks.task.errorMessage = 'fatal error';

    const res = await postCallback(app, {
      toStatus: 'failed',
      reason: 'duplicate delivery',
      errorMessage: 'fatal error',
    });

    await expectOk(res);
    expect(cleanupTerminalTaskResourcesOrThrow).toHaveBeenCalledWith(
      expect.anything(),
      'task-recoverable',
      {
        status: 'failed',
        errorMessage: 'fatal error',
        projectId: 'proj-recoverable',
        failureLogEvent: 'task.callback_terminal_cleanup_failed',
        logContext: { projectId: 'proj-recoverable', source: 'task.callback.idempotent' },
        beforeSideEffect: expect.any(Function),
      }
    );
    // Idempotency invariant: the already-terminal row is NOT written again.
    expect(setTaskStatus).not.toHaveBeenCalled();
  });
  it.each(['in_progress', 'failed'])(
    'grants startup cleanup only from the verified callback body (%s)',
    async (status) => {
      const { cleanupTerminalTaskResourcesOrThrow } =
        await import('../../../src/services/task-terminal-cleanup');
      mocks.task.status = status;
      mocks.task.errorMessage = 'agent_start_failed';
      const response = await postCallback(app, {
        toStatus: 'failed',
        errorMessage: 'agent_start_failed',
      });
      await expectOk(response);
      expect(cleanupTerminalTaskResourcesOrThrow).toHaveBeenCalledWith(
        expect.anything(),
        'task-recoverable',
        expect.objectContaining({ freshInstantStartupFailure: true })
      );
      await flushWaitUntil();
    }
  );

  it('does not recover startup authority from persisted error text on an ordinary callback', async () => {
    const { cleanupTerminalTaskResourcesOrThrow } =
      await import('../../../src/services/task-terminal-cleanup');
    mocks.task.status = 'failed';
    mocks.task.errorMessage = 'agent_start_failed';
    const response = await postCallback(app, {
      toStatus: 'failed',
      errorMessage: 'ordinary failure',
    });
    await expectOk(response);
    expect(cleanupTerminalTaskResourcesOrThrow).toHaveBeenCalledWith(
      expect.anything(),
      'task-recoverable',
      expect.not.objectContaining({ freshInstantStartupFailure: true })
    );
    await flushWaitUntil();
  });
});
