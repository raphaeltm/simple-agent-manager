package errorreport

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestErrorReporterKeepsQueuedReportThroughNonSAM403(t *testing.T) {
	for _, kind := range []string{"html", "unrelated JSON", "oversized valid prefix"} {
		t.Run(kind, func(t *testing.T) {
			var requests atomic.Int32
			release := make(chan struct{})
			var once sync.Once
			unblock := func() { once.Do(func() { close(release) }) }
			defer unblock()
			cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n := requests.Add(1)
				if n == 1 {
					if kind == "html" {
						w.Header().Set("Content-Type", "text/html")
					} else {
						w.Header().Set("Content-Type", "application/json")
					}
					w.WriteHeader(http.StatusForbidden)
					if kind == "html" {
						_, _ = w.Write([]byte("<html>browser verification</html>"))
					} else if kind == "oversized valid prefix" {
						_, _ = w.Write([]byte(`{"error":"FORBIDDEN","message":"Node callback identity rejected"}` + strings.Repeat(" ", 1024) + "non-JSON suffix"))
					} else {
						_, _ = w.Write([]byte(`{"error":"edge_policy"}`))
					}
					return
				}
				<-release
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"accepted":1}`))
			}))
			cfg := testConfig(t)
			cfg.MaxAttempts = 1
			cfg.ResponseMaxBytes = 1024
			cfg.FlushInterval = 5 * time.Millisecond
			cfg.RetryInitial = 10 * time.Millisecond
			cfg.RetryMax = 20 * time.Millisecond
			reporter := New(cp.URL, "node-1", "fixture", cfg)
			defer func() { unblock(); reporter.Shutdown(); cp.Close() }()
			reporter.ReportInfo("fixture", "test", "", nil)
			reporter.Start()
			waitFor(t, func() bool {
				var attempts int
				_ = reporter.db.QueryRow("SELECT attempts FROM error_report_outbox LIMIT 1").Scan(&attempts)
				return attempts > 0 || reporter.terminalStopped()
			})
			if reporter.terminalStopped() || reporter.pendingCount() != 1 {
				t.Fatal("intermediary403 silenced reporter or deleted its queued report")
			}
			unblock()
			waitFor(t, func() bool { return requests.Load() > 1 && reporter.pendingCount() == 0 })
			if reporter.terminalStopped() {
				t.Fatal("retry stayed terminal after successful delivery")
			}
		})
	}
}

func writeSAMNodeRejection(w http.ResponseWriter, status int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	code := map[int]string{401: "UNAUTHORIZED", 403: "FORBIDDEN", 404: "NOT_FOUND", 410: "GONE"}[status]
	_ = json.NewEncoder(w).Encode(map[string]string{"error": code, "message": "Node callback identity rejected"})
}
