package server

import (
	"encoding/json"
	"github.com/workspace/vm-agent/internal/agentsessions"
	"github.com/workspace/vm-agent/internal/messagereport"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// Block map access after attachment has acquired the node transition lock. A
// repair queued here must run after registration and resume that exact reporter.
func TestNodeRepairSerializesReporterAttachmentAndQueuedDelivery(t *testing.T) {
	for _, mode := range []string{"existing", "new", "session binding"} {
		t.Run(mode, func(t *testing.T) {
			testReporterRepairAttachment(t, mode)
		})
	}
}

func testReporterRepairAttachment(t *testing.T, mode string) {
	t.Setenv("MSG_BATCH_MAX_WAIT", "5ms")
	fx := newDiagnosticAuthFixture(t)
	defer fx.stop()
	s := fx.server
	s.messageReporters = map[string]*messagereport.Reporter{}
	defer s.shutdownAllReporters()
	s.config.PersistenceDBPath = filepath.Join(t.TempDir(), "state.db")
	s.config.CallbackTokenFile = filepath.Join(t.TempDir(), "callback-token")
	token := repairCallbackToken(t, fx, diagnosticAuthNodeID, "same", time.Now().Add(time.Hour))
	s.callbackToken = token
	var delivered atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		delivered.Add(1)
		var body struct {
			Messages []struct {
				MessageID string `json:"messageId"`
			} `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		ids := []string{}
		for _, m := range body.Messages {
			ids = append(ids, m.MessageID)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"persisted": ids})
	}))
	defer cp.Close()
	s.config.ControlPlaneURL = cp.URL
	s.workspaces = map[string]*WorkspaceRuntime{"ws": {ID: "ws", CallbackToken: "workspace-fixture"}}
	var reporter *messagereport.Reporter
	if mode != "new" {
		reporter = s.getOrCreateReporter("ws", "project", "chat")
	}
	s.markControlPlaneCallbacksTerminal(nodeHeartbeatCallback, 403)
	s.messageReportersMu.Lock()
	attached := startRepairReporterAttachment(s, mode)
	acquired := waitForRepairTransitionLock(s)
	if !acquired {
		s.messageReportersMu.Unlock()
		t.Fatal("attachment did not serialize its pause decision with node repair")
	}
	repaired := make(chan int, 1)
	go func() {
		w := httptest.NewRecorder()
		s.handleRepairCallbacks(w, callbackRepairRequest(fx.nodeToken, token))
		repaired <- w.Code
	}()
	s.messageReportersMu.Unlock()
	select {
	case reporter = <-attached:
	case <-time.After(time.Second):
		t.Fatal("attachment deadlocked")
	}
	select {
	case code := <-repaired:
		if code != 200 {
			t.Fatalf("repair status %d", code)
		}
	case <-time.After(time.Second):
		t.Fatal("repair deadlocked")
	}
	if reporter == nil {
		t.Fatal("reporter missing")
	}
	if err := reporter.Enqueue(messagereport.Message{MessageID: "held", Role: "assistant", Content: "fixture"}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return delivered.Load() > 0 }, "repair left attached reporter paused")
}

func startRepairReporterAttachment(s *Server, mode string) <-chan *messagereport.Reporter {
	attached := make(chan *messagereport.Reporter, 1)
	go func() {
		if mode == "session binding" {
			cfg := s.sessionHostGatewayConfig("ws", "session", agentsessions.Session{}, nil)
			if a, ok := cfg.MessageReporter.(*messageReporterAdapter); ok {
				attached <- a.r
			} else {
				attached <- nil
			}
		} else {
			attached <- s.getOrCreateReporter("ws", "project", "chat")
		}
	}()
	return attached
}

func waitForRepairTransitionLock(s *Server) bool {
	deadline := time.Now().Add(time.Second)
	acquired := false
	for time.Now().Before(deadline) {
		if !s.nodeCallbackMu.TryLock() {
			acquired = true
			break
		}
		s.nodeCallbackMu.Unlock()
		time.Sleep(time.Millisecond)
	}
	return acquired
}
