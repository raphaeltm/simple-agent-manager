/**
 * Types for the TaskRunner Durable Object.
 *
 * Extracted from task-runner.ts for modularity.
 */
import type {
  AgentEffort,
  CapacityPlacementSnapshot,
  CredentialProvider,
  CredentialSource,
  PlacementDecisionDiagnostics,
  ResolvedResourceReservation,
  ResourceRequirements,
  ResourceRequirementsSource,
  TaskAttachment,
  TaskExecutionStep,
  TaskMode,
  VMLocation,
  VMSize,
  WorkspaceProfile,
} from '@simple-agent-manager/shared';

import type { Env } from '../../env';
import type { TaskStartCapacityPoolSelection } from '../../services/placement-resolver';
import type { ProviderLimitRecoveryApproval } from '../../services/provider-limit-recovery-approval';
import type { ProjectEventWakeRecoveryGuard } from '../../services/session-recovery-authority';
import type { TaskRunnerStartGuard } from '../../services/task-runner-start-guard';

// TaskRunner uses the full Env type because it delegates to service functions
// (createNodeRecord, provisionNode, createWorkspaceOnNode, etc.) that expect
// the complete Worker Env interface. DOs receive the full env at runtime.

export interface StepResults {
  placementDiagnostics?: PlacementDecisionDiagnostics;
  nodeId: string | null;
  autoProvisioned: boolean;
  /** Proven pre-identity rejection awaiting crash-safe node/claim cleanup. */
  providerRejectedNodeId?: string | null;
  /** Exact warm-pool claim owned by this task until workspace activation or release. */
  claimedWarmNodeId?: string | null;
  workspaceId: string | null;
  chatSessionId: string | null;
  agentSessionId: string | null;
  agentStarted: boolean;
  /**
   * The workspace was sent to a live own machine. Read with the workspace row at each dispatch.
   * Absent in a run that was dispatched before this field existed: not an own machine then.
   */
  ownMachine?: boolean;
  /**
   * The agent was launched on a person's own machine as a first launch with nothing but SAM's
   * clone in the workspace (`handleAgentSession`). Written before the launch request; the failed
   * callback reads it back instead of trusting the machine's word (`own-machine-start-failure.ts`).
   */
  ownMachineFreshLaunch?: boolean;
  /** First restore RPC operation deadline plus one request window to retrieve its result. */
  snapshotRestoreDeadlineAt?: number | null;
  /**
   * Snapshot generation this run's restore committed. The wake's commit stamps the source
   * receipt of exactly this generation (`transitionToInProgress`); a successor capture would
   * have replaced the row's live generation by then.
   */
  restoredSnapshotGeneration?: string | null;
  /**
   * The restore brought back the snapshot's files (`snapshotRestore: 'restored'`). Only then
   * may the commit record the restore on the source's receipt and release the source: a
   * `degraded` restore can have left HOME or WIP behind. Unknown counts as incomplete.
   */
  snapshotRestoreComplete?: boolean;
  /** Opaque MCP token for agent platform awareness (stored in KV) */
  mcpToken: string | null;
  /** VM size actually provisioned for an auto-provisioned node. May be smaller
   *  than the requested size when size-fallback descended on capacity exhaustion. */
  provisionedVmSize: VMSize | null;
  /** Capacity pool/source/candidate audit snapshot selected for this run placement. */
  capacityPlacementSnapshot?: CapacityPlacementSnapshot | null;
  /**
   * Startup backlog observed on the node ranked for this run, when another admitted node was
   * available. The workspace reservation applies it only when `nodeId` still matches.
   */
  rankedStartupBacklog?: { nodeId: string; backlog: number } | null;
}

/** The workspace a chat slept in. A person's own machine still has its files. */
export interface SleptIn {
  workspaceId: string;
  nodeId: string | null;
}

export interface TaskRunConfig {
  vmSize: VMSize;
  vmLocation: VMLocation;
  /**
   * Whether `vmLocation` is the caller's explicit placement override rather than a pool or
   * project default. Explicit locality outranks startup backlog when ranking reusable hosts;
   * a default does not (`compareReusableHosts`). Absent on runs started before this field
   * existed, which keep the earlier order: location first.
   */
  explicitVmLocation?: boolean;
  branch: string;
  preferredNodeId: string | null;
  /** Node that must not be reused for this run, e.g. the source of a resource eviction. */
  excludedNodeId?: string | null;
  /**
   * The workspace this chat slept in, and its node. A person's own machine keeps the files of a
   * sleeping chat, so a wake goes there first and names the workspace whose files it wants. Any
   * other node restores the backup. Absent on runs that are not a wake.
   */
  sleptIn?: SleptIn | null;
  userName: string | null;
  userEmail: string | null;
  githubId: string | null;
  taskTitle: string;
  taskDescription: string | null;
  /** Archived transcript data, delivered through the system-origin context block. */
  historicalContext?: string | null;
  repository: string;
  installationId: string;
  outputBranch: string | null;
  /** Project's default branch (e.g. 'main'). Used to skip branch-exists check when cloning the default branch. */
  defaultBranch: string;
  projectDefaultVmSize: VMSize | null;
  /** Chat session ID created at task submit time (TDF-6: single session per task) */
  chatSessionId: string | null;
  /** Agent type to use (e.g., 'claude-code', 'openai-codex'). Falls back to DEFAULT_TASK_AGENT_TYPE env var. */
  agentType: string | null;
  /** Workspace provisioning profile. 'lightweight' skips devcontainer build for faster startup. */
  workspaceProfile: WorkspaceProfile | null;
  /** Devcontainer config name (subdirectory under .devcontainer/). Null = auto-discover default.
   * Only relevant when workspaceProfile is 'full' — ignored for 'lightweight'. */
  devcontainerConfigName: string | null;
  /** Cloud provider for auto-provisioned nodes. Null means system picks any available credential. */
  cloudProvider: CredentialProvider | null;
  /** Provider-native instance type/SKU selected from a compute pool. Null preserves legacy size mapping. */
  providerInstanceType?: string | null;
  providerInstanceBootDiskSizeGb?: number | null;
  providerInstanceImage?: string | null;
  providerInstanceArchitecture?: 'x86_64' | 'arm64' | null;
  /** Root-pinned credential attribution user for this task tree. */
  credentialAttributionUserId: string;
  /** Project scope when credentialAttributionSource is 'project'. */
  credentialAttributionProjectId: string | null;
  /** Root-pinned credential attribution source. */
  credentialAttributionSource: CredentialSource;
  /** Task execution mode. 'task' = push/PR/complete lifecycle. 'conversation' = human-controlled. */
  taskMode: TaskMode;
  /** Model override from agent profile (forwarded to VM agent). Null = use agent default. */
  model: string | null;
  /** Reasoning effort override from agent profile (forwarded to VM agent). Null = use agent default. */
  effort: AgentEffort | null;
  /** Permission mode override from agent profile (forwarded to VM agent). Null = use agent default. */
  permissionMode: string | null;
  /** OpenCode inference provider override ('opencode-zen', 'opencode-go', or 'custom'). Null = use agent default. */
  opencodeProvider: string | null;
  /** OpenCode base URL override for the 'custom' provider. Null = use agent default. */
  opencodeBaseUrl: string | null;
  /** System prompt text to append to the initial prompt (from agent profile). Null = no append. */
  systemPromptAppend: string | null;
  /** Agent profile ID — stored on workspace for GitHub CLI policy enforcement. */
  agentProfileHint: string | null;
  /** Saved skill identity; optional for runners persisted before skill propagation. */
  skillId?: string | null;
  /** File attachments uploaded to R2 before task submission. Null = no attachments. */
  attachments: TaskAttachment[] | null;
  /** Per-project scaling overrides. Null values mean "use platform default". */
  projectScaling?: {
    taskExecutionTimeoutMs?: number | null;
    nodeCpuThresholdPercent?: number | null;
    nodeMemoryThresholdPercent?: number | null;
    nodeCpuShareBudgetPercent?: number | null;
    nodeHostMemoryReserveMb?: number | null;
    nodeDiskPressureThresholdPercent?: number | null;
    nodeMetricsTtlMs?: number | null;
    nodeCpuScoreWeightPercent?: number | null;
    nodeMemoryScoreWeightPercent?: number | null;
    warmNodeTimeoutMs?: number | null;
  } | null;
  /** Raw resolved inputs retained for audit and provenance. */
  resourceRequirements?: ResourceRequirements | null;
  /** Immutable scheduler reservation used for node selection and final workspace placement. */
  resolvedReservation?: ResolvedResourceReservation | null;
  /** Effective one-pool placement selection for VM tasks. Null preserves legacy placement. */
  capacityPoolSelection?: TaskStartCapacityPoolSelection | null;
  /** Where the VM size came from in the precedence chain. */
  vmSizeSource?: ResourceRequirementsSource | 'explicit' | null;
  /** Existing sleeping chat whose R2 snapshot must be strictly restored instead of starting fresh. */
  resumeSnapshotChatSessionId?: string | null;
  /**
   * First prompt for a wake whose restore resumes the saved agent session, which never receives
   * `taskDescription`. Set only when nothing is queued for the agent (`startRecoveryTask`).
   */
  restoredSessionPrompt?: string | null;
  /** Resource-eviction identity that must remain current through replacement allocation. */
  evictionFence?: {
    workspaceId: string;
    nodeId: string;
    generation: string | null;
  } | null;
  /** Live source parent that revocably authorizes a snapshot-recovery TaskRunner. */
  recoverySourceTaskId?: string | null;
  /** Unique claim identity; distinguishes wake initialization from an earlier run. */
  recoveryAttemptId?: string | null;
  /** Failed/stopped predecessor whose workspace deletion must be confirmed before replacement. */
  retrySourceTaskId?: string | null;
  /** Optional durable lifecycle guard for reserved first-start submissions. */
  startGuard?: TaskRunnerStartGuard | null;
  /** Event wake batch/subscription identity that must still authorize guarded recovery. */
  projectEventWakeGuard?: ProjectEventWakeRecoveryGuard | null;
  /** Member whose continued write permission authorizes a scheduled wake. */
  recoveryRequiredProjectMemberId?: string | null;
  providerLimitRecoveryApproval?: ProviderLimitRecoveryApproval | null;
}

export interface TaskRunnerState {
  version: 1;
  taskId: string;
  projectId: string;
  userId: string;
  currentStep: TaskExecutionStep;
  stepResults: StepResults;
  config: TaskRunConfig;
  retryCount: number;
  /** Fresh boot replacement budget; independent of per-step transient retries. */
  bootReplacementCount?: number;
  bootRecovery?: { nodeId: string; reason: string; replace: boolean; terminated?: boolean } | null;
  workspaceReadyReceived: boolean;
  workspaceReadyStatus: 'running' | 'recovery' | 'error' | null;
  workspaceErrorMessage: string | null;
  /** Durable cleanup intent: resume failure cleanup, never replay provisioning. */
  wakeFailureMessage?: string;
  /** Explicit source restart revokes the evicted generation and its queued continuation. */
  wakeFailureEvictionGenerationRevoked?: boolean;
  createdAt: number;
  lastStepAt: number;
  /** Set when we started waiting for node provisioning — used for timeout detection */
  provisioningStartedAt: number | null;
  /** VM admission lease scope currently owned by this runner, if any. */
  admissionScopeKey?: string | null;
  /** Fencing token for the VM admission provisioning lease. */
  admissionLeaseToken?: number | null;
  /** Set when we started waiting for agent ready — used for timeout detection */
  agentReadyStartedAt: number | null;
  /** Set when this run or wake started waiting for a person's own machine to update itself. */
  machineUpdateWaitStartedAt?: number;
  /**
   * Consecutive final-reservation refusals in this run (`workspace-placement-rejection.ts`).
   * Reset on successful reservation or the single provisioned-node fallback. At the configured
   * cap, a run that has already used its fallback fails.
   */
  workspacePlacementRejections?: number;
  /** One fallback per execution: never re-adopt this capacity-rejected provisioned node. */
  rejectedAutoProvisionedNodeId?: string;
  /**
   * Final reservations refused only because the chosen node's startup backlog grew after it was
   * ranked (`workspace-placement-rejection.ts`), counted since this run's last successful
   * reservation. Capacity refusals neither add to nor reset it, and these refusals do not count
   * toward `workspacePlacementRejections`. At `operations.workspacePlacementBacklogConflictRetries`
   * the next reservation drops the backlog guard and keeps every capacity guard. Reset when a
   * reservation succeeds.
   */
  startupBacklogConflicts?: number;
  /** Set when we started trying to dispatch workspace creation to the VM agent */
  workspaceDispatchStartedAt: number | null;
  /** Number of VM-agent workspace dispatch attempts made by the dispatch step */
  workspaceDispatchAttempts: number;
  /** Last VM-agent workspace dispatch attempt time */
  workspaceDispatchLastAttemptAt: number | null;
  /** Last VM-agent workspace dispatch error, for admin/debug visibility */
  workspaceDispatchLastError: string | null;
  /** Set after VM-agent workspace dispatch acknowledgement is durably recorded */
  workspaceDispatchAckedAt: number | null;
  /** Last D1 execution step written — idempotent guard to skip redundant D1 writes */
  lastD1Step: TaskExecutionStep | null;
  /** Terminal — DO has completed or failed, no more alarms */
  completed: boolean;
}

export interface StartTaskInput {
  taskId: string;
  projectId: string;
  userId: string;
  config: TaskRunConfig;
  /**
   * Where the caller created this object and what start measurement to run. Diagnostic only and
   * not persisted: the runner never branches on it except to run the placement probe.
   */
  placement?: TaskRunnerPlacementProbeInput | null;
}

/** Placement facts the Worker knows when it creates a TaskRunner (`services/task-runner-placement.ts`). */
export interface TaskRunnerPlacementProbeInput {
  callerColo: string | null;
  locationHint: string | null;
  hintSource: string;
  probeSamples: number;
  probeTimeoutMs: number;
}

/**
 * Context object passed to extracted step handler functions.
 * Provides access to the DO's environment and storage without
 * requiring the functions to be class methods.
 */
export interface TaskRunnerContext {
  env: Env;
  ctx: DurableObjectState;
  /** Fail closed when a guarded snapshot recovery has lost its live source authority. */
  assertRecoveryAuthority: (state: TaskRunnerState) => Promise<void>;
  /** Advance to next step: persist state, reset retries, schedule alarm */
  advanceToStep: (state: TaskRunnerState, nextStep: TaskExecutionStep) => Promise<void>;
  /** Get configurable timeout/interval values */
  getAgentPollIntervalMs: () => number;
  getAgentReadyTimeoutMs: () => number;
  getAgentReadyFreshnessSkewMs: () => number;
  getWorkspaceDispatchTimeoutMs: () => number;
  getWorkspaceDispatchBaseDelayMs: () => number;
  getWorkspaceDispatchMaxDelayMs: () => number;
  getWorkspaceReadyTimeoutMs: () => number;
  getWorkspaceReadyPollIntervalMs: () => number;
  getProvisionPollIntervalMs: () => number;
  getProvisionTimeoutMs: () => number;
  /** Update D1 execution step */
  updateD1ExecutionStep: (taskId: string, step: TaskExecutionStep) => Promise<void>;
}
