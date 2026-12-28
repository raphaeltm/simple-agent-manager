import {
  buildCapacityPlacementExplanation,
  preferCapacityCandidatesInLocation,
  rankCapacityCandidatesForRuntime,
} from '@simple-agent-manager/scheduler-core';
import { DEFAULT_LEGACY_VM_SIZE_WORKLOAD_REQUIREMENTS } from '@simple-agent-manager/shared';
import { describe, expect, it } from 'vitest';

import type {
  PlacementProfileDefaults,
  PlacementProjectDefaults,
  TaskStartCapacityCandidate,
  TaskStartCapacityPoolSelection,
} from '../../../src/services/placement-resolver';
import {
  directPlacementAuditSnapshot,
  PlacementResolutionError,
  resolveEffectivePlacementRuntime,
  resolvePlacementCredentialAttribution,
  resolveReusableNodeCapacitySnapshot,
  resolveTaskStartPlacement,
} from '../../../src/services/placement-resolver';

function reservation(
  overrides: Partial<ReturnType<typeof resolveTaskStartPlacement>['resolvedReservation']> = {}
) {
  return {
    cpuMillis: 2000,
    memoryMb: 4096,
    diskMb: 20 * 1024,
    exclusiveNode: false,
    source: 'platform' as const,
    sourceId: 'platform',
    ...overrides,
  };
}

function capacitySelection(
  overrides: {
    candidateId?: string;
    providerInstanceType?: string;
    machineSize?: 'small' | 'medium' | 'large' | null;
    vcpuCount?: number;
    memoryMb?: number;
    diskGb?: number | null;
  } = {}
): TaskStartCapacityPoolSelection {
  const providerInstanceType = overrides.providerInstanceType ?? 'cx32';
  const machineSize = overrides.machineSize ?? 'large';
  const snapshot = {
    capacityPoolId: 'pool-user',
    capacityPoolScope: 'user' as const,
    capacityPoolRevision: 4,
    capacitySourceId: 'source-user',
    capacityPoolCandidateId: overrides.candidateId ?? 'candidate-cx32',
    placementCredentialSource: 'user' as const,
    placementCredentialReference: 'credentials:user-hetzner',
    placementCredentialVersion: 1700000000000,
    capacityPoolProjectId: null,
    workloadRole: 'workspace' as const,
    providerInstanceType,
    providerInstanceVcpuCount: overrides.vcpuCount ?? 8,
    providerInstanceMemoryMb: overrides.memoryMb ?? 16 * 1024,
    providerInstanceDiskGb: overrides.diskGb ?? 160,
    providerInstancePriceDisplay: '€18.49/mo',
    providerInstancePriceCurrency: 'EUR',
    providerInstancePriceMonthlyCents: 1849,
    providerInstancePriceHourlyMicros: 25329,
    placementExplanationJson: '{"kind":"capacity_pool_default"}',
  };
  return {
    poolId: 'pool-user',
    scope: 'user',
    revision: 4,
    strategy: 'balanced',
    capacityPoolProjectId: null,
    workloadRole: 'workspace',
    poolSnapshot: { ...snapshot, capacitySourceId: null, capacityPoolCandidateId: null },
    candidates: [
      {
        id: snapshot.capacityPoolCandidateId,
        poolId: 'pool-user',
        capacitySourceId: 'source-user',
        provider: 'hetzner',
        location: 'fsn1',
        workloadRole: 'workspace',
        runtime: 'vm',
        machineClass: 'shared-vm',
        machineSize,
        providerInstanceType,
        providerInstanceVcpuCount: snapshot.providerInstanceVcpuCount,
        providerInstanceMemoryMb: snapshot.providerInstanceMemoryMb,
        providerInstanceDiskGb: snapshot.providerInstanceDiskGb,
        providerInstancePriceDisplay: snapshot.providerInstancePriceDisplay,
        providerInstancePriceCurrency: snapshot.providerInstancePriceCurrency,
        providerInstancePriceMonthlyCents: snapshot.providerInstancePriceMonthlyCents,
        providerInstancePriceHourlyMicros: snapshot.providerInstancePriceHourlyMicros,
        priority: 0,
        candidateOrder: 0,
        credentialAttributionSource: 'user',
        placementCredentialSource: 'user',
        placementCredentialReference: snapshot.placementCredentialReference,
        placementCredentialVersion: snapshot.placementCredentialVersion,
        capacityPoolProjectId: null,
        snapshot,
      },
    ],
  };
}

const PROJECT: PlacementProjectDefaults = {
  id: 'project-1',
  defaultVmSize: 'medium',
  defaultWorkspaceProfile: 'full',
  defaultDevcontainerConfigName: 'web',
  defaultAgentType: 'openai-codex',
};

const PROFILE: PlacementProfileDefaults = {
  profileId: 'profile-1',
  skillId: 'skill-1',
  agentType: 'claude-code',
  vmSizeOverride: 'large',
  workspaceProfile: 'lightweight',
  runtime: null,
  devcontainerConfigName: 'profile-devcontainer',
  taskMode: null,
  resourceRequirementsJson: '{"minMemoryGb":16}',
};

describe('placement resolver parity', () => {
  it('keeps project sizing but ignores the task OS when restarting a legacy deployment', () => {
    const { resolvedReservation } = resolveTaskStartPlacement({
      entryPoint: 'deployment-provisioning',
      taskId: 'legacy-deploy',
      projectId: PROJECT.id,
      userId: 'submit-user',
      project: {
        ...PROJECT,
        resourceRequirementsJson: JSON.stringify({ minMemoryGb: 16, requiredOs: 'macos' }),
      },
      workloadRole: 'deployment',
      credentialProjectPolicy: 'current-project',
      taskModeDefault: 'task',
    });
    expect(resolvedReservation.memoryMb).toBe(16384);
    expect(resolvedReservation.requiredOs).toBeUndefined();
  });

  it.each([true, false])('persists direct-placement location provenance (%s)', (explicit) => {
    const snapshot = directPlacementAuditSnapshot({ explicitVmLocation: explicit });
    expect(snapshot.capacityPoolId).toBeNull();
    expect(JSON.parse(snapshot.placementExplanationJson ?? '{}')).toMatchObject({
      kind: 'direct_placement',
      explicitVmLocation: explicit,
    });
  });

  it('makes pack largest-first and smallest-fit cheapest among equal fits', () => {
    const base = capacitySelection().candidates[0]!;
    const smaller = {
      ...base,
      id: 'candidate-smaller',
      providerInstanceVcpuCount: 4,
      providerInstanceMemoryMb: 8192,
      providerInstanceDiskGb: 80,
    };
    const largerExpensive = {
      ...base,
      id: 'candidate-larger-expensive',
      providerInstancePriceMonthlyCents: 5000,
      providerInstancePriceHourlyMicros: 70_000,
    };
    const largerCheap = {
      ...largerExpensive,
      id: 'candidate-larger-cheap',
      providerInstancePriceMonthlyCents: 1000,
      providerInstancePriceHourlyMicros: 14_000,
    };

    expect(
      rankCapacityCandidatesForRuntime([smaller, largerCheap], {
        strategy: 'pack',
        reservation: reservation(),
      }).map((candidate) => candidate.id)
    ).toEqual(['candidate-larger-cheap', 'candidate-smaller']);
    expect(
      rankCapacityCandidatesForRuntime([largerExpensive, largerCheap], {
        strategy: 'smallest-fit',
        reservation: reservation(),
      }).map((candidate) => candidate.id)
    ).toEqual(['candidate-larger-cheap', 'candidate-larger-expensive']);
  });

  it.each(['task-submit', 'trigger-submit'] as const)(
    '%s inherits the project setup agent unless an explicit profile is selected',
    (entryPoint) => {
      const input = {
        entryPoint,
        taskId: 'task-project-agent',
        projectId: PROJECT.id,
        userId: 'submit-user',
        project: PROJECT,
        credentialProjectPolicy: 'current-project' as const,
        taskModeDefault: 'workspace-profile' as const,
      };
      expect(resolveTaskStartPlacement(input).agentType).toBe('openai-codex');
      expect(resolveTaskStartPlacement({ ...input, profile: PROFILE }).agentType).toBe(
        'claude-code'
      );
    }
  );

  it('matches task submit precedence and inherited parent credential attribution', () => {
    const placement = resolveTaskStartPlacement({
      entryPoint: 'task-submit',
      taskId: 'task-submit-1',
      projectId: PROJECT.id,
      userId: 'submit-user',
      project: PROJECT,
      profile: PROFILE,
      explicit: {
        vmSize: 'small',
        vmSizeSource: 'task',
        provider: 'scaleway',
        vmLocation: 'fr-par-1',
        workspaceProfile: 'full',
        devcontainerConfigName: 'api',
        taskMode: 'conversation',
        agentType: 'openai-codex',
      },
      inheritedCredentialAttribution: {
        userId: 'parent-attribution-user',
        projectId: PROJECT.id,
        source: 'project',
      },
      credentialProjectPolicy: 'current-project-unless-inherited',
      taskModeDefault: 'workspace-profile',
      resourceRequirements: {
        task: { minVcpu: 4 },
        skill: { minMemoryGb: 16 },
      },
    });

    expect(placement).toMatchObject({
      vmSize: 'small',
      vmSizeSource: 'task',
      provider: 'scaleway',
      vmLocation: 'fr-par-1',
      workspaceProfile: 'full',
      devcontainerConfigName: 'api',
      taskMode: 'conversation',
      agentType: 'openai-codex',
      credentialLookup: {
        userId: 'submit-user',
        projectId: PROJECT.id,
        provider: 'scaleway',
      },
      runtime: {
        requestedRuntime: null,
        executionRuntime: 'vm',
        isInstantRuntime: false,
        reason: 'vm-only',
      },
    });
    expect(placement.resolvedReservation).toMatchObject({
      cpuMillis: 4000,
      memoryMb: DEFAULT_LEGACY_VM_SIZE_WORKLOAD_REQUIREMENTS.small.minMemoryGb * 1024,
      source: 'task',
      sourceId: 'task-submit-1',
    });

    expect(
      resolvePlacementCredentialAttribution(placement, {
        credentialSource: 'project',
        providerName: 'hetzner',
      })
    ).toEqual({
      effectiveProvider: 'scaleway',
      credentialAttributionUserId: 'submit-user',
      credentialAttributionProjectId: PROJECT.id,
      credentialAttributionSource: 'project',
    });
  });

  it('matches MCP dispatch explicit/profile cf-container runtime gating', () => {
    const placement = resolveTaskStartPlacement({
      entryPoint: 'mcp-dispatch',
      taskId: 'mcp-child-1',
      projectId: PROJECT.id,
      userId: 'dispatching-user',
      project: PROJECT,
      profile: {
        ...PROFILE,
        runtime: 'cf-container',
      },
      explicit: {
        workspaceProfile: 'lightweight',
      },
      inheritedCredentialAttribution: {
        userId: 'root-attribution-user',
        projectId: null,
        source: 'platform',
      },
      credentialProjectPolicy: 'inherited-or-none',
      taskModeDefault: 'task',
      resourceRequirements: {
        skill: { minVcpu: 8 },
      },
      runtimeDecision: {
        runtime: 'cf-container',
        reason: 'explicit-cf-container',
      },
    });

    expect(placement).toMatchObject({
      vmSize: 'large',
      vmSizeSource: 'agent-profile',
      provider: null,
      vmLocation: 'nbg1',
      workspaceProfile: 'lightweight',
      devcontainerConfigName: null,
      taskMode: 'task',
      agentType: 'claude-code',
      credentialLookup: {
        userId: 'dispatching-user',
        projectId: null,
        provider: undefined,
      },
      runtime: {
        requestedRuntime: 'cf-container',
        executionRuntime: 'cf-container',
        isInstantRuntime: true,
        reason: 'explicit-cf-container',
      },
    });
  });

  it('keeps skill legacy vm-size provenance independent from profile vm-size labels', () => {
    const placement = resolveTaskStartPlacement({
      entryPoint: 'task-submit',
      taskId: 'task-submit-1',
      projectId: PROJECT.id,
      userId: 'submit-user',
      project: PROJECT,
      profile: {
        ...PROFILE,
        vmSizeOverride: 'large',
        skillVmSizeOverride: 'large',
        agentProfileVmSizeOverride: 'medium',
      },
      credentialProjectPolicy: 'current-project',
      taskModeDefault: 'task',
      profileVmSizeSource: 'agent-profile',
      resourceRequirements: {},
    });

    expect(placement.vmSize).toBe('large');
    expect(placement.vmSizeSource).toBe('skill');
    expect(placement.resolvedReservation.source).toBe('skill');
    expect(placement.resolvedReservation.fieldProvenance?.minVcpu).toMatchObject({
      source: 'skill',
      compatibility: expect.objectContaining({ legacyVmSize: 'large' }),
    });
  });

  it('keeps zero-config runtime decisions on the existing VM dispatch policy', () => {
    expect(
      resolveEffectivePlacementRuntime({
        requestedRuntime: null,
        runtimeDecision: { runtime: 'cf-container', reason: 'zero-config' },
      })
    ).toMatchObject({
      executionRuntime: 'vm',
      isInstantRuntime: false,
      reason: 'zero-config',
    });
  });

  it('can preserve retry-subtask skill attribution for profile VM-size overrides', () => {
    const placement = resolveTaskStartPlacement({
      entryPoint: 'retry-subtask',
      taskId: 'retry-subtask-1',
      projectId: PROJECT.id,
      userId: 'retry-user',
      project: {
        ...PROJECT,
        defaultVmSize: 'small',
      },
      profile: PROFILE,
      credentialProjectPolicy: 'current-project-unless-inherited',
      taskModeDefault: 'task',
      profileVmSizeSource: 'skill',
      resourceRequirements: {},
    });

    expect(placement).toMatchObject({
      vmSize: 'large',
      vmSizeSource: 'skill',
    });
  });

  it('matches SAM-session dispatch defaults without inferring conversation mode from lightweight', () => {
    const placement = resolveTaskStartPlacement({
      entryPoint: 'sam-session-dispatch',
      taskId: 'sam-dispatch-1',
      projectId: PROJECT.id,
      userId: 'sam-user',
      project: PROJECT,
      profile: null,
      explicit: {
        workspaceProfile: 'lightweight',
      },
      credentialProjectPolicy: 'current-project-unless-inherited',
      taskModeDefault: 'task',
      resourceRequirements: {},
    });

    expect(placement).toMatchObject({
      vmSize: 'medium',
      vmSizeSource: 'project',
      provider: null,
      vmLocation: 'nbg1',
      workspaceProfile: 'lightweight',
      devcontainerConfigName: null,
      taskMode: 'task',
      agentType: 'openai-codex',
      credentialLookup: {
        userId: 'sam-user',
        projectId: PROJECT.id,
        provider: undefined,
      },
    });

    expect(
      resolvePlacementCredentialAttribution(placement, {
        credentialSource: 'platform',
        providerName: 'scaleway',
      })
    ).toEqual({
      effectiveProvider: 'scaleway',
      credentialAttributionUserId: 'sam-user',
      credentialAttributionProjectId: null,
      credentialAttributionSource: 'platform',
    });
  });

  it('matches trigger submit precedence and trigger reservation source IDs', () => {
    const placement = resolveTaskStartPlacement({
      entryPoint: 'trigger-submit',
      taskId: 'trigger-task-1',
      triggerId: 'trigger-1',
      projectId: PROJECT.id,
      userId: 'trigger-owner',
      project: PROJECT,
      profile: {
        ...PROFILE,
        workspaceProfile: 'full',
        taskMode: 'task',
        devcontainerConfigName: 'profile-devcontainer',
      },
      explicit: {
        vmSize: 'small',
        vmSizeSource: 'trigger',
        taskMode: 'conversation',
      },
      credentialProjectPolicy: 'current-project',
      taskModeDefault: 'workspace-profile',
      resourceRequirements: {
        trigger: { minDiskGb: 100 },
        skill: { minVcpu: 8 },
      },
    });

    expect(placement).toMatchObject({
      vmSize: 'small',
      vmSizeSource: 'trigger',
      provider: null,
      vmLocation: 'nbg1',
      workspaceProfile: 'full',
      devcontainerConfigName: 'profile-devcontainer',
      taskMode: 'conversation',
      agentType: 'claude-code',
      credentialLookup: {
        userId: 'trigger-owner',
        projectId: PROJECT.id,
        provider: undefined,
      },
    });
    expect(placement.resolvedReservation).toMatchObject({
      cpuMillis: DEFAULT_LEGACY_VM_SIZE_WORKLOAD_REQUIREMENTS.small.minVcpu * 1000,
      diskMb: 100 * 1024,
      source: 'trigger',
      sourceId: 'trigger-1',
    });
  });

  it('matches task-run caller-scope placement and keeps lightweight runs in task mode', () => {
    const placement = resolveTaskStartPlacement({
      entryPoint: 'task-run',
      taskId: 'ready-task-1',
      projectId: PROJECT.id,
      userId: 'runner-user',
      project: {
        ...PROJECT,
        defaultVmSize: null,
      },
      explicit: {
        vmSize: 'small',
        provider: 'hetzner',
        vmSizeSource: 'task',
        vmLocation: 'nbg1',
        workspaceProfile: 'lightweight',
        devcontainerConfigName: 'ignored-for-lightweight',
      },
      credentialProjectPolicy: 'current-project',
      taskModeDefault: 'task',
      resourceRequirements: {},
    });

    expect(placement).toMatchObject({
      vmSize: 'small',
      vmSizeSource: 'task',
      provider: 'hetzner',
      vmLocation: 'nbg1',
      workspaceProfile: 'lightweight',
      devcontainerConfigName: null,
      taskMode: 'task',
      credentialLookup: {
        userId: 'runner-user',
        projectId: PROJECT.id,
        provider: 'hetzner',
      },
    });

    expect(
      resolvePlacementCredentialAttribution(placement, {
        credentialSource: 'platform',
        providerName: 'hetzner',
      })
    ).toEqual({
      effectiveProvider: 'hetzner',
      credentialAttributionUserId: 'runner-user',
      credentialAttributionProjectId: null,
      credentialAttributionSource: 'platform',
    });
  });

  it('matches orchestration retry inheritance from the retried child task', () => {
    const placement = resolveTaskStartPlacement({
      entryPoint: 'orchestration-retry',
      taskId: 'replacement-task-1',
      projectId: PROJECT.id,
      userId: 'parent-agent-user',
      project: {
        ...PROJECT,
        defaultVmSize: 'small',
        defaultWorkspaceProfile: 'full',
      },
      inheritedCredentialAttribution: {
        userId: 'child-attribution-user',
        projectId: PROJECT.id,
        source: 'project',
      },
      credentialProjectPolicy: 'inherited-or-none',
      taskModeDefault: 'task',
      resourceRequirements: {},
    });

    expect(placement).toMatchObject({
      vmSize: 'small',
      vmSizeSource: 'project',
      provider: null,
      vmLocation: 'nbg1',
      workspaceProfile: 'full',
      taskMode: 'task',
      agentType: 'openai-codex',
      credentialLookup: {
        userId: 'parent-agent-user',
        projectId: PROJECT.id,
        provider: undefined,
      },
    });

    expect(
      resolvePlacementCredentialAttribution(placement, {
        credentialSource: 'user',
        providerName: 'hetzner',
      })
    ).toEqual({
      effectiveProvider: 'hetzner',
      credentialAttributionUserId: 'parent-agent-user',
      credentialAttributionProjectId: PROJECT.id,
      credentialAttributionSource: 'project',
    });
  });

  it('rejects an invalid explicit provider at the resolver boundary', () => {
    expect(() =>
      resolveTaskStartPlacement({
        entryPoint: 'task-submit',
        taskId: 'bad-provider-task',
        projectId: PROJECT.id,
        userId: 'submit-user',
        project: PROJECT,
        explicit: {
          provider: 'linode',
        },
        credentialProjectPolicy: 'current-project',
        taskModeDefault: 'workspace-profile',
        resourceRequirements: {},
      })
    ).toThrow(PlacementResolutionError);
  });

  it('rejects a provider/location mismatch when VM location validation applies', () => {
    expect(() =>
      resolveTaskStartPlacement({
        entryPoint: 'task-submit',
        taskId: 'bad-location-task',
        projectId: PROJECT.id,
        userId: 'submit-user',
        project: PROJECT,
        explicit: {
          provider: 'hetzner',
          vmLocation: 'fr-par-1',
        },
        credentialProjectPolicy: 'current-project',
        taskModeDefault: 'workspace-profile',
        resourceRequirements: {},
      })
    ).toThrow(PlacementResolutionError);
  });
});

describe('preferred (not explicit) location', () => {
  function resolveWith(input: {
    explicitVmLocation?: string | null;
    preferredVmLocation?: string | null;
    provider?: 'hetzner' | 'scaleway';
  }) {
    return resolveTaskStartPlacement({
      entryPoint: 'session-recovery',
      taskId: 'wake-task',
      projectId: PROJECT.id,
      userId: 'wake-user',
      project: PROJECT,
      explicit: {
        provider: input.provider ?? 'hetzner',
        vmLocation: input.explicitVmLocation ?? null,
      },
      preferredVmLocation: input.preferredVmLocation,
      credentialProjectPolicy: 'current-project',
      taskModeDefault: 'workspace-profile',
      resourceRequirements: {},
    });
  }

  it('becomes the resolved location without making it explicit', () => {
    const placement = resolveWith({ preferredVmLocation: 'hel1' });

    // Outranks the provider default (fsn1): it is where this work last ran.
    expect(placement.vmLocation).toBe('hel1');
    expect(placement.explicitVmLocation).toBe(false);
    expect(placement.preferredVmLocation).toBe('hel1');
  });

  it('never outranks an explicit location, and is not reported when unused', () => {
    const placement = resolveWith({ explicitVmLocation: 'nbg1', preferredVmLocation: 'fsn1' });

    expect(placement.vmLocation).toBe('nbg1');
    expect(placement.explicitVmLocation).toBe(true);
    expect(placement.preferredVmLocation).toBeUndefined();
  });

  it('is dropped, not rejected, when it does not fit the provider', () => {
    // An explicit fr-par-1 on Hetzner throws (see above). Nobody asked for a preference, so a
    // stale one must never turn into a validation error.
    const placement = resolveWith({ preferredVmLocation: 'fr-par-1' });

    expect(placement.vmLocation).toBe('fsn1');
    expect(placement.explicitVmLocation).toBe(false);
    expect(placement.preferredVmLocation).toBeUndefined();
  });

  it('leaves ordinary starts exactly as before', () => {
    const placement = resolveWith({});

    expect(placement.vmLocation).toBe('fsn1');
    expect(placement).not.toHaveProperty('preferredVmLocation');
  });
});

describe('preferCapacityCandidatesInLocation', () => {
  it('moves the preferred region first and keeps the pool order within each group', () => {
    const offerings = ['nbg1:cx23', 'fsn1:cx23', 'hel1:cx23', 'nbg1:cx33', 'hel1:cx33'].map(
      (id) => {
        const [location, type] = id.split(':');
        return { id, location, providerInstanceType: type } as TaskStartCapacityCandidate;
      }
    );

    expect(preferCapacityCandidatesInLocation(offerings, 'hel1').map((c) => c.id)).toEqual([
      'hel1:cx23',
      'hel1:cx33',
      'nbg1:cx23',
      'fsn1:cx23',
      'nbg1:cx33',
    ]);
    // Nothing is dropped, including when the pool has no offering in that region.
    expect(preferCapacityCandidatesInLocation(offerings, 'ash')).toEqual(offerings);
  });
  it('prefers the previous region only within the most preferred provider', () => {
    const offerings = [
      { id: 'gcp-a', location: 'us-central1-a', sourceRank: 1 },
      { id: 'hetzner-hel1', location: 'hel1', sourceRank: 2 },
      { id: 'gcp-b', location: 'us-east1-b', sourceRank: 1 },
    ] as TaskStartCapacityCandidate[];

    expect(preferCapacityCandidatesInLocation(offerings, 'hel1').map((c) => c.id)).toEqual([
      'gcp-a',
      'gcp-b',
      'hetzner-hel1',
    ]);
    expect(preferCapacityCandidatesInLocation(offerings, 'us-east1-b').map((c) => c.id)).toEqual([
      'gcp-b',
      'gcp-a',
      'hetzner-hel1',
    ]);
  });
});

describe('provider rank in runtime re-ranking', () => {
  const candidate = (id: string, sourceRank: number | null, location: string) =>
    ({
      id,
      sourceRank,
      provider: 'hetzner',
      location,
      providerInstanceVcpuCount: 2,
      providerInstanceMemoryMb: 4096,
      providerInstanceDiskGb: 40,
      providerInstancePriceMonthlyCents: 500,
      providerInstancePriceHourlyMicros: 7000,
      providerInstancePriceCurrency: 'EUR',
      priceComparability: 'known',
      priority: 0,
      candidateOrder: 0,
    }) as TaskStartCapacityCandidate;

  it('puts ranked sources first, unranked last, ahead of spread location balancing', () => {
    const ranked = rankCapacityCandidatesForRuntime(
      [
        candidate('unranked', null, 'fsn1'),
        candidate('second', 2, 'nbg1'),
        candidate('first', 1, 'fsn1'),
      ],
      {
        strategy: 'spread',
        reservation: reservation(),
        // fsn1 is crowded, so spread alone would put nbg1 first.
        locationInventory: [{ provider: 'hetzner', location: 'fsn1', nodeCount: 5 }],
      } as never
    );
    expect(ranked.map((c) => c.id)).toEqual(['first', 'second', 'unranked']);
  });
});

describe('provider rank in persisted state', () => {
  it('ranks a candidate persisted before sourceRank existed as unranked', () => {
    const legacy = {
      id: 'legacy',
      provider: 'hetzner',
      location: 'fsn1',
      providerInstanceVcpuCount: 2,
      providerInstanceMemoryMb: 4096,
      providerInstanceDiskGb: 40,
      providerInstancePriceMonthlyCents: 100,
      providerInstancePriceHourlyMicros: 1000,
      providerInstancePriceCurrency: 'EUR',
      priceComparability: 'known',
      priority: 0,
      candidateOrder: 0,
    } as TaskStartCapacityCandidate;
    expect('sourceRank' in legacy).toBe(false);

    const ranked = rankCapacityCandidatesForRuntime(
      [legacy, { ...legacy, id: 'ranked', sourceRank: 1, providerInstancePriceMonthlyCents: 900 }],
      { strategy: 'balanced', reservation: reservation(), locationInventory: [] } as never
    );

    // Even though it is cheaper, the legacy candidate ranks after the ranked one.
    expect(ranked.map((c) => c.id)).toEqual(['ranked', 'legacy']);
  });

  it('records the source rank in the placement explanation', () => {
    const selection = capacitySelection({});
    const explain = (sourceRank: number | null | undefined) =>
      JSON.parse(
        buildCapacityPlacementExplanation(selection, {
          ...selection.candidates[0]!,
          sourceRank,
        })
      ).sourceRank;

    expect(explain(2)).toBe(2);
    expect(explain(null)).toBeNull();
    expect(explain(undefined)).toBeNull();
  });
});

describe('capacity-aware reusable node resolution', () => {
  it('matches concrete instance identity and normalized node resources before legacy vmSize', () => {
    const selection = capacitySelection({
      providerInstanceType: 'ccx13',
      machineSize: 'small',
      vcpuCount: 8,
      memoryMb: 16 * 1024,
    });

    const snapshot = resolveReusableNodeCapacitySnapshot({
      selection,
      projectId: 'project-1',
      requestedVmSize: 'large',
      requestedReservation: reservation({ cpuMillis: 6000, memoryMb: 12 * 1024 }),
      node: {
        vmSize: 'small',
        vmLocation: 'fsn1',
        cloudProvider: 'hetzner',
        capacityPoolId: 'pool-user',
        capacityPoolScope: 'user',
        capacityPoolRevision: 2,
        capacitySourceId: 'source-user',
        capacityPoolCandidateId: 'candidate-cx32',
        placementCredentialSource: 'user',
        placementCredentialReference: 'credentials:user-hetzner',
        placementCredentialVersion: 1700000000000,
        capacityPoolProjectId: null,
        workloadRole: 'workspace',
        providerInstanceType: 'ccx13',
        providerInstanceVcpuCount: 8,
        providerInstanceMemoryMb: 16 * 1024,
        providerInstanceDiskGb: 160,
      },
    });

    expect(snapshot).toMatchObject({
      capacityPoolCandidateId: 'candidate-cx32',
      providerInstanceType: 'ccx13',
      providerInstanceVcpuCount: 8,
      providerInstanceMemoryMb: 16 * 1024,
    });
  });

  it('preserves legacy vm_size compatibility for nodes without concrete offering metadata', () => {
    const selection = capacitySelection({
      providerInstanceType: 'cx23',
      machineSize: 'medium',
      vcpuCount: 2,
      memoryMb: 4 * 1024,
    });

    const snapshot = resolveReusableNodeCapacitySnapshot({
      selection,
      projectId: 'project-1',
      requestedVmSize: 'medium',
      requestedReservation: reservation({ cpuMillis: 2000, memoryMb: 4 * 1024 }),
      node: {
        vmSize: 'large',
        vmLocation: 'fsn1',
        cloudProvider: 'hetzner',
        capacityPoolId: 'pool-user',
        capacityPoolScope: 'user',
        capacityPoolRevision: 2,
        capacitySourceId: 'source-user',
        capacityPoolCandidateId: null,
        capacityPoolProjectId: null,
        workloadRole: 'workspace',
      },
    });

    expect(snapshot).toMatchObject({
      capacityPoolCandidateId: 'candidate-cx32',
      providerInstanceType: 'cx23',
    });
  });

  it('does not fall back to legacy vm_size reuse when the selected pool has no candidates', () => {
    const selection = {
      ...capacitySelection({
        providerInstanceType: 'cx23',
        machineSize: 'medium',
        vcpuCount: 2,
        memoryMb: 4 * 1024,
      }),
      candidates: [],
    };

    const snapshot = resolveReusableNodeCapacitySnapshot({
      selection,
      projectId: 'project-1',
      requestedVmSize: 'medium',
      requestedReservation: reservation({ cpuMillis: 2000, memoryMb: 4 * 1024 }),
      node: {
        vmSize: 'large',
        vmLocation: 'fsn1',
        cloudProvider: 'hetzner',
        capacityPoolId: null,
        capacityPoolScope: null,
        capacitySourceId: null,
        capacityPoolProjectId: null,
        workloadRole: null,
      },
    });

    expect(snapshot).toBeUndefined();
  });

  it('excludes nodes whose historical concrete candidate is no longer active so they drain naturally', () => {
    const selection = capacitySelection({
      candidateId: 'candidate-current',
      providerInstanceType: 'cx23',
      machineSize: 'medium',
      vcpuCount: 2,
      memoryMb: 4 * 1024,
    });

    const snapshot = resolveReusableNodeCapacitySnapshot({
      selection,
      projectId: 'project-1',
      requestedVmSize: 'medium',
      requestedReservation: reservation({ cpuMillis: 2000, memoryMb: 4 * 1024 }),
      node: {
        vmSize: 'medium',
        vmLocation: 'fsn1',
        cloudProvider: 'hetzner',
        capacityPoolId: 'pool-user',
        capacityPoolScope: 'user',
        capacityPoolRevision: 2,
        capacitySourceId: 'source-user',
        capacityPoolCandidateId: 'candidate-removed',
        capacityPoolProjectId: null,
        workloadRole: 'workspace',
        providerInstanceType: 'cx22',
        providerInstanceVcpuCount: 2,
        providerInstanceMemoryMb: 4 * 1024,
        providerInstanceDiskGb: 40,
      },
    });

    expect(snapshot).toBeUndefined();
  });
});
