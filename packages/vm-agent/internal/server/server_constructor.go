package server

import (
	"fmt"
	"log/slog"
	"net/http"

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
	"github.com/workspace/vm-agent/internal/ports"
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

	// Session cookies are host-only (see auth.SessionManager.sessionCookie).
	sessionManager := auth.NewSessionManagerWithConfig(auth.SessionManagerConfig{
		CookieName:      cfg.CookieName,
		Secure:          cfg.CookieSecure,
		TTL:             cfg.SessionTTL,
		CleanupInterval: cfg.SessionCleanupInterval,
		MaxSessions:     cfg.SessionMaxCount,
	})

	containerContext := newServerContainerContext(cfg)

	// Create error reporter for sending VM agent errors to CF observability.
	errorReporter := errorreport.New(firstNonEmpty(cfg.NodeControlPlaneURL, cfg.ControlPlaneURL), cfg.NodeID, cfg.CallbackToken, errorreport.Config{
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
	var agentCopies *acp.AgentCopies
	if !cfg.IsStandaloneMode() {
		agentCopies = acp.NewAgentCopies(acp.AgentCopyConfig{
			Dir:            cfg.AgentCopyDir,
			PrepareTimeout: cfg.AgentCopyPrepareTimeout,
			InstallTimeout: cfg.AgentCopyInstallTimeout,
			MinFreeBytes:   cfg.AgentCopyMinFreeBytes,
		})
	}

	// Build ACP gateway configuration
	acpGatewayConfig := acp.GatewayConfig{
		AgentCredentialRetry:             cfg.AgentCredentialRetry,
		AgentCredentialRequestTimeout:    cfg.AgentCredentialRequestTimeout,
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
		ContainerResolver:                containerContext.resolver,
		ContainerUser:                    containerContext.user,
		ContainerWorkDir:                 containerContext.workDir,
		ProcessLauncher:                  processLauncher,
		CodexRuntimeInstallTimeout:       cfg.CodexRuntimeInstallTimeout,
		CodexRuntimeInstallKillGrace:     cfg.CodexRuntimeInstallKillGrace,
		AgentCopies:                      agentCopies,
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
		SamTools:                         samToolsConfig(cfg),
	}

	store, err := openServerPersistence(cfg, errorReporter)
	if err != nil {
		return nil, err
	}
	messageReporters := newBootMessageReporters(cfg, &acpGatewayConfig)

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
		containerDiscovery:  containerContext.discovery,
		portScanners:        make(map[string]*ports.Scanner),
		portDiscoveries:     make(map[string]*container.Discovery),
		callbackToken:       cfg.CallbackToken,
		callbackResumeC:     make(chan struct{}, 1),
		httpClient:          config.NewControlPlaneClient(cfg.HTTPCallbackTimeout),
		done:                make(chan struct{}),
		publishJobs:         make(map[string]publishJobState),
		applyWatchdogs:      make(map[string]chan struct{}),
		inFlightJobs:        make(map[string]struct{}),
		deployEngines:       make(map[string]*deploy.Engine),
		deployRetiring:      make(map[string]bool),
	}
	s.acpConfig.SamTools.SharedNamespaceID = s.sharedWorkspaceNamespaceID
	s.configureDevcontainerCache()
	s.sessionManualInteractionConfig = make(map[string]acp.AcpInteractionRuntimeConfig)
	if resourceGuard != nil {
		evictionController, evictionErr := s.newResourceEvictionController()
		if evictionErr != nil {
			slog.Error("Failed to configure resource eviction controller", "error", evictionErr)
		} else {
			s.resourceEviction = evictionController
		}
	}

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

	if err := s.initializeBootWorkspace(cfg); err != nil {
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
