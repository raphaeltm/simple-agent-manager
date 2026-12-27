import {
  buildCapacityPoolSelection,
  capacityPlacementSnapshotForTaskStart,
  collectStoredResourceRequirementLayers,
  directPlacementAuditSnapshot,
  hasNoCapacityPoolCandidates,
  mergeResourceRequirementLayers,
  needsRegisteredMachine,
  noEligibleCapacityCandidateMessage,
  normalizeCredentialAttribution,
  type PlacementCredentialAttribution,
  type PlacementCredentialLookup,
  type PlacementCredentialResolutionFailure,
  type PlacementCredentialSourceResult,
  type PlacementProfileDefaults,
  PlacementResolutionError,
  type PlacementRuntimeResolution,
  preferCapacityCandidatesInLocation,
  resolveCredentialLookup,
  resolveDevcontainerConfigName,
  resolveEffectiveNodeHostMemoryReserveMb,
  resolvePreferredVmLocation,
  resolveProvider,
  resolveTaskMode,
  resolveVmLocation,
  resolveVmSize,
  resolveVmSizeSource,
  resolveWorkloadRole,
  resolveWorkspaceProfile,
  ResourceRequirementsValidationError,
  type TaskStartCapacityCandidate,
  type TaskStartCapacityPoolSelection,
  type TaskStartPlacement,
  type TaskStartPlacementInput,
  type TaskStartPlacementWithCredential,
  validateResolvedLocation,
  type WorkspaceRuntimeDecision,
} from '@simple-agent-manager/scheduler-core';
import type {
  AgentProfileRuntime,
  CredentialSource,
  ResourceRequirementsSource,
  VMSize,
} from '@simple-agent-manager/shared';
import {
  LEGACY_VM_SIZE_WORKLOAD_ADAPTER_VERSION,
  resolveResourceReservation,
} from '@simple-agent-manager/shared';
import { type drizzle } from 'drizzle-orm/d1';

import type * as schema from '../db/schema';
import type { Env } from '../env';
import { log } from '../lib/logger';
import { countPoolMachines } from './capacity-pool-machines';
import { resolveCapacityPoolPlacementSettings } from './capacity-pool-placement-settings';
import { resolveEffectiveDefaultCapacityPoolSummary } from './default-capacity-pools';
import { SELF_HOSTED_CREDENTIAL_SOURCE } from './node-usage-common';
import { resolveCredentialSource } from './provider-credentials';

export {
  type CapacityAwareNodePlacementRow,
  capacityPlacementSnapshotForCandidate,
  capacityPlacementSnapshotForTaskStart,
  capacityPoolNoCandidatesError,
  capacityPoolNoCandidatesMessage,
  capacityPoolSnapshotForPool,
  directPlacementAuditSnapshot,
  hasNoCapacityPoolCandidates,
  needsRegisteredMachine,
  type PlacementCredentialAttribution,
  type PlacementCredentialAttributionInput,
  type PlacementCredentialLookup,
  type PlacementCredentialProjectPolicy,
  type PlacementCredentialResolutionFailure,
  type PlacementCredentialSourceResult,
  type PlacementEntryPoint,
  type PlacementExplicitOverrides,
  type PlacementProfileDefaults,
  type PlacementProfileVmSizeSource,
  type PlacementProjectDefaults,
  PlacementResolutionError,
  type PlacementResolutionErrorCode,
  type PlacementRuntimeResolution,
  type PlacementTaskModeDefault,
  rankCapacityCandidatesForRuntime,
  type RankCapacityCandidatesInput,
  resolveReusableNodeCapacitySnapshot,
  type TaskStartCapacityCandidate,
  type TaskStartCapacityPoolSelection,
  type TaskStartPlacement,
  type TaskStartPlacementInput,
  type TaskStartPlacementWithCredential,
} from '@simple-agent-manager/scheduler-core';

type Db = ReturnType<typeof drizzle<typeof schema>>;

export function resolvePlacementRuntimePreference(input: {
  explicitRuntime?: AgentProfileRuntime | null;
  profile?: PlacementProfileDefaults | null;
}): AgentProfileRuntime | null {
  return input.explicitRuntime ?? input.profile?.runtime ?? null;
}

export function resolveEffectivePlacementRuntime(input: {
  requestedRuntime: AgentProfileRuntime | null;
  runtimeDecision?: WorkspaceRuntimeDecision | null;
}): PlacementRuntimeResolution {
  const decision = input.runtimeDecision ?? null;
  const isInstantRuntime = decision?.reason === 'explicit-cf-container';

  return {
    requestedRuntime: input.requestedRuntime,
    decision,
    executionRuntime: isInstantRuntime ? 'cf-container' : 'vm',
    isInstantRuntime,
    reason: decision?.reason ?? 'vm-only',
  };
}

function resolvePlacementReservation(
  input: TaskStartPlacementInput,
  vmSize: VMSize,
  vmSizeSource: ResourceRequirementsSource
) {
  if (input.resolvedReservationOverride) {
    return input.resolvedReservationOverride;
  }

  const explicit = input.explicit ?? {};
  const profile = input.profile ?? null;
  const legacyVmSizes: Partial<Record<ResourceRequirementsSource, VMSize>> = {};

  if (explicit.vmSize) {
    legacyVmSizes[explicit.vmSizeSource ?? 'task'] = explicit.vmSize;
  }
  const skillVmSizeOverride = profile?.skillVmSizeOverride ?? null;
  if (skillVmSizeOverride) {
    legacyVmSizes.skill = skillVmSizeOverride as VMSize;
  }
  if (profile?.agentProfileVmSizeOverride) {
    const agentProfileVmSizeOverride = profile.agentProfileVmSizeOverride;
    legacyVmSizes['agent-profile'] = agentProfileVmSizeOverride as VMSize;
  } else if (!skillVmSizeOverride && profile?.vmSizeOverride) {
    legacyVmSizes[input.profileVmSizeSource ?? 'agent-profile'] = profile.vmSizeOverride as VMSize;
  }
  if (input.project.defaultVmSize && legacyVmSizes.project === undefined) {
    legacyVmSizes.project = input.project.defaultVmSize as VMSize;
  }
  if (Object.keys(legacyVmSizes).length === 0) {
    legacyVmSizes[vmSizeSource] = vmSize;
  }

  try {
    const storedResourceLayers = collectStoredResourceRequirementLayers({
      project: input.project.resourceRequirementsJson,
    });
    const resourceRequirements = mergeResourceRequirementLayers(
      storedResourceLayers,
      input.resourceRequirements ?? {}
    );
    return resolveResourceReservation(
      resourceRequirements,
      {
        taskId: input.taskId,
        triggerId: input.triggerId,
        skillId: profile?.skillId ?? undefined,
        agentProfileId: profile?.profileId ?? undefined,
        projectId: input.projectId,
        userId: input.userId,
      },
      {
        platformDefaults: input.platformDefaults,
        legacyVmSizes,
        legacyWorkloadMapping: input.legacyWorkloadMapping,
        compatibilityAdapterVersion:
          input.placementSettings?.legacyWorkloadAdapterVersion ??
          LEGACY_VM_SIZE_WORKLOAD_ADAPTER_VERSION,
      }
    );
  } catch (error) {
    if (error instanceof ResourceRequirementsValidationError) {
      throw new PlacementResolutionError('invalid-resource-requirements', error.message, []);
    }
    throw new PlacementResolutionError(
      'invalid-resource-requirements',
      error instanceof Error ? error.message : 'Invalid resource requirements',
      []
    );
  }
}

export function resolveTaskStartPlacement(input: TaskStartPlacementInput): TaskStartPlacement {
  const profile = input.profile ?? null;
  const explicit = input.explicit ?? {};
  const provider = resolveProvider(explicit.provider);
  const preferredVmLocation =
    explicit.vmLocation == null
      ? resolvePreferredVmLocation(input.preferredVmLocation, provider)
      : null;
  const vmLocation = resolveVmLocation(explicit.vmLocation, preferredVmLocation, provider);
  const workspaceProfile = resolveWorkspaceProfile(
    explicit.workspaceProfile,
    profile,
    input.project
  );
  const runtime = resolveEffectivePlacementRuntime({
    requestedRuntime: resolvePlacementRuntimePreference({
      explicitRuntime: explicit.runtime,
      profile,
    }),
    runtimeDecision: input.runtimeDecision,
  });

  if (input.validateLocation !== false && !runtime.isInstantRuntime) {
    validateResolvedLocation(provider, vmLocation);
  }

  const inheritedCredentialAttribution = normalizeCredentialAttribution(
    input.inheritedCredentialAttribution,
    input.userId,
    input.projectId
  );
  const vmSize = resolveVmSize(explicit.vmSize, profile, input.project);
  const vmSizeSource = resolveVmSizeSource(
    explicit,
    profile,
    input.project,
    input.profileVmSizeSource ?? 'agent-profile'
  );
  const resolvedReservation = resolvePlacementReservation(input, vmSize, vmSizeSource);

  return {
    entryPoint: input.entryPoint,
    taskId: input.taskId,
    projectId: input.projectId,
    userId: input.userId,
    vmSize,
    vmSizeSource,
    provider,
    vmLocation,
    explicitVmLocation: explicit.vmLocation != null,
    ...(preferredVmLocation ? { preferredVmLocation } : {}),
    workspaceProfile,
    devcontainerConfigName: resolveDevcontainerConfigName(
      workspaceProfile,
      explicit.devcontainerConfigName,
      profile,
      input.project
    ),
    taskMode: resolveTaskMode(explicit.taskMode, profile, workspaceProfile, input.taskModeDefault),
    agentType: explicit.agentType ?? profile?.agentType ?? input.project.defaultAgentType ?? null,
    resolvedReservation,
    workloadRole: resolveWorkloadRole(input.workloadRole),
    placementSettings: input.placementSettings ?? null,
    credentialLookup: resolveCredentialLookup({
      userId: input.userId,
      projectId: input.projectId,
      provider,
      inheritedCredentialAttribution,
      projectPolicy: input.credentialProjectPolicy,
    }),
    inheritedCredentialAttribution,
    runtime,
  };
}

export function resolvePlacementCredentialAttribution(
  placement: TaskStartPlacement,
  credential: PlacementCredentialSourceResult
): PlacementCredentialAttribution {
  const inherited = placement.inheritedCredentialAttribution;
  // Where the parent ran says nothing about who pays for a cloud VM.
  const inheritedSource = inherited.source === 'self-hosted' ? null : inherited.source;
  const credentialAttributionSource = inheritedSource ?? credential.credentialSource;
  const credentialAttributionProjectId =
    credentialAttributionSource === 'project'
      ? (inherited.projectId ?? placement.credentialLookup.projectId ?? placement.projectId)
      : null;

  return {
    effectiveProvider: placement.provider ?? credential.providerName,
    credentialAttributionUserId: inherited.userId ?? placement.credentialLookup.userId,
    credentialAttributionProjectId,
    credentialAttributionSource,
  };
}

export async function resolveTaskStartCapacityPoolSelection(
  db: Db,
  placement: TaskStartPlacement,
  options: { ensure?: boolean; failOpen?: boolean; env?: Env } = {}
): Promise<TaskStartCapacityPoolSelection | null> {
  if (placement.runtime.isInstantRuntime) return null;

  try {
    const resolvedSettings = options.env
      ? await resolveCapacityPoolPlacementSettings(db, options.env)
      : null;
    const summary = await resolveEffectiveDefaultCapacityPoolSummary(db, {
      userId: placement.userId,
      projectId: placement.projectId,
      ensure: options.ensure ?? true,
      initializeOnly: true,
      env: options.env,
      // Allocation filters by the requested role; editor summaries hide deployment mirrors.
      workloadRoles: 'all',
      workloadRole: placement.workloadRole,
    });
    if (!summary) return null;

    const selection = buildCapacityPoolSelection(
      summary,
      {
        ...placement,
        placementSettings: resolvedSettings?.placementSettings ?? placement.placementSettings,
      },
      placement.workloadRole,
      resolvedSettings?.placementSettings ?? placement.placementSettings ?? undefined,
      resolveEffectiveNodeHostMemoryReserveMb(options.env ?? {})
    );
    if (!selection) return selection;
    const machineCount =
      placement.workloadRole === 'workspace'
        ? await countPoolMachines(db, selection.poolId, placement.userId)
        : 0;
    return {
      ...selection,
      machineCount,
      hasCloudAccount: summary.sources.some((source) => source.status === 'active'),
      ...(placement.preferredVmLocation
        ? {
            candidates: preferCapacityCandidatesInLocation(
              selection.candidates,
              placement.preferredVmLocation
            ),
          }
        : {}),
    };
  } catch (error) {
    if (options.failOpen === false) throw error;
    log.warn('placement_resolver.capacity_pool_unavailable', {
      taskId: placement.taskId,
      projectId: placement.projectId,
      userId: placement.userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export function resolveCapacityAwareCredentialLookup(
  placement: TaskStartPlacement,
  capacityPoolSelection: TaskStartCapacityPoolSelection | null
): PlacementCredentialLookup {
  if (capacityPoolSelection && hasNoCapacityPoolCandidates(capacityPoolSelection)) {
    throw new PlacementResolutionError(
      'no-eligible-capacity-candidate',
      noEligibleCapacityCandidateMessage(placement, capacityPoolSelection),
      []
    );
  }

  const candidate = capacityPoolSelection?.candidates[0] ?? null;
  if (!candidate) return placement.credentialLookup;

  return {
    userId: placement.credentialLookup.userId,
    projectId:
      candidate.credentialAttributionSource === 'project'
        ? (candidate.capacityPoolProjectId ?? placement.projectId)
        : null,
    provider: candidate.provider,
  };
}

export function resolveCapacityPlacementCredentialAttribution(
  placement: TaskStartPlacement,
  candidate: TaskStartCapacityCandidate
): PlacementCredentialAttribution {
  return {
    effectiveProvider: candidate.provider,
    credentialAttributionUserId: placement.credentialLookup.userId,
    credentialAttributionProjectId:
      candidate.credentialAttributionSource === 'project'
        ? (candidate.capacityPoolProjectId ?? placement.projectId)
        : null,
    credentialAttributionSource: candidate.credentialAttributionSource,
  };
}

/**
 * Which quota a provisioning attempt is charged to. `targetCandidate` is the offering actually
 * being provisioned; it defaults to the selection's first. A TaskRunner on a later provider tier
 * passes that tier's offering, so a user-credential tier is not charged as the platform tier
 * ranked above it.
 */
export function resolveCapacityAwareQuotaCredentialSource(
  credential: PlacementCredentialSourceResult,
  capacityPoolSelection: TaskStartCapacityPoolSelection | null,
  targetCandidate: TaskStartCapacityCandidate | null = capacityPoolSelection?.candidates[0] ?? null
): CredentialSource {
  const capacityCandidate = targetCandidate;
  if (
    credential.credentialSource === 'platform' ||
    capacityCandidate?.credentialAttributionSource === 'platform'
  ) {
    return 'platform';
  }
  return capacityCandidate?.credentialAttributionSource ?? credential.credentialSource;
}

export async function resolveTaskStartPlacementCredentialAttribution(
  db: Db,
  input: TaskStartPlacementInput,
  options?: { capacityPoolEnsure?: boolean; credentialsRequiredMessage?: string; env?: Env }
): Promise<TaskStartPlacementWithCredential | PlacementCredentialResolutionFailure> {
  let placement: TaskStartPlacement;
  try {
    const settings = options?.env
      ? await resolveCapacityPoolPlacementSettings(db, options.env)
      : null;
    placement = resolveTaskStartPlacement({
      ...input,
      placementSettings: settings?.placementSettings ?? input.placementSettings,
      platformDefaults: settings?.resourceDefaults.platformDefaults ?? input.platformDefaults,
      legacyWorkloadMapping:
        settings?.resourceDefaults.legacyWorkloadMapping ?? input.legacyWorkloadMapping,
    });
  } catch (err) {
    if (err instanceof PlacementResolutionError) {
      return { error: err.message, errorKind: 'placement', placementErrorCode: err.code };
    }
    throw err;
  }

  return resolveTaskStartPlacementCredentialAttributionFromPlacement(db, placement, options);
}

export async function resolveTaskStartPlacementCredentialAttributionFromPlacement(
  db: Db,
  placement: TaskStartPlacement,
  options?: { capacityPoolEnsure?: boolean; credentialsRequiredMessage?: string; env?: Env }
): Promise<TaskStartPlacementWithCredential | PlacementCredentialResolutionFailure> {
  let capacityPoolSelection: TaskStartCapacityPoolSelection | null = null;
  let credentialLookup: PlacementCredentialLookup;
  try {
    capacityPoolSelection = await resolveTaskStartCapacityPoolSelection(db, placement, {
      failOpen: false,
      ensure: options?.capacityPoolEnsure,
      env: options?.env,
    });
    credentialLookup = resolveCapacityAwareCredentialLookup(placement, capacityPoolSelection);
  } catch (err) {
    if (err instanceof PlacementResolutionError) {
      return {
        error: err.message,
        errorKind: 'placement',
        placementErrorCode: err.code,
        capacityPoolEffectiveState: capacityPoolSelection?.effectiveState,
        capacityPoolRefreshPending: capacityPoolSelection?.catalogRefreshPending,
        capacityPoolCatalogPublished: capacityPoolSelection?.catalogPublished,
      };
    }
    throw err;
  }
  if (needsRegisteredMachine(capacityPoolSelection)) {
    // No cloud account is involved, so none is required and no quota applies.
    return {
      placement,
      credential: null,
      capacityPoolSelection,
      quotaCredentialSource: SELF_HOSTED_CREDENTIAL_SOURCE,
      capacityPlacementSnapshot: capacityPlacementSnapshotForTaskStart(capacityPoolSelection),
      effectiveProvider: null,
      credentialAttributionUserId: placement.userId,
      credentialAttributionProjectId: null,
      credentialAttributionSource: SELF_HOSTED_CREDENTIAL_SOURCE,
    };
  }
  const credential = await resolveCredentialSource(
    db,
    credentialLookup.userId,
    credentialLookup.provider,
    credentialLookup.projectId
  );
  if (!credential) {
    return {
      error:
        options?.credentialsRequiredMessage ??
        'No cloud provider credentials found. The user must connect a cloud provider in Settings.',
      errorKind: 'credentials',
    };
  }

  const capacityCandidate = capacityPoolSelection?.candidates[0] ?? null;

  return {
    placement,
    credential,
    capacityPoolSelection,
    quotaCredentialSource: resolveCapacityAwareQuotaCredentialSource(
      credential,
      capacityPoolSelection
    ),
    capacityPlacementSnapshot:
      capacityPlacementSnapshotForTaskStart(capacityPoolSelection) ??
      directPlacementAuditSnapshot(placement),
    ...(capacityCandidate
      ? resolveCapacityPlacementCredentialAttribution(placement, capacityCandidate)
      : resolvePlacementCredentialAttribution(placement, credential)),
  };
}
