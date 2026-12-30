package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
)

const (
	agentSessionIdentityRequired = "workspaceId and sessionId are required"
	agentSessionResumeCanceled   = "session resume canceled"
)

type resumeAgentSessionRequest struct {
	RestoreAgent    bool   `json:"restoreAgent"`
	ResumeAttemptID string `json:"resumeAttemptId"`
	WorktreePath    string `json:"worktreePath"`
}

func (s *Server) handleStopAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, agentSessionIdentityRequired)
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	lock := s.workspaceLifecycleLock(workspaceID)
	if err := lock.Lock(r.Context()); err != nil {
		writeError(w, http.StatusRequestTimeout, "session lifecycle operation canceled")
		return
	}
	defer lock.Unlock()

	var body struct {
		ResumeAttemptID string `json:"resumeAttemptId"`
	}
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
			writeError(w, http.StatusBadRequest, "invalid stop request")
			return
		}
	}
	var session agentsessions.Session
	var err error
	if body.ResumeAttemptID != "" {
		s.sessionHostMu.Lock()
		host := s.sessionHosts[workspaceID+":"+sessionID]
		matches := host != nil && host.StopResumeAttempt(body.ResumeAttemptID)
		if matches {
			session, err = s.agentSessions.Stop(workspaceID, sessionID)
			delete(s.sessionHosts, workspaceID+":"+sessionID)
		}
		s.sessionHostMu.Unlock()
		if !matches {
			writeJSON(w, http.StatusOK, map[string]bool{"stopped": false})
			return
		}
		s.cancelSecretExecutionsForOwner(workspaceID, sessionID)
	} else {
		session, err = s.agentSessions.Stop(workspaceID, sessionID)
		// Ordinary Stop owns the session, while compensation owns only its retired host.
		if err == nil {
			s.stopResumableAgentProcess(workspaceID, sessionID)
		}
	}
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}

	// Workspace teardown still removes all session bootstrap configuration.
	s.rememberSessionStatus(workspaceID, sessionID)

	s.appendNodeEvent(workspaceID, "info", "agent_session.stopped", "Agent session stopped", map[string]interface{}{"sessionId": sessionID})
	writeJSON(w, http.StatusOK, session)
}

// suspendSessionHost suspends a SessionHost: stops the agent process but
// preserves the AcpSessionID for later resumption via LoadSession.
//
// The caller holds the workspace lifecycle lock, so no host for this chat is made meanwhile. Suspend
// runs outside sessionHostMu, as a stop does: it waits for an agent start, which may take minutes
// while a chat comes back after a restart, and every chat on the node needs that lock.
func (s *Server) suspendSessionHost(workspaceID, sessionID string) (acpSessionID string, agentType string) {
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	taken := s.takeSessionHostsLocked(func(key string) bool { return key == hostKey })
	s.sessionHostMu.Unlock()
	for _, existing := range taken {
		acpSessionID, agentType = existing.Suspend()
		s.stoppedSessionHost(existing)
	}
	return acpSessionID, agentType
}

// handleAutoSuspend is called by the SessionHost's OnSuspend callback when
// auto-suspend fires. It removes the SessionHost from the map (the host has
// already stopped itself) and transitions the session to suspended status.
func (s *Server) handleAutoSuspend(workspaceID, sessionID string) {
	// Remove the SessionHost and its in-memory MCP config from the map (the host
	// has already stopped). MCP servers are intentionally NOT deleted from SQLite
	// so they can be recovered when the session resumes via getOrCreateSessionHost.
	hostKey := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	delete(s.sessionHosts, hostKey)
	delete(s.sessionMcpServers, hostKey)
	// Note: sessionProfileOvr is intentionally NOT deleted on suspend so that
	// overrides survive suspend/resume cycles (same rationale as MCP servers
	// in SQLite — profile overrides are re-read from the in-memory map when
	// getOrCreateSessionHost rebuilds the SessionHost on resume).
	s.sessionHostMu.Unlock()

	// Transition the in-memory session to suspended.
	session, err := s.agentSessions.Suspend(workspaceID, sessionID)
	if err != nil {
		slog.Warn("Auto-suspend: failed to transition session", "workspace", workspaceID, "session", sessionID, "error", err)
		return
	}

	s.rememberSessionStatus(workspaceID, sessionID)
	slog.Info("Auto-suspend: session suspended", "workspace", workspaceID, "session", sessionID, "acpSessionId", session.AcpSessionID)
}

func (s *Server) handleSuspendAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, agentSessionIdentityRequired)
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}
	lock := s.workspaceLifecycleLock(workspaceID)
	if err := lock.Lock(r.Context()); err != nil {
		writeError(w, http.StatusRequestTimeout, "session lifecycle operation canceled")
		return
	}
	defer lock.Unlock()

	// Suspend the SessionHost first (stops agent process, preserves AcpSessionID).
	acpSessionID, agentType := s.suspendSessionHost(workspaceID, sessionID)

	// Transition the in-memory session to suspended.
	session, err := s.agentSessions.Suspend(workspaceID, sessionID)
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}

	// Preserve AcpSessionID if the SessionHost provided one that the session
	// doesn't already have (e.g. was set during this agent's lifecycle).
	if acpSessionID != "" && session.AcpSessionID == "" {
		_ = s.agentSessions.UpdateAcpSessionID(workspaceID, sessionID, acpSessionID, agentType)
		session.AcpSessionID = acpSessionID
		session.AgentType = agentType
	}

	s.rememberSessionStatus(workspaceID, sessionID)
	s.appendNodeEvent(workspaceID, "info", "agent_session.suspended", "Agent session suspended", map[string]interface{}{
		"sessionId":    sessionID,
		"acpSessionId": session.AcpSessionID,
		"agentType":    session.AgentType,
	})

	writeJSON(w, http.StatusOK, session)
}

func (s *Server) handleResumeAgentSession(w http.ResponseWriter, r *http.Request) {
	workspaceID := r.PathValue("workspaceId")
	sessionID := r.PathValue("sessionId")
	if workspaceID == "" || sessionID == "" {
		writeError(w, http.StatusBadRequest, agentSessionIdentityRequired)
		return
	}
	if !s.requireNodeManagementAuth(w, r, workspaceID) {
		return
	}

	// Legacy callers may still resume a suspended session for viewer attach.
	// Headless callers require exact ACP restoration before admitting a prompt.
	var body resumeAgentSessionRequest
	if r.Body != nil {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
			writeError(w, http.StatusBadRequest, "invalid resume request")
			return
		}
	}
	lock := s.workspaceLifecycleLock(workspaceID)
	if err := lock.Lock(r.Context()); err != nil {
		writeError(w, http.StatusRequestTimeout, agentSessionResumeCanceled)
		return
	}
	defer lock.Unlock()
	// Use the canonical preservation admission while holding the lifecycle lock;
	// it rejects capture-held runtimes before manager or host state can change.
	s.startupPreservationHandler(func(w http.ResponseWriter, r *http.Request) {
		s.resumeAgentSessionLocked(w, r, workspaceID, sessionID, body)
	})(w, r)
}

// Caller holds the workspace lifecycle lock and canonical startup admission.
func (s *Server) resumeAgentSessionLocked(w http.ResponseWriter, r *http.Request, workspaceID, sessionID string, body resumeAgentSessionRequest) {
	previous, runtime, valid := s.validateAgentSessionResume(w, r, workspaceID, sessionID, body.RestoreAgent)
	if !valid {
		return
	}
	var resumeWorkDir string
	if body.RestoreAgent {
		var ready bool
		resumeWorkDir, ready = s.prepareHeadlessResumeWorkDir(w, r, runtime, body.WorktreePath)
		if !ready {
			return
		}
	}
	var session agentsessions.Session
	var err error
	if body.RestoreAgent {
		session, err = s.agentSessions.ResumeStopped(workspaceID, sessionID)
	} else {
		session, err = s.agentSessions.Resume(workspaceID, sessionID)
	}
	if err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if body.RestoreAgent && !s.restoreAgentSessionForResume(w, r, previous, session, runtime, body.ResumeAttemptID, resumeWorkDir) {
		return
	}

	s.rememberSessionStatus(workspaceID, sessionID)
	s.appendNodeEvent(workspaceID, "info", "agent_session.resumed", "Agent session resumed", map[string]interface{}{
		"sessionId":    sessionID,
		"acpSessionId": session.AcpSessionID,
		"agentType":    session.AgentType,
	})

	writeJSON(w, http.StatusOK, session)
}

// Only the external agent handshake is substituted by handler tests; lifecycle,
// manager, host factory, routing and persistence still execute in production order.
var restoreResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType, expectedACP, attemptID string) error {
	return host.RestoreAgentAttempt(ctx, agentType, expectedACP, attemptID)
}

// Keep the session's immutable routing and startup inputs while releasing all
// process-owned work. Full workspace/session teardown uses stopSessionHost.
//
// Callers hold the workspace lifecycle lock, so no host for this chat is made while this one stops.
// The stop itself runs outside sessionHostMu: it waits for an agent start, which may take minutes,
// and every chat on the node needs that lock to be listed or reached.
func (s *Server) stopResumableAgentProcess(workspaceID, sessionID string) {
	key := workspaceID + ":" + sessionID
	s.sessionHostMu.Lock()
	taken := s.takeSessionHostsLocked(func(k string) bool { return k == key })
	s.sessionHostMu.Unlock()
	for _, host := range taken {
		host.Stop()
		s.stoppedSessionHost(host)
	}
	s.cancelSecretExecutionsForOwner(workspaceID, sessionID)
}

// Caller holds the workspace lifecycle lock through validation and restoration.
func (s *Server) validateAgentSessionResume(w http.ResponseWriter, r *http.Request, workspaceID, sessionID string, restoreAgent bool) (agentsessions.Session, *WorkspaceRuntime, bool) {
	runtime, exists := s.getWorkspaceRuntime(workspaceID)
	if !exists || runtime.Status != "running" || s.isEvictionFinalizing(workspaceID) {
		writeError(w, http.StatusConflict, "workspace is not running")
		return agentsessions.Session{}, nil, false
	}
	previous, exists := s.agentSessions.Get(workspaceID, sessionID)
	if !exists || r.Context().Err() != nil {
		writeError(w, http.StatusConflict, "session resume is no longer available")
		return agentsessions.Session{}, nil, false
	}
	if restoreAgent && (previous.AcpSessionID == "" || previous.AgentType == "") {
		writeError(w, http.StatusConflict, "saved agent context is unavailable")
		return agentsessions.Session{}, nil, false
	}
	if restoreAgent && previous.Status == agentsessions.StatusRunning {
		s.sessionHostMu.Lock()
		host := s.sessionHosts[workspaceID+":"+sessionID]
		s.sessionHostMu.Unlock()
		if host == nil || host.Status() != acp.HostReady || host.AgentType() != previous.AgentType {
			writeError(w, http.StatusConflict, "agent session is not ready for an idempotent resume")
			return agentsessions.Session{}, nil, false
		}
	}
	return previous, runtime, true
}

// Caller retains the workspace lifecycle lock, including rollback and the final cancellation check.
func (s *Server) restoreAgentSessionForResume(w http.ResponseWriter, r *http.Request, previous, session agentsessions.Session, runtime *WorkspaceRuntime, attemptID, resumeWorkDir string) bool {
	workspaceID, sessionID := session.WorkspaceID, session.ID
	host := s.getOrCreateSessionHostForRestore(context.Background(), workspaceID+":"+sessionID, workspaceID, sessionID, session, runtime, sessionHostCreationOptions{resumeWorkDir: &resumeWorkDir})

	if host == nil {
		s.rollbackAgentSessionResume(workspaceID, sessionID, previous.Status)
		writeError(w, http.StatusConflict, "workspace session bootstrap is in progress")
		return false
	}
	if strings.TrimSpace(resumeWorkDir) != "" && host.ContainerWorkDir() != resumeWorkDir {
		s.rollbackAgentSessionResume(workspaceID, sessionID, previous.Status)
		writeError(w, http.StatusConflict, "agent session working directory does not match")
		return false
	}
	if err := restoreResumedSessionAgent(r.Context(), host, session.AgentType, session.AcpSessionID, attemptID); err != nil {
		s.rollbackAgentSessionResume(workspaceID, sessionID, previous.Status)
		// No initial prompt and no NewSession fallback: the caller keeps its
		// follow-up until the same ACP conversation is usable again.
		writeError(w, http.StatusConflict, "saved agent context could not be resumed")
		return false
	}
	if r.Context().Err() != nil {
		s.rollbackAgentSessionResume(workspaceID, sessionID, previous.Status)
		writeError(w, http.StatusRequestTimeout, agentSessionResumeCanceled)
		return false
	}
	return true
}

func (s *Server) rollbackAgentSessionResume(workspaceID, sessionID string, previousStatus agentsessions.Status) {
	if previousStatus == agentsessions.StatusRunning {
		return
	}
	s.stopResumableAgentProcess(workspaceID, sessionID)
	if previousStatus == agentsessions.StatusStopped {
		_, _ = s.agentSessions.Stop(workspaceID, sessionID)
	} else {
		_, _ = s.agentSessions.Suspend(workspaceID, sessionID)
	}
}

// Caller retains startup admission and the workspace lifecycle lock. Container
// recovery also takes that lock, so deliberate continuation refuses unavailable
// compute instead of rebuilding it from inside the host factory.
func (s *Server) prepareHeadlessResumeWorkDir(w http.ResponseWriter, r *http.Request, runtime *WorkspaceRuntime, requested string) (string, bool) {
	workDir := runtime.ContainerWorkDir
	var containerID, user string
	if s.config.ContainerMode || s.config.IsStandaloneMode() {
		var err error
		containerID, workDir, user, err = s.resolveContainerForWorkspaceContext(r.Context(), runtime.ID)
		if err != nil {
			writeError(w, http.StatusConflict, "workspace container is unavailable for session resume")
			return "", false
		}
	}
	if strings.TrimSpace(requested) != "" {
		resolved, err := s.resolveExplicitWorktreeWorkDir(r.Context(), runtime.ID, containerID, user, workDir, requested)
		if err != nil {
			writeError(w, http.StatusConflict, "session worktree is unavailable for resume")
			return "", false
		}
		workDir = resolved
	}
	if r.Context().Err() != nil {
		writeError(w, http.StatusRequestTimeout, agentSessionResumeCanceled)
		return "", false
	}
	return workDir, true
}
