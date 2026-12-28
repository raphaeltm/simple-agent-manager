import type { VMSize } from './workspace';

// =============================================================================
// Resource Requirements (user/admin-facing)
// =============================================================================

export const REQUIRED_OS_VALUES = ['any', 'linux', 'macos'] as const;
export type RequiredOs = (typeof REQUIRED_OS_VALUES)[number];

/**
 * User-facing resource requirements. All fields are optional to support
 * inheritance — unset fields inherit from the next level in the precedence
 * chain (task > trigger > skill > agent-profile > project > user > platform).
 */
export interface ResourceRequirements {
  /** Minimum vCPU count (maps to VM size). */
  minVcpu?: number;
  /** Minimum memory in GB. */
  minMemoryGb?: number;
  /** Minimum disk in GB. */
  minDiskGb?: number;
  /** If true, the task must have a node to itself (no co-tenants). */
  exclusiveNode?: boolean;
  /** Omit to inherit. Explicit "any" clears an inherited operating system requirement. */
  requiredOs?: RequiredOs;
}

/** Platform defaults and legacy VM sizes only describe capacity. */
export type ResourceDefaults = Required<Omit<ResourceRequirements, 'requiredOs'>>;

export type ResourceRequirementField = keyof ResourceRequirements;

// =============================================================================
// Resource Requirements Source (provenance tracking)
// =============================================================================

/** Where the resolved resource requirements came from. */
export type ResourceRequirementsSource =
  'task' | 'trigger' | 'skill' | 'agent-profile' | 'project' | 'user' | 'platform';

export interface ResourceRequirementFieldProvenance {
  source: ResourceRequirementsSource;
  sourceId: string;
  value: number | boolean | RequiredOs;
  compatibility?: {
    adapter: string;
    version: number;
    legacyVmSize: VMSize;
  };
}

export type ResourceRequirementProvenance = Partial<
  Record<ResourceRequirementField, ResourceRequirementFieldProvenance>
>;

// =============================================================================
// Resolved Resource Reservation (scheduler-facing)
// =============================================================================

/**
 * Scheduler-facing reservation. Capacity fields use integer units to avoid
 * float math in DB queries.
 */
export interface ResolvedResourceReservation {
  /** CPU reservation in millicores (1000 = 1 vCPU). */
  cpuMillis: number;
  /** Memory reservation in MB. */
  memoryMb: number;
  /** Disk reservation in MB. */
  diskMb: number;
  /** Whether this task requires exclusive node access. */
  exclusiveNode: boolean;
  /** Absent on legacy and unrestricted reservations unless "any" was explicit. */
  requiredOs?: RequiredOs;
  /** Which level in the precedence chain provided the requirements. */
  source: ResourceRequirementsSource;
  /** ID of the source entity (profile ID, project ID, 'platform', etc.). */
  sourceId: string;
  /** Schema version for forward compatibility. */
  version: number;
  /** Per-field provenance, including compatibility translations where used. */
  fieldProvenance?: ResourceRequirementProvenance;
  /** Non-secret diagnostics for rollout/shadow comparison. */
  diagnostics?: string[];
}

// =============================================================================
// Placement Explanation (audit trail)
// =============================================================================

/** Audit record explaining why a task was placed on a particular node/VM size. */
export interface PlacementExplanation {
  /** The VM size that was selected. */
  selectedVmSize: VMSize;
  /** Where the VM size came from. */
  vmSizeSource: ResourceRequirementsSource | 'explicit';
  /** The resolved reservation used for the decision. */
  reservation: ResolvedResourceReservation;
  /** Human-readable explanation of the placement decision. */
  reason: string;
  /** Timestamp of the placement decision. */
  decidedAt: string;
}

// =============================================================================
// Resolution Input (collector for the precedence chain)
// =============================================================================

/** Input layers for resource resolution, in descending priority order. */
export interface ResourceResolutionInput {
  /** Task-level explicit override (SubmitTaskRequest.resourceRequirements). */
  task?: ResourceRequirements;
  /** Trigger-level override (from trigger config). */
  trigger?: ResourceRequirements;
  /** Skill-level default. */
  skill?: ResourceRequirements;
  /** Agent profile default. */
  agentProfile?: ResourceRequirements;
  /** Project-level default. */
  project?: ResourceRequirements;
  /** User-level default (future). */
  user?: ResourceRequirements;
}

export type LegacyVmSizeResolutionInput = Partial<Record<ResourceRequirementsSource, VMSize>>;
