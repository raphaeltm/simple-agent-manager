import { vi } from 'vitest';

import type * as schema from '../../../src/db/schema';

export function makeProject(overrides: Partial<schema.Project> = {}): Partial<schema.Project> {
  return {
    id: 'proj-1',
    userId: 'owner-user',
    name: 'Shared Project',
    normalizedName: 'shared-project',
    description: null,
    installationId: 'inst-1',
    repository: 'acme/repo',
    defaultBranch: 'main',
    repoProvider: 'github',
    artifactsRepoId: null,
    githubRepoId: 42,
    githubRepoNodeId: 'R_repo',
    defaultVmSize: null,
    resourceRequirementsJson: null,
    defaultAgentType: 'claude-code',
    defaultWorkspaceProfile: null,
    defaultDevcontainerConfigName: null,
    agentDefaults: null,
    workspaceIdleTimeoutMs: null,
    nodeIdleTimeoutMs: null,
    taskExecutionTimeoutMs: null,
    maxConcurrentTasks: null,
    maxDispatchDepth: null,
    maxSubTasksPerTask: null,
    warmNodeTimeoutMs: null,
    nodeCpuThresholdPercent: null,
    nodeMemoryThresholdPercent: null,
    status: 'active',
    lastActivityAt: null,
    activeSessionCount: 0,
    createdBy: 'owner-user',
    createdAt: '2026-07-05T00:00:00.000Z',
    updatedAt: '2026-07-05T00:00:00.000Z',
    ...overrides,
  };
}

export function makeMember(
  userId: string,
  role: schema.ProjectMember['role'] = 'admin'
): schema.ProjectMember {
  return {
    projectId: 'proj-1',
    userId,
    role,
    status: 'active',
    invitedBy: role === 'owner' ? null : 'owner-user',
    removedAt: null,
    createdAt: '2026-07-05T00:00:00.000Z',
    updatedAt: '2026-07-05T00:00:00.000Z',
  };
}

export function makeTrigger(
  overrides: Partial<schema.TriggerRow> = {}
): Partial<schema.TriggerRow> {
  return {
    id: 'trigger-personal',
    projectId: 'proj-1',
    userId: 'departing-user',
    name: 'Nightly maintenance',
    description: null,
    status: 'active',
    sourceType: 'cron',
    cronExpression: '0 2 * * *',
    cronTimezone: 'UTC',
    skipIfRunning: true,
    promptTemplate: 'Check the repo',
    executionUserId: null,
    executionUserAuthorizedAt: null,
    executionUserAuthorizedBy: null,
    agentProfileId: null,
    skillId: null,
    taskMode: 'task',
    vmSizeOverride: null,
    resourceRequirementsJson: null,
    maxConcurrent: 1,
    lastTriggeredAt: null,
    triggerCount: 0,
    nextFireAt: '2026-07-06T02:00:00.000Z',
    credentialBlockedReason: null,
    credentialBlockedAt: null,
    credentialBlockedBy: null,
    createdAt: '2026-07-05T00:00:00.000Z',
    updatedAt: '2026-07-05T00:00:00.000Z',
    ...overrides,
  };
}

export function makeTask(overrides: Partial<schema.Task> = {}): Partial<schema.Task> {
  return {
    id: 'task-queued',
    projectId: 'proj-1',
    userId: 'departing-user',
    parentTaskId: null,
    workspaceId: null,
    title: 'Queued maintenance task',
    description: null,
    status: 'queued',
    executionStep: null,
    priority: 0,
    agentProfileHint: null,
    skillId: null,
    skillHint: null,
    startedAt: null,
    completedAt: null,
    errorMessage: null,
    outputSummary: null,
    outputBranch: null,
    outputPrUrl: null,
    completionEvidence: null,
    finalizedAt: null,
    taskMode: 'task',
    dispatchDepth: 0,
    autoProvisionedNodeId: null,
    triggeredBy: 'user',
    triggerId: null,
    triggerExecutionId: null,
    agentCredentialSource: 'user',
    credentialAttributionUserId: 'departing-user',
    credentialAttributionProjectId: null,
    credentialAttributionSource: 'user',
    credentialBlockedReason: null,
    credentialBlockedAt: null,
    missionId: null,
    schedulerState: null,
    requestedVmSize: null,
    requestedVmSizeSource: null,
    provisionedVmSize: null,
    resourceRequirementsJson: null,
    resourceRequirementPlanJson: null,
    resourceRequirementsSource: null,
    resolvedReservationJson: null,
    placementExplanationJson: null,
    createdBy: 'departing-user',
    createdAt: '2026-07-05T00:00:00.000Z',
    updatedAt: '2026-07-05T00:00:00.000Z',
    ...overrides,
  };
}

export function makeNode(overrides: Partial<schema.Node> = {}): Partial<schema.Node> {
  return {
    id: 'node-live',
    userId: 'departing-user',
    name: 'workspace-node',
    status: 'active',
    vmSize: 'medium',
    vmLocation: 'nbg1',
    cloudProvider: 'hetzner',
    providerInstanceId: 'hcloud-1',
    ipAddress: '203.0.113.10',
    backendDnsRecordId: null,
    lastHeartbeatAt: '2026-07-05T00:00:00.000Z',
    agentReadyAt: '2026-07-05T00:00:00.000Z',
    healthStatus: 'healthy',
    heartbeatStaleAfterSeconds: 180,
    lastMetrics: null,
    warmSince: null,
    credentialSource: 'user',
    credentialAttributionUserId: 'departing-user',
    credentialAttributionProjectId: null,
    credentialAttributionSource: 'user',
    offboardingStatus: null,
    offboardingBlockedReason: null,
    offboardingBlockedAt: null,
    nodeRole: 'workspace',
    nodeMode: 'shared',
    errorMessage: null,
    createdAt: '2026-07-05T00:00:00.000Z',
    updatedAt: '2026-07-05T00:00:00.000Z',
    ...overrides,
  };
}

export function offboardingSelect(nextResult: () => unknown[], members: () => unknown[]) {
  return vi.fn((projection?: Record<string, unknown>) => {
    // Execution principal reads have their own results so they do not consume
    // the resource queries. offboarding-trigger-execution-principal.test.ts exercises the SQL.
    const keys = Object.keys(projection ?? {});
    const isMemberQuery =
      keys.length === 3 && ['role', 'status', 'userId'].every((key) => keys.includes(key));
    const read = isMemberQuery ? members : nextResult;
    const chain: Record<string, unknown> = {};
    chain.from = vi.fn(() => chain);
    chain.innerJoin = vi.fn(() => chain);
    chain.leftJoin = vi.fn(() => chain);
    chain.where = vi.fn(() => chain);
    chain.limit = vi.fn(() => Promise.resolve(read()));
    chain.orderBy = vi.fn(() => Promise.resolve(read()));
    chain.then = (resolve: (value: unknown[]) => unknown, reject: (reason?: unknown) => unknown) =>
      Promise.resolve(read()).then(resolve, reject);
    return chain;
  });
}
