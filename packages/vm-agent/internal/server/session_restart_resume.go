package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
)

// One chat is given up after 10 attempts of at most 3 minutes, 10 seconds apart: 31.5 minutes. That is
// for a chat whose agent hangs. SAM keeps a message for 60 minutes, and host setup, which comes
// first on a rented VM, may take 15.
const (
	sessionResumeAttempts = 10
	sessionResumeTimeout  = 3 * time.Minute
)

// sessionResumeDelay spaces attempts: after a reboot the network can come up later than the agent.
var sessionResumeDelay = 10 * time.Second

var errChatNotWanted = errors.New("the chat was stopped or its workspace is gone")

// ResumeRememberedSessions brings every chat back that this agent had before it was restarted, in the
// same conversation and, for one that was stopped or suspended, in that state. SAM keeps messages for
// a chat whose agent is not up yet, so they arrive afterwards.
//
// On a rented VM it is called before HTTP is served: a chat that SAM does not find on this agent is
// given up. Only registering the chats happens here; every chat is then opened by itself.
func (s *Server) ResumeRememberedSessions() {
	if !s.remembersSessions() {
		return
	}
	for _, name := range s.rememberedSessionNames() {
		remembered, ok := s.recallSession(name)
		if !ok || !s.beginResume(remembered) {
			continue
		}
		if !s.config.ResumeSessionsOnStart { // an own machine has one workspace, which is there already
			var opts workspaceRuntimeOpts
			if remembered.Task != nil {
				opts.TaskID = remembered.Task.TaskID
			}
			s.upsertWorkspaceRuntime(remembered.WorkspaceID, "", "", "running", "", opts)
		}
		if _, err := s.registerFromMemory(remembered); err != nil {
			slog.Warn("Chat not registered yet after a restart", "sessionId", remembered.SessionID, "error", err)
		}
		go s.resumeUntilOpen(name, remembered)
	}
}

// recallSession reads what was kept for a chat. What can no longer be used is recorded and removed;
// what could not be read this time is recorded and left alone.
func (s *Server) recallSession(name string) (rememberedSession, bool) {
	s.rememberedSessionsMu.Lock()
	defer s.rememberedSessionsMu.Unlock()
	remembered, err := s.readRememberedSession(name)
	if err != nil {
		slog.Error("Chat settings unreadable after a restart", "file", name, "error", err)
		s.appendNodeEvent("", "error", "agent_session.settings_unreadable", "A chat did not come back after a restart: its saved settings are unreadable", map[string]interface{}{"file": name})
		var syntax *json.SyntaxError
		var kind *json.UnmarshalTypeError
		if errors.As(err, &syntax) || errors.As(err, &kind) {
			s.removeRememberedSession(name)
		}
		return remembered, false
	}
	if rememberedSessionName(remembered.SessionID) != name || remembered.WorkspaceID == "" {
		slog.Error("Chat settings do not name their chat", "file", name)
		s.removeRememberedSession(name)
		return remembered, false
	}
	if s.config.ResumeSessionsOnStart {
		return remembered, true
	}
	metadata, err := s.store.GetWorkspaceMetadata(remembered.WorkspaceID)
	if err != nil {
		slog.Error("Workspace of a chat unreadable after a restart", "workspace", remembered.WorkspaceID, "error", err)
		return remembered, false
	}
	deletion, _ := s.store.GetWorkspaceDeletion(remembered.WorkspaceID)
	if metadata == nil || metadata.Evicted || deletion != "" {
		slog.Info("Chat settings removed: the workspace is gone", "sessionId", remembered.SessionID, "workspace", remembered.WorkspaceID)
		s.removeRememberedSession(name)
		return remembered, false
	}
	return remembered, true
}

// beginResume claims a chat that is wanted. Only one resume of a chat runs at a time.
func (s *Server) beginResume(m rememberedSession) bool {
	key := m.WorkspaceID + ":" + m.SessionID
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	if s.resumingSessions[key] {
		return false
	}
	if s.resumingSessions == nil {
		s.resumingSessions = make(map[string]bool)
	}
	s.resumingSessions[key] = true
	return true
}

func (s *Server) endResume(m rememberedSession) {
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	delete(s.resumingSessions, m.WorkspaceID+":"+m.SessionID)
}

// resumeForPrompt starts the agent of a chat again that could not be brought back, now that someone
// wrote to it. The chat is looked up by its workspace too: the ids come from a request.
func (s *Server) resumeForPrompt(workspaceID, sessionID string) {
	if !s.remembersSessions() {
		return
	}
	session, ok := s.agentSessions.Get(workspaceID, sessionID)
	if !ok || session.Status == agentsessions.StatusStopped || session.Status == agentsessions.StatusSuspended {
		return
	}
	name := rememberedSessionName(sessionID)
	s.rememberedSessionsMu.Lock()
	remembered, err := s.readRememberedSession(name)
	s.rememberedSessionsMu.Unlock()
	if err != nil || remembered.WorkspaceID != workspaceID || !s.beginResume(remembered) {
		return
	}
	go s.resumeUntilOpen(name, remembered)
}

// resumeUntilOpen owns the claim of beginResume.
func (s *Server) resumeUntilOpen(name string, remembered rememberedSession) {
	defer s.endResume(remembered)
	began := time.Now()
	report := func(attempt int, err error) agentRestartReport {
		r := agentRestartReport{Attempt: attempt, ElapsedMs: time.Since(began).Milliseconds()}
		if err != nil {
			r.Error = restartErrorText(err)
		}
		return r
	}
	if session, ok := s.agentSessions.Get(remembered.WorkspaceID, remembered.SessionID); ok && session.Status == agentsessions.StatusRunning {
		s.noteRestart(remembered, "recovering", report(0, nil))
	}
	err := s.waitForSystemProvisioning(context.Background())
	if err != nil {
		// Host setup restarts Docker, which cuts every agent off. Without it nothing can be opened.
		s.recordResume(remembered, 0, 0, err)
		s.noteRestart(remembered, "error", report(0, err))
		return
	}
	for attempt := 1; attempt <= sessionResumeAttempts; attempt++ {
		started, gone := time.Now(), false
		var host *acp.SessionHost
		host, err = s.resumeFromMemory(remembered, attempt == sessionResumeAttempts)
		if errors.Is(err, errChatNotWanted) {
			slog.Info("Chat not resumed after a restart", "sessionId", remembered.SessionID, "reason", err)
			return
		}
		if remembered, gone = s.recallAgain(name, remembered); gone {
			return // the chat ended meanwhile
		}
		s.recordResume(remembered, attempt, time.Since(started), err)
		if err == nil {
			restored := report(attempt, nil)
			restored.Restored, restored.CutOffTurn, restored.CutOffTurns = true, remembered.UnreportedCutOff, remembered.CutOffTurns
			s.confirmRestored(name, remembered, restored)
			host.ReportCurrentActivity() // SAM sends messages from here on
			return
		}
		if attempt == sessionResumeAttempts {
			break
		}
		s.noteRestart(remembered, "recovering", report(attempt, err))
		select {
		case <-s.done:
			return
		case <-time.After(sessionResumeDelay):
		}
	}
	slog.Error("Chat could not be resumed after a restart", "sessionId", remembered.SessionID, "error", err)
	s.noteRestart(remembered, "error", report(sessionResumeAttempts, err))
	s.stopResumableAgentProcess(remembered.WorkspaceID, remembered.SessionID) // the next prompt tries again
}

// recallAgain reads the record again, since a chat goes on changing while it comes back. An
// unreadable record leaves the known one in place.
func (s *Server) recallAgain(name string, known rememberedSession) (latest rememberedSession, gone bool) {
	s.rememberedSessionsMu.Lock()
	defer s.rememberedSessionsMu.Unlock()
	latest, err := s.readRememberedSession(name)
	if errors.Is(err, os.ErrNotExist) {
		return known, true
	}
	if err != nil {
		return known, false
	}
	return latest, false
}

func (s *Server) recordResume(m rememberedSession, attempt int, took time.Duration, err error) {
	detail := map[string]interface{}{"sessionId": m.SessionID, "attempt": attempt, "ms": took.Milliseconds(), "turnInterrupted": m.UnreportedCutOff != 0}
	if err == nil {
		slog.Info("Chat resumed after a restart", "sessionId", m.SessionID, "attempt", attempt, "ms", took.Milliseconds())
		s.appendNodeEvent(m.WorkspaceID, "info", "agent_session.resumed_after_restart", "Chat resumed after a restart of the VM agent", detail)
		return
	}
	slog.Warn("Chat not resumed yet", "sessionId", m.SessionID, "attempt", attempt, "error", err)
	detail["error"] = err.Error()
	s.appendNodeEvent(m.WorkspaceID, "warn", "agent_session.resume_failed", "Chat not resumed yet after a restart of the VM agent", detail)
}

// resumeFromMemory opens the chat's conversation again. The last attempt starts the agent in a new
// conversation if the old one cannot be opened: the files are all there, and a chat that answers
// without its history is better than one that is gone.
func (s *Server) resumeFromMemory(m rememberedSession, last bool) (*acp.SessionHost, error) {
	runtime, ok := s.getWorkspaceRuntime(m.WorkspaceID)
	if !ok {
		return nil, fmt.Errorf("workspace %s is not on this agent", m.WorkspaceID)
	}
	session, err := s.registerFromMemory(m)
	if err != nil {
		return nil, err
	}
	if session.Status == agentsessions.StatusStopped || session.Status == agentsessions.StatusSuspended {
		return nil, errChatNotWanted // its owner's last word, given before the restart or since
	}
	s.agentSessions.ClearError(m.WorkspaceID, m.SessionID)
	s.changeRememberedSession(m.SessionID, s.rememberCutOff)
	ctx, cancel := context.WithTimeout(context.Background(), sessionResumeTimeout)
	defer cancel()
	if m.Worktree != "" { // never open the conversation against the main checkout instead
		containerID, mainWorkDir, user, err := s.resolveContainerForWorkspaceContext(ctx, m.WorkspaceID)
		if err == nil {
			_, err = s.resolveExplicitWorktreeWorkDir(ctx, m.WorkspaceID, containerID, user, mainWorkDir, m.Worktree)
		}
		if err != nil {
			return nil, fmt.Errorf("the chat's worktree is unavailable: %w", err)
		}
	}
	host := s.getOrCreateSessionHostForRestore(ctx, m.WorkspaceID+":"+m.SessionID, m.WorkspaceID, m.SessionID, session, runtime, sessionHostCreationOptions{requestedWorktree: m.Worktree})
	if host == nil {
		return nil, fmt.Errorf("the workspace does not accept a session now")
	}
	host.ConfigureAcpInteractions(m.Interactions)
	host.RetryFailedStart(!last)
	if last || session.AcpSessionID == "" {
		err = startResumedSessionAgent(ctx, host, m.AgentType)
	} else {
		err = restoreResumedSessionAgent(ctx, host, m.AgentType, session.AcpSessionID, "")
	}
	if err != nil {
		return nil, err
	}
	host.RetryFailedStart(false)
	return host, nil
}

// Like restoreResumedSessionAgent, only the agent's own handshake is replaced in tests.
var startResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType string) error {
	host.SelectAgent(ctx, agentType)
	if status := host.Status(); status != acp.HostReady && status != acp.HostPrompting {
		return fmt.Errorf("the coding agent did not start: %s", status)
	}
	return nil
}

// registerFromMemory makes the session known again as it was, without starting anything. A session
// that is known already stays as it is.
func (s *Server) registerFromMemory(m rememberedSession) (agentsessions.Session, error) {
	none := agentsessions.Session{}
	if session, exists := s.agentSessions.Get(m.WorkspaceID, m.SessionID); exists {
		return session, nil
	}
	tabs, err := s.store.ListTabs(m.WorkspaceID)
	if err != nil {
		return none, err
	}
	acpSessionID := m.Conversation
	for _, tab := range tabs {
		if tab.ID == m.SessionID && tab.AcpSessionID != "" {
			acpSessionID = tab.AcpSessionID
		}
	}
	if strings.TrimSpace(m.AgentType) == "" {
		return none, fmt.Errorf("the chat never had a coding agent")
	}
	if m.ProjectID != "" && m.ChatSessionID != "" && s.getOrCreateReporter(m.WorkspaceID, m.ProjectID, m.ChatSessionID) == nil {
		return none, fmt.Errorf("message reporter unavailable")
	}
	key := m.WorkspaceID + ":" + m.SessionID
	s.sessionHostMu.Lock()
	s.sessionProfileOvr[key] = m.Profile
	if m.Task != nil {
		if s.sessionTaskCtx == nil {
			s.sessionTaskCtx = make(map[string]taskCallbackContext)
		}
		s.sessionTaskCtx[key] = *m.Task
	}
	s.sessionHostMu.Unlock()
	if _, _, err := s.agentSessions.CreateRouted(m.WorkspaceID, m.SessionID, "", "", m.ProjectID, m.ChatSessionID); err != nil {
		return none, err
	}
	if acpSessionID != "" {
		err = s.agentSessions.UpdateAcpSessionID(m.WorkspaceID, m.SessionID, acpSessionID, m.AgentType)
	}
	if err == nil && m.Status == agentsessions.StatusStopped {
		_, err = s.agentSessions.Stop(m.WorkspaceID, m.SessionID)
	}
	if err == nil && m.Status == agentsessions.StatusSuspended {
		_, err = s.agentSessions.Suspend(m.WorkspaceID, m.SessionID)
	}
	session, _ := s.agentSessions.Get(m.WorkspaceID, m.SessionID)
	return session, err
}
