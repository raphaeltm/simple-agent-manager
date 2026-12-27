package server

import (
	"context"
	"log/slog"
	"net/http"

	"github.com/workspace/vm-agent/internal/agentsessions"
)

func (s *Server) handleStopWorkspace(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}

	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	expectedGeneration, valid := decodeWorkspaceStopGeneration(w, r)
	if !valid {
		return
	}

	lock := s.workspaceLifecycleLock(workspaceID)
	if err := lock.Lock(r.Context()); err != nil {
		writeError(w, http.StatusRequestTimeout, "workspace lifecycle operation canceled")
		return
	}
	defer lock.Unlock()

	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		writeError(w, http.StatusNotFound, "workspace not found")
		return
	}

	// Validate after acquiring lifecycle ownership: this request may have waited
	// behind an admitted restart that established a successor generation.
	snapshot := s.snapshotWorkspaceRuntime(runtime)
	if expectedGeneration == nil && snapshot.EvictionGeneration != "" && !s.config.IsStandaloneMode() {
		writeError(w, http.StatusBadRequest, "workspace stop requires expectedEvictionGeneration")
		return
	}
	if expectedGeneration != nil && *expectedGeneration != snapshot.EvictionGeneration {
		writeError(w, http.StatusConflict, "workspace eviction generation changed")
		return
	}

	// CAS-style transition: only stop from valid states
	if !s.casWorkspaceStatus(workspaceID, []string{"running", "recovery", "creating", "error"}, "stopped") {
		writeJSON(w, http.StatusConflict, map[string]interface{}{
			"error":   "invalid_transition",
			"message": "Workspace cannot be stopped from current state: " + runtime.Status,
		})
		return
	}

	s.cancelSecretExecutionsForOwner(workspaceID, "")
	s.cancelGitHubCLIInstall(workspaceID)

	sessions := s.agentSessions.List(workspaceID)
	for _, session := range sessions {
		_, _ = s.agentSessions.Stop(workspaceID, session.ID)
		s.rememberSessionStatus(workspaceID, session.ID)
		s.stopSessionHost(workspaceID, session.ID)
	}

	// Stop port scanner for this workspace.
	s.stopPortScanner(workspaceID)

	// Shut down per-workspace message reporter and telemetry collectors (final best-effort flush before cleanup).
	s.shutdownReporter(workspaceID)
	s.stopResourceHistoryForWorkspace(workspaceID, context.Background())

	// Clear persisted tabs — workspace is stopped, no live sessions remain
	if s.store != nil {
		if err := s.store.DeleteWorkspaceTabs(workspaceID); err != nil {
			slog.Warn("Failed to delete persisted tabs on workspace stop", "workspace", workspaceID, "error", err)
		}
	}

	s.appendNodeEvent(workspaceID, "info", "workspace.stopped", "Workspace stopped", nil)
	writeJSON(w, http.StatusOK, map[string]interface{}{"status": "stopped"})
}

func (s *Server) handleRestartWorkspace(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}

	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	body, ok := decodeWorkspaceReprovisionRequest(w, r)
	if !ok {
		return
	}
	allowed := []string{"stopped", "evicted", "error"}
	if s.config.ResumeSessionsOnStart {
		// This agent may have started again since the workspace was stopped, and then counts it as
		// running. SAM admits a restart only for a workspace that is not.
		allowed = append(allowed, "running", "recovery")
	}
	runtime, snapshot, statusCode, err := s.claimWorkspaceReprovision(r.Context(), workspaceID, body, allowed)
	if err != nil {
		writeWorkspaceReprovisionError(w, statusCode, err)
		return
	}
	s.appendNodeEvent(workspaceID, "info", "workspace.restarting", "Workspace restart started", nil)

	s.startWorkspaceProvision(
		runtime,
		snapshot,
		"workspace.restart_failed",
		"Workspace restart failed",
		"workspace.restarted",
		"Workspace restarted",
		map[string]interface{}{},
		body.CallbackToken != "",
	)
	writeJSON(w, http.StatusAccepted, map[string]interface{}{"status": "creating"})
}

func (s *Server) handleRebuildWorkspace(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}

	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	body, ok := decodeWorkspaceReprovisionRequest(w, r)
	if !ok {
		return
	}
	runtime, snapshot, statusCode, err := s.claimWorkspaceReprovision(r.Context(), workspaceID, body, []string{"running", "recovery", "error"})
	if err != nil {
		writeWorkspaceReprovisionError(w, statusCode, err)
		return
	}
	s.appendNodeEvent(workspaceID, "info", "workspace.rebuilding", "Rebuilding devcontainer", nil)

	s.startWorkspaceProvision(
		runtime,
		snapshot,
		"workspace.rebuild_failed",
		"Workspace rebuild failed",
		"workspace.rebuilt",
		"Workspace rebuilt with devcontainer",
		map[string]interface{}{},
		body.CallbackToken != "",
	)

	writeJSON(w, http.StatusAccepted, map[string]interface{}{"status": "rebuilding"})
}

func (s *Server) handleDeleteWorkspace(w http.ResponseWriter, r *http.Request) {
	s.handleSafeDeleteWorkspace(w, r)
}

func (s *Server) handleListTabs(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}

	// Accept both workspace session cookies (browser) and management tokens (control plane).
	// Also accept workspace JWT token via ?token= query param for first-load scenarios
	// before a session cookie has been established.
	if !s.requireWorkspaceOrManagementAuth(w, r, workspaceID) {
		return
	}

	if s.store == nil {
		writeJSON(w, http.StatusOK, map[string]interface{}{"tabs": []interface{}{}})
		return
	}

	tabs, err := s.store.ListTabs(workspaceID)
	if err != nil {
		slog.Error("Error listing tabs for workspace", "workspace", workspaceID, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to list tabs")
		return
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{"tabs": tabs})
}

// enrichedSession extends agentsessions.Session with live SessionHost state.
type enrichedSession struct {
	agentsessions.Session
	HostStatus  *string `json:"hostStatus,omitempty"`
	ViewerCount *int    `json:"viewerCount,omitempty"`
}
