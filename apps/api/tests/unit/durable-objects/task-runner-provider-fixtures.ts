import { vi } from 'vitest';

import type {
  TaskRunnerContext,
  TaskRunnerState,
} from '../../../src/durable-objects/task-runner/types';

export function provisioningState(input: {
  candidates: unknown[];
  vmSize: string;
  vmLocation: string;
  cloudProvider: string;
  taskTitle: string;
  taskMode: 'task' | 'conversation';
  revision: number;
  strategy: 'balanced' | 'pack';
  exhaustionPolicy: 'fail' | 'queue' | 'fallback-chain';
}): TaskRunnerState {
  const poolSnapshot = {
    capacityPoolId: 'pool-user-1',
    capacityPoolScope: 'user' as const,
    capacityPoolRevision: input.revision,
    capacitySourceId: null,
    capacityPoolCandidateId: null,
    placementCredentialSource: null,
    placementCredentialReference: null,
    placementCredentialVersion: null,
    capacityPoolProjectId: null,
    workloadRole: 'workspace' as const,
  };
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
      vmSize: input.vmSize,
      vmLocation: input.vmLocation,
      branch: 'main',
      preferredNodeId: null,
      userName: null,
      userEmail: null,
      githubId: null,
      taskTitle: input.taskTitle,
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
      cloudProvider: input.cloudProvider,
      credentialAttributionUserId: 'user-1',
      credentialAttributionProjectId: null,
      credentialAttributionSource: 'user',
      taskMode: input.taskMode,
      model: null,
      effort: null,
      permissionMode: null,
      opencodeProvider: null,
      opencodeBaseUrl: null,
      systemPromptAppend: null,
      agentProfileHint: null,
      attachments: null,
      projectScaling: null,
      // 400m CPU / 820 MB — the incident's recorded request.
      resolvedReservation: { cpuMillis: 400, memoryMb: 820, diskMb: 2048 },
      capacityPoolSelection: {
        poolId: 'pool-user-1',
        scope: 'user',
        revision: input.revision,
        strategy: input.strategy,
        exhaustionPolicy: input.exhaustionPolicy,
        capacityPoolProjectId: null,
        workloadRole: 'workspace',
        effectiveState: 'configured-ready',
        poolSnapshot,
        candidates: input.candidates,
      },
      vmSizeSource: 'task',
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
  } as unknown as TaskRunnerState;
}

/**
 * `failBatch` models the isolate being lost mid-discard: the D1 batch rejects, and only what the
 * DO had already written to storage survives into the restart (`persisted()`).
 */
export function createContext(options: { failBatch?: boolean; quotaEnforced?: boolean } = {}) {
  const runs: Array<{ sql: string; args: unknown[] }> = [];
  const batches: string[][] = [];
  let persisted: TaskRunnerState | null = null;
  const DATABASE = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      return {
        sql,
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
          if (sql.includes('SELECT COUNT(*) as c FROM nodes')) return Promise.resolve({ c: 0 });
          if (sql.includes('SELECT status, error_message FROM nodes')) {
            return Promise.resolve({ status: 'running', error_message: null });
          }
          return Promise.resolve(null);
        },
        all: () => Promise.resolve({ results: [] }),
        run() {
          runs.push({ sql, args: bound });
          return Promise.resolve({ success: true, meta: { changes: 1 } });
        },
      };
    },
    async batch(statements: Array<{ sql: string; run: () => Promise<unknown> }>) {
      if (options.failBatch) throw new Error('isolate lost');
      batches.push(statements.map((statement) => statement.sql));
      return Promise.all(statements.map((statement) => statement.run()));
    },
  };
  const rc = {
    env: {
      DATABASE,
      MAX_NODES_PER_USER: '10',
      COMPUTE_QUOTA_ENFORCEMENT_ENABLED: options.quotaEnforced ? 'true' : 'false',
    },
    ctx: {
      storage: {
        put: vi.fn((_key: string, value: TaskRunnerState) => {
          persisted = structuredClone(value);
          return Promise.resolve();
        }),
        setAlarm: vi.fn(),
      },
    },
    assertRecoveryAuthority: vi.fn().mockResolvedValue(undefined),
    advanceToStep: vi.fn().mockResolvedValue(undefined),
    getProvisionPollIntervalMs: () => 1000,
    getProvisionTimeoutMs: () => 600_000,
    updateD1ExecutionStep: vi.fn().mockResolvedValue(undefined),
  } as unknown as TaskRunnerContext;
  return { rc, runs, batches, persisted: () => persisted };
}

/** Which server types the step actually asked the provider for, in order. */
