package config

import (
	"github.com/workspace/vm-agent/internal/callbackretry"
	"time"
)

// Config holds all configuration values for the VM Agent.
type Config struct {
	RuntimeAssetsRetry            RuntimeAssetsRetryConfig // RUNTIME_ASSETS_* bounded read retries
	AgentCredentialRetry          callbackretry.Config
	AgentCredentialRequestTimeout time.Duration

	// Node role: "workspace" (default), "deployment", or "standalone"
	Role string

	// Server settings
	Port int
	Host string
	// Socket replaces Host:Port by a unix socket at this path (env: VM_AGENT_SOCKET). On a Mac that a
	// person added, every chat shares one loopback: another chat could take a port while this agent
	// restarts, and the git helper would hand its bearer to it. A socket in the chat's own closed
	// folder cannot be taken, and the listener refuses every other user (server/local_socket.go).
	Socket         string
	AllowedOrigins []string
	// Tunnel is the loopback ingress listener for Cloudflare Tunnel nodes (disabled by default).
	Tunnel TunnelConfig
	// Docker says which Docker daemon this node's workspaces run on (root's by default).
	Docker DockerConfig

	// Control plane settings
	ControlPlaneURL string
	// NodeControlPlaneURL receives the calls that present the node's own callback token
	// (ready, heartbeats, errors, workspace token renewal). It is ControlPlaneURL except in a
	// workspace slot on a registered machine, where it is the machine supervisor's broker:
	// the slot then never holds the node token (internal/machine/broker.go).
	NodeControlPlaneURL string
	// ResumeSessionsOnStart keeps what a chat needs on disk and resumes it when the agent starts.
	// Set where a workspace's disk outlives its agent: a slot on someone's own machine.
	ResumeSessionsOnStart bool
	// WorkspaceFilesKept is set when this workspace took over the files of the chat's last one. They
	// are newer and more complete than the backup, so a wake must not unpack that over them.
	WorkspaceFilesKept bool
	// ChatProcessLimit is the chat's process limit as the machine service passed it
	// (SAM_CHAT_PROCESS_LIMIT, childenv.ChatProcessLimitEnv). It is read on a person's own Mac only,
	// where an empty or bad value means the default (main.limitChatProcesses).
	ChatProcessLimit string
	JWKSEndpoint     string
	// GitCredentialHelperPath is where standalone mode installs its git credential helper.
	// Several slots share one machine, so each has its own.
	GitCredentialHelperPath string

	// JWT settings
	JWTAudience string
	JWTIssuer   string

	// Workspace settings
	WorkspaceDeletionTombstoneRetention time.Duration
	WorkspaceDeletionBatchSize          int
	WorkspaceDeletionAttemptTimeout     time.Duration
	WorkspaceDeletionRetryInterval      time.Duration
	NodeRuntimeIncarnationID            string
	NodeUserID                          string
	NodeID                              string
	WorkspaceID                         string
	CallbackToken                       string
	CallbackTokenFile                   string
	NodeCallbackRepairBodyBytes         int
	NodeCallbackRepairMinInterval       time.Duration
	BootstrapToken                      string
	Repository                          string
	Branch                              string
	BaseBranch                          string
	RepoProvider                        string
	CloneURL                            string
	RepositoryHost                      string
	InternalGitURL                      string
	RepositoryPath                      string
	WorkspaceDir                        string
	BootstrapStatePath                  string
	BootstrapMaxWait                    time.Duration
	BootstrapTimeout                    time.Duration // Overall bootstrap timeout including devcontainer build

	// VM-agent lifecycle/provisioning settings - configurable per constitution principle XI
	GracefulShutdownTimeout   time.Duration // Max time to wait for HTTP shutdown after SIGTERM (env: GRACEFUL_SHUTDOWN_TIMEOUT, default: 30s)
	SelfRestartDelay          time.Duration // Delay before an approved self-restart signals SIGTERM (env: VM_AGENT_SELF_RESTART_DELAY, default: 2s)
	SystemProvisioningTimeout time.Duration // Max time for workspace host provisioning (env: SYSTEM_PROVISIONING_TIMEOUT, default: 15m)
	CFIPFetchTimeout          time.Duration // Timeout for Cloudflare IP range fetches during firewall setup (env: CF_IP_FETCH_TIMEOUT, default: 10s)
	BootLogHTTPTimeout        time.Duration // Timeout for boot-log callbacks (env: BOOT_LOG_HTTP_TIMEOUT, default: 10s)
	JWKSFetchTimeout          time.Duration // Timeout for startup JWKS fetches (env: JWKS_FETCH_TIMEOUT, default: 10s)

	// StandaloneCloneFilter is the resolved git partial-clone filter for
	// workspace clones; VM workspaces use it only for the hosts in
	// gitrepo.CloneFilterSpeedsUp. Empty means "full clone".
	// See DefaultStandaloneCloneFilter and env STANDALONE_CLONE_FILTER.
	StandaloneCloneFilter string

	// Session settings
	SessionTTL                                 time.Duration
	SessionCleanupInterval                     time.Duration
	SessionMaxCount                            int
	SessionSnapshotOperationTimeout            time.Duration // Overall background/final snapshot deadline (env: SESSION_SNAPSHOT_OPERATION_TIMEOUT, default: 15m)
	SessionSnapshotHomeRetryTimeout            time.Duration // Extra time after required HOME first changes (env: SESSION_SNAPSHOT_HOME_RETRY_TIMEOUT, default: 2m)
	SessionSnapshotHomeRetryInterval           time.Duration // Quiet wait between required HOME retries (env: SESSION_SNAPSHOT_HOME_RETRY_INTERVAL, default: 250ms)
	SessionSnapshotProgressReportInterval      time.Duration // Min interval between snapshot progress callbacks (env: SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL, default: 15s)
	SessionSnapshotProgressReportTimeout       time.Duration // Timeout for each snapshot progress callback (env: SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT, default: 5s)
	SessionSnapshotUploadResponseHeaderTimeout time.Duration // Wait for response headers after a snapshot artifact PUT body or a devcontainer image transfer (env: SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT, default: 2m)
	CookieName                                 string
	CookieSecure                               bool

	// Node health reporter interval
	HeartbeatInterval     time.Duration
	NodeCallbackRetryMax  time.Duration
	NodeReadyRetryInitial time.Duration
	NodeReadyMaxAttempts  int

	// HTTP server timeouts
	HTTPReadTimeout     time.Duration
	HTTPWriteTimeout    time.Duration
	HTTPIdleTimeout     time.Duration
	HTTPCallbackTimeout time.Duration // timeout for outbound HTTP callbacks to the control plane

	// WebSocket settings
	WSReadBufferSize  int
	WSWriteBufferSize int

	// ACP settings - configurable per constitution principle XI
	CodexRuntimeInstallTimeout        time.Duration // CODEX_RUNTIME_INSTALL_TIMEOUT, default 5m
	GitHubCLIInstallTimeout           time.Duration // GH_CLI_INSTALL_TIMEOUT, default 5m: one background GitHub CLI install attempt
	CodexRuntimeInstallKillGrace      time.Duration // CODEX_RUNTIME_INSTALL_KILL_GRACE, default 5s
	AgentCopyDir                      string        // AGENT_COPY_DIR, default /var/lib/vm-agent/agent-copies
	AgentCopyPrepareTimeout           time.Duration // AGENT_COPY_PREPARE_TIMEOUT, default 10m
	AgentCopyInstallTimeout           time.Duration // AGENT_COPY_INSTALL_TIMEOUT, default 2m
	AgentCopyMinFreeBytes             int64         // AGENT_COPY_MIN_FREE_BYTES, default 5 GiB
	ACPInitTimeoutMs                  int           // Fallback timeout for all ACP init phases (default: 30000ms)
	ACPInitializeTimeoutMs            int           // Per-phase timeout for Initialize RPC; 0 = use ACPInitTimeoutMs (default: 0)
	ACPNewSessionTimeoutMs            int           // Per-phase timeout for NewSession RPC; 0 = use ACPInitTimeoutMs (default: 0)
	ACPLoadSessionTimeoutMs           int           // Per-phase timeout for LoadSession RPC; 0 = use ACPInitTimeoutMs (default: 0)
	ACPReconnectDelayMs               int
	ACPReconnectTimeoutMs             int
	ACPMaxRestartAttempts             int
	ACPMessageBufferSize              int           // Max buffered messages per SessionHost for late-join replay
	ACPViewerSendBuffer               int           // Per-viewer send channel buffer size
	ACPStderrBufferBytes              int           // Max agent stderr bytes retained for crash reports
	ACPPingInterval                   time.Duration // WebSocket ping interval (default: 30s)
	ACPPongTimeout                    time.Duration // WebSocket pong deadline after ping (default: 10s)
	ACPPromptTimeout                  time.Duration // Max prompt runtime; 0 = no timeout (default: 0). Only for unmanaged workspace sessions; task prompts use control-plane liveness and absolute ceilings.
	ACPPromptCancelGrace              time.Duration // Wait for a cancelled prompt to settle before finishing it cancelled and restarting the agent (default: 5s)
	ACPSteerTimeout                   time.Duration // Bound on one live-steering request to the agent adapter (default: 20s)
	ACPPromptRetryMaxRetries          int           // Retryable transient provider prompt errors after initial attempt (default: 2)
	ACPPromptRetryInitial             time.Duration // Initial backoff for transient provider prompt retries (default: 15s)
	ACPPromptRetryMax                 time.Duration // Max backoff for transient provider prompt retries (default: 2m)
	ACPRecoveryWatchdog               time.Duration // Max crash recovery duration before terminal error (default: 2m)
	ACPEvictionParkTimeout            time.Duration // Max time an eviction owns an agent exit before crash handling resumes (default: 15m)
	ACPRestartDecayWindow             time.Duration // Quiet period before restartCount decays (default: 5m)
	ACPIdleSuspendTimeout             time.Duration // Auto-suspend after this idle duration with no viewers (default: 30m, 0=disabled)
	ACPNotifSerializeTimeout          time.Duration // Max wait for previous notification processing before delivering next (default: 5s)
	ACPHeartbeatInterval              time.Duration // Interval for direct ACP session heartbeats to control plane (default: 60s, env: ACP_HEARTBEAT_INTERVAL)
	ACPActivityRereportInterval       time.Duration // Re-report prompting while a prompt is active (default: 60s, env: ACTIVITY_REREPORT_INTERVAL)
	ACPHarnessActivityReportDebounce  time.Duration // Debounce high-frequency harness activity reports (default: 750ms, env: ACP_HARNESS_ACTIVITY_REPORT_DEBOUNCE)
	ClaudeHarnessLifecycleMaxBytes    int           // Max bytes per harness lifecycle notification (default: 65536, env: CLAUDE_HARNESS_LIFECYCLE_MAX_BYTES)
	ClaudeHarnessLifecycleMaxTasks    int           // Max tracked background tasks per snapshot (default: 256, env: CLAUDE_HARNESS_LIFECYCLE_MAX_TASKS)
	ClaudeHarnessLifecycleMaxIDBytes  int           // Max identifier length in a lifecycle notification (default: 256, env: CLAUDE_HARNESS_LIFECYCLE_MAX_ID_BYTES)
	ACPTerminalActivityReportAttempts int           // Retry attempts for terminal activity reports (default: 5, env: ACTIVITY_TERMINAL_REPORT_ATTEMPTS)
	ACPTerminalActivityReportBackoff  time.Duration // Retry backoff for terminal activity reports (default: 1s, env: ACTIVITY_TERMINAL_REPORT_BACKOFF)
	ACPCredentialSyncTimeout          time.Duration // Timeout for auth-file sync-back during shutdown (default: 10s, env: ACP_CREDENTIAL_SYNC_TIMEOUT)
	ACPRestartAttemptTimeout          time.Duration // Bounds one process-monitor agent restart attempt (default: 5m, env: ACP_RESTART_ATTEMPT_TIMEOUT)
	ACPActivityReportTimeout          time.Duration // Timeout for each ACP activity callback attempt (default: 10s, env: ACP_ACTIVITY_REPORT_TIMEOUT)
	ACPUsageProbeTimeout              time.Duration // Timeout for one post-turn provider usage probe (default: 10s, env: ACP_USAGE_PROBE_TIMEOUT)
	OpenCodeGoUsageURL                string        // OpenCode Go usage endpoint probed after each turn (default: https://opencode.ai/zen/go/v1/usage, env: OPENCODE_GO_USAGE_URL)
	ACPCheckpointPreemptGrace         time.Duration // Graceful cancel/close wait before force fallback (default: 30s, env: ACP_CHECKPOINT_PREEMPT_GRACE)
	ACPCheckpointPreemptMaxGrace      time.Duration // Maximum caller-selected grace (default: 2m, env: ACP_CHECKPOINT_PREEMPT_MAX_GRACE)
	ACPCheckpointRolloverTimeout      time.Duration // Full strict rollover operation deadline (default: 2m, env: ACP_CHECKPOINT_ROLLOVER_TIMEOUT)

	// Event log settings - configurable per constitution principle XI
	MaxNodeEvents      int // Max node-level events retained in memory (default: 500)
	MaxWorkspaceEvents int // Max workspace-level events retained in memory (default: 500)

	// Container settings - exec into devcontainer instead of host shell
	ContainerMode       bool
	ContainerUser       string
	ContainerWorkDir    string
	ContainerLabelKey   string
	ContainerLabelValue string
	ContainerCacheTTL   time.Duration

	// Devcontainer features to inject via --additional-features on devcontainer up.
	// JSON string matching the "features" section of devcontainer.json.
	// Configurable per constitution principle XI.
	AdditionalFeatures string

	// Default devcontainer settings for repos without a devcontainer config.
	// Configurable per constitution principle XI.
	DefaultDevcontainerImage      string // Container image for the default config
	DefaultDevcontainerConfigPath string // Path to write the generated default config
	DefaultDevcontainerRemoteUser string // remoteUser for the default config (empty = omit, let image default)

	// Devcontainer build timeout — prevents indefinite hangs when apt/network fails.
	// Configurable per constitution principle XI.
	DevcontainerBuildTimeout time.Duration // Max time for a single devcontainer up call (env: DEVCONTAINER_BUILD_TIMEOUT, default: 15m)

	// WorkspaceBuildQueueDepth limits concurrent devcontainer builds on this VM.
	// Lightweight setups build no image and do not take a slot.
	// Configurable per constitution principle XI.
	WorkspaceBuildQueueDepth int // Concurrent build slots (env: WORKSPACE_BUILD_QUEUE_DEPTH, default: 1)

	// Devcontainer cache settings — built devcontainer images kept in the control plane's R2 bucket.
	// Configurable per constitution principle XI.
	DevcontainerCacheEnabled         bool          // Reuse built devcontainer images (env: DEVCONTAINER_CACHE_ENABLED, default: false)
	DevcontainerCacheDir             string        // Scratch directory for image archives (env: DEVCONTAINER_CACHE_DIR, default: /var/lib/vm-agent/devcontainer-cache)
	DevcontainerCacheDownloadTimeout time.Duration // Max time to fetch a stored image before building without it (env: DEVCONTAINER_CACHE_DOWNLOAD_TIMEOUT, default: 3m)
	DevcontainerCachePushTimeout     time.Duration // Max time to export and store an image in the background (env: DEVCONTAINER_CACHE_PUSH_TIMEOUT, default: 10m)
	DevcontainerCacheMinFreeBytes    int64         // Disk space the cache leaves free (env: DEVCONTAINER_CACHE_MIN_FREE_BYTES, default: 2 GiB)

	// Cloud provider — used for provider-specific optimizations (apt mirrors, etc.)
	Provider string // Cloud provider name (env: PROVIDER, e.g. "hetzner", "scaleway", "gcp")

	// Project linkage — set via cloud-init when the workspace belongs to a project.
	// If ProjectID is empty, the message reporter is disabled (no-op).
	ProjectID     string // Linked project ID (env: PROJECT_ID)
	ChatSessionID string // Chat session created during workspace provisioning (env: CHAT_SESSION_ID)
	TaskID        string // Task ID for task-driven workspaces (env: TASK_ID)
	TaskMode      string // Task execution mode: "task" or "conversation" (env: TASK_MODE, default: "task")

	// Persistence settings - configurable per constitution principle XI
	PersistenceDBPath string        // SQLite database path for session state persistence
	EventStoreDBPath  string        // SQLite database path for persistent event logs
	MetricsDBPath     string        // SQLite database path for resource metrics snapshots
	MetricsInterval   time.Duration // Resource metrics collection interval (default: 1m)

	// Active resource monitoring settings - configurable per constitution principle XI
	ResourceEventBufferSize          int                  // Bounded pressure event queue capacity (env: DEFAULT_RESOURCE_EVENT_BUFFER_SIZE, default: 64)
	PSIPollInterval                  time.Duration        // PSI memory pressure polling interval (env: DEFAULT_PSI_POLL_INTERVAL_SECONDS, default: 10s)
	ContainerStatsInterval           time.Duration        // Docker stats polling interval (env: DEFAULT_CONTAINER_STATS_INTERVAL_SECONDS, default: 30s)
	PSIMemorySomeWarningThreshold    float64              // some memory PSI warning threshold (env: DEFAULT_PSI_MEMORY_SOME_WARNING_THRESHOLD, default: 25.0)
	PSIMemorySomeCriticalThreshold   float64              // some memory PSI critical threshold (env: DEFAULT_PSI_MEMORY_SOME_CRITICAL_THRESHOLD, default: 50.0)
	PSIMemoryFullWarningThreshold    float64              // full memory PSI warning threshold (env: DEFAULT_PSI_MEMORY_FULL_WARNING_THRESHOLD, default: 10.0)
	PSIMemoryFullCriticalThreshold   float64              // full memory PSI critical threshold (env: DEFAULT_PSI_MEMORY_FULL_CRITICAL_THRESHOLD, default: 25.0)
	EvictionDebounceWindow           time.Duration        // Duplicate eviction debounce window (env: DEFAULT_EVICTION_DEBOUNCE_SECONDS, default: 30s)
	EvictionSnapshotTimeout          time.Duration        // Pre-stop eviction snapshot deadline (env: DEFAULT_EVICTION_SNAPSHOT_TIMEOUT_SECONDS, default: 120s)
	EvictionDockerStopTimeout        time.Duration        // Graceful docker stop timeout for evictions (env: DEFAULT_EVICTION_DOCKER_STOP_TIMEOUT_SECONDS, default: 10s)
	EvictionCallbackRetryMaxInterval time.Duration        // Durable callback retry backoff cap (env: DEFAULT_EVICTION_CALLBACK_RETRY_MAX_SECONDS, default: 300s)
	EvictionResolveTimeout           time.Duration        // Docker label resolution timeout for evictions (env: DEFAULT_EVICTION_RESOLVE_TIMEOUT_SECONDS, default: 5s)
	SnapshotHelper                   SnapshotHelperConfig // Stopped-workspace capture helper bounds (resource_monitoring.go)
	ResourceHistorySampleInterval    time.Duration        // Retained per-workspace resource sampling cadence (env: RESOURCE_HISTORY_SAMPLE_INTERVAL, default: 5s)
	ResourceHistoryChunkInterval     time.Duration        // Retained resource chunk duration (env: RESOURCE_HISTORY_CHUNK_INTERVAL, default: 15m)
	ResourceHistorySpoolDir          string               // Node-local retry spool directory (env: RESOURCE_HISTORY_SPOOL_DIR)
	ResourceUsageURL                 string               // Where a workspace on a person's own machine asks what it uses; empty elsewhere (env: RESOURCE_USAGE_URL)
	ResourceHistorySpoolMaxBytes     int64                // Node-local retry spool size (env: RESOURCE_HISTORY_SPOOL_MAX_BYTES, default: 20MiB)
	ResourceHistoryUploadTimeout     time.Duration        // Upload request timeout (env: RESOURCE_HISTORY_UPLOAD_TIMEOUT, default: 10s)
	ResourceHistoryMaxSamples        int                  // Max samples per chunk (env: RESOURCE_HISTORY_MAX_SAMPLES, default: 4096)

	// Git integration settings - configurable per constitution principle XI
	GitTokenTimeout          time.Duration // Total git-token exchange budget (GIT_TOKEN_TIMEOUT)
	GitTokenAttemptTimeout   time.Duration // Per-attempt budget (GIT_TOKEN_ATTEMPT_TIMEOUT)
	GitTokenMaxAttempts      int           // Bounded attempts (GIT_TOKEN_MAX_ATTEMPTS)
	GitTokenRetryDelay       time.Duration // Initial exponential backoff (GIT_TOKEN_RETRY_DELAY)
	GitCredentialTimeout     time.Duration // Timeout for credential-helper callbacks (env: GIT_CREDENTIAL_TIMEOUT, default: 30s)
	GitExecTimeout           time.Duration // Timeout for git commands via docker exec (default: 30s)
	GitFileMaxSize           int           // Max file size in bytes for /git/file (default: 1MB)
	GitWorktreeTimeout       time.Duration // Timeout for git worktree commands (default: 30s)
	WorktreeCacheTTL         time.Duration // Cache TTL for git worktree list output (default: 5s)
	MaxWorktreesPerWorkspace int           // Max worktrees per workspace (default: 5)

	// File browser settings - configurable per constitution principle XI
	FileListTimeout    time.Duration // Timeout for file listing commands (default: 10s)
	FileListMaxEntries int           // Max entries returned per directory listing (default: 1000)
	FileFindTimeout    time.Duration // Timeout for recursive file find (default: 15s)
	FileFindMaxEntries int           // Max entries returned by file find (default: 5000)
	FileRawMaxSize     int           // Max file size in bytes for /files/raw binary endpoint (default: 50MB, env: FILE_RAW_MAX_SIZE)
	FileRawTimeout     time.Duration // Timeout for raw file reads (default: 60s, env: FILE_RAW_TIMEOUT)

	// File transfer settings - configurable per constitution principle XI
	FileUploadMaxBytes      int64         // Max single file size in bytes (default: 50MB)
	FileUploadBatchMaxBytes int64         // Max total batch upload size in bytes (default: 250MB)
	FileUploadTimeout       time.Duration // Timeout for file upload operations (default: 120s)
	FileDownloadTimeout     time.Duration // Timeout for file download operations (default: 60s)
	FileDownloadMaxBytes    int64         // Max file download size in bytes (default: 50MB)

	// MCP tool command settings - configurable per constitution principle XI
	MCPShortCommandTimeout time.Duration // Timeout for short MCP workspace probes (default: 10s, env: MCP_SHORT_COMMAND_TIMEOUT)
	MCPDiffCommandTimeout  time.Duration // Timeout for MCP diff-summary commands (default: 30s, env: MCP_DIFF_COMMAND_TIMEOUT)
	MCPBuildPrepareTimeout time.Duration // Timeout for MCP build/publish preparation probes (default: 30s, env: MCP_BUILD_PREPARE_TIMEOUT)

	// Callback retry settings - configurable per constitution principle XI
	WorkspaceReadyCallbackTimeout time.Duration // HTTP timeout for workspace-ready retry callbacks (env: WORKSPACE_READY_CALLBACK_TIMEOUT, default: 30s)

	// Workspace callback token renewal (see callback_token_renewal.go for defaults and env vars)
	WorkspaceCallbackTokenRefreshRatio        float64
	WorkspaceCallbackTokenRenewalTimeout      time.Duration
	WorkspaceCallbackTokenRenewalRetryInitial time.Duration
	WorkspaceCallbackTokenRenewalRetryMax     time.Duration

	// SAM MCP token rotation after a callback generation rotation (see mcp_token_rotation.go)
	McpTokenRotationTimeout     time.Duration
	McpTokenRotationMaxAttempts int
	McpTokenRotationRetryDelay  time.Duration
	McpTokenRotationBudget      time.Duration
	// SAM MCP token renewal before the hard lifetime (mcp_token_renewal.go).
	McpTokenRenewalTimeout        time.Duration
	McpTokenRenewalRetryDelay     time.Duration
	McpTokenRenewalMaxRetryDelay  time.Duration
	McpTokenRenewalSettlingWindow time.Duration
	// Local SAM tools proxy (sam_tools_proxy.go).
	SamToolsProxyEnabled               bool
	SamAIProxyLocalEnabled             bool
	SamToolsProxyResponseHeaderTimeout time.Duration
	SamToolsProxyReadHeaderTimeout     time.Duration
	SamToolsProxyMaxIdleConnsPerHost   int
	SamToolsProxyInspectTimeout        time.Duration
	SamToolsProxyIdleTimeout           time.Duration
	// The machine service's local AI route for a slot's chats (EnvSlotAIRoute).
	SlotAIRoute        bool
	SlotAIRouteTimeout time.Duration

	// Error reporting settings - configurable per constitution principle XI
	ErrorReportFlushInterval  time.Duration // Background flush interval (default: 30s)
	ErrorReportMaxBatchSize   int           // Immediate flush threshold (default: 10)
	ErrorReportMaxBatchBytes  int           // Maximum structured error body bytes (default: 32 KiB)
	ErrorReportMaxQueueSize   int           // Maximum durable outbox rows (default: 1000)
	ErrorReportHTTPTimeout    time.Duration // HTTP POST timeout (default: 10s)
	ErrorReportRetryInitial   time.Duration // Initial transient delivery backoff (default: 1s)
	ErrorReportRetryMax       time.Duration // Maximum transient delivery backoff (default: 5m)
	ErrorReportMaxAttempts    int           // Bounded delivery attempts (default: 20)
	ErrorReportDBPath         string        // SQLite WAL outbox path
	ErrorReportDBBusyTimeout  time.Duration // SQLite outbox contention timeout (default: 5s)
	ErrorReportSpoolDir       string        // Private automatic-evidence spool directory
	ErrorReportArtifactBytes  int64         // Maximum compressed automatic artifact bytes (default: 2 MiB)
	ErrorReportSpoolBytes     int64         // Maximum local spool bytes (default: 20 MiB)
	ErrorReportRetention      time.Duration // Maximum local outbox/spool retention (default: 24h)
	ErrorReportCollectTimeout time.Duration // Total safe collector deadline (default: 10s)
	ErrorReportCollectorDocs  int           // Maximum allowlisted collector documents (default: 8)
	ErrorReportDocumentBytes  int           // Maximum bytes per collector document (default: 128 KiB)
	ErrorReportValueDepth     int           // Recursive evidence depth bound (default: 8)
	ErrorReportValueItems     int           // Recursive evidence item bound (default: 256)
	ErrorReportStringBytes    int           // Maximum safe evidence string bytes (default: 4096)
	ErrorReportEventLimit     int           // Maximum structured events in automatic evidence (default: 100)
	ErrorReportResponseBytes  int           // Maximum control-plane response bytes read for diagnostics (default: 4096)
	ErrorReportStoredErrBytes int           // Maximum durable last-error bytes (default: 512)
	ErrorReportCollectorJobs  int           // Maximum concurrent automatic evidence collectors (default: 1)

	// System info collection settings - configurable per constitution principle XI
	SysInfoDockerTimeout                    time.Duration // Timeout for Docker CLI commands in system info (default: 10s)
	SysInfoVersionTimeout                   time.Duration // Timeout for version check commands (default: 5s)
	SysInfoCacheTTL                         time.Duration // Cache TTL for system info responses (default: 5s)
	HeartbeatDockerStatsTimeout             time.Duration // Timeout for heartbeat Docker discovery and stats (default: 5s)
	HeartbeatWorkspaceMetricsMaxContainers  int           // Max workspace containers measured per heartbeat (default: 8)
	HeartbeatWorkspaceMetricsMaxOutputBytes int64         // Max bytes read from heartbeat Docker metric commands (default: 64 KiB)

	// Log reader/stream settings - configurable per constitution principle XI
	LogReaderTimeout          time.Duration // Timeout for journalctl read commands (default: 30s)
	LogStreamPingInterval     time.Duration // WebSocket ping interval for log stream (default: 30s)
	LogStreamPongTimeout      time.Duration // WebSocket pong deadline for log stream (default: 90s)
	LogStreamPingWriteTimeout time.Duration // WebSocket ping write deadline for log stream (default: 10s)

	// TLS settings - configurable per constitution principle XI
	TLSCertPath string // Path to TLS certificate PEM (env: TLS_CERT_PATH)
	TLSKeyPath  string // Path to TLS private key PEM (env: TLS_KEY_PATH)
	TLSEnabled  bool   // Derived: true when both TLSCertPath and TLSKeyPath are set

	// Port scanning settings - configurable per constitution principle XI
	PortScanEnabled      bool          // Enable port detection (env: PORT_SCAN_ENABLED, default: true)
	PortScanInterval     time.Duration // Scan interval (env: PORT_SCAN_INTERVAL, default: 5s)
	PortScanExclude      string        // Comma-separated ports to exclude (env: PORT_SCAN_EXCLUDE, default: "22,2375,2376,8443")
	PortScanEphemeralMin int           // Min ephemeral port to exclude (env: PORT_SCAN_EPHEMERAL_MIN, default: 32768)
	PortProxyCacheTTL    time.Duration // Bridge IP cache TTL (env: PORT_PROXY_CACHE_TTL, default: 30s)

	// Resource diagnostics thresholds - configurable per constitution principle XI
	DiagCPUSaturationThreshold float64 // Load per core above which build is "CPU saturated" (env: DIAG_CPU_SATURATION_THRESHOLD, default: 2.0)
	DiagMemExhaustedThreshold  float64 // Memory % above which build is "memory exhausted" (env: DIAG_MEM_EXHAUSTED_THRESHOLD, default: 90)
	DiagDiskFullThreshold      float64 // Disk % above which build is "disk full" (env: DIAG_DISK_FULL_THRESHOLD, default: 90)

	// Deployment mode settings (only used when Role == "deployment")
	EnvironmentID         string        // Deployment environment ID (env: ENVIRONMENT_ID)
	DeployBaseDir         string        // Base directory for deployment state (env: DEPLOY_BASE_DIR, default: /var/lib/sam-deploy)
	DeploySigningPubKey   string        // Ed25519 public key for payload verification, base64-encoded (env: DEPLOY_SIGNING_PUB_KEY)
	DeployRuntimeTimeout  time.Duration // Max time for deployment-node host dependency setup (env: DEPLOY_RUNTIME_TIMEOUT, default: 15m)
	DeployHealthTimeout   time.Duration // Max time to wait for container health checks (env: DEPLOY_HEALTH_TIMEOUT, default: 5m)
	DeployComposeCmd      string        // Docker Compose command (env: DEPLOY_COMPOSE_CMD, default: "docker compose")
	DeployACMEEmail       string        // Contact email for ACME/Let's Encrypt account (env: DEPLOY_ACME_EMAIL)
	DeployACMECA          string        // Optional ACME CA directory URL override, e.g. LE staging (env: DEPLOY_ACME_CA)
	DeployTeardownTimeout time.Duration // Max time for deployment environment teardown (env: DEPLOY_TEARDOWN_TIMEOUT)
	// DeployAppIngress is "tunnel" when app traffic arrives through the control plane's tunnel (the
	// self-host box): Caddy then binds loopback only and does no ACME, and the app-ingress route
	// serves. Empty: public app ingress with automatic HTTPS. (env: DEPLOY_APP_INGRESS)
	DeployAppIngress     string
	DeployAppIngressPort int // Loopback port of Caddy in tunnel app ingress (env: DEPLOY_APP_INGRESS_PORT)

	// Deployment artifact/apply watchdog settings - configurable per constitution principle XI.
	DeployArtifactDialTimeout           time.Duration // TCP dial timeout for artifact downloads (env: DEPLOY_ARTIFACT_DIAL_TIMEOUT)
	DeployArtifactTLSHandshakeTimeout   time.Duration // TLS handshake timeout for artifact downloads (env: DEPLOY_ARTIFACT_TLS_HANDSHAKE_TIMEOUT)
	DeployArtifactResponseHeaderTimeout time.Duration // Response-header timeout for artifact downloads (env: DEPLOY_ARTIFACT_RESPONSE_HEADER_TIMEOUT)
	DeployArtifactIdleTimeout           time.Duration // Max no-progress body read interval for artifact downloads (env: DEPLOY_ARTIFACT_IDLE_TIMEOUT)
	DeployApplyIdleTimeout              time.Duration // Max no-progress interval for detached apply goroutines (env: DEPLOY_APPLY_IDLE_TIMEOUT)
	ComposeOutputRetentionBytes         int64         // Max compose output bytes retained (tail) for apply error messages (env: COMPOSE_OUTPUT_RETENTION_BYTES)
	DeployPublishHeartbeatInterval      time.Duration // env: DEPLOY_PUBLISH_HEARTBEAT_INTERVAL
	DeployBuildPublishTimeout           time.Duration // Max host build/push/release publish duration (env: DEPLOY_BUILD_PUBLISH_TIMEOUT)
	BuildContextMaxActivePerWorkspace   int           // Concurrent context collections (env: BUILD_CONTEXT_MAX_ACTIVE_PER_WORKSPACE)
	BuildContextCallbackMaxAttempts     int           // Bounded init/complete callback attempts
	BuildContextCallbackRetryDelay      time.Duration // Cancellable delay between transient callback failures
	DeployPreflightCommandTimeout       time.Duration // Max deployment preflight diagnostic command duration (env: DEPLOY_PREFLIGHT_COMMAND_TIMEOUT)
}

// IsDeploymentMode returns true if the agent is running in deployment role.
func (c *Config) IsDeploymentMode() bool {
	return c.Role == RoleDeployment
}

// IsStandaloneMode returns true if the agent is running directly inside a
// single-workspace container without Docker/devcontainer indirection.
func (c *Config) IsStandaloneMode() bool {
	return c.Role == RoleStandalone
}

// AppIngressLoopbackPort is the loopback port a tunnel-ingress deployment node's Caddy serves
// app routes on, or 0 when app ingress is public (every hosted node).
func (c *Config) AppIngressLoopbackPort() int {
	if c.Role != RoleDeployment || c.DeployAppIngress != DeployAppIngressTunnel {
		return 0
	}
	return c.DeployAppIngressPort
}
