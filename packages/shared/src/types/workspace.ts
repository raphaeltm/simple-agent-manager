import type { CredentialProvider } from './user';

// =============================================================================
// Workspace & Node Core Types
// =============================================================================
export type NodeStatus =
  | 'pending'
  | 'creating'
  | 'running'
  | 'recovery'
  | 'sleeping'
  | 'stopping'
  | 'stopped'
  /** Claimed by the node cleanup sweep or manual deletion while the VM is torn down. */
  | 'destroying'
  /** A deployment node whose last environment was deleted; moves to `deleted` or `error`. */
  | 'deleting'
  | 'deleted'
  | 'error';

export type NodeHealthStatus = 'healthy' | 'stale' | 'unhealthy';

export type WorkspaceStatus =
  | 'pending'
  | 'creating'
  | 'running'
  | 'recovery'
  | 'sleeping'
  | 'stopping'
  | 'stopped'
  | 'evicted'
  | 'deleted'
  | 'error';

export type VMSize = 'small' | 'medium' | 'large';

/**
 * Node role determines lifecycle behavior:
 * - 'workspace': Ephemeral task/dev node. Subject to warm-pool, cron sweep, max lifetime.
 * - 'deployment': Long-lived app-hosting node. Exempt from all ephemeral lifecycle machinery.
 */
export type NodeRole = 'workspace' | 'deployment';

/**
 * Node class — the ownership/lifecycle axis, orthogonal to `runtime` and `nodeRole`.
 * - 'managed' (default): SAM provisions and owns the machine's lifecycle (cloud VM or
 *   cf-container). Eligible for warm pooling, idle teardown, billing, and quota.
 * - 'user-owned': a machine the user already owns and enrolled (BYO). SAM never provisions,
 *   warms, or destroys it; it is excluded from vCPU-hour metering, $ cost, and MAX_NODES_PER_USER.
 *   `runtime` stays 'vm' (it handles transport); `nodeClass` handles lifecycle/billing — do NOT conflate.
 */
export type NodeClass = 'managed' | 'user-owned';

/**
 * Node transport — how the control plane and browser reach the node's vm-agent.
 * - 'vm-public-dns' (deprecated; legacy managed VMs, `VM_AGENT_TRANSPORT=vm-public-dns`, and
 *   installations whose token cannot create tunnels): proxied A record → public IP, Origin CA TLS.
 * - 'cloudflare-tunnel' (default for new managed cloud VMs): proxied CNAME → {tunnelUUID}.cfargotunnel.com; cloudflared is the sole
 *   ingress and vm-agent serves plain HTTP on loopback. Tunnel presence ⇒ skip A-record backfill.
 * Null for nodes (e.g. cf-container) where transport is implicit.
 */
export type NodeTransport = 'vm-public-dns' | 'cloudflare-tunnel' | 'reverse-tunnel';

/** Runtime type guard for {@link NodeClass}. Unknown/legacy values are treated as not user-owned. */
export function isNodeClass(value: unknown): value is NodeClass {
  return value === 'managed' || value === 'user-owned';
}

/**
 * Node statuses after which a node no longer accrues compute time. For these the node's end time
 * is its `updated_at` (`getNodeEndedAt`, apps/api `node-usage-calculation.ts`). One list for
 * metering, quotas and Admin Health & cost.
 */
export const NODE_BILLING_ENDED_STATUSES = ['destroyed', 'destroying', 'deleted', 'error'] as const;

/** True only for enrolled BYO machines. Any unknown/absent value is treated as managed (safe default). */
export function isUserOwnedNodeClass(value: unknown): boolean {
  return value === 'user-owned';
}

/**
 * VM location identifier. Widened to string to support all providers:
 * - Hetzner: 'fsn1', 'nbg1', 'hel1', 'ash', 'hil'
 * - Scaleway: 'fr-par-1', 'nl-ams-1', 'pl-waw-1', etc.
 */
export type VMLocation = string;

/**
 * Workspace provisioning profile.
 * - 'full': Standard devcontainer build (project's .devcontainer config)
 * - 'lightweight': Skip devcontainer build, use minimal base image with git clone.
 *   Much faster startup (~20s vs ~2min) but no project-specific tooling.
 */
export type WorkspaceProfile = 'full' | 'lightweight';

export interface Node {
  id: string;
  userId: string;
  name: string;
  status: NodeStatus;
  healthStatus?: NodeHealthStatus;
  vmSize: VMSize;
  vmLocation: VMLocation;
  providerInstanceType?: string | null;
  providerInstanceVcpuCount?: number | null;
  providerInstanceMemoryMb?: number | null;
  providerInstanceDiskGb?: number | null;
  providerInstanceBootDiskSizeGb?: number | null;
  providerInstanceImage?: string | null;
  providerInstanceArchitecture?: string | null;
  observedProviderInstanceType?: string | null;
  observedProviderInstanceVcpuCount?: number | null;
  observedProviderInstanceMemoryMb?: number | null;
  observedProviderInstanceDiskGb?: number | null;
  observedHardwareJson?: string | null;
  observedHardwareSource?: string | null;
  providerInstancePriceDisplay?: string | null;
  providerInstancePriceCurrency?: string | null;
  providerInstancePriceMonthlyCents?: number | null;
  providerInstancePriceHourlyMicros?: number | null;
  nodeRole: NodeRole;
  providerInstanceId: string | null;
  ipAddress: string | null;
  lastHeartbeatAt: string | null;
  heartbeatStaleAfterSeconds?: number;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One workspace container's memory from the node heartbeat (container mode only). */
export interface NodeWorkspaceMemoryMetric {
  workspaceId: string;
  memoryUsageBytes: number;
  memoryLimitBytes?: number;
  memoryPercent?: number;
  containerId?: string;
  containerName?: string;
  collectedAt?: string;
}

/** Lightweight metrics from node heartbeat (stored in D1) */
export interface NodeMetrics {
  cpuLoadAvg1?: number;
  memoryPercent?: number;
  diskPercent?: number;
  /** A person's own machine: how many sleeping chats left their files on it, and their size. */
  keptChats?: number;
  keptBytes?: number;
  /** Live per-workspace memory; refreshed by each heartbeat, no history kept. */
  workspaceMemory?: NodeWorkspaceMemoryMetric[];
}

export interface NodeResponse {
  cleanupBlockedSince?: string | null;
  cleanupBlockedReason?: string | null;
  id: string;
  name: string;
  status: NodeStatus;
  healthStatus?: NodeHealthStatus;
  cloudProvider?: CredentialProvider | null;
  vmSize: VMSize;
  vmLocation: VMLocation;
  providerInstanceType?: string | null;
  providerInstanceVcpuCount?: number | null;
  providerInstanceMemoryMb?: number | null;
  providerInstanceDiskGb?: number | null;
  providerInstanceBootDiskSizeGb?: number | null;
  providerInstanceImage?: string | null;
  providerInstanceArchitecture?: string | null;
  observedProviderInstanceType?: string | null;
  observedProviderInstanceVcpuCount?: number | null;
  observedProviderInstanceMemoryMb?: number | null;
  observedProviderInstanceDiskGb?: number | null;
  observedHardwareJson?: string | null;
  observedHardwareSource?: string | null;
  providerInstancePriceDisplay?: string | null;
  providerInstancePriceCurrency?: string | null;
  providerInstancePriceMonthlyCents?: number | null;
  providerInstancePriceHourlyMicros?: number | null;
  nodeRole: NodeRole;
  /**
   * Ownership/lifecycle class. Optional for backward compatibility; the API always populates it.
   * Absent ⇒ treat as 'managed'.
   */
  nodeClass?: NodeClass;
  /** Reachability transport. Null/absent for implicit-transport nodes (e.g. cf-container). */
  transport?: NodeTransport | null;
  /** Cloudflare Tunnel display name for user-owned tunnel nodes; null otherwise. */
  tunnelName?: string | null;
  ipAddress: string | null;
  lastHeartbeatAt: string | null;
  heartbeatStaleAfterSeconds?: number;
  lastMetrics?: NodeMetrics | null;
  deploymentEnvironments?: Array<{
    id: string;
    projectId: string;
    name: string;
  }>;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Full system info from on-demand VM Agent endpoint */
export interface NodeSystemInfo {
  /** Management-only Unix-second timestamps; absent on older agents, never default to zero. */
  callbackCredential?: {
    issuedAt?: number;
    expiresAt?: number;
    persistedIssuedAt?: number;
  };
  /** Uncached process-local publish command attempts; absent on older agents. */
  publishExecution?: {
    processIncarnation: string;
    composeBuildAttempts: number;
    dockerSaveAttempts: number;
  };
  cpu: {
    loadAvg1: number;
    loadAvg5: number;
    loadAvg15: number;
    numCpu: number;
  };
  memory: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usedPercent: number;
  };
  disk: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usedPercent: number;
    mountPath: string;
  };
  network: {
    interface: string;
    rxBytes: number;
    txBytes: number;
  };
  uptime: {
    seconds: number;
    humanFormat: string;
  };
  docker: {
    version: string;
    containers: number;
    containerList: ContainerInfo[];
    error?: string | null;
  };
  software: {
    goVersion: string;
    nodeVersion: string;
    dockerVersion: string;
    devcontainerCliVersion: string;
  };
  agent: {
    version: string;
    buildDate: string;
    goRuntime: string;
    goroutines: number;
    heapBytes: number;
    /** VM agent's total CPU time since it started; absent from agents released before it. */
    cpuSeconds?: number;
    /** VM agent's resident memory now; absent from agents released before it. */
    rssBytes?: number;
  };
}

export interface CreateNodeRequest {
  name: string;
  vmSize?: VMSize;
  vmLocation?: VMLocation;
  provider?: CredentialProvider;
  providerInstanceType?: string;
  nativeOffering?: string;
  bootDiskSizeGb?: number;
  image?: string;
  architecture?: 'x86_64' | 'arm64';
}

export interface Workspace {
  id: string;
  nodeId?: string;
  userId: string;
  projectId?: string | null;
  installationId: string | null;
  name: string;
  displayName?: string;
  repository: string;
  branch: string;
  status: WorkspaceStatus;
  vmSize: VMSize;
  vmLocation: VMLocation;
  hetznerServerId: string | null;
  vmIp: string | null;
  dnsRecordId: string | null;
  lastActivityAt: string | null;
  portsPublicEnabled?: boolean;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Boot log entry for workspace provisioning/bootstrap progress */
export interface BootLogEntry {
  step: string;
  status: 'started' | 'completed' | 'failed';
  message: string;
  detail?: string;
  timestamp: string;
}

/** API response (includes computed URL) */
export interface WorkspaceResponse {
  /** Safe current host hardware; never includes credentials or allocation authority. */
  hardware?: Pick<
    NodeResponse,
    | 'cloudProvider'
    | 'nodeClass'
    | 'vmSize'
    | 'providerInstanceType'
    | 'providerInstanceVcpuCount'
    | 'providerInstanceMemoryMb'
    | 'providerInstanceDiskGb'
    | 'providerInstanceBootDiskSizeGb'
    | 'providerInstanceArchitecture'
    | 'observedProviderInstanceType'
    | 'observedProviderInstanceVcpuCount'
    | 'observedProviderInstanceMemoryMb'
    | 'observedProviderInstanceDiskGb'
  >;
  id: string;
  nodeId?: string;
  projectId?: string | null;
  name: string;
  displayName?: string;
  repository: string;
  branch: string;
  status: WorkspaceStatus;
  vmSize: VMSize;
  vmLocation: VMLocation;
  providerInstanceType?: string | null;
  providerInstanceBootDiskSizeGb?: number | null;
  providerInstanceImage?: string | null;
  providerInstanceArchitecture?: string | null;
  resourceRequirementsJson?: string | null;
  resolvedReservationJson?: string | null;
  placementExplanationJson?: string | null;
  workspaceProfile?: WorkspaceProfile | null;
  /** Selected devcontainer config name (subdirectory under .devcontainer/). null = auto-discover default. */
  devcontainerConfigName?: string | null;
  vmIp: string | null;
  lastActivityAt: string | null;
  /** When true, forwarded workspace ports are reachable without per-port browser tokens. */
  portsPublicEnabled?: boolean;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  url?: string;
  bootLogs?: BootLogEntry[];
  /** Linked project chat session ID (DO-managed) — present when workspace was created via project chat. */
  chatSessionId?: string | null;
}

export interface CreateWorkspaceRequest {
  name: string;
  projectId: string;
  nodeId?: string;
  repository?: string;
  branch?: string;
  vmSize?: VMSize;
  vmLocation?: VMLocation;
  installationId?: string;
  provider?: CredentialProvider;
  providerInstanceType?: string;
  nativeOffering?: string;
  bootDiskSizeGb?: number;
  image?: string;
  architecture?: 'x86_64' | 'arm64';
  resourceRequirements?: {
    minVcpu?: number;
    minMemoryGb?: number;
    minDiskGb?: number;
    exclusiveNode?: boolean;
  };
  /** Devcontainer config name (subdirectory under .devcontainer/). null/undefined = auto-discover default. */
  devcontainerConfigName?: string | null;
}

export interface UpdateWorkspaceRequest {
  displayName: string;
}

export type EventLevel = 'info' | 'warn' | 'error';

export interface Event {
  id: string;
  nodeId?: string | null;
  workspaceId?: string | null;
  level: EventLevel;
  type: string;
  message: string;
  detail?: Record<string, unknown> | null;
  createdAt: string;
}

/** A port detected listening inside a workspace container. */
export interface DetectedPort {
  port: number;
  address: string;
  label: string;
  url: string;
  detectedAt: string;
}

export type WorkspacePortsState =
  'ready' | 'not_ready' | 'sleeping' | 'stopped' | 'evicted' | 'deleted' | 'gone' | 'error';

/** Response from GET /workspaces/{id}/ports on the VM agent. */
export interface PortsResponse {
  ports: DetectedPort[];
  /**
   * Optional readiness/lifecycle state. Older VM agents omit this field; clients
   * treat an omitted state as `ready` for backwards compatibility.
   */
  state?: WorkspacePortsState;
  /** Workspace lifecycle status observed by the control plane, when known. */
  workspaceStatus?: WorkspaceStatus | null;
  /** Whether polling may later succeed without an external lifecycle transition. */
  retryable?: boolean;
  /** Human-readable diagnostic for expected non-ready states. */
  message?: string;
  /** Endpoint-specific diagnostics; intentionally untyped across runtimes. */
  diagnostics?: Record<string, unknown>;
}

// =============================================================================
// Browser Sidecar (Neko)
// =============================================================================
// Bootstrap Token (Secure Credential Delivery)
// =============================================================================

/** Internal: Bootstrap token data stored in KV */
export interface BootstrapTokenData {
  workspaceId: string;
  encryptedHetznerToken: string;
  hetznerTokenIv: string;
  /** @deprecated Use encryptedCallbackToken + callbackTokenIv instead. Kept for backward compat with in-flight tokens. */
  callbackToken?: string;
  /** AES-GCM encrypted callback JWT stored in KV. */
  encryptedCallbackToken?: string | null;
  /** IV for encryptedCallbackToken. */
  callbackTokenIv?: string | null;
  encryptedGithubToken: string | null;
  githubTokenIv: string | null;
  gitUserName?: string | null;
  gitUserEmail?: string | null;
  githubId?: string | null;
  createdAt: string;
}

/** API response when VM redeems bootstrap token */
export interface BootstrapResponse {
  workspaceId: string;
  hetznerToken: string;
  callbackToken: string;
  githubToken: string | null;
  gitUserName?: string | null;
  gitUserEmail?: string | null;
  githubId?: string | null;
  controlPlaneUrl: string;
}

export interface WorkspaceRuntimeEnvVar {
  key: string;
  value: string;
  isSecret: boolean;
}

export interface WorkspaceRuntimeFile {
  path: string;
  content: string;
  isSecret: boolean;
}

export interface WorkspaceRuntimeAssetsResponse {
  /** Advertises project audit support. Absent outside projects and on older control planes. */
  networkAudit?: boolean;
  networkAuditMaxRows?: number;
  workspaceId: string;
  envVars: WorkspaceRuntimeEnvVar[];
  files: WorkspaceRuntimeFile[];
}

// =============================================================================
// Node Observability — Log Types
// =============================================================================

/** Log entry from any source on the node */
export interface NodeLogEntry {
  timestamp: string; // ISO 8601
  level: NodeLogLevel;
  source: string; // e.g., "agent", "docker:ws-abc", "cloud-init"
  message: string;
  metadata?: Record<string, unknown>;
}

/** Log source filter values */
export type NodeLogSource = 'all' | 'agent' | 'cloud-init' | 'docker' | 'systemd';

/** Log level filter values */
export type NodeLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Parameters for log retrieval */
export interface NodeLogFilter {
  source?: NodeLogSource;
  level?: NodeLogLevel;
  container?: string;
  since?: string;
  until?: string;
  search?: string;
  cursor?: string;
  limit?: number;
}

/** Response from log retrieval endpoint */
export interface NodeLogResponse {
  entries: NodeLogEntry[];
  nextCursor?: string | null;
  hasMore: boolean;
}

export interface NodeContainerLogTarget {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
}

export interface NodeContainerListResponse {
  containers: NodeContainerLogTarget[];
  nodeId?: string | null;
  unavailableReason?: string;
}

// =============================================================================
// Node Observability — Container Types
// =============================================================================

/** Machine-readable container state */
export type ContainerState =
  'running' | 'exited' | 'paused' | 'created' | 'restarting' | 'removing' | 'dead';

/** Container info with full state and metrics */
export interface ContainerInfo {
  id: string;
  name: string;
  image: string;
  status: string; // Human-readable (e.g., "Up 2 hours")
  state: ContainerState; // Machine-readable enum
  cpuPercent: number;
  memUsage: string;
  memPercent: number;
  createdAt: string;
}

// =============================================================================
// Node Lifecycle (Warm Node Pooling)
// =============================================================================

export type NodeLifecycleStatus = 'active' | 'warm' | 'destroying';

export interface NodeLifecycleState {
  nodeId: string;
  status: NodeLifecycleStatus;
  warmSince: string | null;
  claimedByTask: string | null;
}
