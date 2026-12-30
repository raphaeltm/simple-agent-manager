package server

import (
	"context"
	"log/slog"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/config"
)

// Configuration helpers run under the factory's sessionHostMu. Persisted MCP
// prefetch and container recovery precede that lock; recovery owns lifecycle.
func (s *Server) loadSessionHostMcpServers(workspaceID, sessionID string) []acp.McpServerEntry {
	var prefetchedMcpServers []acp.McpServerEntry
	if s.store != nil {
		if persisted, err := s.store.GetSessionMcpServers(workspaceID, sessionID); err == nil && len(persisted) > 0 {
			prefetchedMcpServers = fromPersistedMcpServers(persisted)
		} else if err != nil {
			slog.Warn("Failed to read MCP servers from SQLite",
				"workspace", workspaceID, "sessionId", sessionID, "error", err)
		}
	}

	return prefetchedMcpServers
}

func (s *Server) sessionHostGatewayConfig(workspaceID, sessionID string, session agentsessions.Session, runtime *WorkspaceRuntime) acp.GatewayConfig {
	cfg := s.acpConfig
	cfg.WorkspaceID = workspaceID
	cfg.SessionID = sessionID
	// Activity is project-scoped. Never inherit the boot workspace's project on
	// a shared node; bind every SessionHost to its owning workspace runtime.
	cfg.ProjectID = ""
	if runtime != nil {
		cfg.ProjectID = strings.TrimSpace(runtime.ProjectID)
	}
	cfg.OnPromptComplete = nil
	cfg.OnPromptCompleteWithContext = nil

	cfg.GitHubProject = s.isGitHubWorkspace(workspaceID)

	chatSessionID := session.RoutedChatSessionID()
	if chatSessionID == "" && runtime != nil {
		chatSessionID = runtime.ChatSessionID
	}
	// Use per-workspace message reporter to prevent cross-workspace contamination.
	// Lock ordering: sessionHostMu → nodeCallbackMu → messageReportersMu → Reporter.mu
	// and: callbackTokenMu → messageReportersMu → Reporter.mu
	// Never acquire sessionHostMu while holding messageReportersMu.
	s.nodeCallbackMu.Lock()
	s.messageReportersMu.Lock()
	if r, ok := s.messageReporters[workspaceID]; ok {
		if s.controlPlaneCallbacksStopped() {
			r.PauseNodeCallbacks()
		}
		boundChat, bindErr := r.BindProducer(sessionID, chatSessionID)
		// A restored tab can still belong to an older chat. Keep its relay
		// bound to the same persisted identity as its messages.
		chatSessionID = boundChat
		cfg.MessageReporter = &messageReporterAdapter{r: r, chatSessionID: boundChat, bindingError: bindErr}
	}
	s.messageReportersMu.Unlock()
	s.nodeCallbackMu.Unlock()
	cfg.SessionManager = s.agentSessions
	cfg.TabStore = s.store
	cfg.TabLastPromptStore = s.store
	cfg.SessionLastPromptManager = s.agentSessions
	cfg.EventAppender = &serverEventAppender{server: s}
	cfg.CredentialSyncer = s
	cfg.ToolLifecycleObserver = resourceHistoryObserver{
		server: s, workspaceID: strings.TrimSpace(workspaceID), chatSessionID: strings.TrimSpace(chatSessionID),
	}
	// Disable auto-suspend for both conversation and task mode. Viewer presence
	// is not the right lifecycle signal — the correct shutdown mechanisms are:
	// 1. 15-min DO alarm after last agent activity (control-plane side)
	// 2. Control-plane stall classification and task absolute ceiling
	// 3. 2-hour workspace idle timeout
	// 4. Orphan workspace cron sweep
	// 5. 4-hour max node lifetime
	cfg.IdleSuspendTimeout = 0
	// OnSuspend registered defensively — unreachable while IdleSuspendTimeout is 0
	// (DetachViewer guards timer creation with IdleSuspendTimeout > 0).
	cfg.OnSuspend = func(wsID, sessID string) {
		s.handleAutoSuspend(wsID, sessID)
	}

	if session.AcpSessionID != "" {
		cfg.PreviousAcpSessionID = session.AcpSessionID
		cfg.PreviousAgentType = session.AgentType
		slog.Info("SessionHost created with previous ACP session ID",
			"workspace", workspaceID, "acpSessionId", session.AcpSessionID, "agentType", session.AgentType)
	}
	if callbackToken := s.callbackTokenForWorkspace(workspaceID); callbackToken != "" {
		cfg.CallbackToken = callbackToken
	}

	return cfg
}

func (s *Server) configureSessionHostTask(cfg *acp.GatewayConfig, hostKey, workspaceID, sessionID string, session agentsessions.Session, runtime *WorkspaceRuntime) {
	taskCtx, hasTaskCtx := s.sessionHostTaskContext(hostKey, workspaceID)
	cfg.TaskManaged = hasTaskCtx && strings.TrimSpace(taskCtx.TaskID) != ""
	if cfg.ProjectID == "" && hasTaskCtx {
		cfg.ProjectID = strings.TrimSpace(taskCtx.ProjectID)
	}
	if cfg.ProjectID == "" && s.config != nil && workspaceID == strings.TrimSpace(s.config.WorkspaceID) {
		cfg.ProjectID = strings.TrimSpace(s.config.ProjectID)
	}
	var sessionTask *taskCallbackContext
	if hasTaskCtx {
		sessionTask = &taskCtx
	}
	cfg.SAMEnvFallback = s.sessionSAMEnvFallback(workspaceID, runtime, sessionTask, session.RoutedChatSessionID())
	if hasTaskCtx && s.config != nil && taskCtx.ProjectID != "" && taskCtx.TaskID != "" && taskCtx.WorkspaceID != "" {
		cfg.OnPromptComplete = s.makeTaskCompletionCallbackForSession(sessionID, s.config.ControlPlaneURL, taskCtx.ProjectID, taskCtx.TaskID, taskCtx.WorkspaceID, taskCtx.TaskMode)
		cfg.OnPromptCompleteWithContext = func(reason string, err error, completion acp.PromptCompletionContext) {
			s.makeTaskCompletionCallbackForSession(sessionID,
				s.config.ControlPlaneURL,
				taskCtx.ProjectID,
				taskCtx.TaskID,
				taskCtx.WorkspaceID,
				taskCtx.TaskMode, completion,
			)(reason, err)
		}
		slog.Info("Task completion callback bound to session",
			"workspace", workspaceID,
			"sessionId", sessionID,
			"taskId", taskCtx.TaskID,
			"taskMode", taskCtx.TaskMode,
		)
	}

}

func (s *Server) configureSessionHostRuntime(cfg *acp.GatewayConfig, workspaceID, sessionID string, runtime *WorkspaceRuntime, requestedWorktree string, options sessionHostCreationOptions) acp.RuntimeAssetsProvider {
	if runtime == nil {
		return nil
	}
	var runtimeAssetsProvider acp.RuntimeAssetsProvider
	if workDir := strings.TrimSpace(runtime.ContainerWorkDir); workDir != "" {
		cfg.ContainerWorkDir = workDir
	}
	if user := strings.TrimSpace(runtime.ContainerUser); user != "" {
		cfg.ContainerUser = user
	}
	if options.resumeWorkDir != nil {
		cfg.ContainerWorkDir = *options.resumeWorkDir
	}
	s.configureLegacySessionHostWorktree(cfg, workspaceID, requestedWorktree)
	if resolver := s.containerResolverForLabel(runtime.ContainerLabelValue); resolver != nil {
		cfg.ContainerResolver = resolver
	}
	// Every fresh agent process gets the current project/profile/skill env,
	// including on existing VM containers. VM runtime files remain bootstrap-only.
	// Bind the provider to this session so profile selection stays per-session.
	if s.config != nil {
		runtimeAssetsProvider = s.runtimeAssetsProviderForWorkspaceSession(workspaceID, sessionID)
	}
	return runtimeAssetsProvider
}

func (s *Server) configureSessionHostOverrides(cfg *acp.GatewayConfig, hostKey, workspaceID, sessionID string, prefetchedMcpServers []acp.McpServerEntry) {
	// Inject per-session MCP servers. Check in-memory map first (fast path),
	// then use pre-fetched SQLite data (survives VM agent restart / race conditions).
	if mcpServers, ok := s.sessionMcpServers[hostKey]; ok && len(mcpServers) > 0 {
		cfg.McpServers = mcpServers
	} else if len(prefetchedMcpServers) > 0 {
		cfg.McpServers = prefetchedMcpServers
		// Backfill in-memory map so subsequent lookups are fast
		s.sessionMcpServers[hostKey] = prefetchedMcpServers
		slog.Info("MCP servers recovered from SQLite",
			"workspace", workspaceID, "sessionId", sessionID, "count", len(prefetchedMcpServers))
	}

	// Inject per-session profile overrides (model/permissionMode/opencode from agent profiles).
	if ovr, ok := s.sessionProfileOvr[hostKey]; ok {
		cfg.SettingsResolved = ovr.SettingsResolved
		cfg.ModelOverride = ovr.Model
		cfg.PermissionModeOverride = ovr.PermissionMode
		cfg.EffortOverride = ovr.Effort
		cfg.OpencodeProviderOverride = ovr.OpencodeProvider
		cfg.OpencodeBaseURLOverride = ovr.OpencodeBaseURL
	}

}

func (s *Server) sessionHostTaskContext(hostKey, workspaceID string) (taskCallbackContext, bool) {
	taskCtx, hasTaskCtx := s.sessionTaskCtx[hostKey]
	if !hasTaskCtx && s.config != nil && s.config.TaskID != "" && s.config.ProjectID != "" && workspaceID == strings.TrimSpace(s.config.WorkspaceID) {
		taskMode := strings.TrimSpace(s.config.TaskMode)
		if taskMode == "" {
			taskMode = config.TaskModeTask
		}
		taskCtx = taskCallbackContext{
			ProjectID:   strings.TrimSpace(s.config.ProjectID),
			TaskID:      strings.TrimSpace(s.config.TaskID),
			WorkspaceID: workspaceID,
			TaskMode:    taskMode,
		}
		hasTaskCtx = true
	}

	return taskCtx, hasTaskCtx
}

// Caller holds workspace lifecycle and MUST NOT hold sessionHostMu.
func (s *Server) recoverSessionHostContainer(ctx context.Context, runtime *WorkspaceRuntime, workspaceID string, options sessionHostCreationOptions) {
	if options.restoreOwner || options.resumeWorkDir != nil {
		return
	}
	if resolver := s.containerResolverForLabelContext(runtime.ContainerLabelValue); resolver != nil {
		if _, resolveErr := resolver(ctx); isContainerUnavailableError(resolveErr) {
			slog.Warn("SessionHost detected unavailable container, attempting recovery", "workspace", workspaceID, "error", resolveErr)
			if recoverErr := s.recoverWorkspaceRuntimeLocked(ctx, runtime); recoverErr != nil {
				slog.Error("SessionHost recovery failed", "workspace", workspaceID, "error", recoverErr)
			}
		}
	}
}

// endPreviousAgents runs before the first coding agent this process starts in a workspace that was
// there before it. The caller owns the workspace lifecycle lock, and no agent of this process runs in
// the container yet. Two agents must never work in the same files, so an error means: not now.
func (s *Server) endPreviousAgents(ctx context.Context, runtime *WorkspaceRuntime) error {
	// The flag is read and cleared under workspaceMu, because sleep, eviction and resource history
	// copy the whole workspace under it. The lifecycle lock keeps two sweeps from overlapping.
	s.workspaceMu.RLock()
	previous := runtime.PreviousAgents
	s.workspaceMu.RUnlock()
	if !previous {
		return nil
	}
	// Host setup restarts Docker, which would cut off both this and the new agent.
	if err := s.waitForSystemProvisioning(ctx); err != nil {
		return err
	}
	containerID, err := previousAgentsContainer(ctx, s, runtime)
	if err != nil || containerID == "" {
		return err
	}
	ended, err := endPreviousContainerAgents(ctx, containerID)
	if err != nil {
		return err
	}
	s.workspaceMu.Lock()
	runtime.PreviousAgents = false
	s.workspaceMu.Unlock()
	if ended > 0 {
		slog.Info("Ended the coding agent an earlier run left in the workspace", "workspace", runtime.ID, "processes", ended)
	}
	return nil
}

// previousAgentsContainer is the workspace's container, or none when agents do not run in one.
var previousAgentsContainer = func(ctx context.Context, s *Server, runtime *WorkspaceRuntime) (string, error) {
	resolver := s.containerResolverForLabelContext(runtime.ContainerLabelValue)
	if resolver == nil {
		return "", nil
	}
	return resolver(ctx)
}

var endPreviousContainerAgents = func(ctx context.Context, containerID string) (int, error) {
	return acp.EndPreviousContainerAgents(ctx, "", containerID, 0)
}

func (s *Server) configureLegacySessionHostWorktree(cfg *acp.GatewayConfig, workspaceID, requestedWorktree string) {
	if requestedWorktree != "" {
		containerID, defaultWorkDir, user, resolveErr := s.resolveContainerForWorkspace(workspaceID)
		if resolveErr == nil {
			if effectiveWorkDir, err := s.resolveExplicitWorktreeWorkDir(context.Background(), workspaceID, containerID, user, defaultWorkDir, requestedWorktree); err == nil {
				cfg.ContainerWorkDir = effectiveWorkDir
			}
		}
	}
}
