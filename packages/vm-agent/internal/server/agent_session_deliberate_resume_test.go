package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/config"
	"github.com/workspace/vm-agent/internal/persistence"
)

// Stop terminates the process, but must retain the conversation's continuation state.
func TestDeliberateStopPreservesContinuationMetadata(t *testing.T) {
	s, _ := newRestoreRetryTestServer(t)
	key := "ws:session"
	mcp := []acp.McpServerEntry{{Name: acp.SamMcpServerName, URL: "https://api.example.test/mcp", Token: "test-session-token"}}
	profile := profileOverrides{SettingsResolved: true, Model: "test-model", PermissionMode: "default", Effort: "high"}
	task := taskCallbackContext{ProjectID: "project", TaskID: "task", WorkspaceID: "ws", TaskMode: "task"}
	interactions := acp.AcpInteractionRuntimeConfig{Enabled: true, URLsEnabled: true, ProtocolVersion: 1}
	s.registerSessionMcpServers("ws", "session", mcp)
	beforeMcp, err := s.store.GetSessionMcpServers("ws", "session")
	if err != nil || len(beforeMcp) != 1 {
		t.Fatalf("MCP fixture persistence failed: %v", err)
	}
	s.sessionProfileOvr[key] = profile
	s.sessionTaskCtx[key] = task
	s.sessionManualInteractionConfig = map[string]acp.AcpInteractionRuntimeConfig{key: interactions}
	if err := s.agentSessions.UpdateAcpSessionID("ws", "session", "original-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	tab := persistence.Tab{ID: "session", WorkspaceID: "ws", Type: "chat", Label: "Original", AgentID: "codex", AcpSessionID: "original-acp", LastPrompt: "Keep my work", SortOrder: 3, CreatedAt: "2026-12-08T00:00:00Z"}
	if err := s.store.InsertTab(tab); err != nil {
		t.Fatal(err)
	}
	beforeTabs, err := s.store.ListTabs("ws")
	if err != nil {
		t.Fatal(err)
	}
	session, _ := s.agentSessions.Get("ws", "session")
	host := s.getOrCreateSessionHost(key, "ws", "session", session, s.workspaces["ws"], "")
	t.Cleanup(func() { s.stopSessionHost("ws", "session") })
	response := nodeManagementPOST(t, s, s.handleStopAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/stop", nil)
	if response.Code != http.StatusOK {
		t.Fatalf("stop status=%d body=%s", response.Code, response.Body.String())
	}
	if _, exists := s.sessionHosts[key]; exists {
		t.Error("Stop retained the live host")
	}
	if host.Status() != acp.HostStopped {
		t.Errorf("host status=%s, want stopped", host.Status())
	}
	stopped, exists := s.agentSessions.Get("ws", "session")
	if !exists || stopped.Status != agentsessions.StatusStopped || stopped.AcpSessionID != "original-acp" || stopped.RoutedChatSessionID() != "chat" {
		t.Errorf("Stop lost canonical session identity: %+v", stopped)
	}
	assertDeliberateContinuationMetadata(t, s, key, deliberateContinuationMetadata{mcp, beforeMcp, profile, task, interactions, beforeTabs})
}

func TestDeliberateStopAndSuspendResumeExactSession(t *testing.T) {
	for _, operation := range []string{"stop", "suspend"} {
		t.Run(operation, func(t *testing.T) {
			runDeliberateExactResume(t, operation)
		})
	}
}

func TestDeliberateResumeFailurePreservesStoppedOrSuspendedState(t *testing.T) {
	for _, operation := range []string{"stop", "suspend"} {
		for _, failure := range []string{"handshake", "missing-acp", "cancelled-request"} {
			t.Run(operation+"/"+failure, func(t *testing.T) {
				runDeliberateFailedResume(t, operation, failure)
			})
		}
	}
}

func TestDeliberateStopWaitsForResumeThenWins(t *testing.T) {
	s, _ := newRestoreRetryTestServer(t)
	if err := s.agentSessions.UpdateAcpSessionID("ws", "session", "original-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	response := nodeManagementPOST(t, s, s.handleStopAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/stop", nil)
	if response.Code != http.StatusOK {
		t.Fatalf("initial Stop status=%d", response.Code)
	}
	original := restoreResumedSessionAgent
	entered, release := make(chan struct{}), make(chan struct{})
	restoreResumedSessionAgent = func(context.Context, *acp.SessionHost, string, string, string) error {
		close(entered)
		<-release
		return nil
	}
	defer func() { restoreResumedSessionAgent = original; s.stopSessionHost("ws", "session") }()
	resumeDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		resumeDone <- nodeManagementPOST(t, s, s.handleResumeAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/resume", map[string]any{"restoreAgent": true})
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("resume never reached the external handshake")
	}
	stopDone := make(chan *httptest.ResponseRecorder, 1)
	stopEntered := make(chan struct{})
	go func() {
		handler := func(w http.ResponseWriter, r *http.Request) { close(stopEntered); s.handleStopAgentSession(w, r) }
		stopDone <- nodeManagementPOST(t, s, handler, "ws", "session", "/workspaces/ws/agent-sessions/session/stop", nil)
	}()
	<-stopEntered
	select {
	case response := <-stopDone:
		close(release)
		<-resumeDone
		t.Fatalf("Stop returned during blocked resume, status=%d", response.Code)
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	select {
	case response := <-resumeDone:
		if response.Code != http.StatusOK {
			t.Errorf("resume status=%d", response.Code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("resume remained blocked")
	}
	select {
	case response := <-stopDone:
		if response.Code != http.StatusOK {
			t.Errorf("Stop status=%d", response.Code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Stop remained blocked after resume")
	}
	final, _ := s.agentSessions.Get("ws", "session")
	if final.Status != agentsessions.StatusStopped || final.AcpSessionID != "original-acp" {
		t.Errorf("Stop failed to win lifecycle race: %+v", final)
	}
	if _, exists := s.sessionHosts["ws:session"]; exists {
		t.Error("Stop left resumed host registered")
	}
}

func TestDeliberateStopCleanupRequiresExactResumeAttempt(t *testing.T) {
	for _, cleanup := range []string{"matching", "stale-attempt", "ordinary-stop", "host-absent"} {
		t.Run(cleanup, func(t *testing.T) {
			runDeliberateAttemptCleanup(t, cleanup)
		})
	}
}

func TestDeliberateResumeAttemptIDReachesTheHostSelection(t *testing.T) {
	s, _ := newRestoreRetryTestServer(t)
	if err := s.agentSessions.UpdateAcpSessionID("ws", "session", "original-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	stopped := nodeManagementPOST(t, s, s.handleStopAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/stop", nil)
	if stopped.Code != http.StatusOK {
		t.Fatal("initial Stop failed")
	}
	original := restoreResumedSessionAgent
	calls := 0
	restoreResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType, expectedACP, attemptID string) error {
		calls++
		if attemptID != "request-attempt" || expectedACP != "original-acp" || agentType != "codex" {
			t.Error("resume body did not reach exact selection boundary")
		}
		return nil
	}
	defer func() { restoreResumedSessionAgent = original; s.stopSessionHost("ws", "session") }()
	response := nodeManagementPOST(t, s, s.handleResumeAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/resume", map[string]any{"restoreAgent": true, "resumeAttemptId": "request-attempt"})
	if response.Code != http.StatusOK || calls != 1 {
		t.Fatalf("resume status=%d calls=%d", response.Code, calls)
	}
}

func TestDeliberateResumeHTTPDisconnectRollsBackItsUnacceptedAttempt(t *testing.T) {
	s, _ := newRestoreRetryTestServer(t)
	if err := s.agentSessions.UpdateAcpSessionID("ws", "session", "original-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	initial := nodeManagementPOST(t, s, s.handleStopAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/stop", nil)
	if initial.Code != http.StatusOK {
		t.Fatal("initial Stop failed")
	}
	original := restoreResumedSessionAgent
	entered, finished := make(chan struct{}), make(chan struct{})
	restoreResumedSessionAgent = func(ctx context.Context, _ *acp.SessionHost, _, _, attemptID string) error {
		if attemptID != "cancelled-attempt" {
			t.Error("missing request attempt identity")
		}
		close(entered)
		<-ctx.Done()
		// The remote handshake can finish concurrently with client loss. A
		// success response from that boundary does not accept this HTTP attempt.
		return nil
	}
	defer func() { restoreResumedSessionAgent = original; s.stopSessionHost("ws", "session") }()
	mux := http.NewServeMux()
	mux.HandleFunc("POST /workspaces/{workspaceId}/agent-sessions/{sessionId}/resume", func(w http.ResponseWriter, r *http.Request) { defer close(finished); s.handleResumeAgentSession(w, r) })
	server := httptest.NewServer(mux)
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/workspaces/ws/agent-sessions/session/resume", strings.NewReader(`{"restoreAgent":true,"resumeAttemptId":"cancelled-attempt"}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+signWorkspaceCreateNodeToken(t, nodeTestKeys[s], "node-test", "ws"))
	request.Header.Set("X-SAM-Node-Id", "node-test")
	request.Header.Set("X-SAM-Workspace-Id", "ws")
	done := make(chan error, 1)
	go func() {
		response, err := server.Client().Do(request)
		if response != nil {
			response.Body.Close()
		}
		done <- err
	}()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatal("HTTP request did not reach restore")
	}
	cancel()
	select {
	case err := <-done:
		if err == nil {
			t.Error("cancelled HTTP client unexpectedly accepted a response")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled HTTP client remained blocked")
	}
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("cancelled server attempt remained active")
	}
	session, _ := s.agentSessions.Get("ws", "session")
	if session.Status != agentsessions.StatusStopped || session.AcpSessionID != "original-acp" {
		t.Errorf("disconnect changed prior conversation state: %+v", session)
	}
	if _, exists := s.sessionHosts["ws:session"]; exists {
		t.Fatal("disconnected startup left a host installed")
	}
}

func TestDeliberateCompensationDoesNotRevisitAReplacementHost(t *testing.T) {
	for _, scenario := range []struct {
		name string
		run  func(*testing.T, deliberateCompensationFixture)
	}{
		{"stale-viewer", assertDeliberateCompensationBlocksStaleViewer},
		{"replacement-host", assertDeliberateCompensationLeavesReplacement},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			scenario.run(t, newDeliberateCompensationFixture(t))
		})
	}
}

type deliberateCompensationFixture struct {
	s                           *Server
	ts                          *httptest.Server
	cookie                      string
	workspaceID, sessionID, key string
	original                    *acp.SessionHost
	release                     chan struct{}
	done                        chan *httptest.ResponseRecorder
}

func newDeliberateCompensationFixture(t *testing.T) deliberateCompensationFixture {
	t.Helper()
	s, ts, cookie := newAgentWSTestServer(t)
	s.config.NodeID = "node-test"
	s.config.CallbackToken = "test-callback"
	const workspaceID, sessionID = "WS_TEST", "cleanup-handoff"
	s.workspaces[workspaceID] = &WorkspaceRuntime{ID: workspaceID, ProjectID: "project", Status: "running", CallbackToken: "test-token"}
	if _, _, err := s.agentSessions.Create(workspaceID, sessionID, "Original", ""); err != nil {
		t.Fatal(err)
	}
	if err := s.agentSessions.UpdateAcpSessionID(workspaceID, sessionID, "original-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	session, _ := s.agentSessions.Get(workspaceID, sessionID)
	key := workspaceID + ":" + sessionID
	original := s.getOrCreateSessionHost(key, workspaceID, sessionID, session, s.workspaces[workspaceID], "")
	_ = original.RestoreAgentAttempt(context.Background(), "codex", "original-acp", "cleanup-attempt")
	if !original.OwnsResumeAttempt("cleanup-attempt") {
		t.Fatal("fixture did not establish attempt ownership")
	}
	cleanupEntered, release := make(chan struct{}), make(chan struct{})
	s.secretExecJobs = map[string]*secretExecState{"barrier": {WorkspaceID: workspaceID, SessionID: sessionID, Cancel: func() {
		select {
		case <-cleanupEntered:
		default:
			close(cleanupEntered)
		}
		<-release
	}}}
	t.Cleanup(func() { s.stopSessionHost(workspaceID, sessionID) })
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- nodeManagementPOST(t, s, s.handleStopAgentSession, workspaceID, sessionID, "/workspaces/"+workspaceID+"/agent-sessions/"+sessionID+"/stop", map[string]any{"resumeAttemptId": "cleanup-attempt"})
	}()
	select {
	case <-cleanupEntered:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("conditional Stop did not reach post-retirement cleanup")
	}
	stopped, _ := s.agentSessions.Get(workspaceID, sessionID)
	s.sessionHostMu.Lock()
	removed := s.sessionHosts[key] == nil
	s.sessionHostMu.Unlock()
	if stopped.Status != agentsessions.StatusStopped || !removed {
		close(release)
		<-done
		t.Fatal("cleanup released host ownership before committing stopped manager state")
	}
	return deliberateCompensationFixture{s, ts, cookie, workspaceID, sessionID, key, original, release, done}
}

func assertDeliberateCompensationBlocksStaleViewer(t *testing.T, fixture deliberateCompensationFixture) {
	t.Helper()
	header := http.Header{}
	header.Set("Cookie", "session="+fixture.cookie)
	header.Set("X-SAM-Workspace-Id", fixture.workspaceID)
	type dialResult struct {
		conn     *websocket.Conn
		response *http.Response
		err      error
	}
	dialDone := make(chan dialResult, 1)
	dialStarted := make(chan struct{})
	go func() {
		close(dialStarted)
		dialer := websocket.Dialer{HandshakeTimeout: 2 * time.Second}
		conn, response, err := dialer.Dial("ws"+strings.TrimPrefix(fixture.ts.URL, "http")+"?sessionId="+fixture.sessionID, header)
		dialDone <- dialResult{conn, response, err}
	}()
	<-dialStarted
	// Attach takes the real workspace lifecycle lock before reading manager
	// state, so it must wait for compensation rather than bypass retirement.
	select {
	case result := <-dialDone:
		close(fixture.release)
		<-fixture.done
		if result.conn != nil {
			result.conn.Close()
		}
		t.Fatalf("viewer bypassed cleanup lock: %v", result.err)
	case <-time.After(50 * time.Millisecond):
	}
	close(fixture.release)
	if result := <-fixture.done; result.Code != http.StatusOK {
		t.Fatalf("conditional Stop status=%d", result.Code)
	}
	result := <-dialDone
	if result.conn != nil {
		result.conn.Close()
	}
	if result.err == nil || result.response == nil || result.response.StatusCode != http.StatusConflict {
		t.Fatalf("stale viewer refusal: err=%v response=%v", result.err, result.response)
	}
	result.response.Body.Close()
}

func assertDeliberateCompensationLeavesReplacement(t *testing.T, fixture deliberateCompensationFixture) {
	t.Helper()
	// A new ordinary factory must wait for the old cleanup lifecycle owner.
	resumed, err := fixture.s.agentSessions.ResumeStopped(fixture.workspaceID, fixture.sessionID)
	if err != nil {
		close(fixture.release)
		<-fixture.done
		t.Fatal(err)
	}
	replacementDone := make(chan *acp.SessionHost, 1)
	go func() {
		replacementDone <- fixture.s.getOrCreateSessionHost(fixture.key, fixture.workspaceID, fixture.sessionID, resumed, fixture.s.workspaces[fixture.workspaceID], "")
	}()
	waitForWorkspaceStopLifecycleWaiter(t, fixture.s, fixture.workspaceID)
	close(fixture.release)
	result := <-fixture.done
	if result.Code != http.StatusOK {
		t.Fatalf("conditional Stop status=%d", result.Code)
	}
	replacement := <-replacementDone
	if replacement == nil || replacement == fixture.original {
		t.Fatal("new owner did not install a separate host")
	}
	// Late compensation for the old attempt still cannot stop the successor.
	stale := nodeManagementPOST(t, fixture.s, fixture.s.handleStopAgentSession, fixture.workspaceID, fixture.sessionID, "/workspaces/"+fixture.workspaceID+"/agent-sessions/"+fixture.sessionID+"/stop", map[string]any{"resumeAttemptId": "cleanup-attempt"})
	if stale.Code != http.StatusOK {
		t.Fatalf("late cleanup status=%d", stale.Code)
	}
	fixture.s.sessionHostMu.Lock()
	current := fixture.s.sessionHosts[fixture.key]
	fixture.s.sessionHostMu.Unlock()
	after, _ := fixture.s.agentSessions.Get(fixture.workspaceID, fixture.sessionID)
	if current != replacement || replacement.Status() == acp.HostStopped || after.Status != agentsessions.StatusRunning {
		t.Fatal("old compensation revisited and stopped a replacement host")
	}
}

type deliberateContinuationMetadata struct {
	mcp          []acp.McpServerEntry
	beforeMcp    []persistence.McpServer
	profile      profileOverrides
	task         taskCallbackContext
	interactions acp.AcpInteractionRuntimeConfig
	beforeTabs   []persistence.Tab
}

func assertDeliberateContinuationMetadata(t *testing.T, s *Server, key string, saved deliberateContinuationMetadata) {
	t.Helper()
	if !reflect.DeepEqual(s.sessionMcpServers[key], saved.mcp) {
		t.Error("Stop discarded session MCP configuration")
	}
	persisted, err := s.store.GetSessionMcpServers("ws", "session")
	if err != nil || !reflect.DeepEqual(persisted, saved.beforeMcp) {
		t.Errorf("Stop discarded persisted MCP configuration: %v", err)
	}
	if s.sessionProfileOvr[key] != saved.profile {
		t.Error("Stop discarded resolved profile settings")
	}
	if s.sessionTaskCtx[key] != saved.task {
		t.Error("Stop discarded task callback binding")
	}
	if !reflect.DeepEqual(s.sessionManualInteractionConfig[key], saved.interactions) {
		t.Error("Stop discarded interaction configuration")
	}
	afterTabs, err := s.store.ListTabs("ws")
	if err != nil || !reflect.DeepEqual(afterTabs, saved.beforeTabs) {
		t.Errorf("Stop discarded durable tab/ACP history: tabs=%+v err=%v", afterTabs, err)
	}
}

func runDeliberateExactResume(t *testing.T, operation string) {
	t.Helper()
	s, _ := newRestoreRetryTestServer(t)
	if err := s.agentSessions.UpdateAcpSessionID("ws", "session", "original-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.agentSessions.CreateRouted("ws", "newer-sibling", "Other", "", "project", "other-chat"); err != nil {
		t.Fatal(err)
	}
	if err := s.agentSessions.UpdateAcpSessionID("ws", "newer-sibling", "other-acp", "claude-code"); err != nil {
		t.Fatal(err)
	}
	otherBefore, _ := s.agentSessions.Get("ws", "newer-sibling")
	s.registerSessionMcpServers("ws", "session", []acp.McpServerEntry{{Name: acp.SamMcpServerName, URL: "https://api.example.test/mcp", Token: "retained-token"}})
	originalRestore := restoreResumedSessionAgent
	restoreCalls := 0
	restoreResumedSessionAgent = func(ctx context.Context, host *acp.SessionHost, agentType, expectedACP, attemptID string) error {
		restoreCalls++
		if ctx.Err() != nil || agentType != "codex" || expectedACP != "original-acp" || host != s.sessionHosts["ws:session"] {
			t.Error("resume did not restore the exact target host")
		}
		if !host.UsesMcpServerToken(acp.SamMcpServerName, "retained-token") {
			t.Error("resumed host lost session MCP credentials")
		}
		return nil
	}
	t.Cleanup(func() { restoreResumedSessionAgent = originalRestore; s.stopSessionHost("ws", "session") })
	handler := s.handleStopAgentSession
	if operation == "suspend" {
		handler = s.handleSuspendAgentSession
	}
	response := nodeManagementPOST(t, s, handler, "ws", "session", "/workspaces/ws/agent-sessions/session/"+operation, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("%s status=%d body=%s", operation, response.Code, response.Body.String())
	}
	response = nodeManagementPOST(t, s, s.handleResumeAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/resume", map[string]any{"restoreAgent": true})
	if response.Code != http.StatusOK {
		t.Fatalf("resume after %s status=%d body=%s", operation, response.Code, response.Body.String())
	}
	if restoreCalls != 1 {
		t.Errorf("headless resume handshake calls=%d, want 1", restoreCalls)
	}
	assertDeliberateResumedIdentity(t, s, otherBefore)
}

func runDeliberateFailedResume(t *testing.T, operation, failure string) {
	t.Helper()
	s, _ := newRestoreRetryTestServer(t)
	if failure != "missing-acp" {
		if err := s.agentSessions.UpdateAcpSessionID("ws", "session", "original-acp", "codex"); err != nil {
			t.Fatal(err)
		}
	}
	s.registerSessionMcpServers("ws", "session", []acp.McpServerEntry{{Name: acp.SamMcpServerName, URL: "https://api.example.test/mcp", Token: "retained-token"}})
	priorHandler := s.handleStopAgentSession
	if operation == "suspend" {
		priorHandler = s.handleSuspendAgentSession
	}
	response := nodeManagementPOST(t, s, priorHandler, "ws", "session", "/workspaces/ws/agent-sessions/session/"+operation, nil)
	if response.Code != http.StatusOK {
		t.Fatalf("setup %s status=%d", operation, response.Code)
	}
	before, _ := s.agentSessions.Get("ws", "session")
	beforeMcp, err := s.store.GetSessionMcpServers("ws", "session")
	if err != nil || len(beforeMcp) != 1 {
		t.Fatalf("missing MCP fixture: %v", err)
	}
	original := restoreResumedSessionAgent
	calls := 0
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	restoreResumedSessionAgent = func(attempt context.Context, host *acp.SessionHost, agentType, expectedACP, attemptID string) error {
		calls++
		if failure == "cancelled-request" {
			cancel()
			<-attempt.Done()
			return attempt.Err()
		}
		return errors.New("test handshake failed")
	}
	t.Cleanup(func() { restoreResumedSessionAgent = original; s.stopSessionHost("ws", "session") })
	handler := func(w http.ResponseWriter, r *http.Request) { s.handleResumeAgentSession(w, r.WithContext(ctx)) }
	response = nodeManagementPOST(t, s, handler, "ws", "session", "/workspaces/ws/agent-sessions/session/resume", map[string]any{"restoreAgent": true})
	if response.Code != http.StatusConflict {
		t.Errorf("failed resume status=%d body=%s", response.Code, response.Body.String())
	}
	assertDeliberateFailedResume(t, s, before, beforeMcp, failure, calls)
}

func runDeliberateAttemptCleanup(t *testing.T, cleanup string) {
	t.Helper()
	s, _ := newRestoreRetryTestServer(t)
	if err := s.agentSessions.UpdateAcpSessionID("ws", "session", "original-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	session, _ := s.agentSessions.Get("ws", "session")
	host := s.getOrCreateSessionHost("ws:session", "ws", "session", session, s.workspaces["ws"], "")
	t.Cleanup(func() { s.stopSessionHost("ws", "session") })
	// Claim through the actual selection entry point. This fixture has no
	// provider credential server, so the subsequent external handshake fails;
	// ownership of the selection is nevertheless established before that I/O.
	_ = host.RestoreAgentAttempt(context.Background(), "codex", "original-acp", "current-attempt")
	if !host.OwnsResumeAttempt("current-attempt") {
		t.Fatal("selection fixture did not establish attempt ownership")
	}
	if cleanup == "host-absent" {
		s.sessionHostMu.Lock()
		delete(s.sessionHosts, "ws:session")
		s.sessionHostMu.Unlock()
		defer host.Stop()
	}
	body := map[string]any{"resumeAttemptId": "current-attempt"}
	if cleanup == "stale-attempt" {
		body["resumeAttemptId"] = "older-attempt"
	}
	if cleanup == "ordinary-stop" {
		body = nil
	}
	before, _ := s.agentSessions.Get("ws", "session")
	response := nodeManagementPOST(t, s, s.handleStopAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/stop", body)
	if response.Code != http.StatusOK {
		t.Fatalf("cleanup status=%d body=%s", response.Code, response.Body.String())
	}
	assertDeliberateAttemptCleanup(t, s, cleanup, host, before)
}

func assertDeliberateResumedIdentity(t *testing.T, s *Server, otherBefore agentsessions.Session) {
	t.Helper()
	resumed, exists := s.agentSessions.Get("ws", "session")
	if !exists || resumed.Status != agentsessions.StatusRunning || resumed.AcpSessionID != "original-acp" || resumed.AgentType != "codex" || resumed.RoutedChatSessionID() != "chat" || resumed.StoppedAt != nil || resumed.SuspendedAt != nil {
		t.Errorf("resume lost original continuation identity/state: %+v", resumed)
	}
	otherAfter, _ := s.agentSessions.Get("ws", "newer-sibling")
	if !reflect.DeepEqual(otherAfter, otherBefore) {
		t.Error("resume selected or mutated the newer sibling")
	}
}

func assertDeliberateFailedResume(t *testing.T, s *Server, before agentsessions.Session, beforeMcp []persistence.McpServer, failure string, calls int) {
	t.Helper()
	after, _ := s.agentSessions.Get("ws", "session")
	if after.Status != before.Status || after.AcpSessionID != before.AcpSessionID || after.RoutedChatSessionID() != before.RoutedChatSessionID() {
		t.Errorf("failed resume changed prior state: before=%+v after=%+v", before, after)
	}
	afterMcp, err := s.store.GetSessionMcpServers("ws", "session")
	if err != nil || !reflect.DeepEqual(afterMcp, beforeMcp) {
		t.Error("failed resume removed saved MCP configuration")
	}
	wantCalls := 1
	if failure == "missing-acp" {
		wantCalls = 0
	}
	if calls != wantCalls {
		t.Errorf("restore calls=%d want=%d", calls, wantCalls)
	}
	if host := s.sessionHosts["ws:session"]; host != nil && host.Status() != acp.HostStopped {
		t.Error("failed resume left a live host")
	}
}

func assertDeliberateAttemptCleanup(t *testing.T, s *Server, cleanup string, host *acp.SessionHost, before agentsessions.Session) {
	t.Helper()
	after, _ := s.agentSessions.Get("ws", "session")
	if cleanup == "matching" || cleanup == "ordinary-stop" {
		if after.Status != agentsessions.StatusStopped || host.Status() != acp.HostStopped {
			t.Fatal("authorized Stop did not terminate its owned session")
		}
		if _, exists := s.sessionHosts["ws:session"]; exists {
			t.Fatal("authorized Stop left its host installed")
		}
	} else {
		if !reflect.DeepEqual(after, before) {
			t.Error("stale cleanup mutated the successor manager record")
		}
		if cleanup == "stale-attempt" && s.sessionHosts["ws:session"] != host {
			t.Error("stale cleanup removed a successor host")
		}
		if host.Status() == acp.HostStopped {
			t.Error("stale cleanup stopped a host it did not own")
		}
	}
}

func TestDeliberateHeadlessResumeCannotCrossStartupPreservation(t *testing.T) {
	f, _, _, prepared, release := startupPreservationBarrierFixture(t)
	s := f.server
	f.releaseHandshake()
	select {
	case <-f.received:
	case <-time.After(5 * time.Second):
		t.Fatal("startup failure did not reach its real callback")
	}
	const workspaceID, sessionID = "workspace-1", "resume-target"
	if _, _, err := s.agentSessions.CreateRouted(workspaceID, sessionID, "Stopped conversation", "", "project-1", "chat-1"); err != nil {
		t.Fatal(err)
	}
	if err := s.agentSessions.UpdateAcpSessionID(workspaceID, sessionID, "preserved-native-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	stopped := nodeManagementPOST(t, s, s.handleStopAgentSession, workspaceID, sessionID, "/workspaces/"+workspaceID+"/agent-sessions/"+sessionID+"/stop", nil)
	if stopped.Code != http.StatusOK {
		t.Fatalf("initial Stop=%d %s", stopped.Code, stopped.Body.String())
	}
	before, _ := s.agentSessions.Get(workspaceID, sessionID)
	captured := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		captured <- nodeManagementPOST(t, s, s.handleHibernateAgentSession, workspaceID, "agent-1", "/workspaces/"+workspaceID+"/agent-sessions/agent-1/hibernate", map[string]any{"chatSessionId": "chat-1", "runtime": "cf-container", "agentType": "openai-codex", "freshHarnessExpected": true})
	}()
	select {
	case <-prepared:
	case response := <-captured:
		t.Fatalf("capture did not reach prepare: %d %s", response.Code, response.Body.String())
	case <-time.After(5 * time.Second):
		t.Fatal("capture never held the real preservation barrier")
	}
	calls := installDeliberatePreservationRestoreProbe(t)
	mux := http.NewServeMux()
	s.setupRoutes(mux)
	assertDeliberatePreservationResumeRefused(t, s, mux.ServeHTTP, before, calls)
	close(release)
	select {
	case response := <-captured:
		if response.Code != http.StatusOK {
			t.Fatalf("capture=%d %s", response.Code, response.Body.String())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("capture remained blocked after releasing its external prepare")
	}
	// Completion releases the workspace lifecycle lock, but the canonical startup
	// preservation fence survives until process exit. Direct handlers must agree.
	assertDeliberatePreservationResumeRefused(t, s, s.handleResumeAgentSession, before, calls)
}

func installDeliberatePreservationRestoreProbe(t *testing.T) *int {
	t.Helper()
	original := restoreResumedSessionAgent
	calls := new(int)
	restoreResumedSessionAgent = func(context.Context, *acp.SessionHost, string, string, string) error {
		*calls++
		return nil
	}
	t.Cleanup(func() { restoreResumedSessionAgent = original })
	return calls
}

func assertDeliberatePreservationResumeRefused(t *testing.T, s *Server, handler http.HandlerFunc, before agentsessions.Session, calls *int) {
	t.Helper()
	s.sessionHostMu.Lock()
	hosts := make(map[string]*acp.SessionHost, len(s.sessionHosts))
	for key, host := range s.sessionHosts {
		hosts[key] = host
	}
	s.sessionHostMu.Unlock()
	path := "/workspaces/" + before.WorkspaceID + "/agent-sessions/" + before.ID + "/resume"
	response := nodeManagementPOST(t, s, handler, before.WorkspaceID, before.ID, path, map[string]any{"restoreAgent": true, "resumeAttemptId": "preservation-refusal"})
	if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "preserving its final startup checkpoint") {
		t.Errorf("preservation resume=%d %s", response.Code, response.Body.String())
	}
	after, _ := s.agentSessions.Get(before.WorkspaceID, before.ID)
	if !reflect.DeepEqual(after, before) || after.AcpSessionID != "preserved-native-acp" {
		t.Errorf("refused resume mutated canonical conversation: before=%+v after=%+v", before, after)
	}
	s.sessionHostMu.Lock()
	unchanged := reflect.DeepEqual(s.sessionHosts, hosts)
	s.sessionHostMu.Unlock()
	if !unchanged || *calls != 0 {
		t.Errorf("refused resume changed host ownership or reached external restore: calls=%d", *calls)
	}
}

func TestDeliberateHeadlessResumeUnfencedStandaloneControl(t *testing.T) {
	s, _ := newRestoreRetryTestServer(t)
	s.config.Role = config.RoleStandalone
	if err := s.agentSessions.UpdateAcpSessionID("ws", "session", "original-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	stopped := nodeManagementPOST(t, s, s.handleStopAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/stop", nil)
	if stopped.Code != http.StatusOK {
		t.Fatalf("initial Stop=%d", stopped.Code)
	}
	calls := installDeliberatePreservationRestoreProbe(t)
	t.Cleanup(func() { s.stopSessionHost("ws", "session") })
	// No initial prompt or viewer attachment participates in this admission.
	response := nodeManagementPOST(t, s, s.handleResumeAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/resume", map[string]any{"restoreAgent": true})
	if response.Code != http.StatusOK || *calls != 1 {
		t.Fatalf("unfenced resume=%d calls=%d body=%s", response.Code, *calls, response.Body.String())
	}
	resumed, _ := s.agentSessions.Get("ws", "session")
	if resumed.Status != agentsessions.StatusRunning || resumed.AcpSessionID != "original-acp" || s.sessionHosts["ws:session"] == nil {
		t.Fatalf("unfenced resume lost its canonical native identity or host: %+v", resumed)
	}
}

func TestDeliberateHeadlessResumeUnavailableContainerDoesNotReenterLifecycleLock(t *testing.T) {
	for _, available := range []bool{false, true} {
		t.Run(fmt.Sprint(available), func(t *testing.T) {
			runDeliberateContainerAvailability(t, available)
		})
	}
}

func newDeliberateContainerResumeFixture(t *testing.T) *Server {
	t.Helper()
	s, _ := newRestoreRetryTestServer(t)
	s.config.ContainerMode = true
	s.workspaces["ws"].ContainerLabelValue = "/workspace/resume"
	s.workspaces["ws"].ContainerWorkDir = "/workspaces/project"
	if err := s.agentSessions.UpdateAcpSessionID("ws", "session", "original-acp", "codex"); err != nil {
		t.Fatal(err)
	}
	response := nodeManagementPOST(t, s, s.handleStopAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/stop", nil)
	if response.Code != http.StatusOK {
		t.Fatalf("initial Stop=%d", response.Code)
	}
	return s
}

func assertDeliberateContainerResumeUnchanged(t *testing.T, s *Server, before agentsessions.Session, calls *int) {
	t.Helper()
	after, _ := s.agentSessions.Get("ws", "session")
	if !reflect.DeepEqual(before, after) || *calls != 0 {
		t.Errorf("unavailable resume mutated manager/native identity or restored: before=%+v after=%+v calls=%d", before, after, *calls)
	}
	s.sessionHostMu.Lock()
	defer s.sessionHostMu.Unlock()
	if len(s.sessionHosts) != 0 {
		t.Error("unavailable resume installed a host")
	}
}

func TestDeliberateHeadlessResumeContainerProbeUsesRequestCancellation(t *testing.T) {
	s := newDeliberateContainerResumeFixture(t)
	before, _ := s.agentSessions.Get("ws", "session")
	calls := installDeliberatePreservationRestoreProbe(t)
	dir := t.TempDir()
	entered := filepath.Join(dir, "entered")
	docker := filepath.Join(dir, "docker")
	script := "#!/bin/sh\ntouch '" + entered + "'\nexec sleep 30\n"
	if err := os.WriteFile(docker, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SAM_DOCKER_CLI_PATH", docker)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		handler := func(w http.ResponseWriter, r *http.Request) { s.handleResumeAgentSession(w, r.WithContext(ctx)) }
		done <- nodeManagementPOST(t, s, handler, "ws", "session", "/workspaces/ws/agent-sessions/session/resume", map[string]any{"restoreAgent": true})
	}()
	waitUntil(t, func() bool { _, err := os.Stat(entered); return err == nil }, "real Docker probe")
	cancel()
	select {
	case response := <-done:
		if response.Code < 400 {
			t.Fatalf("cancelled resume accepted=%d", response.Code)
		}
		assertDeliberateContainerResumeUnchanged(t, s, before, calls)
	case <-time.After(time.Second):
		t.Fatal("container discovery ignored request cancellation")
	}
}

func TestDeliberateHeadlessResumeUsesCanonicalWorktreeOrRefuses(t *testing.T) {
	for _, worktree := range []string{"/workspaces/project/.worktrees/review-branch", "/workspaces/project/.worktrees/missing"} {
		t.Run(filepath.Base(worktree), func(t *testing.T) {
			runDeliberateResumeWorktree(t, worktree)
		})
	}
}

func runDeliberateContainerAvailability(t *testing.T, available bool) {
	t.Helper()
	s := newDeliberateContainerResumeFixture(t)
	currentID := ""
	if available {
		currentID = "abcdef123456"
	}
	probeLog := setupEvictionDocker(t, currentID)
	before, _ := s.agentSessions.Get("ws", "session")
	calls := installDeliberatePreservationRestoreProbe(t)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- nodeManagementPOST(t, s, s.handleResumeAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/resume", map[string]any{"restoreAgent": true})
	}()
	select {
	case response := <-done:
		if available {
			if response.Code != http.StatusOK || *calls != 1 {
				t.Fatalf("available resume=%d calls=%d", response.Code, *calls)
			}
			assertDeliberateSingleContainerProbe(t, probeLog)
			s.stopSessionHost("ws", "session")
		} else {
			if response.Code != http.StatusConflict {
				t.Fatalf("unavailable resume=%d", response.Code)
			}
			assertDeliberateContainerResumeUnchanged(t, s, before, calls)
		}
	case <-time.After(time.Second):
		t.Fatal("resume deadlocked while resolving an unavailable container under its lifecycle lock")
	}
}

func runDeliberateResumeWorktree(t *testing.T, worktree string) {
	t.Helper()
	s := newDeliberateContainerResumeFixture(t)
	s.config.GitExecTimeout = time.Second
	s.worktreeCache = make(map[string]cachedWorktreeList)
	dir := t.TempDir()
	docker := filepath.Join(dir, "docker")
	script := `#!/bin/sh
case "$1" in
ps) printf 'abcdef123456\n' ;;
exec)
 case "$*" in
  *'git worktree list --porcelain'*) printf 'worktree /workspaces/project\nHEAD abcdef\nbranch refs/heads/main\n\nworktree /workspaces/project/.worktrees/review-branch\nHEAD abcdef\nbranch refs/heads/review-branch\n' ;;
 esac ;;
*) exit 1 ;;
esac
`
	if err := os.WriteFile(docker, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SAM_DOCKER_CLI_PATH", docker)
	originalDocker := dockerBinaryPath
	dockerBinaryPath = docker
	t.Cleanup(func() { dockerBinaryPath = originalDocker })
	before, _ := s.agentSessions.Get("ws", "session")
	calls := installDeliberatePreservationRestoreProbe(t)
	response := nodeManagementPOST(t, s, s.handleResumeAgentSession, "ws", "session", "/workspaces/ws/agent-sessions/session/resume", map[string]any{"restoreAgent": true, "worktreePath": worktree})
	if filepath.Base(worktree) == "missing" {
		if response.Code != http.StatusConflict {
			t.Errorf("invalid worktree resume=%d", response.Code)
		}
		assertDeliberateContainerResumeUnchanged(t, s, before, calls)
		return
	}
	t.Cleanup(func() { s.stopSessionHost("ws", "session") })
	if response.Code != http.StatusOK || *calls != 1 {
		t.Fatalf("worktree resume=%d calls=%d body=%s", response.Code, *calls, response.Body.String())
	}
	host := s.sessionHosts["ws:session"]
	if host == nil || host.ContainerWorkDir() != worktree {
		t.Fatal("resumed host defaulted ACP cwd instead of the canonical worktree")
	}
}

func assertDeliberateSingleContainerProbe(t *testing.T, path string) {
	t.Helper()
	log, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(strings.Split(strings.TrimSpace(string(log)), "\n")) != 1 {
		t.Fatalf("headless factory repeated container discovery/recovery after locked preflight: %s", log)
	}
}
