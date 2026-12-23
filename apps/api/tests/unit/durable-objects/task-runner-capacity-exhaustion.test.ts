/**
 * Capacity-exhaustion behaviour of the real `node_provisioning` step.
 *
 * Renamed from task-runner-size-fallback.test.ts. The legacy VM-size descent
 * this file used to assert (large -> medium -> small on transient capacity) is
 * GONE: it silently provisioned smaller hardware than the caller's resolved
 * requirements asked for whenever the size happened to be default-derived.
 * The tests that asserted the descent were removed rather than relaxed; the
 * invariants worth keeping ("an explicit size never downgrades", "a non-capacity
 * provider error fails fast") were kept and are now stronger, because NOTHING
 * downgrades a size any more.
 *
 * What replaces the descent is the effective pool's own `exhaustionPolicy`,
 * exercised below through `handleNodeProvisioning` itself.
 */
import { GcpProvider, ProviderError, ScalewayProvider } from '@simple-agent-manager/providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { handleNodeProvisioning } from '../../../src/durable-objects/task-runner/node-steps';
import type {
  TaskRunnerContext,
  TaskRunnerState,
} from '../../../src/durable-objects/task-runner/types';
import { CapacityPoolNodeLimitExceededError } from '../../../src/services/nodes';

// Mock the dynamically-imported service modules. node-steps imports these via
// `await import(...)` inside handleNodeProvisioning, so the mocks apply to the
// dynamic import too.
const createNodeRecord = vi.fn();
const provisionNode = vi.fn();
vi.mock('../../../src/services/nodes', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/services/nodes')>();
  return {
    CapacityPoolNodeLimitExceededError: original.CapacityPoolNodeLimitExceededError,
    createNodeRecord: (...args: unknown[]) => createNodeRecord(...args),
    provisionNode: (...args: unknown[]) => provisionNode(...args),
  };
});

const getRuntimeLimits = vi.fn(() => ({ nodeHeartbeatStaleSeconds: 180 }));
vi.mock('../../../src/services/limits', () => ({
  getRuntimeLimits: (...args: unknown[]) => getRuntimeLimits(...args),
}));

const resolveCredentialSource = vi.fn();
vi.mock('../../../src/services/provider-credentials', () => ({
  resolveCredentialSource: (...args: unknown[]) => resolveCredentialSource(...args),
}));

const checkQuotaForUser = vi.fn();
vi.mock('../../../src/services/compute-quotas', () => ({
  checkQuotaForUser: (...args: unknown[]) => checkQuotaForUser(...args),
}));

vi.mock('drizzle-orm/d1', () => ({
  drizzle: () => ({}),
}));

function capacityError(size: string): ProviderError {
  return new ProviderError('hetzner', 503, `No ${size} capacity`, {
    providerCode: 'resource_unavailable',
    category: 'transient_capacity',
  });
}

/**
 * The 2026-09-09 production incident, at provider fidelity.
 *
 * `providerFetch` builds every HTTP ProviderError as
 * `new ProviderError(name, status, message, { providerCode })` — with NO `category`, so it
 * defaults to 'unknown'. Every pre-existing test in this file uses `capacityError()`, which
 * hand-feeds `category: 'transient_capacity'`; that is why the whole fallback-chain suite was
 * green while the chain was dead in production (`.claude/rules/62`). This factory must never
 * set `category`.
 *
 * Message and status are copied verbatim from prod `platform_errors`
 * (`statusCode: 412`, "hetzner API error (412): error during placement").
 */
function placementError(): ProviderError {
  return new ProviderError('hetzner', 412, 'hetzner API error (412): error during placement', {
    providerCode: 'placement_error',
  });
}

/** The same 412, with no structured code at all — the shape prod logs actually prove. */
function placementErrorWithoutCode(): ProviderError {
  return new ProviderError('hetzner', 412, 'hetzner API error (412): error during placement');
}

/**
 * Discriminating control: a genuinely non-capacity provider failure, built the same way
 * `providerFetch` builds it. Must still fail fast without touching the alternative.
 */
function authError(): ProviderError {
  return new ProviderError('hetzner', 401, 'hetzner API error (401): invalid token', {
    providerCode: 'unauthorized',
  });
}

/** Sentinel returned by a `firstResolver` to defer to the default SELECT handling. */
const FALLTHROUGH = Symbol('fallthrough');

interface DbMockOptions {
  nodeCount?: number;
  /** Status returned by the post-provision verification SELECT, keyed by node id. */
  nodeStatusById?: Record<string, { status: string; error_message: string | null }>;
  /**
   * Optional override for `.first()` results. Return a row (or null) to handle a
   * query, or FALLTHROUGH to use the default COUNT/status handling. Lets the
   * crash-recovery tests express only their differing SELECT branches without
   * re-declaring the whole prepare/bind/first/run mock.
   */
  firstResolver?: (sql: string, bound: unknown[]) => unknown;
}

function createDbMock(opts: DbMockOptions) {
  const runCalls: Array<{ sql: string; args: unknown[] }> = [];
  const DATABASE = {
    batch(statements: Array<{ run: () => Promise<unknown> }>) {
      return Promise.all(statements.map((statement) => statement.run()));
    },
    prepare(sql: string) {
      let bound: unknown[] = [];
      return {
        bind(...args: unknown[]) {
          bound = args;
          return this;
        },
        first() {
          if (
            sql.includes('SELECT id FROM tasks WHERE id = ? AND project_id = ? AND user_id = ?')
          ) {
            return Promise.resolve({ id: bound[0] });
          }
          if (opts.firstResolver) {
            const resolved = opts.firstResolver(sql, bound);
            if (resolved !== FALLTHROUGH) return Promise.resolve(resolved);
          }
          if (sql.includes('SELECT COUNT(*) as c FROM nodes')) {
            return Promise.resolve({ c: opts.nodeCount ?? 0 });
          }
          if (sql.includes('SELECT status, error_message FROM nodes')) {
            const id = String(bound[0]);
            return Promise.resolve(
              opts.nodeStatusById?.[id] ?? { status: 'running', error_message: null }
            );
          }
          return Promise.resolve(null);
        },
        all() {
          return Promise.resolve({ results: [] });
        },
        run() {
          runCalls.push({ sql, args: bound });
          return Promise.resolve({ success: true, meta: { changes: 1 } });
        },
      };
    },
  };
  return { DATABASE, runCalls };
}

/** Locate the UPDATE that persists the provisioned (downgraded) size, if any. */
function findDowngradeWrite(runCalls: Array<{ sql: string; args: unknown[] }>) {
  return runCalls.find((c) => c.sql.includes('UPDATE tasks SET provisioned_vm_size = ?'));
}

function createContext(
  database: ReturnType<typeof createDbMock>['DATABASE'],
  envOverrides: Record<string, string> = {}
): TaskRunnerContext {
  return {
    env: {
      DATABASE: database,
      MAX_NODES_PER_USER: '10',
      COMPUTE_QUOTA_ENFORCEMENT_ENABLED: 'false',
      ...envOverrides,
    },
    ctx: {
      storage: {
        put: vi.fn().mockResolvedValue(undefined),
        setAlarm: vi.fn(),
      },
    },
    assertRecoveryAuthority: vi.fn().mockResolvedValue(undefined),
    advanceToStep: vi.fn().mockResolvedValue(undefined),
    getProvisionPollIntervalMs: vi.fn(() => 1000),
    getProvisionTimeoutMs: vi.fn(() => 600_000),
    updateD1ExecutionStep: vi.fn().mockResolvedValue(undefined),
  } as unknown as TaskRunnerContext;
}

function createState(
  overrides: {
    vmSize?: 'small' | 'medium' | 'large';
    vmSizeSource?: string;
    capacityPoolSelection?: TaskRunnerState['config']['capacityPoolSelection'];
  } = {}
): TaskRunnerState {
  return {
    version: 1,
    taskId: 'task-1',
    projectId: 'project-1',
    userId: 'user-1',
    currentStep: 'node_provisioning',
    stepResults: {
      nodeId: null,
      autoProvisioned: false,
      workspaceId: null,
      chatSessionId: null,
      agentSessionId: null,
      agentStarted: false,
      mcpToken: null,
      provisionedVmSize: null,
    },
    config: {
      vmSize: overrides.vmSize ?? 'large',
      vmLocation: 'fsn1',
      branch: 'main',
      preferredNodeId: null,
      userName: null,
      userEmail: null,
      githubId: null,
      taskTitle: 'capacity test',
      taskDescription: null,
      repository: 'owner/repo',
      installationId: '123',
      outputBranch: null,
      defaultBranch: 'main',
      projectDefaultVmSize: null,
      chatSessionId: null,
      agentType: null,
      workspaceProfile: null,
      devcontainerConfigName: null,
      cloudProvider: null,
      credentialAttributionUserId: 'user-1',
      credentialAttributionProjectId: null,
      credentialAttributionSource: 'user',
      taskMode: 'task',
      model: null,
      effort: null,
      permissionMode: null,
      opencodeProvider: null,
      opencodeBaseUrl: null,
      systemPromptAppend: null,
      agentProfileHint: null,
      attachments: null,
      projectScaling: null,
      capacityPoolSelection: overrides.capacityPoolSelection ?? null,
      vmSizeSource: (overrides.vmSizeSource ??
        'project') as TaskRunnerState['config']['vmSizeSource'],
    },
    retryCount: 0,
    workspaceReadyReceived: false,
    workspaceReadyStatus: null,
    workspaceErrorMessage: null,
    createdAt: Date.now(),
    lastStepAt: Date.now(),
    provisioningStartedAt: null,
    agentReadyStartedAt: null,
    workspaceDispatchStartedAt: null,
    workspaceDispatchAttempts: 0,
    workspaceDispatchLastAttemptAt: null,
    workspaceDispatchLastError: null,
    workspaceDispatchAckedAt: null,
    lastD1Step: null,
    completed: false,
  };
}

function capacityPoolSelection(): NonNullable<TaskRunnerState['config']['capacityPoolSelection']> {
  const snapshot = {
    capacityPoolId: 'pool-user-1',
    capacityPoolScope: 'user' as const,
    capacityPoolRevision: 2,
    capacitySourceId: 'source-user-1',
    capacityPoolCandidateId: 'candidate-user-large',
    placementCredentialSource: 'user' as const,
    placementCredentialReference: 'credentials:credential-user-1',
    placementCredentialVersion: 42,
    capacityPoolProjectId: null,
    workloadRole: 'workspace' as const,
    providerInstanceType: 'vc2-6c-16gb',
    providerInstanceVcpuCount: 6,
    providerInstanceMemoryMb: 16 * 1024,
    providerInstanceDiskGb: 320,
    providerInstancePriceDisplay: '~$80/mo',
    providerInstancePriceCurrency: 'USD',
    providerInstancePriceMonthlyCents: 8000,
    providerInstancePriceHourlyMicros: 109589,
    placementExplanationJson: JSON.stringify({ candidate: 'candidate-user-large' }),
  };
  return {
    poolId: 'pool-user-1',
    scope: 'user',
    revision: 2,
    strategy: 'pack',
    exhaustionPolicy: 'fail',
    maxNodes: 3,
    capacityPoolProjectId: null,
    workloadRole: 'workspace',
    poolSnapshot: { ...snapshot, capacitySourceId: null, capacityPoolCandidateId: null },
    candidates: [
      {
        id: 'candidate-user-large',
        poolId: 'pool-user-1',
        capacitySourceId: 'source-user-1',
        provider: 'vultr',
        location: 'ewr',
        workloadRole: 'workspace',
        runtime: 'vm',
        machineClass: 'shared-vm',
        machineSize: 'large',
        providerInstanceType: 'vc2-6c-16gb',
        providerInstanceVcpuCount: 6,
        providerInstanceMemoryMb: 16 * 1024,
        providerInstanceDiskGb: 320,
        providerInstancePriceDisplay: '~$80/mo',
        providerInstancePriceCurrency: 'USD',
        providerInstancePriceMonthlyCents: 8000,
        providerInstancePriceHourlyMicros: 109589,
        priority: 0,
        candidateOrder: 0,
        credentialAttributionSource: 'user',
        placementCredentialSource: 'user',
        placementCredentialReference: 'credentials:credential-user-1',
        placementCredentialVersion: 42,
        capacityPoolProjectId: null,
        snapshot,
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resolveCredentialSource.mockReset();
  getRuntimeLimits.mockReturnValue({ nodeHeartbeatStaleSeconds: 180 });
  createNodeRecord.mockImplementation(async (_env: unknown, opts: { vmSize: string }) => ({
    id: `node-${opts.vmSize}`,
  }));
});

describe('TaskRunner capacity exhaustion', () => {
  it('rechecks the pool ceiling after winning the provisioning lease', async () => {
    let poolCountReads = 0;
    resolveCredentialSource.mockResolvedValue({
      credentialSource: 'user',
      providerName: 'vultr',
    });
    const { DATABASE } = createDbMock({
      firstResolver: (sql) => {
        if (sql.includes('capacity_pool_id = ?') && sql.includes('COUNT(*) AS count')) {
          poolCountReads += 1;
          return { count: poolCountReads === 1 ? 2 : 3 };
        }
        return FALLTHROUGH;
      },
    });
    const rc = createContext(DATABASE, { VM_ADMISSION_CONTROL_MODE: 'off' });
    const state = createState({ capacityPoolSelection: capacityPoolSelection() });

    await handleNodeProvisioning(state, rc);

    expect(poolCountReads).toBeGreaterThanOrEqual(2);
    expect(createNodeRecord).not.toHaveBeenCalled();
    expect(provisionNode).not.toHaveBeenCalled();
    expect(rc.advanceToStep).not.toHaveBeenCalled();
    expect(rc.ctx.storage.setAlarm).toHaveBeenCalled();
  });

  it('does not call the provider when the atomic pool insert loses a cross-domain race', async () => {
    createNodeRecord.mockRejectedValueOnce(new CapacityPoolNodeLimitExceededError());
    const { DATABASE } = createDbMock({
      firstResolver: (sql) =>
        sql.includes('capacity_pool_id = ?') && sql.includes('COUNT(*) AS count')
          ? { count: 2 }
          : FALLTHROUGH,
    });
    const rc = createContext(DATABASE);
    const state = createState({ capacityPoolSelection: capacityPoolSelection() });

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: 'Capacity pool node limit (3) reached and no node can fit the request.',
      permanent: true,
    });

    expect(createNodeRecord).toHaveBeenCalledOnce();
    expect(provisionNode).not.toHaveBeenCalled();
  });

  it('releases the provisioning lease and waits after the named pool-limit error', async () => {
    createNodeRecord.mockRejectedValueOnce(new CapacityPoolNodeLimitExceededError());
    resolveCredentialSource.mockResolvedValue({
      credentialSource: 'user',
      providerName: 'vultr',
    });
    const { DATABASE, runCalls } = createDbMock({
      firstResolver: (sql) => {
        if (sql.includes('capacity_pool_id = ?') && sql.includes('COUNT(*) AS count')) {
          return { count: 2 };
        }
        if (sql.includes('FROM vm_provisioning_leases')) {
          return {
            owner_task_id: 'task-1',
            fencing_token: 1,
            expires_at: new Date(Date.now() + 60_000).toISOString(),
          };
        }
        return FALLTHROUGH;
      },
    });
    const rc = createContext(DATABASE, { VM_ADMISSION_CONTROL_MODE: 'enforce' });
    const state = createState({ capacityPoolSelection: capacityPoolSelection() });

    await handleNodeProvisioning(state, rc);

    expect(createNodeRecord).toHaveBeenCalledOnce();
    expect(provisionNode).not.toHaveBeenCalled();
    expect(rc.advanceToStep).not.toHaveBeenCalled();
    expect(runCalls).toContainEqual({
      sql: expect.stringContaining('DELETE FROM vm_provisioning_leases'),
      args: [expect.any(String), 'task-1', 1],
    });
    expect(state.admissionScopeKey).toBeNull();
    expect(state.admissionLeaseToken).toBeNull();
    expect(rc.updateD1ExecutionStep).toHaveBeenCalledWith('task-1', 'waiting_for_node_capacity');
    expect(rc.ctx.storage.setAlarm).toHaveBeenCalledWith(expect.any(Number));
    expect(
      runCalls.some(
        (call) =>
          call.sql.includes("SET state = 'waiting'") && call.args[0] === 'capacity_pool_node_limit'
      )
    ).toBe(true);
  });

  it('does not provision through legacy fallback when the selected pool has no candidates', async () => {
    const { DATABASE } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({
      capacityPoolSelection: {
        ...capacityPoolSelection(),
        candidates: [],
      },
    });

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message:
        'No active compute pool offerings in the selected user pool satisfy the requested resources.',
      permanent: true,
    });

    expect(createNodeRecord).not.toHaveBeenCalled();
    expect(provisionNode).not.toHaveBeenCalled();
  });

  it('rechecks source authority after alarm entry and before creating a node record', async () => {
    const { DATABASE } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({ vmSize: 'medium', vmSizeSource: 'project' });
    const revoked = Object.assign(new Error('Session recovery authority was revoked'), {
      permanent: true,
    });
    vi.mocked(rc.assertRecoveryAuthority).mockRejectedValueOnce(revoked);

    await expect(handleNodeProvisioning(state, rc)).rejects.toBe(revoked);

    expect(createNodeRecord).not.toHaveBeenCalled();
    expect(provisionNode).not.toHaveBeenCalled();
  });

  it('rechecks authority between the node record and paid provider provisioning', async () => {
    const { DATABASE } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({ vmSize: 'medium', vmSizeSource: 'project' });
    const revoked = Object.assign(new Error('Session recovery authority was revoked'), {
      permanent: true,
    });
    vi.mocked(rc.assertRecoveryAuthority)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(revoked);

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: 'Session recovery authority was revoked',
      permanent: true,
    });

    expect(createNodeRecord).toHaveBeenCalledOnce();
    expect(provisionNode).not.toHaveBeenCalled();
    expect(state.stepResults).toMatchObject({
      nodeId: 'node-medium',
      autoProvisioned: true,
    });
  });

  it('does NOT record a downgrade when the first (requested) size succeeds', async () => {
    provisionNode.mockResolvedValue(undefined);
    const { DATABASE, runCalls } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({ vmSize: 'large', vmSizeSource: 'project' });

    await handleNodeProvisioning(state, rc);

    expect(provisionNode).toHaveBeenCalledTimes(1);
    expect(state.stepResults.provisionedVmSize).toBe('large');
    expect(state.config.vmSize).toBe('large');
    expect(findDowngradeWrite(runCalls)).toBeUndefined();
    expect(rc.advanceToStep).toHaveBeenCalledWith(state, 'node_agent_ready');
  });

  it('auto-provisions with the selected capacity-pool candidate target and task snapshot', async () => {
    const { DATABASE, runCalls } = createDbMock({});
    const rc = createContext(DATABASE);
    const selection = capacityPoolSelection();
    const state = createState({
      vmSize: 'small',
      vmSizeSource: 'project',
      capacityPoolSelection: selection,
    });

    await handleNodeProvisioning(state, rc);

    expect(createNodeRecord).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        vmSize: 'large',
        vmLocation: 'ewr',
        cloudProvider: 'vultr',
        providerInstanceType: 'vc2-6c-16gb',
        credentialAttributionSource: 'user',
        capacityPlacementSnapshot: expect.objectContaining({
          capacityPoolId: 'pool-user-1',
          capacitySourceId: 'source-user-1',
          capacityPoolCandidateId: 'candidate-user-large',
          providerInstanceType: 'vc2-6c-16gb',
        }),
      })
    );
    expect(state.config.vmSize).toBe('large');
    expect(state.config.vmLocation).toBe('ewr');
    expect(state.config.cloudProvider).toBe('vultr');
    expect(state.config.providerInstanceType).toBe('vc2-6c-16gb');
    expect(state.stepResults.capacityPlacementSnapshot).toMatchObject({
      capacityPoolId: 'pool-user-1',
      capacitySourceId: 'source-user-1',
      capacityPoolCandidateId: 'candidate-user-large',
      providerInstanceType: 'vc2-6c-16gb',
    });
    expect(
      runCalls.find(
        (call) =>
          call.sql.includes('auto_provisioned_node_id') &&
          call.sql.includes('capacity_pool_candidate_id')
      )?.args
    ).toContain('candidate-user-large');
  });

  it('never downgrades an explicit size — fails with a clear message', async () => {
    provisionNode.mockImplementation(async () => {
      throw capacityError('large');
    });
    const { DATABASE, runCalls } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({ vmSize: 'large', vmSizeSource: 'task' });

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: 'No capacity available for large. Last provider error: No large capacity',
      permanent: true,
    });
    // Only the requested size attempted — no descent.
    expect(provisionNode).toHaveBeenCalledTimes(1);
    expect(findDowngradeWrite(runCalls)).toBeUndefined();
    expect(rc.advanceToStep).not.toHaveBeenCalled();
  });

  it.each(['trigger', 'agent-profile'])(
    'never downgrades a %s-sourced size — fails with a clear message',
    async (source) => {
      provisionNode.mockImplementation(async () => {
        throw capacityError('large');
      });
      const { DATABASE, runCalls } = createDbMock({});
      const rc = createContext(DATABASE);
      const state = createState({ vmSize: 'large', vmSizeSource: source });

      await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
        message: 'No capacity available for large. Last provider error: No large capacity',
        permanent: true,
      });
      expect(provisionNode).toHaveBeenCalledTimes(1);
      expect(findDowngradeWrite(runCalls)).toBeUndefined();
      expect(rc.advanceToStep).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      label: 'non-capacity',
      error: new ProviderError('hetzner', 400, 'Bad VM config', {
        providerCode: 'invalid_input',
        category: 'invalid_config',
      }),
      message: 'Bad VM config',
    },
    {
      // quota_exceeded is NOT transient capacity — descent must not happen. With no
      // admission queue to park on it still fails fast, but since 2026-09-25 it says
      // which limit was hit and what to do, keeping the provider's text at the end.
      label: 'quota-exhausted',
      error: new ProviderError('hetzner', 429, 'Server limit exceeded', {
        providerCode: 'server_limit_exceeded',
        category: 'quota_exceeded',
      }),
      message:
        'Your Hetzner account has reached its server limit. Delete unused nodes to free ' +
        'capacity, or raise the limit in the Hetzner Console (Limits). Provider error: ' +
        'Server limit exceeded',
    },
  ])('fails fast on a $label provider error without descending', async ({ error, message }) => {
    provisionNode.mockImplementation(async () => {
      throw error;
    });
    const { DATABASE, runCalls } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({ vmSize: 'large', vmSizeSource: 'project' });

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message,
      permanent: true,
    });
    expect(provisionNode).toHaveBeenCalledTimes(1);
    expect(findDowngradeWrite(runCalls)).toBeUndefined();
    expect(rc.advanceToStep).not.toHaveBeenCalled();
  });

  it.each(['project', 'platform'])(
    'no longer descends a %s-default-derived size on transient capacity',
    async (source) => {
      // This is the removed legacy behaviour, asserted from the other side: a
      // default-derived size used to descend the large->medium->small ladder.
      // It now makes exactly one attempt, like every other size source.
      provisionNode.mockImplementation(async () => {
        throw capacityError('large');
      });
      const { DATABASE, runCalls } = createDbMock({});
      const rc = createContext(DATABASE);
      const state = createState({ vmSize: 'large', vmSizeSource: source });

      await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
        message: 'No capacity available for large. Last provider error: No large capacity',
        permanent: true,
      });
      expect(provisionNode).toHaveBeenCalledTimes(1);
      expect(createNodeRecord).toHaveBeenCalledTimes(1);
      // Nothing smaller than the request was ever created.
      expect(createNodeRecord).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ vmSize: 'medium' })
      );
      expect(findDowngradeWrite(runCalls)).toBeUndefined();
    }
  );

  it('recovers an already-provisioned node after a crash instead of creating a duplicate', async () => {
    // Simulate a prior attempt that provisioned node-medium (a downgrade from
    // the requested large) but crashed before persisting nodeId to DO storage.
    // The task row still records the node via auto_provisioned_node_id.
    const { DATABASE, runCalls } = createDbMock({
      firstResolver(sql) {
        if (sql.includes('SELECT auto_provisioned_node_id FROM tasks')) {
          return { auto_provisioned_node_id: 'node-medium' };
        }
        if (sql.includes('vm_size AS vmSize')) {
          return {
            id: 'node-medium',
            status: 'running',
            vmSize: 'medium',
            capacityPoolId: null,
            capacityPoolScope: null,
            capacityPoolRevision: null,
            capacitySourceId: null,
            capacityPoolCandidateId: null,
            placementCredentialSource: null,
            placementCredentialReference: null,
            placementCredentialVersion: null,
            capacityPoolProjectId: null,
            workloadRole: null,
            placementExplanationJson: null,
          };
        }
        if (sql.includes('SELECT id, status, error_message FROM nodes')) {
          return { id: 'node-medium', status: 'running', error_message: null };
        }
        return FALLTHROUGH;
      },
    });
    const rc = createContext(DATABASE);
    const state = createState({ vmSize: 'large', vmSizeSource: 'project' });

    await handleNodeProvisioning(state, rc);

    // No duplicate node created — the existing one was adopted.
    expect(createNodeRecord).not.toHaveBeenCalled();
    expect(provisionNode).not.toHaveBeenCalled();
    expect(state.stepResults.nodeId).toBe('node-medium');
    expect(state.stepResults.autoProvisioned).toBe(true);
    expect(state.stepResults.provisionedVmSize).toBe('medium');
    expect(state.config.vmSize).toBe('medium');
    // The hydrated state must be persisted to DO storage so a subsequent crash
    // resumes from the adopted node rather than re-running recovery.
    expect(rc.ctx.storage.put).toHaveBeenCalledWith('state', state);
    // The downgrade is re-recorded in case the crash pre-empted the original write.
    expect(findDowngradeWrite(runCalls)?.args[0]).toBe('medium');
    expect(rc.advanceToStep).toHaveBeenCalledWith(state, 'node_agent_ready');
  });

  it('does not adopt a capacity-deleted node row on recovery and (re)provisions', async () => {
    // auto_provisioned_node_id points to a node that was deleted after a capacity
    // failure — the row is gone, so recovery must fall through to fresh provisioning.
    provisionNode.mockResolvedValue(undefined);
    const { DATABASE } = createDbMock({
      firstResolver(sql) {
        if (sql.includes('SELECT auto_provisioned_node_id FROM tasks')) {
          return { auto_provisioned_node_id: 'node-deleted' };
        }
        if (sql.includes('vm_size AS vmSize')) {
          return null; // deleted row
        }
        return FALLTHROUGH;
      },
    });
    const rc = createContext(DATABASE);
    const state = createState({ vmSize: 'large', vmSizeSource: 'project' });

    await handleNodeProvisioning(state, rc);

    expect(createNodeRecord).toHaveBeenCalledTimes(1);
    expect(provisionNode).toHaveBeenCalledTimes(1);
    expect(state.stepResults.nodeId).toBe('node-large');
    expect(rc.advanceToStep).toHaveBeenCalledWith(state, 'node_agent_ready');
  });

  it('fails fast on quota exhaustion before any node is created', async () => {
    resolveCredentialSource.mockResolvedValue({ credentialSource: 'platform' });
    checkQuotaForUser.mockResolvedValue({ allowed: false, used: 100, limit: 100 });
    const { DATABASE } = createDbMock({});
    const rc = createContext(DATABASE, { COMPUTE_QUOTA_ENFORCEMENT_ENABLED: 'true' });
    const state = createState({ vmSize: 'large', vmSizeSource: 'project' });

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      permanent: true,
    });
    expect(createNodeRecord).not.toHaveBeenCalled();
    expect(provisionNode).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Exhaustion policy: the behaviour that replaced the legacy VM-size descent.
// ---------------------------------------------------------------------------

type PoolSelection = NonNullable<TaskRunnerState['config']['capacityPoolSelection']>;
type PoolCandidate = PoolSelection['candidates'][number];

/** A sibling offering in the SAME pool and the SAME capacity source. */
function siblingCandidate(overrides: Partial<PoolCandidate> & { id: string }): PoolCandidate {
  const base = capacityPoolSelection().candidates[0] as PoolCandidate;
  const merged = { ...base, ...overrides } as PoolCandidate;
  return {
    ...merged,
    snapshot: {
      ...(base.snapshot as NonNullable<PoolCandidate['snapshot']>),
      capacityPoolCandidateId: merged.id,
      capacitySourceId: merged.capacitySourceId,
      providerInstanceType: merged.providerInstanceType,
    },
  } as PoolCandidate;
}

function poolWith(
  exhaustionPolicy: 'fail' | 'queue' | 'fallback-chain',
  candidates: PoolCandidate[]
): PoolSelection {
  return { ...capacityPoolSelection(), exhaustionPolicy, candidates } as PoolSelection;
}

const PRIMARY = 'vc2-6c-16gb';
const ALTERNATE = 'vc2-8c-32gb';

/**
 * A second offering identical to the primary on every ranking signal (capacity,
 * price, priority) and differing only in `candidateOrder` and instance type.
 * That keeps this suite about the EXHAUSTION POLICY: whichever strategy the pool
 * carries, the primary ranks first, so a second provider call can only mean a
 * fallback actually happened.
 */
function alternateCandidate(): PoolCandidate {
  return siblingCandidate({
    id: 'candidate-user-alternate',
    providerInstanceType: ALTERNATE,
    candidateOrder: 1,
  });
}

/**
 * The standard two-offering fallback-chain fixture: primary plus an alternative that is
 * identical on every ranking signal. Six cases below need exactly this, so it lives in one
 * place — a divergence between them would silently change what the policy is being tested
 * against.
 */
function fallbackChainFixture(policy: 'fail' | 'queue' | 'fallback-chain' = 'fallback-chain') {
  const { DATABASE } = createDbMock({});
  const rc = createContext(DATABASE);
  const state = createState({
    capacityPoolSelection: poolWith(policy, [
      capacityPoolSelection().candidates[0] as PoolCandidate,
      alternateCandidate(),
    ]),
  });
  return { DATABASE, rc, state };
}

/** Provider instance types actually handed to createNodeRecord, in order. */
function attemptedInstanceTypes(): Array<string | null | undefined> {
  return createNodeRecord.mock.calls.map(
    (call) => (call[1] as { providerInstanceType?: string | null }).providerInstanceType
  );
}

describe('TaskRunner capacity exhaustion policy', () => {
  beforeEach(() => {
    // `vi.clearAllMocks()` clears CALLS but not implementations, so a
    // `resolveCredentialSource` stub set by an earlier test in this file leaks
    // in and diverts these cases down the admission-lease path instead of the
    // provisioning loop. Pin it explicitly: no credential source means no
    // admission scope, which isolates exhaustion policy from lease behaviour
    // (the queue policy, which REQUIRES an admission scope, is covered in
    // task-runner-exhaustion-queue.test.ts).
    resolveCredentialSource.mockReset();
    provisionNode.mockReset();
    provisionNode.mockImplementation(async () => {
      throw capacityError('primary');
    });
  });

  it('fail: stops after the first offering even when the pool has alternatives', async () => {
    const { DATABASE } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({
      capacityPoolSelection: poolWith('fail', [
        capacityPoolSelection().candidates[0] as PoolCandidate,
        alternateCandidate(),
      ]),
    });

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: `No capacity available for ${PRIMARY}. Last provider error: No primary capacity`,
      permanent: true,
    });
    expect(provisionNode).toHaveBeenCalledTimes(1);
    expect(attemptedInstanceTypes()).toEqual([PRIMARY]);
    expect(rc.ctx.storage.setAlarm).not.toHaveBeenCalled();
  });

  it("fallback-chain: tries the pool's other permitted offering before failing", async () => {
    const { rc, state } = fallbackChainFixture();

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: `No capacity for any permitted offering in this compute pool (tried ${PRIMARY}, ${ALTERNATE}). Last provider error: No primary capacity`,
      permanent: true,
    });
    expect(provisionNode).toHaveBeenCalledTimes(2);
    // Each attempt provisions its OWN offering, not a repeat of the first.
    expect(attemptedInstanceTypes()).toEqual([PRIMARY, ALTERNATE]);
  });

  it('fallback-chain: succeeds on the alternative and advances', async () => {
    provisionNode.mockImplementationOnce(async () => {
      throw capacityError('primary');
    });
    provisionNode.mockImplementationOnce(async () => undefined);
    const { rc, state } = fallbackChainFixture();

    await handleNodeProvisioning(state, rc);

    expect(attemptedInstanceTypes()).toEqual([PRIMARY, ALTERNATE]);
    expect(rc.advanceToStep).toHaveBeenCalledWith(state, 'node_agent_ready');
    // The run's recorded placement follows the offering actually provisioned.
    expect(state.config.providerInstanceType).toBe(ALTERNATE);
    expect(state.stepResults.capacityPlacementSnapshot?.capacityPoolCandidateId).toBe(
      'candidate-user-alternate'
    );
  });

  // ---------------------------------------------------------------------------------------
  // 2026-09-09 incident: Hetzner 412 "error during placement".
  //
  // Prod tasks 01M232PGCM4Q25TRJPNB3NX01A / 01M232Q6H5GTYAFGPZYK1DYRV3 /
  // 01M232QYT0S7WZGSH0KEH95ZPF each recorded
  //   attempts: [cx53 failed, cx43 not-attempted, cx33 not-attempted, cx23 not-attempted]
  // because `placement_error` classified as `invalid_config`, so `handleNodeProvisioning`
  // took its "any non-capacity provider failure fails fast" branch on the first offering.
  // All three tests below FAIL against pre-fix code.
  // ---------------------------------------------------------------------------------------

  it('fallback-chain: descends past a Hetzner 412 placement failure (incident regression)', async () => {
    provisionNode.mockImplementation(async () => {
      throw placementError();
    });
    const { rc, state } = fallbackChainFixture();

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: `No capacity for any permitted offering in this compute pool (tried ${PRIMARY}, ${ALTERNATE}). Last provider error: hetzner API error (412): error during placement`,
      permanent: true,
    });
    expect(attemptedInstanceTypes()).toEqual([PRIMARY, ALTERNATE]);
  });

  it('fallback-chain: descends on a 412 that carries no structured provider code', async () => {
    provisionNode.mockImplementation(async () => {
      throw placementErrorWithoutCode();
    });
    const { rc, state } = fallbackChainFixture();

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({ permanent: true });
    expect(attemptedInstanceTypes()).toEqual([PRIMARY, ALTERNATE]);
  });

  it('fallback-chain: recovers on the alternative offering after a 412 (the user-visible fix)', async () => {
    provisionNode.mockImplementationOnce(async () => {
      throw placementError();
    });
    provisionNode.mockImplementationOnce(async () => undefined);
    const { rc, state } = fallbackChainFixture();

    await handleNodeProvisioning(state, rc);

    expect(attemptedInstanceTypes()).toEqual([PRIMARY, ALTERNATE]);
    expect(rc.advanceToStep).toHaveBeenCalledWith(state, 'node_agent_ready');
    expect(state.config.providerInstanceType).toBe(ALTERNATE);
    expect(
      state.stepResults.placementDiagnostics?.attempts.map((attempt) => attempt.outcome)
    ).toEqual(['capacity-exhausted', 'succeeded']);
    expect(state.stepResults.capacityPlacementSnapshot?.capacityPoolCandidateId).toBe(
      'candidate-user-alternate'
    );
  });

  // Consumer #4 of `isTransientCapacityError` (`node-provisioning-step.ts:592`). The diagnostic
  // outcome is what production's `tasks.placement_explanation_json` recorded during the incident
  // ("failed" / "Provider allocation failed"), and it is the artifact an operator reads to work
  // out why a run stopped. It must now say the offering ran out of capacity.
  it('records a 412 as capacity-exhausted in placement diagnostics, not a generic failure', async () => {
    provisionNode.mockImplementation(async () => {
      throw placementError();
    });
    const { rc, state } = fallbackChainFixture();

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({ permanent: true });

    const attempts = state.stepResults.placementDiagnostics?.attempts ?? [];
    expect(attempts.map((a) => a.outcome)).toEqual(['capacity-exhausted', 'capacity-exhausted']);
    // The provider's own words, not just the category. This is the field production's
    // placement_explanation_json recorded as the useless "Provider allocation failed".
    expect(attempts.map((a) => a.reason)).toEqual([
      'Provider offering has no available capacity: hetzner API error (412): error during placement',
      'Provider offering has no available capacity: hetzner API error (412): error during placement',
    ]);
  });

  it('records a non-capacity failure as a generic failure (discriminating control)', async () => {
    provisionNode.mockImplementation(async () => {
      throw authError();
    });
    const { rc, state } = fallbackChainFixture();

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({ permanent: true });

    const attempts = state.stepResults.placementDiagnostics?.attempts ?? [];
    expect(attempts[0]?.outcome).toBe('failed');
    expect(attempts[0]?.reason).toBe(
      'Provider allocation failed: hetzner API error (401): invalid token'
    );
  });

  it('fallback-chain: a non-capacity provider failure still fails fast (discriminating control)', async () => {
    // Stays green before AND after the fix. Without it, "the chain descended" would also be
    // satisfied by a change that made EVERY provider error descend.
    provisionNode.mockImplementation(async () => {
      throw authError();
    });
    const { rc, state } = fallbackChainFixture();

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: 'hetzner API error (401): invalid token',
      permanent: true,
    });
    expect(provisionNode).toHaveBeenCalledTimes(1);
    expect(attemptedInstanceTypes()).toEqual([PRIMARY]);
  });

  it('fallback-chain: refuses an alternative from a different capacity source credential', async () => {
    // Cross-credential-domain borrowing would run outside the admission lease
    // this task holds and would bill a source the caller was not authorized for.
    const foreign = siblingCandidate({
      id: 'candidate-foreign-source',
      capacitySourceId: 'source-other',
      providerInstanceType: ALTERNATE,
      candidateOrder: 1,
    });
    const { DATABASE } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({
      capacityPoolSelection: poolWith('fallback-chain', [
        capacityPoolSelection().candidates[0] as PoolCandidate,
        foreign,
      ]),
    });

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: `No capacity available for ${PRIMARY}. Last provider error: No primary capacity`,
      permanent: true,
    });
    expect(provisionNode).toHaveBeenCalledTimes(1);
    expect(attemptedInstanceTypes()).toEqual([PRIMARY]);
  });

  it('fallback-chain: refuses an alternative from a different pool', async () => {
    const otherPool = siblingCandidate({
      id: 'candidate-other-pool',
      poolId: 'pool-other',
      providerInstanceType: ALTERNATE,
      candidateOrder: 1,
    });
    const { DATABASE } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({
      capacityPoolSelection: poolWith('fallback-chain', [
        capacityPoolSelection().candidates[0] as PoolCandidate,
        otherPool,
      ]),
    });

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: `No capacity available for ${PRIMARY}. Last provider error: No primary capacity`,
      permanent: true,
    });
    expect(attemptedInstanceTypes()).toEqual([PRIMARY]);
  });

  it('fallback-chain: refuses an alternative billed to a different credential attribution', async () => {
    const otherAttribution = siblingCandidate({
      id: 'candidate-other-attribution',
      credentialAttributionSource: 'project',
      providerInstanceType: ALTERNATE,
      candidateOrder: 1,
    });
    const { DATABASE } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({
      capacityPoolSelection: poolWith('fallback-chain', [
        capacityPoolSelection().candidates[0] as PoolCandidate,
        otherAttribution,
      ]),
    });

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: `No capacity available for ${PRIMARY}. Last provider error: No primary capacity`,
      permanent: true,
    });
    expect(attemptedInstanceTypes()).toEqual([PRIMARY]);
  });

  it('an unpooled legacy run makes exactly one attempt and never substitutes', async () => {
    const { DATABASE } = createDbMock({});
    const rc = createContext(DATABASE);
    const state = createState({ vmSize: 'large', vmSizeSource: 'project' });

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      // This block's beforeEach throws capacityError('primary'), not capacityError('large').
      message: 'No capacity available for large. Last provider error: No primary capacity',
      permanent: true,
    });
    expect(provisionNode).toHaveBeenCalledTimes(1);
  });
});

// -----------------------------------------------------------------------------------------
// GCP zone stockouts (idea 01M6NXTF2RQ5QXHM7YZ4ZF0XBK slice 2; idea 01M236QPGGC6B150FG4QHT17MW
// item 5). `classifyGcpError` had no call sites, so every GCP error reached this step as
// `unknown` and a `ZONE_RESOURCE_POOL_EXHAUSTED` failed the task on its first offering.
//
// The errors here are produced by the real `GcpProvider.createVM` against a stubbed Compute
// API (rule 62), never hand-built with a category: the category must come from the provider.
// -----------------------------------------------------------------------------------------

const GCP_PRIMARY = 'e2-standard-4';
const GCP_ALTERNATE = 'n2d-standard-4';
const GCP_STOCKOUT_MESSAGE =
  "The zone 'projects/test-project/zones/us-central1-a' does not have enough resources available to fulfill the request.  Try a different zone, or try again later.";

type GcpInsertOutcome =
  | { kind: 'http'; status: number; body: unknown }
  | { kind: 'operation'; errors: Array<{ code: string; message: string }> };

/** Run the real `GcpProvider.createVM` against a stubbed Compute API and return its error. */
async function gcpCreateError(outcome: GcpInsertOutcome): Promise<ProviderError> {
  const zone = 'us-central1-a';
  const originalFetch = globalThis.fetch;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/global/firewalls') && method === 'POST') {
      return json(
        { error: { code: 409, message: 'already exists', status: 'ALREADY_EXISTS' } },
        409
      );
    }
    if (url.endsWith(`/zones/${zone}/instances`) && method === 'POST') {
      if (outcome.kind === 'http') return json(outcome.body, outcome.status);
      return json({ name: 'operation-insert-1', status: 'PENDING' });
    }
    if (
      url.includes(`/zones/${zone}/operations/operation-insert-1`) &&
      outcome.kind === 'operation'
    ) {
      return json({
        name: 'operation-insert-1',
        status: 'DONE',
        error: { errors: outcome.errors },
      });
    }
    throw new Error(`unexpected request ${method} ${url}`);
  }) as typeof fetch;
  try {
    const provider = new GcpProvider('test-project', async () => 'token', zone);
    const err = await provider
      .createVM({ name: 'node-x', size: 'large', location: zone, userData: '#cloud-config' })
      .then(
        () => null,
        (e: unknown) => e
      );
    if (!(err instanceof ProviderError)) throw new Error('expected a ProviderError from createVM');
    return err;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function gcpFallbackChainFixture() {
  const { DATABASE } = createDbMock({});
  const rc = createContext(DATABASE);
  const state = createState({
    capacityPoolSelection: poolWith('fallback-chain', [
      siblingCandidate({
        id: 'candidate-gcp-primary',
        provider: 'gcp',
        location: 'us-central1-a',
        providerInstanceType: GCP_PRIMARY,
        candidateOrder: 0,
      }),
      siblingCandidate({
        id: 'candidate-gcp-alternate',
        provider: 'gcp',
        location: 'us-central1-b',
        providerInstanceType: GCP_ALTERNATE,
        candidateOrder: 1,
      }),
    ]),
  });
  return { rc, state };
}

describe('TaskRunner capacity exhaustion: GCP errors from the real provider', () => {
  beforeEach(() => {
    resolveCredentialSource.mockReset();
    provisionNode.mockReset();
    createNodeRecord.mockClear();
  });

  it('fallback-chain: descends past a GCP ZONE_RESOURCE_POOL_EXHAUSTED and advances', async () => {
    const stockout = await gcpCreateError({
      kind: 'operation',
      errors: [{ code: 'ZONE_RESOURCE_POOL_EXHAUSTED', message: GCP_STOCKOUT_MESSAGE }],
    });
    // Fixture fidelity: the provider, not this test, assigned the category.
    expect(stockout.category).toBe('transient_capacity');
    expect(stockout.providerCode).toBe('ZONE_RESOURCE_POOL_EXHAUSTED');
    provisionNode.mockImplementationOnce(async () => {
      throw stockout;
    });
    provisionNode.mockImplementationOnce(async () => undefined);
    const { rc, state } = gcpFallbackChainFixture();

    await handleNodeProvisioning(state, rc);

    expect(attemptedInstanceTypes()).toEqual([GCP_PRIMARY, GCP_ALTERNATE]);
    expect(rc.advanceToStep).toHaveBeenCalledWith(state, 'node_agent_ready');
    expect(state.stepResults.capacityPlacementSnapshot?.capacityPoolCandidateId).toBe(
      'candidate-gcp-alternate'
    );
    const attempts = state.stepResults.placementDiagnostics?.attempts ?? [];
    expect(attempts.map((a) => a.outcome)).toEqual(['capacity-exhausted', 'succeeded']);
    expect(attempts[0]?.reason).toBe(
      `Provider offering has no available capacity: GCP operation failed: ZONE_RESOURCE_POOL_EXHAUSTED: ${GCP_STOCKOUT_MESSAGE}`
    );
  });

  it('fallback-chain: a GCP stockout on every offering ends with the exhaustion message', async () => {
    const stockout = await gcpCreateError({
      kind: 'operation',
      errors: [{ code: 'ZONE_RESOURCE_POOL_EXHAUSTED', message: GCP_STOCKOUT_MESSAGE }],
    });
    provisionNode.mockImplementation(async () => {
      throw stockout;
    });
    const { rc, state } = gcpFallbackChainFixture();

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: `No capacity for any permitted offering in this compute pool (tried ${GCP_PRIMARY}, ${GCP_ALTERNATE}). Last provider error: GCP operation failed: ZONE_RESOURCE_POOL_EXHAUSTED: ${GCP_STOCKOUT_MESSAGE}`,
      permanent: true,
    });
    expect(attemptedInstanceTypes()).toEqual([GCP_PRIMARY, GCP_ALTERNATE]);
  });

  it('fallback-chain: a GCP permission denial fails fast (control)', async () => {
    const denied = await gcpCreateError({
      kind: 'http',
      status: 403,
      body: {
        error: {
          code: 403,
          message: "Required 'compute.instances.create' permission for 'projects/test-project'",
          status: 'PERMISSION_DENIED',
        },
      },
    });
    expect(denied.category).toBe('auth_error');
    provisionNode.mockImplementation(async () => {
      throw denied;
    });
    const { rc, state } = gcpFallbackChainFixture();

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: denied.message,
      permanent: true,
    });
    expect(attemptedInstanceTypes()).toEqual([GCP_PRIMARY]);
  });

  it('fallback-chain: a GCP invalid request (ALREADY_EXISTS) fails fast (control)', async () => {
    const conflict = await gcpCreateError({
      kind: 'http',
      status: 409,
      body: {
        error: {
          code: 409,
          message:
            "The resource 'projects/test-project/zones/us-central1-a/instances/node-x' already exists",
          status: 'ALREADY_EXISTS',
        },
      },
    });
    expect(conflict.category).toBe('invalid_config');
    expect(conflict.providerCode).toBe('ALREADY_EXISTS');
    provisionNode.mockImplementation(async () => {
      throw conflict;
    });
    const { rc, state } = gcpFallbackChainFixture();

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      message: conflict.message,
      permanent: true,
    });
    expect(attemptedInstanceTypes()).toEqual([GCP_PRIMARY]);
  });

  it('fallback-chain: an ambiguous GCP 503 fails fast and never creates a second VM (control)', async () => {
    const unavailable = await gcpCreateError({
      kind: 'http',
      status: 503,
      body: {
        error: {
          code: 503,
          message: 'The service is currently unavailable.',
          status: 'UNAVAILABLE',
        },
      },
    });
    expect(unavailable.category).toBe('unknown');
    provisionNode.mockImplementation(async () => {
      throw unavailable;
    });
    const { rc, state } = gcpFallbackChainFixture();

    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({ permanent: true });
    expect(attemptedInstanceTypes()).toEqual([GCP_PRIMARY]);
  });
});

// Real Scaleway producer -> TaskRunner recovery action (rule 72).
async function scalewayCreateError(status: number, type: string | undefined, message: string) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ type, message }), { status });
  try {
    const err = await new ScalewayProvider('token', 'project', 'fr-par-1')
      .createVM({
        name: 'node-test',
        size: 'small',
        location: 'fr-par-1',
        userData: '#cloud-config',
        image: '00000000-0000-4000-8000-000000000001',
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    if (!(err instanceof ProviderError)) throw new Error('expected Scaleway create error');
    expect(err.message).toBe(`scaleway API error (${status}): ${message}`);
    expect(err.providerCode).toBe(type);
    return err;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function scalewayFallbackChainFixture() {
  const { DATABASE } = createDbMock({});
  const rc = createContext(DATABASE);
  const state = createState({
    capacityPoolSelection: poolWith('fallback-chain', [
      siblingCandidate({
        id: 'scaleway-primary',
        provider: 'scaleway',
        location: 'fr-par-1',
        providerInstanceType: 'DEV1-M',
        candidateOrder: 0,
      }),
      siblingCandidate({
        id: 'scaleway-alternate',
        provider: 'scaleway',
        location: 'fr-par-2',
        providerInstanceType: 'DEV1-XL',
        candidateOrder: 1,
      }),
    ]),
  });
  return { rc, state };
}

describe('TaskRunner capacity exhaustion: Scaleway errors from the real provider', () => {
  beforeEach(() => {
    resolveCredentialSource.mockReset();
    provisionNode.mockReset();
    createNodeRecord.mockClear();
  });

  it('descends to the next offering on an explicit stockout', async () => {
    const err = await scalewayCreateError(503, 'transient', 'DEV1-M is out of stock');
    provisionNode.mockRejectedValueOnce(err).mockResolvedValueOnce(undefined);
    const { rc, state } = scalewayFallbackChainFixture();
    await handleNodeProvisioning(state, rc);
    expect(attemptedInstanceTypes()).toEqual(['DEV1-M', 'DEV1-XL']);
    expect(rc.advanceToStep).toHaveBeenCalledWith(state, 'node_agent_ready');
    expect(state.stepResults.placementDiagnostics?.attempts.map((a) => a.outcome)).toEqual([
      'capacity-exhausted',
      'succeeded',
    ]);
  });

  it.each([false, true])(
    'quota fallback is allowed only before allocation (allocated=%s)',
    async (allocated) => {
      resolveCredentialSource.mockResolvedValue({ credentialSource: 'user' });
      const originalFetch = globalThis.fetch;
      let err: ProviderError;
      if (!allocated) {
        err = await scalewayCreateError(403, 'quota_exceeded', 'quota exceeded');
      } else {
        globalThis.fetch = async (input) => {
          if (String(input).endsWith('/servers'))
            return new Response(
              JSON.stringify({
                server: {
                  id: 'created-server',
                  name: 'node-test',
                  state: 'stopped',
                  public_ip: null,
                  public_ips: [],
                  commercial_type: 'DEV1-M',
                  creation_date: '2026-12-22T00:00:00Z',
                  tags: [],
                },
              }),
              { status: 201 }
            );
          return new Response(
            JSON.stringify({ type: 'quota_exceeded', message: 'quota exceeded' }),
            { status: 403 }
          );
        };
        try {
          const result = await new ScalewayProvider('token', 'project', 'fr-par-1')
            .createVM({
              name: 'node-test',
              size: 'small',
              location: 'fr-par-1',
              userData: '#cloud-config',
              image: '00000000-0000-4000-8000-000000000001',
            })
            .catch((e: unknown) => e);
          if (!(result instanceof ProviderError)) throw new Error('expected provider error');
          err = result;
        } finally {
          globalThis.fetch = originalFetch;
        }
      }
      expect(err.message).toBe('scaleway API error (403): quota exceeded');
      expect(err.providerCode).toBe('quota_exceeded');
      provisionNode.mockRejectedValueOnce(err).mockResolvedValueOnce(undefined);
      const { DATABASE } = createDbMock({});
      // Admission leases are independent of provider recovery; exercise tier actions without a lease fixture.
      const rc = createContext(DATABASE, { VM_ADMISSION_CONTROL_MODE: 'off' });
      const state = createState({
        capacityPoolSelection: poolWith('fallback-chain', [
          siblingCandidate({
            id: 'scaleway-primary',
            provider: 'scaleway',
            location: 'fr-par-1',
            providerInstanceType: 'DEV1-M',
            candidateOrder: 0,
            capacitySourceId: 'source-scaleway',
            sourceRank: 1,
            placementCredentialReference: 'credentials:scaleway',
          }),
          siblingCandidate({
            id: 'hetzner-alternate',
            provider: 'hetzner',
            location: 'fsn1',
            providerInstanceType: 'cx43',
            candidateOrder: 1,
            capacitySourceId: 'source-hetzner',
            sourceRank: 2,
            placementCredentialReference: 'credentials:hetzner',
          }),
        ]),
      });
      if (allocated) {
        await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({ permanent: true });
        expect(attemptedInstanceTypes()).toEqual(['DEV1-M']);
      } else {
        await handleNodeProvisioning(state, rc);
        expect(attemptedInstanceTypes()).toEqual(['DEV1-M', 'cx43']);
      }
    }
  );

  it.each([
    [403, 'permission_denied', 'invalid token'],
    [503, undefined, 'Service Unavailable'],
    [503, 'transient', 'Service temporarily unavailable'],
  ])('stops without a second create on HTTP %s / %s (control)', async (status, type, message) => {
    const err = await scalewayCreateError(status, type, message);
    provisionNode.mockRejectedValue(err);
    const { rc, state } = scalewayFallbackChainFixture();
    await expect(handleNodeProvisioning(state, rc)).rejects.toMatchObject({
      permanent: true,
      message: err.message,
    });
    expect(attemptedInstanceTypes()).toEqual(['DEV1-M']);
  });
});
