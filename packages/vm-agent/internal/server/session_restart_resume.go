package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"reflect"
	"strings"
	"sync"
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
	s.removeUnfinishedWrites()
	s.restartBegan.CompareAndSwap(0, time.Now().UnixMilli())
	workspaces := map[string]bool{}
	defer func() {
		for workspaceID := range workspaces {
			s.resumes.Add(1)
			go s.endLeftoverAgentsAtStart(workspaceID)
		}
	}()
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
		workspaces[remembered.WorkspaceID] = true
		// The turn that was running is cut off now, before anything is served: a turn that starts
		// from here on is the restarted agent's own, and no later attempt may call it cut off.
		cutOffNoted := false
		if _, err := s.registerFromMemory(remembered); err != nil {
			slog.Warn("Chat not registered yet after a restart", "sessionId", remembered.SessionID, "error", err)
		} else {
			if s.fullRestartRecovery() {
				s.changeRememberedSession(remembered.SessionID, s.rememberCutOff)
			}
			cutOffNoted = true
		}
		s.resumes.Add(1)
		go s.resumeUntilOpen(name, remembered, cutOffNoted)
	}
}

// endLeftoverAgentsAtStart ends the coding agents a killed run left working in a workspace whose chats
// this run brings back, also when none of them gets its agent again: one was stopped, or its workspace
// was evicted. Host setup is waited for without the workspace's lifecycle lock, so that stopping a
// chat meanwhile is not held up.
func (s *Server) endLeftoverAgentsAtStart(workspaceID string) {
	defer s.resumes.Done()
	if err := s.waitForSystemProvisioning(context.Background()); err != nil {
		return // nothing can run in the container then; the first agent started there ends them
	}
	lifecycle := s.workspaceLifecycleLock(workspaceID)
	if err := lifecycle.Lock(context.Background()); err != nil {
		return
	}
	defer lifecycle.Unlock()
	runtime, ok := s.getWorkspaceRuntime(workspaceID)
	if !ok {
		return
	}
	if err := s.endPreviousAgents(context.Background(), runtime); err != nil {
		text := restartErrorText(err)
		slog.Error("A coding agent an earlier run left in the workspace may still work", "workspace", workspaceID, "error", text)
		s.appendNodeEvent(workspaceID, "error", "agent_session.previous_agent_not_ended", "A coding agent left by an earlier run of the VM agent may still work in the workspace", map[string]interface{}{"error": text})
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
	if !s.remembersSessions() || !s.fullRestartRecovery() {
		return
	}
	session, ok := s.agentSessions.Get(workspaceID, sessionID)
	if !ok || session.Status == agentsessions.StatusStopped || session.Status == agentsessions.StatusSuspended || !s.workspaceTakesAgents(workspaceID) {
		return
	}
	name := rememberedSessionName(sessionID)
	s.rememberedSessionsMu.Lock()
	remembered, err := s.readRememberedSession(name)
	s.rememberedSessionsMu.Unlock()
	if err != nil || remembered.WorkspaceID != workspaceID || !s.beginResume(remembered) {
		return
	}
	s.resumes.Add(1)
	go s.resumeUntilOpen(name, remembered, true)
}

// workspaceTakesAgents says whether a chat may have its agent started in its workspace now. One that
// was evicted, stopped or failed, or is being deleted, takes none: SAM brings the chat back with it.
func (s *Server) workspaceTakesAgents(workspaceID string) bool {
	if s.isEvictionFinalizing(workspaceID) {
		return false
	}
	if deletion, _ := s.store.GetWorkspaceDeletion(workspaceID); deletion != "" {
		return false
	}
	s.workspaceMu.RLock()
	defer s.workspaceMu.RUnlock()
	runtime, ok := s.workspaces[workspaceID]
	if !ok {
		return true // not registered yet; the attempt says what is missing
	}
	switch runtime.Status {
	case "evicted", "stopped", "stopping", "error", "deleted":
		return false
	}
	return true
}

// openSessionHost is the chat's agent when it is up already, started by a prompt or a browser while
// the chat was coming back. Starting it again would cut off the turn it may be running.
//
// elsewhere says the agent works in another checkout than the chat's worktree: a browser that named
// no worktree made it on the main checkout. It is the person's now and is left running, but the chat
// did not come back where it worked, so the turn the restart cut off is not continued there.
func (s *Server) openSessionHost(m rememberedSession) (host *acp.SessionHost, elsewhere bool) {
	s.sessionHostMu.Lock()
	host = s.sessionHosts[m.WorkspaceID+":"+m.SessionID]
	s.sessionHostMu.Unlock()
	if host == nil {
		return nil, false
	}
	if status := host.PublishedStatus(); status != acp.HostReady && status != acp.HostPrompting {
		return nil, false
	}
	return host, m.Worktree != "" && host.ContainerWorkDir() != m.Worktree
}

// restoredReport settles the chat's return. It names the turn the restart cut off only when the chat
// came back in its own checkout: SAM continues that turn, and must not do so in another one. Such a
// turn is then given up for good, so that no later restart reports it either.
func (s *Server) restoredReport(r agentRestartReport, m rememberedSession, elsewhere bool) agentRestartReport {
	r.Restored = true
	if !elsewhere {
		r.CutOffTurn, r.CutOffTurns = m.UnreportedCutOff, m.CutOffTurns
		return r
	}
	slog.Warn("Chat came back in another checkout than its worktree; its cut-off turn is not continued", "sessionId", m.SessionID)
	s.changeRememberedSession(m.SessionID, func(remembered *rememberedSession) bool {
		if remembered.UnreportedCutOff == 0 {
			return false
		}
		remembered.UnreportedCutOff = 0
		return true
	})
	return r
}

// resumeUntilOpen owns the claim of beginResume, and gives it up before SAM is told how the chat came
// back: telling may take minutes while SAM is away, and a prompt meanwhile may start the agent again.
func (s *Server) resumeUntilOpen(name string, remembered rememberedSession, cutOffNoted bool) {
	defer s.resumes.Done()
	release := sync.OnceFunc(func() { s.endResume(remembered) })
	defer release()
	began := time.Now()
	// Every try of this agent to bring the chat back, also one a prompt starts, names the same
	// return: SAM tells the chat once that it could not be started again, however many prompts
	// try again. Each prompt is answered by its own delivery.
	returnBegan := s.restartBegan.Load()
	if returnBegan == 0 {
		returnBegan = began.UnixMilli()
	}
	report := func(attempt int, err error) agentRestartReport {
		r := agentRestartReport{StartedAt: returnBegan, Attempt: attempt, ElapsedMs: time.Since(began).Milliseconds()}
		if err != nil {
			r.Error = restartErrorText(err)
		}
		return r
	}
	announced := false // SAM was told that the chat is coming back
	if session, ok := s.agentSessions.Get(remembered.WorkspaceID, remembered.SessionID); ok && session.Status == agentsessions.StatusRunning {
		s.noteRestart(remembered, report(0, nil))
		announced = true
	}
	err := s.waitForSystemProvisioning(context.Background())
	if err != nil {
		// Host setup restarts Docker, which cuts every agent off. Without it nothing can be opened.
		s.recordResume(remembered, 0, 0, err)
		if !s.chatStillWanted(name, remembered) {
			// Its owner stopped it or put it to sleep while the host was set up: that is its last word,
			// not that its agent could not be started.
			if announced {
				s.noteReturnEnded(remembered, release)
			}
			return
		}
		release()
		s.confirmRestart(name, remembered, report(0, err), nil)
		return
	}
	for attempt := 1; attempt <= sessionResumeAttempts; attempt++ {
		started, gone := time.Now(), false
		host, elsewhere := s.openSessionHost(remembered)
		err = nil
		if host == nil {
			host, err = s.resumeFromMemory(remembered, attempt == sessionResumeAttempts, &cutOffNoted)
		}
		if errors.Is(err, errChatNotWanted) {
			slog.Info("Chat not resumed after a restart", "sessionId", remembered.SessionID, "reason", err)
			s.endRetryingFailedStart(remembered)
			if announced {
				s.noteReturnEnded(remembered, release)
			}
			return
		}
		if remembered, gone = s.recallAgain(name, remembered); gone {
			s.endRetryingFailedStart(remembered)
			if announced {
				s.noteReturnEnded(remembered, release)
			}
			return // the chat ended meanwhile
		}
		s.recordResume(remembered, attempt, time.Since(started), err)
		if err == nil {
			// The agent may have come up by another route (a browser, a prompt) after an attempt failed.
			s.unmarkRetryingFailedStart(host)
			restored := s.restoredReport(report(attempt, nil), remembered, elsewhere)
			release()
			if current := s.confirmRestart(name, remembered, restored, host); current != nil {
				current.ReportCurrentActivity() // SAM sends messages from here on
			}
			return
		}
		if attempt == sessionResumeAttempts {
			break
		}
		s.noteRestart(remembered, report(attempt, err))
		announced = true
		select {
		case <-s.done:
			return
		case <-time.After(sessionResumeDelay):
		}
	}
	slog.Error("Chat could not be resumed after a restart", "sessionId", remembered.SessionID, "error", restartErrorText(err))
	if !s.giveUpResume(remembered) {
		host, elsewhere := s.openSessionHost(remembered)
		if host != nil {
			// Before release: a prompt may then mark the host for its own attempt.
			s.unmarkRetryingFailedStart(host)
		}
		restored := s.restoredReport(report(sessionResumeAttempts, nil), remembered, elsewhere)
		release()
		if current := s.confirmRestart(name, remembered, restored, host); current != nil {
			current.ReportCurrentActivity()
		}
		return
	}
	s.endRetryingFailedStart(remembered)
	release()
	s.confirmRestart(name, remembered, report(sessionResumeAttempts, err), nil)
}

// endRetryingFailedStart unmarks the chat's host when its return stops: a failed start from then on
// is reported as one, since no attempt follows it. The caller still holds the chat's resume claim.
func (s *Server) endRetryingFailedStart(m rememberedSession) {
	s.sessionHostMu.Lock()
	host := s.sessionHosts[m.WorkspaceID+":"+m.SessionID]
	s.sessionHostMu.Unlock()
	if host != nil {
		s.unmarkRetryingFailedStart(host)
	}
}

// unmarkRetryingFailedStart reports the host's later failed starts as failures again, unless this
// agent is ending: then every host stays marked, since the next agent brings its chat back. The
// check and the write share sessionHostMu with beginEndingAgents, which sets the flag before it
// marks the hosts under that lock, so an unmark can never land after the marking.
func (s *Server) unmarkRetryingFailedStart(host *acp.SessionHost) {
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	if !s.agentsAreEnding() {
		host.RetryFailedStart(false)
	}
}

// giveUpResume stops what the attempts left of the chat's agent, so that the next prompt starts it
// again, unless the agent came up in the meantime. It reports whether the chat was given up.
func (s *Server) giveUpResume(m rememberedSession) bool {
	lifecycle := s.workspaceLifecycleLock(m.WorkspaceID)
	if err := lifecycle.Lock(context.Background()); err != nil {
		return true
	}
	defer lifecycle.Unlock()
	if host, _ := s.openSessionHost(m); host != nil {
		return false // also one in another checkout: it may be running a turn
	}
	if s.fullRestartRecovery() { // without its next prompt starting it again, what is left may still be used
		s.stopResumableAgentProcess(m.WorkspaceID, m.SessionID)
	}
	return true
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
	text := restartErrorText(err)
	slog.Warn("Chat not resumed yet", "sessionId", m.SessionID, "attempt", attempt, "error", text)
	detail["error"] = text
	s.appendNodeEvent(m.WorkspaceID, "warn", "agent_session.resume_failed", "Chat not resumed yet after a restart of the VM agent", detail)
}

// chatStillWanted says whether a returning chat is still to come back: its record is kept, its owner
// has not stopped it or put it to sleep since, and its workspace takes agents.
func (s *Server) chatStillWanted(name string, m rememberedSession) bool {
	latest, gone := s.recallAgain(name, m)
	if gone || latest.Status == agentsessions.StatusStopped || latest.Status == agentsessions.StatusSuspended || !s.workspaceTakesAgents(m.WorkspaceID) {
		return false
	}
	if session, ok := s.agentSessions.Get(m.WorkspaceID, m.SessionID); ok {
		return session.Status != agentsessions.StatusStopped && session.Status != agentsessions.StatusSuspended
	}
	return true
}

// resumeFromMemory opens the chat's conversation again. The last attempt starts the agent in a new
// conversation if the old one cannot be opened: the files are all there, and a chat that answers
// without its history is better than one that is gone.
//
// cutOffNoted says whether the turn the restart cut off is recorded already; it is recorded the first
// time the chat is registered, and never again, since every turn after that is the new agent's.
func (s *Server) resumeFromMemory(m rememberedSession, last bool, cutOffNoted *bool) (*acp.SessionHost, error) {
	if !s.workspaceTakesAgents(m.WorkspaceID) {
		return nil, errChatNotWanted
	}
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
	if !*cutOffNoted {
		if s.fullRestartRecovery() {
			s.changeRememberedSession(m.SessionID, s.rememberCutOff)
		}
		*cutOffNoted = true
	}
	ctx, cancel := context.WithTimeout(context.Background(), sessionResumeTimeout)
	defer cancel()
	worktreeDir := ""
	if m.Worktree != "" { // never open the conversation against the main checkout instead
		containerID, mainWorkDir, user, err := s.resolveContainerForWorkspaceContext(ctx, m.WorkspaceID)
		if err == nil {
			worktreeDir, err = s.resolveExplicitWorktreeWorkDir(ctx, m.WorkspaceID, containerID, user, mainWorkDir, m.Worktree)
		}
		if err != nil {
			return nil, fmt.Errorf("the chat's worktree is unavailable: %w", err)
		}
	}
	host := s.getOrCreateSessionHostForRestore(ctx, m.WorkspaceID+":"+m.SessionID, m.WorkspaceID, m.SessionID, session, runtime, sessionHostCreationOptions{requestedWorktree: m.Worktree})
	if host == nil {
		return nil, fmt.Errorf("the workspace does not accept a session now")
	}
	// A host made before the restore, by a browser that named no worktree, works in another checkout.
	if worktreeDir != "" && host.ContainerWorkDir() != worktreeDir {
		return nil, fmt.Errorf("the chat's agent works in another checkout than its worktree")
	}
	host.ConfigureAcpInteractions(m.Interactions)
	host.RetryFailedStart(s.fullRestartRecovery())
	if s.fullRestartRecovery() && (last || session.AcpSessionID == "") {
		err = startResumedSessionAgent(ctx, host, m.AgentType)
	} else {
		err = restoreResumedSessionAgent(ctx, host, m.AgentType, session.AcpSessionID, "")
	}
	if err != nil {
		return nil, err
	}
	s.unmarkRetryingFailedStart(host)
	return host, nil
}

// Like restoreResumedSessionAgent, only the agent's own handshake is replaced in tests.
var startResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType string) error {
	host.SelectAgent(ctx, agentType)
	if status := host.Status(); status != acp.HostReady && status != acp.HostPrompting {
		if stateErr := host.StateDirectoryFailure(); stateErr != nil {
			return stateErr
		}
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
	// Only a rented VM starts such a chat afresh; an own machine leaves it unregistered, as before.
	if acpSessionID == "" && !s.fullRestartRecovery() {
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
	// Every host made for the chat later (a wake, a browser after a give-up) gets them too.
	if !reflect.DeepEqual(m.Interactions, acp.AcpInteractionRuntimeConfig{}) {
		if s.sessionManualInteractionConfig == nil {
			s.sessionManualInteractionConfig = make(map[string]acp.AcpInteractionRuntimeConfig)
		}
		s.sessionManualInteractionConfig[key] = m.Interactions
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
