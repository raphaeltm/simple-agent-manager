// Package config provides configuration loading for the VM Agent.
package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// maxCallbackTokenBytes bounds what is read from CALLBACK_TOKEN_FD. Callback tokens are JWTs of
// about a kilobyte and slot secrets are shorter; anything this long is not a token.
const maxCallbackTokenBytes = 64 << 10

// loadCallbackToken reads the agent's control-plane credential. CALLBACK_TOKEN_FD names a
// descriptor the launcher handed over (a pipe on a person's Mac), read once and closed, so the
// credential is not in the environment the kernel recorded at exec time, which other processes of
// the same user can read on macOS (KERN_PROCARGS2, `ps eww`). CALLBACK_TOKEN_FILE is its path on VM
// nodes; CALLBACK_TOKEN carries it everywhere else.
func loadCallbackToken() (string, error) {
	if fd := strings.TrimSpace(os.Getenv(EnvCallbackTokenFD)); fd != "" {
		return readCallbackTokenFD(fd)
	}
	tokenFile := strings.TrimSpace(os.Getenv("CALLBACK_TOKEN_FILE"))
	if tokenFile == "" {
		return getEnv("CALLBACK_TOKEN", ""), nil
	}

	data, err := os.ReadFile(tokenFile)
	if err != nil {
		return "", fmt.Errorf("read callback token file: %w", err)
	}

	token := strings.TrimSpace(string(data))
	if token == "" {
		return "", errors.New("callback token file is empty")
	}

	return token, nil
}

// Load reads configuration from environment variables.
func Load() (*Config, error) {
	controlPlaneURL := getEnv("CONTROL_PLANE_URL", "")
	repository := getEnv("REPOSITORY", "")
	callbackToken, err := loadCallbackToken()
	if err != nil {
		return nil, err
	}

	workspaceDir := getEnv("WORKSPACE_DIR", "")
	if workspaceDir == "" {
		workspaceBaseDir := getEnv("WORKSPACE_BASE_DIR", "/workspace")
		workspaceDir = deriveWorkspaceDir(workspaceBaseDir, repository)
	}

	containerLabelValue := getEnv("CONTAINER_LABEL_VALUE", "")
	if containerLabelValue == "" {
		// The devcontainer CLI labels containers with the local folder path used for --workspace-folder.
		containerLabelValue = workspaceDir
	}

	containerWorkDir := getEnv("CONTAINER_WORK_DIR", "")
	if containerWorkDir == "" {
		// Devcontainers mount the workspace under /workspaces/<foldername> by default, where <foldername>
		// matches the basename of the local folder passed to --workspace-folder.
		containerWorkDir = deriveContainerWorkDir(workspaceDir)
	}
	persistenceDBPath := getEnv("PERSISTENCE_DB_PATH", "/var/lib/vm-agent/state.db")
	persistenceDir := filepath.Dir(persistenceDBPath)
	composeOutputRetentionBytes, err := getEnvInt64Strict("COMPOSE_OUTPUT_RETENTION_BYTES", DefaultComposeOutputRetentionBytes)
	if err != nil {
		return nil, err
	}
	devcontainerCacheMinFreeBytes, err := getEnvInt64Strict("DEVCONTAINER_CACHE_MIN_FREE_BYTES", DefaultDevcontainerCacheMinFreeBytes)
	if err != nil {
		return nil, err
	}

	cfg := &Config{
		// Node role
		Role: getEnv("NODE_ROLE", RoleWorkspace),

		// Default values
		Port:           getEnvInt("VM_AGENT_PORT", 8080),
		Host:           getEnv("VM_AGENT_HOST", "0.0.0.0"),
		AllowedOrigins: getEnvStringSlice("ALLOWED_ORIGINS", nil), // Parsed from comma-separated list

		ControlPlaneURL: controlPlaneURL,
		JWKSEndpoint:    getEnv("JWKS_ENDPOINT", ""),

		NodeControlPlaneURL:     getEnv("NODE_CONTROL_PLANE_URL", controlPlaneURL),
		ResumeSessionsOnStart:   getEnvBool("RESUME_SESSIONS_ON_START", false),
		WorkspaceFilesKept:      getEnvBool("WORKSPACE_FILES_KEPT", false),
		GitCredentialHelperPath: getEnv("GIT_CREDENTIAL_HELPER_PATH", DefaultGitCredentialHelperPath),

		// JWT settings - derived from control plane URL by default
		JWTAudience: getEnv("JWT_AUDIENCE", "workspace-terminal"),
		JWTIssuer:   getEnv("JWT_ISSUER", ""), // Will be derived from ControlPlaneURL if not set

		WorkspaceDeletionTombstoneRetention: getEnvDuration("WORKSPACE_DELETION_TOMBSTONE_RETENTION", DefaultWorkspaceDeletionTombstoneRetention),
		WorkspaceDeletionBatchSize:          getEnvInt("WORKSPACE_DELETION_BATCH_SIZE", DefaultWorkspaceDeletionBatchSize),
		WorkspaceDeletionAttemptTimeout:     getEnvDuration("WORKSPACE_DELETION_ATTEMPT_TIMEOUT", DefaultWorkspaceDeletionAttemptTimeout),
		WorkspaceDeletionRetryInterval:      getEnvDuration("WORKSPACE_DELETION_RETRY_INTERVAL", DefaultWorkspaceDeletionRetryInterval),
		NodeRuntimeIncarnationID:            getEnv("NODE_RUNTIME_INCARNATION_ID", ""),
		NodeUserID:                          getEnv("NODE_USER_ID", ""),
		NodeID:                              getEnv("NODE_ID", getEnv("WORKSPACE_ID", "")),
		WorkspaceID:                         getEnv("WORKSPACE_ID", ""),
		CallbackToken:                       callbackToken,
		CallbackTokenFile:                   strings.TrimSpace(os.Getenv("CALLBACK_TOKEN_FILE")),
		NodeCallbackRepairMinInterval:       positiveDurationOr(getEnvDuration("NODE_CALLBACK_REPAIR_MIN_INTERVAL", DefaultNodeCallbackRepairMinInterval), DefaultNodeCallbackRepairMinInterval),
		NodeCallbackRepairBodyBytes:         getBoundedPositiveEnvInt("NODE_CALLBACK_REPAIR_BODY_BYTES", DefaultNodeCallbackRepairBodyBytes, MaxNodeCallbackRepairBodyBytes),
		BootstrapToken:                      getEnv("BOOTSTRAP_TOKEN", ""),
		Repository:                          repository,
		Branch:                              getEnv("BRANCH", "main"),
		WorkspaceDir:                        workspaceDir,
		BootstrapStatePath:                  getEnv("BOOTSTRAP_STATE_PATH", "/var/lib/vm-agent/bootstrap-state.json"),
		BootstrapMaxWait:                    getEnvDuration("BOOTSTRAP_MAX_WAIT", 5*time.Minute),
		// Must be <= API-side TASK_RUNNER_WORKSPACE_READY_TIMEOUT_MS (default 30m).
		// If larger, the API declares the workspace dead while bootstrap is still running.
		BootstrapTimeout: getEnvDuration("BOOTSTRAP_TIMEOUT", 30*time.Minute),

		GracefulShutdownTimeout:   getEnvDuration("GRACEFUL_SHUTDOWN_TIMEOUT", DefaultGracefulShutdownTimeout),
		SelfRestartDelay:          getEnvDuration("VM_AGENT_SELF_RESTART_DELAY", DefaultSelfRestartDelay),
		SystemProvisioningTimeout: getEnvDuration("SYSTEM_PROVISIONING_TIMEOUT", DefaultSystemProvisioningTimeout),
		CFIPFetchTimeout:          getEnvDuration("CF_IP_FETCH_TIMEOUT", DefaultCFIPFetchTimeout),
		BootLogHTTPTimeout:        getEnvDuration("BOOT_LOG_HTTP_TIMEOUT", DefaultBootLogHTTPTimeout),
		JWKSFetchTimeout:          getEnvDuration("JWKS_FETCH_TIMEOUT", DefaultJWKSFetchTimeout),

		StandaloneCloneFilter: ResolveStandaloneCloneFilter(getEnv("STANDALONE_CLONE_FILTER", DefaultStandaloneCloneFilter)),

		SessionTTL:                                 getEnvDuration("SESSION_TTL", 24*time.Hour),
		SessionCleanupInterval:                     getEnvDuration("SESSION_CLEANUP_INTERVAL", 1*time.Minute),
		SessionMaxCount:                            getEnvInt("SESSION_MAX_COUNT", 100),
		SessionSnapshotOperationTimeout:            getEnvDuration("SESSION_SNAPSHOT_OPERATION_TIMEOUT", DefaultSessionSnapshotOperationTimeout),
		SessionSnapshotProgressReportInterval:      getEnvDuration("SESSION_SNAPSHOT_PROGRESS_REPORT_INTERVAL", DefaultSessionSnapshotProgressReportInterval),
		SessionSnapshotProgressReportTimeout:       getEnvDuration("SESSION_SNAPSHOT_PROGRESS_REPORT_TIMEOUT", DefaultSessionSnapshotProgressReportTimeout),
		SessionSnapshotUploadResponseHeaderTimeout: getEnvDuration("SESSION_SNAPSHOT_UPLOAD_RESPONSE_HEADER_TIMEOUT", DefaultSessionSnapshotUploadResponseHeaderTimeout),
		CookieName:                                 getEnv("COOKIE_NAME", "vm_session"), // the Worker scopes vm_session* by name (apps/api/src/lib/workspace-session-cookies.ts)
		CookieSecure:                               getEnvBool("COOKIE_SECURE", true),

		HeartbeatInterval:     getEnvDuration("HEARTBEAT_INTERVAL", DefaultNodeHeartbeatInterval),
		NodeCallbackRetryMax:  positiveDurationOr(getEnvDuration("NODE_CALLBACK_RETRY_MAX", DefaultNodeCallbackRetryMax), DefaultNodeCallbackRetryMax),
		NodeReadyRetryInitial: positiveDurationOr(getEnvDuration("NODE_READY_RETRY_INITIAL", DefaultNodeReadyRetryInitial), DefaultNodeReadyRetryInitial),
		NodeReadyMaxAttempts:  getBoundedPositiveEnvInt("NODE_READY_MAX_ATTEMPTS", DefaultNodeReadyMaxAttempts, MaxNodeReadyMaxAttempts),

		// HTTP server timeouts - configurable per constitution
		HTTPReadTimeout:     getEnvDuration("HTTP_READ_TIMEOUT", 15*time.Second),
		HTTPWriteTimeout:    getEnvDuration("HTTP_WRITE_TIMEOUT", 15*time.Second),
		HTTPIdleTimeout:     getEnvDuration("HTTP_IDLE_TIMEOUT", 60*time.Second),
		HTTPCallbackTimeout: getEnvDuration("HTTP_CALLBACK_TIMEOUT", DefaultHTTPCallbackTimeout),

		// WebSocket buffer sizes - configurable per constitution
		WSReadBufferSize:  getEnvInt("WS_READ_BUFFER_SIZE", 1024),
		WSWriteBufferSize: getEnvInt("WS_WRITE_BUFFER_SIZE", 1024),

		// ACP settings - configurable per constitution principle XI
		CodexRuntimeInstallTimeout:        getEnvDuration("CODEX_RUNTIME_INSTALL_TIMEOUT", DefaultCodexRuntimeInstallTimeout),
		GitHubCLIInstallTimeout:           getEnvDuration("GH_CLI_INSTALL_TIMEOUT", DefaultGitHubCLIInstallTimeout),
		CodexRuntimeInstallKillGrace:      getEnvDuration("CODEX_RUNTIME_INSTALL_KILL_GRACE", DefaultCodexRuntimeInstallKillGrace),
		ACPInitTimeoutMs:                  getEnvInt("ACP_INIT_TIMEOUT_MS", 30000),
		ACPInitializeTimeoutMs:            getEnvInt("ACP_INITIALIZE_TIMEOUT_MS", 0),   // 0 = use ACPInitTimeoutMs
		ACPNewSessionTimeoutMs:            getEnvInt("ACP_NEW_SESSION_TIMEOUT_MS", 0),  // 0 = use ACPInitTimeoutMs
		ACPLoadSessionTimeoutMs:           getEnvInt("ACP_LOAD_SESSION_TIMEOUT_MS", 0), // 0 = use ACPInitTimeoutMs
		ACPReconnectDelayMs:               getEnvInt("ACP_RECONNECT_DELAY_MS", 2000),
		ACPReconnectTimeoutMs:             getEnvInt("ACP_RECONNECT_TIMEOUT_MS", 30000),
		ACPMaxRestartAttempts:             getEnvInt("ACP_MAX_RESTART_ATTEMPTS", 3),
		ACPMessageBufferSize:              getEnvInt("ACP_MESSAGE_BUFFER_SIZE", 5000),
		ACPViewerSendBuffer:               getEnvInt("ACP_VIEWER_SEND_BUFFER", 256),
		ACPStderrBufferBytes:              getEnvInt("ACP_STDERR_BUFFER_BYTES", 4096),
		ACPPingInterval:                   getEnvDuration("ACP_PING_INTERVAL", 30*time.Second),
		ACPPongTimeout:                    getEnvDuration("ACP_PONG_TIMEOUT", 10*time.Second),
		ACPPromptTimeout:                  getEnvDuration("ACP_PROMPT_TIMEOUT", 0),
		ACPPromptCancelGrace:              getEnvDuration("ACP_PROMPT_CANCEL_GRACE_PERIOD", 5*time.Second),
		ACPSteerTimeout:                   getEnvDuration("ACP_STEER_TIMEOUT", 20*time.Second),
		ACPPromptRetryMaxRetries:          getEnvInt("ACP_PROMPT_RETRY_MAX_RETRIES", 2),
		ACPPromptRetryInitial:             getEnvDuration("ACP_PROMPT_RETRY_INITIAL_BACKOFF", 15*time.Second),
		ACPPromptRetryMax:                 getEnvDuration("ACP_PROMPT_RETRY_MAX_BACKOFF", 2*time.Minute),
		ACPRecoveryWatchdog:               getEnvDuration("DEFAULT_RECOVERY_WATCHDOG_TIMEOUT", DefaultACPRecoveryWatchdogTimeout),
		ACPEvictionParkTimeout:            getEnvDuration("EVICTION_PARK_TIMEOUT", DefaultACPEvictionParkTimeout),
		ACPRestartDecayWindow:             getEnvDuration("DEFAULT_RESTART_DECAY_WINDOW", DefaultACPRestartDecayWindow),
		ACPIdleSuspendTimeout:             getEnvDuration("ACP_IDLE_SUSPEND_TIMEOUT", 30*time.Minute),
		ACPNotifSerializeTimeout:          getEnvDuration("ACP_NOTIF_SERIALIZE_TIMEOUT", 5*time.Second),
		ACPHeartbeatInterval:              getEnvDuration("ACP_HEARTBEAT_INTERVAL", 60*time.Second),
		ACPActivityRereportInterval:       getEnvDuration("ACTIVITY_REREPORT_INTERVAL", DefaultACPActivityRereportInterval),
		ACPHarnessActivityReportDebounce:  getEnvDuration("ACP_HARNESS_ACTIVITY_REPORT_DEBOUNCE", DefaultACPHarnessActivityReportDebounce),
		ClaudeHarnessLifecycleMaxBytes:    getEnvInt("CLAUDE_HARNESS_LIFECYCLE_MAX_BYTES", DefaultClaudeHarnessLifecycleMaxBytes),
		ClaudeHarnessLifecycleMaxTasks:    getEnvInt("CLAUDE_HARNESS_LIFECYCLE_MAX_TASKS", DefaultClaudeHarnessLifecycleMaxTasks),
		ClaudeHarnessLifecycleMaxIDBytes:  getEnvInt("CLAUDE_HARNESS_LIFECYCLE_MAX_ID_BYTES", DefaultClaudeHarnessLifecycleMaxIDBytes),
		ACPTerminalActivityReportAttempts: getEnvInt("ACTIVITY_TERMINAL_REPORT_ATTEMPTS", DefaultACPTerminalActivityReportAttempts),
		ACPTerminalActivityReportBackoff:  getEnvDuration("ACTIVITY_TERMINAL_REPORT_BACKOFF", DefaultACPTerminalActivityReportBackoff),
		ACPCredentialSyncTimeout:          getEnvDuration("ACP_CREDENTIAL_SYNC_TIMEOUT", DefaultACPCredentialSyncTimeout),
		ACPRestartAttemptTimeout:          getEnvDuration("ACP_RESTART_ATTEMPT_TIMEOUT", DefaultACPRestartAttemptTimeout),
		ACPActivityReportTimeout:          getEnvDuration("ACP_ACTIVITY_REPORT_TIMEOUT", DefaultACPActivityReportTimeout),
		ACPUsageProbeTimeout:              getEnvDuration("ACP_USAGE_PROBE_TIMEOUT", DefaultACPUsageProbeTimeout),
		OpenCodeGoUsageURL:                getEnv("OPENCODE_GO_USAGE_URL", DefaultOpenCodeGoUsageURL),
		ACPCheckpointPreemptGrace:         getEnvDuration("ACP_CHECKPOINT_PREEMPT_GRACE", DefaultACPCheckpointPreemptGrace),
		ACPCheckpointPreemptMaxGrace:      getEnvDuration("ACP_CHECKPOINT_PREEMPT_MAX_GRACE", DefaultACPCheckpointPreemptMaxGrace),
		ACPCheckpointRolloverTimeout:      getEnvDuration("ACP_CHECKPOINT_ROLLOVER_TIMEOUT", DefaultACPCheckpointRolloverTimeout),

		// Event log settings
		MaxNodeEvents:      getEnvInt("MAX_NODE_EVENTS", 500),
		MaxWorkspaceEvents: getEnvInt("MAX_WORKSPACE_EVENTS", 500),

		ContainerMode: getEnvBool("CONTAINER_MODE", true),
		// Optional manual override for docker exec user.
		// When empty, bootstrap resolves the effective devcontainer user
		// from devcontainer configuration/metadata at runtime.
		ContainerUser:       getEnv("CONTAINER_USER", ""),
		ContainerWorkDir:    containerWorkDir,
		ContainerLabelKey:   getEnv("CONTAINER_LABEL_KEY", "devcontainer.local_folder"),
		ContainerLabelValue: containerLabelValue,
		ContainerCacheTTL:   getEnvDuration("CONTAINER_CACHE_TTL", 30*time.Second),

		// Default installs Node.js (required by ACP adapters) and claude-agent-acp.
		// Override via ADDITIONAL_FEATURES env var. Set to empty string to disable.
		AdditionalFeatures: getEnv("ADDITIONAL_FEATURES", DefaultAdditionalFeatures),

		// Default devcontainer settings for repos without their own config.
		DefaultDevcontainerImage:      getEnv("DEFAULT_DEVCONTAINER_IMAGE", DefaultDevcontainerImage),
		DefaultDevcontainerConfigPath: getEnv("DEFAULT_DEVCONTAINER_CONFIG_PATH", DefaultDevcontainerConfigPath),
		DefaultDevcontainerRemoteUser: getEnv("DEFAULT_DEVCONTAINER_REMOTE_USER", ""), // Empty = omit, use image default

		// Devcontainer build timeout — prevents indefinite hangs on network failures.
		DevcontainerBuildTimeout: getEnvDuration("DEVCONTAINER_BUILD_TIMEOUT", 15*time.Minute),

		// Per-node build concurrency. Keep the default at one slot for rollout compatibility.
		WorkspaceBuildQueueDepth: getBoundedPositiveEnvInt("WORKSPACE_BUILD_QUEUE_DEPTH", DefaultWorkspaceBuildQueueDepth, MaxWorkspaceBuildQueueDepth),

		// Devcontainer cache settings — opportunistic image caching.
		DevcontainerCacheEnabled:         getEnvBool("DEVCONTAINER_CACHE_ENABLED", false),
		DevcontainerCacheDir:             getEnv("DEVCONTAINER_CACHE_DIR", DefaultDevcontainerCacheDir),
		DevcontainerCacheDownloadTimeout: getEnvDuration("DEVCONTAINER_CACHE_DOWNLOAD_TIMEOUT", DefaultDevcontainerCacheDownloadTimeout),
		DevcontainerCachePushTimeout:     getEnvDuration("DEVCONTAINER_CACHE_PUSH_TIMEOUT", DefaultDevcontainerCachePushTimeout),
		DevcontainerCacheMinFreeBytes:    devcontainerCacheMinFreeBytes,

		// Cloud provider (set via cloud-init)
		Provider: getEnv("PROVIDER", ""),

		// Project linkage (set via cloud-init)
		ProjectID:     getEnv("PROJECT_ID", ""),
		ChatSessionID: getEnv("CHAT_SESSION_ID", ""),
		TaskID:        getEnv("TASK_ID", ""),
		TaskMode:      getEnv("TASK_MODE", "task"),

		// Persistence settings
		PersistenceDBPath: persistenceDBPath,
		EventStoreDBPath:  getEnv("EVENTSTORE_DB_PATH", "/var/lib/vm-agent/events.db"),
		MetricsDBPath:     getEnv("METRICS_DB_PATH", "/var/lib/vm-agent/metrics.db"),
		MetricsInterval:   getEnvDuration("METRICS_INTERVAL", time.Minute),

		// Active resource monitoring settings - configurable per constitution principle XI
		ResourceEventBufferSize:          getEnvInt(EnvDefaultResourceEventBufferSize, DefaultResourceEventBufferSize),
		PSIPollInterval:                  time.Duration(getEnvInt(EnvDefaultPSIPollIntervalSeconds, DefaultPSIPollIntervalSeconds)) * time.Second,
		ContainerStatsInterval:           time.Duration(getEnvInt(EnvDefaultContainerStatsIntervalSeconds, DefaultContainerStatsIntervalSeconds)) * time.Second,
		PSIMemorySomeWarningThreshold:    getEnvFloat(EnvDefaultPSIMemorySomeWarningThreshold, DefaultPSIMemorySomeWarningThreshold),
		PSIMemorySomeCriticalThreshold:   getEnvFloat(EnvDefaultPSIMemorySomeCriticalThreshold, DefaultPSIMemorySomeCriticalThreshold),
		PSIMemoryFullWarningThreshold:    getEnvFloat(EnvDefaultPSIMemoryFullWarningThreshold, DefaultPSIMemoryFullWarningThreshold),
		PSIMemoryFullCriticalThreshold:   getEnvFloat(EnvDefaultPSIMemoryFullCriticalThreshold, DefaultPSIMemoryFullCriticalThreshold),
		EvictionDebounceWindow:           time.Duration(getEnvInt(EnvDefaultEvictionDebounceSeconds, DefaultEvictionDebounceSeconds)) * time.Second,
		EvictionSnapshotTimeout:          time.Duration(getEnvInt(EnvDefaultEvictionSnapshotTimeoutSeconds, DefaultEvictionSnapshotTimeoutSeconds)) * time.Second,
		EvictionDockerStopTimeout:        time.Duration(getEnvInt(EnvDefaultEvictionDockerStopTimeoutSeconds, DefaultEvictionDockerStopTimeoutSeconds)) * time.Second,
		EvictionCallbackRetryMaxInterval: time.Duration(getEnvInt(EnvDefaultEvictionCallbackRetryMaxSeconds, DefaultEvictionCallbackRetryMaxSeconds)) * time.Second,
		EvictionResolveTimeout:           time.Duration(getEnvInt(EnvDefaultEvictionResolveTimeoutSeconds, DefaultEvictionResolveTimeoutSeconds)) * time.Second,
		SnapshotHelper:                   loadSnapshotHelperConfig(),
		ResourceHistorySampleInterval:    getEnvDuration(EnvResourceHistorySampleInterval, 5*time.Second),
		ResourceHistoryChunkInterval:     getEnvDuration(EnvResourceHistoryChunkInterval, 15*time.Minute),
		ResourceHistorySpoolDir:          getEnv(EnvResourceHistorySpoolDir, "/var/lib/vm-agent/resource-history"),
		ResourceUsageURL:                 getEnv(EnvResourceUsageURL, ""),
		ResourceHistorySpoolMaxBytes:     getEnvInt64(EnvResourceHistorySpoolMaxBytes, DefaultResourceHistorySpoolMaxBytes),
		ResourceHistoryUploadTimeout:     getEnvDuration(EnvResourceHistoryUploadTimeout, 10*time.Second),
		ResourceHistoryMaxSamples:        getBoundedPositiveEnvInt(EnvResourceHistoryMaxSamples, DefaultResourceHistoryMaxSamples, MaxResourceHistoryMaxSamples),

		// Git integration settings - configurable per constitution principle XI
		RuntimeAssetsRetry:       loadRuntimeAssetsRetryConfig(),
		GitTokenTimeout:          getEnvDuration("GIT_TOKEN_TIMEOUT", DefaultGitTokenTimeout),
		GitTokenAttemptTimeout:   getEnvDuration("GIT_TOKEN_ATTEMPT_TIMEOUT", DefaultGitTokenAttemptTimeout),
		GitTokenMaxAttempts:      getEnvInt("GIT_TOKEN_MAX_ATTEMPTS", DefaultGitTokenMaxAttempts),
		GitTokenRetryDelay:       getEnvDuration("GIT_TOKEN_RETRY_DELAY", DefaultGitTokenRetryDelay),
		GitCredentialTimeout:     getEnvDuration("GIT_CREDENTIAL_TIMEOUT", DefaultGitCredentialTimeout),
		GitExecTimeout:           getEnvDuration("GIT_EXEC_TIMEOUT", 30*time.Second),
		GitFileMaxSize:           getEnvInt("GIT_FILE_MAX_SIZE", 1048576), // 1 MB
		GitWorktreeTimeout:       getEnvDuration("GIT_WORKTREE_TIMEOUT", 30*time.Second),
		WorktreeCacheTTL:         getEnvDuration("WORKTREE_CACHE_TTL", 5*time.Second),
		MaxWorktreesPerWorkspace: getEnvInt("MAX_WORKTREES_PER_WORKSPACE", 5),

		// File browser settings
		FileListTimeout:    getEnvDuration("FILE_LIST_TIMEOUT", 10*time.Second),
		FileListMaxEntries: getEnvInt("FILE_LIST_MAX_ENTRIES", 1000),
		FileFindTimeout:    getEnvDuration("FILE_FIND_TIMEOUT", 15*time.Second),
		FileFindMaxEntries: getEnvInt("FILE_FIND_MAX_ENTRIES", 5000),
		FileRawMaxSize:     getEnvInt("FILE_RAW_MAX_SIZE", 50*1024*1024), // 50 MB
		FileRawTimeout:     getEnvDuration("FILE_RAW_TIMEOUT", 60*time.Second),

		// File transfer settings
		FileUploadMaxBytes:      getEnvInt64("FILE_UPLOAD_MAX_BYTES", 50*1024*1024),        // 50 MB
		FileUploadBatchMaxBytes: getEnvInt64("FILE_UPLOAD_BATCH_MAX_BYTES", 250*1024*1024), // 250 MB
		FileUploadTimeout:       getEnvDuration("FILE_UPLOAD_TIMEOUT", 120*time.Second),
		FileDownloadTimeout:     getEnvDuration("FILE_DOWNLOAD_TIMEOUT", 60*time.Second),
		FileDownloadMaxBytes:    getEnvInt64("FILE_DOWNLOAD_MAX_BYTES", 50*1024*1024), // 50 MB

		MCPShortCommandTimeout: getEnvDuration("MCP_SHORT_COMMAND_TIMEOUT", DefaultMCPShortCommandTimeout),
		MCPDiffCommandTimeout:  getEnvDuration("MCP_DIFF_COMMAND_TIMEOUT", DefaultMCPDiffCommandTimeout),
		MCPBuildPrepareTimeout: getEnvDuration("MCP_BUILD_PREPARE_TIMEOUT", DefaultMCPBuildPrepareTimeout),

		// Callback retry settings - configurable per constitution principle XI
		WorkspaceReadyCallbackTimeout: getEnvDuration("WORKSPACE_READY_CALLBACK_TIMEOUT", DefaultWorkspaceReadyCallbackTimeout),

		WorkspaceCallbackTokenRefreshRatio:        clampWorkspaceCallbackTokenRefreshRatio(getEnvFloat("WORKSPACE_CALLBACK_TOKEN_REFRESH_RATIO", DefaultWorkspaceCallbackTokenRefreshRatio)),
		WorkspaceCallbackTokenRenewalTimeout:      positiveDurationOr(getEnvDuration("WORKSPACE_CALLBACK_TOKEN_RENEWAL_TIMEOUT", DefaultWorkspaceCallbackTokenRenewalTimeout), DefaultWorkspaceCallbackTokenRenewalTimeout),
		WorkspaceCallbackTokenRenewalRetryInitial: positiveDurationOr(getEnvDuration("WORKSPACE_CALLBACK_TOKEN_RENEWAL_RETRY_INITIAL", DefaultWorkspaceCallbackTokenRenewalRetryInitial), DefaultWorkspaceCallbackTokenRenewalRetryInitial),
		WorkspaceCallbackTokenRenewalRetryMax:     positiveDurationOr(getEnvDuration("WORKSPACE_CALLBACK_TOKEN_RENEWAL_RETRY_MAX", DefaultWorkspaceCallbackTokenRenewalRetryMax), DefaultWorkspaceCallbackTokenRenewalRetryMax),

		McpTokenRotationTimeout:       positiveDurationOr(getEnvDuration("MCP_TOKEN_ROTATION_TIMEOUT", DefaultMcpTokenRotationTimeout), DefaultMcpTokenRotationTimeout),
		McpTokenRotationMaxAttempts:   getBoundedPositiveEnvInt("MCP_TOKEN_ROTATION_MAX_ATTEMPTS", DefaultMcpTokenRotationMaxAttempts, MaxMcpTokenRotationMaxAttempts),
		McpTokenRotationRetryDelay:    positiveDurationOr(getEnvDuration("MCP_TOKEN_ROTATION_RETRY_DELAY", DefaultMcpTokenRotationRetryDelay), DefaultMcpTokenRotationRetryDelay),
		McpTokenRotationBudget:        positiveDurationOr(getEnvDuration("MCP_TOKEN_ROTATION_BUDGET", DefaultMcpTokenRotationBudget), DefaultMcpTokenRotationBudget),
		McpTokenRenewalTimeout:        positiveDurationOr(getEnvDuration("MCP_TOKEN_RENEWAL_TIMEOUT", DefaultMcpTokenRenewalTimeout), DefaultMcpTokenRenewalTimeout),
		McpTokenRenewalRetryDelay:     positiveDurationOr(getEnvDuration("MCP_TOKEN_RENEWAL_RETRY_DELAY", DefaultMcpTokenRenewalRetryDelay), DefaultMcpTokenRenewalRetryDelay),
		McpTokenRenewalMaxRetryDelay:  positiveDurationOr(getEnvDuration("MCP_TOKEN_RENEWAL_MAX_RETRY_DELAY", DefaultMcpTokenRenewalMaxRetryDelay), DefaultMcpTokenRenewalMaxRetryDelay),
		McpTokenRenewalSettlingWindow: positiveDurationOr(getEnvDuration("MCP_TOKEN_RENEWAL_SETTLING_WINDOW", DefaultMcpTokenRenewalSettlingWindow), DefaultMcpTokenRenewalSettlingWindow),

		SamToolsProxyEnabled:               getEnvBool("SAM_TOOLS_PROXY_ENABLED", DefaultSamToolsProxyEnabled),
		SamToolsProxyResponseHeaderTimeout: positiveDurationOr(getEnvDuration("SAM_TOOLS_PROXY_RESPONSE_HEADER_TIMEOUT", DefaultSamToolsProxyResponseHeaderTimeout), DefaultSamToolsProxyResponseHeaderTimeout),
		SamToolsProxyReadHeaderTimeout:     positiveDurationOr(getEnvDuration("SAM_TOOLS_PROXY_READ_HEADER_TIMEOUT", DefaultSamToolsProxyReadHeaderTimeout), DefaultSamToolsProxyReadHeaderTimeout),
		SamToolsProxyMaxIdleConnsPerHost:   getEnvInt("SAM_TOOLS_PROXY_MAX_IDLE_CONNS_PER_HOST", DefaultSamToolsProxyMaxIdleConnsPerHost),
		SamToolsProxyInspectTimeout:        positiveDurationOr(getEnvDuration("SAM_TOOLS_PROXY_INSPECT_TIMEOUT", DefaultSamToolsProxyInspectTimeout), DefaultSamToolsProxyInspectTimeout),
		SamToolsProxyIdleTimeout:           positiveDurationOr(getEnvDuration("SAM_TOOLS_PROXY_IDLE_TIMEOUT", DefaultSamToolsProxyIdleTimeout), DefaultSamToolsProxyIdleTimeout),

		// Error reporting settings - configurable per constitution principle XI
		ErrorReportFlushInterval:  getEnvDuration("ERROR_REPORT_FLUSH_INTERVAL", 30*time.Second),
		ErrorReportMaxBatchSize:   getEnvInt("ERROR_REPORT_MAX_BATCH_SIZE", 10),
		ErrorReportMaxBatchBytes:  getEnvInt("ERROR_REPORT_MAX_BATCH_BYTES", DefaultErrorReportMaxBatchBytes),
		ErrorReportMaxQueueSize:   getEnvInt("ERROR_REPORT_MAX_QUEUE_SIZE", 1000),
		ErrorReportHTTPTimeout:    getEnvDuration("ERROR_REPORT_HTTP_TIMEOUT", 10*time.Second),
		ErrorReportRetryInitial:   getEnvDuration("ERROR_REPORT_RETRY_INITIAL", DefaultErrorReportRetryInitial),
		ErrorReportRetryMax:       getEnvDuration("ERROR_REPORT_RETRY_MAX", DefaultErrorReportRetryMax),
		ErrorReportMaxAttempts:    getEnvInt("ERROR_REPORT_MAX_ATTEMPTS", DefaultErrorReportMaxAttempts),
		ErrorReportDBPath:         getEnv("ERROR_REPORT_DB_PATH", filepath.Join(persistenceDir, "error-reports.db")),
		ErrorReportDBBusyTimeout:  getEnvDuration("ERROR_REPORT_DB_BUSY_TIMEOUT", DefaultErrorReportDBBusyTimeout),
		ErrorReportSpoolDir:       getEnv("ERROR_REPORT_SPOOL_DIR", filepath.Join(persistenceDir, "diagnostic-incidents")),
		ErrorReportArtifactBytes:  getEnvInt64("ERROR_REPORT_ARTIFACT_MAX_BYTES", DefaultErrorReportArtifactMaxBytes),
		ErrorReportSpoolBytes:     getEnvInt64("ERROR_REPORT_SPOOL_MAX_BYTES", DefaultErrorReportSpoolMaxBytes),
		ErrorReportRetention:      getEnvDuration("ERROR_REPORT_RETENTION", DefaultErrorReportRetention),
		ErrorReportCollectTimeout: getEnvDuration("ERROR_REPORT_COLLECTOR_TIMEOUT", DefaultErrorReportCollectorTimeout),
		ErrorReportCollectorDocs:  getEnvInt("ERROR_REPORT_MAX_COLLECTOR_DOCS", DefaultErrorReportMaxCollectorDocs),
		ErrorReportDocumentBytes:  getEnvInt("ERROR_REPORT_MAX_DOCUMENT_BYTES", DefaultErrorReportMaxDocumentBytes),
		ErrorReportValueDepth:     getEnvInt("ERROR_REPORT_MAX_VALUE_DEPTH", DefaultErrorReportMaxValueDepth),
		ErrorReportValueItems:     getEnvInt("ERROR_REPORT_MAX_VALUE_ITEMS", DefaultErrorReportMaxValueItems),
		ErrorReportStringBytes:    getEnvInt("ERROR_REPORT_MAX_STRING_BYTES", DefaultErrorReportMaxStringBytes),
		ErrorReportEventLimit:     getEnvInt("ERROR_REPORT_EVENT_LIMIT", DefaultErrorReportEventLimit),
		ErrorReportResponseBytes:  getEnvInt("ERROR_REPORT_RESPONSE_MAX_BYTES", DefaultErrorReportResponseMaxBytes),
		ErrorReportStoredErrBytes: getEnvInt("ERROR_REPORT_STORED_ERROR_MAX_BYTES", DefaultErrorReportStoredErrorBytes),
		ErrorReportCollectorJobs:  getEnvInt("ERROR_REPORT_COLLECTOR_CONCURRENCY", DefaultErrorReportCollectorWorkers),

		// System info settings - configurable per constitution principle XI
		SysInfoDockerTimeout:                    getEnvDuration("SYSINFO_DOCKER_TIMEOUT", 10*time.Second),
		SysInfoVersionTimeout:                   getEnvDuration("SYSINFO_VERSION_TIMEOUT", 5*time.Second),
		SysInfoCacheTTL:                         getEnvDuration("SYSINFO_CACHE_TTL", 5*time.Second),
		HeartbeatDockerStatsTimeout:             getEnvDuration("HEARTBEAT_DOCKER_STATS_TIMEOUT", 5*time.Second),
		HeartbeatWorkspaceMetricsMaxContainers:  getEnvInt("HEARTBEAT_WORKSPACE_METRICS_MAX_CONTAINERS", 8),
		HeartbeatWorkspaceMetricsMaxOutputBytes: getEnvInt64("HEARTBEAT_WORKSPACE_METRICS_MAX_OUTPUT_BYTES", 64*1024),

		// Log reader/stream settings - configurable per constitution principle XI
		LogReaderTimeout:          getEnvDuration("LOG_READER_TIMEOUT", 30*time.Second),
		LogStreamPingInterval:     getEnvDuration("LOG_STREAM_PING_INTERVAL", 30*time.Second),
		LogStreamPongTimeout:      getEnvDuration("LOG_STREAM_PONG_TIMEOUT", 90*time.Second),
		LogStreamPingWriteTimeout: getEnvDuration("LOG_STREAM_PING_WRITE_TIMEOUT", DefaultLogStreamPingWriteTimeout),

		// TLS settings - configurable per constitution principle XI
		TLSCertPath: getEnv("TLS_CERT_PATH", ""),
		TLSKeyPath:  getEnv("TLS_KEY_PATH", ""),

		// Port scanning settings - configurable per constitution principle XI
		PortScanEnabled:      getEnvBool("PORT_SCAN_ENABLED", true),
		PortScanInterval:     getEnvDuration("PORT_SCAN_INTERVAL", 5*time.Second),
		PortScanExclude:      getEnv("PORT_SCAN_EXCLUDE", "22,2375,2376,8443"),
		PortScanEphemeralMin: getEnvInt("PORT_SCAN_EPHEMERAL_MIN", 32768),
		PortProxyCacheTTL:    getEnvDuration("PORT_PROXY_CACHE_TTL", 30*time.Second),

		DiagCPUSaturationThreshold: getEnvFloat("DIAG_CPU_SATURATION_THRESHOLD", 2.0),
		DiagMemExhaustedThreshold:  getEnvFloat("DIAG_MEM_EXHAUSTED_THRESHOLD", 90),
		DiagDiskFullThreshold:      getEnvFloat("DIAG_DISK_FULL_THRESHOLD", 90),

		// Deployment mode settings
		EnvironmentID:         getEnv("ENVIRONMENT_ID", ""),
		DeployBaseDir:         getEnv("DEPLOY_BASE_DIR", "/var/lib/sam-deploy"),
		DeploySigningPubKey:   getEnv("DEPLOY_SIGNING_PUB_KEY", ""),
		DeployRuntimeTimeout:  getEnvDuration("DEPLOY_RUNTIME_TIMEOUT", 15*time.Minute),
		DeployHealthTimeout:   getEnvDuration("DEPLOY_HEALTH_TIMEOUT", 5*time.Minute),
		DeployComposeCmd:      getEnv("DEPLOY_COMPOSE_CMD", "docker compose"),
		DeployACMEEmail:       getEnv("DEPLOY_ACME_EMAIL", ""),
		DeployACMECA:          getEnv("DEPLOY_ACME_CA", ""),
		DeployTeardownTimeout: getEnvDuration("DEPLOY_TEARDOWN_TIMEOUT", DefaultDeployTeardownTimeout),
		DeployAppIngress:      strings.TrimSpace(getEnv("DEPLOY_APP_INGRESS", "")),

		DeployArtifactDialTimeout:           getEnvDuration("DEPLOY_ARTIFACT_DIAL_TIMEOUT", DefaultDeployArtifactDialTimeout),
		DeployArtifactTLSHandshakeTimeout:   getEnvDuration("DEPLOY_ARTIFACT_TLS_HANDSHAKE_TIMEOUT", DefaultDeployArtifactTLSHandshakeTimeout),
		DeployArtifactResponseHeaderTimeout: getEnvDuration("DEPLOY_ARTIFACT_RESPONSE_HEADER_TIMEOUT", DefaultDeployArtifactResponseHeaderTimeout),
		DeployArtifactIdleTimeout:           getEnvDuration("DEPLOY_ARTIFACT_IDLE_TIMEOUT", DefaultDeployArtifactIdleTimeout),
		DeployApplyIdleTimeout:              getEnvDuration("DEPLOY_APPLY_IDLE_TIMEOUT", DefaultDeployApplyIdleTimeout),
		ComposeOutputRetentionBytes:         composeOutputRetentionBytes,
		DeployPublishHeartbeatInterval:      getEnvDuration("DEPLOY_PUBLISH_HEARTBEAT_INTERVAL", DefaultDeployPublishHeartbeatInterval),
		DeployBuildPublishTimeout:           getEnvDuration("DEPLOY_BUILD_PUBLISH_TIMEOUT", DefaultDeployBuildPublishTimeout),
		BuildContextMaxActivePerWorkspace:   getEnvInt("BUILD_CONTEXT_MAX_ACTIVE_PER_WORKSPACE", DEFAULT_BUILD_CONTEXT_MAX_ACTIVE_PER_WORKSPACE),
		BuildContextCallbackMaxAttempts:     getEnvInt("BUILD_CONTEXT_CALLBACK_MAX_ATTEMPTS", DefaultBuildContextCallbackMaxAttempts),
		BuildContextCallbackRetryDelay:      getEnvDuration("BUILD_CONTEXT_CALLBACK_RETRY_DELAY", DefaultBuildContextCallbackRetryDelay),
		DeployPreflightCommandTimeout:       getEnvDuration("DEPLOY_PREFLIGHT_COMMAND_TIMEOUT", DefaultDeployPreflightCommandTimeout),
	}

	// Derive TLS enabled state from cert/key paths
	certSet := cfg.TLSCertPath != ""
	keySet := cfg.TLSKeyPath != ""
	if certSet != keySet {
		return nil, fmt.Errorf(
			"TLS misconfiguration: TLS_CERT_PATH and TLS_KEY_PATH must both be set or both be empty "+
				"(cert=%q, key=%q)", cfg.TLSCertPath, cfg.TLSKeyPath)
	}
	cfg.TLSEnabled = certSet && keySet

	if cfg.TLSEnabled {
		if _, err := os.Stat(cfg.TLSCertPath); err != nil {
			return nil, fmt.Errorf("TLS_CERT_PATH %q: %w", cfg.TLSCertPath, err)
		}
		if _, err := os.Stat(cfg.TLSKeyPath); err != nil {
			return nil, fmt.Errorf("TLS_KEY_PATH %q: %w", cfg.TLSKeyPath, err)
		}
	}

	// Strict: a typo must not silently move Caddy to the default port.
	appIngressPort, err := getEnvInt64Strict("DEPLOY_APP_INGRESS_PORT", DefaultDeployAppIngressPort)
	if err != nil {
		return nil, err
	}
	cfg.DeployAppIngressPort = int(appIngressPort)
	// A typo must not fall back to public automatic HTTPS on a node that has no public ingress.
	if cfg.DeployAppIngress != "" && cfg.DeployAppIngress != DeployAppIngressTunnel {
		return nil, fmt.Errorf("DEPLOY_APP_INGRESS must be empty or %q (got %q)", DeployAppIngressTunnel, cfg.DeployAppIngress)
	}
	if cfg.DeployAppIngress == DeployAppIngressTunnel {
		if cfg.DeployAppIngressPort < 1 || cfg.DeployAppIngressPort > 65535 {
			return nil, fmt.Errorf("DEPLOY_APP_INGRESS_PORT must be 1-65535 (got %d)", cfg.DeployAppIngressPort)
		}
		if cfg.DeployAppIngressPort == cfg.Port {
			return nil, fmt.Errorf("DEPLOY_APP_INGRESS_PORT must differ from VM_AGENT_PORT (%d)", cfg.Port)
		}
	}

	// Validate required fields
	if cfg.ControlPlaneURL == "" {
		return nil, fmt.Errorf("CONTROL_PLANE_URL is required")
	}

	// Derive JWKS endpoint if not set
	if cfg.JWKSEndpoint == "" {
		cfg.JWKSEndpoint = cfg.ControlPlaneURL + "/.well-known/jwks.json"
	}

	// Derive JWT issuer from control plane URL if not explicitly set
	if cfg.JWTIssuer == "" {
		cfg.JWTIssuer = cfg.ControlPlaneURL
	}

	// Derive allowed origins from control plane URL if not explicitly set
	if len(cfg.AllowedOrigins) == 0 {
		// Extract base domain from control plane URL to allow workspace subdomains
		// e.g., https://api.example.com -> allow *.example.com
		cfg.AllowedOrigins = deriveAllowedOrigins(cfg.ControlPlaneURL)
	}

	// Validate Role enum
	switch cfg.Role {
	case RoleWorkspace, RoleDeployment, RoleStandalone:
		// valid
	default:
		return nil, fmt.Errorf("NODE_ROLE must be %q, %q, or %q, got %q", RoleWorkspace, RoleDeployment, RoleStandalone, cfg.Role)
	}

	// Validate TaskMode enum (workspace mode only)
	switch cfg.TaskMode {
	case TaskModeTask, TaskModeConversation:
		// valid
	default:
		return nil, fmt.Errorf("TASK_MODE must be %q or %q, got %q", TaskModeTask, TaskModeConversation, cfg.TaskMode)
	}

	if cfg.NodeID == "" {
		return nil, fmt.Errorf("NODE_ID is required")
	}
	if cfg.ACPCheckpointPreemptGrace < 0 {
		return nil, fmt.Errorf("ACP_CHECKPOINT_PREEMPT_GRACE must be non-negative")
	}
	if cfg.ACPCheckpointPreemptMaxGrace <= 0 {
		return nil, fmt.Errorf("ACP_CHECKPOINT_PREEMPT_MAX_GRACE must be positive")
	}
	if cfg.ACPCheckpointPreemptGrace > cfg.ACPCheckpointPreemptMaxGrace {
		return nil, fmt.Errorf("ACP_CHECKPOINT_PREEMPT_GRACE must not exceed ACP_CHECKPOINT_PREEMPT_MAX_GRACE")
	}
	if cfg.ACPCheckpointRolloverTimeout <= 0 {
		return nil, fmt.Errorf("ACP_CHECKPOINT_ROLLOVER_TIMEOUT must be positive")
	}
	if cfg.MaxWorktreesPerWorkspace < 1 {
		cfg.MaxWorktreesPerWorkspace = 1
	}
	if cfg.WorktreeCacheTTL <= 0 {
		cfg.WorktreeCacheTTL = 5 * time.Second
	}

	if err := cfg.validateEvictionParkTimeout(); err != nil {
		return nil, err
	}

	if cfg.Tunnel, err = loadTunnelConfig(cfg.Port); err != nil {
		return nil, err
	}

	return cfg, nil
}

// IsDeploymentMode returns true if the agent is running in deployment role.
