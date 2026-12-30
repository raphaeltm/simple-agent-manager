package server

import (
	"log/slog"
	"net/http"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
)

const (
	vmExecutionProtocolVersion        = 1
	acpInteractionCapabilityVersion   = 1
	maxDeliveryIDLength               = 128
	maxRolloverOperationIDLength      = 128
	maxAcpInteractionIDLength         = 128
	maxAcpInteractionGenerationLength = 128
)

type sendPromptRequest struct {
	ProtocolVersion int    `json:"protocolVersion,omitempty"`
	DeliveryID      string `json:"deliveryId,omitempty"`
	Prompt          string `json:"prompt"`
	MessageID       string `json:"messageId"`
	// Housekeeping marks SAM's own question about the session (apps/api, sleep_question). However its
	// turn ends, it says nothing about the task.
	Housekeeping bool `json:"housekeeping,omitempty"`
}

func validExecutionProtocolID(value string, maxLength int) bool {
	if value == "" || len(value) > maxLength {
		return false
	}
	for _, char := range value {
		if (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') ||
			(char >= '0' && char <= '9') || char == '-' || char == '_' || char == '.' || char == ':' {
			continue
		}
		return false
	}
	return true
}

func (s *Server) stopSessionHost(workspaceID, sessionID string) {
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	existing := s.sessionHosts[hostKey]
	if existing != nil {
		existing.Stop()
		delete(s.sessionHosts, hostKey)
	}
	delete(s.sessionMcpServers, hostKey)
	delete(s.sessionProfileOvr, hostKey)
	delete(s.sessionTaskCtx, hostKey)
	delete(s.sessionManualInteractionConfig, hostKey)
	s.sessionHostMu.Unlock()
	s.cancelSecretExecutionsForOwner(workspaceID, sessionID)

	// Clean up persisted MCP servers (best-effort).
	if s.store != nil {
		if err := s.store.DeleteSessionMcpServers(workspaceID, sessionID); err != nil {
			slog.Warn("Failed to delete MCP servers from SQLite",
				"workspace", workspaceID, "session", sessionID, "error", err)
		}
	}
}

func (s *Server) stopSessionHostsForWorkspace(workspaceID string) {
	s.stopSessionHostsForWorkspaceWith(workspaceID, (*acp.SessionHost).Stop)
}

// stopSessionHostsForWorkspaceEviction stops a committed eviction's hosts. Their
// in-flight prompts complete as evicted rather than cancelled: the eviction delivery,
// not a prompt callback, reports the interrupted work to the control plane.
func (s *Server) stopSessionHostsForWorkspaceEviction(workspaceID string) {
	s.stopSessionHostsForWorkspaceWith(workspaceID, (*acp.SessionHost).StopForEviction)
}

func (s *Server) stopSessionHostsForWorkspaceWith(workspaceID string, stop func(*acp.SessionHost)) {
	s.cancelSecretExecutionsForOwner(workspaceID, "")
	s.cancelGitHubCLIInstall(workspaceID) // deletion, eviction and shutdown
	prefix := workspaceID + ":"

	var keys []string
	s.sessionHostMu.Lock()
	hosts := s.takeSessionHostsLocked(func(key string) bool {
		if !strings.HasPrefix(key, prefix) {
			return false
		}
		keys = append(keys, key)
		return true
	})
	for _, key := range keys {
		delete(s.sessionMcpServers, key)
		delete(s.sessionProfileOvr, key)
		delete(s.sessionTaskCtx, key)
		delete(s.sessionManualInteractionConfig, key)
	}
	s.sessionHostMu.Unlock()
	for _, host := range hosts {
		stop(host)
		s.stoppedSessionHost(host)
	}

	// Clean up all persisted MCP servers for this workspace (best-effort).
	if s.store != nil {
		if err := s.store.DeleteWorkspaceMcpServers(workspaceID); err != nil {
			slog.Warn("Failed to delete workspace MCP servers from SQLite",
				"workspace", workspaceID, "error", err)
		}
	}
}

func (s *Server) requireNodeManagementAuth(w http.ResponseWriter, r *http.Request, workspaceID string) bool {
	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	if authHeader == "" || !strings.HasPrefix(authHeader, "Bearer ") {
		writeError(w, http.StatusUnauthorized, "missing Authorization header")
		return false
	}
	token := strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer "))
	if token == "" {
		writeError(w, http.StatusUnauthorized, "missing bearer token")
		return false
	}

	claims, err := s.jwtValidator.ValidateNodeManagementToken(token, workspaceID)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid management token")
		return false
	}

	routedNode := s.routedNodeID(r)
	if routedNode != "" && routedNode != s.config.NodeID {
		writeError(w, http.StatusForbidden, "node route mismatch")
		return false
	}

	if workspaceID != "" {
		routedWorkspace := s.routedWorkspaceID(r)
		if routedWorkspace == "" || routedWorkspace != workspaceID {
			writeError(w, http.StatusForbidden, "workspace route mismatch")
			return false
		}
		if claims.Workspace != workspaceID {
			writeError(w, http.StatusForbidden, "workspace claim mismatch")
			return false
		}
	}

	return true
}

func (s *Server) handleListWorkspaces(w http.ResponseWriter, r *http.Request) {
	if !s.requireNodeManagementAuth(w, r, "") {
		return
	}

	s.workspaceMu.RLock()
	defer s.workspaceMu.RUnlock()

	type workspaceSummary struct {
		ID         string `json:"id"`
		Repository string `json:"repository,omitempty"`
		Branch     string `json:"branch,omitempty"`
		Status     string `json:"status"`
		CreatedAt  string `json:"createdAt"`
		UpdatedAt  string `json:"updatedAt"`
	}

	result := make([]workspaceSummary, 0, len(s.workspaces))
	for _, runtime := range s.workspaces {
		result = append(result, workspaceSummary{
			ID:         runtime.ID,
			Repository: runtime.Repository,
			Branch:     runtime.Branch,
			Status:     runtime.Status,
			CreatedAt:  runtime.CreatedAt.Format(timeRFC3339),
			UpdatedAt:  runtime.UpdatedAt.Format(timeRFC3339),
		})
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{"workspaces": result})
}

const (
	timeRFC3339                = "2006-01-02T15:04:05Z07:00"
	workspaceIDRequiredMessage = "workspaceId is required"
)
