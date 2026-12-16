package server

import (
	"context"
	"log/slog"
	"net/http"
	"os/exec"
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

// removeWorkspaceContainer stops and removes the Docker container associated with
// a workspace. This must be called before removing the workspace's Docker volume
// (Docker won't remove a volume that's in use by a container).
func (s *Server) removeWorkspaceContainer(workspaceID string) {
	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		return
	}

	labelValue := strings.TrimSpace(runtime.ContainerLabelValue)
	if labelValue == "" {
		return
	}

	filter := "label=" + s.config.ContainerLabelKey + "=" + labelValue
	ctx := context.Background()

	// Find all containers (running or stopped) matching the label.
	cmd := exec.CommandContext(ctx, "docker", "ps", "-aq", "--filter", filter)
	output, err := cmd.Output()
	if err != nil {
		slog.Warn("Failed to list containers for workspace", "workspace", workspaceID, "error", err)
		return
	}

	containers := strings.Fields(string(output))
	for _, id := range containers {
		slog.Info("Removing container", "containerId", id, "workspace", workspaceID)
		rmCmd := exec.CommandContext(ctx, "docker", "rm", "-f", id)
		if rmOutput, rmErr := rmCmd.CombinedOutput(); rmErr != nil {
			slog.Warn("Failed to remove container", "containerId", id, "error", rmErr, "output", strings.TrimSpace(string(rmOutput)))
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
	prefix := workspaceID + ":"

	var hosts []*acp.SessionHost
	s.sessionHostMu.Lock()
	for key, host := range s.sessionHosts {
		if !strings.HasPrefix(key, prefix) {
			continue
		}
		hosts = append(hosts, host)
		delete(s.sessionHosts, key)
		delete(s.sessionMcpServers, key)
		delete(s.sessionProfileOvr, key)
		delete(s.sessionTaskCtx, key)
		delete(s.sessionManualInteractionConfig, key)
	}
	s.sessionHostMu.Unlock()
	for _, host := range hosts {
		stop(host)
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
		Sessions   int    `json:"sessions"`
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
			Sessions:   runtime.PTY.SessionCount(),
		})
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{"workspaces": result})
}

const (
	timeRFC3339                = "2006-01-02T15:04:05Z07:00"
	workspaceIDRequiredMessage = "workspaceId is required"
)
