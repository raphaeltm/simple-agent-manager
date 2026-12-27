package errorreport

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestNodePausePreservesDurableReportsAndRepairResumes(t *testing.T) {
	var requests atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"accepted":1}`))
	}))
	defer cp.Close()
	reporter := New(cp.URL, "node-1", "fixture", testConfig(t))
	defer reporter.Shutdown()
	reporter.PauseNodeCallbacks()
	reporter.ReportInfo("fixture", "test", "", nil)
	if reporter.pendingCount() != 1 {
		t.Fatal("paused report was discarded")
	}
	if err := reporter.flushReports(); err != nil {
		t.Fatal(err)
	}
	if requests.Load() != 0 {
		t.Fatal("paused reporter sent requests")
	}
	reporter.ResumeWithNodeCredential("replacement-fixture")
	waitFor(t, func() bool { return requests.Load() > 0 })
	if reporter.terminalStopped() || reporter.nodePaused.Load() {
		t.Fatal("node repair did not resume error reporting")
	}
}
