import {
  type ActiveWorkspaceReservationUsage,
  cpuBudgetMillis,
  evaluateWorkspaceReservationCapacity,
  normalizePlacementHostSignals,
  parseWorkspaceAdmissionMetrics,
  type PlacementHostDiagnosticInput,
  type PlacementHostSignals,
  resolveTrustedWorkspaceNodeCapacity,
  STALE_TELEMETRY_REASON,
  usableMemoryMb,
  type WorkspaceAdmissionPolicy,
} from '@simple-agent-manager/scheduler-core';
import { type ResolvedResourceReservation } from '@simple-agent-manager/shared';

import {
  describeNodeDockerModeRefusal,
  type NodeDockerModeRefusal,
} from '../../services/node-docker-mode';
import { LIFETIME_ADMISSION_CUTOFF_REASON } from '../../services/node-lifetime-admission';
import type { NodePlacementFields, ReusableNodeSelection } from './node-selection-shared';

export type RankedReusableNode = {
  id: string;
  vmLocation: string;
  capacityPlacementSnapshot:
    import('@simple-agent-manager/shared').CapacityPlacementSnapshot | null;
  signals: PlacementHostSignals;
};

export const OUTSIDE_POOL_REASON = 'Host is outside the current pool allocation authority';
export const INCOMPATIBLE_AGENT_REASON = 'Host agent version is incompatible';

type ReusableNodeCandidateEvaluation = {
  diagnosticHost: PlacementHostDiagnosticInput;
  candidate?: RankedReusableNode;
  rejection?: { nodeId: string; reasons: string[] };
};

type ReusableNodeCandidateInput = {
  node: NodePlacementFields & { agentVersion: string | null };
  selection: ReusableNodeSelection | null;
  policy: WorkspaceAdmissionPolicy;
  usage: ActiveWorkspaceReservationUsage | undefined;
  requestedReservation: ResolvedResourceReservation;
  agentCompatible: boolean;
  /** Why the node's Docker daemon bars new work (`node-docker-mode.ts`), or null. */
  dockerModeRefusal: NodeDockerModeRefusal | null;
  satisfiesTaskResources: boolean;
  authoritative: boolean;
  /**
   * The node is in the last part of its lifetime (`node-lifetime-admission.ts`). Checked first:
   * placing onto, or queueing behind, a node about to be reaped gains nothing.
   */
  pastLifetimeAdmissionCutoff?: boolean;
};

function candidateSignals(input: ReusableNodeCandidateInput): PlacementHostSignals {
  return normalizePlacementHostSignals({
    node: input.node,
    usage: input.usage,
    request: input.requestedReservation,
    policy: input.policy,
    metrics: parseWorkspaceAdmissionMetrics(input.node, input.policy),
  });
}

/** What rules out a person's own machine before its version and its size count. */
function machineExclusion(input: ReusableNodeCandidateInput): string | null {
  // A machine that serves other chats says nothing about this pool, whatever its state.
  if (!input.selection || !input.authoritative) return OUTSIDE_POOL_REASON;
  // A machine that is off does not update itself, so its old version says nothing: it is off.
  const on = parseWorkspaceAdmissionMetrics(input.node, input.policy)?.fresh;
  return !input.agentCompatible && !on ? STALE_TELEMETRY_REASON : null;
}

function reusableNodeExclusion(input: ReusableNodeCandidateInput): string | null {
  if (input.pastLifetimeAdmissionCutoff) return LIFETIME_ADMISSION_CUTOFF_REASON;
  const machine = input.node.nodeClass === 'user-owned' ? machineExclusion(input) : null;
  if (machine) return machine;
  if (!input.agentCompatible) return INCOMPATIBLE_AGENT_REASON;
  if (input.dockerModeRefusal) return describeNodeDockerModeRefusal(input.dockerModeRefusal);
  const capacity = resolveTrustedWorkspaceNodeCapacity(input.node);
  if (
    capacity.vcpuCount !== null &&
    input.requestedReservation.cpuMillis > cpuBudgetMillis(capacity.vcpuCount, input.policy)
  ) {
    return 'Host CPU share budget cannot satisfy the requested resources';
  }
  if (
    capacity.memoryMb !== null &&
    input.requestedReservation.memoryMb > usableMemoryMb(capacity.memoryMb, input.policy)
  ) {
    return 'Host memory cannot satisfy the requested resources after host reserve';
  }
  if (capacity.diskGb !== null && input.requestedReservation.diskMb > capacity.diskGb * 1024) {
    return 'Host disk cannot satisfy the requested resources';
  }
  if (!input.satisfiesTaskResources) {
    return 'Trusted host hardware does not satisfy the requested resources';
  }
  if (!input.authoritative) return OUTSIDE_POOL_REASON;
  return null;
}

function rejectedCandidateEvaluation(
  input: ReusableNodeCandidateInput,
  signals: PlacementHostSignals,
  reason: string
): ReusableNodeCandidateEvaluation {
  return {
    diagnosticHost: {
      signals,
      outcome: 'rejected',
      reasons: [reason],
      provider: input.node.cloudProvider,
      location: input.node.vmLocation,
      providerInstanceType: input.node.providerInstanceType,
    },
  };
}

function rankedNode(
  input: ReusableNodeCandidateInput,
  signals: PlacementHostSignals,
  selection: ReusableNodeSelection
): RankedReusableNode {
  return {
    id: input.node.id,
    vmLocation: input.node.vmLocation ?? '',
    capacityPlacementSnapshot: selection.capacityPlacementSnapshot,
    signals,
  };
}

function capacityCandidateEvaluation(
  input: ReusableNodeCandidateInput,
  signals: PlacementHostSignals,
  selection: ReusableNodeSelection
): ReusableNodeCandidateEvaluation {
  const metrics = parseWorkspaceAdmissionMetrics(input.node, input.policy);
  const capacity = evaluateWorkspaceReservationCapacity(
    input.node,
    input.usage,
    input.requestedReservation,
    input.policy,
    metrics
  );
  const diagnosticHost: PlacementHostDiagnosticInput = {
    signals,
    outcome: 'rejected',
    reasons: capacity.admitted ? ['Another eligible host ranked higher'] : capacity.reasons,
    provider: input.node.cloudProvider,
    location: input.node.vmLocation,
    providerInstanceType: input.node.providerInstanceType,
  };
  if (capacity.admitted)
    return { diagnosticHost, candidate: rankedNode(input, signals, selection) };
  return {
    diagnosticHost,
    rejection: { nodeId: input.node.id, reasons: capacity.reasons },
  };
}

export function evaluateReusableNodeCandidate(
  input: ReusableNodeCandidateInput
): ReusableNodeCandidateEvaluation {
  const signals = candidateSignals(input);
  const exclusion = reusableNodeExclusion(input);
  if (exclusion) return rejectedCandidateEvaluation(input, signals, exclusion);
  if (!input.selection) return rejectedCandidateEvaluation(input, signals, 'Host is not eligible');
  return capacityCandidateEvaluation(input, signals, input.selection);
}
