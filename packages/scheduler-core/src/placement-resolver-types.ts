import type {
  AgentProfileRuntime,
  CapacityExhaustionPolicy,
  CapacityPlacementSnapshot,
  CapacityPoolPlacementSettings,
  CapacityPoolScope,
  CapacityPoolStrategy,
  CapacityWorkloadRole,
  CredentialProvider,
  CredentialSource,
  DefaultCapacityPoolEffectiveState,
  PlacementRolloutDiagnostic,
  ResolvedResourceReservation,
  ResourceRequirements,
  ResourceRequirementsSource,
  ResourceResolutionInput,
  TaskMode,
  VMLocation,
  VMSize,
  WorkspaceProfile,
} from '@simple-agent-manager/shared';

import type { WorkspaceRuntimeDecision } from './workspace-runtime-decision';

export type PlacementEntryPoint =
  | 'task-submit'
  | 'direct-node'
  | 'direct-workspace'
  | 'deployment-provisioning'
  | 'session-snapshot-relay'
  | 'mcp-dispatch'
  | 'sam-session-dispatch'
  | 'trigger-submit'
  | 'retry-subtask'
  | 'task-run'
  | 'session-recovery'
  | 'orchestrator-dispatch'
  | 'orchestration-retry';

export type PlacementCredentialProjectPolicy =
  'current-project' | 'current-project-unless-inherited' | 'inherited-or-none';

export type PlacementTaskModeDefault = 'task' | 'workspace-profile';
export type PlacementProfileVmSizeSource = Extract<
  ResourceRequirementsSource,
  'agent-profile' | 'skill'
>;

export interface PlacementProjectDefaults {
  id: string;
  defaultVmSize?: string | null;
  defaultWorkspaceProfile?: string | null;
  defaultDevcontainerConfigName?: string | null;
  defaultAgentType?: string | null;
  resourceRequirementsJson?: string | null;
}

export interface PlacementProfileDefaults {
  profileId?: string | null;
  skillId?: string | null;
  agentType?: string | null;
  vmSizeOverride?: string | null;
  skillVmSizeOverride?: string | null;
  agentProfileVmSizeOverride?: string | null;
  workspaceProfile?: string | null;
  runtime?: AgentProfileRuntime | null;
  devcontainerConfigName?: string | null;
  taskMode?: string | null;
  resourceRequirementsJson?: string | null;
  resourceRequirementsSource?: PlacementProfileVmSizeSource | null;
}

/**
 * Per-request overrides. Provider and location are only ever explicit: projects, agent profiles
 * and skills no longer carry them, so without an explicit value the effective compute pool and
 * the hardware requirements decide where a VM runs.
 */
export interface PlacementExplicitOverrides {
  vmSize?: VMSize | null;
  vmSizeSource?: ResourceRequirementsSource;
  provider?: CredentialProvider | string | null;
  vmLocation?: string | null;
  workspaceProfile?: WorkspaceProfile | null;
  devcontainerConfigName?: string | null;
  taskMode?: TaskMode | null;
  agentType?: string | null;
  runtime?: AgentProfileRuntime | null;
}

export interface PlacementCredentialAttributionInput {
  userId?: string | null;
  projectId?: string | null;
  source?: CredentialSource | null;
}

export interface PlacementCredentialSourceResult {
  credentialSource: CredentialSource;
  providerName: CredentialProvider;
}

export interface TaskStartPlacementInput {
  entryPoint: PlacementEntryPoint;
  taskId: string;
  triggerId?: string;
  projectId: string;
  userId: string;
  project: PlacementProjectDefaults;
  profile?: PlacementProfileDefaults | null;
  explicit?: PlacementExplicitOverrides;
  /**
   * A location to prefer without requiring it — a woken session's previous region. When no
   * explicit location is given it becomes the resolved `vmLocation`, which ranks reusable hosts
   * there first, but it never sets `explicitVmLocation`: offerings and hosts elsewhere stay
   * eligible. Ignored when it is not valid for the resolved provider.
   */
  preferredVmLocation?: string | null;
  inheritedCredentialAttribution?: PlacementCredentialAttributionInput | null;
  credentialProjectPolicy: PlacementCredentialProjectPolicy;
  taskModeDefault: PlacementTaskModeDefault;
  profileVmSizeSource?: PlacementProfileVmSizeSource;
  resourceRequirements?: ResourceResolutionInput;
  workloadRole?: CapacityWorkloadRole;
  resolvedReservationOverride?: ResolvedResourceReservation | null;
  placementSettings?: CapacityPoolPlacementSettings | null;
  platformDefaults?: Required<ResourceRequirements>;
  legacyWorkloadMapping?: Record<VMSize, Required<ResourceRequirements>>;
  validateLocation?: boolean;
  runtimeDecision?: WorkspaceRuntimeDecision | null;
}

export interface PlacementCredentialLookup {
  userId: string;
  projectId: string | null;
  provider: CredentialProvider | undefined;
}

export interface PlacementRuntimeResolution {
  requestedRuntime: AgentProfileRuntime | null;
  decision: WorkspaceRuntimeDecision | null;
  executionRuntime: AgentProfileRuntime;
  isInstantRuntime: boolean;
  reason: WorkspaceRuntimeDecision['reason'] | 'vm-only';
}

export interface TaskStartPlacement {
  entryPoint: PlacementEntryPoint;
  taskId: string;
  projectId: string;
  userId: string;
  vmSize: VMSize;
  vmSizeSource: ResourceRequirementsSource;
  provider: CredentialProvider | null;
  vmLocation: VMLocation;
  explicitVmLocation?: boolean;
  /**
   * Set only when a caller's preferred location (not an explicit one) decided `vmLocation`.
   * Capacity-pool candidates in it are ordered first; none are dropped.
   */
  preferredVmLocation?: VMLocation;
  workspaceProfile: WorkspaceProfile;
  devcontainerConfigName: string | null;
  taskMode: TaskMode;
  agentType: string | null;
  resolvedReservation: ResolvedResourceReservation;
  workloadRole: CapacityWorkloadRole;
  placementSettings?: CapacityPoolPlacementSettings | null;
  credentialLookup: PlacementCredentialLookup;
  inheritedCredentialAttribution: Required<PlacementCredentialAttributionInput>;
  runtime: PlacementRuntimeResolution;
}

export interface TaskStartCapacityCandidate {
  id: string;
  poolId: string;
  capacitySourceId: string;
  capacitySourceGeneration: number | null;
  capacitySourceExternalRef: string | null;
  provider: CredentialProvider;
  location: VMLocation;
  workloadRole: CapacityWorkloadRole;
  runtime: string | null;
  machineClass: string | null;
  /** Backward-compatible requested-size preset. Not capacity-pool candidate identity. */
  machineSize: VMSize | null;
  providerInstanceType: string;
  providerInstanceVcpuCount: number;
  providerInstanceMemoryMb: number;
  providerInstanceDiskGb: number | null;
  providerInstanceBootDiskSizeGb?: number | null;
  providerInstanceImage?: string | null;
  providerInstanceArchitecture?: string | null;
  providerInstancePriceDisplay: string | null;
  providerInstancePriceCurrency: string | null;
  providerInstancePriceMonthlyCents: number | null;
  providerInstancePriceHourlyMicros: number | null;
  priceComparability: 'known' | 'unknown' | 'currency-mismatch';
  catalogAvailability: 'available' | 'last-known-unavailable';
  priority: number;
  candidateOrder: number;
  /**
   * Position of this candidate's capacity source in the pool's provider order (1 = most
   * preferred), or null/absent when the pool has no order or does not list the source. It is the
   * first ranking key for new VMs. Absent on selections persisted before ordering existed, which
   * therefore rank exactly as they did.
   */
  sourceRank?: number | null;
  credentialAttributionSource: CredentialSource;
  placementCredentialSource: CredentialSource;
  placementCredentialReference: string | null;
  placementCredentialVersion: number | null;
  sourceAuthorityGeneration?: number;
  candidateAuthorityGeneration?: number;
  capacityAuthorityGeneration?: number;
  capacityPoolProjectId: string | null;
  /**
   * Optional precomputed placement snapshot. TaskRunner state may omit this to
   * stay below Cloudflare Durable Object value-size limits; placement helpers
   * can rebuild the same snapshot from the compact candidate fields.
   */
  snapshot?: CapacityPlacementSnapshot;
}

export interface TaskStartCapacityPoolSelection {
  catalogRefreshPending?: boolean;
  catalogPublished?: boolean;
  rollout?: PlacementRolloutDiagnostic;
  poolId: string;
  scope: CapacityPoolScope;
  revision: number;
  strategy: CapacityPoolStrategy;
  exhaustionPolicy: CapacityExhaustionPolicy;
  maxNodes?: number;
  /** Whether the caller explicitly constrained the original request to a location. */
  explicitVmLocation?: boolean;
  effectiveState: DefaultCapacityPoolEffectiveState;
  selectionSettings: CapacityPoolPlacementSettings;
  capacityPoolProjectId: string | null;
  workloadRole: CapacityWorkloadRole;
  poolSnapshot: CapacityPlacementSnapshot;
  candidates: TaskStartCapacityCandidate[];
  /** Registered machines that are members of this pool. Absent on older persisted selections. */
  machineCount?: number;
  /** Whether the pool has a connected cloud account, usable for this run or not. */
  hasCloudAccount?: boolean;
}

export interface CapacityAwareNodePlacementRow {
  nodeClass?: string | null;
  vmSize: string | null;
  vmLocation: string | null;
  cloudProvider: string | null;
  capacityPoolId: string | null;
  capacityPoolScope: string | null;
  capacityPoolRevision?: number | null;
  capacitySourceId: string | null;
  capacitySourceGeneration?: number | null;
  capacitySourceExternalRef?: string | null;
  capacityPoolCandidateId?: string | null;
  placementCredentialSource?: string | null;
  placementCredentialReference?: string | null;
  placementCredentialVersion?: number | null;
  selectionSettingsVersion?: number | null;
  capacityAuthorityGeneration?: number | null;
  capacityPoolProjectId: string | null;
  workloadRole: string | null;
  providerInstanceType?: string | null;
  providerInstanceVcpuCount?: number | null;
  providerInstanceMemoryMb?: number | null;
  providerInstanceDiskGb?: number | null;
  providerInstancePriceDisplay?: string | null;
  providerInstancePriceCurrency?: string | null;
  providerInstancePriceMonthlyCents?: number | null;
  providerInstancePriceHourlyMicros?: number | null;
  placementExplanationJson?: string | null;
}

export interface PlacementCredentialAttribution {
  effectiveProvider: CredentialProvider;
  credentialAttributionUserId: string;
  credentialAttributionProjectId: string | null;
  credentialAttributionSource: CredentialSource;
}

export interface TaskStartPlacementWithCredential extends Omit<
  PlacementCredentialAttribution,
  'effectiveProvider'
> {
  /** Null when the run can only go to a registered machine, which no cloud provider bills. */
  effectiveProvider: CredentialProvider | null;
  placement: TaskStartPlacement;
  /** Null when the run can only go to a registered machine. */
  credential: PlacementCredentialSourceResult | null;
  capacityPoolSelection: TaskStartCapacityPoolSelection | null;
  quotaCredentialSource: CredentialSource;
  capacityPlacementSnapshot: CapacityPlacementSnapshot | null;
}

export type PlacementResolutionErrorCode =
  | 'invalid-provider'
  | 'invalid-location'
  | 'invalid-resource-requirements'
  | 'invalid-credential-attribution'
  | 'no-eligible-capacity-candidate';

/** Preserve the placement producer's cause so wake callers can choose a recovery action. */
export interface PlacementCredentialResolutionFailure {
  error: string;
  errorKind: 'placement' | 'credentials';
  placementErrorCode?: PlacementResolutionErrorCode;
  capacityPoolEffectiveState?: TaskStartCapacityPoolSelection['effectiveState'];
  capacityPoolRefreshPending?: boolean;
  capacityPoolCatalogPublished?: boolean;
}
