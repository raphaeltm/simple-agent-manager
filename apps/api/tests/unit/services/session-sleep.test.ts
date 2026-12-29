import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../../../src/env';

const mocks = vi.hoisted(() => ({
  drizzle: vi.fn(),
  hibernateAgentSessionOnNode: vi.fn(),
  ensureSessionSnapshotForSleep: vi.fn(),
  scheduleSessionSnapshotSleep: vi.fn(),
  deferSessionSnapshotSleepBeforeClaim: vi.fn(),
  stopWorkspaceOnNode: vi.fn(),
  sleepVmAgentContainer: vi.fn(),
  markVmAgentContainerActiveWorkStarted: vi.fn(),
  getRestorableSessionSnapshot: vi.fn(),
  getSessionSnapshotCaptureState: vi.fn(),
  isSessionSnapshotSleepReleasable: vi.fn(),
  completeActiveSessionSnapshotAsDegraded: vi.fn(),
  claimSessionSnapshotSleep: vi.fn(),
  beginSessionSnapshotStopping: vi.fn(),
  finalizeSessionSnapshotSleeping: vi.fn(),
  failSessionSnapshotSleepBeforeTeardown: vi.fn(),
  deferSessionSnapshotStopping: vi.fn(),
  verifyRestorableSessionSnapshotArtifacts: vi.fn(),
  verifySessionSnapshotArtifactsForSleep: vi.fn(),
  sleepSession: vi.fn(),
  getSession: vi.fn(),
  getSessionState: vi.fn(),
  getAcpSession: vi.fn(),
  transitionAcpSession: vi.fn(),
  scheduleWorkspaceDeletion: vi.fn(),
  handOffEmptyWorkspaceNode: vi.fn(),
  stopComputeTracking: vi.fn(),
  cleanupTaskRun: vi.fn(),
}));

vi.mock('drizzle-orm/d1', () => ({ drizzle: (...args: unknown[]) => mocks.drizzle(...args) }));
vi.mock('../../../src/services/node-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/node-agent')>()),
  hibernateAgentSessionOnNode: (...args: unknown[]) => mocks.hibernateAgentSessionOnNode(...args),
  stopWorkspaceOnNode: (...args: unknown[]) => mocks.stopWorkspaceOnNode(...args),
  // A required (person's) sleep always asks the agent; by default it has no prompt in flight.
  cancelAgentSessionOnNode: () => Promise.resolve({ success: false, status: 409 }),
}));
vi.mock('../../../src/services/vm-agent-container', () => ({
  sleepVmAgentContainer: (...args: unknown[]) => mocks.sleepVmAgentContainer(...args),
  markVmAgentContainerActiveWorkStarted: (...args: unknown[]) =>
    mocks.markVmAgentContainerActiveWorkStarted(...args),
}));
vi.mock('../../../src/services/session-snapshots', () => ({
  ensureSessionSnapshotForSleep: (...args: unknown[]) =>
    mocks.ensureSessionSnapshotForSleep(...args),
  scheduleSessionSnapshotSleep: (...args: unknown[]) => mocks.scheduleSessionSnapshotSleep(...args),
  deferSessionSnapshotSleepBeforeClaim: (...args: unknown[]) =>
    mocks.deferSessionSnapshotSleepBeforeClaim(...args),
  DEFAULT_SESSION_SLEEP_AFTER_MS: 15 * 60 * 1000,
  getRestorableSessionSnapshot: async (...args: unknown[]) => {
    const snapshot = await mocks.getRestorableSessionSnapshot(...args);
    // Older test fixtures predate generation fencing; preserve their intended
    // successful final capture while dedicated fence tests set a generation.
    return snapshot?.status === 'available'
      ? {
          workspaceId: 'workspace-1',
          agentSessionId: 'agent-session-1',
          nodeId: 'node-1',
          runtime: 'vm',
          snapshotGeneration: 'generation-final',
          ...snapshot,
        }
      : snapshot;
  },
  getSessionSnapshotCaptureState: (...args: unknown[]) =>
    mocks.getSessionSnapshotCaptureState(...args),
  isSessionSnapshotSleepReleasable: (...args: unknown[]) =>
    mocks.isSessionSnapshotSleepReleasable(...args),
  completeActiveSessionSnapshotAsDegraded: (...args: unknown[]) =>
    mocks.completeActiveSessionSnapshotAsDegraded(...args),
  claimSessionSnapshotSleep: (...args: unknown[]) => mocks.claimSessionSnapshotSleep(...args),
  beginSessionSnapshotStopping: (...args: unknown[]) => mocks.beginSessionSnapshotStopping(...args),
  finalizeSessionSnapshotSleeping: (...args: unknown[]) =>
    mocks.finalizeSessionSnapshotSleeping(...args),
  failSessionSnapshotSleepBeforeTeardown: (...args: unknown[]) =>
    mocks.failSessionSnapshotSleepBeforeTeardown(...args),
  deferSessionSnapshotStopping: (...args: unknown[]) => mocks.deferSessionSnapshotStopping(...args),
  verifyRestorableSessionSnapshotArtifacts: (...args: unknown[]) =>
    mocks.verifyRestorableSessionSnapshotArtifacts(...args),
  verifySessionSnapshotArtifactsForSleep: (...args: unknown[]) =>
    mocks.verifySessionSnapshotArtifactsForSleep(...args),
}));
vi.mock('../../../src/services/compute-usage', () => ({
  stopComputeTracking: (...args: unknown[]) => mocks.stopComputeTracking(...args),
}));
vi.mock('../../../src/services/task-runner', () => ({
  cleanupTaskRun: (...args: unknown[]) => mocks.cleanupTaskRun(...args),
}));
// The node decision (occupied, already warm, runtime, class) lives in the shared handoff and is
// exercised against real D1 and the real NodeLifecycle DO in
// tests/workers/empty-node-warm-handoff.test.ts. Here sleep only has to delegate to it.
vi.mock('../../../src/services/node-warm-handoff', () => ({
  handOffEmptyWorkspaceNode: (...args: unknown[]) => mocks.handOffEmptyWorkspaceNode(...args),
}));
vi.mock('../../../src/services/project-data', () => ({
  sleepSession: (...args: unknown[]) => mocks.sleepSession(...args),
  getSession: (...args: unknown[]) => mocks.getSession(...args),
  getSessionState: (...args: unknown[]) => mocks.getSessionState(...args),
  getAcpSession: (...args: unknown[]) => mocks.getAcpSession(...args),
  transitionAcpSession: (...args: unknown[]) => mocks.transitionAcpSession(...args),
}));

function buildDb(
  nodeRuntime = 'vm',
  workspaceStatus = 'running',
  taskStatus = 'in_progress',
  includeAgentQuery = true,
  postEnsureWorkspace?: { nodeId: string; chatSessionId: string }
) {
  const selectRows = [
    [
      {
        id: 'workspace-1',
        userId: 'user-1',
        projectId: 'project-1',
        chatSessionId: 'chat-1',
        status: workspaceStatus,
        nodeId: 'node-1',
        nodeRuntime,
        taskId: 'task-1',
        taskStatus,
      },
    ],
    ...(includeAgentQuery ? [[{ id: 'agent-session-1', agentType: 'openai-codex' }]] : []),
    ...(postEnsureWorkspace ? [[postEnsureWorkspace]] : []),
  ];
  const select = vi.fn((projection?: Record<string, unknown>) => {
    // Event insert-select is a statement, not another loaded workspace query.
    const chain = {
      from: vi.fn(() => chain),
      leftJoin: vi.fn(() => chain),
      where: vi.fn(() => chain),
      orderBy: vi.fn(() => chain),
      limit: vi.fn(async () => (projection?.toStatus ? [] : (selectRows.shift() ?? []))),
      // Identity guard reads do not consume the existing loaded-row fixtures.
      get: vi.fn(async () => ({ id: 'workspace-1' })),
    };
    return chain;
  });
  const update = vi.fn(() => {
    const chain = {
      set: vi.fn(() => chain),
      where: vi.fn(async () => ({ meta: { changes: 1 } })),
    };
    return chain;
  });
  const insert = vi.fn(() => ({ select: vi.fn((query: unknown) => query) }));
  return {
    select,
    update,
    insert,
    batch: vi.fn(async (statements: unknown[]) => statements.map(() => ({ meta: { changes: 1 } }))),
  };
}

function buildD1Database(
  options: {
    activeChildTask?: { id: string } | null | (() => { id: string } | null);
    throwOnChildQuery?: boolean;
  } = {}
): D1Database {
  return {
    prepare: vi.fn((query: string) => {
      const statement = {
        bind: vi.fn((...params: unknown[]) => ({
          run: vi.fn(async () => ({ success: true, meta: { changes: 1 } })),
          first: vi.fn(async () => {
            if (query.includes('JOIN session_snapshots s ON s.workspace_id = w.id')) {
              // This unit fixture has one exact runtime. Model its claim crossing
              // stopping through the real service's calls, rather than granting
              // the new read-only preflight an unconditional successful row.
              // Integration/Workers suites evaluate the guard's actual SQL.
              const claimInput = mocks.claimSessionSnapshotSleep.mock.calls.at(-1)?.[2];
              const claimed = await mocks.claimSessionSnapshotSleep.mock.results.at(-1)?.value;
              const stoppingCall = mocks.beginSessionSnapshotStopping.mock.calls.at(-1);
              const beganStopping =
                await mocks.beginSessionSnapshotStopping.mock.results.at(-1)?.value;
              let stoppingClaimId: string | null = null;
              if (claimed?.phase === 'stopping' && typeof claimInput?.claimId === 'string') {
                stoppingClaimId = claimInput.claimId;
              } else if (beganStopping === true && typeof stoppingCall?.[2] === 'string') {
                stoppingClaimId = stoppingCall[2];
              }
              const expected = [
                'workspace-1',
                'project-1',
                'user-1',
                'node-1',
                'chat-1',
                null,
                'project-1',
                'user-1',
                'chat-1',
                stoppingClaimId,
                0,
              ];
              return stoppingClaimId &&
                params.length === expected.length &&
                params.every((value, index) => value === expected[index])
                ? { id: 'workspace-1' }
                : null;
            }
            if (options.throwOnChildQuery) {
              throw new Error('child task query failed');
            }
            return typeof options.activeChildTask === 'function'
              ? options.activeChildTask()
              : (options.activeChildTask ?? null);
          }),
        })),
      };
      return statement;
    }),
  } as unknown as D1Database;
}

function buildEnv(overrides: Partial<Env> = {}): Env {
  return {
    DATABASE: buildD1Database(),
    SESSION_SNAPSHOT_REQUEST_TIMEOUT_MS: '200',
    SESSION_SNAPSHOT_PROGRESS_IDLE_TIMEOUT_MS: '200',
    SESSION_SNAPSHOT_POLL_INTERVAL_MS: '1',
    NODE_LIFECYCLE: {
      idFromName: vi.fn(() => 'node-do-id'),
      get: vi.fn(() => ({
        scheduleWorkspaceDeletion: mocks.scheduleWorkspaceDeletion,
      })),
    },
    ...overrides,
  } as unknown as Env;
}

describe('parseHarnessWorkConfig', () => {
  it('uses defaults when env vars are unset', async () => {
    const {
      parseHarnessWorkConfig,
      DEFAULT_HARNESS_BACKGROUND_WORK_LEASE_MS,
      DEFAULT_HARNESS_BACKGROUND_WORK_MAX_DURATION_MS,
    } = await import('../../../src/services/session-idleness');

    const config = parseHarnessWorkConfig({});
    expect(config.leaseMs).toBe(DEFAULT_HARNESS_BACKGROUND_WORK_LEASE_MS);
    expect(config.maxDurationMs).toBe(DEFAULT_HARNESS_BACKGROUND_WORK_MAX_DURATION_MS);
  });

  it('reads configured env var values', async () => {
    const { parseHarnessWorkConfig } = await import('../../../src/services/session-idleness');

    const config = parseHarnessWorkConfig({
      HARNESS_BACKGROUND_WORK_LEASE_MS: '120000',
      HARNESS_BACKGROUND_WORK_MAX_DURATION_MS: '600000',
    });
    expect(config.leaseMs).toBe(120000);
    expect(config.maxDurationMs).toBe(600000);
  });
});

describe('isHarnessWorkLeaseActive', () => {
  it('returns false for null state', async () => {
    const { isHarnessWorkLeaseActive } = await import('../../../src/services/session-idleness');
    expect(
      isHarnessWorkLeaseActive(null, new Date(), { leaseMs: 300000, maxDurationMs: 1800000 })
    ).toBe(false);
  });

  it('returns true for active work within lease', async () => {
    const { isHarnessWorkLeaseActive } = await import('../../../src/services/session-idleness');
    const now = new Date();
    expect(
      isHarnessWorkLeaseActive(
        {
          runtimeWorkState: 'active',
          runtimeWorkUpdatedAt: now.getTime() - 10_000,
          runtimeWorkProgressAt: now.getTime() - 10_000,
        },
        now,
        { leaseMs: 300000, maxDurationMs: 1800000 }
      )
    ).toBe(true);
  });

  it('returns false for expired lease', async () => {
    const { isHarnessWorkLeaseActive } = await import('../../../src/services/session-idleness');
    const now = new Date();
    expect(
      isHarnessWorkLeaseActive(
        {
          runtimeWorkState: 'active',
          runtimeWorkUpdatedAt: now.getTime() - 400_000,
          runtimeWorkProgressAt: now.getTime() - 400_000,
        },
        now,
        { leaseMs: 300000, maxDurationMs: 1800000 }
      )
    ).toBe(false);
  });

  it('returns false for inactive work state', async () => {
    const { isHarnessWorkLeaseActive } = await import('../../../src/services/session-idleness');
    const now = new Date();
    expect(
      isHarnessWorkLeaseActive(
        {
          runtimeWorkState: 'inactive',
          runtimeWorkUpdatedAt: now.getTime() - 10_000,
          runtimeWorkProgressAt: now.getTime() - 10_000,
        },
        now,
        { leaseMs: 300000, maxDurationMs: 1800000 }
      )
    ).toBe(false);
  });
});

describe('sleepWorkspaceSession', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.drizzle.mockReturnValue(buildDb());
    mocks.stopWorkspaceOnNode.mockResolvedValue(undefined);
    mocks.ensureSessionSnapshotForSleep.mockResolvedValue(undefined);
    mocks.scheduleSessionSnapshotSleep.mockResolvedValue(undefined);
    mocks.deferSessionSnapshotSleepBeforeClaim.mockResolvedValue(true);
    mocks.markVmAgentContainerActiveWorkStarted.mockResolvedValue(undefined);
    mocks.hibernateAgentSessionOnNode.mockResolvedValue({ status: 'pending', accepted: true });
    mocks.isSessionSnapshotSleepReleasable.mockImplementation(
      (snapshot: { status?: string; degradation?: string } | null | undefined) =>
        Boolean(
          snapshot &&
          ((snapshot.status === 'available' && snapshot.degradation === 'none') ||
            (snapshot.status === 'degraded' && snapshot.degradation !== 'none'))
        )
    );
    mocks.completeActiveSessionSnapshotAsDegraded.mockResolvedValue(null);
    mocks.getSessionSnapshotCaptureState
      .mockResolvedValueOnce({
        status: 'pending',
        degradation: 'none',
        snapshotGeneration: null,
        captureGeneration: null,
      })
      .mockResolvedValue({
        status: 'available',
        degradation: 'none',
        snapshotGeneration: 'generation-final',
        captureGeneration: null,
      });
    mocks.claimSessionSnapshotSleep.mockResolvedValue({
      status: 'claimed',
      claimId: 'claim-1',
      phase: 'preparing',
    });
    mocks.beginSessionSnapshotStopping.mockResolvedValue(true);
    mocks.finalizeSessionSnapshotSleeping.mockResolvedValue(true);
    mocks.failSessionSnapshotSleepBeforeTeardown.mockResolvedValue(true);
    mocks.deferSessionSnapshotStopping.mockResolvedValue(true);
    mocks.verifyRestorableSessionSnapshotArtifacts.mockResolvedValue(true);
    mocks.verifySessionSnapshotArtifactsForSleep.mockResolvedValue(true);
    mocks.sleepSession.mockResolvedValue(true);
    mocks.getSession.mockResolvedValue({
      id: 'chat-1',
      workspaceId: 'workspace-1',
      status: 'active',
    });
    mocks.getSessionState.mockResolvedValue({ activity: 'idle', activityAt: 100 });
    mocks.getAcpSession.mockResolvedValue(null);
    mocks.scheduleWorkspaceDeletion.mockResolvedValue(undefined);
    mocks.handOffEmptyWorkspaceNode.mockResolvedValue({ outcome: 'handed_to_warm' });
    mocks.stopComputeTracking.mockResolvedValue(0);
    mocks.cleanupTaskRun.mockResolvedValue(undefined);
  });

  it('queues an immediate terminal sleep intent without snapshotting or stopping compute', async () => {
    const env = buildEnv();
    const { queueWorkspaceSessionSleep } = await import('../../../src/services/session-sleep');

    await queueWorkspaceSessionSleep(env, {
      workspaceId: 'workspace-1',
      userId: 'user-1',
      reason: 'Task completed',
      sleepAfterMs: 0,
    });

    expect(mocks.ensureSessionSnapshotForSleep).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleSessionSnapshotSleep).toHaveBeenCalledWith(
      expect.anything(),
      env,
      'chat-1',
      expect.any(Date),
      { sleepAfterMs: 0, allowIncomplete: true, resetAttempts: false }
    );
    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
  });

  it('does not schedule a deferred unhealthy-node sleep after its budget is cancelled', async () => {
    const env = buildEnv();
    const { queueWorkspaceSessionSleep } = await import('../../../src/services/session-sleep');
    let finishSnapshot: (() => void) | undefined;
    mocks.ensureSessionSnapshotForSleep.mockImplementation(
      () => new Promise<void>((resolve) => (finishSnapshot = resolve))
    );
    const controller = new AbortController();
    const queued = queueWorkspaceSessionSleep(env, {
      workspaceId: 'workspace-1',
      userId: 'user-1',
      reason: 'node_heartbeat_lost',
      expectedNodeId: 'node-1',
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(mocks.ensureSessionSnapshotForSleep).toHaveBeenCalledTimes(1));

    controller.abort(); // The node has now been released by the bounded cleanup.
    finishSnapshot?.();

    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.scheduleSessionSnapshotSleep).not.toHaveBeenCalled();
  });

  it('does not queue a sleep for a workspace on a replacement node', async () => {
    const env = buildEnv();
    const { queueWorkspaceSessionSleep } = await import('../../../src/services/session-sleep');

    await expect(
      queueWorkspaceSessionSleep(env, {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'node_heartbeat_lost',
        expectedNodeId: 'retired-node',
      })
    ).rejects.toThrow('Workspace moved from the unhealthy node');

    expect(mocks.ensureSessionSnapshotForSleep).not.toHaveBeenCalled();
    expect(mocks.scheduleSessionSnapshotSleep).not.toHaveBeenCalled();
  });

  it('rechecks ownership after snapshot setup before scheduling sleep', async () => {
    const env = buildEnv();
    mocks.drizzle.mockReturnValue(
      buildDb('vm', 'running', 'in_progress', true, {
        nodeId: 'replacement-node',
        chatSessionId: 'chat-1',
      })
    );
    const { queueWorkspaceSessionSleep } = await import('../../../src/services/session-sleep');

    await expect(
      queueWorkspaceSessionSleep(env, {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'node_heartbeat_lost',
        expectedNodeId: 'node-1',
      })
    ).rejects.toThrow('Workspace moved from the unhealthy node');

    expect(mocks.ensureSessionSnapshotForSleep).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleSessionSnapshotSleep).not.toHaveBeenCalled();
  });

  it('defers heartbeat-live prompting activity without consuming a sleep claim', async () => {
    mocks.getSessionState.mockResolvedValue({ activity: 'prompting', activityAt: Date.now() });
    const env = buildEnv();
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        env,
        { workspaceId: 'workspace-1', userId: 'user-1' },
        new Date('2026-08-14T05:00:00.000Z')
      )
    ).resolves.toMatchObject({
      eligible: false,
      reason: 'Workspace agent is not idle (prompting)',
    });

    expect(mocks.deferSessionSnapshotSleepBeforeClaim).toHaveBeenCalledTimes(1);
    expect(mocks.claimSessionSnapshotSleep).not.toHaveBeenCalled();
  });

  it('uses genuine idle activity instead of the running session heartbeat state', async () => {
    const now = new Date('2026-08-14T05:00:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: now.getTime() - 16 * 60 * 1000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv(),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toEqual({ eligible: true });

    expect(mocks.deferSessionSnapshotSleepBeforeClaim).not.toHaveBeenCalled();
  });

  it('defers an idle session while a fresh harness-work lease is active', async () => {
    const now = new Date('2026-08-14T05:00:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: now.getTime() - 16 * 60 * 1000,
      runtimeWorkState: 'active',
      runtimeWorkCount: 1,
      runtimeWorkSource: 'claude_sdk',
      runtimeWorkUpdatedAt: now.getTime() - 30_000,
      runtimeWorkProgressAt: now.getTime() - 60_000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv({ HARNESS_BACKGROUND_WORK_LEASE_MS: '120000' }),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toEqual({
      eligible: false,
      reason: 'Harness-owned background work is active',
      retryAt: '2026-08-14T05:01:30.000Z',
    });

    expect(mocks.deferSessionSnapshotSleepBeforeClaim).toHaveBeenCalledTimes(1);
  });

  // Regression: the sliding lease is refreshed by the VM agent's periodic
  // re-report, so it alone can be renewed forever. An adapter faithfully
  // re-reporting a STALE task set — the canonical case being an abandoned
  // `run_in_background` dev server still listed in Claude's
  // `background_tasks_changed` — would otherwise pin compute awake
  // indefinitely, contradicting the canonical definition of idleness.
  //
  // DISCRIMINATING: this test fails without the progress-anchored absolute
  // ceiling, because `runtimeWorkUpdatedAt` is deliberately kept fresh here.
  it('allows sleep once the absolute ceiling elapses even while heartbeats stay fresh', async () => {
    const now = new Date('2026-08-14T05:00:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: now.getTime() - 16 * 60 * 1000,
      runtimeWorkState: 'active',
      runtimeWorkCount: 1,
      runtimeWorkSource: 'claude_sdk',
      // Heartbeat is 5s old — the sliding lease is WIDE open.
      runtimeWorkUpdatedAt: now.getTime() - 5_000,
      // But no real lifecycle progress for 31 minutes: the work is abandoned.
      runtimeWorkProgressAt: now.getTime() - 31 * 60 * 1000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv({
          HARNESS_BACKGROUND_WORK_LEASE_MS: '120000',
          HARNESS_BACKGROUND_WORK_MAX_DURATION_MS: '1800000',
        }),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toEqual({ eligible: true });
  });

  // Control: work that is genuinely still progressing must NOT be reaped by the
  // ceiling. Without this, an over-eager ceiling would silently kill live work.
  it('keeps deferring while lifecycle progress is still advancing', async () => {
    const now = new Date('2026-08-14T05:00:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: now.getTime() - 16 * 60 * 1000,
      runtimeWorkState: 'active',
      runtimeWorkCount: 2,
      runtimeWorkSource: 'claude_sdk',
      runtimeWorkUpdatedAt: now.getTime() - 5_000,
      // Real progress 1 minute ago — well inside the 30-minute ceiling.
      runtimeWorkProgressAt: now.getTime() - 60_000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    const result = await checkAutomaticSessionSleepEligibility(
      buildEnv({
        HARNESS_BACKGROUND_WORK_LEASE_MS: '120000',
        HARNESS_BACKGROUND_WORK_MAX_DURATION_MS: '1800000',
      }),
      { workspaceId: 'workspace-1', userId: 'user-1' },
      now
    );

    expect(result.eligible).toBe(false);
    expect(result.reason).toBe('Harness-owned background work is active');
  });

  // The ceiling must never EXTEND the sliding lease — it can only shorten it.
  it('expires the sliding lease but still waits out the interval after recent real progress', async () => {
    const now = new Date('2026-08-14T05:00:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: now.getTime() - 16 * 60 * 1000,
      runtimeWorkState: 'active',
      runtimeWorkCount: 1,
      runtimeWorkSource: 'claude_sdk',
      // Heartbeat is stale (lease expired) even though progress is recent.
      runtimeWorkUpdatedAt: now.getTime() - 121_000,
      runtimeWorkProgressAt: now.getTime() - 1_000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv({
          HARNESS_BACKGROUND_WORK_LEASE_MS: '120000',
          HARNESS_BACKGROUND_WORK_MAX_DURATION_MS: '1800000',
        }),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toEqual({
      eligible: false,
      reason: 'Workspace idle interval has not elapsed',
      retryAt: '2026-08-14T05:14:59.000Z',
    });
  });

  it('allows sleep after a stale harness-work lease expires', async () => {
    const now = new Date('2026-08-14T05:00:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: now.getTime() - 16 * 60 * 1000,
      runtimeWorkState: 'settling',
      runtimeWorkCount: 0,
      runtimeWorkSource: 'claude_sdk',
      runtimeWorkUpdatedAt: now.getTime() - 121_000,
      runtimeWorkProgressAt: now.getTime() - 121_000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv({ HARNESS_BACKGROUND_WORK_LEASE_MS: '120000', SESSION_SLEEP_AFTER_MS: '60000' }),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toEqual({ eligible: true });
  });

  // Discriminating control for the explicit-sleep test in the
  // `sleepWorkspaceSession` block below: the UNATTENDED scheduler still waits out
  // the idle interval for the very same session state that an explicit sleep
  // accepts immediately.
  it('defers an ongoing session that only just went idle', async () => {
    const now = new Date('2026-08-14T05:00:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: now.getTime() - 1_000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv({ SESSION_SLEEP_AFTER_MS: '900000' }),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toEqual({
      eligible: false,
      reason: 'Workspace idle interval has not elapsed',
      retryAt: '2026-08-14T05:14:59.000Z',
    });

    expect(mocks.deferSessionSnapshotSleepBeforeClaim).toHaveBeenCalledTimes(1);
  });

  // Production 2026-11-04 (idea 01M6K6QTEE7T9KNYB7317D7Y8E): a running conversation's turn
  // hung with no output for ~10 h while the VM kept re-reporting `prompting`. The sweep must
  // reclaim it once the work clock has been silent for the bound (default 30 min).
  // `buildD1Database` holds no admin-settings overrides, so the bound resolves to its
  // registry default (30 min).
  it('sleeps a running task whose open turn has done no work for the stale-turn bound', async () => {
    const now = new Date('2026-11-04T11:50:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'prompting',
      activityAt: now.getTime() - 30_000,
      promptStartedAt: now.getTime() - 9 * 60 * 60 * 1000,
      workAt: now.getTime() - 31 * 60 * 1000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv(),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toEqual({ eligible: true });
    expect(mocks.deferSessionSnapshotSleepBeforeClaim).not.toHaveBeenCalled();
  });

  it('still defers a running task whose open turn did work inside the bound (control)', async () => {
    const now = new Date('2026-11-04T11:50:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'prompting',
      activityAt: now.getTime() - 30_000,
      promptStartedAt: now.getTime() - 9 * 60 * 60 * 1000,
      workAt: now.getTime() - 20 * 60 * 1000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv(),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toMatchObject({
      eligible: false,
      reason: 'Workspace agent is not idle (prompting)',
    });
  });

  // Raphaël, 2026-08-24 (PR #1874 review): an orchestrator whose prompt turn has
  // ended must SLEEP and be woken durably by the ProjectData parent-wake delivery
  // path when its children finish. Keeping it awake because it has children burns
  // compute for no benefit. These two tests pin that child lineage is never
  // consulted; both fail against the child-blocking implementation.
  it('sleeps an idle orchestrator whose child/subtask work is still running', async () => {
    const now = new Date('2026-08-14T05:00:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: now.getTime() - 16 * 60 * 1000,
    });
    const database = buildD1Database({ activeChildTask: { id: 'child-1' } });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv({ DATABASE: database }),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toEqual({ eligible: true });

    expect(mocks.deferSessionSnapshotSleepBeforeClaim).not.toHaveBeenCalled();
    // Negative assertion (no child-lineage read is issued at all), paired with the
    // positive `eligible: true` above so a broken path cannot satisfy it silently.
    // Eligibility now also persists its verdict; that write does not consult children.
    expect(database.prepare).not.toHaveBeenCalledWith(expect.stringMatching(/\bFROM\s+tasks\b/i));
    expect(database.prepare).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO node_lifecycle_decisions')
    );
  });

  it('sleeps an idle orchestrator even when a child-lineage read would fail', async () => {
    const now = new Date('2026-08-14T05:00:00.000Z');
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: now.getTime() - 16 * 60 * 1000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv({ DATABASE: buildD1Database({ throwOnChildQuery: true }) }),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toEqual({ eligible: true });

    expect(mocks.deferSessionSnapshotSleepBeforeClaim).not.toHaveBeenCalled();
  });

  it('lets a completed task sleep on its first idle observation', async () => {
    mocks.drizzle.mockReturnValue(buildDb('vm', 'running', 'completed'));
    const now = new Date('2026-08-14T05:00:00.000Z');
    mocks.getSessionState.mockResolvedValue({ activity: 'idle', activityAt: now.getTime() - 1 });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv(),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toEqual({ eligible: true });
  });

  it('lets a completed task sleep when its final activity is still marked prompting', async () => {
    mocks.drizzle.mockReturnValue(buildDb('vm', 'running', 'completed'));
    mocks.getSessionState.mockResolvedValue({
      activity: 'prompting',
      activityAt: new Date('2026-08-13T20:15:19.488Z').getTime(),
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv(),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        new Date('2026-08-14T09:00:00.000Z')
      )
    ).resolves.toEqual({ eligible: true });

    expect(mocks.deferSessionSnapshotSleepBeforeClaim).not.toHaveBeenCalled();
  });

  it('preserves a completed task while its final prompt is still recent', async () => {
    const now = new Date('2026-08-14T09:00:00.000Z');
    mocks.drizzle.mockReturnValue(buildDb('vm', 'running', 'completed'));
    mocks.getSessionState.mockResolvedValue({
      activity: 'prompting',
      activityAt: now.getTime() - 30_000,
    });
    const { checkAutomaticSessionSleepEligibility } =
      await import('../../../src/services/session-sleep');

    await expect(
      checkAutomaticSessionSleepEligibility(
        buildEnv(),
        { workspaceId: 'workspace-1', userId: 'user-1' },
        now
      )
    ).resolves.toMatchObject({
      eligible: false,
      reason: 'Workspace agent is not idle (prompting)',
      retryAt: '2026-08-14T09:14:30.000Z',
    });

    expect(mocks.deferSessionSnapshotSleepBeforeClaim).toHaveBeenCalledTimes(1);
  });

  it('preserves compute when the final snapshot is degraded', async () => {
    mocks.getRestorableSessionSnapshot
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'degraded',
        degradation: 'entries-skipped',
        expiresAt: '2026-08-19T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        status: 'degraded',
        degradation: 'entries-skipped',
        sleepingAt: '2026-08-12T00:00:00.000Z',
        sleepStatus: 'sleeping',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    mocks.getSessionSnapshotCaptureState.mockReset();
    mocks.getSessionSnapshotCaptureState
      .mockResolvedValueOnce({
        status: 'pending',
        degradation: 'none',
        snapshotGeneration: null,
        captureGeneration: null,
      })
      .mockResolvedValue({
        status: 'degraded',
        degradation: 'entries-skipped',
        snapshotGeneration: 'generation-degraded',
        captureGeneration: null,
      });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv(), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
      })
    ).rejects.toThrow('snapshot completion was not durably verified');

    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.sleepVmAgentContainer).not.toHaveBeenCalled();
    expect(mocks.verifySessionSnapshotArtifactsForSleep).not.toHaveBeenCalled();
    expect(mocks.beginSessionSnapshotStopping).not.toHaveBeenCalled();
    expect(mocks.failSessionSnapshotSleepBeforeTeardown).toHaveBeenCalled();
  });

  it('preserves compute when the completed snapshot is from a different generation', async () => {
    mocks.getRestorableSessionSnapshot.mockResolvedValueOnce(null).mockResolvedValueOnce({
      status: 'available',
      degradation: 'none',
      snapshotGeneration: 'older-generation',
      expiresAt: '2026-08-19T00:00:00.000Z',
    });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv(), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
      })
    ).rejects.toThrow('complete final generation required');

    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.beginSessionSnapshotStopping).not.toHaveBeenCalled();
  });

  it('preserves compute when snapshot completion cannot be re-read durably', async () => {
    mocks.getRestorableSessionSnapshot.mockResolvedValue(null);
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv(), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
      })
    ).rejects.toThrow('snapshot completion was not durably verified');

    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.sleepVmAgentContainer).not.toHaveBeenCalled();
  });

  it('preserves compute when the immutable R2 generation cannot be verified', async () => {
    mocks.getRestorableSessionSnapshot.mockResolvedValueOnce(null).mockResolvedValueOnce({
      status: 'available',
      degradation: 'none',
      expiresAt: '2026-08-19T00:00:00.000Z',
    });
    mocks.verifySessionSnapshotArtifactsForSleep.mockResolvedValue(false);
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv(), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
      })
    ).rejects.toThrow('snapshot artifacts failed durable R2 verification');

    expect(mocks.beginSessionSnapshotStopping).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.failSessionSnapshotSleepBeforeTeardown).toHaveBeenCalledTimes(1);
  });

  it('does not abort a person-initiated Sleep when harness work begins during capture', async () => {
    // A person's Sleep is required (policy a3780107): only a new turn may stop it.
    let harnessActive = false;
    mocks.getSessionState.mockImplementation(async () => ({
      activity: 'idle',
      activityAt: 100,
      runtimeWorkState: harnessActive ? 'active' : 'inactive',
      runtimeWorkCount: harnessActive ? 1 : 0,
      runtimeWorkUpdatedAt: harnessActive ? Date.now() : 90,
      runtimeWorkProgressAt: harnessActive ? Date.now() : 90,
    }));
    mocks.getRestorableSessionSnapshot
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        expiresAt: '2026-08-19T00:00:00.000Z',
      })
      .mockResolvedValue({
        status: 'available',
        degradation: 'none',
        sleepingAt: '2026-08-12T00:00:00.000Z',
        sleepStatus: 'sleeping',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    mocks.verifySessionSnapshotArtifactsForSleep.mockImplementation(async () => {
      harnessActive = true;
      return true;
    });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await sleepWorkspaceSession(buildEnv(), {
      workspaceId: 'workspace-1',
      userId: 'user-1',
      reason: 'test',
    });

    expect(mocks.beginSessionSnapshotStopping).toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalled();
  });

  it('aborts when harness work begins across the artifact-verification barrier', async () => {
    let harnessActive = false;
    mocks.getSessionState.mockImplementation(async () => ({
      activity: 'idle',
      activityAt: 100,
      runtimeWorkState: harnessActive ? 'active' : 'inactive',
      runtimeWorkCount: harnessActive ? 1 : 0,
      runtimeWorkUpdatedAt: harnessActive ? Date.now() : 90,
      runtimeWorkProgressAt: harnessActive ? Date.now() : 90,
    }));
    mocks.getRestorableSessionSnapshot.mockResolvedValueOnce(null).mockResolvedValueOnce({
      status: 'available',
      degradation: 'none',
      expiresAt: '2026-08-19T00:00:00.000Z',
    });
    mocks.verifySessionSnapshotArtifactsForSleep.mockImplementation(async () => {
      harnessActive = true;
      return true;
    });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv(), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
        // A sweep-claimed sleep: a person's Sleep is required and ignores harness work.
        sleepClaimId: 'sweep-claim',
      })
    ).rejects.toThrow('activity changed during snapshot artifact verification');

    expect(mocks.beginSessionSnapshotStopping).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.failSessionSnapshotSleepBeforeTeardown).toHaveBeenCalledTimes(1);
  });

  it('allows a slow but progressing final snapshot to exceed the request timeout budget', async () => {
    const env = {
      ...buildEnv(),
      SESSION_SNAPSHOT_REQUEST_TIMEOUT_MS: '5',
      SESSION_SNAPSHOT_PROGRESS_IDLE_TIMEOUT_MS: '200',
      SESSION_SNAPSHOT_POLL_INTERVAL_MS: '1',
    } as Env;
    mocks.getRestorableSessionSnapshot
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        expiresAt: '2026-08-19T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        sleepingAt: '2026-08-12T00:00:00.000Z',
        sleepStatus: 'sleeping',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    mocks.getSessionSnapshotCaptureState.mockReset();
    mocks.getSessionSnapshotCaptureState
      .mockResolvedValueOnce({
        status: 'pending',
        degradation: 'none',
        snapshotGeneration: null,
        captureGeneration: null,
        updatedAt: '2026-08-15T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        status: 'pending',
        degradation: 'none',
        snapshotGeneration: null,
        captureGeneration: 'generation-final',
        updatedAt: '2026-08-15T00:00:00.010Z',
      })
      .mockResolvedValueOnce({
        status: 'pending',
        degradation: 'none',
        snapshotGeneration: null,
        captureGeneration: 'generation-final',
        updatedAt: '2026-08-15T00:00:00.020Z',
      })
      .mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          status: 'available',
          degradation: 'none',
          snapshotGeneration: 'generation-final',
          captureGeneration: null,
          updatedAt: '2026-08-15T00:00:00.030Z',
        };
      });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(env, {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'slow-progress',
      })
    ).resolves.toMatchObject({ status: 'sleeping' });

    expect(mocks.completeActiveSessionSnapshotAsDegraded).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledTimes(1);
  });

  it('preserves compute when a final snapshot stalls and degrades', async () => {
    const env = {
      ...buildEnv(),
      SESSION_SNAPSHOT_REQUEST_TIMEOUT_MS: '20',
      SESSION_SNAPSHOT_PROGRESS_IDLE_TIMEOUT_MS: '5',
      SESSION_SNAPSHOT_POLL_INTERVAL_MS: '1',
    } as Env;
    let degradedPersisted = false;
    mocks.completeActiveSessionSnapshotAsDegraded.mockImplementation(async () => {
      degradedPersisted = true;
      return 'degraded';
    });
    mocks.getRestorableSessionSnapshot
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'degraded',
        degradation: 'transcript-only',
        expiresAt: '2026-08-19T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        status: 'degraded',
        degradation: 'transcript-only',
        sleepingAt: '2026-08-12T00:00:00.000Z',
        sleepStatus: 'sleeping',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    mocks.getSessionSnapshotCaptureState.mockReset();
    mocks.getSessionSnapshotCaptureState.mockImplementation(async () => {
      if (degradedPersisted) {
        return {
          status: 'degraded',
          degradation: 'transcript-only',
          snapshotGeneration: 'generation-stalled',
          captureGeneration: null,
          updatedAt: '2026-08-15T00:00:00.006Z',
        };
      }
      return {
        status: 'pending',
        degradation: 'none',
        snapshotGeneration: null,
        // The final save registers itself only after it was asked for.
        captureGeneration: mocks.hibernateAgentSessionOnNode.mock.calls.length
          ? 'generation-stalled'
          : null,
        updatedAt: '2026-08-15T00:00:00.000Z',
      };
    });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(env, {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'stalled',
      })
    ).rejects.toThrow('snapshot completion was not durably verified');

    expect(mocks.completeActiveSessionSnapshotAsDegraded).toHaveBeenCalledWith(
      expect.anything(),
      env,
      expect.objectContaining({
        workspaceId: 'workspace-1',
        chatSessionId: 'chat-1',
        captureGeneration: 'generation-stalled',
        reason: 'Workspace snapshot made no progress for 5ms',
      })
    );
    expect(mocks.failSessionSnapshotSleepBeforeTeardown).toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
  });

  it('stops a VM only after a verified complete snapshot', async () => {
    mocks.getSessionSnapshotCaptureState.mockReset();
    mocks.getSessionSnapshotCaptureState
      .mockResolvedValueOnce({
        status: 'pending',
        degradation: 'none',
        snapshotGeneration: null,
        captureGeneration: 'idle-checkpoint-in-progress',
      })
      .mockResolvedValueOnce({
        status: 'pending',
        degradation: 'none',
        snapshotGeneration: null,
        captureGeneration: 'idle-checkpoint-in-progress',
      })
      .mockResolvedValue({
        status: 'available',
        degradation: 'none',
        snapshotGeneration: 'generation-final',
        captureGeneration: null,
      });
    mocks.hibernateAgentSessionOnNode
      .mockResolvedValueOnce({ status: 'pending', accepted: false })
      .mockResolvedValue({ status: 'pending', accepted: true });
    mocks.getRestorableSessionSnapshot
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        expiresAt: '2026-08-19T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        sleepingAt: '2026-08-12T00:00:00.000Z',
        sleepStatus: 'sleeping',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    const env = buildEnv();
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(env, {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
      })
    ).resolves.toMatchObject({ status: 'sleeping', chatSessionId: 'chat-1' });

    expect(mocks.hibernateAgentSessionOnNode.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.stopWorkspaceOnNode.mock.invocationCallOrder[0]
    );
    expect(mocks.hibernateAgentSessionOnNode).toHaveBeenCalledTimes(2);
    expect(mocks.ensureSessionSnapshotForSleep).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      {
        workspaceId: 'workspace-1',
        nodeId: 'node-1',
        projectId: 'project-1',
        userId: 'user-1',
        chatSessionId: 'chat-1',
        agentSessionId: 'agent-session-1',
        runtime: 'vm',
      }
    );
    expect(mocks.ensureSessionSnapshotForSleep.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.claimSessionSnapshotSleep.mock.invocationCallOrder[0]
    );
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeSessionSnapshotSleeping).toHaveBeenCalledTimes(1);
    expect(mocks.sleepSession).toHaveBeenCalledWith(
      env,
      'project-1',
      'chat-1',
      expect.objectContaining({
        runtimeGuard: expect.objectContaining({
          workspaceId: 'workspace-1',
          userId: 'user-1',
          nodeId: 'node-1',
          evictionGeneration: null,
          claimId: expect.any(String),
        }),
      })
    );
    expect(mocks.scheduleWorkspaceDeletion).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'user-1',
      { retryAfterMs: 0 }
    );
    expect(mocks.handOffEmptyWorkspaceNode).toHaveBeenCalledWith(env, {
      nodeId: 'node-1',
      expectedUserId: 'user-1',
      warmTimeoutOverrideMs: null,
      reason: 'session_sleep',
    });
    expect(mocks.stopComputeTracking).toHaveBeenCalledWith(expect.anything(), 'workspace-1');
    expect(mocks.cleanupTaskRun).toHaveBeenCalledWith('task-1', env, null);
  });

  it('re-arms deletion when an already sleeping VM is slept idempotently', async () => {
    mocks.drizzle.mockReturnValue(buildDb('vm', 'sleeping', 'in_progress', false));
    mocks.getRestorableSessionSnapshot.mockResolvedValue({
      status: 'available',
      degradation: 'none',
      sleepingAt: '2026-08-12T00:00:00.000Z',
      sleepStatus: 'sleeping',
      expiresAt: '2026-08-19T00:00:00.000Z',
    });
    const env = buildEnv();
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(env, {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'retry',
      })
    ).resolves.toMatchObject({ status: 'sleeping', workspaceId: 'workspace-1' });

    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.scheduleWorkspaceDeletion).toHaveBeenCalledWith(
      'node-1',
      'workspace-1',
      'user-1',
      { retryAfterMs: 0 }
    );
    expect(mocks.handOffEmptyWorkspaceNode).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ nodeId: 'node-1', reason: 'session_sleep' })
    );
  });

  it('acknowledges a Cloudflare Container stop and commits lifecycle and usage in one D1 batch', async () => {
    const db = buildDb('cf-container');
    mocks.drizzle.mockReturnValue(db);
    mocks.getRestorableSessionSnapshot
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        runtime: 'cf-container',
        expiresAt: '2026-08-19T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        sleepingAt: '2026-08-12T00:00:00.000Z',
        sleepStatus: 'sleeping',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    mocks.sleepVmAgentContainer.mockResolvedValue(undefined);
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await sleepWorkspaceSession(buildEnv(), {
      workspaceId: 'workspace-1',
      userId: 'user-1',
      reason: 'test',
    });

    expect(mocks.sleepVmAgentContainer).toHaveBeenCalledWith(expect.anything(), 'node-1', {
      requestTimeoutMs: undefined,
    });
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(db.batch).toHaveBeenCalledWith(expect.arrayContaining([expect.anything()]));
    expect(db.batch.mock.calls[0]?.[0]).toHaveLength(4);
    expect(mocks.cleanupTaskRun).not.toHaveBeenCalled();
    expect(mocks.stopComputeTracking).not.toHaveBeenCalled();
  });

  it('aborts before teardown when ProjectData activity changes during capture', async () => {
    mocks.getSessionState
      .mockResolvedValueOnce({ activity: 'idle', activityAt: 100 })
      .mockResolvedValueOnce({ activity: 'prompting', activityAt: 101 });
    mocks.getRestorableSessionSnapshot.mockResolvedValueOnce(null).mockResolvedValueOnce({
      status: 'available',
      degradation: 'none',
      expiresAt: '2026-08-19T00:00:00.000Z',
    });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv(), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
        // A sweep-claimed sleep: a person's Sleep is required and ignores harness work.
        sleepClaimId: 'sweep-claim',
      })
    ).rejects.toThrow('Workspace activity changed');

    expect(mocks.beginSessionSnapshotStopping).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.failSessionSnapshotSleepBeforeTeardown).toHaveBeenCalledTimes(1);
  });

  // DISCRIMINATING: this test MUST fail when the isHarnessWorkLeaseActive
  // check in the stateBefore gate (session-sleep.ts, sleepWorkspaceSession)
  // is removed. It covers the scenario where harness work is active from
  // the start (not just appearing mid-verification), proving the check at
  // the very first gate prevents the destructive path.
  it('aborts before stopping when harness work is active from the start', async () => {
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: 100,
      runtimeWorkState: 'active',
      runtimeWorkCount: 2,
      runtimeWorkSource: 'claude_sdk',
      runtimeWorkUpdatedAt: Date.now() - 10_000,
      runtimeWorkProgressAt: Date.now() - 10_000,
    });
    mocks.getRestorableSessionSnapshot
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv(), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
        // A sweep-claimed sleep: a person's Sleep is required and ignores harness work.
        sleepClaimId: 'sweep-claim',
      })
    ).rejects.toThrow('Harness-owned background work is active');

    expect(mocks.beginSessionSnapshotStopping).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.sleepSession).not.toHaveBeenCalled();
    expect(mocks.failSessionSnapshotSleepBeforeTeardown).toHaveBeenCalledTimes(1);
  });

  // Teardown counterpart of the eligibility tests above: none of the three
  // point-of-no-return gates may abort a sleep because the session has children.
  it('completes teardown for an idle orchestrator whose child/subtask work is still running', async () => {
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: 100,
    });
    mocks.getRestorableSessionSnapshot
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        expiresAt: '2026-08-19T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        sleepingAt: '2026-08-12T00:00:00.000Z',
        sleepStatus: 'sleeping',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    const database = buildD1Database({ activeChildTask: { id: 'child-1' } });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv({ DATABASE: database }), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
      })
    ).resolves.toMatchObject({ status: 'sleeping', chatSessionId: 'chat-1' });

    expect(mocks.beginSessionSnapshotStopping).toHaveBeenCalledTimes(1);
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledTimes(1);
    expect(mocks.failSessionSnapshotSleepBeforeTeardown).not.toHaveBeenCalled();
    // The runtime/claim authorization preflight is required; child lineage is
    // still never consulted, and no additional database read is permitted here.
    expect(database.prepare).toHaveBeenCalledTimes(1);
    expect(database.prepare).toHaveBeenCalledWith(
      expect.stringContaining('JOIN session_snapshots s ON s.workspace_id = w.id')
    );
    expect(database.prepare).not.toHaveBeenCalledWith(expect.stringMatching(/\bFROM\s+tasks\b/i));
  });

  // `POST /api/workspaces/:id/sleep` calls sleepWorkspaceSession directly, with no
  // preceding eligibility check. The teardown gates therefore must NOT re-impose
  // the unattended scheduler's idle interval: a user pressing Sleep one second
  // after their agent finished would otherwise get an error for up to
  // SESSION_SLEEP_AFTER_MS (15 min default). This fails if the gates are switched
  // to the `idle-interval-elapsed` policy.
  it('sleeps on explicit request immediately after the prompt turn ends', async () => {
    const justWentIdleAt = Date.now() - 1_000;
    mocks.getSessionState.mockResolvedValue({ activity: 'idle', activityAt: justWentIdleAt });
    mocks.getRestorableSessionSnapshot
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        expiresAt: '2026-08-19T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        sleepingAt: '2026-08-12T00:00:00.000Z',
        sleepStatus: 'sleeping',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv({ SESSION_SLEEP_AFTER_MS: '900000' }), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'Explicit workspace sleep API request',
      })
    ).resolves.toMatchObject({ status: 'sleeping', chatSessionId: 'chat-1' });

    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledTimes(1);
    expect(mocks.failSessionSnapshotSleepBeforeTeardown).not.toHaveBeenCalled();
  });

  // Gate 2 (stateAfter): harness work starts between stateBefore and
  // stateAfter. stateBefore is idle, stateAfter has active harness work.
  it('aborts after snapshot when harness work begins during verification', async () => {
    const now = Date.now();
    let callCount = 0;
    mocks.getSessionState.mockImplementation(async () => {
      callCount++;
      if (callCount <= 1) {
        // stateBefore: idle, no harness work
        return {
          activity: 'idle',
          activityAt: 100,
          runtimeWorkState: null,
          runtimeWorkUpdatedAt: null,
          runtimeWorkProgressAt: null,
        };
      }
      // stateAfter: harness work has started
      return {
        activity: 'idle',
        activityAt: 100,
        runtimeWorkState: 'active',
        runtimeWorkCount: 1,
        runtimeWorkSource: 'claude_sdk',
        runtimeWorkUpdatedAt: now - 1_000,
        runtimeWorkProgressAt: now - 1_000,
      };
    });
    mocks.getRestorableSessionSnapshot
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv(), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
        // A sweep-claimed sleep: a person's Sleep is required and ignores harness work.
        sleepClaimId: 'sweep-claim',
      })
    ).rejects.toThrow('Workspace activity changed while the final snapshot was captured');

    expect(mocks.beginSessionSnapshotStopping).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.sleepSession).not.toHaveBeenCalled();
    expect(mocks.failSessionSnapshotSleepBeforeTeardown).toHaveBeenCalledTimes(1);
  });

  // The ceiling must also block sleep at the point-of-no-return. This test
  // uses the same scenario but with an expired ceiling so sleep proceeds,
  // proving the ceiling is checked at every gate.
  it('allows sleep when harness work lease has expired', async () => {
    const now = Date.now();
    mocks.getSessionState.mockResolvedValue({
      activity: 'idle',
      activityAt: 100,
      runtimeWorkState: 'active',
      runtimeWorkCount: 1,
      runtimeWorkSource: 'claude_sdk',
      runtimeWorkUpdatedAt: now - 121_000,
      runtimeWorkProgressAt: now - 121_000,
    });
    mocks.getRestorableSessionSnapshot
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        expiresAt: '2026-08-19T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        sleepingAt: '2026-08-12T00:00:00.000Z',
        sleepStatus: 'sleeping',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await sleepWorkspaceSession(buildEnv({ HARNESS_BACKGROUND_WORK_LEASE_MS: '120000' }), {
      workspaceId: 'workspace-1',
      userId: 'user-1',
      reason: 'test',
    });

    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeSessionSnapshotSleeping).toHaveBeenCalledTimes(1);
  });

  it('rolls a reclaimed stopping claim forward without recapturing', async () => {
    mocks.claimSessionSnapshotSleep.mockResolvedValueOnce({
      status: 'claimed',
      claimId: 'claim-repair',
      phase: 'stopping',
    });
    mocks.getRestorableSessionSnapshot
      .mockResolvedValueOnce({ status: 'available', degradation: 'none' })
      .mockResolvedValueOnce({ status: 'available', degradation: 'none' })
      .mockResolvedValueOnce({
        status: 'available',
        degradation: 'none',
        sleepingAt: '2026-08-12T00:00:00.000Z',
        sleepStatus: 'sleeping',
        expiresAt: '2026-08-19T00:00:00.000Z',
      });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await sleepWorkspaceSession(buildEnv(), {
      workspaceId: 'workspace-1',
      userId: 'user-1',
      reason: 'repair',
      sleepClaimId: 'claim-repair',
    });

    expect(mocks.hibernateAgentSessionOnNode).not.toHaveBeenCalled();
    expect(mocks.stopWorkspaceOnNode).toHaveBeenCalledTimes(1);
    expect(mocks.finalizeSessionSnapshotSleeping).toHaveBeenCalledTimes(1);
  });

  it('does not stop a runtime for a reclaimed legacy degraded stopping claim', async () => {
    mocks.claimSessionSnapshotSleep.mockResolvedValueOnce({
      status: 'claimed',
      claimId: 'claim-repair',
      phase: 'stopping',
    });
    mocks.getRestorableSessionSnapshot
      .mockResolvedValueOnce({ status: 'degraded', degradation: 'home-skipped' })
      .mockResolvedValueOnce({ status: 'degraded', degradation: 'home-skipped' });
    const { sleepWorkspaceSession } = await import('../../../src/services/session-sleep');

    await expect(
      sleepWorkspaceSession(buildEnv(), {
        workspaceId: 'workspace-1',
        userId: 'user-1',
        reason: 'test',
      })
    ).rejects.toThrow('Stopping claim lacks a complete verified workspace snapshot');
    expect(mocks.stopWorkspaceOnNode).not.toHaveBeenCalled();
    expect(mocks.sleepVmAgentContainer).not.toHaveBeenCalled();
  });
});
