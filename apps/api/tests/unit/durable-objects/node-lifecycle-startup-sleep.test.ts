import { afterEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  matches: vi.fn(),
  run: vi.fn(),
  identity: vi.fn(),
  error: vi.fn(),
}));
vi.mock('../../../src/services/session-sleep-execution', () => ({
  sleepWorkspaceSession: boundary.run,
}));
vi.mock('../../../src/services/instant-startup-preservation', () => ({
  sameInstantStartupFailureIntentScope: () => true,
}));
vi.mock('../../../src/services/instant-startup-sleep-retry', () => ({
  startupSleepRetryOwner: () => ({
    owner: 'node_lifecycle',
    snapshotGeneration: 'snapshot1',
    sleepClaimId: 'claim1',
  }),
}));
vi.mock('../../../src/services/workspace-deletion', () => ({
  loadWorkspaceDeletionSnapshot: boundary.identity,
  WORKSPACE_DELETION_DIAGNOSTIC_PREFIX: 'deletion',
  workspaceDeletionIdentityLogContext: () => ({}),
}));
vi.mock('../../../src/services/observability', () => ({ persistError: boundary.error }));
import { NodeLifecycleWorkspaceDeletionQueue } from '../../../src/durable-objects/node-lifecycle-workspace-deletion';
import type { PendingWorkspaceDeletion } from '../../../src/durable-objects/node-lifecycle-workspace-deletion-support';

function fixture() {
  const values = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => {
      values.set(key, structuredClone(value));
    },
    delete: async (key: string) => values.delete(key),
    getAlarm: async () => alarm,
    setAlarm: async (value: number) => {
      alarm = value;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
    list: async (options: { prefix: string; limit: number; startAfter?: string }) =>
      new Map(
        [...values.entries()]
          .filter(
            ([key]) =>
              key.startsWith(options.prefix) && (!options.startAfter || key > options.startAfter)
          )
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, options.limit)
      ),
    transaction: async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => callback(storage),
  };
  const env = {
    DATABASE: {
      prepare: () => ({
        bind: () => ({
          first: async () => ({
            intent: '{}',
            generation: 'snapshot1',
            claimId: 'claim1',
            status: 'stopping',
          }),
        }),
      }),
    },
    WORKSPACE_DELETION_RETRY_BASE_MS: '1000',
    WORKSPACE_DELETION_RETRY_MAX_MS: '4000',
    WORKSPACE_DELETION_MAX_RESIDENCE_MS: '10000',
    WORKSPACE_DELETION_ALARM_BATCH_SIZE: '2',
  };
  const queue = new NodeLifecycleWorkspaceDeletionQueue(
    env as never,
    storage as never,
    async () => null,
    async () => 'node'
  );
  const pending = () => values.get('ws-delete:workspace') as PendingWorkspaceDeletion | undefined;
  const drain = async () => {
    const attempts: Promise<void>[] = [];
    await queue.processExpired((promise) => {
      attempts.push(promise);
    });
    await Promise.all(attempts);
  };
  return { queue, pending, drain, values };
}
const identity = {
  status: 'stopping',
  workspaceId: 'workspace',
  workspaceGeneration: 'w1',
  nodeId: 'node',
  nodeUserId: 'user',
  nodeRuntime: 'cf-container',
  nodeProviderInstanceId: 'provider',
  nodeRuntimeIncarnationId: 'runtime1',
  userId: 'user',
  projectId: 'project',
  chatSessionId: 'chat',
};
const scope = {
  snapshotGeneration: 'snapshot1',
  sleepClaimId: 'claim1',
  startupFailureIntentJson: '{"version":1}',
};

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});
function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  boundary.identity.mockResolvedValue(identity);
  boundary.matches.mockResolvedValue(true);
  boundary.error.mockResolvedValue(undefined);
  return fixture();
}

describe('startup sleep in the existing durable retry queue', () => {
  it('backs off transient canonical sleep failure, preserves replay deadline, and clears after confirmed sleep', async () => {
    const f = setup();
    boundary.run
      .mockRejectedValueOnce(new Error('Cloudflare stop uncertain'))
      .mockResolvedValueOnce(undefined);
    expect(await f.queue.scheduleStartupSleepRetry('node', 'workspace', 'user', scope)).toBe(true);
    vi.setSystemTime(1000);
    await f.drain();
    expect(f.pending()).toMatchObject({
      operation: 'startup_sleep',
      attemptCount: 1,
      firstScheduledAt: 0,
      deleteAt: 2000,
    });
    expect(await f.queue.scheduleStartupSleepRetry('node', 'workspace', 'user', scope)).toBe(true);
    expect(f.pending()?.deleteAt).toBe(2000);
    vi.setSystemTime(2000);
    await f.drain();
    expect(boundary.run).toHaveBeenCalledTimes(2);
    expect(f.pending()).toBeUndefined();
  });

  it('dead-letters permanent stop failure at the configured residence without another physical request', async () => {
    const f = setup();
    boundary.run.mockRejectedValue(new Error('Cloudflare unavailable'));
    await f.queue.scheduleStartupSleepRetry('node', 'workspace', 'user', scope);
    for (const time of [1000, 2000, 4000, 8000]) {
      vi.setSystemTime(time);
      await f.drain();
    }
    expect(f.pending()).toMatchObject({ attemptCount: 4, deleteAt: 12000 });
    vi.setSystemTime(12000);
    await f.drain();
    expect(f.pending()).toMatchObject({ deadLetteredAt: 12000, attemptCount: 4 });
    expect(boundary.run).toHaveBeenCalledTimes(4);
    expect(boundary.error).toHaveBeenCalledOnce();
    expect(await f.queue.scheduleStartupSleepRetry('node', 'workspace', 'user', scope)).toBe(false);
    vi.setSystemTime(50000);
    await f.drain();
    expect(boundary.run).toHaveBeenCalledTimes(4);
  });

  it('drops a superseded runtime or snapshot scope without invoking a physical operation', async () => {
    const f = setup();
    await f.queue.scheduleStartupSleepRetry('node', 'workspace', 'user', scope);
    boundary.identity.mockResolvedValue({ ...identity, nodeRuntimeIncarnationId: 'replacement' });
    vi.setSystemTime(1000);
    await f.drain();
    expect(f.pending()).toBeUndefined();
    expect(boundary.run).not.toHaveBeenCalled();
  });

  it('does not promote a sleep checkpoint entry into generic deletion authority', async () => {
    const f = setup();
    await f.queue.scheduleStartupSleepRetry('node', 'workspace', 'user', scope);
    expect(await f.queue.schedule('node', 'workspace', 'user')).toBe(false);
    expect(await f.queue.claimAttempt('node', 'workspace', 'user', identity, 'explicit')).toBe(
      'fenced'
    );
    expect(await f.queue.cancel('workspace')).toBe(false);
    expect(f.pending()?.operation).toBe('startup_sleep');
  });
});
