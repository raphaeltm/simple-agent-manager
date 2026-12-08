package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/bootlog"
	"github.com/workspace/vm-agent/internal/bootstrap"
	"github.com/workspace/vm-agent/internal/config"
)

type hostRecoveryFixture struct {
	s                        *Server
	ts                       *httptest.Server
	cookie, entered, release string
	recoveries               atomic.Int32
}

// Fake only Docker and bootstrap: auth, viewer attach, manager, discovery,
// recovery, factory admission and Stop all follow their production paths.
func newHostRecoveryFixture(t *testing.T) *hostRecoveryFixture {
	t.Helper()
	s, ts, cookie := newAgentWSTestServer(t)
	s.config.ContainerMode = true
	s.config.ContainerLabelKey = "devcontainer.local_folder"
	s.config.NodeID = "node-test"
	s.config.CallbackToken = "test-token"
	s.config.ContainerUser = "root"
	s.sessionMcpServers = map[string][]acp.McpServerEntry{}
	s.sessionProfileOvr = map[string]profileOverrides{}
	s.sessionTaskCtx = map[string]taskCallbackContext{}
	validator, key := newWorkspaceCreateJWTValidator(t, "node-test")
	s.jwtValidator = validator
	nodeTestKeys[s] = key
	s.workspaces["WS_TEST"] = &WorkspaceRuntime{ID: "WS_TEST", Status: "running", Repository: "fixture/repo", Branch: "main", WorkspaceDir: "/workspace/test", ContainerWorkDir: "/workspaces/test", ContainerLabelValue: "/workspace/test", ContainerUser: "root", CallbackToken: "test-token"}
	if _, _, err := s.agentSessions.Create("WS_TEST", "session", "Original", ""); err != nil {
		t.Fatal(err)
	}
	if err := s.agentSessions.UpdateAcpSessionID("WS_TEST", "session", "same-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/runtime-assets") {
			_, _ = w.Write([]byte(`{"workspaceId":"WS_TEST","envVars":[],"files":[]}`))
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(cp.Close)
	s.config.ControlPlaneURL = cp.URL
	dir := t.TempDir()
	f := &hostRecoveryFixture{s: s, ts: ts, cookie: cookie, entered: filepath.Join(dir, "entered"), release: filepath.Join(dir, "release")}
	t.Setenv("SAM_HOST_LOCK_TEST_DIR", dir)
	docker := filepath.Join(dir, "docker")
	script := `#!/bin/sh
if [ "$1" = ps ]; then
 if mkdir "$SAM_HOST_LOCK_TEST_DIR/first" 2>/dev/null; then
  touch "$SAM_HOST_LOCK_TEST_DIR/entered"
  while [ ! -f "$SAM_HOST_LOCK_TEST_DIR/release" ]; do sleep 0.01; done
 fi
 exit 0
fi
exit 0
`
	if err := os.WriteFile(docker, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SAM_DOCKER_CLI_PATH", docker)
	original := prepareWorkspaceForRuntime
	prepareWorkspaceForRuntime = func(context.Context, *config.Config, bootstrap.ProvisionState, *bootlog.Reporter) (bool, error) {
		f.recoveries.Add(1)
		return false, nil
	}
	t.Cleanup(func() { prepareWorkspaceForRuntime = original })
	t.Cleanup(func() { _ = os.WriteFile(f.release, nil, 0600); s.stopSessionHost("WS_TEST", "session") })
	return f
}

type hostViewerResult struct {
	conn     *websocket.Conn
	response *http.Response
	err      error
}

func (f *hostRecoveryFixture) viewer() <-chan hostViewerResult {
	done := make(chan hostViewerResult, 1)
	go func() {
		header := http.Header{"Cookie": []string{"session=" + f.cookie}, "X-SAM-Workspace-Id": []string{"WS_TEST"}}
		dialer := websocket.Dialer{HandshakeTimeout: 5 * time.Second}
		conn, response, err := dialer.Dial("ws"+strings.TrimPrefix(f.ts.URL, "http")+"?sessionId=session", header)
		done <- hostViewerResult{conn, response, err}
	}()
	return done
}
func closeHostViewer(result hostViewerResult) {
	if result.conn != nil {
		_ = result.conn.Close()
	}
	if result.response != nil {
		_ = result.response.Body.Close()
	}
}
func (f *hostRecoveryFixture) unblock(t *testing.T) {
	t.Helper()
	if err := os.WriteFile(f.release, nil, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestViewerMissingContainerAndAgentStopShareLifecycleOrder(t *testing.T) {
	f := newHostRecoveryFixture(t)
	viewer := f.viewer()
	waitForFile(t, f.entered)
	stopDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		stopDone <- nodeManagementPOST(t, f.s, f.s.handleStopAgentSession, "WS_TEST", "session", "/workspaces/WS_TEST/agent-sessions/session/stop", nil)
	}()
	// Old order: Stop has lifecycle and has marked the manager stopped, but
	// waits for the viewer's sessionHostMu. New order: Stop waits on lifecycle.
	waitForRestoreLifecycleState(t, func() bool {
		f.s.workspaceLifecycleMu.Lock()
		entry := f.s.workspaceLifecycleLocks["WS_TEST"]
		queued := entry != nil && entry.users == 2
		f.s.workspaceLifecycleMu.Unlock()
		session, _ := f.s.agentSessions.Get("WS_TEST", "session")
		return queued || session.Status == agentsessions.StatusStopped
	}, "Stop did not reach lifecycle admission")
	f.unblock(t)
	select {
	case result := <-stopDone:
		if result.Code != http.StatusOK {
			t.Fatalf("Stop=%d", result.Code)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("viewer and Stop deadlocked across lifecycle/sessionHostMu")
	}
	select {
	case result := <-viewer:
		closeHostViewer(result)
	case <-time.After(3 * time.Second):
		t.Fatal("viewer did not leave the Stop race")
	}
	session, _ := f.s.agentSessions.Get("WS_TEST", "session")
	f.s.sessionHostMu.Lock()
	host := f.s.sessionHosts["WS_TEST:session"]
	f.s.sessionHostMu.Unlock()
	if session.Status != agentsessions.StatusStopped || session.AcpSessionID != "same-acp" || host != nil {
		t.Fatalf("Stop lost continuation or left a host: %+v host=%v", session, host)
	}
	if f.recoveries.Load() != 1 {
		t.Fatalf("recovery calls=%d, want 1", f.recoveries.Load())
	}
}

func TestConcurrentViewerAttachesRecoverContainerOnce(t *testing.T) {
	f := newHostRecoveryFixture(t)
	first := f.viewer()
	waitForFile(t, f.entered)
	second := f.viewer()
	waitForWorkspaceStopLifecycleWaiter(t, f.s, "WS_TEST")
	f.unblock(t)
	for _, done := range []<-chan hostViewerResult{first, second} {
		select {
		case result := <-done:
			closeHostViewer(result)
			if result.err != nil {
				t.Fatalf("viewer failed: %v", result.err)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("concurrent viewer stalled")
		}
	}
	if f.recoveries.Load() != 1 {
		t.Fatalf("recovery calls=%d, want one shared recovery", f.recoveries.Load())
	}
	session, _ := f.s.agentSessions.Get("WS_TEST", "session")
	if session.Status != agentsessions.StatusRunning || session.AcpSessionID != "same-acp" {
		t.Fatalf("attach changed identity: %+v", session)
	}
}

func TestHostFactoryReloadsSessionAfterStopWinsLifecycle(t *testing.T) {
	f := newHostRecoveryFixture(t)
	f.unblock(t)
	stale, _ := f.s.agentSessions.Get("WS_TEST", "session")
	entered, release := make(chan struct{}), make(chan struct{})
	f.s.secretExecJobs = map[string]*secretExecState{"barrier": {WorkspaceID: "WS_TEST", SessionID: "session", Cancel: func() {
		select {
		case <-entered:
		default:
			close(entered)
		}
		<-release
	}}}
	stopped := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		stopped <- nodeManagementPOST(t, f.s, f.s.handleStopAgentSession, "WS_TEST", "session", "/workspaces/WS_TEST/agent-sessions/session/stop", nil)
	}()
	<-entered
	created := make(chan *acp.SessionHost, 1)
	go func() {
		created <- f.s.getOrCreateSessionHost("WS_TEST:session", "WS_TEST", "session", stale, f.s.workspaces["WS_TEST"], "")
	}()
	waitForWorkspaceStopLifecycleWaiter(t, f.s, "WS_TEST")
	close(release)
	if result := <-stopped; result.Code != http.StatusOK {
		t.Fatalf("Stop=%d", result.Code)
	}
	if host := <-created; host != nil {
		t.Fatal("stale factory resurrected a stopped session")
	}
	if f.recoveries.Load() != 0 {
		t.Fatal("stopped factory entered container recovery")
	}
}

func TestViewerFactoryLifecycleWaitUsesRequestCancellation(t *testing.T) {
	f := newHostRecoveryFixture(t)
	f.unblock(t)
	_, _ = f.s.agentSessions.Suspend("WS_TEST", "session")
	finished := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { defer close(finished); f.s.handleAgentWS(w, r) }))
	defer server.Close()
	// Suspend->running is written by the real viewer only AFTER reconnect's
	// lifecycle check. Hold the host mutex to stop it at the factory fast lookup.
	f.s.sessionHostMu.Lock()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	request, _ := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"?sessionId=session", nil)
	request.Header.Set("Cookie", "session="+f.cookie)
	request.Header.Set("X-SAM-Workspace-Id", "WS_TEST")
	clientDone := make(chan error, 1)
	go func() {
		response, err := server.Client().Do(request)
		if response != nil {
			response.Body.Close()
		}
		clientDone <- err
	}()
	waitForRestoreLifecycleState(t, func() bool {
		session, _ := f.s.agentSessions.Get("WS_TEST", "session")
		return session.Status == agentsessions.StatusRunning
	}, "viewer did not pass reconnect admission")
	lifecycle := f.s.workspaceLifecycleLock("WS_TEST")
	if err := lifecycle.Lock(context.Background()); err != nil {
		f.s.sessionHostMu.Unlock()
		t.Fatal(err)
	}
	defer lifecycle.Unlock()
	f.s.sessionHostMu.Unlock()
	waitForWorkspaceStopLifecycleWaiter(t, f.s, "WS_TEST")
	cancel()
	select {
	case <-finished:
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled viewer stayed in the factory lifecycle queue")
	}
	if err := <-clientDone; err == nil {
		t.Fatal("cancelled client accepted a response")
	}
	f.s.sessionHostMu.Lock()
	host := f.s.sessionHosts["WS_TEST:session"]
	f.s.sessionHostMu.Unlock()
	if host != nil || f.recoveries.Load() != 0 {
		t.Fatal("cancelled factory created a host or recovered compute")
	}
}
