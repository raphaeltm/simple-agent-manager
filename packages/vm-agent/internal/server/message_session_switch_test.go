package server

import (
	"net/http"
	"testing"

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
