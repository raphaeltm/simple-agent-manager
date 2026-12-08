package server

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/websocket"
	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/gitrepo"
)

// serverEventAppender adapts the Server's appendNodeEvent method to the
// acp.EventAppender interface so the SessionHost can emit workspace events.
type serverEventAppender struct {
	server *Server
}

func (a *serverEventAppender) AppendEvent(workspaceID, level, eventType, message string, detail map[string]interface{}) {
	a.server.appendNodeEvent(workspaceID, level, eventType, message, detail)
}

func (s *Server) gitHubTokenFetcherForWorkspace(workspaceID string) func(context.Context) (string, error) {
	repository := ""
	if strings.TrimSpace(workspaceID) == strings.TrimSpace(s.config.WorkspaceID) {
		repository = s.config.Repository
	} else if runtime, ok := s.getWorkspaceRuntime(workspaceID); ok {
		repository = runtime.Repository
	}
	if !gitrepo.IsGitHubRepo(repository) {
		return nil
	}

	// Override GitTokenFetcher per-session so it targets the correct workspace's
	// git-token endpoint. The callback token is resolved at call time via
	// callbackTokenForWorkspace(), so token rotations are automatically picked up.
	// Without this override, the server-level default (nil) would leave GH_TOKEN
	// unset; the previous bug had a server-level s.fetchGitToken that silently
	// used s.config.WorkspaceID (the node-level ID) instead.
	return func(ctx context.Context) (string, error) {
		return s.fetchGitTokenForWorkspace(ctx, workspaceID, "")
	}
}

func writeSessionError(w http.ResponseWriter, statusCode int, code, message string) {
	writeJSON(w, statusCode, map[string]string{
		"error":   code,
		"message": message,
	})
}

// handleAgentWS handles WebSocket connections for ACP agent communication.
// Multiple viewers can connect to the same session simultaneously.
// The agent process lives in a SessionHost which persists independently of
// any browser connection — it is only stopped via an explicit Stop API call.
func (s *Server) handleAgentWS(w http.ResponseWriter, r *http.Request) {
	workspaceID := s.resolveWorkspaceIDForWebsocket(r)
	if workspaceID == "" {
		writeSessionError(w, http.StatusBadRequest, "workspace_required", "Missing workspace route")
		return
	}

	_, ok := s.authenticateWorkspaceWebsocket(w, r, workspaceID)
	if !ok {
		return
	}

	runtime := s.upsertWorkspaceRuntimeForAttach(workspaceID)
	if !s.requireWorkspaceReconnectState(w, r, runtime) {
		return
	}

	requestedSessionID := strings.TrimSpace(r.URL.Query().Get("sessionId"))
	idempotencyKey := strings.TrimSpace(r.URL.Query().Get("idempotencyKey"))
	autoCreateSession := requestedSessionID == ""

	if autoCreateSession {
		requestedSessionID = "session-" + randomEventID()
	}

	session, exists := s.agentSessions.Get(workspaceID, requestedSessionID)
	if !exists {
		created, _, err := s.agentSessions.Create(workspaceID, requestedSessionID, "", idempotencyKey)
		if err != nil {
			writeSessionError(w, http.StatusConflict, "session_create_failed", err.Error())
			return
		}
		session = created

		// Hydrate AcpSessionID from SQLite persistence if available.
		if s.store != nil {
			if tabs, tabErr := s.store.ListTabs(workspaceID); tabErr == nil {
				for _, tab := range tabs {
					if tab.ID == requestedSessionID && tab.AcpSessionID != "" {
						session.AcpSessionID = tab.AcpSessionID
						session.AgentType = tab.AgentID
						if updateErr := s.agentSessions.UpdateAcpSessionID(workspaceID, requestedSessionID, tab.AcpSessionID, tab.AgentID); updateErr != nil {
							slog.Error("Failed to hydrate AcpSessionID in session manager", "workspace", workspaceID, "sessionId", requestedSessionID, "error", updateErr)
						}
						slog.Info("Hydrated AcpSessionID from SQLite",
							"workspace", workspaceID, "acpSessionId", tab.AcpSessionID, "agentType", tab.AgentID, "sessionId", requestedSessionID)
						break
					}
				}
			}
		}

		if autoCreateSession {
			s.appendNodeEvent(workspaceID, "info", "agent.session_created", "Agent session created for websocket attach", map[string]interface{}{
				"sessionId": requestedSessionID,
			})
		} else {
			s.appendNodeEvent(workspaceID, "warn", "agent.session_recovered", "Agent session was missing on node and has been recreated", map[string]interface{}{
				"sessionId": requestedSessionID,
			})
		}
	}

	// Auto-resume suspended sessions on WebSocket attach. This handles the case
	// where the control plane's resumeAgentSessionOnNode() call failed (best-effort)
	// but the browser is now trying to connect via WebSocket.
	if session.Status == agentsessions.StatusSuspended {
		resumed, resumeErr := s.agentSessions.Resume(workspaceID, requestedSessionID)
		if resumeErr != nil {
			// A concurrent WebSocket may have already resumed. Re-read and continue
			// if the session is now running.
			refreshed, exists := s.agentSessions.Get(workspaceID, requestedSessionID)
			if exists && refreshed.Status == agentsessions.StatusRunning {
				session = refreshed
				slog.Info("Session already resumed by concurrent connection", "workspace", workspaceID, "session", requestedSessionID)
			} else {
				slog.Warn("Auto-resume on WebSocket attach failed", "workspace", workspaceID, "session", requestedSessionID, "error", resumeErr)
				writeSessionError(w, http.StatusConflict, "session_not_running", "Requested session is suspended and could not be resumed")
				return
			}
		} else {
			session = resumed
			slog.Info("Auto-resumed suspended session on WebSocket attach", "workspace", workspaceID, "session", requestedSessionID)
		}
	}

	if session.Status != agentsessions.StatusRunning {
		writeSessionError(w, http.StatusConflict, "session_not_running", "Requested session is not running")
		return
	}

	// Get or create SessionHost for this session.
	// The SessionHost persists independently of any WebSocket connection.
	hostKey := workspaceID + ":" + requestedSessionID
	requestedWorktree := strings.TrimSpace(r.URL.Query().Get("worktree"))
	host := s.getOrCreateSessionHost(hostKey, workspaceID, requestedSessionID, session, runtime, requestedWorktree)
	if host == nil {
		writeSessionError(w, http.StatusConflict, "session_initializing", "Workspace session bootstrap is in progress")
		return
	}

	upgrader := s.createUpgrader()
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		slog.Error("ACP WebSocket upgrade failed", "error", err)
		return
	}

	// Post-upgrade race check: if session was stopped between request and upgrade
	postUpgradeSession, postUpgradeExists := s.agentSessions.Get(workspaceID, requestedSessionID)
	if !postUpgradeExists || postUpgradeSession.Status != agentsessions.StatusRunning {
		_ = conn.WriteJSON(map[string]string{
			"error":   "session_not_running",
			"message": "Requested session is not running",
		})
		_ = conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "session_not_running"),
			time.Now().Add(5*time.Second),
		)
		_ = conn.Close()
		return
	}

	// Attach as a viewer — multiple viewers can connect simultaneously.
	// The SessionHost replays all buffered messages to the new viewer.
	viewerID := "viewer-" + randomEventID()
	viewer := host.AttachViewer(viewerID, conn)
	if viewer == nil {
		// Session was stopped between getOrCreate and attach
		_ = conn.WriteJSON(map[string]string{
			"error":   "session_not_running",
			"message": "Session was stopped",
		})
		_ = conn.Close()
		return
	}

	// Create thin Gateway relay (reads WebSocket messages, routes to SessionHost)
	gateway := acp.NewGateway(host, conn, viewerID, viewer.Done())

	s.appendNodeEvent(workspaceID, "info", "agent.websocket_connected", "Agent WebSocket connected", map[string]interface{}{
		"sessionId":          requestedSessionID,
		"viewerId":           viewerID,
		"viewerCount":        host.ViewerCount(),
		"hasPreviousSession": session.AcpSessionID != "",
		"previousAcpSession": session.AcpSessionID,
		"previousAgentType":  session.AgentType,
	})

	// Run the gateway read loop (blocks until WebSocket closes)
	gateway.Run(context.Background())

	// Detach the viewer — agent continues running in the SessionHost
	host.DetachViewer(viewerID)

	s.appendNodeEvent(workspaceID, "info", "agent.websocket_disconnected", "Agent WebSocket disconnected", map[string]interface{}{
		"sessionId":   requestedSessionID,
		"viewerId":    viewerID,
		"viewerCount": host.ViewerCount(),
	})
}

// getOrCreateSessionHost returns an existing SessionHost or creates a new one.
func (s *Server) getOrCreateSessionHost(hostKey, workspaceID, sessionID string, session agentsessions.Session, runtime *WorkspaceRuntime, requestedWorktree string) *acp.SessionHost {
	return s.getOrCreateSessionHostForRestore(hostKey, workspaceID, sessionID, session, runtime, requestedWorktree, sessionHostCreationOptions{})
}

type sessionHostCreationOptions struct {
	restoreOwner bool
	// Non-nil only after headless resume validated the live container and cwd
	// under the workspace lifecycle lock. That path must never re-enter recovery.
	resumeWorkDir *string
}

func (s *Server) getOrCreateSessionHostForRestore(hostKey, workspaceID, sessionID string, session agentsessions.Session, runtime *WorkspaceRuntime, requestedWorktree string, options sessionHostCreationOptions) *acp.SessionHost {
	// Fast path: check if host already exists.
	s.sessionHostMu.Lock()
	if s.isEvictionFinalizing(workspaceID) || (!options.restoreOwner && (s.workspaceRestorePendingLocked(workspaceID) || s.workspaceCreationPendingLocked(workspaceID))) {
		s.sessionHostMu.Unlock()
		return nil
	}
	if host, ok := s.sessionHosts[hostKey]; ok {
		s.sessionHostMu.Unlock()
		return host
	}
	s.sessionHostMu.Unlock()

	// Pre-fetch MCP servers from SQLite outside the lock to avoid holding
	// sessionHostMu during I/O (Go specialist review finding).
	var prefetchedMcpServers []acp.McpServerEntry
	if s.store != nil {
		if persisted, err := s.store.GetSessionMcpServers(workspaceID, sessionID); err == nil && len(persisted) > 0 {
			prefetchedMcpServers = fromPersistedMcpServers(persisted)
		} else if err != nil {
			slog.Warn("Failed to read MCP servers from SQLite",
				"workspace", workspaceID, "sessionId", sessionID, "error", err)
		}
	}

	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	if s.isEvictionFinalizing(workspaceID) || (!options.restoreOwner && (s.workspaceRestorePendingLocked(workspaceID) || s.workspaceCreationPendingLocked(workspaceID))) {
		return nil
	}

	// Re-check after re-acquiring lock (double-checked locking).
	if host, ok := s.sessionHosts[hostKey]; ok {
		return host
	}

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

	cfg.GitTokenFetcher = s.gitHubTokenFetcherForWorkspace(workspaceID)
	var runtimeAssetsProvider acp.RuntimeAssetsProvider

	// Use per-workspace message reporter to prevent cross-workspace contamination.
	// Lock ordering: sessionHostMu → messageReportersMu → Reporter.mu
	// and: callbackTokenMu → messageReportersMu → Reporter.mu
	// Never acquire sessionHostMu while holding messageReportersMu.
	if !s.controlPlaneCallbacksStopped() {
		s.messageReportersMu.Lock()
		if r, ok := s.messageReporters[workspaceID]; ok {
			cfg.MessageReporter = &messageReporterAdapter{r: r}
		}
		s.messageReportersMu.Unlock()
	} else {
		s.messageReportersMu.RLock()
		r, ok := s.messageReporters[workspaceID]
		s.messageReportersMu.RUnlock()
		if ok {
			r.MarkTerminal(terminalControlPlaneCallbackReason)
		}
	}
	cfg.SessionManager = s.agentSessions
	cfg.TabStore = s.store
	cfg.TabLastPromptStore = s.store
	cfg.SessionLastPromptManager = s.agentSessions
	cfg.EventAppender = &serverEventAppender{server: s}
	cfg.CredentialSyncer = s
	cfg.ToolLifecycleObserver = s.resourceHistoryObserverForWorkspace(workspaceID)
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
	if runtime != nil {
		if resolver := s.ptyManagerContainerResolverForLabel(runtime.ContainerLabelValue); resolver != nil && options.resumeWorkDir == nil {
			if _, resolveErr := resolver(); !options.restoreOwner && isContainerUnavailableError(resolveErr) {
				slog.Warn("SessionHost detected unavailable container, attempting recovery", "workspace", workspaceID, "error", resolveErr)
				if recoverErr := s.recoverWorkspaceRuntime(context.Background(), runtime); recoverErr != nil {
					slog.Error("SessionHost recovery failed", "workspace", workspaceID, "error", recoverErr)
				}
			}
		}
		if workDir := strings.TrimSpace(runtime.ContainerWorkDir); workDir != "" {
			cfg.ContainerWorkDir = workDir
		}
		if user := strings.TrimSpace(runtime.ContainerUser); user != "" {
			cfg.ContainerUser = user
		}
		if options.resumeWorkDir != nil {
			cfg.ContainerWorkDir = *options.resumeWorkDir
		}
		if requestedWorktree != "" {
			containerID, defaultWorkDir, user, resolveErr := s.resolveContainerForWorkspace(workspaceID)
			if resolveErr == nil {
				if effectiveWorkDir, err := s.resolveExplicitWorktreeWorkDir(context.Background(), workspaceID, containerID, user, defaultWorkDir, requestedWorktree); err == nil {
					cfg.ContainerWorkDir = effectiveWorkDir
				}
			}
		}
		if resolver := s.ptyManagerContainerResolverForLabel(runtime.ContainerLabelValue); resolver != nil {
			cfg.ContainerResolver = resolver
		}
		// Standalone sessions apply all runtime assets. VM devcontainers still get
		// their normal assets at bootstrap; they fetch only the per-session Codex
		// candidate selector from this provider, bound to sessionID above.
		if s.config != nil {
			runtimeAssetsProvider = s.runtimeAssetsProviderForWorkspaceSession(workspaceID, sessionID)
		}
	}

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

	hostCfg := acp.SessionHostConfig{
		GatewayConfig:         cfg,
		MessageBufferSize:     s.config.ACPMessageBufferSize,
		ViewerSendBuffer:      s.config.ACPViewerSendBuffer,
		StderrBufferBytes:     s.config.ACPStderrBufferBytes,
		NotifSerializeTimeout: s.config.ACPNotifSerializeTimeout,
		RuntimeAssetsProvider: runtimeAssetsProvider,
	}
	host := acp.NewSessionHost(hostCfg)
	if interactionConfig, ok := s.sessionManualInteractionConfig[hostKey]; ok {
		host.ConfigureAcpInteractions(interactionConfig)
	}
	s.sessionHosts[hostKey] = host

	slog.Info("SessionHost created", "workspace", workspaceID, "sessionId", sessionID,
		"mcpServers", len(cfg.McpServers),
		"modelOverride", cfg.ModelOverride, "permissionModeOverride", cfg.PermissionModeOverride, "effortOverride", cfg.EffortOverride)
	return host
}
