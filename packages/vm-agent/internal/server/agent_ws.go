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
	host := s.getOrCreateSessionHostForRestore(r.Context(), hostKey, workspaceID, requestedSessionID, session, runtime, sessionHostCreationOptions{requestedWorktree: requestedWorktree})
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
	return s.getOrCreateSessionHostForRestore(context.Background(), hostKey, workspaceID, sessionID, session, runtime, sessionHostCreationOptions{requestedWorktree: requestedWorktree})
}

type sessionHostCreationOptions struct {
	// Empty keeps the existing default worktree; this configures creation only.
	requestedWorktree string
	restoreOwner      bool
	// Non-nil only after headless resume validated the live container and cwd
	// under the workspace lifecycle lock. That path must never re-enter recovery.
	resumeWorkDir *string
}

func (s *Server) getOrCreateSessionHostForRestore(ctx context.Context, hostKey, workspaceID, sessionID string, session agentsessions.Session, runtime *WorkspaceRuntime, options sessionHostCreationOptions) *acp.SessionHost {
	// Admission/recovery uses the caller context, never the host lifetime.
	// Cached hosts require no container work. Never wait for lifecycle while
	// holding sessionHostMu: Stop, restore and eviction take those locks in that order.
	if host, resolved := s.lookupSessionHost(hostKey, workspaceID, options); resolved {
		return host
	}
	if !options.restoreOwner && options.resumeWorkDir == nil {
		lifecycle := s.workspaceLifecycleLock(workspaceID)
		if err := lifecycle.Lock(ctx); err != nil {
			return nil
		}
		defer lifecycle.Unlock()
		// Another attach or teardown may have won while this factory waited.
		if host, resolved := s.lookupSessionHost(hostKey, workspaceID, options); resolved {
			return host
		}
	}

	var available bool
	session, available = s.currentSessionForHostCreation(workspaceID, sessionID, session, options)
	if !available {
		return nil
	}
	prefetchedMcpServers := s.loadSessionHostMcpServers(workspaceID, sessionID)
	// The ordinary factory owns lifecycle here; restore and headless resume
	// already hold it and prohibit recovery through their explicit options.
	if runtime != nil {
		s.recoverSessionHostContainer(ctx, runtime, workspaceID, options)
	}
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	if ctx.Err() != nil || s.sessionHostCreationBlockedLocked(workspaceID, options) {
		return nil
	}
	if host, ok := s.sessionHosts[hostKey]; ok {
		return host
	}
	// Reload again after recovery: process error callbacks also update the manager.
	session, available = s.currentSessionForHostCreation(workspaceID, sessionID, session, options)
	if !available {
		return nil
	}

	cfg := s.sessionHostGatewayConfig(workspaceID, sessionID, session, runtime)
	s.configureSessionHostTask(&cfg, hostKey, workspaceID, sessionID, session, runtime)
	runtimeAssetsProvider := s.configureSessionHostRuntime(&cfg, workspaceID, sessionID, runtime, options.requestedWorktree, options)

	s.configureSessionHostOverrides(&cfg, hostKey, workspaceID, sessionID, prefetchedMcpServers)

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

// sessionHostMu protects admission and publication; this helper never takes lifecycle.
func (s *Server) lookupSessionHost(hostKey, workspaceID string, options sessionHostCreationOptions) (*acp.SessionHost, bool) {
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	if s.sessionHostCreationBlockedLocked(workspaceID, options) {
		return nil, true
	}
	host, exists := s.sessionHosts[hostKey]
	return host, exists
}

func (s *Server) sessionHostCreationBlockedLocked(workspaceID string, options sessionHostCreationOptions) bool {
	// Startup preservation can begin while a factory waits on lifecycle or recovery.
	s.startupPreservation.mu.Lock()
	preserved := s.startupPreservation.held
	s.startupPreservation.mu.Unlock()
	return preserved || s.isEvictionFinalizing(workspaceID) || (!options.restoreOwner && (s.workspaceRestorePendingLocked(workspaceID) || s.workspaceCreationPendingLocked(workspaceID)))
}

func (s *Server) currentSessionForHostCreation(workspaceID, sessionID string, fallback agentsessions.Session, options sessionHostCreationOptions) (agentsessions.Session, bool) {
	if s.agentSessions == nil {
		return fallback, true
	}
	current, exists := s.agentSessions.Get(workspaceID, sessionID)
	// Snapshot restore owns separate claimed authority, including inactive rows.
	return current, exists && (options.restoreOwner || current.Status == agentsessions.StatusRunning)
}
