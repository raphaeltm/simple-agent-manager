package server

import (
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"

	"github.com/google/uuid"
	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/container"
	"github.com/workspace/vm-agent/internal/deploy"
	"github.com/workspace/vm-agent/internal/errorreport"
	"github.com/workspace/vm-agent/internal/eventstore"
	"github.com/workspace/vm-agent/internal/logreader"
	"github.com/workspace/vm-agent/internal/messagereport"
	"github.com/workspace/vm-agent/internal/persistence"
	"github.com/workspace/vm-agent/internal/ports"
	"github.com/workspace/vm-agent/internal/pty"
	"github.com/workspace/vm-agent/internal/resourcehistory"
	"github.com/workspace/vm-agent/internal/resourcemon"
	"github.com/workspace/vm-agent/internal/sysinfo"
)

// New creates a new server instance.
func New(cfg *config.Config) (*Server, error) {
	// Create JWT validator with configurable issuer and audience
	jwtValidator, err := auth.NewJWTValidatorWithTimeout(cfg.JWKSEndpoint, cfg.NodeID, cfg.JWTIssuer, cfg.JWTAudience, cfg.JWKSFetchTimeout)
	if err != nil {
		return nil, fmt.Errorf("failed to create JWT validator: %w", err)
	}

	// Derive cookie domain from control plane URL for cross-subdomain sharing.
	// This allows session cookies set on ws-ABC123.example.com to also be sent
	// to ws-ABC123--3000.example.com (port proxy subdomains).
	baseDomain := config.DeriveBaseDomain(cfg.ControlPlaneURL)
	cookieDomain := ""
	if baseDomain != "" {
		cookieDomain = "." + baseDomain
	}

	// Create session manager with full configuration
	sessionManager := auth.NewSessionManagerWithConfig(auth.SessionManagerConfig{
		CookieName:      cfg.CookieName,
		Secure:          cfg.CookieSecure,
		TTL:             cfg.SessionTTL,
		CleanupInterval: cfg.SessionCleanupInterval,
		MaxSessions:     cfg.SessionMaxCount,
		CookieDomain:    cookieDomain,
	})

	// Setup container discovery for devcontainer exec
	var containerResolver pty.ContainerResolver
	var containerDiscoveryInstance *container.Discovery
	containerWorkDir := "/workspace" // host fallback
	containerUser := ""

	if cfg.IsStandaloneMode() {
		containerWorkDir = cfg.WorkspaceDir
		if containerWorkDir == "" {
			containerWorkDir = "/workspace"
		}
		slog.Info("Standalone mode enabled: PTY and ACP sessions will run locally", "workDir", containerWorkDir)
	} else if cfg.ContainerMode {
		discovery := container.NewDiscovery(container.Config{
			LabelKey:    cfg.ContainerLabelKey,
			LabelValue:  cfg.ContainerLabelValue,
			CacheTTL:    cfg.ContainerCacheTTL,
			BridgeIPTTL: cfg.PortProxyCacheTTL,
		})
		containerResolver = discovery.GetContainerID
		containerDiscoveryInstance = discovery
		containerWorkDir = cfg.ContainerWorkDir
		containerUser = cfg.ContainerUser
		slog.Info("Container mode enabled", "user", containerUser, "workDir", containerWorkDir)
	} else {
		slog.Info("Container mode disabled: PTY sessions will run on host")
	}

	// Create PTY manager
	ptyManager := pty.NewManager(pty.ManagerConfig{
		DefaultShell:       cfg.DefaultShell,
		DefaultRows:        cfg.DefaultRows,
		DefaultCols:        cfg.DefaultCols,
		WorkDir:            containerWorkDir,
		Env:                standalonePTYEnvironment(cfg, cfg.WorkspaceID),
		ContainerResolver:  containerResolver,
		ContainerUser:      containerUser,
		ProcessGroup:       cfg.IsStandaloneMode(),
		GracePeriod:        cfg.PTYOrphanGracePeriod,
		BufferSize:         cfg.PTYOutputBufferSize,
		SessionIDMaxLength: cfg.TerminalSessionIDMaxLength,
		CloseGrace:         cfg.PTYCloseGracePeriod,
	})

	// Create error reporter for sending VM agent errors to CF observability.
	errorReporter := errorreport.New(cfg.ControlPlaneURL, cfg.NodeID, cfg.CallbackToken, errorreport.Config{
		FlushInterval:    cfg.ErrorReportFlushInterval,
		MaxBatchSize:     cfg.ErrorReportMaxBatchSize,
		MaxBatchBytes:    cfg.ErrorReportMaxBatchBytes,
		MaxQueueSize:     cfg.ErrorReportMaxQueueSize,
		HTTPTimeout:      cfg.ErrorReportHTTPTimeout,
		RetryInitial:     cfg.ErrorReportRetryInitial,
		RetryMax:         cfg.ErrorReportRetryMax,
		MaxAttempts:      cfg.ErrorReportMaxAttempts,
		DBPath:           cfg.ErrorReportDBPath,
		DBBusyTimeout:    cfg.ErrorReportDBBusyTimeout,
		SpoolDir:         cfg.ErrorReportSpoolDir,
		ArtifactMaxBytes: cfg.ErrorReportArtifactBytes,
		SpoolMaxBytes:    cfg.ErrorReportSpoolBytes,
		Retention:        cfg.ErrorReportRetention,
		CollectorTimeout: cfg.ErrorReportCollectTimeout,
		MaxCollectorDocs: cfg.ErrorReportCollectorDocs,
		MaxDocumentBytes: cfg.ErrorReportDocumentBytes,
		MaxValueDepth:    cfg.ErrorReportValueDepth,
		MaxValueItems:    cfg.ErrorReportValueItems,
		MaxStringBytes:   cfg.ErrorReportStringBytes,
		ResponseMaxBytes: cfg.ErrorReportResponseBytes,
		StoredErrorBytes: cfg.ErrorReportStoredErrBytes,
		CollectorWorkers: cfg.ErrorReportCollectorJobs,
	})
	if err := errorReporter.InitError(); err != nil {
		jwtValidator.Close()
		return nil, fmt.Errorf("initialize durable error reporter: %w", err)
	}

	var processLauncher acp.ProcessLauncher
	if cfg.IsStandaloneMode() {
		processLauncher = acp.LocalLauncher{}
	}
	executionRuntimeID := uuid.NewString()

	// Build ACP gateway configuration
	acpGatewayConfig := acp.GatewayConfig{
		InitTimeoutMs:                    cfg.ACPInitTimeoutMs,
		InitializeTimeoutMs:              cfg.ACPInitializeTimeoutMs,
		NewSessionTimeoutMs:              cfg.ACPNewSessionTimeoutMs,
		LoadSessionTimeoutMs:             cfg.ACPLoadSessionTimeoutMs,
		MaxRestartAttempts:               cfg.ACPMaxRestartAttempts,
		ControlPlaneURL:                  cfg.ControlPlaneURL,
		ProjectID:                        cfg.ProjectID,
		NodeID:                           cfg.NodeID,
		RuntimeIdentity:                  executionRuntimeID,
		WorkspaceID:                      defaultWorkspaceScope(cfg.WorkspaceID, cfg.NodeID),
		CallbackToken:                    cfg.CallbackToken,
		ContainerResolver:                containerResolver,
		ContainerUser:                    containerUser,
		ContainerWorkDir:                 containerWorkDir,
		ProcessLauncher:                  processLauncher,
		GitTokenFetcher:                  nil, // set below after server construction
		CodexRuntimeInstallTimeout:       cfg.CodexRuntimeInstallTimeout,
		CodexRuntimeInstallKillGrace:     cfg.CodexRuntimeInstallKillGrace,
		FileExecTimeout:                  cfg.GitExecTimeout,
		FileMaxSize:                      cfg.GitFileMaxSize,
		ErrorReporter:                    errorReporter,
		PingInterval:                     cfg.ACPPingInterval,
		PongTimeout:                      cfg.ACPPongTimeout,
		PromptTimeout:                    cfg.ACPPromptTimeout,
		PromptCancelGracePeriod:          cfg.ACPPromptCancelGrace,
		SteerTimeout:                     cfg.ACPSteerTimeout,
		PromptRetryMaxRetries:            cfg.ACPPromptRetryMaxRetries,
		PromptRetryInitialDelay:          cfg.ACPPromptRetryInitial,
		PromptRetryMaxDelay:              cfg.ACPPromptRetryMax,
		ActivityRereportInterval:         cfg.ACPActivityRereportInterval,
		HarnessActivityReportDebounce:    cfg.ACPHarnessActivityReportDebounce,
		ClaudeHarnessLifecycleMaxBytes:   cfg.ClaudeHarnessLifecycleMaxBytes,
		ClaudeHarnessLifecycleMaxTasks:   cfg.ClaudeHarnessLifecycleMaxTasks,
		ClaudeHarnessLifecycleMaxIDBytes: cfg.ClaudeHarnessLifecycleMaxIDBytes,
		TerminalActivityReportAttempts:   cfg.ACPTerminalActivityReportAttempts,
		TerminalActivityReportBackoff:    cfg.ACPTerminalActivityReportBackoff,
		ActivityReportTimeout:            cfg.ACPActivityReportTimeout,
		UsageProbeTimeout:                cfg.ACPUsageProbeTimeout,
		OpenCodeGoUsageURL:               cfg.OpenCodeGoUsageURL,
		CredentialSyncTimeout:            cfg.ACPCredentialSyncTimeout,
		RestartAttemptTimeout:            cfg.ACPRestartAttemptTimeout,
		RecoveryWatchdogTimeout:          cfg.ACPRecoveryWatchdog,
		EvictionParkTimeout:              cfg.ACPEvictionParkTimeout,
		RestartDecayWindow:               cfg.ACPRestartDecayWindow,
		HTTPClient:                       config.NewControlPlaneClient(cfg.HTTPCallbackTimeout),
	}

	// Open persistence store for cross-device session state.
	// Ensure the parent directory exists.
	if err := os.MkdirAll(filepath.Dir(cfg.PersistenceDBPath), 0o700); err != nil {
		return nil, fmt.Errorf("create persistence directory: %w", err)
	}
	store, err := persistence.Open(cfg.PersistenceDBPath)
	if err != nil {
		return nil, fmt.Errorf("open persistence store: %w", err)
	}
	if err := os.Chmod(cfg.PersistenceDBPath, 0o600); err != nil {
		return nil, fmt.Errorf("restrict persistence store permissions: %w", err)
	}
	if cfg.CallbackToken != "" {
		if err := store.SetCallbackTokenEncryptionSecret(cfg.CallbackToken); err != nil {
			return nil, fmt.Errorf("configure persistence token encryption: %w", err)
		}
	}
	if err := store.MarkActiveJobsInterrupted(); err != nil {
		return nil, fmt.Errorf("mark interrupted vm jobs: %w", err)
	}

	// Per-workspace message reporters for chat message persistence.
	// Each workspace gets its own reporter instance with isolated outbox DB,
	// preventing cross-workspace message contamination on multi-workspace nodes.
	messageReporters := make(map[string]*messagereport.Reporter)
	if wsID, ok := bootMessageReporterWorkspaceID(cfg); ok {
		dbPath := messageReporterDBPath(cfg.PersistenceDBPath, wsID)
		msgDB, dbErr := openSQLiteDB(dbPath)
		if dbErr != nil {
			slog.Warn("Failed to open message reporter DB; chat persistence disabled", "error", dbErr)
		} else {
			msgReporterCfg := messagereport.LoadConfigFromEnv()
			msgReporterCfg.ProjectID = cfg.ProjectID
			msgReporterCfg.SessionID = cfg.ChatSessionID
			msgReporterCfg.WorkspaceID = wsID
			msgReporterCfg.Endpoint = cfg.ControlPlaneURL
			r, rErr := messagereport.New(msgDB, msgReporterCfg)
			if rErr != nil {
				slog.Warn("Failed to create message reporter; chat persistence disabled", "error", rErr)
				msgDB.Close()
			} else {
				messageReporters[wsID] = r
				// Set on acpConfig for the boot-time workspace (single-workspace path).
				acpGatewayConfig.MessageReporter = &messageReporterAdapter{r: r, chatSessionID: cfg.ChatSessionID}
				slog.Info("Message reporter enabled", "workspaceId", wsID, "projectId", cfg.ProjectID, "sessionId", cfg.ChatSessionID)
			}
		}
	} else if cfg.ProjectID != "" && cfg.ChatSessionID != "" {
		slog.Warn("Message reporter disabled until workspace context is available",
			"projectId", cfg.ProjectID,
			"sessionId", cfg.ChatSessionID,
			"nodeId", cfg.NodeID,
			"reason", "missing_workspace_id",
		)
	}

	// Wire task completion callback for task-driven workspaces.
	// When TaskID is set, the VM agent pushes uncommitted changes and POSTs
	// to the task status callback endpoint after the ACP prompt completes.
	// The callback is wired after server construction so it has access to the
	// server's workspace runtime for git operations.
	deferredTaskCallback := cfg.TaskID != "" && cfg.ProjectID != ""
	_ = deferredTaskCallback // used below after server creation

	// Create system info collector for metrics and version reporting.
	sysInfoCollector := sysinfo.NewCollector(sysinfo.CollectorConfig{
		DockerTimeout:  cfg.SysInfoDockerTimeout,
		VersionTimeout: cfg.SysInfoVersionTimeout,
		CacheTTL:       cfg.SysInfoCacheTTL,
	})

	// Open persistent event store (SQLite-backed, survives restarts).
	evStore, err := eventstore.New(cfg.EventStoreDBPath)
	if err != nil {
		slog.Error("Failed to open event store; falling back to in-memory only", "error", err)
	}

	// Start resource monitor (1-minute snapshots of CPU/memory/disk).
	resMon, err := resourcemon.New(cfg.MetricsDBPath, cfg.MetricsInterval)
	if err != nil {
		slog.Error("Failed to start resource monitor", "error", err)
	}

	resourceGuard, err := resourcemon.NewResourceGuard(resourcemon.ResourceGuardConfig{
		EventBuffer:            cfg.ResourceEventBufferSize,
		PSIPollInterval:        cfg.PSIPollInterval,
		ContainerStatsInterval: cfg.ContainerStatsInterval,
		DockerStatsTimeout:     cfg.SysInfoDockerTimeout,
		PSIThresholds: resourcemon.PSIThresholds{
			MemorySomeWarningThreshold:  cfg.PSIMemorySomeWarningThreshold,
			MemorySomeCriticalThreshold: cfg.PSIMemorySomeCriticalThreshold,
			MemoryFullWarningThreshold:  cfg.PSIMemoryFullWarningThreshold,
			MemoryFullCriticalThreshold: cfg.PSIMemoryFullCriticalThreshold,
		},
		Logger: slog.Default(),
	})
	if err != nil {
		slog.Error("Failed to configure resource guard", "error", err)
	}

	s := &Server{
		config:              cfg,
		jwtValidator:        jwtValidator,
		sessionManager:      sessionManager,
		ptyManager:          ptyManager,
		sysInfoCollector:    sysInfoCollector,
		workspaces:          make(map[string]*WorkspaceRuntime),
		buildQueue:          make(chan struct{}, configuredWorkspaceBuildQueueDepth(cfg)),
		nodeEvents:          make([]EventRecord, 0, 512),
		workspaceEvents:     make(map[string][]EventRecord),
		eventStore:          evStore,
		resourceMonitor:     resMon,
		resourceGuard:       resourceGuard,
		resourceHistories:   make(map[string]*resourcehistory.Collector),
		agentSessions:       agentsessions.NewManager(),
		acpConfig:           acpGatewayConfig,
		sessionHosts:        make(map[string]*acp.SessionHost),
		sessionMcpServers:   make(map[string][]acp.McpServerEntry),
		sessionProfileOvr:   make(map[string]profileOverrides),
		sessionTaskCtx:      make(map[string]taskCallbackContext),
		store:               store,
		executionRuntimeID:  executionRuntimeID,
		errorReporter:       errorReporter,
		messageReporters:    messageReporters,
		worktreeCache:       make(map[string]cachedWorktreeList),
		logReader:           logreader.NewReaderWithTimeout(cfg.LogReaderTimeout),
		bootLogBroadcasters: NewBootLogBroadcasterManager(),
		containerDiscovery:  containerDiscoveryInstance,
		portScanners:        make(map[string]*ports.Scanner),
		portDiscoveries:     make(map[string]*container.Discovery),
		callbackToken:       cfg.CallbackToken,
		httpClient:          config.NewControlPlaneClient(cfg.HTTPCallbackTimeout),
		done:                make(chan struct{}),
		publishJobs:         make(map[string]publishJobState),
		applyWatchdogs:      make(map[string]chan struct{}),
		inFlightJobs:        make(map[string]struct{}),
		deployEngines:       make(map[string]*deploy.Engine),
		deployRetiring:      make(map[string]bool),
	}
	s.sessionManualInteractionConfig = make(map[string]acp.AcpInteractionRuntimeConfig)
	if resourceGuard != nil {
		evictionController, evictionErr := s.newResourceEvictionController()
		if evictionErr != nil {
			slog.Error("Failed to configure resource eviction controller", "error", evictionErr)
		} else {
			s.resourceEviction = evictionController
		}
	}

	// GitTokenFetcher is intentionally left nil at the server level.
	// Each SessionHost receives a per-session closure in getOrCreateSessionHost()
	// that captures the correct workspace ID. A nil fetcher is safe: session_host.go
	// guards with `if h.config.GitTokenFetcher != nil`. Setting s.fetchGitToken
	// here would silently use the node-level workspace ID if the per-session
	// override were ever missed — nil fails visibly instead.
	// s.acpConfig.GitTokenFetcher = nil  (already the zero value)

	// Task completion callbacks are bound per SessionHost in
	// getOrCreateSessionHost(). A server-level callback would reuse boot-time
	// task/workspace IDs for later workspaces on a warm multi-workspace node.
	if deferredTaskCallback {
		slog.Info("Task completion callback context available at boot",
			"taskId", cfg.TaskID,
			"projectId", cfg.ProjectID,
			"workspaceId", cfg.WorkspaceID,
			"binding", "per_session",
		)
	}

	if err := s.initializeBootWorkspace(cfg, ptyManager); err != nil {
		return nil, err
	}
	s.configureIncidentCollectors()

	// Setup routes
	mux := http.NewServeMux()
	s.setupRoutes(mux)

	s.buildHTTPServers(mux)

	// Server-lifetime recovery reports interrupted approved jobs; execution is never replayed.
	s.startApprovedCommandRecovery()

	return s, nil
}
