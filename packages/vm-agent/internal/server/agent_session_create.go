package server

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/persistence"
)

func (s *Server) handleListAgentSessions(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}
	// Accept both workspace session cookies (browser) and management tokens (control plane).
	if !s.requireWorkspaceOrManagementAuth(w, r, workspaceID) {
		return
	}

	sessions := s.agentSessions.List(workspaceID)
	enriched := make([]enrichedSession, len(sessions))

	for i, session := range sessions {
		enriched[i] = enrichedSession{Session: session}

		hostKey := workspaceID + ":" + session.ID
		s.sessionHostMu.Lock()
		host, resuming := s.sessionHosts[hostKey], s.resumingSessions[hostKey]
		s.sessionHostMu.Unlock()

		if host != nil {
			status := string(host.PublishedStatus())
			viewers := host.ViewerCount()
			enriched[i].HostStatus = &status
			enriched[i].ViewerCount = &viewers
			resuming = resuming && status != string(acp.HostReady) && status != string(acp.HostPrompting)
		}
		if resuming { // SAM gives a chat up when its agent is gone, and this one is on its way
			status := string(acp.HostStarting)
			enriched[i].HostStatus = &status
		}
	}

	writeJSON(w, http.StatusOK, map[string]interface{}{
		"sessions": enriched,
	})
}

func (s *Server) handleCreateAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	if workspaceID == "" {
		writeError(w, http.StatusBadRequest, workspaceIDRequiredMessage)
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	var body struct {
		SessionID       string                           `json:"sessionId"`
		Label           string                           `json:"label"`
		ChatSessionID   string                           `json:"chatSessionId"` // Chat session ID for message routing (warm node reuse)
		ProjectID       string                           `json:"projectId"`     // Project ID for late-init of message reporter (manual nodes)
		McpServers      []acp.McpServerEntry             `json:"mcpServers,omitempty"`
		AcpInteractions *acp.AcpInteractionRuntimeConfig `json:"acpInteractions,omitempty"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if strings.TrimSpace(body.SessionID) == "" {
		writeError(w, http.StatusBadRequest, "sessionId is required")
		return
	}
	if body.AcpInteractions != nil {
		if err := acp.ValidateAcpInteractionRuntimeConfig(*body.AcpInteractions); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	}

	chatSID := strings.TrimSpace(body.ChatSessionID)
	projectID := strings.TrimSpace(body.ProjectID)
	mcpServers, err := normalizeMcpServers(body.McpServers)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	finishCreate, err := s.beginSessionCreation(r.Context(), workspaceID, strings.TrimSpace(body.SessionID))
	if err != nil {
		writeError(w, http.StatusConflict, "session creation wait canceled")
		return
	}
	defer finishCreate()

	// A persisted tab does not retain immutable bootstrap provenance. Refuse
	// automatic replay after restart before changing reporter/routing state.
	if _, exists := s.agentSessions.Get(workspaceID, strings.TrimSpace(body.SessionID)); !exists && s.store != nil {
		tabs, err := s.store.ListTabs(workspaceID)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "cannot verify persisted session identity")
			return
		}
		for _, tab := range tabs {
			if _, known := s.agentSessions.Get(workspaceID, strings.TrimSpace(body.SessionID)); tab.ID == strings.TrimSpace(body.SessionID) && !known {
				writeError(w, http.StatusConflict, "persisted session requires reconnect before bootstrap retry")
				return
			}
		}
	}
	idempotencyKey := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	s.sessionHostMu.Lock()
	if _, exists := s.agentSessions.Get(workspaceID, strings.TrimSpace(body.SessionID)); !exists && s.workspaceRestorePendingLocked(workspaceID) {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusConflict, "workspace snapshot restore is in progress")
		return
	}
	if s.requestProjectConflicts(workspaceID, projectID) {
		s.sessionHostMu.Unlock()
		writeError(w, http.StatusBadRequest, "projectId does not match the workspace's project")
		return
	}
	existing, retry, validationErr := s.agentSessions.ValidateRoutedCreation(workspaceID, strings.TrimSpace(body.SessionID), strings.TrimSpace(body.Label), idempotencyKey, projectID, chatSID)
	s.sessionHostMu.Unlock()
	if validationErr != nil {
		writeError(w, http.StatusBadRequest, validationErr.Error())
		return
	}
	if retry {
		finishCreate()
		writeJSON(w, http.StatusCreated, existing)
		return
	}
	lifecycle := s.workspaceLifecycleLock(workspaceID)
	if err := lifecycle.Lock(r.Context()); err != nil {
		writeError(w, http.StatusConflict, "workspace handoff wait canceled")
		return
	}
	defer lifecycle.Unlock()
	// Another create may have won while this request waited for the workspace.
	existing, retry, validationErr = s.agentSessions.ValidateRoutedCreation(workspaceID, strings.TrimSpace(body.SessionID), strings.TrimSpace(body.Label), idempotencyKey, projectID, chatSID)
	if validationErr != nil {
		writeError(w, http.StatusBadRequest, validationErr.Error())
		return
	}
	if retry {
		finishCreate()
		writeJSON(w, http.StatusCreated, existing)
		return
	}
	if s.requestProjectConflicts(workspaceID, projectID) {
		writeError(w, http.StatusBadRequest, "projectId does not match the workspace's project")
		return
	}

	// Ensure a per-workspace message reporter exists for this workspace.
	// This handles both:
	// - Auto-provisioned nodes: reporter may already exist from boot time
	// - Manually provisioned nodes: reporter created here on first agent session
	// - Warm node reuse: reporter already exists but session ID needs updating
	if chatSID != "" && projectID != "" {
		r := s.getOrCreateReporter(workspaceID, projectID, chatSID)
		if r == nil {
			writeError(w, http.StatusServiceUnavailable, "message reporter unavailable; pending messages retained")
			return
		}
		if err := s.switchMessageReporterSession(workspaceID, r, chatSID); err != nil {
			writeError(w, http.StatusServiceUnavailable, "message session switch refused; pending messages retained")
			return
		}
	}

	s.sessionHostMu.Lock()
	session, idempotentHit, err := s.agentSessions.CreateRouted(workspaceID, strings.TrimSpace(body.SessionID), strings.TrimSpace(body.Label), idempotencyKey, projectID, chatSID)
	s.sessionHostMu.Unlock()
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if idempotentHit {
		finishCreate()
		writeJSON(w, http.StatusCreated, session)
		return
	}

	// Store project/chat identity for heartbeat and eviction snapshots.
	if projectID != "" || chatSID != "" {
		var updated *WorkspaceRuntime
		s.workspaceMu.Lock()
		if rt, ok := s.workspaces[workspaceID]; ok {
			if projectID != "" {
				rt.ProjectID = projectID
			}
			if chatSID != "" {
				rt.ChatSessionID = chatSID
			}
			rt.UpdatedAt = nowUTC()
			copy := *rt
			updated = &copy
		}
		s.workspaceMu.Unlock()
		if updated != nil && updated.Repository != "" {
			s.persistWorkspaceMetadata(updated)
		}
		if updated != nil {
			s.ensureResourceHistoryForRuntime(updated)
		}
	}

	s.registerSessionMcpServers(workspaceID, session.ID, mcpServers)
	if body.AcpInteractions != nil {
		s.sessionHostMu.Lock()
		if s.sessionManualInteractionConfig == nil {
			s.sessionManualInteractionConfig = make(map[string]acp.AcpInteractionRuntimeConfig)
		}
		s.sessionManualInteractionConfig[workspaceID+":"+session.ID] = *body.AcpInteractions
		s.sessionHostMu.Unlock()
	}

	if !idempotentHit {
		s.appendNodeEvent(workspaceID, "info", "agent_session.created", "Agent session created", map[string]interface{}{"sessionId": session.ID})

		// Persist chat tab for cross-device continuity
		if s.store != nil {
			tabCount, _ := s.store.TabCount(workspaceID)
			if err := s.store.InsertTab(persistence.Tab{
				ID:          session.ID,
				WorkspaceID: workspaceID,
				Type:        "chat",
				Label:       session.Label,
				AgentID:     "", // Agent ID is inferred from label currently
				SortOrder:   tabCount,
			}); err != nil {
				slog.Warn("Failed to persist chat tab", "error", err)
			}
		}
	}

	finishCreate()
	writeJSON(w, http.StatusCreated, session)
}
