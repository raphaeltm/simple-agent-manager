package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/workspace/vm-agent/internal/acp"
	"github.com/workspace/vm-agent/internal/messagereport"
)

func TestMessageSessionCreationCapacityRefusalCannotBeBypassedByRetry(t *testing.T) {
	t.Setenv("MSG_QUARANTINE_MAX_SIZE", "1")
	s, _ := newServerWithoutReporter(t)
	runtime := s.upsertWorkspaceRuntime("ws", "", "", "running", "", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "old"})
	r := s.getOrCreateReporter("ws", "project", "old")
	defer s.shutdownAllReporters()
	for _, id := range []string{"a", "b"} {
		if err := r.Enqueue(messagereport.Message{MessageID: id, Role: "assistant", Content: "original"}); err != nil {
			t.Fatal(err)
		}
	}
	for attempt := 0; attempt < 2; attempt++ {
		response := postAgentSessionCreate(t, s, "ws", "new-agent", "new-chat", "project")
		if response.Code != http.StatusServiceUnavailable {
			t.Fatalf("attempt %d bypassed preservation: %d %s", attempt, response.Code, response.Body.String())
		}
		if _, ok := s.agentSessions.Get("ws", "new-agent"); ok {
			t.Fatal("failed switch published agent session")
		}
		if runtime.ChatSessionID != "old" {
			t.Fatal("failed switch published new runtime identity")
		}
	}
	if err := s.primeRestoredMessageReporter(runtime, "new-chat"); err == nil {
		t.Fatal("restore ignored quarantine exhaustion")
	}
}

func TestLegacySessionReporterRetainsCapturedIdentityAfterSwitch(t *testing.T) {
	s, _ := newServerWithoutReporter(t)
	runtime := s.upsertWorkspaceRuntime("ws", "", "", "running", "", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "old"})
	r := s.getOrCreateReporter("ws", "project", "old")
	defer s.shutdownAllReporters()
	// Browser-created and persisted tabs lack immutable bootstrap provenance.
	session, _, err := s.agentSessions.Create("ws", "legacy-tab", "Legacy", "")
	if err != nil {
		t.Fatal(err)
	}
	cfg := s.sessionHostGatewayConfig("ws", "legacy-tab", session, runtime)
	if cfg.MessageReporter == nil {
		t.Fatal("legacy producer has no reporter")
	}
	if err := r.SetSessionID("new"); err != nil {
		t.Fatal(err)
	}
	if err := cfg.MessageReporter.Enqueue(acp.MessageReportEntry{MessageID: "late-old", Role: "assistant", Content: "old host"}); err != nil {
		t.Fatal(err)
	}
	page, err := r.ExportQuarantine(0)
	if err != nil || len(page.Messages) != 1 || page.Messages[0].SessionID != "old" {
		t.Fatalf("legacy host lost/relabelled: %+v %v", page, err)
	}
}

func TestConflictingCreateDoesNotSwitchReporter(t *testing.T) {
	s, _ := newServerWithoutReporter(t)
	runtime := s.upsertWorkspaceRuntime("ws", "", "", "running", "", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "old"})
	r := s.getOrCreateReporter("ws", "project", "old")
	defer s.shutdownAllReporters()
	if _, _, err := s.agentSessions.CreateRouted("ws", "agent", "Original", "", "project", "old"); err != nil {
		t.Fatal(err)
	}
	if err := r.Enqueue(messagereport.Message{MessageID: "old", Role: "assistant", Content: "keep"}); err != nil {
		t.Fatal(err)
	}
	response := postAgentSessionCreate(t, s, "ws", "agent", "new", "project")
	if response.Code != http.StatusBadRequest {
		t.Fatalf("conflicting retry accepted: %d", response.Code)
	}
	if r.CurrentSessionID() != "old" || runtime.ChatSessionID != "old" {
		t.Fatal("rejected retry changed identity")
	}
	page, err := r.ExportQuarantine(0)
	if err != nil || len(page.Messages) != 0 {
		t.Fatalf("rejected retry changed outbox: %+v %v", page, err)
	}
}

func TestPersistedProducerKeepsOldChatAfterWarmSwitchAndAgentRestart(t *testing.T) {
	s, _ := newServerWithoutReporter(t)
	s.upsertWorkspaceRuntime("ws", "", "", "running", "", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "old"})
	r := s.getOrCreateReporter("ws", "project", "old")
	if _, _, err := s.agentSessions.Create("ws", "old-tab", "Legacy", ""); err != nil {
		t.Fatal(err)
	}
	// The old tab has no live host. The handoff itself must save its provenance.
	if err := s.switchMessageReporterSession("ws", r, "new"); err != nil {
		t.Fatal(err)
	}
	s.shutdownAllReporters()
	restarted, _ := newServerWithoutReporter(t)
	restarted.config.PersistenceDBPath = s.config.PersistenceDBPath
	runtime := restarted.upsertWorkspaceRuntime("ws", "", "", "running", "", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "new"})
	rr := restarted.getOrCreateReporter("ws", "project", "new")
	defer restarted.shutdownAllReporters()
	tab, _, err := restarted.agentSessions.Create("ws", "old-tab", "Restored", "")
	if err != nil {
		t.Fatal(err)
	}
	cfg := restarted.sessionHostGatewayConfig("ws", "old-tab", tab, runtime)
	if _, chatID := cfg.ToolLifecycleObserver.(resourceHistoryObserver).NetworkCollector(); chatID != "old" {
		t.Fatalf("restored relay attributed to %q, want old chat", chatID)
	}
	if cfg.MessageReporter == nil {
		t.Fatal("restored tab has no reporter")
	}
	if err := cfg.MessageReporter.Enqueue(acp.MessageReportEntry{MessageID: "restored-old-output", Role: "assistant", Content: "still old"}); err != nil {
		t.Fatal(err)
	}
	page, err := rr.ExportQuarantine(0)
	if err != nil || len(page.Messages) != 1 || page.Messages[0].SessionID != "old" {
		t.Fatalf("restart relabelled old tab as new: %+v %v", page, err)
	}
}

func TestConflictingCreateDoesNotWaitBehindRestore(t *testing.T) {
	s, _ := newServerWithoutReporter(t)
	s.upsertWorkspaceRuntime("ws", "", "", "running", "", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "old"})
	if _, _, err := s.agentSessions.CreateRouted("ws", "agent", "", "", "project", "old"); err != nil {
		t.Fatal(err)
	}
	lock := s.workspaceLifecycleLock("ws")
	if err := lock.Lock(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer lock.Unlock()
	response := nodeManagementPOST(t, s, func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Millisecond)
		defer cancel()
		s.handleCreateAgentSession(w, r.WithContext(ctx))
	}, "ws", "agent", "/workspaces/ws/agent-sessions", map[string]any{"sessionId": "agent", "chatSessionId": "new", "projectId": "project"})
	if response.Code != http.StatusBadRequest {
		t.Fatalf("identity conflict waited behind restore: %d %s", response.Code, response.Body.String())
	}
}

func TestCreateRevalidatesIdentityAfterWorkspaceWait(t *testing.T) {
	s, _ := newServerWithoutReporter(t)
	s.upsertWorkspaceRuntime("ws", "", "", "running", "", workspaceRuntimeOpts{ProjectID: "project", ChatSessionID: "old"})
	r := s.getOrCreateReporter("ws", "project", "old")
	defer s.shutdownAllReporters()
	lock := s.workspaceLifecycleLock("ws")
	if err := lock.Lock(context.Background()); err != nil {
		t.Fatal(err)
	}
	released := false
	defer func() {
		if !released {
			lock.Unlock()
		}
	}()
	// Install signing helpers before the request goroutine uses their test map.
	nodeManagementPOST(t, s, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) }, "ws", "", "/unused", map[string]any{})
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() { result <- postAgentSessionCreate(t, s, "ws", "contended", "new", "project") }()
	deadline := time.Now().Add(time.Second)
	for {
		s.workspaceLifecycleMu.Lock()
		entry := s.workspaceLifecycleLocks["ws"]
		waiting := entry != nil && entry.users == 2
		s.workspaceLifecycleMu.Unlock()
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("create did not reach workspace wait")
		}
		time.Sleep(time.Millisecond)
	}
	if _, _, err := s.agentSessions.CreateRouted("ws", "contended", "", "", "project", "other"); err != nil {
		t.Fatal(err)
	}
	lock.Unlock()
	released = true
	response := <-result
	if response.Code != http.StatusBadRequest {
		t.Fatalf("concurrent creation conflict accepted: %d", response.Code)
	}
	if r.CurrentSessionID() != "old" {
		t.Fatal("stale preflight switched reporter before final identity check")
	}
}
