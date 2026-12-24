package server

import (
	"net/http"
	"strings"
)

// setupRoutes configures the HTTP routes.
func (s *Server) setupRoutes(mux *http.ServeMux) {
	register := func(pattern string, handler http.HandlerFunc) {
		mux.HandleFunc(pattern, s.startupPreservationHandler(handler))
	}

	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/preservation-fence/verify", s.handleVerifyStartupPreservationFence)
	// Health check
	register("GET /health", s.handleHealth)

	// Terminal WebSocket (single-session and multi-session)
	register("GET /terminal/ws", s.handleTerminalWS)
	register("GET /terminal/ws/multi", s.handleMultiTerminalWS)
	register("POST /terminal/resize", s.handleTerminalResize)

	// Node/workspace management routes (control-plane authenticated).
	register("GET /workspaces", s.handleListWorkspaces)
	register("POST /workspaces", s.handleCreateWorkspace)
	register("POST /deployment/environments/{environmentId}/teardown", s.handleTeardownDeploymentEnvironment)
	register("GET /workspaces/{workspaceId}/events", s.handleListWorkspaceEvents)
	register("POST /workspaces/{workspaceId}/stop", s.handleStopWorkspace)
	register("POST /workspaces/{workspaceId}/restart", s.handleRestartWorkspace)
	register("POST /workspaces/{workspaceId}/rebuild", s.handleRebuildWorkspace)
	register("DELETE /workspaces/{workspaceId}", s.handleSafeDeleteWorkspace)
	register("DELETE /workspaces/{workspaceId}/physical-deletion", s.handleSafeDeleteWorkspace)
	register("GET /workspaces/{workspaceId}/agent-sessions", s.handleListAgentSessions)
	register("POST /workspaces/{workspaceId}/message-session", s.handleSwitchMessageSession)
	register("GET /workspaces/{workspaceId}/message-quarantine", s.handleExportMessageQuarantine)
	register("POST /workspaces/{workspaceId}/agent-sessions", s.handleCreateAgentSession)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/start", s.handleStartAgentSession)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/cancel", s.handleCancelAgentSession)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/cancel-guarded", s.handleGuardedCancelAgentSession)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/stop", s.handleStopAgentSession)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/suspend", s.handleSuspendAgentSession)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/resume", s.handleResumeAgentSession)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/prompt", s.handleSendPrompt)
	register("GET /workspaces/{workspaceId}/agent-sessions/{sessionId}/prompt-receipts/{deliveryId}", s.handleGetPromptReceipt)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/steer", s.handleSteerPrompt)
	register("GET /workspaces/{workspaceId}/agent-sessions/{sessionId}/steer-receipts/{deliveryId}", s.handleGetSteerReceipt)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/interactions/{interactionId}/answer", s.handleAcpInteractionAnswer)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/checkpoint-rollovers", s.handleCheckpointRollover)
	register("GET /workspaces/{workspaceId}/agent-sessions/{sessionId}/checkpoint-rollovers/{operationId}", s.handleGetCheckpointRollover)
	register("GET /workspaces/{workspaceId}/agent-capabilities", s.handleAgentCapabilities)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/hibernate", s.handleHibernateAgentSession)
	register("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/restore", s.handleRestoreAgentSession)
	register("PUT /session-snapshot-upload-relay", s.handleSessionSnapshotUploadRelay)
	register("GET /workspaces/{workspaceId}/tabs", s.handleListTabs)

	// Git integration (browser-authenticated via workspace session/token)
	register("GET /workspaces/{workspaceId}/git/status", s.handleGitStatus)
	register("GET /workspaces/{workspaceId}/git/diff", s.handleGitDiff)
	register("GET /workspaces/{workspaceId}/git/file", s.handleGitFile)
	register("GET /workspaces/{workspaceId}/git/branches", s.handleGitBranches)

	// File browser (browser-authenticated via workspace session/token)
	register("GET /workspaces/{workspaceId}/files/list", s.handleFileList)
	register("GET /workspaces/{workspaceId}/files/find", s.handleFileFind)
	register("GET /workspaces/{workspaceId}/files/raw", s.handleFileRaw)
	register("POST /workspaces/{workspaceId}/files/upload", s.handleFileUpload)
	register("GET /workspaces/{workspaceId}/files/download", s.handleFileDownload)
	register("GET /workspaces/{workspaceId}/worktrees", s.handleListWorktrees)
	register("POST /workspaces/{workspaceId}/worktrees", s.handleCreateWorktree)
	register("DELETE /workspaces/{workspaceId}/worktrees", s.handleRemoveWorktree)

	register("GET /debug-package", s.handleDebugPackage)
	register("POST /admin/restart-agent", s.handleRestartAgent)
	register("GET /events", s.handleListNodeEvents)
	register("GET /events/export", s.handleExportEvents)
	register("GET /metrics/export", s.handleExportMetrics)
	register("GET /system-info", s.handleSystemInfo)
	register("GET /logs", s.handleLogs)
	register("GET /logs/stream", s.handleLogStream)
	register("GET /containers", s.handleContainers)
	register("GET /workspaces/{workspaceId}/ports", s.handleListWorkspacePorts)
	register("/workspaces/{workspaceId}/local-forward/{port}/{path...}", s.handleWorkspaceLocalForward)
	register("/workspaces/{workspaceId}/local-forward/{port}", s.handleWorkspaceLocalForward)
	register("/workspaces/{workspaceId}/ports/{port}/{path...}", s.handleWorkspacePortProxy)
	register("/workspaces/{workspaceId}/ports/{port}", s.handleWorkspacePortProxy)

	// MCP workspace tools (proxied from sam-mcp via API Worker)
	register("GET /workspaces/{workspaceId}/mcp/workspace-info", s.handleMcpWorkspaceInfo)
	register("GET /workspaces/{workspaceId}/mcp/credential-status", s.handleMcpCredentialStatus)
	register("GET /workspaces/{workspaceId}/mcp/network-info", s.handleMcpNetworkInfo)
	register("POST /workspaces/{workspaceId}/mcp/expose-port", s.handleMcpExposePort)
	register("GET /workspaces/{workspaceId}/mcp/diff-summary", s.handleMcpDiffSummary)
	register("POST /workspaces/{workspaceId}/mcp/build-and-publish", s.handleMcpBuildAndPublish)
	register("POST /workspaces/{workspaceId}/mcp/build-and-publish-jobs/{jobId}/start", s.handleMcpBuildAndPublishJobStart)
	register("POST /workspaces/{workspaceId}/mcp/build-and-publish-jobs/{jobId}/collect", s.handleMcpBuildContextCollect)
	register("POST /workspaces/{workspaceId}/mcp/build-and-publish-jobs/{jobId}/cancel", s.handleMcpBuildAndPublishJobCancel)

	register("POST /workspaces/{workspaceId}/mcp/approved-commands", s.handleApprovedCommandStart)
	register("GET /workspaces/{workspaceId}/mcp/approved-commands/{runId}", s.handleApprovedCommandStatus)
	register("POST /workspaces/{workspaceId}/mcp/approved-commands/{runId}/cancel", s.handleApprovedCommandCancel)
	register("POST /workspaces/{workspaceId}/mcp/secret-exec", s.handleMcpSecretExecStart)
	register("GET /workspaces/{workspaceId}/mcp/secret-exec/{jobId}", s.handleMcpSecretExecStatus)
	register("POST /workspaces/{workspaceId}/mcp/secret-exec/{jobId}/cancel", s.handleMcpSecretExecCancel)

	// Boot log WebSocket (available during bootstrap for real-time streaming)
	register("GET /boot-log/ws", s.handleBootLogWS)

	// ACP Agent WebSocket
	register("GET /agent/ws", s.handleAgentWS)
	register("GET /git-credential", s.handleGitCredential)
}

// corsMiddleware adds CORS headers to responses.
func corsMiddleware(next http.Handler, allowedOrigins []string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		allowed := false

		for _, o := range allowedOrigins {
			if o == "*" || o == origin {
				allowed = true
				break
			}
			// Support wildcard subdomain patterns like "https://*.example.com"
			if strings.Contains(o, "*.") {
				// Split pattern into scheme + wildcard domain
				// e.g. "https://*.example.com" → prefix="https://", suffix=".example.com"
				wildcardIdx := strings.Index(o, "*.")
				prefix := o[:wildcardIdx]
				suffix := o[wildcardIdx+1:] // includes the dot
				if strings.HasPrefix(origin, prefix) && strings.HasSuffix(origin, suffix) {
					allowed = true
					break
				}
			}
		}

		if allowed {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
			w.Header().Set("Access-Control-Allow-Credentials", "true")
		}

		if r.Method == "OPTIONS" {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		next.ServeHTTP(w, r)
	})
}
