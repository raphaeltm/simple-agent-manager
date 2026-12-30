package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

// The agent process ends, and a new one starts on the same disk.
func TestChatResumesAfterTheMachineRestarts(t *testing.T) {
	t.Run("power cut", func(t *testing.T) { testChatResumes(t, func(*Server) {}) })
	t.Run("clean shutdown", func(t *testing.T) { testChatResumes(t, (*Server).StopAllWorkspacesAndSessions) })
}

func testChatResumes(t *testing.T, end func(*Server)) {
	s, _ := newRestoreRetryTestServer(t)
	s.config.PersistenceDBPath = filepath.Join(t.TempDir(), "state.db")
	s.config.ResumeSessionsOnStart = true
	key := "ws:session"
	mcp := []acp.McpServerEntry{{Name: acp.SamMcpServerName, URL: "https://api.example.test/mcp", Token: "test-session-token", Headers: []acp.McpHeader{}}}
	profile := profileOverrides{SettingsResolved: true, Model: "test-model", Effort: "high"}
	task := taskCallbackContext{ProjectID: "project", TaskID: "task", WorkspaceID: "ws", TaskMode: "task", FreshWorkspace: true}
	s.registerSessionMcpServers("ws", "session", mcp)
	s.sessionProfileOvr[key], s.sessionTaskCtx = profile, map[string]taskCallbackContext{key: task}
	if err := s.store.InsertTab(persistence.Tab{ID: "session", WorkspaceID: "ws", Type: "chat", AcpSessionID: "conversation-1"}); err != nil {
		t.Fatal(err)
	}
	s.rememberSession("ws", "session", "claude-code", acp.AcpInteractionRuntimeConfig{})
	files, _ := filepath.Glob(filepath.Join(s.rememberedSessionsDir(), "*"))
	if len(files) != 1 {
		t.Fatalf("saved %v", files)
	}
	if info, _ := os.Stat(files[0]); info.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", info.Mode())
	}

	// The token of its MCP server was renewed since the chat started.
	mcp[0].Token = "renewed-session-token"
	s.registerSessionMcpServers("ws", "session", mcp)
	running, _ := s.agentSessions.Get("ws", "session")
	if s.getOrCreateSessionHost(key, "ws", "session", running, s.workspaces["ws"], "") == nil {
		t.Fatal("no session host")
	}
	end(s)
	loseMemory(s)
	s.workspaces["ws"].Status = "running"

	original, delay := restoreResumedSessionAgent, sessionResumeDelay
	sessionResumeDelay = 0
	defer func() {
		restoreResumedSessionAgent, sessionResumeDelay = original, delay
		s.stopSessionHost("ws", "session")
	}()
	reports := make(chan string, 8)
	controlPlane := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var report struct{ Activity string }
		if strings.HasSuffix(r.URL.Path, "/acp-sessions/session/activity") && json.NewDecoder(r.Body).Decode(&report) == nil {
			reports <- report.Activity
		}
	}))
	defer controlPlane.Close()
	s.acpConfig.ControlPlaneURL, s.acpConfig.NodeID = controlPlane.URL, "node"
	var asked []string
	restoreResumedSessionAgent = func(_ context.Context, _ *acp.SessionHost, agentType, conversation, _ string) error {
		asked = append(asked, agentType+" "+conversation)
		if len(asked) == 1 {
			return errors.New("network is not up yet")
		}
		return nil
	}
	resumeAndWait(t, s)

	if want := []string{"claude-code conversation-1", "claude-code conversation-1"}; !reflect.DeepEqual(asked, want) {
		t.Fatalf("asked for %v", asked)
	}
	// SAM holds back a chat's messages until it hears that the agent is free again.
	// An own machine tells SAM nothing of the return itself, until
	// tasks/backlog/2026-12-28-own-machine-restart-restore.md.
	select {
	case activity := <-reports:
		time.Sleep(200 * time.Millisecond) // a report that should not come has time to arrive
		if activity != "idle" || len(reports) != 0 {
			t.Errorf("reported %q and %d more", activity, len(reports))
		}
	case <-time.After(5 * time.Second):
		t.Error("SAM was not told that the chat is ready")
	}
	session, ok := s.agentSessions.Get("ws", "session")
	if !ok || session.Status != agentsessions.StatusRunning || session.RoutedChatSessionID() != "chat" {
		t.Errorf("session %+v", session)
	}
	task.FreshWorkspace = false
	if s.sessionProfileOvr[key] != profile || s.sessionTaskCtx[key] != task || !reflect.DeepEqual(s.sessionMcpServers[key], mcp) || s.sessionHosts[key] == nil {
		t.Errorf("settings lost: %+v %+v %+v", s.sessionProfileOvr[key], s.sessionTaskCtx[key], s.sessionMcpServers[key])
	}
}

// resumeAndWait does what main does when the agent starts, and waits until no chat is on its way.
func resumeAndWait(t *testing.T, s *Server) {
	t.Helper()
	s.ResumeRememberedSessions()
	waitForResumes(t, s)
}

// waitForResumes waits until every chat this agent was bringing back is settled and SAM was told.
func waitForResumes(t *testing.T, s *Server) {
	t.Helper()
	settled := make(chan struct{})
	go func() { s.resumes.Wait(); close(settled) }()
	select {
	case <-settled:
	case <-time.After(30 * time.Second):
		t.Fatal("every chat to be settled")
	}
}

func loseMemory(s *Server) {
	s.agentsEnding.Store(false)
	s.agentSessions = agentsessions.NewManager()
	s.sessionHosts, s.sessionMcpServers = map[string]*acp.SessionHost{}, map[string][]acp.McpServerEntry{}
	s.sessionProfileOvr, s.sessionTaskCtx = map[string]profileOverrides{}, nil
}

// An agent the owner stopped must not start again by itself, and must still be there to resume.
func TestAStoppedChatStaysStoppedAfterTheMachineRestarts(t *testing.T) {
	original := restoreResumedSessionAgent
	defer func() { restoreResumedSessionAgent = original }()
	starts := 0
	restoreResumedSessionAgent = func(context.Context, *acp.SessionHost, string, string, string) error { starts++; return nil }
	stop, suspend := (*Server).handleStopAgentSession, (*Server).handleSuspendAgentSession
	stopWorkspace := func(s *Server, w http.ResponseWriter, r *http.Request) {
		r.Body = http.NoBody
		s.handleStopWorkspace(w, r)
	}
	for name, step := range map[string]struct {
		handle func(*Server, http.ResponseWriter, *http.Request)
		resume bool
		want   agentsessions.Status
	}{
		"stopped":                {stop, false, agentsessions.StatusStopped},
		"stopped with workspace": {stopWorkspace, false, agentsessions.StatusStopped},
		"suspended":              {suspend, false, agentsessions.StatusSuspended},
		"resumed":                {suspend, true, agentsessions.StatusRunning},
	} {
		t.Run(name, func(t *testing.T) {
			s, _ := newRestoreRetryTestServer(t)
			s.config.PersistenceDBPath, s.config.ResumeSessionsOnStart = filepath.Join(t.TempDir(), "state.db"), true
			if err := s.store.InsertTab(persistence.Tab{ID: "session", WorkspaceID: "ws", Type: "chat", AcpSessionID: "conversation-1"}); err != nil {
				t.Fatal(err)
			}
			if err := s.agentSessions.UpdateAcpSessionID("ws", "session", "conversation-1", "claude-code"); err != nil {
				t.Fatal(err)
			}
			s.rememberSession("ws", "session", "claude-code", acp.AcpInteractionRuntimeConfig{})
			if w := nodeManagementPOST(t, s, func(w http.ResponseWriter, r *http.Request) { step.handle(s, w, r) }, "ws", "session", "/", nil); w.Code != http.StatusOK {
				t.Fatalf("%d %s", w.Code, w.Body)
			}
			if step.resume {
				if w := nodeManagementPOST(t, s, s.handleResumeAgentSession, "ws", "session", "/", nil); w.Code != http.StatusOK {
					t.Fatalf("resume: %d %s", w.Code, w.Body)
				}
			}
			loseMemory(s)
			starts = 0
			resumeAndWait(t, s)
			defer s.stopSessionHost("ws", "session")
			session, ok := s.agentSessions.Get("ws", "session")
			if !ok || session.Status != step.want || session.AcpSessionID != "conversation-1" || session.AgentType != "claude-code" {
				t.Errorf("session %+v", session)
			}
			if running := step.want == agentsessions.StatusRunning; running != (starts == 1) {
				t.Errorf("%d agent starts", starts)
			}
		})
	}
}

func TestChatSettingsStayOffDiskElsewhere(t *testing.T) {
	s, _ := newRestoreRetryTestServer(t)
	s.config.Role, s.config.PersistenceDBPath = config.RoleStandalone, filepath.Join(t.TempDir(), "state.db")
	s.rememberSession("ws", "session", "claude-code", acp.AcpInteractionRuntimeConfig{})
	if _, err := os.Stat(s.rememberedSessionsDir()); !os.IsNotExist(err) {
		t.Fatalf("an Instant workspace saved its chat settings: %v", err)
	}
}

func TestChatSettingsStayInTheirDirectory(t *testing.T) {
	s, _ := newRestoreRetryTestServer(t)
	s.config.PersistenceDBPath = filepath.Join(t.TempDir(), "state.db")
	for id, ok := range map[string]bool{"session": true, "../outside": false, "/etc/outside": false} {
		if err := s.writeRememberedSession(rememberedSession{SessionID: id}); (err == nil) != ok {
			t.Errorf("write %q: %v", id, err)
		}
		if _, err := s.readRememberedSession(rememberedSessionName(id)); (err == nil) != ok {
			t.Errorf("read %q: %v", id, err)
		}
	}
	if _, err := os.Stat(filepath.Join(s.rememberedSessionsDir(), "../outside.json")); !os.IsNotExist(err) {
		t.Error("a file was written outside")
	}
}

// A chat started from the workspace page reaches the agent over its WebSocket, never through /start,
// and may work in a worktree. It has to come back in that worktree, or not at all.
func TestAChatStartedFromTheBrowserResumesInItsWorktree(t *testing.T) {
	bin, repo := t.TempDir(), filepath.Join(t.TempDir(), "work")
	installACPAdapterFixtureShims(t, bin)
	if err := os.Mkdir(repo, 0o700); err != nil {
		t.Fatal(err)
	}
	runGit(t, repo, "init", "-b", "main")
	runGit(t, repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-m", "first")
	worktree := repo + "-wt-feature"
	runGit(t, repo, "worktree", "add", worktree, "-b", "feature")
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		answer := map[string]any{}
		if strings.HasSuffix(r.URL.Path, "/agent-key") {
			answer = map[string]any{"apiKey": "test-only", "credentialKind": "api-key", "credentialSource": "user", "credentialReference": "cc_credentials:provider-1", "credentialGeneration": 1, "credentialProvider": "anthropic", "providerMode": "direct"}
		}
		if strings.HasSuffix(r.URL.Path, "/runtime-assets") {
			answer = map[string]any{"workspaceId": "ws", "envVars": []any{}, "files": []any{}}
		}
		_ = json.NewEncoder(w).Encode(answer)
	}))
	defer control.Close()

	s, _ := newRestoreRetryTestServer(t)
	s.config.Role, s.config.WorkspaceDir, s.config.ControlPlaneURL = config.RoleStandalone, repo, control.URL
	s.config.GitExecTimeout, s.worktreeCache = 10*time.Second, map[string]cachedWorktreeList{}
	s.config.PersistenceDBPath, s.config.ResumeSessionsOnStart = filepath.Join(t.TempDir(), "state.db"), true
	s.acpConfig = acp.GatewayConfig{ControlPlaneURL: control.URL, CallbackToken: "test-token", NodeID: "node-1", ContainerWorkDir: repo,
		ProcessLauncher: providerLimitFixtureLauncher{json.RawMessage(`success`)}, SettingsResolved: true}
	runtime := s.workspaces["ws"]
	runtime.WorkspaceDir, runtime.ContainerWorkDir = repo, repo
	if err := s.store.InsertTab(persistence.Tab{ID: "session", WorkspaceID: "ws", Type: "chat"}); err != nil {
		t.Fatal(err)
	}
	session, _ := s.agentSessions.Get("ws", "session")
	host := s.getOrCreateSessionHost("ws:session", "ws", "session", session, runtime, worktree)
	host.SelectAgent(t.Context(), "claude-code")
	if host.Status() != acp.HostReady || host.ContainerWorkDir() != worktree {
		t.Fatalf("fixture agent: %s in %s", host.Status(), host.ContainerWorkDir())
	}
	host.Stop()
	loseMemory(s)

	original := restoreResumedSessionAgent
	defer func() {
		restoreResumedSessionAgent = original
		s.stopSessionHost("ws", "session")
	}()
	resumed := ""
	restoreResumedSessionAgent = func(_ context.Context, host *acp.SessionHost, agentType, conversation, _ string) error {
		resumed = agentType + " " + conversation + " " + host.ContainerWorkDir()
		return nil
	}
	remembered, err := s.readRememberedSession(rememberedSessionName("session"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.resumeFromMemory(remembered, false, new(bool)); err != nil || resumed != "claude-code fixture-provider-session "+worktree {
		t.Errorf("resumed %q: %v", resumed, err)
	}

	// A browser that named no worktree made the chat's host on the main checkout first.
	s.stopSessionHost("ws", "session")
	loseMemory(s)
	resumed = ""
	registered, err := s.registerFromMemory(remembered)
	if err != nil {
		t.Fatal(err)
	}
	if host := s.getOrCreateSessionHost("ws:session", "ws", "session", registered, runtime, ""); host == nil || host.ContainerWorkDir() != repo {
		t.Fatalf("fixture host on the main checkout: %v", host)
	}
	if _, err := s.resumeFromMemory(remembered, false, new(bool)); err == nil || resumed != "" {
		t.Errorf("a chat was opened in the main checkout instead of its worktree: %q %v", resumed, err)
	}

	s.stopSessionHost("ws", "session")
	loseMemory(s)
	s.worktreeCache, resumed = map[string]cachedWorktreeList{}, ""
	runGit(t, repo, "worktree", "remove", worktree)
	if _, err := s.resumeFromMemory(remembered, false, new(bool)); err == nil || resumed != "" || s.sessionHosts["ws:session"] != nil {
		t.Errorf("a chat without its worktree was opened elsewhere: %q %v", resumed, err)
	}
}
