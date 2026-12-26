package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
)

// A workspace on someone's own machine outlives a reboot: its files and the coding agent's own
// history are still on disk. rememberedSession is the rest of what a chat needs to go on, which the
// agent otherwise keeps only in memory. The file is readable by the workspace's own user alone,
// like the state database beside it, which already keeps the chat's MCP servers.
type rememberedSession struct {
	WorkspaceID   string
	SessionID     string
	AgentType     string
	ProjectID     string
	ChatSessionID string
	Profile       profileOverrides
	Task          *taskCallbackContext
	Interactions  acp.AcpInteractionRuntimeConfig
	// Worktree is set for a chat that works outside the workspace's main checkout.
	Worktree string
	// Status is what the chat was last asked to be. Only a running one starts again by itself.
	Status agentsessions.Status
	// Conversation is the coding agent's own id for it. Stopping a workspace clears its tabs, which
	// hold the id otherwise.
	Conversation string `json:",omitempty"`
}

const (
	sessionResumeAttempts = 10
	sessionResumeTimeout  = 3 * time.Minute
)

// sessionResumeDelay spaces attempts: after a reboot the network can come up later than the agent.
var sessionResumeDelay = 10 * time.Second

func (s *Server) rememberedSessionsDir() string {
	return filepath.Join(filepath.Dir(s.config.PersistenceDBPath), "sessions")
}

// rememberSession is called when SAM starts a chat, once its settings are registered.
func (s *Server) rememberSession(workspaceID, sessionID, agentType string, interactions acp.AcpInteractionRuntimeConfig) {
	if !s.config.ResumeSessionsOnStart {
		return
	}
	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		return
	}
	session, _ := s.agentSessions.Get(workspaceID, sessionID)
	s.sessionHostMu.Lock()
	remembered := s.sessionToRememberLocked(session, runtime)
	s.sessionHostMu.Unlock()
	remembered.AgentType, remembered.Interactions = agentType, interactions
	s.rememberedSessionsMu.Lock()
	defer s.rememberedSessionsMu.Unlock()
	s.saveRememberedSession(remembered)
}

// The caller holds sessionHostMu.
func (s *Server) sessionToRememberLocked(session agentsessions.Session, runtime *WorkspaceRuntime) rememberedSession {
	key := runtime.ID + ":" + session.ID
	remembered := rememberedSession{WorkspaceID: runtime.ID, SessionID: session.ID,
		ProjectID: runtime.ProjectID, ChatSessionID: firstNonEmpty(session.RoutedChatSessionID(), runtime.ChatSessionID),
		Profile: s.sessionProfileOvr[key], Status: session.Status, Conversation: session.AcpSessionID}
	if task, ok := s.sessionTaskCtx[key]; ok {
		task.FreshWorkspace = false // it has run: a later failure is not a first-start failure
		remembered.Task = &task
	}
	return remembered
}

// conversationMemory is told by the agent's host that a conversation was opened, however the chat
// was started: by SAM, from the browser, or resumed in another worktree. The host holds its own lock
// then, so everything that needs sessionHostMu is gathered beforehand.
type conversationMemory struct {
	server *Server
	chat   rememberedSession
}

func (s *Server) rememberConversations(cfg *acp.GatewayConfig, session agentsessions.Session, runtime *WorkspaceRuntime) {
	if s.config == nil || !s.config.ResumeSessionsOnStart || runtime == nil {
		return
	}
	chat := s.sessionToRememberLocked(session, runtime)
	chat.Interactions = s.sessionManualInteractionConfig[runtime.ID+":"+session.ID]
	if runtime.ContainerWorkDir != "" && cfg.ContainerWorkDir != runtime.ContainerWorkDir {
		chat.Worktree = cfg.ContainerWorkDir
	}
	cfg.TabStore = conversationMemory{server: s, chat: chat}
}

func (m conversationMemory) UpdateTabAcpSessionID(sessionID, acpSessionID string) error {
	if err := m.server.store.UpdateTabAcpSessionID(sessionID, acpSessionID); err != nil {
		return err
	}
	session, ok := m.server.agentSessions.Get(m.chat.WorkspaceID, sessionID)
	if !ok {
		return nil
	}
	m.server.rememberedSessionsMu.Lock()
	defer m.server.rememberedSessionsMu.Unlock()
	remembered, err := m.server.readRememberedSession(rememberedSessionName(sessionID))
	if err != nil {
		remembered = m.chat
	}
	remembered.AgentType, remembered.Status, remembered.Worktree = session.AgentType, session.Status, m.chat.Worktree
	remembered.Conversation = acpSessionID
	m.server.saveRememberedSession(remembered)
	return nil
}

// rememberSessionStatus is called when a chat was stopped, suspended or resumed, so that a restart
// does not start an agent its owner had stopped.
func (s *Server) rememberSessionStatus(workspaceID, sessionID string) {
	if !s.config.ResumeSessionsOnStart {
		return
	}
	session, ok := s.agentSessions.Get(workspaceID, sessionID)
	if !ok {
		return
	}
	s.rememberedSessionsMu.Lock()
	defer s.rememberedSessionsMu.Unlock()
	remembered, err := s.readRememberedSession(rememberedSessionName(sessionID))
	if errors.Is(err, os.ErrNotExist) {
		return // it never started
	}
	if err != nil {
		slog.Error("Chat status not saved: its settings are unreadable", "sessionId", sessionID, "error", err)
		return
	}
	remembered.Status = session.Status
	s.saveRememberedSession(remembered)
}

func rememberedSessionName(sessionID string) string { return sessionID + ".json" }

// readRememberedSession and saveRememberedSession go through os.Root: a session id reaches them from
// a request, and a name that points outside the directory is refused.
func (s *Server) readRememberedSession(name string) (rememberedSession, error) {
	var remembered rememberedSession
	dir, err := os.OpenRoot(s.rememberedSessionsDir())
	if err != nil {
		return remembered, err
	}
	defer dir.Close()
	body, err := dir.ReadFile(name)
	if err == nil {
		err = json.Unmarshal(body, &remembered)
	}
	return remembered, err
}

// The caller holds rememberedSessionsMu.
func (s *Server) saveRememberedSession(remembered rememberedSession) {
	if err := s.writeRememberedSession(remembered); err != nil {
		slog.Warn("Chat will not come back after a restart: its settings were not saved", "sessionId", remembered.SessionID, "error", err)
	}
}

func (s *Server) writeRememberedSession(remembered rememberedSession) error {
	body, err := json.Marshal(remembered)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(s.rememberedSessionsDir(), 0o700); err != nil {
		return err
	}
	dir, err := os.OpenRoot(s.rememberedSessionsDir())
	if err != nil {
		return err
	}
	defer dir.Close()
	name := rememberedSessionName(remembered.SessionID)
	if err := dir.WriteFile(name+".tmp", body, 0o600); err != nil {
		return err
	}
	return dir.Rename(name+".tmp", name)
}

// endAgentsUntilNextStart is the clean shutdown of a workspace that goes on after it: the agents end,
// while everything saved for their chats stays. Stopping the chats would delete their MCP servers.
func (s *Server) endAgentsUntilNextStart(workspaceID string) {
	s.cancelSecretExecutionsForOwner(workspaceID, "")
	var hosts []*acp.SessionHost
	s.sessionHostMu.Lock()
	for key, host := range s.sessionHosts {
		if strings.HasPrefix(key, workspaceID+":") {
			hosts = append(hosts, host)
			delete(s.sessionHosts, key)
		}
	}
	s.sessionHostMu.Unlock()
	for _, host := range hosts {
		host.Stop()
	}
}

// ResumeRememberedSessions brings every chat of this workspace back after a restart, in the same
// conversation and, for one that was stopped or suspended, in that state. SAM keeps messages for a chat whose agent is not up yet, so they arrive afterwards.
func (s *Server) ResumeRememberedSessions() {
	if !s.config.ResumeSessionsOnStart {
		return
	}
	files, _ := filepath.Glob(filepath.Join(s.rememberedSessionsDir(), "*.json"))
	for _, file := range files {
		go s.resumeRememberedSession(filepath.Base(file))
	}
}

func (s *Server) resumeRememberedSession(name string) {
	remembered, err := s.readRememberedSession(name)
	if err != nil {
		slog.Error("Chat settings unreadable after a restart", "file", name, "error", err)
		return
	}
	for attempt := 1; ; attempt++ {
		started := time.Now()
		if err = s.resumeFromMemory(remembered); err == nil {
			slog.Info("Chat resumed after a restart", "sessionId", remembered.SessionID, "attempt", attempt, "ms", time.Since(started).Milliseconds())
			return
		}
		slog.Warn("Chat not resumed yet", "sessionId", remembered.SessionID, "attempt", attempt, "error", err)
		if attempt == sessionResumeAttempts {
			break
		}
		select {
		case <-s.done:
			return
		case <-time.After(sessionResumeDelay):
		}
	}
	slog.Error("Chat could not be resumed after a restart", "sessionId", remembered.SessionID, "error", err)
}

func (s *Server) resumeFromMemory(m rememberedSession) error {
	runtime, ok := s.getWorkspaceRuntime(m.WorkspaceID)
	if !ok {
		return fmt.Errorf("workspace %s is not on this agent", m.WorkspaceID)
	}
	session, exists := s.agentSessions.Get(m.WorkspaceID, m.SessionID)
	if !exists {
		var err error
		if session, err = s.registerFromMemory(m); err != nil {
			return err
		}
	}
	switch m.Status {
	case agentsessions.StatusStopped:
		_, err := s.agentSessions.Stop(m.WorkspaceID, m.SessionID)
		return err
	case agentsessions.StatusSuspended:
		_, err := s.agentSessions.Suspend(m.WorkspaceID, m.SessionID)
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), sessionResumeTimeout)
	defer cancel()
	if m.Worktree != "" { // never open the conversation against the main checkout instead
		containerID, mainWorkDir, user, err := s.resolveContainerForWorkspaceContext(ctx, m.WorkspaceID)
		if err == nil {
			_, err = s.resolveExplicitWorktreeWorkDir(ctx, m.WorkspaceID, containerID, user, mainWorkDir, m.Worktree)
		}
		if err != nil {
			return fmt.Errorf("the chat's worktree is unavailable: %w", err)
		}
	}
	host := s.getOrCreateSessionHostForRestore(ctx, m.WorkspaceID+":"+m.SessionID, m.WorkspaceID, m.SessionID, session, runtime, sessionHostCreationOptions{requestedWorktree: m.Worktree})
	if host == nil {
		return fmt.Errorf("the workspace does not accept a session now")
	}
	host.ConfigureAcpInteractions(m.Interactions)
	if err := restoreResumedSessionAgent(ctx, host, m.AgentType, session.AcpSessionID, ""); err != nil {
		return err
	}
	host.ReportCurrentActivity() // whatever it was doing ended with the restart: it waits for a message
	return nil
}

// registerFromMemory makes the session known again as it was, without starting anything.
func (s *Server) registerFromMemory(m rememberedSession) (agentsessions.Session, error) {
	none := agentsessions.Session{}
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
	if acpSessionID == "" {
		return none, fmt.Errorf("the coding agent never opened this conversation")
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
	if err := s.agentSessions.UpdateAcpSessionID(m.WorkspaceID, m.SessionID, acpSessionID, m.AgentType); err != nil {
		return none, err
	}
	session, _ := s.agentSessions.Get(m.WorkspaceID, m.SessionID)
	return session, nil
}
