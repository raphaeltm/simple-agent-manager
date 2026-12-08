package server

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/gorilla/websocket"
	"github.com/workspace/vm-agent/internal/auth"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/pty"
)

func TestStartupPreservationRealHTTPClosedTerminalsReachPrepare(t *testing.T) {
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
	f := newInstantStartupFixture(t, instantStartupScenario{mode: config.TaskModeConversation, freshWorkspace: true, terminalDuringHandshake: true, handleExtra: extra})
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
	s.config.DefaultShell = "/bin/sh"
	s.config.TerminalWSMaxMessageBytes = config.DefaultTerminalWSMaxMessageBytes
	s.config.TerminalWSReadTimeout = config.DefaultTerminalWSReadTimeout
	s.config.TerminalWSPingInterval = config.DefaultTerminalWSPingInterval
	s.sessionManager = auth.NewSessionManager("session", false, time.Hour)
	session, err := s.sessionManager.CreateSession(&auth.Claims{RegisteredClaims: jwt.RegisteredClaims{Subject: "test-user"}, Workspace: runtime.ID})
	if err != nil {
		t.Fatal(err)
	}
	runtime.PTY = pty.NewManager(pty.ManagerConfig{ProcessGroup: true, DefaultShell: "/bin/sh", WorkDir: repo, DefaultRows: 24, DefaultCols: 80})
	t.Cleanup(runtime.PTY.CloseAllSessions)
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
	for i := 0; i < 3; i++ {
		header := http.Header{"Cookie": {"session=" + session.ID}, "X-SAM-Workspace-Id": {runtime.ID}}
		conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/terminal/ws", header)
		if err != nil {
			t.Fatal(err)
		}
		readMsgOfType(t, conn, MessageTypeSession)
		if err := conn.WriteJSON(map[string]any{"type": "input", "data": map[string]string{"data": fmt.Sprintf("printf 'terminal work survives %d' > terminal-edit.txt\n", i)}}); err != nil {
			t.Fatal(err)
		}
		waitUntil(t, func() bool {
			body, _ := os.ReadFile(filepath.Join(repo, "terminal-edit.txt"))
			return string(body) == fmt.Sprintf("terminal work survives %d", i)
		}, "terminal write")
		conn.Close()
		waitUntil(t, func() bool { return runtime.PTY.SessionCount() == 0 }, "closed terminal")
	}
	// Keep one real handler admitted when capture begins, so its fence must
	// close the hijacked connection and wait for handler cleanup itself.
	header := http.Header{"Cookie": {"session=" + session.ID}, "X-SAM-Workspace-Id": {runtime.ID}}
	openTerminal, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/terminal/ws", header)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { openTerminal.Close() })
	readMsgOfType(t, openTerminal, MessageTypeSession)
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
