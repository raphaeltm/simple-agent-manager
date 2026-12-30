package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/config"
)

// A workspace outlives this agent: after a restart of the agent, or of someone's own machine, its
// files and the coding agent's own history are still there. rememberedSession is the rest of what a
// chat needs to go on, which the agent otherwise keeps only in memory. It holds no credential. Only
// the user this agent runs as can read the file (on a rented VM root, outside every container), like
// the state database beside it, which already keeps the chat's MCP servers.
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
	// TurnStartedAt is set (Unix ms) while the coding agent works on a message, so that a restart
	// knows it cut the work off, and which work.
	TurnStartedAt int64 `json:",omitempty"`
	// CutOffTurns says when (Unix ms) a restart cut off a turn, once for each turn cut off since the
	// agent last finished one. SAM stops continuing by itself when they pile up within its window:
	// the work itself may be what brings the agent down. They are the times of the cut-offs, not of
	// the turns' starts, because a turn that began long ago and is cut off now counts as now.
	CutOffTurns []int64 `json:",omitempty"`
	// UnreportedCutOff is the last of them until SAM has confirmed that it knows.
	UnreportedCutOff int64 `json:",omitempty"`
}

// maxCutOffTurns bounds the record. It must stay above the highest continuation limit an admin can
// set (chat.restartContinuationLimit, max 20 in admin-settings-agent-restart-definitions.ts): SAM
// counts this turn plus the earlier ones it is sent, so a record of only 20 would never reach 21 and
// a limit of 20 would never stop a chat.
const maxCutOffTurns = 21

// remembersSessions is true where workspaces outlive the agent: on a rented VM and on someone's own
// machine, but not in an Instant container. RESUME_SESSIONS_ON_START marks an own machine only.
func (s *Server) remembersSessions() bool {
	return s.config != nil && (s.config.ResumeSessionsOnStart || s.config.Role == config.RoleWorkspace)
}

func (s *Server) rememberedSessionsDir() string {
	return rememberedSessionsFolder(s.config.PersistenceDBPath)
}

// rememberedSessionsFolder is where remembered chats live, beside the state store. The state-folder
// sweep (secureStateFolder) also makes it owner-only, for files an earlier run left looser.
func rememberedSessionsFolder(persistenceDBPath string) string {
	return filepath.Join(filepath.Dir(persistenceDBPath), "sessions")
}

// rememberSession is called when SAM starts a chat, once its settings are registered.
func (s *Server) rememberSession(workspaceID, sessionID, agentType string, interactions acp.AcpInteractionRuntimeConfig) {
	if !s.remembersSessions() {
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
	if urlCarriesCredential(remembered.Profile.OpencodeBaseURL) {
		// Shown on the node page, so the owner can see why this chat ends with the agent.
		s.appendNodeEvent(workspaceID, "warn", "agent_session.not_kept", "This chat will not come back after a restart of the VM agent: its model endpoint address carries a credential", map[string]interface{}{"sessionId": sessionID})
	}
	s.rememberedSessionsMu.Lock()
	defer s.rememberedSessionsMu.Unlock()
	if known, err := s.readRememberedSession(rememberedSessionName(sessionID)); err == nil {
		remembered.TurnStartedAt, remembered.CutOffTurns, remembered.UnreportedCutOff = known.TurnStartedAt, known.CutOffTurns, known.UnreportedCutOff // SAM repeats a start whose answer it did not get
	}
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
	if !s.remembersSessions() || runtime == nil {
		return
	}
	chat := s.sessionToRememberLocked(session, runtime)
	chat.Interactions = s.sessionManualInteractionConfig[runtime.ID+":"+session.ID]
	if runtime.ContainerWorkDir != "" && cfg.ContainerWorkDir != runtime.ContainerWorkDir {
		chat.Worktree = cfg.ContainerWorkDir
	}
	cfg.TabStore = conversationMemory{server: s, chat: chat}
	cfg.OnTurnStarted = func() { s.rememberTurnStarted(session.ID) }
	cfg.OnTurnEnded = func(completed bool) { s.rememberTurnEnded(session.ID, completed) }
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
	remembered.AgentType, remembered.Status = session.AgentType, session.Status
	// A chat moved to another worktree is remembered there. One opened on the main checkout keeps
	// its worktree: that is what a browser naming none does, and the chat belongs in its worktree.
	if m.chat.Worktree != "" || err != nil {
		remembered.Worktree = m.chat.Worktree
	}
	remembered.Conversation = acpSessionID
	m.server.saveRememberedSession(remembered)
	return nil
}

// rememberSessionStatus is called when a chat was stopped, suspended or resumed, so that a restart
// does not start an agent its owner had stopped.
func (s *Server) rememberSessionStatus(workspaceID, sessionID string) {
	if !s.remembersSessions() {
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
		unsaved, kept := s.unsavedSessions[sessionID]
		if !kept {
			return // it never started
		}
		// A record that could not be written follows the chat's status as a written one does, so a
		// later turn never writes a stopped chat back with its old status (recordAcceptedTurn).
		remembered, err = unsaved, nil
	}
	if err != nil {
		if session.Status == agentsessions.StatusStopped && !s.config.ResumeSessionsOnStart {
			s.removeRememberedSession(rememberedSessionName(sessionID)) // nothing of a stopped chat stays
			return
		}
		slog.Error("Chat status not saved: its settings are unreadable", "sessionId", sessionID, "error", err)
		return
	}
	remembered.Status = session.Status
	if session.Status != agentsessions.StatusRunning {
		remembered.TurnStartedAt, remembered.UnreportedCutOff = 0, 0 // whoever stopped the chat also ended what it was doing
	}
	s.saveRememberedSession(remembered)
}

// Turns are written only where a restart continues them. On an own machine the record keeps the
// shape it had before restarts were restored (fullRestartRecovery).
func (s *Server) rememberTurnStarted(sessionID string) {
	if !s.fullRestartRecovery() {
		return
	}
	s.changeRememberedSession(sessionID, func(remembered *rememberedSession) bool {
		if remembered.TurnStartedAt != 0 {
			return false
		}
		remembered.TurnStartedAt = time.Now().UnixMilli()
		return true
	})
}

// recordAcceptedTurn puts a turn on record, and reads it back, before the agent tells SAM it took a
// prompt. SAM counts that answer as delivered and does not send the message again, so a restart
// between the answer and the turn's start would bring the chat back idle and the message would be
// lost. An error means the turn is not on record and the prompt must be refused.
//
// Nothing is written where no turn is continued (an own machine, an Instant container), nor for a
// chat that is not kept: it has no record and ends with this agent rather than coming back idle. A
// chat whose record could not be written is kept, though: its record is written now, with the turn,
// or the prompt is refused. Otherwise a later save could bring it back idle after a restart.
func (s *Server) recordAcceptedTurn(sessionID string) error {
	if !s.remembersSessions() || !s.fullRestartRecovery() {
		return nil
	}
	s.rememberedSessionsMu.Lock()
	defer s.rememberedSessionsMu.Unlock()
	if s.agentsEnding.Load() {
		return errors.New("this agent is shutting down")
	}
	name := rememberedSessionName(sessionID)
	remembered, err := s.readRememberedSession(name)
	unwritten := false
	if errors.Is(err, os.ErrNotExist) {
		unsaved, kept := s.unsavedSessions[sessionID]
		if !kept {
			return nil
		}
		remembered, err, unwritten = unsaved, nil, true
	}
	if err != nil {
		return fmt.Errorf("chat record unreadable: %w", err)
	}
	if remembered.TurnStartedAt == 0 || unwritten {
		if remembered.TurnStartedAt == 0 {
			remembered.TurnStartedAt = time.Now().UnixMilli()
		}
		if err := s.writeRememberedSession(remembered); err != nil {
			return fmt.Errorf("turn not saved: %w", err)
		}
	}
	saved, err := s.readRememberedSession(name)
	if err != nil {
		return fmt.Errorf("saved turn unreadable: %w", err)
	}
	if saved.TurnStartedAt == 0 {
		return errors.New("saved record holds no turn")
	}
	delete(s.unsavedSessions, sessionID)
	return nil
}

func (s *Server) rememberTurnEnded(sessionID string, completed bool) {
	if !s.fullRestartRecovery() {
		return
	}
	s.changeRememberedSession(sessionID, func(remembered *rememberedSession) bool {
		if remembered.TurnStartedAt == 0 && (!completed || len(remembered.CutOffTurns) == 0 && remembered.UnreportedCutOff == 0) {
			return false
		}
		remembered.TurnStartedAt = 0
		if completed {
			// A finished turn ends the run of cut-off ones, and a cut-off turn SAM never heard of is
			// no longer one to continue.
			remembered.CutOffTurns, remembered.UnreportedCutOff = nil, 0
		}
		return true
	})
}

// rememberCutOff turns the turn that was running when the agent ended into one that was cut off.
func (s *Server) rememberCutOff(remembered *rememberedSession) bool {
	if remembered.TurnStartedAt == 0 {
		return false
	}
	remembered.UnreportedCutOff = remembered.TurnStartedAt
	// This runs when the new agent starts, so the time is when the restart was noticed, a little
	// after the old agent ended. That only ever counts a cut-off as more recent than it was.
	remembered.CutOffTurns = append(remembered.CutOffTurns, time.Now().UnixMilli())
	if extra := len(remembered.CutOffTurns) - maxCutOffTurns; extra > 0 {
		remembered.CutOffTurns = remembered.CutOffTurns[extra:]
	}
	remembered.TurnStartedAt = 0
	return true
}

// changeRememberedSession saves what change made of the record, if it says so. While this agent shuts
// down the record stays as it is: the turns that end then were cut off, not finished.
func (s *Server) changeRememberedSession(sessionID string, change func(*rememberedSession) bool) {
	if !s.remembersSessions() {
		return
	}
	s.rememberedSessionsMu.Lock()
	defer s.rememberedSessionsMu.Unlock()
	remembered, err := s.readRememberedSession(rememberedSessionName(sessionID))
	if err == nil && !s.agentsEnding.Load() && change(&remembered) {
		s.saveRememberedSession(remembered)
	}
}

// forgetRememberedSessions removes what was kept for the chats of a workspace that is gone. Nothing
// can save them again: saveRememberedSession asks for the chat, which is removed first.
func (s *Server) forgetRememberedSessions(workspaceID string) {
	if !s.remembersSessions() {
		return
	}
	s.rememberedSessionsMu.Lock()
	defer s.rememberedSessionsMu.Unlock()
	for _, name := range s.rememberedSessionNames() {
		if remembered, err := s.readRememberedSession(name); err == nil && remembered.WorkspaceID == workspaceID {
			s.removeRememberedSession(name)
		}
	}
	for sessionID, unsaved := range s.unsavedSessions {
		if unsaved.WorkspaceID == workspaceID {
			delete(s.unsavedSessions, sessionID)
		}
	}
}

func (s *Server) rememberedSessionNames() []string {
	files, _ := filepath.Glob(filepath.Join(s.rememberedSessionsDir(), "*.json"))
	for i, file := range files {
		files[i] = filepath.Base(file)
	}
	return files
}

// removeRememberedSession removes a record and an unfinished write of it, which a crash between
// writing and renaming leaves behind.
func (s *Server) removeRememberedSession(name string) {
	dir, err := os.OpenRoot(s.rememberedSessionsDir())
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			slog.Error("Chat settings not removed", "file", name, "error", err)
		}
		return
	}
	defer func() { _ = dir.Close() }()
	for _, file := range []string{name, name + ".tmp"} {
		if err := dir.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
			slog.Error("Chat settings not removed", "file", file, "error", err)
		}
	}
}

// removeUnfinishedWrites removes what writes cut off by the end of the previous agent left behind.
// Nothing reads them; the record they were to replace is still there.
func (s *Server) removeUnfinishedWrites() {
	s.rememberedSessionsMu.Lock()
	defer s.rememberedSessionsMu.Unlock()
	files, _ := filepath.Glob(filepath.Join(s.rememberedSessionsDir(), "*.json.tmp"))
	if len(files) == 0 {
		return
	}
	dir, err := os.OpenRoot(s.rememberedSessionsDir())
	if err != nil {
		return
	}
	defer func() { _ = dir.Close() }()
	for _, file := range files {
		if err := dir.Remove(filepath.Base(file)); err != nil && !errors.Is(err, os.ErrNotExist) {
			slog.Error("Unfinished chat settings not removed", "file", filepath.Base(file), "error", err)
		}
	}
}

func rememberedSessionName(sessionID string) string { return sessionID + ".json" }

// urlCarriesCredential is true for an address with a user name, password or query, where keys are
// often put; an address that cannot be read counts as one too.
func urlCarriesCredential(address string) bool {
	if address == "" {
		return false
	}
	parsed, err := url.Parse(address)
	return err != nil || parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery
}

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

// The caller holds rememberedSessionsMu. A chat that is gone is not saved again, and on a rented VM
// neither is one that was stopped: it ended there, while an own machine keeps it to be resumed.
func (s *Server) saveRememberedSession(remembered rememberedSession) {
	if _, ok := s.agentSessions.Get(remembered.WorkspaceID, remembered.SessionID); !ok {
		return
	}
	if remembered.Status == agentsessions.StatusStopped && !s.config.ResumeSessionsOnStart {
		delete(s.unsavedSessions, remembered.SessionID)
		s.removeRememberedSession(rememberedSessionName(remembered.SessionID))
		return
	}
	if urlCarriesCredential(remembered.Profile.OpencodeBaseURL) {
		// The record holds no credential, so this chat cannot be kept. It ends with the agent, as
		// every chat did before chats were kept.
		delete(s.unsavedSessions, remembered.SessionID)
		s.removeRememberedSession(rememberedSessionName(remembered.SessionID))
		slog.Warn("Chat will not come back after a restart: its model endpoint address carries a credential", "sessionId", remembered.SessionID)
		return
	}
	if err := s.writeRememberedSession(remembered); err != nil {
		slog.Warn("Chat will not come back after a restart: its settings were not saved", "sessionId", remembered.SessionID, "error", err)
		// Kept so a prompt's turn is not taken for that of a chat that is not kept (recordAcceptedTurn).
		if s.unsavedSessions == nil {
			s.unsavedSessions = map[string]rememberedSession{}
		}
		s.unsavedSessions[remembered.SessionID] = remembered
		return
	}
	delete(s.unsavedSessions, remembered.SessionID)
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

// beginEndingAgents starts the clean shutdown of every workspace that goes on after this agent. Every
// host is marked before any is stopped: Stop waits for a start in progress, and a start that fails
// meanwhile in another host must not end its chat, since the next agent brings it back. A host made
// after this is marked when it is made (getOrCreateSessionHostForRestore).
func (s *Server) beginEndingAgents() {
	s.rememberedSessionsMu.Lock()
	s.agentsEnding.Store(true)
	s.rememberedSessionsMu.Unlock()
	if !s.fullRestartRecovery() {
		return
	}
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	// A start this stop cuts short is not a failure: the next agent brings the chat back. Hosts that
	// are already stopping (stoppingSessionHosts) were ended on purpose and are left as they are.
	for _, host := range s.sessionHosts {
		if host != nil {
			host.RetryFailedStart(true)
		}
	}
}

// endAgentsUntilNextStart is the clean shutdown of a workspace that goes on after it: the agents end,
// while everything saved for their chats stays. Stopping the chats would delete their MCP servers.
// beginEndingAgents runs first.
func (s *Server) endAgentsUntilNextStart(workspaceID string) {
	s.cancelSecretExecutionsForOwner(workspaceID, "")
	s.sessionHostMu.Lock()
	hosts := s.takeSessionHostsLocked(func(key string) bool { return strings.HasPrefix(key, workspaceID+":") })
	s.sessionHostMu.Unlock()
	for _, host := range hosts {
		host.Stop()
		s.stoppedSessionHost(host)
	}
}

// isRemembered says whether the next agent finds a record of the chat, and so can bring it back.
func (s *Server) isRemembered(sessionID string) bool {
	s.rememberedSessionsMu.Lock()
	defer s.rememberedSessionsMu.Unlock()
	_, err := s.readRememberedSession(rememberedSessionName(sessionID))
	return err == nil
}

// agentsAreEnding says whether this process is shutting its agents down for the next one, on a
// rented VM, so that what it says now about a chat must not end the chat.
func (s *Server) agentsAreEnding() bool {
	if !s.fullRestartRecovery() {
		return false
	}
	return s.agentsEnding.Load()
}
