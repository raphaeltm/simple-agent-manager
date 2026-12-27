package messagereport

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestNodePausePreservesOutboxAndWorkspaceTerminalState(t *testing.T) {
	for _, terminal := range []bool{false, true} {
		t.Run(map[bool]string{false: "live workspace resumes", true: "revoked workspace stays stopped"}[terminal], func(t *testing.T) {
			testNodePauseOutboxCase(t, terminal)
		})
	}
}

func testNodePauseOutboxCase(t *testing.T, terminal bool) {
	var requests atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { requests.Add(1); writePersisted(w) }))
	defer cp.Close()
	db := openTestDB(t)
	cfg := testConfig(cp.URL, "ws-1")
	cfg.BatchMaxWait = time.Hour
	reporter, err := New(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer reporter.Shutdown()
	reporter.SetToken("fixture")
	if terminal {
		reporter.MarkTerminal("workspace revoked")
	}
	reporter.PauseNodeCallbacks()
	if err := reporter.Enqueue(Message{MessageID: "held", Role: "assistant", Content: "fixture"}); err != nil {
		t.Fatal(err)
	}
	reporter.flush()
	if requests.Load() != 0 {
		t.Fatal("paused reporter sent a request")
	}
	var count int
	_ = db.QueryRow("SELECT COUNT(*) FROM message_outbox").Scan(&count)
	want := 1
	if terminal {
		want = 0
	}
	if count != want {
		t.Fatal("pause did not preserve the intended outbox state")
	}
	reporter.ResumeNodeCallbacks()
	reporter.flush()
	expected := int32(1)
	if terminal {
		expected = 0
	}
	if requests.Load() != expected {
		t.Fatal("node resume altered workspace revocation or failed to send held row")
	}
}

func TestNodeResumePreservesWorkspaceTerminalWake(t *testing.T) {
	r := &Reporter{terminalWakeC: make(chan struct{}, 1)}
	r.PauseNodeCallbacks()
	r.ResumeNodeCallbacks()
	select {
	case <-r.terminalWakeC:
	default:
		t.Fatal("node resume consumed a shared terminal wake")
	}
}
