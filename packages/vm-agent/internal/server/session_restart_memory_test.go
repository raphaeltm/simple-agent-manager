package server

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/persistence"
)

// The agent process ends without warning, as in a power cut, and a new one starts on the same disk.
func TestChatResumesAfterTheMachineRestarts(t *testing.T) {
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
	loseMemory(s)

	original, delay := restoreResumedSessionAgent, sessionResumeDelay
	sessionResumeDelay = 0
	defer func() {
		restoreResumedSessionAgent, sessionResumeDelay = original, delay
		s.stopSessionHost("ws", "session")
	}()
	var asked []string
	restoreResumedSessionAgent = func(_ context.Context, _ *acp.SessionHost, agentType, conversation, _ string) error {
		asked = append(asked, agentType+" "+conversation)
		if len(asked) == 1 {
			return errors.New("network is not up yet")
		}
		return nil
	}
	s.resumeRememberedSession(filepath.Base(files[0]))

	if want := []string{"claude-code conversation-1", "claude-code conversation-1"}; !reflect.DeepEqual(asked, want) {
		t.Fatalf("asked for %v", asked)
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

func loseMemory(s *Server) {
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
	for name, step := range map[string]struct {
		handle func(*Server, http.ResponseWriter, *http.Request)
		resume bool
		want   agentsessions.Status
	}{
		"stopped":   {stop, false, agentsessions.StatusStopped},
		"suspended": {suspend, false, agentsessions.StatusSuspended},
		"resumed":   {suspend, true, agentsessions.StatusRunning},
	} {
		t.Run(name, func(t *testing.T) {
			s, _ := newRestoreRetryTestServer(t)
			s.config.PersistenceDBPath, s.config.ResumeSessionsOnStart = filepath.Join(t.TempDir(), "state.db"), true
			if err := s.store.InsertTab(persistence.Tab{ID: "session", WorkspaceID: "ws", Type: "chat", AcpSessionID: "conversation-1"}); err != nil {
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
			s.resumeRememberedSession(rememberedSessionName("session"))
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
	s.config.PersistenceDBPath = filepath.Join(t.TempDir(), "state.db")
	s.rememberSession("ws", "session", "claude-code", acp.AcpInteractionRuntimeConfig{})
	if _, err := os.Stat(s.rememberedSessionsDir()); !os.IsNotExist(err) {
		t.Fatalf("a cloud workspace saved its chat settings: %v", err)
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
