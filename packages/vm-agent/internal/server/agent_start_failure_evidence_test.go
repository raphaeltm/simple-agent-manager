package server

import (
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

// switchableLauncher starts the real test agent process, which opens a conversation until reject is
// called and refuses every one after that.
type switchableLauncher struct {
	mu     sync.Mutex
	reject bool
	last   *acp.AgentProcess
}

func (l *switchableLauncher) Start(cfg acp.ProcessConfig) (*acp.AgentProcess, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	process, err := instantRejectedACPLauncher{acceptAuth: !l.reject}.Start(cfg)
	if err == nil {
		l.last = process
	}
	return process, err
}

// endAgent ends the running agent process; none can start again.
func (l *switchableLauncher) endAgent(t *testing.T) {
	t.Helper()
	l.mu.Lock()
	l.reject = true
	process := l.last
	l.mu.Unlock()
	if process == nil {
		t.Fatal("no agent process was started")
	}
	_ = process.Stop()
}

// createThroughEndpoint registers the session the way SAM does, tab included.
func (f *instantStartupFixture) createThroughEndpoint(t *testing.T) {
	t.Helper()
	created := nodeManagementPOST(t, f.server, f.server.handleCreateAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions", map[string]any{"sessionId": "agent-1", "label": "Agent"})
	if created.Code != http.StatusCreated {
		t.Fatalf("create=%d %s", created.Code, created.Body.String())
	}
}

func (f *instantStartupFixture) startThroughEndpoint(t *testing.T) {
	t.Helper()
	response := nodeManagementPOST(t, f.server, f.server.handleStartAgentSession, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{
		"agentType": "openai-codex", "initialPrompt": "hello", "projectId": "project-1", "taskId": "task-1", "taskMode": config.TaskModeTask, "settingsResolved": true, "freshWorkspace": true,
	})
	if response.Code != http.StatusAccepted {
		t.Fatalf("start=%d %s", response.Code, response.Body.String())
	}
}

// nextCallback returns the next task callback for which want holds.
func (f *instantStartupFixture) nextCallback(t *testing.T, what string, want func(map[string]any) bool) map[string]any {
	t.Helper()
	deadline := time.After(15 * time.Second)
	for {
		select {
		case body := <-f.received:
			if want(body) {
				return body
			}
		case <-deadline:
			t.Fatalf("no task callback with %s", what)
		}
	}
}

func isStartFailure(body map[string]any) bool {
	return body["errorMessage"] == agentStartupFailedStopReason
}

func assertPriorPromptAccepted(t *testing.T, body map[string]any, want bool) {
	t.Helper()
	if got, ok := body["priorPromptAccepted"].(bool); !ok || got != want {
		t.Fatalf("priorPromptAccepted=%#v, want the boolean %v: %#v", body["priorPromptAccepted"], want, body)
	}
}

func TestFirstStartFailureReportsNoPriorPrompt(t *testing.T) {
	f := newInstantStartupFixture(t, instantStartupScenario{})
	f.createThroughEndpoint(t)
	f.startThroughEndpoint(t)
	assertPriorPromptAccepted(t, f.nextCallback(t, "a start failure", isStartFailure), false)
}

// SAM repeats a start whose answer it did not get. The first one worked and its prompt was accepted;
// the agent then ended, and the repeated start fails.
func TestRepeatedStartFailureReportsThePriorPrompt(t *testing.T) {
	f := newInstantStartupFixture(t, instantStartupScenario{})
	launcher := &switchableLauncher{}
	f.server.acpConfig.ProcessLauncher = launcher
	f.createThroughEndpoint(t)
	f.startThroughEndpoint(t)
	f.nextCallback(t, "a finished prompt", func(body map[string]any) bool { return body["promptSucceeded"] == true })

	launcher.endAgent(t)
	f.server.sessionHostMu.Lock()
	host := f.server.sessionHosts["workspace-1:agent-1"]
	f.server.sessionHostMu.Unlock()
	deadline := time.Now().Add(15 * time.Second)
	for host.Status() != acp.HostError {
		if time.Now().After(deadline) {
			t.Fatalf("host status=%s after its agent ended, want %s", host.Status(), acp.HostError)
		}
		time.Sleep(10 * time.Millisecond)
	}

	f.startThroughEndpoint(t)
	assertPriorPromptAccepted(t, f.nextCallback(t, "a start failure", isStartFailure), true)
}

// A restart of the VM agent forgets its sessions. The tab, written when the prompt was accepted, still
// knows.
func TestPriorPromptSurvivesARestartOnTheTab(t *testing.T) {
	f := newInstantStartupFixture(t, instantStartupScenario{})
	f.server.acpConfig.ProcessLauncher = &switchableLauncher{}
	f.createThroughEndpoint(t)
	if f.server.priorPromptAccepted("workspace-1", "agent-1") {
		t.Fatal("a prompt counts as accepted before the start")
	}
	f.startThroughEndpoint(t)
	f.nextCallback(t, "a finished prompt", func(body map[string]any) bool { return body["promptSucceeded"] == true })

	f.server.agentSessions = agentsessions.NewManager()
	if !f.server.priorPromptAccepted("workspace-1", "agent-1") {
		t.Fatal("the tab did not keep the accepted prompt")
	}
}

// The first delivery is refused, and a prompt is accepted before the second: the second says so.
func TestRepeatedDeliveryReportsAPromptAcceptedMeanwhile(t *testing.T) {
	var f *instantStartupFixture
	f = newInstantStartupFixture(t, instantStartupScenario{retry503: true, beforeRetry503: func() {
		if err := f.server.agentSessions.UpdateLastPrompt("workspace-1", "agent-1", "work"); err != nil {
			t.Error(err)
		}
	}})
	f.createThroughEndpoint(t)
	f.startThroughEndpoint(t)
	assertPriorPromptAccepted(t, f.nextCallback(t, "a start failure", isStartFailure), true)
}

func TestPriorPromptEvidence(t *testing.T) {
	insertTab := func(t *testing.T, s *Server, workspaceID, sessionID, lastPrompt string) {
		t.Helper()
		if err := s.store.InsertTab(persistence.Tab{ID: sessionID, WorkspaceID: workspaceID, Type: "chat", LastPrompt: lastPrompt}); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		name    string
		prepare func(*testing.T, *Server)
		want    bool
	}{
		{name: "nothing was ever accepted", prepare: func(*testing.T, *Server) {}, want: false},
		// After a restart of the VM agent only the tab still knows.
		{name: "an earlier run accepted one", prepare: func(t *testing.T, s *Server) { insertTab(t, s, "workspace-1", "agent-1", "earlier work") }, want: true},
		{name: "another session of the workspace accepted one", prepare: func(t *testing.T, s *Server) {
			if _, _, err := s.agentSessions.Create("workspace-1", "other", "Other", ""); err != nil {
				t.Fatal(err)
			}
			if err := s.agentSessions.UpdateLastPrompt("workspace-1", "other", "other work"); err != nil {
				t.Fatal(err)
			}
		}, want: true},
		{name: "another session of an earlier run accepted one", prepare: func(t *testing.T, s *Server) { insertTab(t, s, "workspace-1", "other", "earlier work") }, want: true},
		{name: "only another workspace accepted one", prepare: func(t *testing.T, s *Server) { insertTab(t, s, "workspace-10", "elsewhere", "their work") }, want: false},
		{name: "the session has no tab", prepare: func(t *testing.T, s *Server) {
			if err := s.store.DeleteWorkspaceTabs("workspace-1"); err != nil {
				t.Fatal(err)
			}
		}, want: true},
		{name: "only another session has a tab", prepare: func(t *testing.T, s *Server) {
			if err := s.store.DeleteWorkspaceTabs("workspace-1"); err != nil {
				t.Fatal(err)
			}
			insertTab(t, s, "workspace-1", "other", "")
		}, want: true},
		{name: "the tabs cannot be read", prepare: func(t *testing.T, s *Server) {
			if err := s.store.Close(); err != nil {
				t.Fatal(err)
			}
		}, want: true},
		{name: "there is no store", prepare: func(_ *testing.T, s *Server) { s.store = nil }, want: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newEvictionTestServer()
			initializeEvictionTestStore(t, s)
			if _, _, err := s.agentSessions.Create("workspace-1", "agent-1", "Agent", ""); err != nil {
				t.Fatal(err)
			}
			insertTab(t, s, "workspace-1", "agent-1", "")
			tc.prepare(t, s)
			if got := s.priorPromptAccepted("workspace-1", "agent-1"); got != tc.want {
				t.Fatalf("priorPromptAccepted=%v, want %v", got, tc.want)
			}
		})
	}
}
