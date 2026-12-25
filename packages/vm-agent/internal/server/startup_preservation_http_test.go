package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/gorilla/websocket"
	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/config"
)

func TestStartupPreservationRealHTTPBootLogConnectionsReachPrepare(t *testing.T) {
	repo, _ := initSnapshotRemoteRepo(t)
	isolateStartupSnapshotHome(t, t.TempDir())
	store := &startupSnapshotStore{artifacts: make(map[string][]byte)}
	prepared := make(chan struct{}, 1)
	extra := func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasSuffix(r.URL.Path, "/session-snapshot/prepare") {
			select {
			case prepared <- struct{}{}:
			default:
			}
		}
		return store.serve(w, r)
	}
	f := newInstantStartupFixture(t, instantStartupScenario{mode: config.TaskModeConversation, freshWorkspace: true, holdHandshake: true, handleExtra: extra})
	f.prepareSession(t, instantStartupScenario{})
	s := f.server
	procRoot := nativeCloudflareProcFixture(t)
	s.startupPreservationProcessCheck = func(ctx context.Context) error {
		return verifyPreservationProcessInventoryAsUser(ctx, procRoot, 71, 1000, 1000)
	}
	runtime := s.workspaces["workspace-1"]
	runtime.WorkspaceDir, runtime.ContainerWorkDir = repo, repo
	runtime.ProjectID, runtime.ChatSessionID = "project-1", "chat-1"
	s.config.WorkspaceDir, s.config.ContainerWorkDir = repo, repo
	s.config.AllowedOrigins = []string{"*"}
	s.sessionManager = auth.NewSessionManager("session", false, time.Hour)
	session, err := s.sessionManager.CreateSession(&auth.Claims{RegisteredClaims: jwt.RegisteredClaims{Subject: "test-user"}, Workspace: runtime.ID})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	s.setupRoutes(mux)
	s.buildHTTPServers(mux)
	server := httptest.NewServer(s.httpServer.Handler)
	t.Cleanup(server.Close)
	forward := func(w http.ResponseWriter, r *http.Request) {
		req, err := http.NewRequestWithContext(r.Context(), r.Method, server.URL+r.URL.RequestURI(), r.Body)
		if err != nil {
			t.Fatal(err)
		}
		req.Header = r.Header.Clone()
		client := &http.Client{Timeout: 5 * time.Second}
		response, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		w.WriteHeader(response.StatusCode)
		io.Copy(w, response.Body)
	}
	start := nodeManagementPOST(t, s, forward, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/start", map[string]any{"agentType": "openai-codex", "initialPrompt": "hello", "projectId": "project-1", "taskId": "task-1", "taskMode": config.TaskModeConversation, "settingsResolved": true, "freshWorkspace": true})
	if start.Code != http.StatusAccepted {
		t.Fatalf("start=%d %s", start.Code, start.Body.String())
	}
	select {
	case <-f.handshakeReached:
	case <-time.After(5 * time.Second):
		t.Fatal("handshake not reached")
	}
	// Completed command writes remain snapshot input, with no PTY subsystem.
	runStartupWorkspaceCommand(t, runtime, "printf 'command work survives' > command-edit.txt")
	// Keep one real boot-log handler admitted when capture begins, so its fence
	// must close the hijacked connection and wait for handler cleanup itself.
	broadcaster := s.bootLogBroadcasters.GetOrCreate(runtime.ID)
	broadcaster.Broadcast("bootstrap", "running", "capture fixture connected")
	header := http.Header{"Cookie": {"session=" + session.ID}, "X-SAM-Workspace-Id": {runtime.ID}}
	openLog, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/boot-log/ws", header)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { openLog.Close() })
	_ = openLog.SetReadDeadline(time.Now().Add(5 * time.Second))
	var entry BootLogWSEntry
	if err := openLog.ReadJSON(&entry); err != nil {
		t.Fatal(err)
	}
	if entry.Message != "capture fixture connected" {
		t.Fatalf("missing boot-log history: %#v", entry)
	}
	f.releaseHandshake()
	select {
	case body := <-f.received:
		if body["toStatus"] != "failed" {
			t.Fatal("startup failure missing")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("startup callback missing")
	}
	result := nodeManagementPOST(t, s, forward, "workspace-1", "agent-1", "/workspaces/workspace-1/agent-sessions/agent-1/hibernate", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "freshHarnessExpected": true, "background": true})
	var accepted struct {
		Accepted bool `json:"accepted"`
	}
	json.Unmarshal(result.Body.Bytes(), &accepted)
	if result.Code != http.StatusAccepted || !accepted.Accepted {
		t.Fatalf("hibernate=%d %s", result.Code, result.Body.String())
	}
	select {
	case <-prepared:
	case <-time.After(3 * time.Second):
		s.startupPreservation.mu.Lock()
		active := len(s.startupPreservation.active)
		held := s.startupPreservation.held
		s.startupPreservation.mu.Unlock()
		t.Fatalf("capture never reached prepare; held=%v tracked=%d", held, active)
	}
	waitUntil(t, func() bool { store.mu.Lock(); defer store.mu.Unlock(); return store.manifest.Status == "available" }, "snapshot completed")
}
